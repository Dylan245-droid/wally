// Integration test: interrupt after an acknowledged wave, then reconnect using
// the same checkpoint stores and verify the complete reconstructed file.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import init from '../pkg/orbit_wasm.js';
import { WallySender, WallyReceiver } from '../public/client.js';
import { decodeTransfer, FRAME_PAUSE, FRAME_PAUSE_ACK, FRAME_DONE } from '../shared/frames.js';
import { SecureTransfer, newTransferSecret } from '../shared/secure-transfer.js';
import { newTransferId } from '../shared/frames.js';

await init({ module_or_path: readFileSync(new URL('../pkg/orbit_wasm_bg.wasm', import.meta.url)) });
class MemoryStore {
  sessions = new Map();
  waves = new Map();
  async saveSession(id, value) { this.sessions.set(id, structuredClone(value)); }
  async loadSession(id) { return structuredClone(this.sessions.get(id) ?? null); }
  async listWaves(id) { return [...this.waves.keys()].filter(k => k.startsWith(id + ':')).map(k => Number(k.split(':')[1])); }
  async saveWave(id, index, bytes) { this.waves.set(`${id}:${index}`, bytes.slice()); }
  async loadWave(id, index) { return this.waves.get(`${id}:${index}`)?.slice() ?? null; }
}
const pairs = new Map();
const droppedPause = new Map();
let injectPauseLoss = false;
let dropDone = false;
let securePauseDropped = 0;
let securePauseAckDropped = 0;
const secureMode = process.env.WALLY_SECURE === '1';
const secret = secureMode ? newTransferSecret() : null;
async function channel(role, id) { return secureMode ? SecureTransfer.create({ id, secret, role }) : null; }
class FakeTransport {
  constructor(url) {
    const u = new URL(url);
    this.key = `${u.host}|${u.searchParams.get('room')}`;
    const pair = pairs.get(this.key) ?? [];
    const free = pair.findIndex(side => side.stopped);
    this.index = free >= 0 ? free : pair.length; pair[this.index] = this; pairs.set(this.key, pair);
    this.queue = []; this.waiters = []; this.stopped = false;
    this.ready = Promise.resolve(); this.closed = new Promise(() => {});
    this.datagrams = {
      writable: { getWriter: () => ({
        write: async data => {
          if (secureMode) {
            assert.ok(data.length <= 1200, 'secure datagrams fit the datagram budget');
            assert.ok(data[0] === 0x0f || data[0] === 0x10 || data[0] === 0x11, 'unencrypted datagram on secure path');
            assert.equal(Buffer.from(data).includes(Buffer.from('resume.bin')), false, 'filename leaked into datagram');
          }
          const type = decodeTransfer(data)?.frame[0];
          if (dropDone && type === FRAME_DONE) return;
          if (injectPauseLoss && (type === FRAME_PAUSE || type === FRAME_PAUSE_ACK) && (droppedPause.get(type) ?? 0) < 2) {
            droppedPause.set(type, (droppedPause.get(type) ?? 0) + 1); return;
          }
          const peer = pairs.get(this.key)?.[1 - this.index]; if (peer && !peer.stopped) peer.deliver(data);
        },
        releaseLock() {},
      }) },
      readable: { getReader: () => ({ read: async () => {
        if (this.stopped) return { done: true };
        if (this.queue.length) return { done: false, value: this.queue.shift() };
        return new Promise(resolve => this.waiters.push(resolve));
      } }) },
    };
  }
  deliver(data) { const waiter = this.waiters.shift(); if (waiter) waiter({ done: false, value: data }); else this.queue.push(data); }
  close() { this.stopped = true; for (const wait of this.waiters.splice(0)) wait({ done: true }); }
}
globalThis.WebTransport = FakeTransport;
const senderStore = new MemoryStore();
const receiverStore = new MemoryStore();
const roomId = 'resume-integration';
const original = randomBytes(12 * 1024 * 1024);
const file = new Blob([original]);
let transferId = secureMode ? newTransferId() : undefined;
let final;

async function attempt(resume) {
  pairs.clear();
  let sender;
  sender = new WallySender({ filename: 'resume.bin', secure: await channel('sender', transferId),
    checkpoint: { store: senderStore, roomId, ...(resume || secureMode ? { transferId, resume } : {}) },
    onProgress: p => { if (!resume && p.wave === 1) sender.pause(); },
  });
  const receiver = new WallyReceiver({ secure: await channel('receiver', transferId), checkpoint: { store: receiverStore, roomId }, onResult: r => { final = r; } });
  if (secureMode && !resume) {
    const broadcast = sender.broadcast.bind(sender);
    sender.broadcast = async data => {
      if (data[0] === FRAME_PAUSE && !securePauseDropped++) return;
      return broadcast(data);
    };
    const send = receiver.sendDatagram.bind(receiver);
    receiver.sendDatagram = async data => {
      if (data[0] === FRAME_PAUSE_ACK && !securePauseAckDropped++) return;
      return send(data);
    };
  }
  await sender.connect('https://fake', roomId);
  await receiver.connect('https://fake', roomId);
  const receiving = receiver.receiveLoop().catch(e => e);
  try {
    if (resume) await sender.sendPayload(file);
    else {
      await assert.rejects(sender.sendPayload(file), e => e.name === 'AbortError');
      assert.equal(sender.pauseAcknowledged, true, 'pause must be acknowledged');
      assert.equal(receiver.paused, true, 'receiver must enter paused state');
    }
    transferId = sender.transferId;
    if (resume) {
      for (let i = 0; i < 200 && !final; i++) await new Promise(r => setTimeout(r, 25));
      assert.ok(final?.saveTo, 'resumed receiver must offer a streamed save');
    }
  } finally { await receiver.close(); await sender.close(); await receiving; }
}
if (process.env.WALLY_RESUME_ONLY !== 'sender') {
injectPauseLoss = !secureMode;
await attempt(false);
injectPauseLoss = false;
if (!secureMode) {
  assert.equal(droppedPause.get(FRAME_PAUSE), 2, 'pause loss was injected on both paths');
  assert.equal(droppedPause.get(FRAME_PAUSE_ACK), 2, 'pause acknowledgement loss was injected on both paths');
}
else {
  assert.ok(securePauseDropped >= 2, 'encrypted pause was retried after loss');
  assert.ok(securePauseAckDropped >= 2, 'encrypted pause acknowledgement was retried after loss');
}
assert.deepEqual(await receiverStore.listWaves(transferId), [0], 'first wave must be durably stored before its ACK');
const bad = new Uint8Array(original); bad[0] ^= 1;
const rejectSender = new WallySender({ filename: 'resume.bin', checkpoint: { store: senderStore, roomId, transferId } });
rejectSender.session = {};
await assert.rejects(rejectSender.sendPayload(new Blob([bad])), /differs from the original/);
await attempt(true);
const parts = [];
let closed = false;
await final.saveTo({ createWritable: async () => ({ write: async b => parts.push(Buffer.from(b)), close: async () => { closed = true; }, abort: async () => {} }) });
assert.equal(closed, true);
assert.deepEqual(Buffer.concat(parts), original, 'resumed output differs from the original');
console.log('Interrupted transfer resumed and reconstructed successfully');

// Keep the sender running while the receiver closes and rejoins the room.
pairs.clear();
const senderStore2 = new MemoryStore();
const receiverStore2 = new MemoryStore();
let receiver2;
let read2;
let reconnect;
let result2;
const room2 = 'receiver-restart';
const id2 = secureMode ? newTransferId() : undefined;
async function connectReceiver() {
  receiver2 = new WallyReceiver({ secure: await channel('receiver', id2), checkpoint: { store: receiverStore2, roomId: room2 }, onResult: r => { result2 = r; } });
  await receiver2.connect('https://fake', room2);
  read2 = receiver2.receiveLoop().catch(e => e);
}
const sender2 = new WallySender({ filename: 'resume.bin', secure: await channel('sender', id2), checkpoint: { store: senderStore2, roomId: room2, ...(secureMode ? { transferId:id2, resume:false } : {}) },
  onProgress: p => {
    if (p.wave === 1 && !reconnect) reconnect = (async () => {
      await receiver2.close();
      await read2;
      await connectReceiver();
    })();
  },
});
await sender2.connect('https://fake', room2);
await connectReceiver();
const timeout = setTimeout(() => { sender2.cancel(); }, 60000);
try {
  const result = await sender2.sendPayload(file);
  await reconnect;
  assert.equal(result.confirmed, true, 'sender must receive confirmation after receiver reconnects');
  assert.ok(result2?.saveTo, 'receiver must complete after reconnecting');
  const chunks = [];
  await result2.saveTo({ createWritable: async () => ({ write: async b => chunks.push(Buffer.from(b)), close: async () => {}, abort: async () => {} }) });
  assert.deepEqual(Buffer.concat(chunks), original, 'receiver-restarted output differs');
  console.log('Receiver restarted while sender stayed connected');
} finally {
  clearTimeout(timeout);
  await receiver2.close(); await sender2.close(); await read2;
}
}

// Keep the receiver running while the sender exits and starts again.
pairs.clear();
const senderStore3 = new MemoryStore();
const receiverStore3 = new MemoryStore();
const room3 = 'sender-restart';
const secureId3 = secureMode ? newTransferId() : undefined;
let result3;
const debug = message => { if (process.env.WALLY_DEBUG_RESUME) console.log(message); };
const receiver3 = new WallyReceiver({ secure: await channel('receiver', secureId3), checkpoint: { store: receiverStore3, roomId: room3 }, onResult: r => { result3 = r; }, onLog: m => debug('R: ' + m) });
let firstSender;
firstSender = new WallySender({ filename: 'resume.bin', secure: await channel('sender', secureId3), checkpoint: { store: senderStore3, roomId: room3, ...(secureMode ? { transferId:secureId3, resume:false } : {}) }, onLog: m => debug('S1: ' + m),
  onProgress: p => { if (p.wave === 1) firstSender.cancel(); } });
await firstSender.connect('https://fake', room3);
await receiver3.connect('https://fake', room3);
const read3 = receiver3.receiveLoop().catch(e => e);
await assert.rejects(firstSender.sendPayload(file), e => e.name === 'AbortError');
const id3 = firstSender.transferId;
await firstSender.close();
const nextSender = new WallySender({ filename: 'resume.bin', secure: await channel('sender', id3), checkpoint: { store: senderStore3, roomId: room3, transferId: id3 }, onLog: m => debug('S2: ' + m) });
await nextSender.connect('https://fake', room3);
const timeout3 = setTimeout(() => nextSender.cancel(), 60000);
try {
  const result = await nextSender.sendPayload(file);
  assert.equal(result.confirmed, true, 'restarted sender must receive confirmation');
  assert.ok(result3?.saveTo, 'receiver must complete after sender restarts');
  const chunks = [];
  await result3.saveTo({ createWritable: async () => ({ write: async b => chunks.push(Buffer.from(b)), close: async () => {}, abort: async () => {} }) });
  assert.deepEqual(Buffer.concat(chunks), original, 'sender-restarted output differs');
  console.log('Sender restarted while receiver stayed connected');
} finally {
  clearTimeout(timeout3);
  await receiver3.close(); await nextSender.close(); await read3;
}

// Receiver completed, but its DONE messages were lost before the sender exited.
pairs.clear();
const senderStore4 = new MemoryStore();
const receiverStore4 = new MemoryStore();
const room4 = 'done-lost';
const secureId4 = secureMode ? newTransferId() : undefined;
const small = new Blob([original.subarray(0, 128 * 1024)]);
const receiver4 = new WallyReceiver({ secure: await channel('receiver', secureId4), checkpoint: { store: receiverStore4, roomId: room4 } });
const realSend = receiver4.sendDatagram.bind(receiver4);
receiver4.sendDatagram = async data => { if (!(dropDone && data[0] === FRAME_DONE)) await realSend(data); };
const sender4 = new WallySender({ filename: 'small.bin', secure: await channel('sender', secureId4), doneTimeoutMs: 1200, checkpoint: { store: senderStore4, roomId: room4, ...(secureMode ? { transferId:secureId4, resume:false } : {}) } });
await sender4.connect('https://fake', room4);
await receiver4.connect('https://fake', room4);
const read4 = receiver4.receiveLoop().catch(e => e);
dropDone = true;
try {
  const first = await sender4.sendPayload(small);
  assert.equal(first.confirmed, false, 'lost DONE must not be reported as confirmed');
  assert.equal(receiver4.complete, true, 'receiver completed despite lost DONE');
  const id4 = sender4.transferId;
  await sender4.close();
  dropDone = false;
  const restarted = new WallySender({ filename: 'small.bin', secure: await channel('sender', id4), doneTimeoutMs: 10000, checkpoint: { store: senderStore4, roomId: room4, transferId: id4 } });
  await restarted.connect('https://fake', room4);
  try {
    const result = await restarted.sendPayload(small);
    assert.equal(result.confirmed, true, 'completed receiver must re-confirm after sender restart');
  } finally { await restarted.close(); }
  console.log('Lost final confirmation recovered after sender restart');
} finally { dropDone = false; await receiver4.close(); await sender4.close(); await read4; }

// Decode must not wait for durable persistence; only final DONE does.
pairs.clear();
const slowSenderStore = new MemoryStore();
const slowReceiverStore = new MemoryStore();
let releaseSaves;
const saveGate = new Promise(resolve => { releaseSaves = resolve; });
let saveStartedResolve;
const firstSaveStarted = new Promise(resolve => { saveStartedResolve = resolve; });
let slowSaveCalls = 0;
slowReceiverStore.saveWave = async (id, idx, bytes) => {
  slowSaveCalls += 1;
  if (slowSaveCalls === 1) saveStartedResolve();
  await saveGate;
  await MemoryStore.prototype.saveWave.call(slowReceiverStore, id, idx, bytes);
};
const room6 = 'slow-persist';
const id6 = secureMode ? newTransferId() : undefined;
let result6 = null;
let wave1Progress = false;
const sender6 = new WallySender({ filename: 'resume.bin', secure: await channel('sender', id6),
  checkpoint: { store: slowSenderStore, roomId: room6, ...(secureMode ? { transferId: id6, resume: false } : {}) },
  onProgress: p => { if (p.wave >= 1) wave1Progress = true; } });
const receiver6 = new WallyReceiver({ secure: await channel('receiver', id6),
  checkpoint: { store: slowReceiverStore, roomId: room6 }, onResult: r => { result6 = r; } });
await sender6.connect('https://fake', room6);
await receiver6.connect('https://fake', room6);
const read6 = receiver6.receiveLoop().catch(e => e);
const sending6 = sender6.sendPayload(file);
let closeSaves = false;
const slowWatchdog = setTimeout(() => { closeSaves = true; releaseSaves(); sender6.cancel(); }, 30000);
try {
  await Promise.race([
    firstSaveStarted,
    new Promise((_, reject) => setTimeout(() => reject(new Error('first wave never reached persistence')), 20000)),
  ]);
  for (let i = 0; i < 400 && !wave1Progress; i++) await new Promise(r => setTimeout(r, 25));
  assert.equal(wave1Progress, true, 'sender must advance to the next wave before the first wave is durably stored');
  assert.equal(result6, null, 'receiver must not confirm completion before durability');
  releaseSaves();
  const outcome = await sending6;
  assert.equal(outcome.confirmed, true, 'sender must receive confirmation after durable save completes');
  for (let i = 0; i < 200 && !result6; i++) await new Promise(r => setTimeout(r, 25));
  assert.ok(result6?.saveTo, 'receiver must deliver the completed result');
  assert.deepEqual(await slowReceiverStore.listWaves(sender6.transferId), [0, 1], 'both waves must be durable before completion');
  const slowParts = [];
  await result6.saveTo({ createWritable: async () => ({ write: async b => slowParts.push(Buffer.from(b)), close: async () => {}, abort: async () => {} }) });
  assert.deepEqual(Buffer.concat(slowParts), original, 'slow-persistence output differs');
  console.log('Decode acknowledged before durability; completion waited for storage');
} finally {
  clearTimeout(slowWatchdog);
  if (!closeSaves) releaseSaves();
  await receiver6.close(); await sender6.close(); await read6;
}

// A failed durable write must stop the receiver and never confirm completion.
pairs.clear();
const senderStore5 = new MemoryStore();
const receiverStore5 = new MemoryStore();
receiverStore5.saveWave = async () => { throw new Error('simulated full disk'); };
const room5 = 'storage-failure';
const id5 = secureMode ? newTransferId() : undefined;
const sender5 = new WallySender({ filename: 'small.bin', secure: await channel('sender', id5),
  checkpoint: { store: senderStore5, roomId: room5, ...(secureMode ? { transferId:id5, resume:false } : {}) } });
const receiver5 = new WallyReceiver({ secure: await channel('receiver', id5), checkpoint: { store: receiverStore5, roomId: room5 } });
await sender5.connect('https://fake', room5); await receiver5.connect('https://fake', room5);
const receiveFailure = receiver5.receiveLoop().catch(e => e);
const sendFailure = sender5.sendPayload(small).catch(e => e);
const watchdog = setTimeout(() => { sender5.cancel(); receiver5.close(); }, 30000);
try {
  const failure = await receiveFailure;
  assert.match(failure.message, /simulated full disk/);
  assert.equal(receiver5.complete, false, 'disk failure must not complete the receiver');
  assert.equal(sender5.done, false, 'disk failure must not confirm the sender');
  sender5.cancel();
  assert.equal((await sendFailure).name, 'AbortError');
  console.log('Storage rejection surfaced without false confirmation');
} finally { clearTimeout(watchdog); await receiver5.close(); await sender5.close(); }
