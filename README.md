# WAllY — Fountain-Coded File Transfer over WebTransport Datagrams

**Reliability without the reliability layer.**

WAllY transfers files over the public Internet using **rateless fountain codes** on top of **unreliable WebTransport datagrams** (QUIC/HTTP-3). Unlike WebRTC/SCTP which retransmits lost packets (causing head-of-line blocking), WAllY's fountain codec absorbs losses at the application layer — the sender simply emits more encoded symbols, and the receiver decodes from any subset that covers enough equations.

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
- **Server**: stateless datagram relay — forwards between 2 peers in a room, no buffering

## Live Demo (WebRTC fallback)

**https://wally-sigma-ten.vercel.app**

- Works in **any browser** (Chrome, Firefox, Safari, Edge)
- Uses WebRTC DataChannels when WebTransport is unavailable
- Signaling via HTTPS API on Vercel, rooms persisted in Upstash Redis (`UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN`)

From the Vercel page, Chrome uses the **WebTransport relay on the project VPS** (`wally.nounconcept.com`, Let's Encrypt production certificate, QUIC on **UDP 443**) — no tricks needed.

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
cd wally
cargo run --release -p wally-server

# 2. Start the HTTP signaling + static file server (Node.js)
node web/serve.mjs

# 3. Run tests
node tests/datagram.test.mjs
```

Open `http://127.0.0.1:8787/` in Chrome/Edge. Create a room on one tab, open the shareable link on another.

For browsers without WebTransport (Safari/Firefox), the page automatically falls back to WebRTC — just use the [Vercel-hosted version](https://wally-sigma-ten.vercel.app).

## Project Structure

```
wally/
├── PLAN.md              # Full handoff document (vision, phases, pitfalls)
├── README.md            # This file
├── Cargo.toml           # Workspace root (includes wally-server)
├── server/              # Rust WebTransport relay (web-transport-quinn)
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
├── paper/               # Paper 2 LaTeX (Phase 8)
└── tests/
    └── datagram.test.mjs  # End-to-end encoding/framing tests
```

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

Tested with simulated datagram loss:

| Size    | Symbol | Loss | Overhead | Result |
|---------|--------|------|----------|--------|
| 256 KB  | 4 KB   | 0%   | 1.00x    | ✅     |
| 256 KB  | 4 KB   | 10%  | 1.25–1.4x | ✅     |
| 1 MB    | 4 KB   | 10%  | 1.25x    | ✅     |
| 10 MB   | 8 KB   | 5%   | 1.31x    | ✅     |
| 10 MB   | 8 KB   | 0%   | 1.00x    | ✅     |

## Related Work

- **Orbit** (`../orbit/`) — sibling project with native QUIC transport, WebRTC bridge, and the fountain codec this project builds on.
- See `PLAN.md` for the full research plan, known pitfalls, and paper outline.
