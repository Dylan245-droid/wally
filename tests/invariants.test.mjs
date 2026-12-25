import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import init, { Fountain } from '../pkg/orbit_wasm.js';
import { WallyReceiver, WallySender } from '../public/client.js';
import { encodeMeta, encodeFragment, validFragment, FRAGMENT_MAX_PAYLOAD, encodeTransfer, decodeTransfer, newTransferId, encodeDone, FRAME_META_ACK } from '../shared/frames.js';
import { hashBytes } from '../shared/file-manifest.js';

await init({ module_or_path: readFileSync(new URL('../web/pkg/orbit_wasm_bg.wasm', import.meta.url)) });
const limitedSender = new WallySender();
limitedSender.rate = 256;
limitedSender.nseq = 4;
limitedSender.sent = 10;
limitedSender.lastProgress = { fed: 0, frag: 0, sent: 0, t: performance.now() - 1000 };
limitedSender.onReceiverProgress({ fed: 10, frag: 40 });
assert.equal(limitedSender.rate, 256, 'sender-side processing limits must not cause a downward pacing spiral');
limitedSender.lastProgress = { fed: 0, frag: 0, sent: 0, t: performance.now() - 1000 };
limitedSender.onReceiverProgress({ fed: 5, frag: 40 });
assert.equal(limitedSender.rate, 128, 'observed waste must still reduce the pacing rate');
const moderateWaste = new WallySender();
moderateWaste.rate = 256;
moderateWaste.nseq = 4;
moderateWaste.sent = 256;
moderateWaste.lastProgress = { fed: 0, frag: 0, sent: 0, t: performance.now() - 1000 };
moderateWaste.onReceiverProgress({ fed: 240, frag: 1040 }); // ~7.7 % waste
assert.ok(moderateWaste.rate >= 256, 'mild loss/waste must not collapse the pacing rate');
const floorSender = new WallySender();
floorSender.rate = 128;
floorSender.nseq = 4;
floorSender.sent = 128;
floorSender.lastProgress = { fed: 0, frag: 0, sent: 0, t: performance.now() - 1000 };
floorSender.onReceiverProgress({ fed: 10, frag: 400 }); // 90 % waste
assert.equal(floorSender.rate, 128, 'severe waste respects the 0.5 MiB/s pacing floor');
const throttledSender = new WallySender();
throttledSender.rate = 128;
throttledSender.rateAcc = 0;
throttledSender.pumpClock = performance.now() - 1000;
await throttledSender.acquireSlot();
assert.ok(throttledSender.rateAcc >= 64, 'a timer-throttled wake-up keeps its accumulated burst credits');
assert.ok(throttledSender.rateAcc <= 128, 'burst credits remain bounded');
const bytes = new Uint8Array(8192).map((_, i) => i % 251);
const encoder = new Fountain(bytes, 4096);
const meta = { filename: 'test.bin', payloadLength: encoder.payloadLen(), symbolSize: encoder.symbolSize(),
  k: Number(encoder.k()), checksumHex: encoder.checksumHex(), budget: 100 };
const receiver = new WallyReceiver();
const symbol = encoder.encodeSymbol(0);
const first = encodeFragment(0, 0, 4, 0, symbol.subarray(0, FRAGMENT_MAX_PAYLOAD));
receiver.handleFragment(first);
assert.equal(receiver.reassembly.size, 0, 'early fragments cannot mutate state');
receiver.handleMeta(encodeMeta(meta));
assert.ok(receiver.decoder, 'valid META creates a decoder');
receiver.handleFragment(first);
const entry = receiver.reassembly.get(0);
const decoder = receiver.decoder;
receiver.handleMeta(encodeMeta(meta));
assert.equal(receiver.decoder, decoder, 'duplicate META preserves decoder');
assert.equal(receiver.reassembly.get(0), entry, 'duplicate META preserves partial symbols');
receiver.handleMeta(encodeMeta({ ...meta, filename: 'conflict' }));
assert.equal(receiver.meta.filename, 'test.bin', 'conflicting META is ignored');
const invalid = encodeFragment(1, 0, 4, 1, symbol.subarray(0, FRAGMENT_MAX_PAYLOAD));
assert.equal(validFragment(invalid, meta.symbolSize), null);
receiver.handleFragment(invalid);
receiver.handleFragment(new Uint8Array([1]));
assert.equal(receiver.reassembly.size, 1, 'invalid fragments do not alter reassembly');
for (let seq = 1; seq < 4; seq++) {
  const offset = seq * FRAGMENT_MAX_PAYLOAD;
  receiver.handleFragment(encodeFragment(0, seq, 4, offset, symbol.subarray(offset, offset + FRAGMENT_MAX_PAYLOAD)));
}
assert.equal(receiver.fed, 1, 'only complete, valid symbols reach decoder');
const incomplete = new WallyReceiver();
incomplete.meta = { payloadLength: 2, totalWaves: 2, waveLen: 1 };
incomplete.waveBytes = new Map([[0, new Uint8Array([1])]]);
incomplete.finishWaved();
assert.equal(incomplete.complete, false, 'missing wave cannot be reported as complete');
const id = newTransferId();
const otherId = newTransferId();
assert.notEqual(id, otherId);
const wrapped = encodeTransfer(id, first);
assert.ok(wrapped.length <= 1200, 'transfer envelope fits the datagram limit');
assert.equal(decodeTransfer(wrapped).id, id);
assert.deepEqual(decodeTransfer(wrapped).frame, first);
assert.equal(decodeTransfer(wrapped.subarray(0, 17)), null, 'truncated envelope is rejected');
const sender = new WallySender();
sender.transferId = id;
const frames = [encodeTransfer(otherId, encodeDone()), encodeTransfer(otherId, new Uint8Array([FRAME_META_ACK]))];
await sender.startReader({ datagrams: { readable: { getReader: () => ({ read: async () => frames.length ? { value: frames.shift(), done: false } : { done: true } }) } } }, 0);
assert.equal(sender.done, false, 'stale DONE does not complete a new transfer');
assert.notEqual(sender.metaAcknowledged, true, 'stale META acknowledgement is ignored');

const writeError = new Error('simulated write rejection');
const fallback = new WallySender();
fallback.transferId = id;
fallback.sessions = [{}, {}];
fallback.pathSeen = { 0: performance.now(), 1: performance.now() };
let delivered = 0;
let attempts = 0;
fallback.activeWrites = [
  { write: async () => { if (++attempts === 2) throw writeError; } },
  { write: async () => { delivered++; } },
];
await fallback.sendSymbolRR(0, symbol);
assert.equal(delivered, Math.ceil(symbol.length / FRAGMENT_MAX_PAYLOAD),
  'a partially written symbol is retried in full on a healthy path');
assert.equal(fallback.pathSeen[0], undefined, 'failed path is not considered fresh');
fallback.pathSeen = { 0: performance.now(), 1: performance.now() };
fallback.activeWrites[0] = { write: async () => { throw writeError; } };
fallback.activeWrites[1] = { write: async () => { throw writeError; } };
await assert.rejects(() => fallback.sendSymbolRR(1, symbol), /No transfer path could write/,
  'failure of every path is surfaced');
await assert.rejects(() => fallback.broadcast(encodeMeta(meta)), /simulated write rejection/,
  'control failure is surfaced when all writes reject');

const acquisition = new WallySender();
let released = false;
acquisition.session = {};
acquisition.sessions = [
  { datagrams: { writable: { getWriter: () => ({ releaseLock: () => { released = true; } }) } } },
  { datagrams: { writable: { getWriter: () => { throw new Error('writer unavailable'); } } } },
];
await assert.rejects(() => acquisition.sendPayload(bytes), /writer unavailable/);
assert.equal(released, true, 'writers acquired before a rejection are released');
assert.equal(acquisition.encoder, null, 'encoder is released after writer acquisition failure');

const disconnected = new WallyReceiver();
disconnected.reader = { read: async () => ({ done: true }) };
await assert.rejects(() => disconnected.receiveLoop(), /All receive paths closed/,
  'an incomplete transfer cannot silently succeed when all paths close');
assert.equal(disconnected.keepaliveTimer, null, 'presence timer is cleared on failure');
assert.equal(disconnected.progressTimer, null, 'progress timer is cleared on failure');

const surviving = new WallyReceiver();
surviving.reader = { read: async () => { throw new Error('one path failed'); } };
surviving.reader2 = { read: async () => { surviving.complete = true; return { done: true }; } };
await surviving.receiveLoop();
assert.equal(surviving.complete, true, 'one failed read path does not abort the surviving path');

let acknowledgements = 0;
const diskFailure = new WallyReceiver({ checkpoint: { store: { saveWave: async () => { throw new Error('storage quota exceeded'); } } } });
diskFailure.transferId = id;
diskFailure.heldWriters = [{ write: async () => { acknowledgements++; } }];
const checkpointWave = { hash: await hashBytes(symbol), complete: false, dec: { free() {} } };
await assert.rejects(() => diskFailure.persistWave(0, checkpointWave, symbol), /storage quota exceeded/);
assert.equal(checkpointWave.complete, false, 'a failed checkpoint is not marked complete');
assert.equal(acknowledgements, 0, 'a failed checkpoint is never acknowledged');

let resultCalled = false;
const mismatch = new WallyReceiver({ checkpoint: { store: {} }, onResult: () => { resultCalled = true; } });
mismatch.meta = { resumable: true, totalWaves: 1, payloadLength: symbol.length,
  waveLen: symbol.length, manifestRoot: '0'.repeat(64) };
mismatch.waves = new Map([[0, { hash: await hashBytes(symbol), complete: true }]]);
await assert.rejects(() => mismatch.finishCheckpointed(), /manifest does not match/);
assert.equal(resultCalled, false, 'a mismatched full-file manifest cannot be confirmed');
console.log('Receiver invariant tests passed');
