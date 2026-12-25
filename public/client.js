// WAllY client library: WebTransport datagram transport + fountain codec.
//
// Exports:
//   - WallySender  : encodes a payload, fragments symbols into datagrams, sends via WebTransport
//   - WallyReceiver: receives datagrams, reassembles fragments, feeds into the fountain decoder
//   - WallyRoomClient: connects to the WebTransport relay, handles room signaling
//
// Uses orbit-transfer-wasm (OrbitEncoder/OrbitDecoder) for the fountain codec.

import init from "../pkg/orbit_wasm.js";
import { Fountain, Decoder } from "../pkg/orbit_wasm.js";
import { createFileManifest, hashBytes, manifestRootFromHashes } from "../shared/file-manifest.js";
import { SECURE_FRAGMENT_PAYLOAD } from "../shared/secure-transfer.js";
import {
  FRAME_META,
  FRAME_FRAGMENT,
  FRAME_DONE,
  FRAME_KEEPALIVE,
  FRAME_PROGRESS,
  FRAME_WAVEDONE,
  FRAME_WAVE,
  FRAME_WAVEBITMAP,
  FRAME_META_ACK,
  FRAME_DONE_ACK,
  FRAME_PAUSE,
  FRAME_PAUSE_ACK,
  FRAGMENT_HEADER_SIZE,
  FRAGMENT_MAX_PAYLOAD,
  MAX_DATAGRAM_SIZE,
  WAVE_K,
  WAVE_SYMBOL_SIZE,
  WAVE_THRESHOLD,
  WAVE_BITMAP_BYTES,
  encodeMeta,
  encodeFragment,
  validFragment,
  validMeta,
  sameMeta,
  encodeDone,
  encodeKeepalive,
  encodeProgress,
  decodeProgress,
  encodeWaveDone,
  decodeWaveDone,
  encodeWaveHeader,
  decodeWaveHeader,
  encodeWaveBitmap,
  decodeWaveBitmap,
  frameType,
  newTransferId,
  encodeTransfer,
  decodeTransfer,
} from "../shared/frames.js";

// Small pacing helper.
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Pump rate ceiling (syms/s). Probed live (run 10:16): the pipe delivers
// ~0.5–1.9 MiB/s and the flood phases (blind probes climbing to 300000) were
// pure self-congestion — the LAST missing symbols only landed seconds AFTER
// the flood stopped, when the queues drained. Stay well inside the range the
// pipe actually delivers and let the pump grow on real drain evidence.
const PUMP_RATE_CAP = 1536;
// Never let the pump collapse below 0.5 MiB/s of symbol payload. The old
// AIMD floor of 32 syms/s (0.125 MiB/s) was reached after ~1.5 s of mild loss:
// rescue duplicates counted as "waste", halving the rate every 500 ms even
// though the line was healthy.
const PUMP_RATE_FLOOR = 128;
// One-step bounded blind probe: when PROGRESS frames go missing we raise the
// rate once to a safe ceiling. Exponential ×1.5 climbing fed the flood spiral
// (no PROGRESS → blast → receiver's return path chokes → still no PROGRESS).
const BLIND_PROBE_RATE = 256;
// Only a severe loss/congestion signal backs off. At 1–2 % fragment loss the
// observed fragment waste is ~6–8 %; the bitmap rescue absorbs it.
const SEVERE_WASTE = 0.35;
// Receiver silence handling: the receiver announces itself every 300 ms and
// reports progress every 500 ms. A disconnected receiver must not keep the
// sender pouring datagrams into the void (Dec 1 run: 34 500 wasted datagrams
// in 3.5 min after the receiver tab closed).
const RECEIVER_SILENT_MS = 4000;
const RECEIVER_GONE_MS = 25000;
// Rescue feedback freshness: wait for a bitmap emitted after the main pass
// instead of chasing the stale snapshot (which re-sent 125–400 in-flight
// symbols per wave even with zero loss).
const RESCUE_BITMAP_GRACE_MS = 850;
const RESCUE_BITMAP_WAIT_MS = 650;
// Pipelining: start the next wave's main pass before the previous wave is
// acknowledged, hidden behind a bounded feedback settle delay. Rescue holes
// and ack waits overlap the following wave instead of stalling the pump.
const PIPELINE_WINDOW = 3;
const RESCUE_SETTLE_MS = 450;
const PROGRESS_INTERVAL_MS = 250;
// A missing symbol is re-queued only after this delay: bitmaps every 250 ms
// can still reflect an earlier RTT, and re-queuing the same holes on every
// snapshot flooded the pump and inflated guard counts on slow/lossy links.
const HOLE_RETRY_MS = 800;
// Wait for the bitmap's hole count to stop shrinking before injecting holes:
// a fast sender can outrun the receiver's decrypt queue or the RTT, and the
// first snapshots after the main pass still show in-flight symbols as holes.
const RESCUE_STABLE_MAX_MS = 2500;

// Load wasm once.
let wasmReady = null;
export async function loadWASM() {
  if (wasmReady) return wasmReady;
  wasmReady = init();
  return wasmReady;
}

// Re-export the WASM codec wrappers for convenience.
export { Fountain as OrbitEncoder, Decoder as OrbitDecoder };

const DEFAULT_SYMBOL_SIZE = 4096; // 4 KB symbols → fits in ~4 datagrams
const DEFAULT_BUDGET = 10000; // max symbols to encode

// Multi-relay MVP (§12.4 item 5): each QUIC session = one congestion window
// = one slice of the pipe; relay nº 2 = same host, second UDP port.
const SECONDARY_RELAY_PORT = 4444;
// Bulk round-robin eligibility: receiver keepalives must be fresher than
// this on a path, otherwise the path is treated as dead for bulk traffic.
const PATH_FRESH_MS = 3000;
// Secondary relay connect budget: a miss just degrades to single-path mode.
const SECONDARY_READY_TIMEOUT = 8000;

/** Derives the relay nº 2 URL from the primary server URL:
 * same host, port +1 (dev 8787 → 8788, prod 443 → explicit 4444). */
function deriveSecondaryUrl(serverUrl) {
  try {
    const u = new URL(serverUrl);
    u.port = u.port ? String(Number(u.port) + 1) : String(SECONDARY_RELAY_PORT);
    return u.toString();
  } catch {
    return null;
  }
}

/**
 * WallySender encodes a payload with the fountain codec and sends it
 * over a WebTransport session as fragmented datagrams.
 */
export class WallySender {
  constructor(opts = {}) {
    this.opts = {
      symbolSize: opts.symbolSize ?? DEFAULT_SYMBOL_SIZE,
      budget: opts.budget ?? DEFAULT_BUDGET,
      filename: opts.filename ?? "transfer.bin",
      onLog: opts.onLog ?? (() => {}),
      onProgress: opts.onProgress ?? (() => {}),
      checkpoint: opts.checkpoint ?? null,
      secure: opts.secure ?? null,
      onPreparationProgress: opts.onPreparationProgress ?? (() => {}),
      onStatus: opts.onStatus ?? (() => {}),
      doneTimeoutMs: opts.doneTimeoutMs ?? 10 * 60 * 1000,
    };
    this.encoder = null;
    this.secure = this.opts.secure;
    if (this.secure) this.transferId = this.secure.id;
    this.meta = null;
    this.sent = 0;
    this.done = false;
    this.session = null;
    this.writer = null;
    // Multi-relay MVP: ALL connected send paths (index 0 = primary). Each
    // QUIC session claims its own slice of the pipe; bulk symbols round-robin
    // over live paths, control frames broadcast to every connected path.
    this.sessions = [];
    // Path index -> last receiver KEEPALIVE seen on it (ms). A path whose
    // presence is stale (> PATH_FRESH_MS) drops out of bulk round-robin.
    this.pathSeen = {};
    this.rrCursor = 0; // round-robin cursor over bulk paths
    this.activeWrites = []; // per-path acquired writers for the current sendPayload
    // Receiver presence (KEEPALIVE announcements) + completion flag.
    this.receiverAlive = false;
    this.lastReceiverSeen = 0;
    this.silenceLoggedAt = 0;
    // Rateless pump: receiver-driven AIMD pacing. `rate` = symbols/s,
    // steered by PROGRESS frames from the receiver (drain rate + waste).
    this.rate = 256; // initial probe (symbols/s)
    this.rateAcc = 0;
    this.pumpClock = 0;
    this.lastProgress = null;
    this.lastPumpLog = 0;
    this.nseq = null; // fragments per symbol, set in sendPayload
    // Waved mode: per-wave ACK flags (set by the reader on FRAME_WAVEDONE).
    this.waveFlags = [];
    // Waved mode: per-wave receiver seen-bitmaps (FRAME_WAVEBITMAP feedback).
    // Fills up as the reader consumes frames; reset on each sendPayload.
    this.waveBitmap = {};
    this.cancelled = false;
    this.pauseRequested = false;
    this.pauseAcknowledged = false;
    this.waveFlags = [];
    this.metrics = { bytesSent: 0, fragmentsSent: 0 };
  }

  /** Connects to the Wally relay server and joins/creates a room. */
  async connect(serverUrl, roomId) {
    const wtUrl = `${serverUrl}?room=${roomId}`;
    this.opts.onLog(`Connecting to ${wtUrl}`);

    try {
      this.session = new WebTransport(wtUrl);
    } catch (e) {
      this.opts.onLog(`Failed to create WebTransport: ${e.message}`);
      throw e;
    }

    // WebTransport uses promise-based API, not event listeners.
    this.session.closed.catch((e) => {
      this.opts.onLog(`Session closed: ${e?.reason || "unknown"}`);
    });

    await this.session.ready;
    this.writer = this.session.datagrams.writable;
    this.sessions = [this.session];
    this.opts.onLog("WebTransport ready");
    // Background reader: receiver KEEPALIVEs track presence, DONE ends the send.
    this.startReader(this.session, 0);

    // --- Optional secondary path (multi-relay MVP) ---
    // Relay nº 2 = same host, port 4444. Never blocks the primary: a failed
    // connect or an 8 s timeout just degrades to single-path mode.
    const url2 = deriveSecondaryUrl(serverUrl);
    if (!url2) return;
    try {
      const s2 = new WebTransport(`${url2}?room=${roomId}`);
      s2.closed.catch((e) => {
        this.opts.onLog(`Secondary path closed: ${e?.reason || "unknown"}`);
      });
      const okP = s2.ready.then(() => true, () => false);
      const ok = await Promise.race([
        okP,
        sleep(SECONDARY_READY_TIMEOUT).then(() => false),
      ]);
      if (!ok) {
        try { s2.close(); } catch {}
        this.opts.onLog("Secondary relay not reachable — single-path mode");
        return;
      }
      this.sessions.push(s2);
      this.opts.onLog(`Secondary relay connected (path B: ${url2})`);
      this.startReader(s2, 1);
    } catch (e) {
      this.opts.onLog(
        `Secondary relay failed (${e?.message || e}) — single-path mode`
      );
    }
  }

  /** Reads control frames from ONE send path (KEEPALIVE presence, DONE,
   * AIMD feedback). Duplicate frames across paths are idempotent — they
   * only refresh stored state. */
  async startReader(session, idx) {
    try {
      const reader = session.datagrams.readable.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.length === 0) continue;
        let data;
        if (this.secure) {
          const packet = await this.secure.open(new Uint8Array(value));
          if (!packet) continue;
          data = packet.frame;
          if (data.length === 1 && data[0] === FRAME_KEEPALIVE) {
            this.secure.adoptPeer(packet.epoch, packet.publicKey);
          } else if (!this.secure.isPeer(packet.epoch, packet.publicKey)) continue;
        } else if (value.length === 1 && value[0] === FRAME_KEEPALIVE) {
          data = value;
        } else {
          const scoped = decodeTransfer(value);
          if (!scoped || scoped.id !== this.transferId) continue;
          data = scoped.frame;
        }
        this.lastReceiverSeen = performance.now();
        if (data.length === 1 && data[0] === FRAME_KEEPALIVE) {
          this.receiverAlive = true;
          if (this.pathSeen) this.pathSeen[idx] = performance.now();
          continue;
        }
        const ft = data[0];
        if (ft === FRAME_META_ACK && data.length === 1) {
          this.metaAcknowledged = true;
        } else if (ft === FRAME_PAUSE_ACK && data.length === 1) {
          this.pauseAcknowledged = true;
        } else if (ft === FRAME_DONE && data.length === 1) {
          this.done = true;
          this.acknowledgeDone();
        } else if (ft === FRAME_PROGRESS) {
          const p = decodeProgress(data);
          if (p) this.onReceiverProgress(p);
        } else if (ft === FRAME_WAVEDONE) {
          const w = decodeWaveDone(data);
          if (w) this.waveFlags[w.wave] = true;
        } else if (ft === FRAME_WAVEBITMAP) {
          const b = decodeWaveBitmap(data);
          if (b) {
            this.waveBitmap[b.wave] = { bits: b.bits, at: performance.now() };
          }
        }
      }
    } catch {
      /* session gone */
    }
  }

  /**
   * Rateless pump — receiver-driven AIMD, no per-symbol ACKs:
   * the receiver reports its counters; the sender inferences from deltas.
   *   drain = distinct symbols consumed / s            (throughput steering)
   *   waste = useful fragments that produced no new symbol (loss/congestion)
   * Mild waste (ordinary loss the fountain rescue absorbs) must NOT spiral the
   * rate down to the floor: only severe waste (>35 %) halves it, and never
   * below PUMP_RATE_FLOOR. Duplicate fragments of already-complete symbols
   * are excluded by the receiver (usefulFragments), so intentional rescue
   * re-emissions no longer masquerade as congestion.
   */
  onReceiverProgress(p) {
    const now = performance.now();
    this.lastProgressAt = now;
    const last = this.lastProgress;
    if (!last) { this.lastProgress = { fed: p.fed, frag: p.frag, sent: this.sent, t: now }; return; }
    const dt = (now - last.t) / 1000;
    if (dt < 0.1) return;
    const dfed = p.fed - last.fed;
    const dfrag = p.frag - last.frag;
    if (dfed < 0 || dfrag < 0) return;
    const produced = Math.max(0, this.sent - last.sent) / dt;
    this.lastProgress = { fed: p.fed, frag: p.frag, sent: this.sent, t: now };
    const drain = dfed / dt;
    const nseq =
      this.nseq ?? Math.ceil(this.opts.symbolSize / FRAGMENT_MAX_PAYLOAD);
    const waste =
      dfrag > 0 && nseq > 0 ? Math.max(0, 1 - (dfed * nseq) / dfrag) : 0;

    const prev = this.rate;
    // No feedback data in this window (relay accept lag, wave switch moments,
    // idle pipe): those windows carry no congestion information — hold rate.
    if (dfed === 0 && dfrag === 0) return;

    if (drain > this.rate) {
      // Receiver consumes faster than we send — cover its drain.
      this.rate = Math.min(PUMP_RATE_CAP, drain * 1.1);
    } else if (waste >= SEVERE_WASTE) {
      // Sustained severe loss/congestion only.
      this.rate = Math.max(PUMP_RATE_FLOOR, this.rate * 0.5);
    } else if (produced < 0.7 * prev) {
      // A sender limited by CPU or browser scheduling cannot reach its target
      // rate. Reducing that target again would trap it at the minimum, even
      // though the network is not exhibiting severe waste in this window.
      this.rate = prev;
    } else if (drain >= 0.9 * prev) {
      // Drain keeps up with our rate: probe upward (more cautiously when
      // moderate waste is present).
      this.rate = Math.min(PUMP_RATE_CAP, this.rate * (waste <= 0.10 ? 1.25 : 1.1));
    } else {
      // Mild lag without severe waste: hold steady instead of decaying.
      this.rate = prev;
    }
    this.rate = Math.max(PUMP_RATE_FLOOR, Math.min(PUMP_RATE_CAP, this.rate));

    if (now - this.lastPumpLog > 2000) {
      this.lastPumpLog = now;
      this.opts.onLog(
        `pump: rate ${Math.round(prev)} → ${Math.round(this.rate)} syms/s ` +
          `(drain ${drain.toFixed(1)} syms/s, waste ${(waste * 100).toFixed(1)}%)`
      );
    }
  }

  /** Missing local ESIs from a bitmap snapshot. */
  holesFromBits(bits, kLocal) {
    const holes = [];
    for (let lesi = 0; lesi < kLocal; lesi++) {
      if ((bits[lesi >> 3] & (1 << (lesi & 7))) === 0) holes.push(lesi);
    }
    return holes;
  }

  /**
   * Fresh WAVEBITMAP feedback for a wave → missing local esi.
   * Returns the hole array (possibly empty), or null when the bitmap is
   * absent/stale (> maxAgeMs) — the caller then falls back to round-robin.
   */
  bitmapHoles(wave, kLocal, maxAgeMs = 3000) {
    const bmp = this.waveBitmap?.[wave];
    if (!bmp || performance.now() - bmp.at > maxAgeMs) return null;
    return this.holesFromBits(bmp.bits, kLocal);
  }

  /** Wait for a WAVEBITMAP snapshot newer than `since` (or wave completion). */
  async waitForBitmap(wave, since, timeoutMs = RESCUE_BITMAP_WAIT_MS) {
    const deadline = performance.now() + timeoutMs;
    for (;;) {
      if (this.waveFlags[wave] || this.done) return this.waveBitmap?.[wave] ?? null;
      const bmp = this.waveBitmap?.[wave];
      if (bmp && bmp.at > since) return bmp;
      const remain = deadline - performance.now();
      if (remain <= 0) return bmp ?? null;
      await sleep(Math.min(40, Math.max(1, remain)));
    }
  }
  /** Sends datagrams via WebTransport datagrams writable. */
  async sendDatagram(data) {
    if (!this.writer) throw new Error("Not connected");
    const write = this.writer.getWriter();
    await write.write(data);
    write.releaseLock();
  }

  /** Bulk round-robin eligibility: connected paths whose receiver was seen
   * within PATH_FRESH_MS. A path where presence was NEVER seen is excluded
   * from bulk (its symbols would just vanish); the list never comes back
   * empty — the primary is always the last resort. */
  bulkPathIndex() {
    const now = performance.now();
    const live = [];
    for (let i = 0; i < this.sessions.length; i++) {
      const seen = this.pathSeen[i];
      if (seen && now - seen < PATH_FRESH_MS) live.push(i);
    }
    if (live.length === 0) live.push(0);
    return live;
  }

  /** Sends one symbol's fragments on ONE live path (bulk round-robin).
   * Fresh bulk symbols never duplicate: full uplink efficiency in the
   * healthy state; the fountain's rescue is what heals holes. */
  async sendSymbolRR(esi, symbol) {
    this.checkCancelled();
    const live = this.bulkPathIndex();
    const start = this.rrCursor % live.length;
    this.rrCursor += 1;
    const errors = [];
    for (let i = 0; i < live.length; i++) {
      const p = live[(start + i) % live.length];
      const w = this.activeWrites[p];
      if (!w) { errors.push(new Error(`Path ${p} has no writer`)); continue; }
      try {
        await this.sendSymbol(w, esi, symbol);
        return;
      } catch (e) {
        delete this.pathSeen[p];
        errors.push(e);
        this.opts.onLog(`Path ${p} write failed: ${e.message}`);
      }
    }
    throw new AggregateError(errors, "No transfer path could write the symbol");
  }

  /** Writes a small control frame to EVERY connected path (META, wave
   * headers, re-announces): tiny volume, and redundancy keeps control
   * alive even on the path the bulk traffic is not using. */
  async broadcast(data, { long = false } = {}) {
    // META always uses the long header so a receiver that just (re)joined can
    // learn our epoch/public key before decrypting traffic.
    const forceLong = long || data[0] === FRAME_META;
    const scoped = this.secure ? await this.secure.seal(data, { short: !forceLong }) : encodeTransfer(this.transferId, data);
    let written = 0;
    let lastError;
    for (let i = 0; i < this.sessions.length; i++) {
      const w = this.activeWrites[i];
      if (!w) continue;
      try { await w.write(scoped); written++; } catch (e) { lastError = e; }
    }
    if (!written) throw lastError ?? new Error("No writable transfer path");
  }

  async acknowledgeDone() {
    const payload = new Uint8Array([FRAME_DONE_ACK]);
    const frame = this.secure ? await this.secure.seal(payload, { short: true }) : encodeTransfer(this.transferId, payload);
    for (let i = 0; i < this.sessions.length; i++) {
      let writer = this.activeWrites[i];
      let acquired = false;
      try {
        if (!writer) { writer = this.sessions[i].datagrams.writable.getWriter(); acquired = true; }
        await writer.write(frame);
      } catch (e) { this.opts.onLog(`DONE acknowledgement failed: ${e.message}`); }
      finally { if (acquired) writer?.releaseLock(); }
    }
  }

  async announcePause() {
    for (let attempt = 0; attempt < 8 && !this.pauseAcknowledged; attempt++) {
      try { await this.broadcast(new Uint8Array([FRAME_PAUSE])); }
      catch (e) { this.opts.onLog(`Pause notification failed: ${e.message}`); }
      if (!this.pauseAcknowledged) await sleep(300);
    }
    if (!this.pauseAcknowledged) this.opts.onLog('Pause could not be confirmed by the receiver');
  }

  /** Starts sending a payload. Sends META, then datagrams, until DONE or budget. */
  async sendPayload(payload) {
    if (!this.session) throw new Error("Not connected");
    await loadWASM();
    this.cancelled = false;
    this.pauseRequested = false;
    this.pauseAcknowledged = false;
    this.transferId = this.secure?.id ?? this.opts.checkpoint?.transferId ?? newTransferId();
    this.metaAcknowledged = false;
    this.metrics = { bytesSent: 0, fragmentsSent: 0 };

    const isBlob = typeof Blob !== "undefined" && payload instanceof Blob;
    if (this.opts.checkpoint && !isBlob) throw new Error("A file is required for a resumable transfer");
    const payloadLength = isBlob ? payload.size : payload.length;
    if (!Number.isSafeInteger(payloadLength) || payloadLength <= 0) throw new Error("Empty or invalid file");
    const waved = Boolean(this.opts.checkpoint) || payloadLength > WAVE_THRESHOLD;
    if (isBlob && !waved) payload = new Uint8Array(await payload.arrayBuffer());
    const waveLen = WAVE_K * WAVE_SYMBOL_SIZE; // 8.4 MiB per wave
    const totalWaves = waved ? Math.ceil(payloadLength / waveLen) : 1;
    let manifest = null;
    let previous = null;
    if (this.opts.checkpoint) {
      const { store, roomId, transferId } = this.opts.checkpoint;
      if (!store || !roomId) throw new Error("Checkpoint store and room are required");
      if (transferId && this.opts.checkpoint.resume !== false) {
        previous = await store.loadSession(transferId);
        if (!previous || previous.role !== 'sender' || previous.roomId !== roomId) throw new Error("Resume checkpoint is missing or belongs to another room");
        if (this.secure && previous.secret !== this.opts.checkpoint.secret) throw new Error("Resume secret does not match the original transfer");
      }
      manifest = await createFileManifest(payload, {
        chunkSize: waveLen,
        onProgress: progress => { this.checkCancelled(); this.opts.onPreparationProgress(progress); },
      });
      if (previous && previous.manifest.root !== manifest.root) throw new Error("The selected file differs from the original transfer");
    }

    if (waved) {
      // Waves: each wave is its own fountain with its own checksum,
      // announced per-wave (FRAME_WAVE right before its symbols).
      this.meta = {
        filename: this.opts.filename ?? "transfer.bin",
        payloadLength,
        symbolSize: WAVE_SYMBOL_SIZE,
        k: WAVE_K,
        checksumHex: "", // per-wave checksums ride in FRAME_WAVE instead
        budget: this.opts.budget,
        mode: "waves",
        waveLen,
        totalWaves,
        ...(manifest ? { resumable: true, manifestRoot: manifest.root } : {}),
      };
    } else {
      this.encoder = new Fountain(payload, this.opts.symbolSize);
      const k = this.encoder.k();
      this.meta = {
        filename: this.opts.filename ?? "transfer.bin",
        payloadLength: this.encoder.payloadLen(),
        symbolSize: this.encoder.symbolSize(),
        k: Number(k),
        checksumHex: this.encoder.checksumHex(),
        budget: this.opts.budget,
      };
    }

    if (this.opts.checkpoint) {
      if (previous && !sameMeta(previous.meta, this.meta)) throw new Error("Resume metadata does not match the original transfer");
      await this.opts.checkpoint.store.saveSession(this.transferId, {
        role: 'sender', roomId: this.opts.checkpoint.roomId, meta: this.meta, manifest,
        ...(this.opts.checkpoint.secret ? { secret: this.opts.checkpoint.secret } : {}),
        createdAt: previous?.createdAt ?? Date.now(),
      });
    }

    const writes = [];
    let metaTimer = null;
    let pipelineStates = null;
    this.activeWrites = writes;
    try {
    for (const s of this.sessions) writes.push(s.datagrams.writable.getWriter());

    // Wait for the receiver to announce itself via KEEPALIVE before
    // streaming: the relay drops datagrams sent before the 2nd peer joins.
    this.opts.onLog("Waiting for the receiver to join the room (up to 3 min)…");
    const waitStart = performance.now();
    while (!this.receiverAlive && (!previous || this.secure) && performance.now() - waitStart < 180000) {
      this.checkCancelled();
      await sleep(200);
    }
    if (!this.receiverAlive && (!previous || this.secure)) {
      this.opts.onLog("No receiver joined the room — nothing was streamed");
      throw new Error("No receiver joined the room");
    }
    this.done = false; // a previous run may have flagged DONE
    this.opts.onLog("Receiver present — sending META");

    // Send META frame
    const metaFrame = encodeMeta(this.meta);
    if (waved) {
      this.opts.onLog(
        `Sending META: ${this.meta.payloadLength} B — ${totalWaves} waves of K=${WAVE_K} (${WAVE_SYMBOL_SIZE} B symbols)`
      );
    } else {
      this.opts.onLog(
        `Sending META: ${this.meta.payloadLength} B, K=${Number(this.encoder.k())}`
      );
    }
    await this.broadcast(metaFrame, { long: true });
    const metaDeadline = performance.now() + (previous ? 180000 : 20000);
    while (!this.metaAcknowledged && performance.now() < metaDeadline) {
      this.checkCancelled();
      await sleep(400);
      if (!this.metaAcknowledged) await this.broadcast(metaFrame, { long: true });
    }
    if (!this.metaAcknowledged) throw new Error("Receiver did not acknowledge META (protocol v2 required)");
    // The receiver may reload while the sender is still active. Re-announce
    // metadata (long header) so a fresh receiver can learn our key and restore
    // its checkpoint in the same room.
    metaTimer = setInterval(() => {
      if (!this.done) this.broadcast(metaFrame, { long: true }).catch(e => this.opts.onLog(`META retry failed: ${e.message}`));
    }, 1000);

    const start = performance.now();
    let lastLog = start;
    let lastSent = 0;
    let confirmedBytesThisRun = 0;

    // Rateless pump pacing: leaky-bucket at `rate` symbols/s, AIMD-steered.
    const activeSymbolSize = waved ? WAVE_SYMBOL_SIZE : this.opts.symbolSize;
    this.nseq = Math.ceil(activeSymbolSize / (this.secure ? SECURE_FRAGMENT_PAYLOAD : FRAGMENT_MAX_PAYLOAD));
    this.rate = this.opts.rate ?? 512;
    this.rateAcc = 0;
    this.pumpClock = performance.now();
    this.lastProgressAt = 0;
    this.lastBlindProbe = 0;
    this.rescuing = false; // true while a wave is chasing missing esi
    this.waveBitmap = {}; // reset per transfer: only this run's bitmaps count
    this.lastProgress = null;

    if (waved) {
      // ---- Waved mode, pipelined: each wave is its own fountain. The next
      // wave's main pass starts as soon as the previous one is emitted; hole
      // repairs for earlier waves are interleaved on the same pump, so RTT
      // and persistence never leave the link idle between waves.
      const pipelineWindow = Math.max(1, this.opts.pipelineWindow ?? PIPELINE_WINDOW);
      const pending = new Map(); // wave index -> state until acknowledged
      pipelineStates = pending;
      let current = null;
      let nextWave = 0;
      let confirmedBytesThisRun = 0;
      const waveLenFor = (w) => Math.min(waveLen, payloadLength - w * waveLen);

      const recordWaveDone = (w, st) => {
        const now = performance.now();
        const len = st?.len ?? waveLenFor(w);
        const enc = st?.encoder ?? null;
        if (enc) enc.free();
        if (st) st.encoder = null;
        if (this.waveEncoder === enc) this.waveEncoder = null;
        confirmedBytesThisRun += len;
        if (st) {
          const wdt = ((now - st.waveStart) / 1000).toFixed(1);
          this.opts.onLog(`wave ${w + 1}/${totalWaves}: acked in ${wdt}s`);
        } else {
          this.opts.onLog(`wave ${w + 1}/${totalWaves}: already stored by receiver`);
        }
        const dt = Math.max(0.001, (now - lastLog) / 1000);
        const inst = ((this.sent - lastSent) * WAVE_SYMBOL_SIZE) / 1048576 / dt;
        const avg = (confirmedBytesThisRun / 1048576) / ((now - start) / 1000);
        this.opts.onLog(
          `sent ${this.sent} symbols (inst ${inst.toFixed(2)} MiB/s, avg ${avg.toFixed(2)} MiB/s)`
        );
        this.opts.onProgress({
          sent: this.sent, avg, inst, meta: this.meta, wave: w + 1, totalWaves,
        });
        lastLog = now;
        lastSent = this.sent;
      };

      const makeWave = async (w) => {
        const len = waveLenFor(w);
        const startOffset = w * waveLen;
        const slice = isBlob ? new Uint8Array(await payload.slice(startOffset, startOffset + len).arrayBuffer())
          : payload.subarray(startOffset, startOffset + len);
        this.checkCancelled();
        const encoder = new Fountain(slice, WAVE_SYMBOL_SIZE);
        this.waveEncoder = encoder;
        const kLocal = Number(encoder.k());
        const baseEsi = w * WAVE_K;
        const header = encodeWaveHeader({
          wave: w,
          len: slice.length,
          k: kLocal,
          symbolSize: WAVE_SYMBOL_SIZE,
          checksum: encoder.checksumHex(),
          hash: manifest?.hashes[w],
        });
        const st = {
          w, len, encoder, kLocal, baseEsi, header,
          waveStart: performance.now(),
          nextMain: 0, mainDone: false, mainEndedAt: 0, bitmapActedAt: 0,
          holes: [], holeOut: new Map(), guard: 0, rr: 0, bitmapPasses: 0, bitmapHoles: 0,
          observedHoles: null,
          dripUntil: 0,
        };
        pending.set(w, st);
        this.opts.onLog(
          `wave ${w + 1}/${totalWaves}: K=${kLocal}, rate ${Math.round(this.rate)} syms/s`
        );
        await this.broadcast(header);
        await this.broadcast(header);
        await this.broadcast(header);
        return st;
      };

      const enqueueHoles = (st, holes) => {
        const holeSet = new Set(holes);
        for (const lesi of [...st.holeOut.keys()]) if (!holeSet.has(lesi)) st.holeOut.delete(lesi);
        if (holes.length === 0 || holes.length >= st.kLocal) return;
        const now = performance.now();
        let queued = 0;
        for (const lesi of holes) {
          const last = st.holeOut.get(lesi);
          if (last !== undefined && now - last < HOLE_RETRY_MS) continue;
          st.holeOut.set(lesi, now);
          st.holes.push(lesi);
          queued += 1;
        }
        if (queued === 0) return;
        st.bitmapPasses += 1;
        st.bitmapHoles += queued;
        st.guard += queued;
        if (st.bitmapPasses === 1 || st.bitmapPasses % 20 === 0) {
          this.opts.onLog(
            `wave ${st.w + 1}: bitmap rescue — ${queued} hole(s) queued (pass ${st.bitmapPasses})`
          );
        }
      };

      const promoteFeedback = () => {
        for (const [w, st] of [...pending]) {
          if (this.waveFlags[w]) {
            pending.delete(w);
            if (current === st) current = null;
            recordWaveDone(w, st);
          }
        }
        const now = performance.now();
        for (const st of pending.values()) {
          if (!st.mainDone || now - st.mainEndedAt < RESCUE_SETTLE_MS) continue;
          const bmp = this.waveBitmap[st.w];
          if (!bmp || bmp.at <= st.bitmapActedAt || now - bmp.at > 3000) continue;
          st.bitmapActedAt = bmp.at;
          const holes = this.holesFromBits(bmp.bits, st.kLocal);
          const h = holes.length;
          const prevH = st.observedHoles;
          st.observedHoles = h;
          if (h === 0 || h >= st.kLocal) {
            if (h === 0) st.holeOut.clear();
            continue;
          }
          const forced = now - st.mainEndedAt > RESCUE_STABLE_MAX_MS;
          if (!forced) {
            if (prevH === null) continue; // require two snapshots
            // While the hole count is still dropping, in-flight symbols are arriving.
            if (prevH - h >= Math.max(2, Math.ceil(st.kLocal * 0.005))) continue;
          }
          enqueueHoles(st, holes);
        }
      };

      const nextHoleTask = () => {
        let best = null;
        for (const st of pending.values()) {
          if (st.holes.length > 0 && (!best || st.w < best.w)) best = st;
        }
        if (!best) return null;
        return { kind: 'hole', st: best, lesi: best.holes.shift() };
      };

      const fallbackIfStalled = async () => {
        const now = performance.now();
        for (const st of [...pending.values()].sort((a, b) => a.w - b.w)) {
          if (!st.mainDone || now - st.mainEndedAt < RESCUE_SETTLE_MS) continue;
          const bmp = this.waveBitmap[st.w];
          if (bmp && now - bmp.at <= 3000) {
            // Fresh bitmap: only fall back when it reports every symbol
            // missing (header unarmed); otherwise bitmap rescue handles holes.
            const holesNow = this.holesFromBits(bmp.bits, st.kLocal);
            if (holesNow.length < st.kLocal) continue;
          }
          if (st.guard >= 4 * st.kLocal) {
            if (!st.dripUntil) {
              st.dripUntil = now + 90000;
              this.opts.onLog(
                `wave ${st.w + 1}: rescue cap reached — slow drip 64 syms/s (90 s budget)`
              );
              await this.broadcast(st.header);
              await this.broadcast(st.header);
            }
            if (now > st.dripUntil) throw new Error(`Wave ${st.w + 1} never completed`);
            const dholes = this.bitmapHoles(st.w, st.kLocal);
            const lesi = dholes && dholes.length > 0 && dholes.length < st.kLocal
              ? dholes[0] : st.rr % st.kLocal;
            st.rr += 1;
            if (st.rr % 64 === 0) await this.broadcast(st.header);
            await sleep(1000 / 64);
            return { kind: 'hole', st, lesi };
          }
          const lesi = st.rr % st.kLocal;
          st.rr += 1;
          st.guard += 1;
          if (st.rr % 500 === 0) {
            this.opts.onLog(`wave ${st.w + 1}: rescue — ${st.guard} extra symbols emitted`);
          }
          if (st.rr % 256 === 0) {
            this.opts.onLog(`wave ${st.w + 1}: re-announcing wave header`);
            await this.broadcast(st.header);
          }
          return { kind: 'hole', st, lesi };
        }
        return null;
      };

      while (!this.done) {
        promoteFeedback();
        if (nextWave >= totalWaves && pending.size === 0) break;

        let task = nextHoleTask();
        if (!task) {
          if (current && this.waveFlags[current.w]) current = null;
          if (!current && nextWave < totalWaves && pending.size < pipelineWindow) {
            if (this.waveFlags[nextWave]) {
              recordWaveDone(nextWave, null);
              nextWave += 1;
              continue;
            }
            current = await makeWave(nextWave);
            nextWave += 1;
          }
          if (current && current.nextMain < current.kLocal) {
            task = { kind: 'main', st: current, lesi: current.nextMain };
            current.nextMain += 1;
            if (current.nextMain === current.kLocal) {
              current.mainDone = true;
              current.mainEndedAt = performance.now();
              current.bitmapActedAt = current.mainEndedAt;
              current = null;
            }
          }
        }
        if (!task) {
          task = await fallbackIfStalled();
          if (!task) {
            this.checkCancelled();
            await sleep(8);
            continue;
          }
        }
        if (this.waveFlags[task.st.w] || this.done) continue;
        await this.acquireSlot();
        if (this.waveFlags[task.st.w] || this.done) continue;
        const sym = task.st.encoder.encodeSymbol(task.lesi);
        await this.sendSymbolRR(task.st.baseEsi + task.lesi, sym);
        this.sent += 1;
      }
      promoteFeedback();
      if (!this.done) {
        this.opts.onLog(
          "All waves acked — file delivered (receiver assembles now)"
        );
      }
    } else {
      // ---- Single-blob mode (small files): unchanged paced loop.
      for (let esi = 0; esi < this.opts.budget && !this.done; esi++) {
        await this.acquireSlot();
        const sym = this.encoder.encodeSymbol(esi);
        await this.sendSymbolRR(esi, sym);
        this.sent += 1;

        if (this.sent % 500 === 0) {
          const now = performance.now();
          const dt = (now - lastLog) / 1000;
          const inst = ((this.sent - lastSent) * sym.length) / 1048576 / dt;
      const avg = (Math.min(payloadLength, this.sent * sym.length) / 1048576) / ((now - start) / 1000);
          this.opts.onLog(
            `sent ${this.sent} symbols (inst ${inst.toFixed(2)} MiB/s, avg ${avg.toFixed(2)} MiB/s)`
          );
          this.opts.onProgress({ sent: this.sent, avg, inst, meta: this.meta });
          lastLog = now;
          lastSent = this.sent;
        }
      }

      const elapsed = ((performance.now() - start) / 1000).toFixed(2);
      this.opts.onLog(
        `Sender done: ${this.sent} symbols in ${elapsed}s ` +
          `(overhead x${(this.sent / this.meta.k).toFixed(3)})`
      );
    }

    if (!this.done) {
      this.opts.onLog('Waiting for receiver confirmation');
      this.opts.onStatus('waiting-for-confirmation');
      const deadline = performance.now() + this.opts.doneTimeoutMs;
      while (!this.done && performance.now() < deadline) {
        this.checkCancelled();
        await sleep(200);
      }
    }
    return { sent: this.sent, meta: this.meta, confirmed: this.done };
    } catch (e) {
      if (e?.name === 'AbortError' && this.pauseRequested && this.metaAcknowledged) await this.announcePause();
      throw e;
    } finally {
      if (metaTimer) clearInterval(metaTimer);
      for (const w of writes) {
        try { w.releaseLock(); } catch {}
      }
      this.activeWrites = [];
      if (pipelineStates) {
        for (const st of pipelineStates.values()) { try { st.encoder?.free(); } catch {} }
        pipelineStates.clear();
        pipelineStates = null;
        this.waveEncoder = null;
      }
      if (this.encoder) { this.encoder.free(); this.encoder = null; }
      if (this.waveEncoder) { this.waveEncoder.free(); this.waveEncoder = null; }
    }
  }

  /** Acquires one emission slot from the rateless-pump leaky bucket. */
  async acquireSlot() {
    // Blind-probe fallback for receiver tabs that never send PROGRESS:
    // raise the rate ONCE to a bounded safe ceiling (see BLIND_PROBE_RATE).
    const nowBlind = performance.now();
    if (this.lastProgressAt && nowBlind - this.lastProgressAt > 3000) {
      if (nowBlind - this.lastBlindProbe > 2000) {
        this.lastBlindProbe = nowBlind;
        const prevBlind = this.rate;
        const next = Math.min(PUMP_RATE_CAP, Math.max(this.rate, BLIND_PROBE_RATE));
        if (next !== prevBlind) {
          this.rate = next;
          this.opts.onLog(
            `pump: no PROGRESS received — blind probe ${Math.round(prevBlind)} → ${Math.round(this.rate)} syms/s`
          );
        }
      }
    }

    for (;;) {
      this.checkCancelled();
      if (this.lastReceiverSeen) {
        const silentFor = performance.now() - this.lastReceiverSeen;
        if (silentFor > RECEIVER_SILENT_MS) {
          if (!this.silenceLoggedAt || performance.now() - this.silenceLoggedAt > 5000) {
            this.silenceLoggedAt = performance.now();
            this.opts.onLog(`Receiver silent for ${(silentFor / 1000).toFixed(1)} s — waiting for it to return`);
          }
          if (silentFor > RECEIVER_GONE_MS) {
            throw new Error("Receiver stopped responding — transfer kept for resume");
          }
          await sleep(200);
          continue;
        }
      }
      const need = 1000 / this.rate; // ms per slot
      const now = performance.now();
      this.rateAcc += (now - this.pumpClock) / need;
      this.pumpClock = now;
      if (this.rateAcc >= 1) break;
      await sleep(Math.max(1, Math.min(50, (1 - this.rateAcc) * need)));
    }
    // Hidden/minimized tabs get timer callbacks clamped to ~1 s, so many
    // tokens accumulate during one wake-up. Retain a bounded burst (up to
    // ~0.5 MiB of symbols) instead of discarding the credits at 4: this keeps
    // background transfers progressing instead of collapsing to ~0.03 MiB/s.
    const maxBurst = Math.max(4, Math.min(128, Math.ceil(this.rate)));
    this.rateAcc = Math.min(this.rateAcc - 1, maxBurst);
  }

  /** Fragments a symbol into datagrams and sends each with pacing. */
  async sendSymbol(write, esi, symbol) {
    const maxPayload = this.secure ? SECURE_FRAGMENT_PAYLOAD : FRAGMENT_MAX_PAYLOAD;
    const nseq = Math.ceil(symbol.length / maxPayload);

    if (nseq <= 1) {
      // Fits in a single datagram
      const frag = encodeFragment(esi, 0, 1, 0, symbol);
      const scoped = this.secure ? await this.secure.seal(frag, { short: true }) : encodeTransfer(this.transferId, frag);
      await write.write(scoped);
      this.metrics.bytesSent += scoped.length;
      this.metrics.fragmentsSent += 1;
    } else {
      // Encrypt fragments of one symbol concurrently, while preserving their
      // write order and keeping the in-flight work bounded to one symbol.
      const encrypted = this.secure ? await Promise.all(Array.from({ length: nseq }, (_, i) => {
        const offset = i * maxPayload;
        const chunk = symbol.subarray(offset, offset + maxPayload);
        return this.secure.seal(encodeFragment(esi, i, nseq, offset, chunk), { short: true });
      })) : null;
      for (let i = 0; i < nseq; i++) {
        const offset = i * maxPayload;
        const scoped = encrypted ? encrypted[i] : encodeTransfer(this.transferId,
          encodeFragment(esi, i, nseq, offset, symbol.subarray(offset, offset + maxPayload)));
        await write.write(scoped);
        this.metrics.bytesSent += scoped.length;
        this.metrics.fragmentsSent += 1;
      }
    }
  }

  /** Called by the receiver's DONE frame to stop sending. */
  signalDone() {
    this.done = true;
  }

  cancel() { this.cancelled = true; }

  pause() { this.pauseRequested = true; this.cancelled = true; }

  checkCancelled() {
    if (this.cancelled) throw new DOMException("Transfer cancelled", "AbortError");
  }

  async close() {
    this.cancel();
    this.activeWrites = [];
    for (const s of this.sessions) {
      try { s.close(); } catch {}
    }
  }
}

/**
 * WallyReceiver listens for incoming datagrams, reassembles fragments
 * into fountain symbols, feeds them to the decoder, and produces the
 * reconstructed payload.
 */
export class WallyReceiver {
  constructor(opts = {}) {
    this.opts = {
      loss: opts.loss ?? 0, // simulated loss 0..1
      onLog: opts.onLog ?? (() => {}),
      onProgress: opts.onProgress ?? (() => {}),
      onResult: opts.onResult ?? (() => {}),
      onPaused: opts.onPaused ?? (() => {}),
      checkpoint: opts.checkpoint ?? null,
      secure: opts.secure ?? null,
      doneRetryMs: opts.doneRetryMs ?? 30000,
    };
    this.reader = null;
    this.secure = this.opts.secure;
    if (this.secure) this.transferId = this.secure.id;
    this.reader2 = null; // secondary path reader (multi-relay MVP)
    this.session = null;
    this.writer2 = null;
    this.sessions = []; // all connected paths (index 0 = primary)
    this.heldWriters = []; // per-path held writers for control frames
    this.decoder = null;
    this.meta = null;
    this.received = 0;
    this.dropped = 0;
    this.fed = 0;
    this.complete = false;
    this.startedAt = performance.now();
    this.maxEsiSeen = 0; // highest esi seen — reported to the pump
    this.progressTimer = null;
    this.distinct = 0; // distinct symbols fed (waved mode), pump-facing
    this.waved = false; // set by META (mode === "waves")
    this.waves = null; // wave -> {dec, len, k, complete}
    this.waveBytes = null; // wave -> reconstructed Uint8Array
    this.pending = null; // wave -> early symbols awaiting their WAVE header
    this.pendingCount = 0;
    this.savedWaves = new Set();
    this.persistQueue = new Set(); // in-flight durable wave writes
    this.receiveFailure = null;
    // Monotonic count of fragments belonging to not-yet-seen symbols. The
    // sender's pump uses this instead of raw received fragments so duplicate
    // rescue traffic for already-complete symbols is not mistaken for waste.
    this.usefulFragments = 0;

    // Fragmentation reassembly: esi -> { parts: Map<seq, Uint8Array>, total, complete }
    this.reassembly = new Map();
  }

  /** Connects to the Wally relay server and joins a room. */
  async connect(serverUrl, roomId) {
    const wtUrl = `${serverUrl}?room=${roomId}`;
    this.opts.onLog(`Connecting to ${wtUrl}`);

    try {
      this.session = new WebTransport(wtUrl);
    } catch (e) {
      this.opts.onLog(`Failed to create WebTransport: ${e.message}`);
      throw e;
    }

    // WebTransport uses promise-based API, not event listeners.
    this.session.closed.catch((e) => {
      this.opts.onLog(`Session closed: ${e?.reason || "unknown"}`);
    });

    await this.session.ready;
    this.reader = this.session.datagrams.readable.getReader();
    // Hold ONE writer for the whole session: acquiring a fresh getWriter()
    // for every tick raced against in-flight writes — the lock was already
    // held, the tick threw, and PROGRESS/KEEPALIVE/WAVEDONE died silently
    // (this is where the "no PROGRESS received" windows came from).
    this.writer = this.session.datagrams.writable.getWriter();
    this.sessions = [this.session];
    this.heldWriters = [this.writer];
    this.opts.onLog("WebTransport ready, listening for datagrams");

    // --- Optional secondary path (multi-relay MVP) ---
    // Also listens on relay nº 2 (same host, port 4444): the decoder
    // tolerates duplicates for free, and control frames broadcast on all
    // paths so AIMD feedback survives a collapse on either one. A failed
    // connect or timeout just degrades to single-path mode.
    const url2 = deriveSecondaryUrl(serverUrl);
    if (!url2) return;
    try {
      const s2 = new WebTransport(`${url2}?room=${roomId}`);
      s2.closed.catch((e) => {
        this.opts.onLog(`Secondary path closed: ${e?.reason || "unknown"}`);
      });
      const okP = s2.ready.then(() => true, () => false);
      const ok = await Promise.race([
        okP,
        sleep(SECONDARY_READY_TIMEOUT).then(() => false),
      ]);
      if (!ok) {
        try { s2.close(); } catch {}
        this.opts.onLog("Secondary relay not reachable — single-path mode");
        return;
      }
      this.reader2 = s2.datagrams.readable.getReader();
      this.writer2 = s2.datagrams.writable.getWriter();
      this.sessions.push(s2);
      this.heldWriters.push(this.writer2);
      this.opts.onLog(`Secondary relay connected (path B: ${url2})`);
    } catch (e) {
      this.opts.onLog(
        `Secondary relay failed (${e?.message || e}) — single-path mode`
      );
    }
  }

  /** Main receive loop. */
  async receiveLoop() {
    if (!this.reader) throw new Error("Not connected");
    this.opts.onLog("Starting receive loop");

    // Announce presence to the sender every 300 ms so it knows when to stream.
    this.keepaliveTimer = setInterval(() => {
      if (!this.paused) this.sendDatagram(encodeKeepalive());
    }, 300);

    // Rateless pump: report (fed, frag, maxEsi) every 500 ms so the sender
    // can pace itself. Without this the sender blasts blind and loses
    // fragments to queue overflow — that is where the 1.3× overhead came from.
    this.progressTimer = setInterval(() => {
      if (!this.complete) {
        // In waved mode the pump consumes DISTINCT counts — raw counts are
        // inflated by rescue duplicates and lie to the AIMD (the 10:16 run's
        // flood phases showed waste ≈ 0% because dupes masked the truth).
        const fed = this.waved ? this.distinct : this.fed;
        this.sendDatagram(encodeProgress(fed, this.usefulFragments, this.maxEsiSeen));

        // Bitmap feedback: one bitmap per armed incomplete wave. With
        // pipelined waves the sender may be streaming wave w+1 while wave w
        // still needs holes, so reporting only the newest wave would starve
        // the older one.
        if (this.waved && this.waves && this.waves.size) {
          for (const [w, st] of this.waves) {
            if (st.complete || !st.seen || st.seen.size >= st.k) continue;
            const bits = new Uint8Array(WAVE_BITMAP_BYTES);
            for (const lesi of st.seen) {
              bits[lesi >> 3] |= 1 << (lesi & 7);
            }
            this.sendDatagram(encodeWaveBitmap(w, bits));
          }
        }
      }
    }, PROGRESS_INTERVAL_MS);

    // One read loop PER connected path: each dispatches frames to the shared
    // receiver state (handlers are synchronous — atomic in single-threaded
    // JS), and duplicate frames across paths only refresh idempotent state.
    const loops = [this.readLoop(this.reader, "A")];
    if (this.reader2) loops.push(this.readLoop(this.reader2, "B"));
    try {
      const results = await Promise.allSettled(loops);
      for (const result of results) {
        if (result.status === "rejected") this.opts.onLog(`Receive path failed: ${result.reason?.message ?? result.reason}`);
      }
      if (this.receiveFailure) throw this.receiveFailure;
      if (this.paused) return { paused: true };
      if (!this.complete) throw new Error("All receive paths closed before the transfer completed");
    } finally {
      if (this.keepaliveTimer) clearInterval(this.keepaliveTimer);
      if (this.progressTimer) clearInterval(this.progressTimer);
      this.keepaliveTimer = null;
      this.progressTimer = null;
    }
  }

  /** One per-path read loop: dispatch frames to the shared receiver state. */
  async readLoop(reader, tag) {
    while (true) {
      // Bound waves waiting for durable storage: backpressure the datagram
      // reader instead of letting reconstructed waves pile up in memory.
      if (this.persistQueue.size >= 3) {
        const pending = [...this.persistQueue];
        await Promise.race([
          Promise.allSettled(pending),
          sleep(100),
        ]);
        if (this.receiveFailure) throw this.receiveFailure;
        continue;
      }
      const { done, value } = await reader.read();
      if (done) {
        this.opts.onLog(`Datagram stream ended (path ${tag})`);
        break;
      }

      let scoped;
      if (this.secure) {
        const packet = await this.secure.open(new Uint8Array(value));
        if (!packet) continue;
        if (packet.frame[0] !== FRAME_META && !this.secure.isPeer(packet.epoch, packet.publicKey)) continue;
        scoped = { id: this.secure.id, frame: packet.frame, epoch: packet.epoch, publicKey: packet.publicKey };
      } else {
        scoped = decodeTransfer(new Uint8Array(value));
        if (!scoped || (this.transferId && scoped.id !== this.transferId)) continue;
      }
      const data = scoped.frame;
      if (!this.transferId && data[0] !== FRAME_META) continue;

      const ft = frameType(data);
      switch (ft) {
        case FRAME_META:
          if (await this.acceptMeta(data, scoped.id)) {
            if (!this.transferId) this.transferId = scoped.id;
            if (this.secure) this.secure.adoptPeer(scoped.epoch, scoped.publicKey);
            this.sendDatagram(new Uint8Array([FRAME_META_ACK]));
            if (this.complete) this.announceDone();
            if (!this.restoreStarted) {
              this.restoreStarted = true;
              if (this.savedWaves.size) {
                this.restoringSaved = true;
                this.restoreSavedWaves().catch(e => this.failReceive(e));
              }
            }
          }
          break;
        case FRAME_FRAGMENT:
          this.handleFragment(data);
          break;
        case FRAME_DONE:
          this.opts.onLog("Sender finished (DONE)");
          break;
        case FRAME_DONE_ACK:
          if (data.length === 1 && this.doneTimer) {
            clearInterval(this.doneTimer);
            this.doneTimer = null;
          }
          break;
        case FRAME_PAUSE:
          if (data.length !== 1) break;
          this.sendDatagram(new Uint8Array([FRAME_PAUSE_ACK]));
          if (!this.complete && !this.paused) {
            this.paused = true;
            this.opts.onPaused();
            this.pauseTimer = setTimeout(() => {
              for (const session of this.sessions) { try { session.close(); } catch {} }
            }, 3000);
          }
          break;
        case FRAME_KEEPALIVE:
          // no-op
          break;
        case FRAME_PROGRESS:
          // Progress frames flow receiver → sender; ignore echoes.
          break;
        case FRAME_WAVEDONE:
          // WAVEDONE flows receiver → sender; ignore echoes.
          break;
        case FRAME_WAVEBITMAP:
          // WAVEBITMAP flows receiver → sender; ignore echoes.
          break;
        case FRAME_WAVE:
          this.handleWaveHeader(data);
          break;
        default:
          this.opts.onLog(`Unknown frame type: ${ft}`);
      }
    }
  }

  async acceptMeta(data, id) {
    if (this.meta) return this.handleMeta(data);
    if (this.initializingMeta) {
      if (this.initializingId !== id) return false;
      return this.initializingMeta;
    }
    this.initializingId = id;
    this.initializingMeta = (async () => {
      let meta;
      try { meta = JSON.parse(new TextDecoder().decode(data.subarray(1))); }
      catch { return false; }
      if (!validMeta(meta)) return false;
      if (meta.resumable) {
        if (meta.mode !== 'waves' || !/^[0-9a-f]{64}$/.test(meta.manifestRoot) || !this.opts.checkpoint?.store) return false;
        const { store, roomId } = this.opts.checkpoint;
        const previous = await store.loadSession(id);
        if (previous && (previous.role !== 'receiver' || previous.roomId !== roomId || !sameMeta(previous.meta, meta))) {
          throw new Error('Stored transfer metadata does not match');
        }
        const waves = await store.listWaves(id);
        if (waves.some(w => !Number.isSafeInteger(w) || w < 0 || w >= meta.totalWaves)) throw new Error('Invalid stored wave index');
        if (!previous && waves.length) throw new Error('Stored waves have no matching transfer');
        const alreadyStored = waves.reduce((sum, w) => sum + Math.min(meta.waveLen, meta.payloadLength - w * meta.waveLen), 0);
        if (store.ensureCapacity) await store.ensureCapacity(meta.payloadLength - alreadyStored);
        this.completedCheckpoint = Boolean(previous?.complete && waves.length === meta.totalWaves);
        await store.saveSession(id, { role: 'receiver', roomId, meta, createdAt: previous?.createdAt ?? Date.now(), ...(this.completedCheckpoint ? { complete: true } : {}) });
        this.savedWaves = new Set(waves);
      }
      return this.handleMeta(data);
    })();
    try { return await this.initializingMeta; }
    catch (e) { this.failReceive(e); throw e; }
    finally { this.initializingMeta = null; }
  }

  failReceive(error) {
    if (!this.receiveFailure) this.receiveFailure = error instanceof Error ? error : new Error(String(error));
    for (const session of this.sessions) { try { session.close(); } catch {} }
  }

  handleMeta(data) {
    let meta;
    try { meta = JSON.parse(new TextDecoder().decode(data.subarray(1))); }
    catch { this.opts.onLog("Invalid META"); return; }
    if (!validMeta(meta)) { this.opts.onLog("Invalid META"); return; }
    if (this.meta) {
      if (!sameMeta(this.meta, meta)) { this.opts.onLog("Conflicting META ignored"); return false; }
      return true;
    }
    let decoder = null;
    try {
      if (meta.mode !== "waves") decoder = new Decoder(meta.payloadLength, meta.symbolSize, meta.k, meta.checksumHex);
    } catch (e) { this.opts.onLog(`Invalid META: ${e.message}`); return; }
    this.meta = meta;
    this.opts.onLog(
      `META: ${this.meta.payloadLength} B, K=${this.meta.k}, symSize=${this.meta.symbolSize}`
    );

    this.usefulFragments = 0;
    this.waved = this.meta.mode === "waves";
    if (this.waved) {
      // One Decoder per wave, armed when its FRAME_WAVE header arrives.
      this.waves = new Map();
      this.waveBytes = new Map();
      this.pending = new Map();
      this.pendingCount = 0;
      this.wavesDone = 0;
      this.opts.onLog(
        `waved mode: ${this.meta.totalWaves} waves of ${this.meta.waveLen} B`
      );
    } else {
      this.decoder = decoder;
    }
    return true;
  }

  /** Waved mode: arm a wave (geometry + checksum ride in the header). */
  handleWaveHeader(data) {
    if (!this.waved || this.complete || this.paused) return;
    if (this.restoringSaved) return;
    let info = null;
    try {
      info = decodeWaveHeader(data);
    } catch {
      info = null;
    }
    if (!info) return;

    const expectedLen = Number.isSafeInteger(info.wave) && info.wave >= 0 && info.wave < this.meta.totalWaves
      ? Math.min(this.meta.waveLen, this.meta.payloadLength - info.wave * this.meta.waveLen) : 0;
    if (!expectedLen || info.len !== expectedLen || info.symbolSize !== this.meta.symbolSize ||
        info.k !== Math.ceil(expectedLen / info.symbolSize) ||
        typeof info.checksum !== "string" || !/^[0-9a-f]+$/i.test(info.checksum)) return;
    if (this.meta.resumable && !/^[0-9a-f]{64}$/.test(info.hash)) return;
    const existing = this.waves.get(info.wave);
    if (existing) {
      if (existing.len !== info.len || existing.k !== info.k ||
          (existing.hash !== undefined && existing.hash !== info.hash) ||
          (existing.checksum !== undefined && existing.checksum !== info.checksum)) return;
      if (existing.complete) this.sendDatagram(encodeWaveDone(info.wave));
      return;
    }

    let dec;
    try { dec = new Decoder(info.len, info.symbolSize, info.k, info.checksum); }
    catch (e) { this.opts.onLog(`Invalid wave header: ${e.message}`); return; }

    this.waves.set(info.wave, {
      dec,
      len: info.len,
      k: info.k,
      hash: info.hash,
      checksum: info.checksum,
      complete: false,
    });
    this.opts.onLog(
      `wave ${info.wave + 1}/${this.meta.totalWaves} armed (K=${info.k}, len=${info.len})`
    );

    // Replay any symbols that arrived before their header (datagrams are
    // unordered; the header is still first in practice).
    const pending = this.pending.get(info.wave);
    if (pending) {
      this.pending.delete(info.wave);
      this.pendingCount -= pending.length;
      for (const item of pending) {
        this.feedWaved(item.esi, item.data);
        if (this.complete) return;
      }
    }
  }

  handleFragment(data) {
    if (!this.meta || this.complete || this.paused || this.restoringSaved) return;
    const frag = validFragment(data, this.meta.symbolSize, this.secure ? SECURE_FRAGMENT_PAYLOAD : FRAGMENT_MAX_PAYLOAD);
    if (!frag) return;
    if ((!this.waved && frag.esi >= this.meta.budget) ||
        (this.waved && Math.floor(frag.esi / this.meta.k) >= this.meta.totalWaves)) return;
    if (this.waved) {
      // Late rescue copies of a finished wave carry nothing: skip reassembly.
      const wi = Math.floor(frag.esi / this.meta.k);
      const st = this.waves.get(wi);
      if (st?.complete) return;
    }
    this.received += 1;
    if (frag.esi > this.maxEsiSeen) this.maxEsiSeen = frag.esi;

    // Simulated loss
    if (Math.random() < this.opts.loss) {
      this.dropped += 1;
      return;
    }

    // Look up or create reassembly buffer for this esi
    let entry = this.reassembly.get(frag.esi);
    if (!entry) {
      entry = {
        parts: new Map(),
        total: frag.nseq,
        received: 0,
      };
      this.reassembly.set(frag.esi, entry);
    }

    // Deduplicate
    if (entry.parts.has(frag.seq)) return;

    entry.parts.set(frag.seq, frag.payload);
    entry.received += 1;
    // Useful = contributes to a symbol not already accepted by its decoder.
    if (!this.waved) {
      this.usefulFragments += 1;
    } else {
      const wi = Math.floor(frag.esi / this.meta.k);
      const st = this.waves.get(wi);
      const local = frag.esi - wi * this.meta.k;
      if (!st || (!st.complete && !st.seen?.has(local))) this.usefulFragments += 1;
    }

    // If this was a single-fragment symbol, feed immediately
    if (frag.nseq === 1) {
      this.feedSymbol(frag.esi, frag.payload);
      this.reassembly.delete(frag.esi);
    } else if (entry.received === frag.nseq) {
      // Reassemble
      const symbol = new Uint8Array(this.meta.symbolSize);
      let offset = 0;
      for (let i = 0; i < frag.nseq; i++) {
        const part = entry.parts.get(i);
        if (part) {
          symbol.set(part, offset);
          offset += part.length;
        }
      }
      this.feedSymbol(frag.esi, symbol);
      this.reassembly.delete(frag.esi);
    }

    // Bounded reassembly buffer: purge entries older than 5 min
    // (simplified: just keep count bounded)
    if (this.reassembly.size > 10000) {
      const oldest = this.reassembly.keys().next().value;
      this.reassembly.delete(oldest);
    }
  }

  feedSymbol(esi, data) {
    if (this.waved) {
      this.feedWaved(esi, data);
      return;
    }
    if (!this.decoder || this.complete) return;
    this.fed += 1;

    try {
      const complete = this.decoder.addSymbol(esi, data);
      if (this.fed % 200 === 0) {
        this.opts.onLog(
          `fed ${this.fed} symbols (distinct ${this.decoder.received()})`
        );
      }
      this.opts.onProgress({
        fed: this.fed,
        received: this.received,
        dropped: this.dropped,
      });

      if (complete && !this.complete) {
        const payload = this.decoder.reconstruct();
        if (payload.length !== this.meta.payloadLength) throw new Error("Reconstructed payload length mismatch");
        this.complete = true;
        if (this.progressTimer) clearInterval(this.progressTimer);
        const ok = payload.length === this.meta.payloadLength;
        const elapsed = (performance.now() - this.startedAt) / 1000;
        const mbps = (payload.length / 1048576) / elapsed;
        this.opts.onLog(
          `DECODED at ${this.fed} symbols (overhead x${(this.fed / this.meta.k).toFixed(3)}, ${mbps.toFixed(2)} MiB/s)`
        );
        this.opts.onResult({
          payload,
          ok,
          meta: this.meta,
          received: this.received,
          dropped: this.dropped,
          fed: this.fed,
          elapsed,
          mbps,
        });

        // Send DONE back to sender (held writer; ×3 for loss robustness)
        this.announceDone();
      }
    } catch (e) {
      this.opts.onLog("Decoder error: " + e.message);
    }
  }

  /** Waved mode: route a reassembled symbol into its wave's decoder.
   * Fragments carry a GLOBAL esi = wave * WAVE_K + local, so the routing
   * is pure arithmetic and needs no wave id in fragment frames. */
  feedWaved(esi, data) {
    if (this.complete) return;
    const idx = Math.floor(esi / this.meta.k);
    if (idx >= this.meta.totalWaves) return;
    const st = this.waves.get(idx);

    if (!st) {
      // Datagrams are unordered: symbols may beat their WAVE header.
      // Buffer a bounded number and replay it when the header arrives.
      if (!this.pending) this.pending = new Map();
      let list = this.pending.get(idx);
      if (!list) {
        list = [];
        this.pending.set(idx, list);
      }
      if (this.pendingCount < 4096 && list.length < WAVE_K) {
        list.push({ esi, data });
        this.pendingCount += 1;
      }
      return;
    }
    this.fed += 1;
    const local = esi - idx * this.meta.k;

    // Defense in depth: esi >= k silently corrupts the decoder's
    // inactivation solving (probed in bench/probe-overshoot.mjs).
    if (local >= st.k) return;

    if (st.complete) {
      // The wave is already decoded but redundancy is still flowing —
      // re-ack occasionally so the sender's rescue loop winds down even
      // if some WAVEDONE datagrams were lost.
      if (this.fed % 64 === 0) this.sendDatagram(encodeWaveDone(idx));
      return;
    }

    // Distinct tracking: the pump needs REAL distinct counts (raw feed
    // counts are inflated by rescue-loop duplicates and lie to the AIMD).
    if (!st.seen) st.seen = new Set();
    const isNew = !st.seen.has(local);
    if (isNew) {
      st.seen.add(local);
      this.distinct += 1;
    }

    try {
      const complete = st.dec.addSymbol(local, data);
      if (this.fed % 200 === 0) {
        this.opts.onLog(
          `fed ${this.fed} symbols (wave ${idx + 1}: distinct ${st.seen.size}/${st.k})`
        );
        // onProgress only feeds the page's DOM — throttle it: at flood
        // rates it was tens of thousands of calls/s for zero gain. The
        // pump's feedback lives in the 500 ms progressTimer instead.
        this.opts.onProgress({
          fed: this.distinct,
          received: this.received,
          dropped: this.dropped,
          wave: idx + 1,
          totalWaves: this.meta.totalWaves,
        });
      }

      if (complete) {
        const bytes = st.dec.reconstruct();
        if (bytes.length !== st.len) {
          this.opts.onLog(
            `wave ${idx + 1}: size mismatch (${bytes.length} ≠ ${st.len})`
          );
          return;
        }
        st.complete = true;
        st.dec.free();
        st.dec = null;
        this.wavesDone += 1;
        if (this.meta.resumable) {
          // Acknowledge decode immediately: durable persistence runs in the
          // background and only gates the final DONE confirmation, not the
          // next wave. Losing a wave before it is persisted just means a
          // resume re-sends it (the sender keeps its checkpoint until DONE).
          const persistence = this.persistWave(idx, st, bytes);
          this.persistQueue.add(persistence);
          persistence.then(
            () => this.persistQueue.delete(persistence),
            e => { this.persistQueue.delete(persistence); this.failReceive(e); }
          );
        } else {
          this.waveBytes.set(idx, bytes);
        }
        this.opts.onLog(
          `wave ${idx + 1}/${this.meta.totalWaves} decoded (${this.wavesDone} waves)`
        );
        // ×3: the return path is lossy and THIS frame is what ends the
        // sender's wave — losing all three costs an entire rescue cycle.
        for (let i = 0; i < 3; i++) this.sendDatagram(encodeWaveDone(idx));
        if (this.wavesDone === this.meta.totalWaves) {
          if (this.meta.resumable) {
            this.finishWhenPersisted().catch(e => this.failReceive(e));
          } else {
            this.finishWaved();
          }
        }
      }
    } catch (e) {
      this.opts.onLog(
        `decoder error (wave ${idx + 1}): ${e?.stack ?? e?.message ?? e}`
      );
    }
  }

  async restoreSavedWaves() {
    for (const i of [...this.savedWaves].sort((a, b) => a - b)) {
      const bytes = await this.opts.checkpoint.store.loadWave(this.transferId, i);
      const len = Math.min(this.meta.waveLen, this.meta.payloadLength - i * this.meta.waveLen);
      if (!bytes || bytes.length !== len) throw new Error(`Stored wave ${i + 1} is missing or corrupted`);
      const hash = await hashBytes(bytes);
      this.waves.set(i, { len, k: Math.ceil(len / this.meta.symbolSize), hash, complete: true });
      this.wavesDone++;
      this.sendDatagram(encodeWaveDone(i));
    }
    this.restoringSaved = false;
    if (this.wavesDone === this.meta.totalWaves) await this.finishCheckpointed();
  }

  async persistWave(idx, st, bytes) {
    if (await hashBytes(bytes) !== st.hash) throw new Error(`Wave ${idx + 1} failed SHA-256 verification`);
    await this.opts.checkpoint.store.saveWave(this.transferId, idx, bytes);
    this.savedWaves.add(idx);
  }

  /** Wait for background durable writes, then verify the manifest and send DONE. */
  async finishWhenPersisted() {
    while (this.persistQueue.size) {
      const results = await Promise.allSettled([...this.persistQueue]);
      const failed = results.find(r => r.status === 'rejected');
      if (failed) {
        this.failReceive(failed.reason);
        return;
      }
    }
    if (this.receiveFailure || this.complete) return;
    await this.finishCheckpointed();
  }

  async finishCheckpointed() {
    if (this.finishingCheckpoint) return this.finishingCheckpoint;
    this.finishingCheckpoint = (async () => {
      const hashes = Array.from({ length: this.meta.totalWaves }, (_, i) => this.waves.get(i)?.hash);
      const root = await manifestRootFromHashes(this.meta.payloadLength, this.meta.waveLen, hashes);
      if (root !== this.meta.manifestRoot) throw new Error('Reconstructed file manifest does not match');
      const store = this.opts.checkpoint.store;
      const session = await store.loadSession(this.transferId);
      if (!session || !sameMeta(session.meta, this.meta)) throw new Error('Transfer checkpoint is missing');
      await store.saveSession(this.transferId, { ...session, complete: true });
      this.finishWaved();
    })();
    return this.finishingCheckpoint;
  }

  /** Waved mode: concatenate all waves, deliver, send overall DONE. */
  finishWaved() {
    for (let w = 0; w < this.meta.totalWaves; w++) {
      if (this.meta.resumable ? !this.waves.get(w)?.complete : !this.waveBytes.has(w)) {
        this.opts.onLog(`Cannot finish: wave ${w + 1} is missing`);
        return;
      }
    }
    this.complete = true;
    if (this.progressTimer) clearInterval(this.progressTimer);

    const out = this.meta.resumable ? null : new Uint8Array(this.meta.payloadLength);
    const ok = true;
    for (let w = 0; out && w < this.meta.totalWaves; w++) {
      const bytes = this.waveBytes.get(w);
      out.set(bytes, w * this.meta.waveLen);
    }
    const elapsed = (performance.now() - this.startedAt) / 1000;
    const mbps = (this.meta.payloadLength / 1048576) / elapsed;
    const totalK = Math.ceil(this.meta.payloadLength / this.meta.symbolSize);
    const expectedWaves = this.meta.resumable
      ? Array.from({ length: this.meta.totalWaves }, (_, i) => ({ len: this.waves.get(i).len, hash: this.waves.get(i).hash }))
      : null;
    this.opts.onLog(
      `DECODED ${this.meta.payloadLength} bytes from ${this.meta.totalWaves} waves ` +
        `(overhead x${(this.fed / totalK).toFixed(3)}, ${mbps.toFixed(2)} MiB/s)`
    );
    this.opts.onResult({
      payload: out,
      ...(this.meta.resumable ? { saveTo: handle => this.saveCheckpointedFile(handle, expectedWaves) } : {}),
      ok,
      meta: this.meta,
      received: this.received,
      dropped: this.dropped,
      fed: this.fed,
      elapsed,
      mbps,
    });

    // Send overall DONE back to sender (held writer; ×3 for loss robustness)
    this.announceDone();
  }

  async saveCheckpointedFile(handle, expectedWaves) {
    const output = await handle.createWritable();
    try {
      for (let i = 0; i < this.meta.totalWaves; i++) {
        const bytes = await this.opts.checkpoint.store.loadWave(this.transferId, i);
        const st = expectedWaves[i];
        if (!bytes || !st || bytes.length !== st.len || await hashBytes(bytes) !== st.hash) throw new Error(`Stored wave ${i + 1} is missing or corrupted`);
        await output.write(bytes);
      }
      await output.close();
    } catch (e) {
      try { await output.abort(); } catch {}
      throw e;
    }
  }

  announceDone() {
    if (this.doneTimer) return;
    this.sendDatagram(encodeDone());
    const deadline = performance.now() + this.opts.doneRetryMs;
    this.doneTimer = setInterval(() => {
      if (performance.now() >= deadline) {
        clearInterval(this.doneTimer);
        this.doneTimer = null;
        this.opts.onLog('Completion acknowledgement was not received');
        return;
      }
      this.sendDatagram(encodeDone());
    }, 400);
  }

  /** Sends a control frame back to the sender (KEEPALIVE/PROGRESS/
   * WAVEDONE/WAVEBITMAP/DONE) — broadcast on EVERY connected path: tiny
   * frames, and broadcasting keeps the AIMD feedback alive through the
   * healthy path during a collapse on the other one. */
  async sendDatagram(data) {
    if (this.secure) {
      try { data = await this.secure.seal(data, { short: Boolean(this.secure.peer) }); }
      catch (e) { this.opts.onLog(`Secure control frame failed: ${e.message}`); return; }
    } else if (data[0] !== FRAME_KEEPALIVE) {
      if (!this.transferId) return;
      data = encodeTransfer(this.transferId, data);
    }
    for (const w of this.heldWriters) {
      if (!w) continue;
      try { await w.write(data); } catch {}
    }
  }

  async close() {
    if (this.keepaliveTimer) clearInterval(this.keepaliveTimer);
    if (this.progressTimer) clearInterval(this.progressTimer);
    if (this.doneTimer) clearInterval(this.doneTimer);
    if (this.pauseTimer) clearTimeout(this.pauseTimer);
    // Never drop an in-flight durable wave write on close.
    if (this.persistQueue?.size) {
      try { await Promise.allSettled([...this.persistQueue]); } catch {}
    }
    this.heldWriters = [];
    if (this.decoder) { this.decoder.free(); this.decoder = null; }
    if (this.waves) {
      for (const st of this.waves.values()) st.dec?.free();
      this.waves.clear();
    }
    this.reassembly.clear();
    this.pending?.clear();
    this.waveBytes?.clear();
    for (const s of this.sessions) {
      try { s.close(); } catch {}
    }
  }
}
