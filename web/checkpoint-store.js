// Durable local checkpoints for resumable transfers. Data is encrypted at rest
// with an origin-bound, non-extractable AES-GCM key. This does not protect
// against malicious code running in the same origin or a compromised device.
import { hashBytes, manifestRootFromHashes } from '../shared/file-manifest.js';

const DB_NAME = 'wally-checkpoints-v1';
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const validId = id => typeof id === 'string' && /^[0-9a-f]{32}$/.test(id);

function request(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function finished(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = tx.onerror = () => reject(tx.error ?? new Error('Checkpoint transaction failed'));
  });
}

function openDatabase(name) {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(name, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      db.createObjectStore('keys');
      db.createObjectStore('sessions');
      db.createObjectStore('waves');
    };
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error('Checkpoint database upgrade blocked'));
    req.onsuccess = () => resolve(req.result);
  });
}

function aad(id, kind, index = null) {
  return encoder.encode(JSON.stringify(['wally-checkpoint-v1', id, kind, index]));
}

export class CheckpointStore {
  static async open(name = DB_NAME) {
    const db = await openDatabase(name);
    // Generate outside the transaction; the read/write transaction chooses one
    // key atomically even when two tabs open the database at the same time.
    const candidate = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    const tx = db.transaction('keys', 'readwrite', { durability: 'strict' });
    const done = finished(tx);
    const store = tx.objectStore('keys');
    const key = await request(store.get('storage-key'));
    if (!key) store.add(candidate, 'storage-key');
    await done;
    return new CheckpointStore(db, key ?? candidate, name);
  }

  constructor(db, key, name = DB_NAME) { this.db = db; this.key = key; this.name = name; }

  async ensureCapacity(requiredBytes) {
    if (!Number.isSafeInteger(requiredBytes) || requiredBytes < 0) throw new TypeError('Invalid required storage');
    if (!globalThis.navigator?.storage?.estimate) return;
    const { quota, usage } = await navigator.storage.estimate();
    if (Number.isFinite(quota) && Number.isFinite(usage) && quota - usage < requiredBytes) {
      throw new Error('Insufficient browser storage for this transfer');
    }
  }

  async seal(id, kind, index, bytes) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad(id, kind, index) }, this.key, bytes);
    return { iv, ciphertext };
  }

  async unseal(id, kind, index, record) {
    return new Uint8Array(await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: record.iv, additionalData: aad(id, kind, index) }, this.key, record.ciphertext));
  }

  async saveSession(id, value) {
    if (!validId(id)) throw new TypeError('Invalid transfer ID');
    const record = await this.seal(id, 'session', null, encoder.encode(JSON.stringify(value)));
    const tx = this.db.transaction('sessions', 'readwrite', { durability: 'strict' });
    const done = finished(tx);
    tx.objectStore('sessions').put(record, id);
    await done;
  }

  async loadSession(id) {
    if (!validId(id)) throw new TypeError('Invalid transfer ID');
    const tx = this.db.transaction('sessions', 'readonly');
    const done = finished(tx);
    const record = await request(tx.objectStore('sessions').get(id));
    await done;
    return record ? JSON.parse(decoder.decode(await this.unseal(id, 'session', null, record))) : null;
  }

  async listSessions() {
    const tx = this.db.transaction('sessions', 'readonly');
    const done = finished(tx);
    const ids = await request(tx.objectStore('sessions').getAllKeys());
    await done;
    const sessions = [];
    for (const id of ids) sessions.push({ id, value: await this.loadSession(id) });
    return sessions;
  }

  async saveWave(id, index, bytes) {
    if (!validId(id) || !Number.isSafeInteger(index) || index < 0 || !(bytes instanceof Uint8Array)) {
      throw new TypeError('Invalid wave checkpoint');
    }
    const record = await this.seal(id, 'wave', index, bytes);
    const tx = this.db.transaction('waves', 'readwrite', { durability: 'strict' });
    const done = finished(tx);
    tx.objectStore('waves').put(record, [id, index]);
    await done; // Acknowledge only after the transaction commits.
  }

  async loadWave(id, index) {
    if (!validId(id) || !Number.isSafeInteger(index) || index < 0) throw new TypeError('Invalid wave checkpoint');
    const tx = this.db.transaction('waves', 'readonly');
    const done = finished(tx);
    const record = await request(tx.objectStore('waves').get([id, index]));
    await done;
    return record ? this.unseal(id, 'wave', index, record) : null;
  }

  async listWaves(id) {
    if (!validId(id)) throw new TypeError('Invalid transfer ID');
    const tx = this.db.transaction('waves', 'readonly');
    const done = finished(tx);
    const range = IDBKeyRange.bound([id, 0], [id, Number.MAX_SAFE_INTEGER]);
    const keys = await request(tx.objectStore('waves').getAllKeys(range));
    await done;
    return keys.map(key => key[1]);
  }

  async saveCompletedFile(id, handle) {
    const session = await this.loadSession(id);
    const meta = session?.meta;
    if (!session?.complete || session.role !== 'receiver' || !meta?.resumable ||
        !Number.isSafeInteger(meta.totalWaves) || meta.totalWaves <= 0 ||
        !Number.isSafeInteger(meta.waveLen) || meta.waveLen <= 0 ||
        meta.totalWaves !== Math.ceil(meta.payloadLength / meta.waveLen)) throw new Error('Received file is not complete');
    const output = await handle.createWritable();
    try {
      const hashes = [];
      for (let index = 0; index < meta.totalWaves; index++) {
        const bytes = await this.loadWave(id, index);
        const expected = Math.min(meta.waveLen, meta.payloadLength - index * meta.waveLen);
        if (!bytes || bytes.length !== expected) throw new Error(`Stored wave ${index + 1} is missing or corrupted`);
        hashes.push(await hashBytes(bytes));
        await output.write(bytes);
      }
      if (await manifestRootFromHashes(meta.payloadLength, meta.waveLen, hashes) !== meta.manifestRoot) throw new Error('Stored file manifest does not match');
      await output.close();
    } catch (error) {
      try { await output.abort(); } catch {}
      throw error;
    }
  }

  async removeTransfer(id) {
    if (!validId(id)) throw new TypeError('Invalid transfer ID');
    const tx = this.db.transaction(['sessions', 'waves'], 'readwrite', { durability: 'strict' });
    const done = finished(tx);
    tx.objectStore('sessions').delete(id);
    const range = IDBKeyRange.bound([id, 0], [id, Number.MAX_SAFE_INTEGER]);
    tx.objectStore('waves').delete(range);
    await done;
  }

  close() { this.db.close(); }
}
