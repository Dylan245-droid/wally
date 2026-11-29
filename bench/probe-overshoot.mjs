// Probe: Decoder.addSymbol with esi >= k (waves rescue loop emits overshoot
// esi on the LAST wave). If the decoder accepts out-of-range esi silently,
// reconstruct can produce corrupted bytes with a checksum mismatch.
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

// Case 1: exactly k symbols (baseline).
{
  const dec = new Decoder(k * symbolSize, symbolSize, k, enc.checksumHex());
  let done = false;
  for (let i = 0; !done && i < k; i++) done = dec.addSymbol(i, enc.encodeSymbol(i));
  const out = dec.reconstruct();
  const eq = Buffer.compare(Buffer.from(out), Buffer.from(payload)) === 0;
  console.log("baseline (esi < k)          :", done, "byte-equal =", eq);
}

// Case 2: feed k symbols, some of them with esi >= k.
{
  const dec = new Decoder(k * symbolSize, symbolSize, k, enc.checksumHex());
  let done = false;
  const order = [0, 1, 2, 13, 3, 14, 4, 5, 20, 6, 7, 8, 15, 9, 21, 10, 11, 12];
  try {
    for (const esi of order) {
      if (done) break;
      done = dec.addSymbol(esi, enc.encodeSymbol(Math.min(esi, k - 1)));
    }
    const out = dec.reconstruct();
    const eq = Buffer.compare(Buffer.from(out), Buffer.from(payload)) === 0;
    console.log("with esi >= k in stream    :", done, "byte-equal =", eq);
  } catch (e) {
    console.log("with esi >= k in stream    : THREW", e?.message ?? e);
  }
}
