// WAlLY WebTransport relay — room-based datagram forwarding.
//
// Three TLS certificate modes (in order of preference):
//   1. ACME  (`WALLY_ACME_DOMAIN` set): Let's Encrypt via HTTP-01 challenge.
//      The HTTP-01 responder listens on `WALLY_HTTP01_PORT` (default 80); the
//      WebTransport/QUIC server listens on `WALLY_PORT` (default 443).
//      Certificates are cached in `WALLY_ACME_CACHE` (default ./acme_cache).
//   2. Files (`WALLY_CERT_PEM` + `WALLY_KEY_PEM` set): load PEM files directly
//      (e.g. pre-issued certbot output).
//   3. Self-signed fallback: load `cert.pem` + `key.pem` from the working
//      directory if they exist, otherwise generate and PERSIST both. Because
//      the key is stable across restarts, importing cert.pem into the OS
//      trust store only needs to happen once (Chrome rejects fresh certs).

use std::collections::HashMap;
use std::path::Path;
use std::sync::Arc;
use std::time::Instant;

use bytes::Bytes;
use futures::StreamExt;
use rustls::pki_types::{CertificateDer, PrivateKeyDer};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::Mutex;
use tokio::time::Duration;
use web_transport_quinn::proto::ConnectResponse;

type SharedState = Arc<Mutex<AppState>>;

struct Room {
    created_at: Instant,
    pending: usize,
    // (session_id, session) — ids make per-destination OUT accounting possible.
    sessions: Vec<(u64, web_transport_quinn::Session)>,
    // session_id -> datagrams forwarded TO that session (OUT leg accounting).
    out_counts: HashMap<u64, u64>,
}

// Unique id per accepted WebTransport session (readable per-session logs).
static SESSION_COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

impl Room {
    fn new() -> Self {
        Self {
            created_at: Instant::now(),
            pending: 0,
            sessions: Vec::new(),
            out_counts: HashMap::new(),
        }
    }
}

struct AppState {
    rooms: HashMap<String, Room>,
}

impl AppState {
    fn new() -> Self {
        Self {
            rooms: HashMap::new(),
        }
    }

    fn has_or_create(&mut self, room_id: &str) -> &mut Room {
        self.rooms.entry(room_id.to_string()).or_insert_with(Room::new)
    }

    // Reserve before accepting a session, so concurrent handshakes cannot
    // bypass the cap. Four slots allow a reconnect while old sessions expire.
    fn reserve(&mut self, room_id: &str) -> bool {
        const MAX_ROOMS: usize = 10_000;
        const MAX_ROOM_SESSIONS: usize = 4;
        if !self.rooms.contains_key(room_id) && self.rooms.len() >= MAX_ROOMS { return false; }
        let room = self.has_or_create(room_id);
        if room.sessions.len() + room.pending >= MAX_ROOM_SESSIONS { return false; }
        room.pending += 1;
        true
    }

    fn release_reservation(&mut self, room_id: &str) {
        if let Some(room) = self.rooms.get_mut(room_id) {
            room.pending = room.pending.saturating_sub(1);
            if room.pending == 0 && room.sessions.is_empty() { self.rooms.remove(room_id); }
        }
    }

    fn cleanup(&mut self) {
        let now = Instant::now();
        self.rooms
            .retain(|_, room| keep_room(now, room.created_at, room.pending, room.sessions.len()));
    }
}

fn keep_room(now: Instant, created_at: Instant, pending: usize, sessions: usize) -> bool {
    pending > 0 || sessions > 0 || now.duration_since(created_at) < Duration::from_secs(30 * 60)
}

/* -------------------------------------------------------------------------- */
/*                             Certificate modes                              */
/* -------------------------------------------------------------------------- */

fn env(name: &str) -> Option<String> {
    std::env::var(name).ok().filter(|v| !v.is_empty())
}

#[tokio::main]
async fn main() {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info")),
        )
        .init();

    let state: SharedState = Arc::new(Mutex::new(AppState::new()));

    // Periodic cleanup task
    {
        let state = state.clone();
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_secs(60)).await;
                let mut s = state.lock().await;
                s.cleanup();
            }
        });
    }

    let port: u16 = env("WALLY_PORT").and_then(|p| p.parse().ok()).unwrap_or(4443);
    let addr = std::net::SocketAddr::from(([0, 0, 0, 0], port));

    // --- Choose certificate mode ------------------------------------------------
    let (server, tls_desc) = if let Some(domain) = env("WALLY_ACME_DOMAIN") {
        // 1. Let's Encrypt ACME mode (production deployments)
        let production = env("WALLY_ACME_PRODUCTION")
            .map(|v| v == "1" || v.eq_ignore_ascii_case("true"))
            .unwrap_or(false);
        let email = env("WALLY_ACME_EMAIL")
            .unwrap_or_else(|| format!("admin@{}", domain));
        let cache_dir = env("WALLY_ACME_CACHE").unwrap_or_else(|| "./acme_cache".into());
        let http01_port: u16 = env("WALLY_HTTP01_PORT")
            .and_then(|p| p.parse().ok())
            .unwrap_or(80);

        let mut acme_state = rustls_acme::AcmeConfig::new([domain.clone()])
            .directory_lets_encrypt(production)
            .contact(vec![format!("mailto:{}", email)])
            .cache(rustls_acme::caches::DirCache::new(std::path::PathBuf::from(
                cache_dir.clone(),
            )))
            .challenge_type(rustls_acme::UseChallenge::Http01)
            .state();
        let resolver = acme_state.resolver();

        // Drive the ACME state machine and log progress/failures.
        tokio::spawn(async move {
            while let Some(event) = acme_state.next().await {
                match event {
                    Ok(ev) => tracing::info!("[acme] event: {:?}", ev),
                    Err(e) => tracing::error!("[acme] error: {:?}", e),
                }
            }
        });

        // Answer Let's Encrypt HTTP-01 validation on port 80.
        tokio::spawn(http01_challenge_server(resolver.clone(), http01_port));

        // Build the QUIC server with a resolver-backed rustls config: the
        // certificate is picked up dynamically as soon as ACME issues it.
        let resolver_for_config = resolver.clone();
        let tls = rustls::ServerConfig::builder_with_provider(Arc::new(
            rustls::crypto::aws_lc_rs::default_provider(),
        ))
        .with_protocol_versions(&[&rustls::version::TLS13])
        .unwrap()
        .with_no_client_auth()
        .with_cert_resolver(resolver_for_config);

        let mut tls_config = tls;
        tls_config.alpn_protocols = vec![web_transport_quinn::ALPN.as_bytes().to_vec()];
        let quic_config: quinn::crypto::rustls::QuicServerConfig = tls_config
            .try_into()
            .expect("rustls config must support QUIC");
        let mut server_config = quinn::ServerConfig::with_crypto(Arc::new(quic_config));
        server_config.transport_config(Arc::new(quinn::TransportConfig::default()));

        let endpoint = quinn::Endpoint::server(server_config, addr)
            .expect("failed to bind QUIC endpoint");
        (web_transport_quinn::Server::new(endpoint), "acme".to_string())
    } else if let (Some(cert_path), Some(key_path)) = (env("WALLY_CERT_PEM"), env("WALLY_KEY_PEM")) {
        // 2. Explicit PEM files (e.g. manually provisioned certbot output)
        let (chain, key) = load_pem_files(&cert_path, &key_path);
        (
            build_server(addr, chain, key),
            format!("files {} {}", cert_path, key_path),
        )
    } else {
        // 3. Self-signed, persisted across restarts (local development)
        let (chain, key) = load_or_create_self_signed();
        (
            build_server(addr, chain, key),
            "self-signed (cert.pem/key.pem)".to_string(),
        )
    };

    tracing::info!(
        "Wally WebTransport server listening on {} — TLS mode: {}",
        addr,
        tls_desc
    );
    tracing::info!("HTTP signaling server: run `node ../web/serve.mjs` (port 8787)");

    // Accept loop: each Request needs to be accepted or rejected.
    let mut server = server;
    while let Some(request) = server.accept().await {
        let state = state.clone();
        tokio::spawn(async move {
            handle_wt_request(request, state).await;
        });
    }
}

fn build_server(addr: std::net::SocketAddr, chain: Vec<CertificateDer<'static>>, key: PrivateKeyDer<'static>) -> web_transport_quinn::Server {
    web_transport_quinn::ServerBuilder::new()
        .with_addr(addr)
        .with_certificate(chain, key)
        .expect("Failed to build WebTransport server")
}

fn load_pem_files(cert_path: &str, key_path: &str) -> (Vec<CertificateDer<'static>>, PrivateKeyDer<'static>) {
    let cert_bytes = std::fs::read(cert_path).expect("failed to read cert PEM");
    let key_bytes = std::fs::read(key_path).expect("failed to read key PEM");

    let mut reader = std::io::BufReader::new(cert_bytes.as_slice());
    let chain: Vec<CertificateDer<'static>> = rustls_pemfile::certs(&mut reader)
        .collect::<Result<_, _>>()
        .expect("failed to parse certificate PEM");
    assert!(!chain.is_empty(), "cert PEM contains no certificates");

    let mut key_reader = std::io::BufReader::new(key_bytes.as_slice());
    let key = rustls_pemfile::private_key(&mut key_reader)
        .expect("failed to parse key PEM")
        .expect("key PEM contains no private key");
    (chain, key)
}

/// Loads `cert.pem` + `key.pem` from the current directory; generates and
/// persists them if missing (so the OS trust-store import stays valid).
fn load_or_create_self_signed() -> (Vec<CertificateDer<'static>>, PrivateKeyDer<'static>) {
    let cert_path = Path::new("cert.pem");
    let key_path = Path::new("key.pem");
    if cert_path.exists() && key_path.exists() {
        match std::panic::catch_unwind(|| load_pem_files("cert.pem", "key.pem")) {
            Ok((chain, key)) => {
                tracing::info!("Loaded persisted self-signed certificate (cert.pem + key.pem)");
                return (chain, key);
            }
            Err(_) => {
                tracing::warn!("Failed to parse existing cert.pem/key.pem — regenerating");
            }
        }
    }

    // Generate a self-signed RSA certificate for localhost (Chrome-compatible).
    let key_pair = rcgen::KeyPair::generate_rsa_for(&rcgen::PKCS_RSA_SHA256, rcgen::RsaKeySize::_2048)
        .expect("Failed to generate RSA key pair");

    let mut params: rcgen::CertificateParams = Default::default();
    params.not_before = rcgen::date_time_ymd(2024, 1, 1);
    params.not_after = rcgen::date_time_ymd(2035, 12, 31);
    params.subject_alt_names = vec![
        rcgen::SanType::DnsName("localhost".try_into().unwrap()),
        rcgen::SanType::IpAddress("127.0.0.1".parse().unwrap()),
        rcgen::SanType::IpAddress("::1".parse().unwrap()),
    ];
    let cert = params.self_signed(&key_pair).expect("Failed to sign certificate");

    let cert_der = rustls::pki_types::CertificateDer::from(cert.der().to_vec());
    let key_der = rustls::pki_types::PrivateKeyDer::Pkcs8(
        rustls::pki_types::PrivatePkcs8KeyDer::from(key_pair.serialize_der().to_owned()),
    );

    // Persist BOTH files so restarts reuse the same key pair.
    let cert_pem = pem_rfc7468::encode_string(
        "CERTIFICATE",
        pem_rfc7468::LineEnding::LF,
        cert_der.as_ref(),
    )
    .expect("Failed to encode certificate PEM");
    let key_pem = pem_rfc7468::encode_string(
        "PRIVATE KEY",
        pem_rfc7468::LineEnding::LF,
        key_pair.serialize_der().as_ref(),
    )
    .expect("Failed to encode key PEM");
    std::fs::write(cert_path, cert_pem).expect("Failed to write cert.pem");
    std::fs::write(key_path, key_pem).expect("Failed to write key.pem");
    tracing::info!("Generated NEW self-signed RSA certificate — cert.pem + key.pem written; import cert.pem into the OS trust store for Chrome");

    (vec![cert_der], key_der)
}

/// Minimal HTTP-01 challenge responder (`/.well-known/acme-challenge/<token>`).
async fn http01_challenge_server(
    resolver: Arc<rustls_acme::ResolvesServerCertAcme>,
    port: u16,
) {
    let listener = match TcpListener::bind(("0.0.0.0", port)).await {
        Ok(l) => l,
        Err(e) => {
            tracing::error!("[http01] bind {} failed: {}", port, e);
            return;
        }
    };
    tracing::info!("[http01] listening on 0.0.0.0:{}", port);

    loop {
        let (mut sock, peer) = match listener.accept().await {
            Ok(v) => v,
            Err(e) => {
                tracing::warn!("[http01] accept error: {}", e);
                continue;
            }
        };
        let resolver = resolver.clone();
        tokio::spawn(async move {
            let mut buf = vec![0u8; 8192];
            let n = match tokio::time::timeout(Duration::from_secs(5), sock.read(&mut buf)).await {
                Ok(Ok(n)) => n,
                _ => return,
            };
            // Own the path string so `buf` can be reused for the drain below.
            let path = {
                let head = String::from_utf8_lossy(&buf[..n]);
                head.split_whitespace().nth(1).unwrap_or("/").to_owned()
            };

            let (status, body) = match path.strip_prefix("/.well-known/acme-challenge/") {
                Some(token) => {
                    let token = token.split('?').next().unwrap_or(token);
                    match resolver.get_http_01_key_auth(token) {
                        Some(key_auth) => ("200 OK", key_auth),
                        None => ("404 Not Found", String::new()),
                    }
                }
                None => ("404 Not Found", String::new()),
            };

            let response = format!(
                "HTTP/1.1 {status}\r\ncontent-type: application/octet-stream\r\nconnection: close\r\ncontent-length: {}\r\n\r\n{}",
                body.len(),
                body
            );
            // Answer immediately — a keep-alive proxy never sends EOF, so we
            // must not wait for it before responding (doing so caused 504s).
            let _ = sock.write_all(response.as_bytes()).await;
            let _ = sock.shutdown().await;
            tracing::debug!("[http01] {} -> {} {}", peer, status, path);
        });
    }
}

/* -------------------------------------------------------------------------- */
/*                             Relay (unchanged)                              */
/* -------------------------------------------------------------------------- */

async fn handle_wt_request(request: web_transport_quinn::Request, state: SharedState) {
    // Extract room_id from the URL query string.
    let query = request.url.query().unwrap_or("");
    let room_id: Option<String> = url::form_urlencoded::parse(query.as_bytes())
        .find(|(k, _)| k == "room")
        .map(|(_, v)| v.to_string());

    if !room_id.as_ref().is_some_and(|id| !id.is_empty() && id.len() <= 128 && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')) {
        tracing::warn!("Invalid room identifier, rejecting");
        let _ = request.reject(http::StatusCode::BAD_REQUEST).await;
        return;
    }

    let room_id = room_id.unwrap();
    if !state.lock().await.reserve(&room_id) {
        tracing::warn!("Room or relay session capacity reached");
        let _ = request.reject(http::StatusCode::TOO_MANY_REQUESTS).await;
        return;
    }
    let session = match request.respond(ConnectResponse::OK).await {
        Ok(session) => session,
        Err(e) => {
            tracing::error!("Failed to accept session: {}", e);
            state.lock().await.release_reservation(&room_id);
            return;
        }
    };

    let session_id = SESSION_COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1;

    // Register session ...
    {
        let mut s = state.lock().await;
        let room = s.has_or_create(&room_id);
        room.pending = room.pending.saturating_sub(1);
        room.sessions.push((session_id, session.clone()));
        let total = room.sessions.len();
        tracing::info!(
            "session #{} joined room {} ({} peer(s) registered)",
            session_id, room_id, total
        );
        if total == 2 {
            tracing::info!("Room {} has 2 peers — relaying datagrams", room_id);
        }
    }

    // Relay datagrams between peers for the WHOLE session lifetime. This must
    // be awaited here (the outer accept loop spawns one task per request) —
    // spawning this loop and immediately unregistering the session kept the
    // room permanently empty, so no datagram was ever forwarded.
    datagram_relay_loop(session.clone(), state.clone(), room_id.clone(), session_id).await;

    // Session disconnected: remove it from the room.
    let mut s = state.lock().await;
    if let Some(room) = s.rooms.get_mut(&room_id) {
        room.sessions.retain(|p| p.1 != session);
    }
}

async fn datagram_relay_loop(
    session: web_transport_quinn::Session,
    state: SharedState,
    room_id: String,
    session_id: u64,
) {
    let mut received: u64 = 0;
    loop {
        match session.read_datagram().await {
            Ok(data) => {
                if data.len() > 1200 { continue; }
                received += 1;
                if received == 1 {
                    tracing::info!(
                        "session #{}: FIRST datagram received ({} bytes) — forwarding to peers",
                        session_id, data.len()
                    );
                } else if received % 500 == 0 {
                    tracing::info!(
                        "session #{}: {} datagrams received so far",
                        session_id, received
                    );
                }
                // Forward to other peers in the room, counting the OUT leg
                // per destination: comparing IN and OUT ticks during a line
                // collapse discriminates the starved direction (uplink vs
                // downlink vs receiver path).
                let mut s = state.lock().await;
                if let Some(room) = s.rooms.get_mut(&room_id) {
                    for (peer_id, peer) in &room.sessions {
                        if *peer != session {
                            let out = room
                                .out_counts
                                .entry(*peer_id)
                                .and_modify(|c| *c += 1)
                                .or_insert(1);
                            if *out % 500 == 0 {
                                tracing::info!(
                                    "session #{}: {} datagrams forwarded so far (OUT leg)",
                                    peer_id, out
                                );
                            }
                            if let Err(e) = peer.send_datagram(Bytes::copy_from_slice(&data)) {
                                tracing::warn!("Failed to forward datagram: {}", e);
                            }
                        }
                    }
                }
            }
            Err(e) => {
                tracing::warn!("Datagram read error: {}", e);
                break;
            }
        }
    }

    // Clean up: remove this session from the room.
    let mut s = state.lock().await;
    if let Some(room) = s.rooms.get_mut(&room_id) {
        room.sessions.retain(|p| p.1 != session);
    }
    let out_total = s
        .rooms
        .get(&room_id)
        .and_then(|r| r.out_counts.get(&session_id))
        .copied()
        .unwrap_or(0);
    tracing::info!(
        "session #{} disconnected: {} datagrams received from it, {} forwarded to it (OUT); room {} now has {} peer(s)",
        session_id,
        received,
        out_total,
        room_id,
        s.rooms
            .get(&room_id)
            .map(|r| r.sessions.len())
            .unwrap_or(0)
    );
    if s.rooms.get(&room_id).is_some_and(|room| room.sessions.is_empty() && room.pending == 0) {
        s.rooms.remove(&room_id);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn active_rooms_survive_the_expiration_delay() {
        let now = Instant::now();
        let old = now - Duration::from_secs(31 * 60);
        assert!(keep_room(now, old, 0, 1));
        assert!(keep_room(now, old, 1, 0));
        assert!(!keep_room(now, old, 0, 0));
        assert!(keep_room(now, now, 0, 0));
    }

    #[test]
    fn concurrent_reservations_are_bounded_and_released() {
        let mut state = AppState::new();
        for _ in 0..4 { assert!(state.reserve("room")); }
        assert!(!state.reserve("room"));
        state.release_reservation("room");
        assert!(state.reserve("room"));
        for _ in 0..4 { state.release_reservation("room"); }
        assert!(!state.rooms.contains_key("room"));
    }
}
