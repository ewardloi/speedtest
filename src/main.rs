use std::{
    collections::HashMap,
    convert::Infallible,
    hash::{DefaultHasher, Hash, Hasher},
    io::{Read, Write},
    net::SocketAddr,
    process::ExitCode,
    sync::Arc,
    time::Duration,
};

use axum::{
    Router,
    body::Body,
    extract::{ConnectInfo, RawQuery, Request, State},
    http::{HeaderMap, HeaderValue, StatusCode, header},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::get,
    serve::ListenerExt,
};
use bytes::Bytes;
use futures_util::{StreamExt, stream};
use tokio::net::TcpListener;

const VERSION: &str = env!("CARGO_PKG_VERSION");

const PAYLOAD_SIZE: usize = 16 << 20;
const WRITE_CHUNK: usize = 1 << 20;
const DEFAULT_DOWNLOAD: u64 = 128 << 20;

const FILES: &[(&str, &str, &[u8])] = &[
    ("/index.html", "text/html; charset=utf-8", include_bytes!("../web/index.html")),
    ("/style.css", "text/css; charset=utf-8", include_bytes!("../web/style.css")),
    ("/app.js", "text/javascript; charset=utf-8", include_bytes!("../web/app.js")),
    ("/engine.js", "text/javascript; charset=utf-8", include_bytes!("../web/engine.js")),
    ("/theme.js", "text/javascript; charset=utf-8", include_bytes!("../web/theme.js")),
    ("/favicon.svg", "image/svg+xml", include_bytes!("../web/favicon.svg")),
];

struct Asset {
    body: &'static [u8],
    content_type: &'static str,
    etag: String,
}

struct AppState {
    payload: Bytes,
    max_download: u64,
    max_upload: u64,
    trust_proxy: bool,
    server_name: Option<String>,
    assets: HashMap<&'static str, Asset>,
}

type Shared = Arc<AppState>;

#[tokio::main]
async fn main() -> ExitCode {
    let port = env_str("PORT").unwrap_or_else(|| "8080".into());

    if std::env::args().any(|a| a == "-healthcheck" || a == "--healthcheck") {
        return healthcheck(&port);
    }

    match run(port).await {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("error: {e}");
            ExitCode::FAILURE
        }
    }
}

async fn run(port: String) -> Result<(), Box<dyn std::error::Error>> {
    let mut payload = vec![0u8; PAYLOAD_SIZE];
    getrandom::fill(&mut payload)?;

    let state: Shared = Arc::new(AppState {
        payload: Bytes::from(payload),
        max_download: env_u64("MAX_DOWNLOAD_MB", 2048) << 20,
        max_upload: env_u64("MAX_UPLOAD_MB", 512) << 20,
        trust_proxy: matches!(env_str("TRUST_PROXY").as_deref(), Some("1" | "true")),
        server_name: env_str("SERVER_NAME"),
        assets: FILES
            .iter()
            .map(|&(path, content_type, body)| {
                let mut h = DefaultHasher::new();
                body.hash(&mut h);
                (path, Asset { body, content_type, etag: format!("\"{:016x}\"", h.finish()) })
            })
            .collect(),
    });

    let app = Router::new()
        .route("/api/ping", get(ping))
        .route("/api/download", get(download))
        .route("/api/upload", axum::routing::post(upload))
        .route("/api/info", get(info))
        .route("/healthz", get(|| async { "ok" }))
        .fallback(get(static_files))
        .layer(middleware::from_fn(headers))
        .with_state(state.clone());

    let host = env_str("HOST").unwrap_or_else(|| "0.0.0.0".into());
    let addr = if host.contains(':') { format!("[{host}]:{port}") } else { format!("{host}:{port}") };
    let listener = TcpListener::bind(&addr).await?.tap_io(|tcp| {
        let _ = tcp.set_nodelay(true);
    });

    eprintln!(
        "speedtest {VERSION} listening on {addr} (max download {} MiB, max upload {} MiB)",
        state.max_download >> 20,
        state.max_upload >> 20
    );

    let (tx, mut rx_graceful) = tokio::sync::watch::channel(false);
    let mut rx_deadline = rx_graceful.clone();
    tokio::spawn(async move {
        shutdown_signal().await;
        let _ = tx.send(true);
    });

    let server = axum::serve(listener, app.into_make_service_with_connect_info::<SocketAddr>())
        .with_graceful_shutdown(async move {
            let _ = rx_graceful.wait_for(|stop| *stop).await;
        });

    tokio::select! {
        res = server => res?,
        _ = async {
            let _ = rx_deadline.wait_for(|stop| *stop).await;
            tokio::time::sleep(Duration::from_secs(5)).await;
        } => {}
    }
    Ok(())
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };

    #[cfg(unix)]
    let term = async {
        if let Ok(mut s) = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            s.recv().await;
        }
    };

    #[cfg(not(unix))]
    let term = std::future::pending::<()>();
    tokio::select! { _ = ctrl_c => {}, _ = term => {} }
}

async fn headers(req: Request, next: Next) -> Response {
    let no_store = req.uri().path().starts_with("/api/") || req.uri().path() == "/healthz";
    let mut res = next.run(req).await;
    let h = res.headers_mut();
    h.insert("x-content-type-options", HeaderValue::from_static("nosniff"));
    h.insert("referrer-policy", HeaderValue::from_static("no-referrer"));
    h.insert("x-frame-options", HeaderValue::from_static("DENY"));
    h.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static(
            "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; \
             connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
        ),
    );
    if no_store {
        h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store, no-transform"));
    }
    res
}

async fn static_files(State(st): State<Shared>, req: Request) -> Response {
    let path = match req.uri().path() {
        "/" => "/index.html",
        p => p,
    };
    let Some(asset) = st.assets.get(path) else {
        return StatusCode::NOT_FOUND.into_response();
    };

    let fresh = req
        .headers()
        .get(header::IF_NONE_MATCH)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.split(',').any(|t| t.trim() == asset.etag || t.trim() == "*"));
    let status = if fresh { StatusCode::NOT_MODIFIED } else { StatusCode::OK };
    let body = if fresh { Body::empty() } else { Body::from(asset.body) };

    (
        status,
        [
            (header::CONTENT_TYPE, asset.content_type),
            (header::ETAG, asset.etag.as_str()),
            (header::CACHE_CONTROL, "no-cache"),
        ],
        body,
    )
        .into_response()
}

async fn ping() -> StatusCode {
    StatusCode::NO_CONTENT
}

async fn download(State(st): State<Shared>, RawQuery(query): RawQuery) -> Response {
    let wanted = query
        .as_deref()
        .and_then(|q| query_param(q, "bytes"))
        .and_then(|v| v.parse::<u64>().ok())
        .filter(|&n| n > 0)
        .unwrap_or(DEFAULT_DOWNLOAD);
    let total = wanted.min(st.max_download);

    let mut rnd = [0u8; 4];
    let _ = getrandom::fill(&mut rnd);
    let len = st.payload.len();
    let start = (u32::from_le_bytes(rnd) as usize % (len / 4096)) * 4096;

    let payload = st.payload.clone();
    let body = Body::from_stream(stream::unfold((start, total), move |(off, remaining)| {
        let payload = payload.clone();
        async move {
            if remaining == 0 {
                return None;
            }
            let end = (off + WRITE_CHUNK).min(len);
            let take = ((end - off) as u64).min(remaining) as usize;
            let chunk = payload.slice(off..off + take);
            Some((Ok::<Bytes, Infallible>(chunk), ((off + take) % len, remaining - take as u64)))
        }
    }));

    (
        [
            (header::CONTENT_TYPE, "application/octet-stream".to_string()),
            (header::CONTENT_LENGTH, total.to_string()),
            (header::CONTENT_ENCODING, "identity".to_string()),
        ],
        body,
    )
        .into_response()
}

async fn upload(State(st): State<Shared>, body: Body) -> Response {
    let mut stream = body.into_data_stream();
    let mut received: u64 = 0;
    while let Some(chunk) = stream.next().await {
        match chunk {
            Ok(c) => {
                received += c.len() as u64;
                if received > st.max_upload {
                    return StatusCode::PAYLOAD_TOO_LARGE.into_response();
                }
            }
            Err(_) => return StatusCode::BAD_REQUEST.into_response(),
        }
    }
    (StatusCode::NO_CONTENT, [("x-received-bytes", received.to_string())]).into_response()
}

async fn info(
    State(st): State<Shared>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
) -> Response {
    let forwarded = st
        .trust_proxy
        .then(|| {
            let get = |name: &str| headers.get(name).and_then(|v| v.to_str().ok());
            get("x-forwarded-for")
                .and_then(|v| v.split(',').next())
                .or_else(|| get("x-real-ip"))
                .map(|s| s.trim().to_owned())
        })
        .flatten();

    let ip = forwarded.unwrap_or_else(|| peer.ip().to_canonical().to_string());
    let server = st
        .server_name
        .clone()
        .or_else(|| headers.get(header::HOST).and_then(|v| v.to_str().ok()).map(str::to_owned))
        .unwrap_or_default();

    let json = serde_json::json!({ "ip": ip, "server": server, "version": VERSION });
    ([(header::CONTENT_TYPE, "application/json")], json.to_string()).into_response()
}

fn healthcheck(port: &str) -> ExitCode {
    let addr: SocketAddr = match format!("127.0.0.1:{port}").parse() {
        Ok(a) => a,
        Err(_) => return ExitCode::FAILURE,
    };
    let Ok(mut conn) = std::net::TcpStream::connect_timeout(&addr, Duration::from_secs(3)) else {
        return ExitCode::FAILURE;
    };
    let _ = conn.set_read_timeout(Some(Duration::from_secs(3)));
    if conn
        .write_all(b"GET /healthz HTTP/1.0\r\nHost: localhost\r\n\r\n")
        .is_err()
    {
        return ExitCode::FAILURE;
    }
    let mut buf = [0u8; 32];
    let n = conn.read(&mut buf).unwrap_or(0);
    if buf[..n].windows(5).any(|w| w == b" 200 ") {
        ExitCode::SUCCESS
    } else {
        ExitCode::FAILURE
    }
}

fn query_param<'a>(query: &'a str, key: &str) -> Option<&'a str> {
    query
        .split('&')
        .find_map(|kv| kv.strip_prefix(key)?.strip_prefix('='))
}

fn env_str(key: &str) -> Option<String> {
    std::env::var(key).ok().filter(|v| !v.is_empty())
}

fn env_u64(key: &str, default: u64) -> u64 {
    env_str(key).and_then(|v| v.parse().ok()).filter(|&v| v > 0).unwrap_or(default)
}
