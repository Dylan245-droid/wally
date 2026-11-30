// WAllY shared datagram framing protocol.
//
// WebTransport datagrams are unreliable, unordered, and MTU-limited (~1200-1400 B).
// Fountain symbols can be larger (e.g. 64 KB), so each symbol is fragmented
// across multiple datagrams with a per-datagram header for reassembly.
//
// Datagram types (first byte):
//   0x00  META   JSON { filename, payloadLength, symbolSize, k, checksumHex, budget }
//   0x01  FRAGMENT  [esi:u32 LE][seq:u16 LE][nseq:u16 LE][offset:u32 LE][payload...]
//   0x02  DONE   (receiver -> sender, transfer complete)
//   0x03  KEEPALIVE
//   0x04  PROGRESS  (receiver -> sender rateless-pump report)
//         [fed:u32 LE][frag:u32 LE][maxEsi:u32 LE]
//         fed    = distinct symbols fed to the decoder
//         frag   = fragment datagrams received (incl. incomplete-symbol parts)
//         maxEsi = highest esi seen — lets the sender bound the budget safely
//
// `seq` = fragment index within a symbol (0-based).
// `nseq` = total number of fragments for this symbol.
// `offset` = byte offset of this fragment's data within the reassembled symbol.
// `esi` = Encoding Symbol ID (links fragments to their symbol).
//
// If seq == 0 and nseq == 1, the entire symbol fits in one datagram (no reassembly needed).
// If nseq > 1, the receiver buffers all fragments until complete, then calls decoder.addSymbol.

export const FRAME_META = 0x00;
export const FRAME_FRAGMENT = 0x01;
export const FRAME_DONE = 0x02;
export const FRAME_KEEPALIVE = 0x03;
export const FRAME_PROGRESS = 0x04;

// Maximum payload per datagram. WebTransport datagrams should fit in a single QUIC
// packet. Conservative MTU = 1232 bytes; subtract IPv6+QUIC overhead.
export const MAX_DATAGRAM_SIZE = 1200;

// Header overhead for a fragment: 1 (type) + 4 (esi) + 2 (seq) + 2 (nseq) + 4 (offset) = 13
export const FRAGMENT_HEADER_SIZE = 1 + 4 + 2 + 2 + 4;
// Protocol v2 adds a transfer envelope to every data/control datagram.
export const TRANSFER_ENVELOPE_SIZE = 17;
export const FRAME_TRANSFER = 0x09;
export const FRAME_META_ACK = 0x0a;
export const FRAME_DONE_ACK = 0x0b;
export const FRAME_PAUSE = 0x0d;
export const FRAME_PAUSE_ACK = 0x0e;
export const FRAGMENT_MAX_PAYLOAD = MAX_DATAGRAM_SIZE - FRAGMENT_HEADER_SIZE - TRANSFER_ENVELOPE_SIZE;

// Maximum symbol size we can send without fragmentation.
export const MAX_UNFRAGMENTED_SYMBOL = FRAGMENT_MAX_PAYLOAD;

export function newTransferId() {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}

export function encodeTransfer(id, frame) {
  if (!/^[0-9a-f]{32}$/.test(id) || !frame?.length || frame.length + TRANSFER_ENVELOPE_SIZE > MAX_DATAGRAM_SIZE) {
    throw new Error('Invalid transfer frame');
  }
  const out = new Uint8Array(TRANSFER_ENVELOPE_SIZE + frame.length);
  out[0] = FRAME_TRANSFER;
  for (let i = 0; i < 16; i++) out[i + 1] = parseInt(id.slice(i * 2, i * 2 + 2), 16);
  out.set(frame, TRANSFER_ENVELOPE_SIZE);
  return out;
}

export function decodeTransfer(data) {
  if (!data || data[0] !== FRAME_TRANSFER || data.length <= TRANSFER_ENVELOPE_SIZE || data.length > MAX_DATAGRAM_SIZE) return null;
  const id = Array.from(data.subarray(1, TRANSFER_ENVELOPE_SIZE), b => b.toString(16).padStart(2, '0')).join('');
  return { id, frame: data.subarray(TRANSFER_ENVELOPE_SIZE) };
}

// Frame encoding/decoding helpers.
// All multi-byte fields are little-endian.

export function encodeMeta(meta) {
  const json = new TextEncoder().encode(JSON.stringify(meta));
  const buf = new Uint8Array(1 + json.length);
  buf[0] = FRAME_META;
  buf.set(json, 1);
  return buf;
}

export function decodeMeta(data) {
  return JSON.parse(new TextDecoder().decode(data.subarray(1)));
}

export function encodeFragment(esi, seq, nseq, offset, payload) {
  const buf = new Uint8Array(FRAGMENT_HEADER_SIZE + payload.length);
  buf[0] = FRAME_FRAGMENT;
  const view = new DataView(buf.buffer);
  view.setUint32(1, esi, true);     // LE
  view.setUint16(5, seq, true);     // LE
  view.setUint16(7, nseq, true);    // LE
  view.setUint32(9, offset, true);  // LE
  buf.set(payload, FRAGMENT_HEADER_SIZE);
  return buf;
}

export function decodeFragment(data) {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  return {
    esi: view.getUint32(1, true),
    seq: view.getUint16(5, true),
    nseq: view.getUint16(7, true),
    offset: view.getUint32(9, true),
    payload: data.subarray(FRAGMENT_HEADER_SIZE),
  };
}

// Only the canonical fragmentation layout emitted by encodeFragment is valid.
// Validate before allocating or changing receiver state.
export function validFragment(data, symbolSize, maxPayload = FRAGMENT_MAX_PAYLOAD) {
  if (data.length < FRAGMENT_HEADER_SIZE || data.length > MAX_DATAGRAM_SIZE ||
      data[0] !== FRAME_FRAGMENT || !Number.isSafeInteger(symbolSize) || symbolSize <= 0 ||
      !Number.isSafeInteger(maxPayload) || maxPayload <= 0 || maxPayload > FRAGMENT_MAX_PAYLOAD) return null;
  const frag = decodeFragment(data);
  const total = Math.ceil(symbolSize / maxPayload);
  if (frag.nseq !== total || frag.seq >= total ||
      frag.offset !== frag.seq * maxPayload ||
      frag.payload.length !== Math.min(maxPayload, symbolSize - frag.offset)) return null;
  return frag;
}

export function validMeta(meta) {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta) ||
      typeof meta.filename !== 'string' || meta.filename.length > 1024 ||
      !Number.isSafeInteger(meta.payloadLength) || meta.payloadLength <= 0 ||
      !Number.isSafeInteger(meta.symbolSize) || meta.symbolSize <= 0 || meta.symbolSize > 65536 ||
      !Number.isSafeInteger(meta.k) || meta.k <= 0 || meta.k > 0xffffffff ||
      typeof meta.checksumHex !== 'string' ||
      !Number.isSafeInteger(meta.budget) || meta.budget <= 0 || meta.budget > 0xffffffff) return false;
  if (meta.mode === 'waves') {
    return (meta.resumable === undefined || (meta.resumable === true && /^[0-9a-f]{64}$/.test(meta.manifestRoot))) &&
      meta.symbolSize === WAVE_SYMBOL_SIZE && meta.k === WAVE_K &&
      meta.waveLen === WAVE_SYMBOL_SIZE * WAVE_K &&
      meta.totalWaves === Math.ceil(meta.payloadLength / meta.waveLen) &&
      meta.totalWaves * WAVE_K <= 0x100000000;
  }
  return (meta.mode === undefined || meta.mode === 'single') &&
    meta.k === Math.ceil(meta.payloadLength / meta.symbolSize) &&
    /^[0-9a-f]+$/i.test(meta.checksumHex);
}

export function sameMeta(a, b) {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...keys].every(key => a[key] === b[key]);
}

export function encodeDone() {
  return new Uint8Array([FRAME_DONE]);
}

export function encodeKeepalive() {
  return new Uint8Array([FRAME_KEEPALIVE]);
}

// Receiver -> sender rateless-pump report (13 bytes).
export function encodeProgress(fed, frag, maxEsi) {
  const buf = new Uint8Array(1 + 4 + 4 + 4);
  const view = new DataView(buf.buffer);
  buf[0] = FRAME_PROGRESS;
  view.setUint32(1, fed >>> 0, true);     // LE
  view.setUint32(5, frag >>> 0, true);    // LE
  view.setUint32(9, maxEsi >>> 0, true);  // LE
  return buf;
}

export function decodeProgress(data) {
  if (data.length < 13 || data[0] !== FRAME_PROGRESS) return null;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  return {
    fed: view.getUint32(1, true),
    frag: view.getUint32(5, true),
    maxEsi: view.getUint32(9, true),
  };
}

// ---- Waved mode (files larger than WAVE_THRESHOLD) ----
// The file is covered by sequential waves of WAVE_K symbols; fragment
// frames carry a GLOBAL esi = wave * WAVE_K + local, so no wave id is
// needed in fragments (routing is arithmetic). Each wave is its own
// fountain with its own checksum, announced just before its symbols.
//
//   0x06  WAVEDONE (receiver -> sender): a wave is fully decoded
//         [wave u32 LE]
//   0x07  WAVE (sender -> receiver, sent x3 — datagrams are unreliable):
//         [JSON { wave, len, k, symbolSize, checksum }]
//   0x08  WAVEBITMAP (receiver -> sender): per-wave arrival bitmap so the
//         sender's rescue injects ONLY the missing holes. Measured (run
//         11:19): blind round-robin re-emitted ~2048 symbols to fetch
//         1-16 stragglers — tails 30-140 s, 60% of transfer time.
//         [wave u32 LE][bitmap ceil(WAVE_K/8) = 256 B]
//         bit i of byte (i>>3), mask 1<<(i&7) = 1 iff LOCAL esi i was seen.
//         Staleness is safe in one direction only: the seen-set grows
//         monotonically, so a stale bitmap can under-report holes (harmless
//         duplicate injections) but never invent them.
//
// Geometry measured by bench/codec-bench.mjs (2026-10-27):
// constructor ≈ 250 ms and solve ≈ tens of ms per wave, so no single
// synchronous call can freeze a browser tab. The huge single-Blob
// constructor (90-110 s at 256 MB!) is exactly what this avoids.
export const FRAME_WAVEDONE = 0x06;
export const FRAME_WAVE = 0x07;

export const WAVE_SYMBOL_SIZE = 4096;
export const WAVE_K = 2048; // symbols per full wave (8.4 MiB)
export const WAVE_THRESHOLD = 8 * 1024 * 1024; // files above this use waves

export function encodeWaveDone(wave) {
  const buf = new Uint8Array(5);
  const view = new DataView(buf.buffer);
  buf[0] = FRAME_WAVEDONE;
  view.setUint32(1, wave >>> 0, true);
  return buf;
}

export function decodeWaveDone(data) {
  if (data.length < 5 || data[0] !== FRAME_WAVEDONE) return null;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  return { wave: view.getUint32(1, true) };
}

export function encodeWaveHeader(info) {
  const json = new TextEncoder().encode(
    JSON.stringify({
      wave: info.wave,
      len: info.len,
      k: info.k,
      symbolSize: info.symbolSize,
      checksum: info.checksum,
      hash: info.hash,
    })
  );
  const buf = new Uint8Array(1 + json.length);
  buf[0] = FRAME_WAVE;
  buf.set(json, 1);
  return buf;
}

export function decodeWaveHeader(data) {
  if (data.length < 2 || data[0] !== FRAME_WAVE) return null;
  return JSON.parse(new TextDecoder().decode(data.subarray(1)));
}

// Fixed-size bitmap covering the largest wave (WAVE_K symbols = 256 B).
// Shorter last waves just leave their tail bytes at 0 — the sender only
// reads bits below its own kLocal.
export const FRAME_WAVEBITMAP = 0x08;
export const WAVE_BITMAP_BYTES = Math.ceil(WAVE_K / 8); // 256

/** Receiver -> sender: bits set for LOCAL esi the wave has already fed. */
export function encodeWaveBitmap(wave, bits) {
  const buf = new Uint8Array(5 + WAVE_BITMAP_BYTES); // 1 type + 4 wave + bitmap
  const view = new DataView(buf.buffer);
  buf[0] = FRAME_WAVEBITMAP;
  view.setUint32(1, wave >>> 0, true);
  buf.set(bits.subarray(0, WAVE_BITMAP_BYTES), 5);
  return buf;
}

export function decodeWaveBitmap(data) {
  if (data.length < 5 + WAVE_BITMAP_BYTES || data[0] !== FRAME_WAVEBITMAP) {
    return null;
  }
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  return {
    wave: view.getUint32(1, true),
    bits: data.subarray(5, 5 + WAVE_BITMAP_BYTES),
  };
}

// Returns the frame type byte.
export function frameType(data) {
  return data[0];
}
