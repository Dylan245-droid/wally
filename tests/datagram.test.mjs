// End-to-end test of WAllY datagram framing + fountain codec.
// Simulates a lossy datagram relay between a sender and receiver in Node.js.
//
//   node tests/datagram.test.mjs

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));
const webDir = join(__dirname, "..", "web");

// Convert local paths to file: URLs for ESM import
function toFileUrl(p) {
  return `file://${p.replace(/\\/g, "/")}`;
}

// Load WASM
const wasmBytes = readFileSync(join(webDir, "pkg", "orbit_wasm_bg.wasm"));
const wasmModule = await import(toFileUrl(join(webDir, "pkg", "orbit_wasm.js")));
const { default: init, Fountain, Decoder } = wasmModule;
await init({ module_or_path: wasmBytes });

// Load framing helpers
const framesModule = await import(toFileUrl(join(__dirname, "..", "shared", "frames.js")));
const {
  FRAME_META,
  FRAME_FRAGMENT,
  FRAME_DONE,
  encodeMeta,
  encodeFragment,
  decodeFragment,
  FRAGMENT_MAX_PAYLOAD,
  WAVE_BITMAP_BYTES,
  encodeWaveBitmap,
  decodeWaveBitmap,
} = framesModule;

// --- Lossy datagram relay ---
// Simulates unreliable delivery: datagrams may be dropped (loss).
// Ordering is preserved (in real WebTransport, datagrams can be reordered —
// the codec doesn't care about order).

class LossyDatagramRelay {
  constructor(loss = 0) {
    this.loss = loss;
    this.receiverQueue = [];
    this.waiters = [];
    this.closed = false;
  }

  // Sender calls this to deliver a datagram.
  // `reliable=true` bypasses the loss simulation (for META frames).
  send(datagram, reliable = false) {
    if (this.closed) return false;

    if (!reliable && Math.random() < this.loss) {
      return true; // "sent" but dropped (unreliable transport)
    }

    if (this.waiters.length > 0) {
      const resolve = this.waiters.shift();
      resolve(datagram);
    } else {
      this.receiverQueue.push(datagram);
    }
    return true;
  }

  // Receiver calls this to read the next datagram.
  async receive() {
    if (this.receiverQueue.length > 0) {
      return this.receiverQueue.shift();
    }
    if (this.closed) return null;
    return new Promise((resolve) => {
      this.waiters.push((d) => resolve(d));
    });
  }

  close() {
    this.closed = true;
    this.waiters.forEach((w) => w(null));
    this.waiters = [];
  }
}

// --- Test runner ---

async function runTest(opts) {
  const { size, symbolSize, loss, budget, label } = opts;

  const log = [];
  const onLog = (m) => log.push(m);

  // Deterministic payload
  const payload = new Uint8Array(size);
  let seed = 42;
  for (let i = 0; i < size; i++) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    payload[i] = seed & 0xff;
  }

  const relay = new LossyDatagramRelay(loss);
  const encoder = new Fountain(payload, symbolSize);
  const k = Number(encoder.k());

  const meta = {
    filename: "test.bin",
    payloadLength: encoder.payloadLen(),
    symbolSize: encoder.symbolSize(),
    k,
    checksumHex: encoder.checksumHex(),
    budget,
  };

  let result = null;
  const onResult = (r) => (result = r);

  // --- Sender: encode, fragment, send ---
  const senderPromise = (async () => {
    // META is sent reliably (exempt from loss simulation)
    relay.send(encodeMeta(meta), true);

    let sent = 0;
    for (let esi = 0; esi < budget; esi++) {
      const sym = encoder.encodeSymbol(esi);
      const nseq = Math.ceil(sym.length / FRAGMENT_MAX_PAYLOAD);
      if (nseq <= 1) {
        relay.send(encodeFragment(esi, 0, 1, 0, sym));
      } else {
        for (let i = 0; i < nseq; i++) {
          const offset = i * FRAGMENT_MAX_PAYLOAD;
          const chunk = sym.subarray(offset, offset + FRAGMENT_MAX_PAYLOAD);
          relay.send(encodeFragment(esi, i, nseq, offset, chunk));
        }
      }
      sent += 1;
      // Yield periodically so the receiver can process queued datagrams.
      if (sent % 50 === 0) {
        await new Promise((r) => setTimeout(r, 0));
      }
    }

    // Signal DONE then close relay
    relay.send(new Uint8Array([FRAME_DONE]));
    relay.close();
    onLog(`Sender: sent ${sent} symbols`);
    return { sent };
  })();

  // --- Receiver: reassemble fragments, decode ---
  const receiverPromise = (async () => {
    const decoder = new Decoder(meta.payloadLength, meta.symbolSize, k, meta.checksumHex);
    let received = 0;
    let fed = 0;
    let complete = false;
    let metaReceived = meta; // already passed to constructor
    const reassembly = new Map();

    onLog(`Receiver: K=${k}, starting...`);

    while (!complete) {
      const datagram = await relay.receive();
      if (datagram === null) {
        onLog(`Receiver: relay closed, received=${received}, fed=${fed}, complete=${complete}`);
        break;
      }

      const data = new Uint8Array(datagram);
      if (data.length === 0) continue;

      const ft = data[0];
      switch (ft) {
        case FRAME_META:
          // META already processed via constructor; skip
          break;

        case FRAME_FRAGMENT: {
          received += 1;
          const frag = decodeFragment(data);

          let entry = reassembly.get(frag.esi);
          if (!entry) {
            entry = { parts: new Map(), total: frag.nseq };
            reassembly.set(frag.esi, entry);
          }
          if (entry.parts.has(frag.seq)) continue;

          entry.parts.set(frag.seq, frag.payload);

          if (frag.nseq === 1) {
            fed += 1;
            if (decoder.addSymbol(frag.esi, frag.payload)) {
              complete = true;
            }
          } else if (entry.parts.size === frag.nseq) {
            const symbol = new Uint8Array(metaReceived.symbolSize);
            let offset = 0;
            for (let i = 0; i < frag.nseq; i++) {
              const part = entry.parts.get(i);
              if (part) {
                symbol.set(part, offset);
                offset += part.length;
              }
            }
            fed += 1;
            if (decoder.addSymbol(frag.esi, symbol)) {
              complete = true;
            }
            reassembly.delete(frag.esi);
          }
          break;
        }

        case FRAME_DONE:
          onLog("Receiver: DONE received");
          break;
      }
    }

    if (complete) {
      const payload = decoder.reconstruct();
      const ok = payload.length === metaReceived.payloadLength;
      onResult({ payload, ok, received, fed });
    }

    return { received, fed, complete };
  })();

  const [senderResult] = await Promise.all([senderPromise, receiverPromise]);

  // Verify payload integrity
  const ok =
    result &&
    result.ok &&
    result.payload &&
    result.payload.length === payload.length &&
    result.payload.every((b, i) => b === payload[i]);

  const summary = {
    label,
    size: `${Math.round(size / 1024)}KB`,
    symbolSize,
    loss: `${Math.round(loss * 100)}%`,
    sent: senderResult.sent,
    received: result?.received ?? 0,
    fed: result?.fed ?? 0,
    overhead: result?.fed ? (result.fed / k).toFixed(3) : "-",
    ok: !!ok,
  };

  console.log(JSON.stringify(summary));
  if (!ok) {
    console.error(`FAILED: ${label}`);
    for (const m of log.slice(-10)) console.error("  " + m);
    process.exitCode = 1;
  }

  return { ok, summary };
}

// Run tests
console.log("Phase 1 tests: datagram framing + fountain codec\n");

const results = [];

results.push(
  await runTest({
    label: "256KB no loss",
    size: 256 * 1024,
    symbolSize: 4096,
    loss: 0,
    budget: 300,
  })
);

results.push(
  await runTest({
    label: "256KB 10% loss",
    size: 256 * 1024,
    symbolSize: 4096,
    loss: 0.1,
    budget: 500,
  })
);

results.push(
  await runTest({
    label: "1MB 10% loss",
    size: 1024 * 1024,
    symbolSize: 4096,
    loss: 0.1,
    budget: 1000,
  })
);

results.push(
  await runTest({
    label: "10MB 5% loss",
    size: 10 * 1024 * 1024,
    symbolSize: 8192,
    loss: 0.05,
    budget: 5000,
  })
);

results.push(
  await runTest({
    label: "10MB no loss",
    size: 10 * 1024 * 1024,
    symbolSize: 8192,
    loss: 0,
    budget: 1400,
  })
);

// --- WAVEBITMAP framing roundtrip (bitmap-rescue channel, waves mode) ---
{
  const bits = new Uint8Array(WAVE_BITMAP_BYTES);
  for (const lesi of [0, 7, 42, 2047]) bits[lesi >> 3] |= 1 << (lesi & 7);
  const frame = encodeWaveBitmap(12, bits);
  const fits = frame.length <= 1200;
  const b = decodeWaveBitmap(frame);
  const same =
    b &&
    b.wave === 12 &&
    b.bits.length === WAVE_BITMAP_BYTES &&
    [0, 7, 42, 2047].every((lesi) => (b.bits[lesi >> 3] & (1 << (lesi & 7))) !== 0) &&
    (b.bits[0] & 0x7e) === 0; // bits 1-6 untouched stay 0 (0,7 are set above)
  if (!fits || !same) {
    console.error(`FAILED: WAVEBITMAP roundtrip (fits=${fits}, same=${same})`);
    process.exitCode = 1;
  } else {
    console.log(
      `OK: WAVEBITMAP roundtrip — ${frame.length} B frame (<=MTU), wave + seen bits intact`
    );
    results.push({ ok: true });
  }
}

const allOk = results.every((r) => r.ok);
console.log(`\n${results.filter((r) => r.ok).length}/${results.length} tests passed`);
process.exit(allOk ? 0 : 1);
