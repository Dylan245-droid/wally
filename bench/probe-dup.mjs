// Probe: does Decoder.addSymbol tolerate REPEATED (duplicate) esi?
// The waved rescue-loop re-emits random esi in 0..k-1; in production the
// fed counter reached 10048 (= 2048 target + 8000 rescue) WITHOUT ever
// completing K=2048 distinct. If dup esi poisons the decoder state, that
// explains the never-completing wave.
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
const k = 12;
const payload = new Uint8Array(randomBytes(k * symbolSize));
const enc = new Fountain(payload, symbolSize);

// Case: each distinct esi fed TWICE (interleaved dups), exactly as the
// rescue loop does when it re-emits symbols the receiver already holds.
{
  const dec = new Decoder(k * symbolSize, symbolSize, k, enc.checksumHex());
  let complete = false;
  const order = [];
  for (let i = 0; i < k; i++) order.push(i, i); // every esi twice
  let feeds = 0;
  for (const esi of order) {
    feeds += 1;
    complete = dec.addSymbol(esi, enc.encodeSymbol(esi));
    if (complete) break;
  }
  let recOk = null;
  try {
    const out = dec.reconstruct();
    recOk = Buffer.compare(Buffer.from(out), Buffer.from(payload)) === 0;
  } catch (e) {
    recOk = "threw: " + (e?.message ?? e);
  }
  console.log(
    "dup esi (each x2): complete =", complete,
    "after", feeds, "feeds,",
    "distinct(received()) =", dec.received(),
    "reconstruct =", recOk
  );
}

// Case: dup-heavy stream, distinct only reached at the end (8 dups interspersed).
{
  const dec = new Decoder(k * symbolSize, symbolSize, k, enc.checksumHex());
  let complete = false;
  let feeds = 0;
  let dups = 0;
  for (let i = 0; !complete && i < k * 8; i++) {
    const esi = Math.floor(Math.random() * k); // rescue-style random esi
    feeds += 1;
    complete = dec.addSymbol(esi, enc.encodeSymbol(esi));
    if (dups < 3 && i > k) dups++; // no-op; loops until complete or 96 feeds
  }
  let recOk = null;
  try {
    const out = dec.reconstruct();
    recOk = Buffer.compare(Buffer.from(out), Buffer.from(payload)) === 0;
  } catch (e) {
    recOk = "threw: " + (e?.message ?? e);
  }
  console.log(
    "random rescue-style esi: complete =", complete,
    "after", feeds, "feeds,",
    "distinct =", dec.received(),
    "reconstruct =", recOk
  );
}
