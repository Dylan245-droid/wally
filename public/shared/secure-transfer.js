// Experimental authenticated datagrams: a 256-bit link capability authenticates
// ephemeral X25519 keys. HKDF-SHA-256 derives directional AES-GCM keys from the
// capability and ephemeral shared secret. Each browser run uses a fresh epoch
// and key pair; per-key sequence numbers are never reused. This protocol has
// not received an independent security review. Anyone with the link can join.
export const FRAME_SECURE = 0x0f;
const FRAME_PRESENCE = 0x10;
export const SECURE_DATAGRAM_SIZE = 1200;
const HEADER_SIZE = 89; // type, transfer id, sender epoch, target epoch, sequence, X25519 public key
const PLAINTEXT_SIZE = SECURE_DATAGRAM_SIZE - HEADER_SIZE - 16;
export const SECURE_FRAME_MAX = PLAINTEXT_SIZE - 2;
export const SECURE_FRAGMENT_PAYLOAD = SECURE_FRAME_MAX - 13;
const ZERO = new Uint8Array(16);
const text = new TextEncoder();

const toHex = bytes => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
function fromHex(value, length) {
  if (typeof value !== 'string' || !new RegExp(`^[0-9a-f]{${length * 2}}$`).test(value)) throw new TypeError('Invalid transfer secret or identifier');
  return Uint8Array.from({ length }, (_, i) => parseInt(value.slice(i * 2, i * 2 + 2), 16));
}
const equal = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);

export function newTransferSecret() { return toHex(crypto.getRandomValues(new Uint8Array(32))); }

export async function transferFingerprint(id, secret) {
  const bytes = new Uint8Array([...text.encode('wally-fingerprint-v1\0'), ...fromHex(id, 16), ...fromHex(secret, 32)]);
  return toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))).slice(0, 20).match(/.{4}/g).join('-');
}

export class SecureTransfer {
  static async create({ id, secret, role }) {
    if (role !== 'sender' && role !== 'receiver') throw new TypeError('Invalid transfer role');
    const idBytes = fromHex(id, 16);
    const capability = fromHex(secret, 32);
    const keyPair = await crypto.subtle.generateKey({ name: 'X25519' }, false, ['deriveBits']);
    const publicKey = new Uint8Array(await crypto.subtle.exportKey('raw', keyPair.publicKey));
    return new SecureTransfer(id, idBytes, capability, role, keyPair.privateKey, publicKey);
  }

  constructor(id, idBytes, capability, role, privateKey, publicKey) {
    this.id = id; this.idBytes = idBytes; this.capability = capability; this.role = role;
    this.privateKey = privateKey; this.publicKey = publicKey;
    this.epoch = crypto.getRandomValues(new Uint8Array(16));
    this.peer = null; this.peerPublicKey = null; this.counter = 0n;
    this.remoteKeys = new Map(); this.localKeys = new Map(); this.replay = new Map();
  }

  async keyFor(role, epoch, peerEpoch, remotePublicKey, presence) {
    let material = this.capability.slice();
    let publicKeys = new Uint8Array(0);
    if (!presence) {
      const remote = await crypto.subtle.importKey('raw', remotePublicKey, { name: 'X25519' }, false, []);
      const dh = new Uint8Array(await crypto.subtle.deriveBits({ name: 'X25519', public: remote }, this.privateKey, 256));
      const combined = new Uint8Array(material.length + dh.length); combined.set(material); combined.set(dh, material.length);
      material.fill(0); dh.fill(0); material = combined;
      const keys = [this.publicKey, remotePublicKey].sort((a, b) => toHex(a) < toHex(b) ? -1 : toHex(a) > toHex(b) ? 1 : 0);
      publicKeys = new Uint8Array(64); publicKeys.set(keys[0]); publicKeys.set(keys[1], 32);
    }
    const master = await crypto.subtle.importKey('raw', material, 'HKDF', false, ['deriveKey']);
    material.fill(0);
    const prefix = text.encode(`wally-secure-datagram-v2\0${presence ? 'presence' : role}\0`);
    const info = new Uint8Array(prefix.length + 32 + publicKeys.length);
    info.set(prefix); info.set(epoch, prefix.length); info.set(peerEpoch, prefix.length + 16); info.set(publicKeys, prefix.length + 32);
    return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: this.idBytes, info }, master,
      { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  }

  adoptPeer(epoch, publicKey) {
    if (!(epoch instanceof Uint8Array) || epoch.length !== 16 || !(publicKey instanceof Uint8Array) || publicKey.length !== 32) throw new TypeError('Invalid peer identity');
    this.peer = epoch.slice(); this.peerPublicKey = publicKey.slice();
  }
  isPeer(epoch, publicKey) { return this.peer !== null && equal(this.peer, epoch) && equal(this.peerPublicKey, publicKey); }

  async seal(frame) {
    if (!(frame instanceof Uint8Array) || frame.length === 0 || frame.length > SECURE_FRAME_MAX) throw new RangeError('Invalid secure frame size');
    const presence = this.role === 'receiver' && frame.length === 1 && frame[0] === 0x03;
    if (!this.peer && !presence) throw new Error('Secure peer is not ready');
    if (this.counter > 0xffffffffffffffffn) throw new Error('Secure sequence exhausted');
    const sequence = this.counter++;
    const peerEpoch = presence ? ZERO : this.peer;
    const header = new Uint8Array(HEADER_SIZE);
    header[0] = presence ? FRAME_PRESENCE : FRAME_SECURE;
    header.set(this.idBytes, 1); header.set(this.epoch, 17); header.set(peerEpoch, 33);
    new DataView(header.buffer).setBigUint64(49, sequence, false); header.set(this.publicKey, 57);
    const cacheKey = `${presence}:${toHex(peerEpoch)}:${presence ? '' : toHex(this.peerPublicKey)}`;
    let key = this.localKeys.get(cacheKey);
    if (!key) { key = await this.keyFor(this.role, this.epoch, peerEpoch, this.peerPublicKey, presence); this.localKeys.set(cacheKey, key); }
    if (this.localKeys.size > 16) this.localKeys.delete(this.localKeys.keys().next().value);
    const iv = new Uint8Array(12); new DataView(iv.buffer).setBigUint64(4, sequence, false);
    const plain = crypto.getRandomValues(new Uint8Array(PLAINTEXT_SIZE));
    new DataView(plain.buffer).setUint16(0, frame.length, false); plain.set(frame, 2);
    const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: header, tagLength: 128 }, key, plain));
    const out = new Uint8Array(SECURE_DATAGRAM_SIZE); out.set(header); out.set(cipher, HEADER_SIZE); return out;
  }

  async open(data) {
    if (!(data instanceof Uint8Array) || data.length !== SECURE_DATAGRAM_SIZE ||
        (data[0] !== FRAME_SECURE && data[0] !== FRAME_PRESENCE) || !equal(data.subarray(1, 17), this.idBytes)) return null;
    const presence = data[0] === FRAME_PRESENCE;
    if (presence && this.role !== 'sender') return null;
    const epoch = data.slice(17, 33), peerEpoch = data.slice(33, 49), publicKey = data.slice(57, 89);
    if (presence ? !equal(peerEpoch, ZERO) : !equal(peerEpoch, this.epoch)) return null;
    const sequence = new DataView(data.buffer, data.byteOffset, data.byteLength).getBigUint64(49, false);
    const epochId = `${toHex(epoch)}:${toHex(publicKey)}:${presence}`;
    const previous = this.replay.get(epochId);
    if (previous && (previous.seen.has(sequence) || sequence + 8192n < previous.highest)) return null;
    // Never evict replay state while this session is alive: doing so would
    // make old authenticated packets acceptable again. Fail closed instead.
    if (!previous && this.replay.size >= 128) return null;
    const remoteRole = this.role === 'sender' ? 'receiver' : 'sender';
    let key = this.remoteKeys.get(epochId);
    try { if (!key) key = await this.keyFor(remoteRole, epoch, peerEpoch, publicKey, presence); }
    catch { return null; }
    const iv = new Uint8Array(12); new DataView(iv.buffer).setBigUint64(4, sequence, false);
    let plain;
    try { plain = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: data.subarray(0, HEADER_SIZE), tagLength: 128 }, key, data.subarray(HEADER_SIZE))); }
    catch { return null; }
    const length = new DataView(plain.buffer, plain.byteOffset, plain.byteLength).getUint16(0, false);
    if (!length || length > SECURE_FRAME_MAX) return null;
    const frame = plain.slice(2, 2 + length);
    if (presence && !(frame.length === 1 && frame[0] === 0x03)) return null;
    const existing = this.replay.get(epochId);
    if (!existing && this.replay.size >= 128) return null;
    const state = existing ?? { highest: sequence, seen: new Set() };
    if (state.seen.has(sequence) || sequence + 8192n < state.highest) return null;
    if (sequence > state.highest) state.highest = sequence;
    state.seen.add(sequence);
    if (state.seen.size > 16384) for (const n of state.seen) if (n + 8192n < state.highest) state.seen.delete(n);
    this.replay.set(epochId, state); this.remoteKeys.set(epochId, key);
    return { frame, epoch, publicKey };
  }
}
