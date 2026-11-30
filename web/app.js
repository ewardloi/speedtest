import { runTest } from './engine.js';

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const store = {
  get(key, fallback) {
    try { const raw = localStorage.getItem(key); return raw === null ? fallback : JSON.parse(raw); } catch { return fallback; }
  },
  set(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* storage unavailable */ }
  },
};

const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)');

const sanitize = (s) => ({
  units: s.units === 'bytes' ? 'bytes' : 'bits',
  duration: [5, 10, 20, 30].includes(Number(s.duration)) ? Number(s.duration) : 10,
  streams: Math.min(5, Math.max(1, Math.round(Number(s.streams)) || 4)),
  download: s.download !== false,
  upload: s.upload !== false,
});

let settings = sanitize(store.get('st:settings', {}));

function bindSettings() {
  const apply = () => { store.set('st:settings', settings); renderAll(); };

  $$('input[name="units"]').forEach((r) => {
    r.checked = r.value === settings.units;
    r.addEventListener('change', () => { settings = sanitize({ ...settings, units: r.value }); apply(); });
  });
  const duration = $('#set-duration'), streams = $('#set-streams');
  const dl = $('#set-download'), ul = $('#set-upload');
  duration.value = settings.duration;
  streams.value = settings.streams;
  dl.checked = settings.download;
  ul.checked = settings.upload;

  duration.addEventListener('change', () => { settings = sanitize({ ...settings, duration: duration.value }); apply(); });
  streams.addEventListener('change', () => { settings = sanitize({ ...settings, streams: streams.value }); apply(); });
  dl.addEventListener('change', () => { settings = sanitize({ ...settings, download: dl.checked }); apply(); });
  ul.addEventListener('change', () => { settings = sanitize({ ...settings, upload: ul.checked }); apply(); });
}

function bindTheme() {
  const root = document.documentElement;
  let saved = 'system';
  try { saved = localStorage.getItem('st:theme') || 'system'; } catch { /* ignore */ }
  $$('input[name="theme"]').forEach((r) => {
    r.checked = r.value === saved;
    r.addEventListener('change', () => {
      if (r.value === 'system') delete root.dataset.theme; else root.dataset.theme = r.value;
      try {
        if (r.value === 'system') localStorage.removeItem('st:theme'); else localStorage.setItem('st:theme', r.value);
      } catch { /* ignore */ }
    });
  });
}

const nf = [0, 1, 2].map((d) => new Intl.NumberFormat(undefined, { minimumFractionDigits: d, maximumFractionDigits: d }));
const nfAuto = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });
const fmt = (v) => nf[v >= 100 ? 0 : v >= 10 ? 1 : 2].format(v);

function speed(bps, compact = false) {
  if (!Number.isFinite(bps)) return ['-', unitName()];
  const f = compact ? nfAuto.format.bind(nfAuto) : fmt;
  if (settings.units === 'bytes') {
    const v = bps / 8;
    return v >= 1e9 ? [f(v / 1e9), 'GB/s'] : [f(v / 1e6), 'MB/s'];
  }
  return bps >= 1e9 ? [f(bps / 1e9), 'Gbps'] : [f(bps / 1e6), 'Mbps'];
}

const unitName = () => (settings.units === 'bytes' ? 'MB/s' : 'Mbps');
const ms = (v) => (Number.isFinite(v) ? (v < 10 ? nf[1] : nf[0]).format(v) : '-');

const SCALES = [50e6, 100e6, 250e6, 500e6, 1e9, 2.5e9, 5e9, 10e9, 25e9, 50e9, 100e9];
const niceScale = (bps) => SCALES.find((s) => s >= bps) ?? SCALES.at(-1);

const els = {
  gauge: $('#gauge'),
  fill: $('#gauge-fill'),
  max: $('#gauge-max'),
  label: $('#readout-label'),
  num: $('#readout-num'),
  unit: $('#readout-unit'),
  status: $('#status'),
  statusText: $('#status-text'),
  start: $('#start'),
};

const g = { mode: 'static', value: 0, target: 0, scale: 100e6, scaleTarget: 100e6, raf: 0 };

function setText(el, text) { if (el.textContent !== text) el.textContent = text; }

function renderGauge() {
  const frac = Math.min(1, g.value / g.scale);
  els.fill.style.setProperty('--p', (frac * 100).toFixed(2));
  els.gauge.toggleAttribute('data-empty', frac < 0.004);
  setText(els.max, speed(g.scale, true).join(' '));
  if (g.mode === 'speed') {
    const [n, u] = speed(g.value);
    setText(els.num, n);
    setText(els.unit, u);
  }
}

function frame() {
  const k = reduceMotion.matches ? 1 : 0.2;
  g.value += (g.target - g.value) * k;
  g.scale += (g.scaleTarget - g.scale) * k;
  if (Math.abs(g.target - g.value) < 1e3) g.value = g.target;
  if (Math.abs(g.scaleTarget - g.scale) < 1e3) g.scale = g.scaleTarget;
  renderGauge();
  g.raf = g.value !== g.target || g.scale !== g.scaleTarget ? requestAnimationFrame(frame) : 0;
}
const kick = () => { if (!g.raf) g.raf = requestAnimationFrame(frame); };

function gaugeSpeed(bps) {
  g.mode = 'speed';
  g.target = bps;
  g.scaleTarget = Math.max(g.scaleTarget, niceScale(bps * 1.08));
  kick();
}

function gaugeReset() {
  g.value = g.target = 0;
  g.scale = g.scaleTarget = 100e6;
  renderGauge();
}

function gaugeStatic(label, num, unit) {
  g.mode = 'static';
  setText(els.label, label);
  setText(els.num, num);
  setText(els.unit, unit);
}

const tile = (name) => {
  const root = $(`[data-tile="${name}"]`);
  return {
    root,
    num: $('.num', root), unit: $('.unit', root),
    line: $('.line', root), area: $('.area', root),
    loaded: $('.loaded', root), range: $('.range', root),
  };
};
const tiles = { download: tile('download'), upload: tile('upload'), latency: tile('latency'), jitter: tile('jitter') };

const series = { download: [], upload: [] };
let seriesTotal = 10;

function drawSpark(name) {
  const pts = series[name];
  const t = tiles[name];
  if (pts.length < 2) { t.line.setAttribute('d', ''); t.area.setAttribute('d', ''); return; }
  const W = 120, H = 40, PAD = 3;
  const peak = Math.max(...pts.map((p) => p[1]), 1) * 1.1;
  const x = (s) => ((s / seriesTotal) * W).toFixed(1);
  const y = (v) => (H - PAD - (v / peak) * (H - PAD * 2)).toFixed(1);
  const line = pts.map(([s, v], i) => `${i ? 'L' : 'M'}${x(s)} ${y(v)}`).join(' ');
  t.line.setAttribute('d', line);
  t.area.setAttribute('d', `${line} L${x(pts.at(-1)[0])} ${H} L${x(pts[0][0])} ${H} Z`);
}

function setActive(name) {
  for (const [key, t] of Object.entries(tiles)) t.root.toggleAttribute('data-active', key === name);
}

/** Paints the final/partial result into the tiles. */
function renderTiles(r) {
  for (const k of ['download', 'upload']) {
    const t = tiles[k];
    const [n, u] = speed(r?.[k] ?? NaN);
    setText(t.num, n);
    setText(t.unit, u);
  }
  setText(tiles.download.loaded, r?.loadedDown != null ? `${ms(r.loadedDown)} ms` : '-');
  setText(tiles.upload.loaded, r?.loadedUp != null ? `${ms(r.loadedUp)} ms` : '-');
  setText(tiles.latency.num, ms(r?.latency));
  setText(tiles.jitter.num, ms(r?.jitter));
  setText(tiles.latency.range, r?.latencyMin != null ? `${ms(r.latencyMin)} / ${ms(r.latencyMax)} ms` : '-');
  setText(tiles.jitter.range, r?.jitter != null ? `${nf[2].format(r.jitter)} ms` : '-');
}

function setStatus(state, text) {
  els.status.dataset.state = state;
  setText(els.statusText, text);
}

function setRunning(running) {
  els.start.classList.toggle('stop', running);
  setText(els.start, running ? 'Stop' : lastResult ? 'Test again' : 'Start test');
}

const HISTORY_KEY = 'st:history';
let history = store.get(HISTORY_KEY, []);
if (!Array.isArray(history)) history = [];

const dayFmt = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });
const timeFmt = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' });

function cell(value, unit) {
  const td = document.createElement('td');
  td.textContent = value;
  if (value === '-') td.className = 'na';
  else if (unit) {
    const u = document.createElement('span');
    u.className = 'u';
    u.textContent = ` ${unit}`;
    td.append(u);
  }
  return td;
}

function renderHistory() {
  const rows = history.slice(0, 15);
  $('#history-empty').hidden = rows.length > 0;
  $('#history-table').hidden = rows.length === 0;
  $('#clear-history').disabled = rows.length === 0;
  $('#history-body').replaceChildren(...rows.map((h) => {
    const tr = document.createElement('tr');
    const when = document.createElement('td');
    when.className = 'when';
    for (const [cls, f] of [['d', dayFmt], ['t', timeFmt]]) {
      const s = document.createElement('span');
      s.className = cls;
      s.textContent = f.format(h.t);
      when.append(s);
    }
    const [dn, du] = speed(h.download ?? NaN);
    const [un, uu] = speed(h.upload ?? NaN);
    tr.append(when, cell(dn, du), cell(un, uu), cell(ms(h.latency), 'ms'), cell(ms(h.jitter), 'ms'));
    return tr;
  }));
}

function saveHistory(r) {
  history.unshift({
    t: Date.now(), download: r.download, upload: r.upload, latency: r.latency, jitter: r.jitter,
  });
  history = history.slice(0, 50);
  store.set(HISTORY_KEY, history);
  renderHistory();
}

let ctl = null;
let lastResult = null;

const handlers = {
  phase(name) {
    els.gauge.dataset.phase = name;
    setActive(name);
    if (name === 'latency') {
      setStatus('running', 'Measuring latency');
      gaugeStatic('Latency', '-', 'ms');
      gaugeReset();
    } else if (name === 'download' || name === 'upload') {
      setStatus('running', name === 'download' ? 'Testing download' : 'Testing upload');
      gaugeReset();
      gaugeSpeed(0);
      setText(els.label, name === 'download' ? 'Download' : 'Upload');
      series[name] = [];
      seriesTotal = settings.duration;
      drawSpark(name);
    }
  },
  latency(v) {
    setText(els.num, ms(v));
  },
  tick(phase, d) {
    gaugeSpeed(d.inst);
    const t = tiles[phase];
    const [n, u] = speed(d.avg ?? d.inst);
    setText(t.num, n);
    setText(t.unit, u);
    series[phase].push([d.elapsed, d.inst]);
    drawSpark(phase);
  },
  result(partial) {
    lastResult = partial;
    renderTiles(partial);
  },
};

async function start() {
  ctl = new AbortController();
  lastResult = null;
  renderTiles(null);
  series.download = []; series.upload = [];
  drawSpark('download'); drawSpark('upload');
  setRunning(true);

  try {
    const result = await runTest(settings, handlers, ctl.signal);
    lastResult = result;
    renderTiles(result);
    finishGauge(result);
    setStatus('done', 'Test complete');
    saveHistory(result);
  } catch (err) {
    if (ctl.signal.aborted) {
      setStatus('stopped', 'Stopped');
      els.gauge.dataset.phase = 'idle';
      gaugeStatic('Stopped', '-', unitName());
      gaugeReset();
    } else {
      console.error(err);
      setStatus('error', err instanceof Error ? err.message : 'Test failed');
      els.gauge.dataset.phase = 'idle';
      gaugeStatic('Failed', '-', unitName());
      gaugeReset();
    }
  } finally {
    ctl = null;
    setActive(null);
    setRunning(false);
  }
}

function finishGauge(r) {
  if (r.download != null) {
    els.gauge.dataset.phase = 'done';
    setText(els.label, 'Download');
    g.mode = 'speed';
    g.target = g.value = r.download;
    g.scale = g.scaleTarget = Math.max(g.scaleTarget, niceScale(r.download * 1.08));
    renderGauge();
  } else if (r.upload != null) {
    els.gauge.dataset.phase = 'upload';
    setText(els.label, 'Upload');
    g.mode = 'speed';
    g.target = g.value = r.upload;
    g.scale = g.scaleTarget = niceScale(r.upload * 1.08);
    renderGauge();
  } else {
    els.gauge.dataset.phase = 'idle';
    gaugeStatic('Latency', ms(r.latency), 'ms');
  }
}

function renderAll() {
  renderTiles(lastResult);
  renderHistory();
  if (!ctl) {
    if (g.mode === 'speed') renderGauge();
    else if (els.num.textContent === '-') setText(els.unit, unitName());
  }
}

async function loadInfo() {
  try {
    const res = await fetch('api/info', { cache: 'no-store' });
    const info = await res.json();
    setText($('#client'), info.ip || '-');
    setText($('#server'), info.server || location.host);
    if (info.version) setText($('#version'), `· v${info.version}`);
  } catch {
    setText($('#server'), location.host);
  }
}

els.start.addEventListener('click', () => (ctl ? ctl.abort() : start()));
addEventListener('pagehide', () => ctl?.abort());

bindTheme();
bindSettings();
gaugeStatic('Ready', '-', unitName());
renderGauge();
renderTiles(null);
renderHistory();
$('#clear-history').addEventListener('click', () => { history = []; store.set(HISTORY_KEY, history); renderHistory(); });
loadInfo();
