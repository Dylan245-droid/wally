# WAllY — Fountain-Coded File Transfer over WebTransport Datagrams

**Reliability without the reliability layer.**

WAllY is an experimental browser file-transfer project using fountain codes over unreliable WebTransport datagrams (QUIC/HTTP-3). The codec can reconstruct a file from sufficiently many suitable encoded symbols. A WebRTC fallback uses an unordered DataChannel configured without retransmissions; successful reconstruction and control delivery still depend on the limits and behavior of the implementation.

**WebRTC fallback** is available for browsers without WebTransport support (Safari, Firefox). The WebRTC deployment is live on Vercel — see [Live Demo](#live-demo-webrtc-fallback).

## Architecture

```
Browser A ──┐
             ├──► Wally relay (QUIC/HTTP-3, UDP 443) ──┐
Browser B ──┘                                         ├──► Fountain codec (WASM)
                                                      │     encodes → fragments datagrams
                                                      │     datagrams → reassembles → decodes
                                                      └───► download
```

- **Transport**: WebTransport datagrams (unreliable, unordered, congestion-controlled QUIC)
- **Fallback**: WebRTC data channels (signaling via HTTP API, deployed on Vercel + Upstash Redis)
- **Codec**: orbit-fountain (LT + LDPC + HDPC rateless codes) compiled to WASM
- **Server**: room-based relay with in-memory session state; it forwards datagrams to other sessions in the room without storing file contents. Admission is not currently authenticated or limited to two participants.

## Live Demo (WebRTC fallback)

**https://wally-sigma-ten.vercel.app**

- Intended for browsers with WebTransport or WebRTC DataChannel support; browser compatibility has not yet been comprehensively tested.
- Uses WebRTC DataChannels when WebTransport is unavailable
- Signaling via HTTPS API on Vercel, rooms persisted in Upstash Redis (`UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN`)

From the Vercel page, Chrome uses the **WebTransport relay on the project VPS** (`wally.nounconcept.com`, Let's Encrypt production certificate, QUIC on **UDP 443**) — no tricks needed.

The browser also attempts a second connection to the same host on UDP 4444. These are separate relay processes, not independently hosted network paths.

## Current status and security

The v2 framing protocol has a per-transfer identifier and acknowledgements for META and DONE. WebTransport supports local cancellation and reads large input files one wave at a time. The receiver still assembles the full output in memory, and the codec runs on the main thread. Resume, remote cancellation and complete failure handling remain unfinished.

The intended first supported platform is desktop Chrome, with a target of files up to 10 GB and recovery after browser or machine restarts. Those capabilities, as well as end-to-end encryption and peer authentication, are planned and have not yet been demonstrated.

Rooms and metadata are not authenticated, and file contents are not end-to-end encrypted. A transfer identifier and a checksum are not security guarantees. Do not rely on the current implementation for confidential files or exposure to untrusted participants. See [PLAN-REALISATION.md](PLAN-REALISATION.md) for the work remaining and test limitations.

## Relay TLS modes (wally-server)

| Mode | Trigger | Use |
|---|---|---|
| **ACME** (Let's Encrypt, HTTP-01) | `WALLY_ACME_DOMAIN` set (options: `WALLY_ACME_EMAIL`, `WALLY_ACME_PRODUCTION=1`, `WALLY_ACME_CACHE`, `WALLY_HTTP01_PORT`, `WALLY_PORT`) | VPS / public deployments |
| **PEM files** | `WALLY_CERT_PEM` + `WALLY_KEY_PEM` | pre-issued certs (certbot) |
| **Self-signed, persisted** | default | local dev — `cert.pem`/`key.pem` are generated once and REUSED after restarts, so importing `cert.pem` into the OS trust store only needs to happen once (Chrome rejects re-generated keys in QUIC)

## Relay deployment (dedicated VPS)

Public relay: **`wally.nounconcept.com`** (A record → VPS `51.210.178.164`). systemd unit **`wally-relay`** runs `wally-server` with:

- **UDP 443** — QUIC/WebTransport datagrams (`WALLY_PORT=443`, `AmbientCapabilities=CAP_NET_BIND_SERVICE`)
- **TLS** — ACME mode: automatic Let's Encrypt issuance + renewal, persistent cache in `~/apps/wally/acme_cache` (`WALLY_ACME_DOMAIN`, `WALLY_ACME_PRODUCTION=1`, `WALLY_ACME_EMAIL`, `WALLY_ACME_CACHE`)
- **TCP 80** — nginx vhost (`sites-available/wally-relay`) proxies `/.well-known/acme-challenge/*` to the internal HTTP-01 responder (127.0.0.1:8081); everything else answers 404
- **Firewall** — `ufw allow 443/udp` **and** bypass conntrack for QUIC (conntrack marked inbound QUIC as `INVALID` and dropped 50 000+ packets): `wally-notrack.service` (oneshot, enabled) inserts `iptables -t raw -I PREROUTING -p udp --dport/--sport 443 -j CT --notrack` at boot via `/usr/local/bin/wally-notrack.sh` (idempotent)

```bash
systemctl status wally-relay     # QUIC endpoint listening on 0.0.0.0:443
journalctl -u wally-relay -f     # ACME events + WebTransport sessions
```

End-to-end validation (independent client): aioquic (Python) performs a full handshake — QUIC v1 + TLS 1.3 + ALPN `h3` + WebTransport extended CONNECT → **`:status 200`** from the relay (`~/apps/wally/wt_e2e.py` on the VPS).

## Quick Start (Local Dev)

```bash
# 1. Start the WebTransport relay server (Rust)
cargo run --release --manifest-path server/Cargo.toml

# 2. Start the HTTP signaling + static file server (Node.js)
node web/serve.mjs

# 3. Run tests
npm install
npm test
```

Open `http://127.0.0.1:8787/` in Chrome/Edge. Create a room on one tab, open the shareable link on another.

For browsers without WebTransport (Safari/Firefox), the page automatically falls back to WebRTC — just use the [Vercel-hosted version](https://wally-sigma-ten.vercel.app).

## Project Structure

```
wally/
├── PLAN.md              # Full handoff document (vision, phases, pitfalls)
├── README.md            # This file
├── server/              # Rust WebTransport relay and its Cargo.toml
│   └── src/main.rs
├── web/                 # Browser demo
│   ├── index.html       # Host/Guest UI (auto-detects WebTransport vs WebRTC)
│   ├── client.js        # WallySender/WallyReceiver (WebTransport datagrams)
│   ├── webrtc.js        # WebRTC fallback sender/receiver
│   ├── serve.mjs        # HTTP signaling + static file server
│   ├── pkg/             # orbit-transfer-wasm (compiled WASM)
│   └── dist/            # TS bindings
├── shared/
│   └── frames.js        # Datagram framing protocol (META/FRAGMENT/DONE)
├── api/
│   └── index.js         # Vercel serverless function (WebRTC deployment)
├── vercel.json          # Vercel deployment config
├── public/              # Vercel-served copies of browser files and WASM
├── .github/workflows/   # GitHub Actions test workflow
└── tests/               # Framing, API, invariants and simulated transfers
```

`api/index.js` serves files from `public/` first; changes to browser files or `shared/frames.js` must currently be synchronized to `public/` before deployment. The repository's `pkg/` contains the WASM module used by Node tests.

## Deployment

The public repository is [Dylan245-droid/wally](https://github.com/Dylan245-droid/wally). Pushes to its connected main branch trigger Vercel deployments; GitHub Actions runs `npm test` separately. Deployments are not currently gated on CI passing. The VPS relay is operated separately and is not updated by this pipeline.

## Framing Protocol

Protocol v2 wraps each transfer frame in a 17-byte envelope containing a
random 128-bit transfer identifier. META is retransmitted until acknowledged;
DONE is repeated until acknowledged. Participants must both use v2: older
clients do not interoperate. The identifier prevents accidental cross-transfer
mix-ups; it does not authenticate peers or encrypt data. Presence KEEPALIVE
remains unscoped and is not proof of authorization.

WebTransport datagrams are MTU-limited (~1200 bytes). Fountain symbols can be larger, so each symbol is fragmented:

| Type      | First byte | Payload                                           |
|-----------|-----------|---------------------------------------------------|
| META      | `0x00`    | JSON `{filename, payloadLength, symbolSize, k, checksumHex, budget}` |
| FRAGMENT  | `0x01`    | `[esi:u32 LE][seq:u16 LE][nseq:u16 LE][offset:u32 LE][data...]` |
| DONE      | `0x02`    | (empty) — receiver confirms completion             |
| KEEPALIVE | `0x03`    | (empty) — keep session alive                       |
| META_ACK | `0x0a` | receiver acknowledges valid metadata |
| DONE_ACK | `0x0b` | sender acknowledges completion confirmation |

## Performance

Historical results from simulated datagram loss, not a current benchmark or a guarantee for real networks:

| Size    | Symbol | Loss | Overhead | Result |
|---------|--------|------|----------|--------|
| 256 KB  | 4 KB   | 0%   | 1.00x    | ✅     |
| 256 KB  | 4 KB   | 10%  | 1.25–1.4x | ✅     |
| 1 MB    | 4 KB   | 10%  | 1.25x    | ✅     |
| 10 MB   | 8 KB   | 5%   | 1.31x    | ✅     |
| 10 MB   | 8 KB   | 0%   | 1.00x    | ✅     |

## Related Work

- **Orbit** (`../orbit/`) — sibling project with native QUIC transport, WebRTC bridge, and the fountain codec this project builds on.
- See `PLAN-REALISATION.md` for the current implementation plan and `PLAN.md` for the historical handoff.
