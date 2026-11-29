// WAlLY WebRTC fallback client — same API surface as client.js but over
// WebRTC DataChannels, for browsers without WebTransport (Safari/Firefox).
//
// Signaling (SDP offer/answer exchange) goes through the HTTP signaling API:
//   POST /api/rooms                      -> { roomId }
//   GET  /api/rooms/:id                  -> room info
//   POST /api/rooms/:id/sdp              -> { type: "offer"|"answer", sdp }
//   GET  /api/rooms/:id/sdp?type=...     -> { type, sdp } (non-consuming poll)
//
// Data-channel framing: identical to shared/frames.js (first byte = type).
// Channel config: ordered:false + maxRetransmits:0 (pure unreliable) — the
// fountain codec absorbs losses, so SCTP retransmission would be wasted work.
//
// Receiver-side reassembly: fountain symbols can span several channel
// messages, so fragments are buffered per-ESI and only COMPLETE symbols are
// fed into the decoder (a truncated symbol would corrupt the equations).

import init from "../pkg/orbit_wasm.js";
import { Fountain, Decoder } from "../pkg/orbit_wasm.js";
import {
  decodeMeta,
  validFragment,
  validMeta,
  sameMeta,
  encodeMeta,
  encodeFragment,
  encodeDone,
  FRAME_DONE,
  FRAME_META,
  FRAME_FRAGMENT,
  FRAME_META_ACK,
  FRAME_DONE_ACK,
  FRAGMENT_MAX_PAYLOAD,
  newTransferId,
  encodeTransfer,
  decodeTransfer,
} from "../shared/frames.js";
// Re-export so index.html can keep a single import path for the WASM loader.
export { Fountain as OrbitEncoder, Decoder as OrbitDecoder };

let wasmReady = null;
export async function loadWASM() {
  if (wasmReady) return wasmReady;
  wasmReady = init();
  return wasmReady;
}

// Public STUN so ICE can traverse NATs across the Internet (host-only
// candidates only ever connect on the same machine/LAN).
const ICE_SERVERS = [
  { urls: "stun:stun.l.google.com:19302" },
  { urls: "stun:stun1.l.google.com:19302" },
];

const DEFAULT_SYMBOL_SIZE = 4096;
const DEFAULT_BUDGET = 10000;

// Sender pacing: SCTP buffers outbound data; blowing past low water slows the
// pipe to a crawl, blowing past high water can stall or drop the socket.
const HIGH_WATER = 1 * 1024 * 1024; // stop offering more data above 1 MiB buffered
const LOW_WATER = 256 * 1024; // resume below 256 KiB buffered

const POLL_INTERVAL_MS = 1000;
const ANSWER_TIMEOUT_MS = 90_000; // sender waits for the receiver's answer
const OFFER_TIMEOUT_MS = 120_000; // receiver waits for the host's offer
const NO_META_TIMEOUT_MS = 120_000; // receiver: channel open but no META
const INACTIVITY_TIMEOUT_MS = 25_000; // receiver: no fragments for this long
const DONE_GRACE_MS = 15_000; // sender: budget exhausted, wait for DONE

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/* -------------------------------------------------------------------------- */
/*                              Signaling helpers                              */
/* -------------------------------------------------------------------------- */

async function postSdp(signalingUrl, roomId, type, sdp) {
  const res = await fetch(`${signalingUrl}/api/rooms/${roomId}/sdp`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ type, sdp }),
  });
  if (!res.ok) throw new Error(`signaling POST failed: ${res.status}`);
}

/** Polls GET /sdp?type=... until an SDP of that type exists. Non-consuming. */
async function pollSdp(signalingUrl, roomId, type, timeoutMs, onLog) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(
        `${signalingUrl}/api/rooms/${roomId}/sdp?type=${type}`
      );
      if (res.ok) {
        const data = await res.json();
        if (data.sdp) return data.sdp;
      }
    } catch (e) {
      onLog(`signaling poll error: ${e.message}`);
    }
    await sleep(POLL_INTERVAL_MS);
  }
  throw new Error(`Timeout waiting for ${type} SDP`);
}

function waitDataChannelOpen(channel, timeoutMs) {
  return new Promise((resolve, reject) => {
    if (channel.readyState === "open") return resolve();
    const timer = setTimeout(
      () => reject(new Error("DataChannel failed to open in time")),
      timeoutMs
    );
    channel.onopen = () => {
      clearTimeout(timer);
      resolve();
    };
    channel.onclose = () => {
      clearTimeout(timer);
      reject(new Error("DataChannel closed before opening"));
    };
  });
}

/* -------------------------------------------------------------------------- */
/*                                   Sender                                    */
/* -------------------------------------------------------------------------- */

export class WallyWebRTCSender {
  constructor(opts = {}) {
    this.opts = {
      symbolSize: opts.symbolSize ?? DEFAULT_SYMBOL_SIZE,
      budget: opts.budget ?? DEFAULT_BUDGET,
      filename: opts.filename ?? "transfer.bin",
      signalingUrl: opts.signalingUrl ?? window.location.origin,
      roomId: opts.roomId,
      onLog: opts.onLog ?? (() => {}),
      onProgress: opts.onProgress ?? (() => {}),
    };
    this.pc = null;
    this.channel = null;
    this.encoder = null;
    this.meta = null;
    this.sent = 0;
    this.done = false;
    this.closed = false;
    this.transferId = null;
    this.metaAcknowledged = false;
  }

  /** SDP exchange + send META, then fountain symbols until DONE or budget. */
  async start(payload) {
    await loadWASM();
    this.transferId = newTransferId();
    this.metaAcknowledged = false;
    const { roomId, signalingUrl } = this.opts;
    if (!roomId) throw new Error("WallyWebRTCSender: roomId is required");

    // --- 1. Connect state -------------------------------------------------
    this.pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
    // The receiver must find this channel via pc.ondatachannel — creating a
    // second channel there would negotiate a different, unconnected one.
    this.channel = this.pc.createDataChannel("wally", {
      ordered: false,
      maxRetransmits: 0,
    });
    this.channel.onmessage = (ev) => this.#onControl(new Uint8Array(ev.data));
    this.channel.onclose = () => {
      this.closed = true;
      this.opts.onLog("DataChannel closed");
    };
    this.pc.oniceconnectionstatechange = () => {
      this.opts.onLog(`ICE state: ${this.pc.iceConnectionState}`);
    };

    // --- 2. Signaling: offer -> answer ------------------------------------
    const offer = await this.pc.createOffer();
    await this.pc.setLocalDescription(offer);
    await postSdp(signalingUrl, roomId, "offer", this.pc.localDescription.sdp);
    this.opts.onLog("Offer posted — waiting for answer…");

    const answerSdp = await pollSdp(
      signalingUrl,
      roomId,
      "answer",
      ANSWER_TIMEOUT_MS,
      this.opts.onLog
    );
    await this.pc.setRemoteDescription({ type: "answer", sdp: answerSdp });
    this.opts.onLog("Answer received — connecting peers…");

    await waitDataChannelOpen(this.channel, 45_000);
    this.opts.onLog("DataChannel open (unreliable, unordered)");

    // --- 3. Encode + send ---------------------------------------------------
    this.encoder = new Fountain(payload, this.opts.symbolSize);
    const k = Number(this.encoder.k());
    // Always leave room beyond k: receiver needs more symbols under losses.
    const budget = Math.max(this.opts.budget, k * 5);
    this.meta = {
      filename: this.opts.filename ?? "transfer.bin",
      payloadLength: this.encoder.payloadLen(),
      symbolSize: this.encoder.symbolSize(),
      k,
      checksumHex: this.encoder.checksumHex(),
      budget,
    };

    this.opts.onLog(
      `META: ${this.meta.payloadLength} B, K=${k}, symSize=${this.meta.symbolSize}, budget=${budget}`
    );
    this.#send(encodeMeta(this.meta));
    const metaDeadline = Date.now() + 20000;
    while (!this.metaAcknowledged && !this.closed && Date.now() < metaDeadline) {
      await sleep(400);
      if (!this.metaAcknowledged && !this.closed) this.#send(encodeMeta(this.meta));
    }
    if (!this.metaAcknowledged) {
      this.#teardown();
      throw new Error("Receiver did not acknowledge META (protocol v2 required)");
    }

    const start = performance.now();
    let lastLog = start;
    let lastProgress = 0;

    for (let esi = 0; esi < budget; esi++) {
      if (this.done) break;
      if (this.closed) throw new Error("DataChannel closed mid-transfer");
      await this.#awaitDrain();

      // META travels over the same unreliable, unordered channel as data.
      if (esi > 0 && esi % 128 === 0) this.#send(encodeMeta(this.meta));

      const sym = this.encoder.encodeSymbol(esi);
      const symbolBytes = sym instanceof Uint8Array ? sym : new Uint8Array(sym);
      const nseq = Math.ceil(symbolBytes.length / FRAGMENT_MAX_PAYLOAD);
      for (let seq = 0; seq < nseq; seq++) {
        const offset = seq * FRAGMENT_MAX_PAYLOAD;
        const chunk = symbolBytes.subarray(
          offset,
          Math.min(offset + FRAGMENT_MAX_PAYLOAD, symbolBytes.length)
        );
        this.#send(encodeFragment(esi, seq, nseq, offset, chunk));
      }
      this.sent = esi + 1;

      const now = performance.now();
      if (now - lastProgress > 200) {
        lastProgress = now;
        const elapsed = (now - start) / 1000;
        this.opts.onProgress({
          sent: this.sent,
          avg: elapsed > 0 ? (this.sent * symbolBytes.length) / 1048576 / elapsed : 0,
          meta: this.meta,
        });
      }
      if (now - lastLog > 4000) {
        lastLog = now;
        this.opts.onLog(`sent ${this.sent}/${budget} symbols`);
      }
    }

    // Draining: let SCTP flush the tail before we tear anything down.
    while (
      !this.closed &&
      this.channel.bufferedAmount > LOW_WATER &&
      performance.now() - start < 30_000
    ) {
      await sleep(5);
    }

    if (!this.done) {
      this.opts.onLog(
        `Budget (${budget}) exhausted — waiting up to ${DONE_GRACE_MS / 1000}s for receiver DONE…`
      );
      const deadline = Date.now() + DONE_GRACE_MS;
      while (!this.done && !this.closed && Date.now() < deadline) {
        await sleep(100);
      }
      if (!this.done) {
        this.opts.onLog(
          "No DONE received — receiver may still be decoding; closing anyway.",
          "error"
        );
      }
    }

    this.opts.onProgress({
      sent: this.sent,
      avg: 0,
      meta: this.meta,
      finished: true,
    });
    this.#teardown();
    return { sent: this.sent, meta: this.meta, confirmed: this.done };
  }

  #onControl(data) {
    const scoped = decodeTransfer(data);
    if (!scoped || scoped.id !== this.transferId || scoped.frame.length !== 1) return;
    if (scoped.frame[0] === FRAME_META_ACK) {
      this.metaAcknowledged = true;
    } else if (scoped.frame[0] === FRAME_DONE) {
      this.done = true;
      try { this.#send(new Uint8Array([FRAME_DONE_ACK])); } catch (e) { this.opts.onLog(`DONE acknowledgement failed: ${e.message}`); }
      this.opts.onLog("Receiver confirmed reception (DONE) ✓");
    }
  }

  #send(frame) {
    this.channel.send(encodeTransfer(this.transferId, frame));
  }

  async #awaitDrain() {
    while (
      !this.closed &&
      this.channel.readyState === "open" &&
      this.channel.bufferedAmount > HIGH_WATER
    ) {
      await sleep(4);
    }
  }

  #teardown() {
    try {
      this.channel?.close();
    } catch {}
    try {
      this.pc?.close();
    } catch {}
  }
}

/* -------------------------------------------------------------------------- */
/*                                  Receiver                                   */
/* -------------------------------------------------------------------------- */

export class WallyWebRTCReceiver {
  constructor(opts = {}) {
    this.opts = {
      signalingUrl: opts.signalingUrl ?? window.location.origin,
      roomId: opts.roomId,
      onLog: opts.onLog ?? (() => {}),
      onProgress: opts.onProgress ?? (() => {}),
      onResult: opts.onResult ?? (() => {}),
    };
    this.pc = null;
    this.channel = null;
    this.meta = null;
    this.decoder = null;
    this.fed = 0; // complete symbols fed into the decoder
    this.received = 0; // distinct ESI received (partial or complete)
    this.complete = false;
    // Fragment reassembly: esi -> { data, got:Set }
    this.buffer = new Map();
    this.receivedESI = new Set();
    this.completeQueue = [];
  }

  /** SDP exchange + wait for META, fragments, and decode completion. */
  async receive() {
    await loadWASM();
    const { roomId, signalingUrl } = this.opts;
    if (!roomId) throw new Error("WallyWebRTCReceiver: roomId is required");

    this.pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
    // The sender creates the data channel — we adopt it here. Creating our
    // own would produce an unconnected duplicate.
    this.pc.ondatachannel = (ev) => this.#adoptChannel(ev.channel);

    const offerSdp = await pollSdp(
      signalingUrl,
      roomId,
      "offer",
      OFFER_TIMEOUT_MS,
      this.opts.onLog
    );
    await this.pc.setRemoteDescription({ type: "offer", sdp: offerSdp });
    this.opts.onLog("Offer received — answering…");

    const answer = await this.pc.createAnswer();
    await this.pc.setLocalDescription(answer);
    await postSdp(
      signalingUrl,
      roomId,
      "answer",
      this.pc.localDescription.sdp
    );
    this.opts.onLog("Answer posted — waiting for data…");

    const deadline = Date.now() + OFFER_TIMEOUT_MS;
    while (
      !this.complete &&
      Date.now() < deadline
    ) {
      // Slow tick: timeouts + progress logging live here.
      const now = Date.now();
      if (this.meta) {
        this.#checkInactivity(now);
      } else if (now - this.startedAt > NO_META_TIMEOUT_MS) {
        throw new Error(
          "No META received in time (channel open but nothing arrived)"
        );
      }
      await sleep(100);
    }
    if (!this.complete) {
      throw new Error("Transfer did not complete in time");
    }

    const ackDeadline = Date.now() + 3000;
    while (!this.doneAcknowledged && this.channel?.readyState === "open" && Date.now() < ackDeadline) await sleep(100);
    if (this.doneTimer) clearInterval(this.doneTimer);
    this.#teardown();
    return this.result;
  }

  #adoptChannel(channel) {
    this.channel = channel;
    this.startedAt = Date.now();
    this.lastActivity = Date.now();
    this.opts.onLog(
      "DataChannel adopted (unreliable, unordered) — waiting for META"
    );
    channel.onmessage = (ev) => this.#handleMessage(new Uint8Array(ev.data));
    channel.onclose = () => this.opts.onLog("DataChannel closed");
  }

  #handleMessage(data) {
    try {
      const scoped = decodeTransfer(data);
      if (!scoped || (this.transferId && scoped.id !== this.transferId)) return;
      data = scoped.frame;
      const type = data[0];
      if (!this.transferId && type !== FRAME_META) return;
      if (type === FRAME_DONE_ACK && data.length === 1 && this.complete) {
        this.doneAcknowledged = true;
        if (this.doneTimer) { clearInterval(this.doneTimer); this.doneTimer = null; }
        return;
      }
      if (type === FRAME_META) {
        const meta = decodeMeta(data);
        if (!validMeta(meta)) return;
        if (this.meta) {
          if (!sameMeta(this.meta, meta)) { this.opts.onLog("Conflicting META ignored"); return; }
          this.channel.send(encodeTransfer(this.transferId, new Uint8Array([FRAME_META_ACK])));
          return;
        }
        const decoder = new Decoder(meta.payloadLength, meta.symbolSize, meta.k, meta.checksumHex);
        this.meta = meta;
        this.transferId = scoped.id;
        this.startedAt = Date.now();
        this.lastActivity = Date.now();
        this.decoder = decoder;
        this.channel.send(encodeTransfer(this.transferId, new Uint8Array([FRAME_META_ACK])));
        this.opts.onLog(
          `META: ${this.meta.payloadLength} B, K=${this.meta.k}, symSize=${this.meta.symbolSize} (${this.meta.filename})`
        );
        return;
      }
      if (type === FRAME_FRAGMENT) {
        if (!this.meta || this.complete) return;
        this.lastActivity = Date.now();
        const frag = validFragment(data, this.meta.symbolSize);
        if (!frag) return;
        const { esi, seq, nseq, offset, payload } = frag;
        if (esi >= this.meta.budget) return;
        if (this.receivedESI.has(esi)) return; // symbol already complete once

        let sym = this.buffer.get(esi);
        if (!sym) {
          if (this.buffer.size >= 2048) {
            // Cap memory: dropping symbols is safe — the fountain code only
            // needs any k-distinct symbols overall.
            const oldest = this.buffer.keys().next().value;
            this.buffer.delete(oldest);
          }
          sym = { data: new Uint8Array(this.meta.symbolSize), got: new Set() };
          this.buffer.set(esi, sym);
        } else if (sym.got.has(seq)) {
          return; // duplicate fragment
        }

        const wasPartial = sym.got.size < nseq;
        sym.data.set(payload, offset);
        sym.got.add(seq);
        if (wasPartial && sym.got.size === nseq) {
          this.buffer.delete(esi);
          this.receivedESI.add(esi);
          this.received += 1;
          this.completeQueue.push({ esi, data: sym.data });
          this.#feedCompleteSymbol();
        }
        return;
      }
      // DONE/KEEPALIVE on the receiving side: nothing to do.
    } catch (e) {
      this.opts.onLog(`Frame error: ${e.message}`);
    }
  }

  #feedCompleteSymbol() {
    // Feed a bounded batch per tick so the slow tick loop keeps running.
    while (this.completeQueue.length > 0 && !this.complete) {
      const { esi, data } = this.completeQueue.shift();
      this.fed += 1;
      try {
        const done = this.decoder.addSymbol(esi, data);
        if (this.fed % 200 === 0) {
          this.opts.onLog(
            `fed ${this.fed} symbols (distinct ${this.decoder.received()})`
          );
        }
        this.opts.onProgress({ fed: this.fed });
        if (done && !this.complete) {
          this.#finish();
          break;
        }
      } catch (e) {
        this.opts.onLog(`Decoder error: ${e.message}`);
      }
    }
  }

  #finish() {
    const payload = this.decoder.reconstruct();
    if (payload.length !== this.meta.payloadLength) throw new Error("Reconstructed payload length mismatch");
    this.complete = true;
    const ok = payload.length === this.meta.payloadLength;
    const elapsed = (performance.now() - this.startedAt) / 1000;
    const mbps = payload.length / 1048576 / Math.max(elapsed, 0.001);
    this.result = {
      payload,
      ok,
      meta: this.meta,
      received: this.received,
      dropped: 0,
      fed: this.fed,
      elapsed,
      mbps,
    };
    this.opts.onLog(
      `DECODED at ${this.fed} symbols (overhead x${(this.fed / this.meta.k).toFixed(3)}, ${mbps.toFixed(2)} MiB/s)`
    );
    // Tell the sender it can stop emitting symbols.
    try {
      const sendDone = () => {
        if (this.channel?.readyState === "open") this.channel.send(encodeTransfer(this.transferId, encodeDone()));
      };
      sendDone();
      this.doneTimer = setInterval(() => {
        try { sendDone(); } catch (e) { this.opts.onLog(`Could not send DONE: ${e.message}`); }
      }, 400);
    } catch (e) {
      this.opts.onLog(`Could not send DONE: ${e.message}`);
    }
    this.opts.onResult(this.result);
  }

  #checkInactivity(now) {
    if (now - this.lastActivity > INACTIVITY_TIMEOUT_MS) {
      throw new Error(
        `Transfer stalled: no data for ${INACTIVITY_TIMEOUT_MS / 1000}s (received symbols: ${this.fed})`
      );
    }
  }

  #teardown() {
    try {
      this.channel?.close();
    } catch {}
    try {
      this.pc?.close();
    } catch {}
  }
}
