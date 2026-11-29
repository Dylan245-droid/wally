// Probe: does Fountain (WASM) honor Uint8Array.subarray's byteOffset?
// If it encodes/checksums from the START of the underlying buffer instead of
// the view's offset, waved-mode slices would silently encode wrong bytes.
import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const webDir = join(__dirname, "..", "web");
const wasmBytes = readFileSync(join(webDir, "pkg", "orbit_wasm_bg.wasm"));
const { default: init, Fountain, Decoder } = await import(
  `file://${join(webDir, "pkg", "orbit_wasm.js").replace(/\\/g, "/")}`
);
await init({ module_or_path: wasmBytes });

const symbolSize = 4096;
const waveLen = 4 * symbolSize * 3; // 12 symbols of content, but a 12-sym "file"

const payload = new Uint8Array(randomBytes(waveLen * 2));
// watermark: first half zeros, second half a distinctive pattern
for (let i = 0; i < waveLen; i++) payload[waveLen + i] = 0xAB;

const slice = payload.subarray(waveLen, waveLen * 2); // the 0xAB half
console.log(
  "slice byteOffset =", slice.byteOffset,
  "len =", slice.length,
  "first byte =", slice[0].toString(16)
);

const enc = new Fountain(slice, symbolSize);
console.log("encoder k =", Number(enc.k()), "checksum =", enc.checksumHex());

const k = Number(enc.k());
const dec = new Decoder(slice.length, symbolSize, k, enc.checksumHex());
let complete = false;
for (let i = 0; !complete && i < k; i++) complete = dec.addSymbol(i, enc.encodeSymbol(i));
const out = dec.reconstruct();

// Find where the decoded bytes actually came from.
const matchesSlice = Buffer.compare(Buffer.from(out), Buffer.from(slice)) === 0;
const matchesHead = Buffer.compare(Buffer.from(out), Buffer.from(payload.subarray(0, waveLen))) === 0;
console.log(
  "dec complete =", complete,
  "out len =", out.length,
  "byteOffset honored (matches slice) =", matchesSlice,
  "encoded head instead =", matchesHead
);
console.log("out[0] =", out[0].toString(16), "(0xab would be correct)");
