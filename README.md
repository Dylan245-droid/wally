# WAllY — Fountain-Coded File Transfer over WebTransport Datagrams

**Reliability without the reliability layer.**

WAllY is an experimental browser file-transfer project using fountain codes over unreliable WebTransport datagrams (QUIC/HTTP-3). The codec can reconstruct a file from sufficiently many suitable encoded symbols. A WebRTC fallback uses an unordered DataChannel configured without retransmissions; successful reconstruction and control delivery still depend on the limits and behavior of the implementation.

The experimental secure, resumable UI targets desktop Chrome with WebTransport. Legacy WebRTC code remains in the repository, but is not used by that UI because it does not yet implement the same security and resume protocol.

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
- **Browser engine**: in the UI, the full transfer engine (WebTransport pump, WASM codec, AES-GCM, IndexedDB checkpoints) runs in a dedicated Web Worker. Hidden or minimized tabs clamp main-thread timers and budget CPU; the Worker keeps full timer rate and leaves the UI thread free. `worker-client.js` is the main-thread facade; `client.js` remains runnable directly for tests and the WebRTC fallback.
- **Pipelining**: each file is split into 8 MiB waves; the next wave's main pass starts immediately while missing symbols of earlier waves are repaired via bitmaps from the receiver (up to 3 waves in flight). Feedback runs every 250 ms; a hole is retried after 800 ms and rescue starts only once the hole count stops shrinking.
- **Legacy fallback**: WebRTC DataChannels and HTTP signaling remain in the codebase; they are not part of the secure, resumable UI.
- **Codec**: orbit-fountain (LT + LDPC + HDPC rateless codes) compiled to WASM
- **Server**: room-based relay with in-memory session state; it forwards datagrams to other sessions in the room without storing file contents. Admission is not currently authenticated or limited to two participants.

## Deployment and local prototype

**https://wally-sigma-ten.vercel.app**

The experimental prototype is deployed from the `main` branch. Desktop Chrome is the first supported target. Rooms for the legacy signaling API use Upstash Redis when configured (`UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN`).

From the Vercel page, Chrome uses the **WebTransport relay on the project VPS** (`wally.nounconcept.com`, Let's Encrypt production certificate, QUIC on **UDP 443**) — no tricks needed.

The browser also attempts a second connection to the same host on UDP 4444. These are separate relay processes, not independently hosted network paths.

GitHub Actions deploys the VPS relay after both application and relay tests pass on a push to `main`. The VPS builds the exact tested revision with the checked-in Cargo lockfile, skips restarts when `server/` is unchanged, and restarts the secondary and primary services in sequence. Failed service/port checks restore the previous binary. A restart interrupts connections using that relay; transfer resumption remains subject to the documented limitations. The deployment key is restricted to a root-owned forced command, installed from `deploy/relay-deploy.sh`; changing this script in the repository requires an administrator to update that installed command. Vercel deploys the web application separately and is not gated by this workflow.

## Current status and security

The local prototype adds encrypted transport, acknowledged pause, and resumable WebTransport transfers. Completed waves are stored locally and verified before final confirmation; output is saved progressively. Decoding acknowledges a wave immediately and persistence runs in the background, but the final DONE is only sent after every wave is durably stored (`durability: 'strict'`) and the file manifest root is verified. A crash before a wave is persisted simply causes a resume to re-send that wave; the sender keeps its checkpoint until DONE. A sender must select the original file again when resuming. Browser storage may be unavailable, evicted, deleted, or run out of space; in such cases recovery cannot be guaranteed. WASM, WebCrypto, IndexedDB writes and the rateless pump run in a dedicated Worker in the browser; the share link fragment is `#wally4.<transferId>.<secret>` (secure wire format v3). On completion, verified files up to 128 MiB are downloaded automatically via a Blob; larger files keep the streaming “Enregistrer sous…” picker so a multi-gigabyte transfer is never held in memory. While a fresh result is displayed it is hidden from the stored-copies recovery list (it reappears after reload), avoiding duplicate save buttons for the same file. The UI still shows a warning when the page is hidden and the token bucket keeps a bounded burst on wake-up, but the Worker engine no longer depends on the foreground tab's timers.

The intended first supported platform is desktop Chrome, with a target of files up to 3 GB and recovery after browser or machine restarts. A simulated 3 GiB transfer passed a Chrome restart, streamed save and full manifest verification; its transport and save picker were simulated, so real two-computer validation remains outstanding. The experimental cryptographic protocol has **not** received independent security review.

The share link is a bearer capability: anyone obtaining its secret can attempt to participate. The displayed code confirms that both sides have the same link; it does not distinguish two holders of that link. The relay can deny service and observe traffic volume and timing. The current implementation has not been independently audited; do not rely on it for sensitive files until it has been reviewed. See [SECURITY-MODEL.md](SECURITY-MODEL.md) and [PLAN-REALISATION.md](PLAN-REALISATION.md).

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
npm run test:browser
```

Open `http://127.0.0.1:8787/` in Chrome/Edge. Create a room on one tab, open the shareable link on another.

The secure, resumable UI requires WebTransport and the Chrome file-system APIs. The legacy WebRTC implementation is not a security-equivalent fallback.

## Project Structure

```
wally/
├── PLAN.md              # Full handoff document (vision, phases, pitfalls)
├── README.md            # This file
├── server/              # Rust WebTransport relay and its Cargo.toml
│   └── src/main.rs
├── web/                 # Browser demo
│   ├── index.html       # Host/Guest UI (auto-detects WebTransport vs WebRTC)
│   ├── worker-client.js # Main-thread facade (Worker RPC or direct fallback)
│   ├── transfer-worker.js # Dedicated Worker hosting the transfer engine
│   ├── client.js        # WallySender/WallyReceiver (WebTransport datagrams)
│   ├── checkpoint-store.js # Encrypted IndexedDB checkpoints
│   ├── webrtc.js        # WebRTC fallback sender/receiver
│   ├── serve.mjs        # HTTP signaling + static file server
│   ├── pkg/             # orbit-transfer-wasm (compiled WASM)
│   └── dist/            # TS bindings
├── shared/
│   ├── frames.js        # Datagram framing protocol (META/FRAGMENT/DONE)
│   ├── secure-transfer.js # X25519/HKDF/AES-GCM datagram layer (v3)
│   └── file-manifest.js # Per-wave SHA-256 manifest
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

The local secure protocol (`#wally4.<transferId>.<secret>`) uses a random transfer identifier and a 256-bit secret in the URL fragment. Authenticated datagrams use ephemeral X25519, HKDF-SHA-256 and AES-GCM with fresh epochs and sequence numbers; the AAD authenticates the header. Long headers (89 bytes) carry the transfer id, epochs and public key for presence and META frames; once both peers are known, traffic uses a short header (13 bytes: type, 4-byte epoch tag, 64-bit sequence) with a 16-byte GCM tag. Datagrams are no longer padded to a fixed 1200-byte size: frame lengths are visible on the wire, while content, filename and manifest stay encrypted. META and DONE are retransmitted until acknowledged; pause is acknowledged as well. The local protocol is incompatible with the legacy unencrypted v2 framing and with the `#wally3` secure format. For assumptions and limitations, see [SECURITY-MODEL.md](SECURITY-MODEL.md).

WebTransport datagrams are MTU-limited (~1200 bytes). Fountain symbols can be larger, so each symbol is fragmented:

| Type      | First byte | Payload                                           |
|-----------|-----------|---------------------------------------------------|
| META      | `0x00`    | JSON `{filename, payloadLength, symbolSize, k, checksumHex, budget}` |
| FRAGMENT  | `0x01`    | `[esi:u32 LE][seq:u16 LE][nseq:u16 LE][offset:u32 LE][data...]` |
| DONE      | `0x02`    | (empty) — receiver confirms completion             |
| KEEPALIVE | `0x03`    | (empty) — keep session alive                       |
| META_ACK | `0x0a` | receiver acknowledges valid metadata |
| DONE_ACK | `0x0b` | sender acknowledges completion confirmation |
| PAUSE / PAUSE_ACK | `0x0d` / `0x0e` | pause and its acknowledgement |

## Performance

Historical results from simulated datagram loss, not a current benchmark or a guarantee for real networks:

| Size    | Symbol | Loss | Overhead | Result |
|---------|--------|------|----------|--------|
| 256 KB  | 4 KB   | 0%   | 1.00x    | ✅     |
| 256 KB  | 4 KB   | 10%  | 1.25–1.4x | ✅     |
| 1 MB    | 4 KB   | 10%  | 1.25x    | ✅     |
| 10 MB   | 8 KB   | 5%   | 1.31x    | ✅     |
| 10 MB   | 8 KB   | 0%   | 1.00x    | ✅     |

Current simulated benchmarks (25 Dec 2026, Node.js mock transport in `tests/waves.test.mjs` unless noted; these are local simulations, not Internet measurements):

| Scenario | Time | Throughput | Wire overhead (measured sent fragments/bytes) |
|----------|------|------------|-----------------------------------------------|
| 12 MiB, 0% loss | 4.2 s | 2.89 MiB/s | 1.000x |
| 12 MiB, 1% simulated loss | 5.3 s | 2.28 MiB/s | 1.039x |
| 12 MiB, 2% simulated loss | 5.3 s | 2.27 MiB/s | 1.078x |
| path B outage | 6.3 s | 1.89 MiB/s | 1.313x |
| 24 MiB, 336 ms RTT + 1% loss | 8.9 s | 2.71 MiB/s | 1.042x |
| secure + resume, 12 MiB, 0% loss | 4.4 s | 2.72 MiB/s | 1.043x (encrypted bytes) |
| secure + resume, 12 MiB, 2% loss | 6.5 s | 1.84 MiB/s | 1.123x |
| secure + resume, 24 MiB, 336 ms RTT + 1% loss | 10.6 s | 2.27 MiB/s | 1.095x |
| Chrome headless Worker, 24 MiB, 336 ms RTT + 1% loss | 9.3 s | 2.59 MiB/s | — |

The pre-fix code needed 84 s (0.14 MiB/s) for the 12 MiB / 2% loss case after the pacing loop collapsed to 32 syms/s. The target for the current work is a sustained **1.5 MiB/s useful** even with the two browser windows not simultaneously visible; a real two-machine Internet run is still required (and the 1 Dec 2026 real run collapsed after ~10 minutes for reasons that included the pacing bug and line conditions).

## Related Work

- **Orbit** (`../orbit/`) — sibling project with native QUIC transport, WebRTC bridge, and the fountain codec this project builds on.
- See `PLAN-REALISATION.md` for the current implementation plan and `PLAN.md` for the historical handoff.
