const MiB = 1024 * 1024;
const API = { ping: 'api/ping', download: 'api/download', upload: 'api/upload' };

const DOWNLOAD_CHUNK = 256 * MiB;
const UPLOAD_CHUNK = 32 * MiB;
const LATENCY_SAMPLES = 12;
const TICK_MS = 100;
const PROBE_INTERVAL_MS = 250;

performance.setResourceTimingBufferSize?.(1000);

const rand = () => Math.random().toString(36).slice(2, 10);

const sleep = (ms, signal) =>
  new Promise((resolve) => {
    const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve(); };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });

export const median = (values) => {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
};

export const jitterOf = (values) =>
  values.length < 2 ? 0 : values.slice(1).reduce((sum, v, i) => sum + Math.abs(v - values[i]), 0) / (values.length - 1);

async function rtt(signal) {
  const url = `${API.ping}?r=${rand()}`;
  const absolute = new URL(url, location.href).href;
  const t0 = performance.now();
  const res = await fetch(url, { cache: 'no-store', signal });

  if (!res.ok) throw new Error(`Server returned HTTP ${res.status}`);
  
  await res.arrayBuffer();
  
  const wall = performance.now() - t0;

  const entry = performance.getEntriesByName(absolute).pop();
  performance.clearResourceTimings?.();
  const net = entry ? entry.responseStart - entry.requestStart : 0;
  return net > 0 && net <= wall ? net : wall;
}

async function measureLatency(signal, onSample) {
  await rtt(signal);

  const samples = [];
  
  for (let i = 0; i < LATENCY_SAMPLES; i++) {
    samples.push(await rtt(signal));
    onSample?.(samples[i], samples);
    await sleep(30, signal);
  }
  
  return {
    median: median(samples),
    min: Math.min(...samples),
    max: Math.max(...samples),
    jitter: jitterOf(samples),
  };
}

function startProbe(signal) {
  const samples = [];
  const t0 = performance.now();
  let stopped = false;
  const loop = (async () => {
    while (!stopped && !signal.aborted) {
      try {
        samples.push({ t: performance.now() - t0, v: await rtt(signal) });
      } catch {
        if (stopped || signal.aborted) break; // transient probe errors are ignored
      }
      await sleep(PROBE_INTERVAL_MS, signal);
    }
  })();
  return { stop: async () => { stopped = true; await loop; return samples; } };
}

async function downloadWorker(signal, add) {
  while (!signal.aborted) {
    try {
      const res = await fetch(`${API.download}?bytes=${DOWNLOAD_CHUNK}&r=${rand()}`, { cache: 'no-store', signal });
      if (!res.ok || !res.body) throw new Error(`Server returned HTTP ${res.status}`);
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        add(value.byteLength);
      }
    } catch (err) {
      if (signal.aborted) return;
      throw err;
    }
  }
}

let uploadBody = null;

function getUploadBody() {
  if (uploadBody) return uploadBody;
  const buf = new Uint8Array(UPLOAD_CHUNK);
  for (let o = 0; o < buf.length; o += 65536) crypto.getRandomValues(buf.subarray(o, o + 65536)); // API limit per call
  return (uploadBody = new Blob([buf], { type: 'application/octet-stream' }));
}

async function uploadWorker(signal, add) {
  const body = getUploadBody();
  while (!signal.aborted) {
    await new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      let sent = 0;
      const abort = () => xhr.abort();
      const settle = (fn, arg) => { signal.removeEventListener('abort', abort); fn(arg); };
      signal.addEventListener('abort', abort, { once: true });

      xhr.upload.onprogress = (e) => { add(e.loaded - sent); sent = e.loaded; };
      xhr.onload = () => {
        add(body.size - sent);
        xhr.status >= 200 && xhr.status < 300
          ? settle(resolve)
          : settle(reject, new Error(`Server returned HTTP ${xhr.status}`));
      };
      xhr.onerror = () => settle(reject, new Error('Network error during upload'));
      xhr.onabort = () => settle(resolve);
      xhr.open('POST', `${API.upload}?r=${rand()}`);
      xhr.send(body);
    });
  }
}

function sampler({ getBytes, total, warmup, signal, onTick }) {
  return new Promise((resolve) => {
    const t0 = performance.now();
    const window = [[t0, 0]];
    let base = null;
    let last = { inst: 0, avg: null };

    const finish = () => {
      clearInterval(timer);
      signal.removeEventListener('abort', finish);
      resolve(last);
    };

    const timer = setInterval(() => {
      const now = performance.now();
      const bytes = getBytes();
      const elapsed = (now - t0) / 1000;

      window.push([now, bytes]);
      while (window.length > 1 && now - window[0][0] > 1000) window.shift();
      const [wt, wb] = window[0];
      const inst = now > wt ? ((bytes - wb) * 8) / ((now - wt) / 1000) : 0;

      if (base === null && elapsed >= warmup) base = [now, bytes];
      const avg = base && now > base[0] ? ((bytes - base[1]) * 8) / ((now - base[0]) / 1000) : null;

      last = { inst, avg };
      onTick?.({ elapsed, total, inst, avg, warm: base === null });
      if (elapsed >= total) finish();
    }, TICK_MS);

    signal.addEventListener('abort', finish, { once: true });
  });
}

async function transfer({ kind, streams, total, signal, onTick }) {
  const warmup = Math.min(2, total * 0.25);
  const ctl = new AbortController();
  const relay = () => ctl.abort();
  signal.addEventListener('abort', relay, { once: true });
  signal.throwIfAborted();

  let bytes = 0;
  let failure = null;
  const add = (n) => { bytes += n; };

  const probe = startProbe(ctl.signal);
  const worker = kind === 'download' ? downloadWorker : uploadWorker;
  const workers = Array.from({ length: streams }, () =>
    worker(ctl.signal, add).catch((err) => { failure ??= err; ctl.abort(); }));

  const result = await sampler({ getBytes: () => bytes, total, warmup, signal: ctl.signal, onTick });
  ctl.abort();
  await Promise.all(workers);
  const probeSamples = await probe.stop();
  signal.removeEventListener('abort', relay);

  signal.throwIfAborted();
  if (failure) throw failure;

  const loaded = median(probeSamples.filter((s) => s.t >= warmup * 1000).map((s) => s.v));
  return { bps: result.avg ?? result.inst, loaded };
}

export async function runTest(cfg, on, signal) {
  const out = {
    latency: null, latencyMin: null, latencyMax: null, jitter: null,
    download: null, upload: null, loadedDown: null, loadedUp: null,
  };

  on.phase('latency');
  const lat = await measureLatency(signal, (v) => on.latency?.(v));
  Object.assign(out, { latency: lat.median, latencyMin: lat.min, latencyMax: lat.max, jitter: lat.jitter });
  on.result({ ...out });

  if (cfg.download) {
    on.phase('download');
    const r = await transfer({
      kind: 'download', streams: cfg.streams, total: cfg.duration, signal,
      onTick: (d) => on.tick('download', d),
    });
    Object.assign(out, { download: r.bps, loadedDown: r.loaded });
    on.result({ ...out });
  }

  if (cfg.upload) {
    on.phase('upload');
    const r = await transfer({
      kind: 'upload', streams: cfg.streams, total: cfg.duration, signal,
      onTick: (d) => on.tick('upload', d),
    });
    Object.assign(out, { upload: r.bps, loadedUp: r.loaded });
    on.result({ ...out });
  }

  return out;
}
