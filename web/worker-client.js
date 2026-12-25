// Main-thread facade for WallySender / WallyReceiver.
//
// In a real browser the transfer engine runs in a dedicated Worker: hidden or
// minimized tabs clamp main-thread timers to ~1 s and budget CPU, while a
// Worker keeps full timer rate and runs the WASM codec, WebCrypto and
// IndexedDB checkpoints off the UI thread. When Worker support is unavailable
// (Node tests) or window.__WALLY_NO_WORKER is set (browser tests using an
// injected fake WebTransport on the window), the direct engine is re-exported.

const useWorker = typeof Worker !== "undefined" && !globalThis.__WALLY_NO_WORKER;

const toHex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

function secureMaterial(secure) {
  if (!secure) return null;
  return { id: secure.id, role: secure.role, secret: toHex(secure.capability) };
}

function workerError(info) {
  const message = info?.message || "Transfer worker error";
  if (info?.name === "AbortError") return new DOMException(message, "AbortError");
  const err = new Error(message);
  if (info?.name) err.name = info.name;
  return err;
}

class WorkerRpc {
  constructor() {
    this._nextId = 1;
    this._pending = new Map();
    this._handlers = new Map();
    this._worker = new Worker(new URL("./transfer-worker.js", import.meta.url), { type: "module" });
    this._worker.onmessage = (ev) => this._onMessage(ev.data);
    this._worker.onerror = (ev) => {
      ev.preventDefault?.();
      const err = new Error(`Transfer worker failed: ${ev.message || "unknown error"}`);
      for (const p of this._pending.values()) {
        if (p.timer) clearTimeout(p.timer);
        p.reject(err);
      }
      this._pending.clear();
      this._handlers.get("worker-error")?.(err);
    };
  }
  on(type, fn) { this._handlers.set(type, fn); }
  _onMessage(msg) {
    if (!msg) return;
    if (msg.id != null) {
      const pending = this._pending.get(msg.id);
      if (!pending) return;
      this._pending.delete(msg.id);
      if (pending.timer) clearTimeout(pending.timer);
      if (msg.ok) {
        pending.resolve(msg);
      } else {
        const err = workerError(msg.error);
        if (msg.transferId !== undefined) err.transferId = msg.transferId;
        if (msg.pauseAcknowledged !== undefined) err.pauseAcknowledged = msg.pauseAcknowledged;
        if (msg.state !== undefined) err.state = msg.state;
        pending.reject(err);
      }
      return;
    }
    if (msg.type) this._handlers.get(msg.type)?.(msg);
  }
  call(cmd, payload = {}, timeoutMs = 0) {
    const id = this._nextId++;
    return new Promise((resolve, reject) => {
      const pending = { resolve, reject, timer: null };
      if (timeoutMs > 0) {
        pending.timer = setTimeout(() => {
          if (this._pending.delete(id)) reject(new Error(`Worker command ${cmd} timed out`));
        }, timeoutMs);
      }
      this._pending.set(id, pending);
      this._worker.postMessage({ cmd, id, ...payload });
    });
  }
  post(cmd, payload = {}) { this._worker.postMessage({ cmd, ...payload }); }
  terminate() {
    try { this._worker.terminate(); } catch {}
    for (const p of this._pending.values()) {
      if (p.timer) clearTimeout(p.timer);
      p.reject(new Error("Transfer worker closed"));
    }
    this._pending.clear();
  }
}

class WorkerSender {
  constructor(opts = {}) {
    this.opts = opts;
    this.transferId = opts.secure?.id ?? opts.checkpoint?.transferId ?? null;
    this.pauseAcknowledged = false;
    this.done = false;
    this.cancelled = false;
    this.pauseRequested = false;
    const rpc = new WorkerRpc();
    this._rpc = rpc;
    rpc.on("log", (msg) => opts.onLog?.(msg.message));
    rpc.on("sender-progress", (msg) => opts.onProgress?.(msg.progress));
    rpc.on("preparation-progress", (msg) => opts.onPreparationProgress?.(msg.progress));
    rpc.on("sender-status", (msg) => opts.onStatus?.(msg.status));
    rpc.on("worker-error", (err) => opts.onLog?.(err.message));
    let checkpoint = null;
    if (opts.checkpoint) {
      checkpoint = {
        dbName: opts.checkpoint.store?.name ?? "wally-sender-checkpoints-v1",
        roomId: opts.checkpoint.roomId,
        ...(opts.checkpoint.transferId ? { transferId: opts.checkpoint.transferId } : {}),
        ...(opts.checkpoint.secret ? { secret: opts.checkpoint.secret } : {}),
        ...(opts.checkpoint.resume !== undefined ? { resume: opts.checkpoint.resume } : {}),
      };
    }
    const workerOpts = { secure: secureMaterial(opts.secure), checkpoint };
    for (const key of ["filename", "symbolSize", "budget", "rate", "doneTimeoutMs"]) {
      if (opts[key] !== undefined) workerOpts[key] = opts[key];
    }
    this._ready = rpc.call("sender-create", { opts: workerOpts }).then((r) => {
      if (r.transferId) this.transferId = r.transferId;
    });
    this._ready.catch((err) => opts.onLog?.(`Sender initialization failed: ${err.message}`));
  }
  async connect(serverUrl, roomId) {
    await this._ready;
    await this._rpc.call("sender-connect", { serverUrl, roomId });
  }
  async sendPayload(payload) {
    await this._ready;
    try {
      const reply = await this._rpc.call("sender-send", { file: payload });
      if (reply.transferId) this.transferId = reply.transferId;
      this.pauseAcknowledged = Boolean(reply.pauseAcknowledged);
      this.done = Boolean(reply.result?.confirmed);
      return reply.result;
    } catch (err) {
      if (err.transferId) this.transferId = err.transferId;
      if (err.pauseAcknowledged !== undefined) this.pauseAcknowledged = Boolean(err.pauseAcknowledged);
      throw err;
    }
  }
  pause() {
    this.pauseRequested = true;
    this.cancelled = true;
    this._rpc.post("sender-pause");
  }
  cancel() {
    this.cancelled = true;
    this._rpc.post("sender-cancel");
  }
  async close() {
    try { await this._rpc.call("sender-close", {}, 1500); } catch {}
    this._rpc.terminate();
  }
}

class WorkerReceiver {
  constructor(opts = {}) {
    this.opts = opts;
    this.fed = 0;
    this.distinct = 0;
    this.wavesDone = 0;
    this.complete = false;
    this.paused = false;
    this.meta = null;
    this.transferId = opts.secure?.id ?? null;
    this._store = opts.checkpoint?.store ?? null;
    const rpc = new WorkerRpc();
    this._rpc = rpc;
    rpc.on("log", (msg) => opts.onLog?.(msg.message));
    rpc.on("receiver-paused", () => opts.onPaused?.());
    rpc.on("receiver-state", (msg) => this._applyState(msg.state));
    rpc.on("receiver-result", (msg) => {
      this._applyState(msg.state);
      const result = { ...msg.result };
      delete result.hasSaveTo;
      if (msg.result?.hasSaveTo && this._store) {
        const store = this._store;
        const id = msg.transferId ?? this.transferId;
        result.saveTo = (handle) => store.saveCompletedFile(id, handle);
      }
      opts.onResult?.(result);
    });
    rpc.on("worker-error", (err) => opts.onLog?.(err.message));
    const checkpoint = opts.checkpoint
      ? { dbName: opts.checkpoint.store?.name ?? "wally-receiver-checkpoints-v1", roomId: opts.checkpoint.roomId }
      : null;
    this._ready = rpc.call("receiver-create", {
      opts: { loss: opts.loss ?? 0, secure: secureMaterial(opts.secure), checkpoint },
    }).then((reply) => {
      if (reply.transferId) this.transferId = reply.transferId;
      this._applyState(reply.state);
    });
    this._ready.catch((err) => opts.onLog?.(`Receiver initialization failed: ${err.message}`));
  }
  _applyState(state) {
    if (!state) return;
    if (state.fed !== undefined) this.fed = state.fed;
    if (state.distinct !== undefined) this.distinct = state.distinct;
    if (state.wavesDone !== undefined) this.wavesDone = state.wavesDone;
    if (state.complete !== undefined) this.complete = state.complete;
    if (state.paused !== undefined) this.paused = state.paused;
    if (state.meta !== undefined) this.meta = state.meta;
    if (state.transferId) this.transferId = state.transferId;
  }
  async connect(serverUrl, roomId) {
    await this._ready;
    const reply = await this._rpc.call("receiver-connect", { serverUrl, roomId });
    this._applyState(reply.state);
  }
  async receiveLoop() {
    await this._ready;
    try {
      const reply = await this._rpc.call("receiver-run");
      this._applyState(reply.state);
      return reply.outcome;
    } catch (err) {
      if (err.state) this._applyState(err.state);
      throw err;
    }
  }
  async close() {
    try { await this._rpc.call("receiver-close", {}, 1500); } catch {}
    this._rpc.terminate();
  }
}

let impl;
if (useWorker) {
  impl = {
    WallySender: WorkerSender,
    WallyReceiver: WorkerReceiver,
    loadWASM: async () => {},
  };
} else {
  impl = await import("./client.js");
}

export const WallySender = impl.WallySender;
export const WallyReceiver = impl.WallyReceiver;
export const loadWASM = impl.loadWASM;
