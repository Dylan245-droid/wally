// Waved-mode E2E test using the REAL WallySender/WallyReceiver classes over
// a simulated WebTransport pair (Node). Validates:
//   - waved mode for a multi-wave payload (esi routing, per-wave acks,
//     wave-header arming + early-fragment replay, final assembly)
//   - single-blob mode still works after the acquireSlot refactor
//
//   node tests/waves.test.mjs

import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { decodeTransfer, FRAME_META_ACK, FRAME_DONE } from "../shared/frames.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const wasmDir = join(__dirname, "..", "pkg");

// Load the codec once.
const wasmBytes = readFileSync(join(wasmDir, "orbit_wasm_bg.wasm"));
const { default: init } = await import(
  `file://${join(wasmDir, "orbit_wasm.js").replace(/\\/g, "/")}`
);
await init({ module_or_path: wasmBytes });

// --- Simulated WebTransport pair ---
// First connect() on a room becomes side 0, the second side 1. Writes go to
// the peer's queue. close() ends the peer's read loop with { done: true }.
const rooms = new Map();
const droppedControl = new Map();
let deliveryDelayMs = 0;

class FakeWebTransport {
  constructor(url) {
    const u = new URL(url);
    const roomId = u.searchParams.get("room");
    // Pair by host|room: the host INCLUDES an explicit port, so relay nº 2
    // connections (port 4444) form their own independent path (multi-relay
    // MVP, test 6).
    this.key = `${u.host}|${roomId}`;
    let pair = rooms.get(this.key);
    if (!pair) {
      pair = { sides: [], cut: false, droppedAfterCut: [0, 0], delivered: [0, 0] };
      rooms.set(this.key, pair);
    }
    this.index = pair.sides.length;
    pair.sides.push(this);
    this.incoming = [];
    this.waiters = [];
    this.closedFlag = false;
    this.ready = Promise.resolve();
    // Never rejects during the test; attaching catch() is harmless.
    this.closed = new Promise(() => {});
  }

  get datagrams() {
    const self = this;
    return {
      writable: {
        getWriter: () => ({
          write: async (data) => {
            const pair = rooms.get(self.key);
            if (self.closedFlag) throw new Error("Simulated transport closed");
            if (pair?.cut) {
              pair.droppedAfterCut[self.index]++;
              return;
            }
            const frame = decodeTransfer(data)?.frame;
            if (self.key.includes("waves-12MB") && self.index === 1 &&
                (frame?.[0] === FRAME_META_ACK || frame?.[0] === FRAME_DONE) && (droppedControl.get(frame[0]) ?? 0) < 2) {
              droppedControl.set(frame[0], (droppedControl.get(frame[0]) ?? 0) + 1);
              return;
            }
            const deliver = () => {
              const peer = pair?.sides[1 - self.index];
              if (peer && !peer.closedFlag) {
                pair.delivered[self.index]++;
                peer._deliver(data);
              }
            };
            if (deliveryDelayMs > 0) setTimeout(deliver, deliveryDelayMs);
            else deliver();
          },
          releaseLock() {},
        }),
      },
      readable: {
        getReader: () => ({
          read: async () => {
            if (self.closedFlag) return { done: true };
            if (self.incoming.length) return { done: false, value: self.incoming.shift() };
            const v = await new Promise((res) => self.waiters.push(res));
            return v ? { done: false, value: v } : { done: true };
          },
          releaseLock() {},
        }),
      },
    };
  }

  _deliver(data) {
    if (this.closedFlag) return;
    const w = this.waiters.shift();
    if (w) {
      // Hand directly to the pending read — otherwise the data would
      // ALSO sit in `incoming` and be delivered a second time later.
      w(data);
    } else {
      this.incoming.push(data);
    }
  }

  close() {
    this.closedFlag = true;
    this.incoming = [];
    this.waiters.forEach((w) => w(null));
    this.waiters = [];
  }
}

// Remember the room in the URL for pairing.
const origOpen = FakeWebTransport.prototype.constructor;
// (re-wrap: patch constructor via a tiny subclass is overkill; patch init)
const initFactory = FakeWebTransport.prototype.constructor.name; // no-op calc
// simplest: remember room in connect() — patch the URL parse here:
const _new = FakeWebTransport;
globalThis.WebTransport = new Proxy(_new, {
  construct(target, args) {
    const instance = new target(...args);
    instance.roomId = new URL(args[0]).searchParams.get("room");
    return instance;
  },
});

// --- Load the real client classes (junction wally/pkg makes ../pkg resolve).
const clientModule = await import(
  `file://${join(__dirname, "..", "public", "client.js").replace(/\\/g, "/")}`
);
const { WallySender, WallyReceiver } = clientModule;

function assert(cond, msg) {
  if (!cond) {
    console.error("FAIL: " + msg);
    process.exit(1);
  }
  console.log("OK: " + msg);
}

// Watchdog: if a transfer hangs, dump the tail of its logs instead of
// blocking the run for 5 minutes.
let watchdog = null;
let watchdogLogs = null;
function armWatchdog(label, logs, ms = 70000) {
  watchdog = setTimeout(() => {
    console.error(`WATCHDOG: test "${label}" hung — last 40 log lines:`);
    for (const line of (watchdogLogs ?? logs).slice(-40)) console.error("    " + line);
    process.exit(2);
  }, ms);
}
function disarmWatchdog() {
  if (watchdog) clearTimeout(watchdog);
  watchdog = null;
}

async function runTransfer(size, label, opts = {}) {
  const logs = [];
  const senderLog = (m) => logs.push("S| " + m);
  const receiverLog = (m) => logs.push("R| " + m);
  watchdogLogs = logs;
  armWatchdog(label, logs, opts.watchdogMs ?? 240000);

  console.log(`__START__ ${label}`);
  deliveryDelayMs = opts.latencyMs ?? 0;
  const payload = new Uint8Array(randomBytes(size));
  let result = null;
  const onResult = (r) => (result = r);
  const started = performance.now();

  const roomId = "test-" + label;
  const sender = new WallySender({
    filename: label + ".bin",
    rate: opts.rate ?? 256, // default (prod-like); avoids 1ms sleep clamp skew
    onLog: senderLog,
  });
  const receiver = new WallyReceiver({
    onLog: receiverLog,
    onResult,
    loss: opts.loss ?? 0,
  });
  console.log(`__CONNECTING__ ${label}`);

  await sender.connect("https://fake", roomId);
  await receiver.connect("https://fake", roomId);

  if (opts.killPathB) {
    // Drop traffic in both directions while leaving the sessions open: this
    // models a silent network outage, so path freshness must expire before
    // the sender routes traffic exclusively over the primary path.
    setTimeout(() => {
      const pair = rooms.get("fake:4444|" + roomId);
      if (pair?.sides[1]) {
        pair.primaryBeforeCut = rooms.get("fake|" + roomId)?.delivered[0] ?? 0;
        pair.cut = true;
        console.log(`__PATH_B_DEAD__ ${label}`);
      }
    }, 1500);
  }

  const senderDone = sender.sendPayload(opts.blob ? new Blob([payload]) : payload);
  const receiverLoop = receiver.receiveLoop();
  await senderDone;

  for (let i = 0; i < 400 && !result; i++) {
    await new Promise((r) => setTimeout(r, 25));
  }
  const elapsedMs = performance.now() - started;
  if (opts.blob) {
    for (let i = 0; i < 200 && !sender.done; i++) await new Promise(r => setTimeout(r, 25));
    assert(sender.done, `${label}: sender receives DONE after injected control loss`);
  }
  if (opts.killPathB) {
    const pair = rooms.get("fake:4444|" + roomId);
    assert(pair?.cut, `${label}: path B outage was injected`);
    assert(pair.droppedAfterCut[0] > 0 && pair.droppedAfterCut[1] > 0,
      `${label}: traffic was blocked in both directions`);
    assert(rooms.get("fake|" + roomId)?.delivered[0] > pair.primaryBeforeCut,
      `${label}: path A carried sender traffic after the outage`);
  }
  receiver.close();
  sender.close();
  disarmWatchdog();
  try { await receiverLoop; } catch {}

  for (const line of logs) console.log("    " + line);
  assert(result, `${label}: receiver produced a result`);
  const bytesEqual =
    Buffer.compare(Buffer.from(result.payload), Buffer.from(payload)) === 0;
  assert(bytesEqual, `${label}: payload is byte-identical after ${result.fed} symbols`);
  assert(result.ok, `${label}: result.ok === true`);
  result.elapsedMs = elapsedMs;
  result.senderMetrics = { ...sender.metrics };
  const mib = size / 1048576;
  result.throughputMiBs = mib / (elapsedMs / 1000);
  // Minimum wire fragments for 4096-byte symbols split in 4 (non-secure max
  // fragment payload is 1170 B): this measures what actually crossed the wire,
  // unlike r.fed which only counts symbols accepted by decoders.
  const minSymbols = Math.ceil(size / 4096);
  const minFragments = minSymbols * Math.ceil(4096 / 1170);
  result.wireOverhead = sender.metrics.fragmentsSent / minFragments;
  console.log(
    `__METRICS__ ${label}: elapsed=${(elapsedMs / 1000).toFixed(1)}s throughput=${result.throughputMiBs.toFixed(2)} MiB/s ` +
    `wire=${result.wireOverhead.toFixed(3)}x (fragments=${sender.metrics.fragmentsSent}/${minFragments})`
  );
  return result;
}

// --- Test 1: waved mode (12 MB → 2 waves) ---
if (process.env.WALLY_TEST_SCENARIO !== "multipath") {
const r1 = await runTransfer(12 * 1024 * 1024, "waves-12MB", { blob: true });
assert(r1.meta.mode === "waves", "waves-12MB: meta.mode === 'waves'");
assert(droppedControl.get(FRAME_META_ACK) === 2 && droppedControl.get(FRAME_DONE) === 2, "control loss was injected on both paths");
assert(r1.throughputMiBs > 0.6, `waves-12MB: throughput ${r1.throughputMiBs.toFixed(2)} MiB/s > 0.6 MiB/s`);
assert(r1.wireOverhead < 1.05, `waves-12MB: wire overhead ${r1.wireOverhead.toFixed(3)}x < 1.05x`);

// --- Test 2: waved mode grazing the threshold (9 MB → 2 waves) ---
const r2 = await runTransfer(9 * 1024 * 1024, "waves-9MB");
assert(r2.meta.mode === "waves", "waves-9MB: meta.mode === 'waves'");

// --- Test 3: single-blob regression (3 MB → legacy path, pump ON) ---
const r3 = await runTransfer(3 * 1024 * 1024, "single-3MB");
assert(r3.meta.mode === undefined, "single-3MB: legacy path (no mode field)");

// --- Test 4: waved mode under real datagram loss (12 MB, 2 waves, 2 % loss) ---
// Exercises the rescue path: random esi < k re-emissions until each wave acks.
const r4 = await runTransfer(12 * 1024 * 1024, "waves-loss2pct", { loss: 0.02 });
assert(r4.meta.mode === "waves", "waves-loss2pct: meta.mode === 'waves'");
// Regression guard: the old AIMD collapsed to 32 syms/s (~0.14 MiB/s, 84 s for
// this file) after 2 % loss. Healthy pacing keeps it near the pump rate.
assert(r4.elapsedMs < 35000, `waves-loss2pct: completed in ${(r4.elapsedMs / 1000).toFixed(1)}s < 35s`);
assert(r4.throughputMiBs > 0.35, `waves-loss2pct: throughput ${r4.throughputMiBs.toFixed(2)} MiB/s > 0.35 MiB/s`);
assert(r4.wireOverhead < 1.25, `waves-loss2pct: wire overhead ${r4.wireOverhead.toFixed(3)}x < 1.25x`);

// --- Test 5: bitmap rescue (12 MB, 2 waves, 1 % loss) ---
// The receiver streams WAVEBITMAP (seen-bits, every 500 ms); the sender
// injects ONLY the missing holes instead of blind round-robin — run 11:19
// measured x1.624 overhead and 30-140 s tails for exactly this regime.
// Now the tails must compress to a pass or two; hence overhead < 1.5x.
const r5 = await runTransfer(12 * 1024 * 1024, "waves-bitmap-loss1pct", { loss: 0.01 });
assert(r5.meta.mode === "waves", "waves-bitmap: meta.mode === 'waves'");
const totalK5 = Math.ceil(r5.meta.payloadLength / r5.meta.symbolSize);
const oh5 = r5.fed / totalK5;
console.log(
  `bitmap overhead: ${oh5.toFixed(3)}x (fed=${r5.fed}, totalK=${totalK5}, dropped=${r5.dropped})`
);
assert(oh5 < 1.5, `waves-bitmap: overhead ${oh5.toFixed(3)}x < 1.5x (holes-only rescue)`);
assert(r5.elapsedMs < 35000, `waves-bitmap: completed in ${(r5.elapsedMs / 1000).toFixed(1)}s < 35s`);
assert(r5.throughputMiBs > 0.35, `waves-bitmap: throughput ${r5.throughputMiBs.toFixed(2)} MiB/s > 0.35 MiB/s`);
assert(r5.wireOverhead < 1.25, `waves-bitmap: wire overhead ${r5.wireOverhead.toFixed(3)}x < 1.25x`);
}

// --- Test 6: multi-relay — path B dies mid-transfer ---
// Both peers hold path A (443) and path B (4444); B is killed 1.5 s in.
// Validates the multi-relay MVP: bulk round-robin over live paths, stale
// presence re-routes traffic to the primary, and the transfer still
// completes despite a simulated bidirectional outage.
const r6 = await runTransfer(12 * 1024 * 1024, "multipath-death", {
  killPathB: true,
});
assert(r6.meta.mode === "waves", "multipath-death: meta.mode === 'waves'");

// --- Test 7: 336 ms RTT + 1 % loss, 24 MiB (3 waves), pipelined ---
// Target KPI: sustained >= 1.5 MiB/s even with 336 ms RTT. One-way latency is
// 168 ms each direction; pipelining overlaps wave rescue with the next wave
// instead of paying a full RTT stall per wave.
const r7 = await runTransfer(24 * 1024 * 1024, "waves-rtt336-loss1pct", {
  loss: 0.01,
  latencyMs: 168,
  watchdogMs: 60000,
});
assert(r7.meta.mode === "waves", "waves-rtt336: meta.mode === 'waves'");
assert(r7.elapsedMs < 25000, `waves-rtt336: completed in ${(r7.elapsedMs / 1000).toFixed(1)}s < 25s`);
assert(r7.throughputMiBs > 1.8, `waves-rtt336: throughput ${r7.throughputMiBs.toFixed(2)} MiB/s > 1.8 MiB/s`);
assert(r7.wireOverhead < 1.2, `waves-rtt336: wire overhead ${r7.wireOverhead.toFixed(3)}x < 1.2x`);

console.log("\nALL WAVES TESTS PASS ✅");
