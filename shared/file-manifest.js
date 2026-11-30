// Content identity for resumable transfers. This is not an authentication
// mechanism: the manifest must eventually be bound to the authenticated,
// encrypted transfer protocol.
export const MANIFEST_CHUNK_SIZE = 8 * 1024 * 1024;
const DOMAIN = new TextEncoder().encode('wally-file-manifest-v1\0');

const hex = bytes => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');

function checkAbort(signal) {
  if (signal?.aborted) throw new DOMException('File verification cancelled', 'AbortError');
}

async function digest(bytes) {
  return new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', bytes));
}

export async function hashBytes(bytes) {
  return hex(await digest(bytes));
}

export async function manifestRootFromHashes(size, chunkSize, hashes) {
  if (!Number.isSafeInteger(size) || size <= 0 || !Number.isSafeInteger(chunkSize) || chunkSize <= 0 || chunkSize > 64 * 1024 * 1024 ||
      !Array.isArray(hashes) || hashes.length !== Math.ceil(size / chunkSize) || hashes.length > 65536 ||
      hashes.some(hash => typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash))) throw new TypeError('Invalid file manifest');
  const header = new Uint8Array(DOMAIN.length + 16 + hashes.length * 32);
  header.set(DOMAIN);
  const view = new DataView(header.buffer);
  view.setBigUint64(DOMAIN.length, BigInt(size), false);
  view.setUint32(DOMAIN.length + 8, chunkSize, false);
  view.setUint32(DOMAIN.length + 12, hashes.length, false);
  hashes.forEach((hash, index) => {
    for (let i = 0; i < 32; i++) header[DOMAIN.length + 16 + index * 32 + i] = parseInt(hash.slice(i * 2, i * 2 + 2), 16);
  });
  return hex(await digest(header));
}

/** Computes a content identity without reading the entire file into memory. */
export async function createFileManifest(file, { chunkSize = MANIFEST_CHUNK_SIZE, signal, onProgress } = {}) {
  if (!(file instanceof Blob) || !Number.isSafeInteger(file.size) || file.size <= 0 ||
      !Number.isSafeInteger(chunkSize) || chunkSize <= 0 || chunkSize > 64 * 1024 * 1024) {
    throw new TypeError('Invalid file or chunk size');
  }
  const count = Math.ceil(file.size / chunkSize);
  // Bound the manifest allocation even if a caller supplies pathological options.
  if (count > 65536) throw new RangeError('Too many file chunks');
  const hashes = [];
  for (let index = 0; index < count; index++) {
    checkAbort(signal);
    const start = index * chunkSize;
    const part = await file.slice(start, Math.min(file.size, start + chunkSize)).arrayBuffer();
    checkAbort(signal);
    const hash = await digest(part);
    hashes.push(hex(hash));
    onProgress?.({ completedBytes: Math.min(file.size, start + chunkSize), totalBytes: file.size });
  }
  checkAbort(signal);
  return { version: 1, size: file.size, chunkSize, hashes, root: await manifestRootFromHashes(file.size, chunkSize, hashes) };
}

/** Check the source again immediately before using a chunk after a restart. */
export async function verifyFileChunk(file, manifest, index) {
  if (!(file instanceof Blob) || !manifest || manifest.version !== 1 || file.size !== manifest.size ||
      !Number.isSafeInteger(manifest.chunkSize) || manifest.chunkSize <= 0 ||
      !Array.isArray(manifest.hashes) || !Number.isSafeInteger(index) || index < 0 || index >= manifest.hashes.length ||
      manifest.hashes.length !== Math.ceil(file.size / manifest.chunkSize) ||
      !/^[0-9a-f]{64}$/.test(manifest.hashes[index])) return false;
  const offset = index * manifest.chunkSize;
  const bytes = await file.slice(offset, Math.min(file.size, offset + manifest.chunkSize)).arrayBuffer();
  return hex(await digest(bytes)) === manifest.hashes[index];
}
