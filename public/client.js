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
const PUMP_RATE_CAP = 512;
// One-step bounded blind probe: when PROGRESS frames go missing we raise the
// rate once to a safe ceiling. Exponential ×1.5 climbing fed the flood spiral
// (no PROGRESS → blast → receiver's return path chokes → still no PROGRESS).
const BLIND_PROBE_RATE = 256;
// During rescue the redundancy is INTENTIONAL (chasing the missing esi).
// Honest distinct metrics make waste look like 80–100% there — backing off
// normally would slow the wave to a crawl (loss-2% test: rescue pinned at
// the 32 floor never finished inside the test watchdog). Hold this floor.
const RESCUE_RATE_FLOOR = 128;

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
    };
    this.encoder = null;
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
        if (value.length === 1 && value[0] === FRAME_KEEPALIVE) {
          this.receiverAlive = true;
          this.lastReceiverSeen = performance.now();
          if (this.pathSeen) this.pathSeen[idx] = performance.now();
          continue;
        }
        const scoped = decodeTransfer(value);
        if (!scoped || scoped.id !== this.transferId) continue;
        const data = scoped.frame;
        const ft = data[0];
        if (ft === FRAME_META_ACK && data.length === 1) {
          this.metaAcknowledged = true;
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
   *   waste = wire bytes that produced nothing         (congestion signal)
   * waste small AND drain keeping up → probe up (×1.25/epoch)
   * waste appears                  → back off (×0.5), floor 32 syms/s
   */
  onReceiverProgress(p) {
    const now = performance.now();
    this.lastProgressAt = now;
    const last = this.lastProgress;
    if (!last) { this.lastProgress = { fed: p.fed, frag: p.frag, t: now }; return; }
    const dt = (now - last.t) / 1000;
    if (dt < 0.1) return;
    const dfed = p.fed - last.fed;
    const dfrag = p.frag - last.frag;
    if (dfed < 0 || dfrag < 0) return;
    this.lastProgress = { fed: p.fed, frag: p.frag, t: now };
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
    } else if (waste >= 0.02) {
      // Redundancy produces nothing new: back off (congestion signal).
      this.rate = Math.max(32, this.rate * 0.5);
    } else if (drain >= 0.9 * prev) {
      // Drain keeps up with our rate: safe to probe upward.
      this.rate = Math.min(PUMP_RATE_CAP, this.rate * 1.25);
    } else {
      // Waste looks zero but the drain doesn't follow our rate (hidden
      // congestion — buffers absorbing at the relay/OS): recede slowly.
      this.rate = Math.max(32, this.rate * 0.9);
    }

    // Rescue clamp: chase-rate never collapses below the rescue floor.
    if (this.rescuing) this.rate = Math.max(RESCUE_RATE_FLOOR, this.rate);

    if (now - this.lastPumpLog > 2000) {
      this.lastPumpLog = now;
      this.opts.onLog(
        `pump: rate ${Math.round(prev)} → ${Math.round(this.rate)} syms/s ` +
          `(drain ${drain.toFixed(1)} syms/s, waste ${(waste * 100).toFixed(1)}%)`
      );
    }
  }

  /**
   * Fresh WAVEBITMAP feedback for a wave → missing local esi.
   * Returns the hole array (possibly empty), or null when the bitmap is
   * absent/stale (> maxAgeMs) — the caller then falls back to round-robin.
   */
  bitmapHoles(wave, kLocal, maxAgeMs = 3000) {
    const bmp = this.waveBitmap?.[wave];
    if (!bmp || performance.now() - bmp.at > maxAgeMs) return null;
    const holes = [];
    for (let lesi = 0; lesi < kLocal; lesi++) {
      if ((bmp.bits[lesi >> 3] & (1 << (lesi & 7))) === 0) holes.push(lesi);
    }
    return holes;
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
  async broadcast(data) {
    const scoped = encodeTransfer(this.transferId, data);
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
    const frame = encodeTransfer(this.transferId, new Uint8Array([FRAME_DONE_ACK]));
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

  /** Starts sending a payload. Sends META, then datagrams, until DONE or budget. */
  async sendPayload(payload) {
    if (!this.session) throw new Error("Not connected");
    await loadWASM();
    this.cancelled = false;
    this.transferId = newTransferId();
    this.metaAcknowledged = false;
    this.metrics = { bytesSent: 0, fragmentsSent: 0 };

    const isBlob = typeof Blob !== "undefined" && payload instanceof Blob;
    const payloadLength = isBlob ? payload.size : payload.length;
    if (!Number.isSafeInteger(payloadLength) || payloadLength <= 0) throw new Error("Empty or invalid file");
    const waved = payloadLength > WAVE_THRESHOLD;
    if (isBlob && !waved) payload = new Uint8Array(await payload.arrayBuffer());
    const waveLen = WAVE_K * WAVE_SYMBOL_SIZE; // 8.4 MiB per wave
    const totalWaves = waved ? Math.ceil(payloadLength / waveLen) : 1;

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

    const writes = [];
    this.activeWrites = writes;
    try {
    for (const s of this.sessions) writes.push(s.datagrams.writable.getWriter());

    // Wait for the receiver to announce itself via KEEPALIVE before
    // streaming: the relay drops datagrams sent before the 2nd peer joins.
    this.opts.onLog("Waiting for the receiver to join the room (up to 3 min)…");
    const waitStart = performance.now();
    while (!this.receiverAlive && performance.now() - waitStart < 180000) {
      this.checkCancelled();
      await sleep(200);
    }
    if (!this.receiverAlive) {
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
    await this.broadcast(metaFrame);
    const metaDeadline = performance.now() + 20000;
    while (!this.metaAcknowledged && performance.now() < metaDeadline) {
      this.checkCancelled();
      await sleep(400);
      if (!this.metaAcknowledged) await this.broadcast(metaFrame);
    }
    if (!this.metaAcknowledged) throw new Error("Receiver did not acknowledge META (protocol v2 required)");

    const start = performance.now();
    let lastLog = start;
    let lastSent = 0;

    // Rateless pump pacing: leaky-bucket at `rate` symbols/s, AIMD-steered.
    const activeSymbolSize = waved ? WAVE_SYMBOL_SIZE : this.opts.symbolSize;
    this.nseq = Math.ceil(activeSymbolSize / FRAGMENT_MAX_PAYLOAD);
    this.rate = this.opts.rate ?? 256;
    this.rateAcc = 0;
    this.pumpClock = performance.now();
    this.lastProgressAt = 0;
    this.lastBlindProbe = 0;
    this.rescuing = false; // true while a wave is chasing missing esi
    this.waveBitmap = {}; // reset per transfer: only this run's bitmaps count
    this.lastProgress = null;

    if (waved) {
      // ---- Waved mode: sequential waves; global esi = wave * WAVE_K + local.
      for (let w = 0; w < totalWaves && !this.done; w++) {
        this.waveFlags[w] = false;
        const startOffset = w * waveLen;
        const endOffset = Math.min(payloadLength, (w + 1) * waveLen);
        const slice = isBlob ? new Uint8Array(await payload.slice(startOffset, endOffset).arrayBuffer())
          : payload.subarray(startOffset, endOffset);
        const encoder = new Fountain(slice, WAVE_SYMBOL_SIZE);
        this.waveEncoder = encoder;
        const kLocal = Number(encoder.k());
        const baseEsi = w * WAVE_K;
        // Exactly K symbols: emitting esi >= k feeds the decoder rows outside
        // its domain (probed: silently corrupts reconstruct with a checksum
        // mismatch). Residual redundancy below comes from the rescue loop.
        const target = kLocal;

        const waveStart = performance.now();
        this.opts.onLog(
          `wave ${w + 1}/${totalWaves}: K=${kLocal}, rate ${Math.round(this.rate)} syms/s`
        );

        // Per-wave header, sent three times (datagrams are unreliable).
        const header = encodeWaveHeader({
          wave: w,
          len: slice.length,
          k: kLocal,
          symbolSize: WAVE_SYMBOL_SIZE,
          checksum: encoder.checksumHex(),
        });
        await this.broadcast(header);
        await this.broadcast(header);
        await this.broadcast(header);

        for (
          let lesi = 0;
          lesi < target && !this.done && !this.waveFlags[w];
          lesi++
        ) {
          await this.acquireSlot();
          const sym = encoder.encodeSymbol(lesi);
          await this.sendSymbolRR(baseEsi + lesi, sym);
          this.sent += 1;
        }

        // Rateless rescue, bitmap-first: the receiver reports its seen-set
        // (WAVEBITMAP every 500 ms) so we inject ONLY the missing holes.
        // Measured (run 11:19): blind re-emission of all esi cost 30-140 s of
        // tail per wave — 60% of the whole transfer — to fetch 1-16
        // stragglers. Fallback: round-robin over ALL esi when the bitmap is
        // absent, stale (>3 s), or empty (also re-announces the header).
        this.rescuing = true;
        let guard = 0; // extra symbols emitted this wave
        let rr = 0; // round-robin cursor (fallback mode)
        let bitmapPasses = 0;
        let bitmapHoles = 0;
        while (!this.waveFlags[w] && !this.done && guard < 4 * kLocal) {
          const holes = this.bitmapHoles(w, kLocal);
          if (holes && holes.length > 0 && holes.length < kLocal) {
            for (const lesi of holes) {
              if (this.waveFlags[w] || this.done) break;
              await this.acquireSlot();
              const sym = encoder.encodeSymbol(lesi);
              await this.sendSymbolRR(baseEsi + lesi, sym);
              this.sent += 1;
            }
            bitmapPasses += 1;
            bitmapHoles += holes.length;
            guard += holes.length;
            if (bitmapPasses === 1 || bitmapPasses % 20 === 0) {
              this.opts.onLog(
                `wave ${w + 1}: bitmap rescue — ${holes.length} hole(s) injected (pass ${bitmapPasses})`
              );
            }
            // Don't re-read the same snapshot in a tight loop: give the next
            // bitmap tick (~500 ms) time to land, WAVEDONE x3 included.
            if (!this.waveFlags[w] && !this.done) await sleep(250);
            continue;
          }
          // Fallback: re-cycle ALL esi round-robin (0,1,2,…<kLocal) — random
          // re-emission leaves a residual e^-3 probability per esi of never
          // being re-sent; round-robin guarantees coverage.
          await this.acquireSlot();
          const lesi = rr % kLocal;
          const sym = encoder.encodeSymbol(lesi);
          await this.sendSymbolRR(baseEsi + lesi, sym);
          this.sent += 1;
          rr += 1;
          guard += 1;
          if (rr % 500 === 0) {
            this.opts.onLog(
              `wave ${w + 1}: rescue — ${guard} extra symbols emitted`
            );
          }
          if (rr % kLocal === 0) {
            // A lost WAVE header (x3 miss) silently dead-ends a wave;
            // re-announce on EVERY rescue cycle, not just once.
            this.opts.onLog(`wave ${w + 1}: re-announcing wave header`);
            await this.broadcast(header);
            await this.broadcast(header);
          }
        }
        if (bitmapPasses > 0) {
          this.opts.onLog(
            `wave ${w + 1}: bitmap rescue closed ${bitmapHoles} hole(s) in ${bitmapPasses} pass(es)`
          );
        }

        if (!this.waveFlags[w] && !this.done) {
          // Empirically (run 10:16, wave 25): under flood the LAST missing symbols
          // keep landing behind the overflow — the receiver decoded wave 25 a
          // single second after the flood stopped. Never kill the transfer
          // here: drop to a slow drip round-robin and give the queues 90 s.
          this.opts.onLog(
            `wave ${w + 1}: rescue cap reached — slow drip 64 syms/s (90 s budget)`
          );
          await this.broadcast(header);
          await this.broadcast(header);
          const dripDeadline = performance.now() + 90000;
          let drip = 0;
          while (
            !this.waveFlags[w] &&
            !this.done &&
            performance.now() < dripDeadline
          ) {
            // Bitmap-aware drip: when the receiver still reports holes, drip
            // the hole itself instead of walking all k esi blind.
            const dholes = this.bitmapHoles(w, kLocal);
            const lesi =
              dholes && dholes.length > 0 && dholes.length < kLocal
                ? dholes[0]
                : drip % kLocal;
            const sym = encoder.encodeSymbol(lesi);
            await this.sendSymbolRR(baseEsi + lesi, sym);
            this.sent += 1;
            drip += 1;
            if (drip % 64 === 0) await this.broadcast(header);
            await sleep(1000 / 64);
          }
        }

        if (!this.waveFlags[w] && !this.done) {
          throw new Error(`Wave ${w + 1} never completed`);
        }
        encoder.free();
        this.waveEncoder = null;
        this.rescuing = false;
        if (this.done) break;

        const wdt = ((performance.now() - waveStart) / 1000).toFixed(1);
        this.opts.onLog(`wave ${w + 1}/${totalWaves}: acked in ${wdt}s`);
        const now = performance.now();
        const dt = Math.max(0.001, (now - lastLog) / 1000);
        const inst =
          ((this.sent - lastSent) * WAVE_SYMBOL_SIZE) / 1048576 / dt;
        const avg = (payloadLength / 1048576) / ((now - start) / 1000);
        this.opts.onLog(
          `sent ${this.sent} symbols (inst ${inst.toFixed(2)} MiB/s, avg ${avg.toFixed(2)} MiB/s)`
        );
        this.opts.onProgress({
          sent: this.sent,
          avg,
          inst,
          meta: this.meta,
          wave: w + 1,
          totalWaves,
        });
        lastLog = now;
        lastSent = this.sent;
      }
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
          const avg = (payloadLength / 1048576) / ((now - start) / 1000);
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

    } finally {
      for (const w of writes) {
        try { w.releaseLock(); } catch {}
      }
      this.activeWrites = [];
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
      const need = 1000 / this.rate; // ms per slot
      const now = performance.now();
      this.rateAcc += (now - this.pumpClock) / need;
      this.pumpClock = now;
      if (this.rateAcc >= 1) break;
      await sleep(Math.max(1, Math.min(50, (1 - this.rateAcc) * need)));
    }
    this.rateAcc = Math.min(this.rateAcc - 1, 4);
  }

  /** Fragments a symbol into datagrams and sends each with pacing. */
  async sendSymbol(write, esi, symbol) {
    const nseq = Math.ceil(symbol.length / FRAGMENT_MAX_PAYLOAD);

    if (nseq <= 1) {
      // Fits in a single datagram
      const frag = encodeFragment(esi, 0, 1, 0, symbol);
      const scoped = encodeTransfer(this.transferId, frag);
      await write.write(scoped);
      this.metrics.bytesSent += scoped.length;
      this.metrics.fragmentsSent += 1;
    } else {
      for (let i = 0; i < nseq; i++) {
        const offset = i * FRAGMENT_MAX_PAYLOAD;
        const chunk = symbol.subarray(offset, offset + FRAGMENT_MAX_PAYLOAD);
        const frag = encodeFragment(esi, i, nseq, offset, chunk);
        const scoped = encodeTransfer(this.transferId, frag);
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
    };
    this.reader = null;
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
      if (!this.complete) this.sendDatagram(encodeKeepalive());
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
        this.sendDatagram(encodeProgress(fed, this.received, this.maxEsiSeen));

        // Bitmap feedback: which local esi of the highest armed, incomplete
        // wave have arrived — the sender's rescue then targets ONLY the
        // holes instead of re-emitting the whole wave blind (run 11:19:
        // tails 30-140 s = 60% of the transfer for 1-16 missing symbols).
        if (this.waved && this.waves && this.waves.size) {
          let target = -1;
          for (const [w, st] of this.waves) {
            if (!st.complete) target = Math.max(target, w);
          }
          if (target >= 0) {
            const st = this.waves.get(target);
            if (!st.complete && st.seen && st.seen.size < st.k) {
              const bits = new Uint8Array(WAVE_BITMAP_BYTES);
              for (const lesi of st.seen) {
                bits[lesi >> 3] |= 1 << (lesi & 7);
              }
              this.sendDatagram(encodeWaveBitmap(target, bits));
            }
          }
        }
      }
    }, 500);

    // One read loop PER connected path: each dispatches frames to the shared
    // receiver state (handlers are synchronous — atomic in single-threaded
    // JS), and duplicate frames across paths only refresh idempotent state.
    const loops = [this.readLoop(this.reader, "A")];
    if (this.reader2) loops.push(this.readLoop(this.reader2, "B"));
    await Promise.all(loops);
  }

  /** One per-path read loop: dispatch frames to the shared receiver state. */
  async readLoop(reader, tag) {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        this.opts.onLog(`Datagram stream ended (path ${tag})`);
        break;
      }

      const scoped = decodeTransfer(new Uint8Array(value));
      if (!scoped || (this.transferId && scoped.id !== this.transferId)) continue;
      const data = scoped.frame;
      if (!this.transferId && data[0] !== FRAME_META) continue;

      const ft = frameType(data);
      switch (ft) {
        case FRAME_META:
          if (this.handleMeta(data)) {
            if (!this.transferId) this.transferId = scoped.id;
            this.sendDatagram(new Uint8Array([FRAME_META_ACK]));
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
    if (!this.waved || this.complete) return;
    let info = null;
    try {
      info = decodeWaveHeader(data);
    } catch {
      info = null;
    }
    if (!info || this.waves.has(info.wave)) return;

    const expectedLen = Number.isSafeInteger(info.wave) && info.wave >= 0 && info.wave < this.meta.totalWaves
      ? Math.min(this.meta.waveLen, this.meta.payloadLength - info.wave * this.meta.waveLen) : 0;
    if (!expectedLen || info.len !== expectedLen || info.symbolSize !== this.meta.symbolSize ||
        info.k !== Math.ceil(expectedLen / info.symbolSize) ||
        typeof info.checksum !== "string" || !/^[0-9a-f]+$/i.test(info.checksum)) return;

    let dec;
    try { dec = new Decoder(info.len, info.symbolSize, info.k, info.checksum); }
    catch (e) { this.opts.onLog(`Invalid wave header: ${e.message}`); return; }

    this.waves.set(info.wave, {
      dec,
      len: info.len,
      k: info.k,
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
    if (!this.meta || this.complete) return;
    const frag = validFragment(data, this.meta.symbolSize);
    if (!frag) return;
    if ((!this.waved && frag.esi >= this.meta.budget) ||
        (this.waved && Math.floor(frag.esi / this.meta.k) >= this.meta.totalWaves)) return;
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
        if (this.keepaliveTimer) clearInterval(this.keepaliveTimer);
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
        this.waveBytes.set(idx, bytes);
        this.wavesDone += 1;
        this.opts.onLog(
          `wave ${idx + 1}/${this.meta.totalWaves} decoded (${this.wavesDone} waves)`
        );
        // ×3: the return path is lossy and THIS frame is what ends the
        // sender's wave — losing all three costs an entire rescue cycle.
        for (let i = 0; i < 3; i++) this.sendDatagram(encodeWaveDone(idx));
        if (this.wavesDone === this.meta.totalWaves) this.finishWaved();
      }
    } catch (e) {
      this.opts.onLog(
        `decoder error (wave ${idx + 1}): ${e?.stack ?? e?.message ?? e}`
      );
    }
  }

  /** Waved mode: concatenate all waves, deliver, send overall DONE. */
  finishWaved() {
    for (let w = 0; w < this.meta.totalWaves; w++) {
      if (!this.waveBytes.has(w)) {
        this.opts.onLog(`Cannot finish: wave ${w + 1} is missing`);
        return;
      }
    }
    this.complete = true;
    if (this.keepaliveTimer) clearInterval(this.keepaliveTimer);
    if (this.progressTimer) clearInterval(this.progressTimer);

    const out = new Uint8Array(this.meta.payloadLength);
    const ok = true;
    for (let w = 0; w < this.meta.totalWaves; w++) {
      const bytes = this.waveBytes.get(w);
      out.set(bytes, w * this.meta.waveLen);
    }
    const elapsed = (performance.now() - this.startedAt) / 1000;
    const mbps = (out.length / 1048576) / elapsed;
    const totalK = Math.ceil(this.meta.payloadLength / this.meta.symbolSize);
    this.opts.onLog(
      `DECODED ${out.length} bytes from ${this.meta.totalWaves} waves ` +
        `(overhead x${(this.fed / totalK).toFixed(3)}, ${mbps.toFixed(2)} MiB/s)`
    );
    this.opts.onResult({
      payload: out,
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

  announceDone() {
    if (this.doneTimer) return;
    this.sendDatagram(encodeDone());
    this.doneTimer = setInterval(() => this.sendDatagram(encodeDone()), 400);
  }

  /** Sends a control frame back to the sender (KEEPALIVE/PROGRESS/
   * WAVEDONE/WAVEBITMAP/DONE) — broadcast on EVERY connected path: tiny
   * frames, and broadcasting keeps the AIMD feedback alive through the
   * healthy path during a collapse on the other one. */
  async sendDatagram(data) {
    if (data[0] !== FRAME_KEEPALIVE) {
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
    this.heldWriters = [];
    if (this.decoder) { this.decoder.free(); this.decoder = null; }
    if (this.waves) {
      for (const st of this.waves.values()) st.dec.free();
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
