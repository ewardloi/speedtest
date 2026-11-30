# Speed Test

A minimal, self-hosted speed test: measures throughput, latency, jitter and latency under load
between a browser and **your** server (LAN, VPN, or internet).

- **Server:** Rust (axum), one ~1 MB static binary, `FROM scratch` Docker image
- **Frontend:** plain HTML / CSS / JS ES modules, no build step, no dependencies, no external requests
- **UI:** light / dark / system theme, responsive, history in `localStorage`

## Run

```sh
docker compose up -d --build
# open http://<server>:8080
```

Without Docker: `cargo run --release` (the `web/` folder is compiled into the binary).

## Configuration

| Variable          | Default   | Description                                              |
|-------------------|-----------|----------------------------------------------------------|
| `PORT`            | `8080`    | Listen port                                              |
| `HOST`            | `0.0.0.0` | Bind address (`::` for IPv6)                             |
| `MAX_DOWNLOAD_MB` | `2048`    | Upper bound for one download request                     |
| `MAX_UPLOAD_MB`   | `512`     | Upper bound for one upload request                       |
| `SERVER_NAME`     | *(Host)*  | Name shown in the UI                                     |
| `TRUST_PROXY`     | off       | `true` - client IP from `X-Forwarded-For` / `X-Real-IP`  |

## How it measures

| Metric   | Method |
|----------|--------|
| Latency / jitter | 12 sequential `GET /api/ping` over a warm connection; median, and mean absolute difference between consecutive samples. Uses Resource Timing (`requestStart -> responseStart`) when available. |
| Download | N parallel `fetch` streams; bytes counted from the `ReadableStream`. |
| Upload   | N parallel `XMLHttpRequest` POSTs (the only browser API with upload progress). |
| Latency under load | `/api/ping` probes every 250 ms during each transfer (bufferbloat). |

The first 1-2 s of each direction are excluded from the result (TCP slow start). Live numbers are a 1 s sliding window;
the final number is the average over the remaining time.

Sanity check against Chromium throttled to 100 / 20 Mbit/s with +20 ms: measured 97.0 / 19.7 Mbit/s, 20 ms.

## Behind a reverse proxy

Disable buffering and compression for `/api/`, otherwise numbers will be wrong:

```nginx
location / {
    proxy_pass http://127.0.0.1:8080;
    proxy_http_version 1.1;
    proxy_buffering off;
    proxy_request_buffering off;
    gzip off;
}
```

Serve the app at the **root of a host or with a trailing slash** (`/speed/`), since the frontend uses relative URLs.
Cloudflare-style proxies cap request sizes and buffer uploads, so test against the origin directly.
Note that HTTP/2 multiplexes all parallel streams over a single TCP connection, which can lower the result
on fast links; plain HTTP/1.1 on the LAN gives the most representative numbers.

## Limits

A browser tops out around 2-5 Gbit/s depending on CPU. For 10 GbE and above, use `iperf3` for the real ceiling and
this tool for quick checks from phones and laptops.

## Layout

```
src/main.rs     server (routes, streaming download, discarding upload, embedded assets)
web/            index.html, style.css, app.js (UI), engine.js (measurement), theme.js, favicon.svg
Dockerfile      multi-stage build -> scratch image
compose.yaml
```
