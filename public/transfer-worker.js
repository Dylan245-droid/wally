// Dedicated worker hosting the full transfer engine (pump, WASM codec,
// WebCrypto, IndexedDB checkpoints). Main-thread timers are clamped to ~1 s
// (and CPU-budgeted) in hidden tabs; worker timers keep full rate, so the
// transfer keeps the same speed when the window is minimized or in the
// background.
import { WallySender, WallyReceiver, loadWASM } from "./client.js";
import { CheckpointStore } from "./checkpoint-store.js";
import { SecureTransfer } from "./shared/secure-transfer.js";

// Start WASM loading without top-level await: module workers can receive
// messages while top-level await is pending, and a not-yet-installed
// onmessage would drop them. Handlers wait on this promise instead.
const wasmReady = loadWASM();

let sender = null;
let receiver = null;
let senderStore = null;
let receiverStore = null;
let lastReceiverStateAt = 0;

const post = (msg) => self.postMessage(msg);
const event = (type, data = {}) => post({ type, ...data });
const errInfo = (e) => ({ name: e?.name ?? "Error", message: e?.message ?? String(e) });
const reply = (id, data = {}) => post({ id, ok: true, ...data });
const fail = (id, e, extra = {}) => post({ id, ok: false, error: errInfo(e), ...extra });

function receiverSnapshot() {
  if (!receiver) return null;
  return {
    fed: receiver.fed,
    distinct: receiver.distinct,
    wavesDone: receiver.wavesDone ?? 0,
    complete: Boolean(receiver.complete),
    paused: Boolean(receiver.paused),
    meta: receiver.meta ?? null,
    transferId: receiver.transferId ?? null,
  };
}

function emitReceiverState(force = false) {
  if (!receiver) return;
  const now = performance.now();
  if (!force && now - lastReceiverStateAt < 100) return;
  lastReceiverStateAt = now;
  event("receiver-state", { state: receiverSnapshot() });
}

async function secureFrom(material) {
  if (!material) return null;
  return SecureTransfer.create({ id: material.id, secret: material.secret, role: material.role });
}

self.onmessage = async (ev) => {
  const msg = ev.data ?? {};
  const id = msg.id;
  try {
    await wasmReady;
    switch (msg.cmd) {
      case "sender-create": {
        const secure = await secureFrom(msg.opts.secure);
        let store = null;
        const opts = {
          filename: msg.opts.filename,
          symbolSize: msg.opts.symbolSize,
          budget: msg.opts.budget,
          rate: msg.opts.rate,
          doneTimeoutMs: msg.opts.doneTimeoutMs,
          secure,
          onLog: (message) => event("log", { message }),
          onProgress: (progress) => event("sender-progress", { progress }),
          onPreparationProgress: (progress) => event("preparation-progress", { progress }),
          onStatus: (status) => event("sender-status", { status }),
        };
        if (msg.opts.checkpoint) {
          store = await CheckpointStore.open(msg.opts.checkpoint.dbName);
          senderStore = store;
          opts.checkpoint = {
            store,
            roomId: msg.opts.checkpoint.roomId,
            ...(msg.opts.checkpoint.transferId ? { transferId: msg.opts.checkpoint.transferId } : {}),
            ...(msg.opts.checkpoint.secret ? { secret: msg.opts.checkpoint.secret } : {}),
            ...(msg.opts.checkpoint.resume !== undefined ? { resume: msg.opts.checkpoint.resume } : {}),
          };
        }
        sender = new WallySender(opts);
        reply(id, { transferId: sender.transferId ?? null });
        break;
      }
      case "sender-connect": {
        await sender.connect(msg.serverUrl, msg.roomId);
        reply(id);
        break;
      }
      case "sender-send": {
        try {
          const result = await sender.sendPayload(msg.file);
          reply(id, {
            result: { sent: result.sent, confirmed: result.confirmed, meta: result.meta },
            transferId: sender.transferId,
            pauseAcknowledged: Boolean(sender.pauseAcknowledged),
          });
        } catch (e) {
          fail(id, e, {
            transferId: sender?.transferId ?? null,
            pauseAcknowledged: Boolean(sender?.pauseAcknowledged),
          });
        }
        break;
      }
      case "sender-pause": sender?.pause(); reply(id); break;
      case "sender-cancel": sender?.cancel(); reply(id); break;
      case "sender-close": {
        try { await sender?.close(); } catch {}
        sender = null;
        if (senderStore) { try { senderStore.close(); } catch {} senderStore = null; }
        reply(id);
        break;
      }
      case "receiver-create": {
        const secure = await secureFrom(msg.opts.secure);
        const store = await CheckpointStore.open(msg.opts.checkpoint.dbName);
        receiverStore = store;
        const opts = {
          loss: msg.opts.loss ?? 0,
          secure,
          checkpoint: { store, roomId: msg.opts.checkpoint.roomId },
          onLog: (message) => event("log", { message }),
          onPaused: () => event("receiver-paused"),
          onProgress: () => emitReceiverState(),
          onResult: (r) => {
            const result = {
              payload: r.payload ?? null,
              ok: r.ok,
              meta: r.meta,
              received: r.received,
              dropped: r.dropped,
              fed: r.fed,
              elapsed: r.elapsed,
              mbps: r.mbps,
              hasSaveTo: Boolean(r.saveTo),
            };
            event("receiver-result", {
              result,
              state: receiverSnapshot(),
              transferId: receiver.transferId ?? null,
            });
            emitReceiverState(true);
          },
        };
        receiver = new WallyReceiver(opts);
        reply(id, { transferId: receiver.transferId ?? null, state: receiverSnapshot() });
        break;
      }
      case "receiver-connect": {
        await receiver.connect(msg.serverUrl, msg.roomId);
        reply(id, { state: receiverSnapshot() });
        break;
      }
      case "receiver-run": {
        try {
          const outcome = await receiver.receiveLoop();
          emitReceiverState(true);
          reply(id, { outcome: outcome ?? null, state: receiverSnapshot() });
        } catch (e) {
          fail(id, e, { state: receiverSnapshot() });
        }
        break;
      }
      case "receiver-state": reply(id, { state: receiverSnapshot() }); break;
      case "receiver-close": {
        try { await receiver?.close(); } catch {}
        receiver = null;
        if (receiverStore) { try { receiverStore.close(); } catch {} receiverStore = null; }
        reply(id);
        break;
      }
      case "ping": reply(id); break;
      default: fail(id, new Error(`Unknown worker command: ${msg.cmd}`));
    }
  } catch (e) {
    fail(id, e);
  }
};
