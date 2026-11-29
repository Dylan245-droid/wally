// Probe: how does the orbit WASM Decoder treat the checksum argument?
//   node bench/probe-checksum.mjs
import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const webDir = join(__dirname, "..", "web");
const wasmBytes = readFileSync(join(webDir, "pkg", "orbit_wasm_bg.wasm"));
const wasmModule = await import(
  `file://${join(webDir, "pkg", "orbit_wasm.js").replace(/\\/g, "/")}`
);
const { default: init, Fountain, Decoder } = wasmModule;
await init({ module_or_path: wasmBytes });

const symbolSize = 4096;
const payloadLen = symbolSize * 64; // small wave: K=64
const payload = new Uint8Array(randomBytes(payloadLen));

const enc = new Fountain(payload, symbolSize);
const k = Number(enc.k());
const realChecksum = enc.checksumHex();
console.log("k =", k, "| real checksum =", realChecksum.slice(0, 16) + "…");

function tryCase(label, checksumArg, feedCount) {
  try {
    const dec = new Decoder(payloadLen, symbolSize, k, checksumArg);
    let complete = false;
    let fed = 0;
    while (!complete && fed < feedCount) {
      complete = dec.addSymbol(fed, enc.encodeSymbol(fed));
      fed += 1;
    }
    let recOk = null;
    try {
      const out = dec.reconstruct();
      recOk = Buffer.compare(Buffer.from(out), Buffer.from(payload)) === 0;
    } catch (e) {
      recOk = "reconstruct threw: " + e.message;
    }
    console.log(
      `${label}: complete=${complete} fed=${fed} reconstruct=${JSON.stringify(recOk)}`
    );
  } catch (e) {
    console.log(`${label}: CONSTRUCTOR/API threw: ${e.message}`);
  }
}

tryCase("real checksum, K syms   ", realChecksum, k);
tryCase("wrong checksum, K syms  ", "ab".repeat(32), k);
tryCase("empty checksum, K syms  ", "", k);
tryCase("word checksum, K syms   ", "nodigest", k);
tryCase("no arg (undefined)      ", undefined, k);

// --- Sequence probe: a SECOND Decoder after the first completes+reconstructs,
// (the waved-mode shape: per-wave Decoder instances in one WASM module).
console.log("\n--- sequence: decoder #1 completes & reconstructs, then #2 ---");
try {
  const dec1 = new Decoder(payloadLen, symbolSize, k, enc.checksumHex());
  let c = false;
  for (let i = 0; !c && i < k; i++) c = dec1.addSymbol(i, enc.encodeSymbol(i));
  console.log("dec1 complete =", c);
  const out1 = dec1.reconstruct();
  console.log("dec1 reconstruct OK, bytes =", out1.length);

  // second decoder, same geometry
  const dec2 = new Decoder(payloadLen, symbolSize, k, enc.checksumHex());
  c = false;
  try {
    for (let i = 0; !c && i < k; i++) c = dec2.addSymbol(i, enc.encodeSymbol(i));
    const out2 = dec2.reconstruct();
    const eq = Buffer.compare(Buffer.from(out2), Buffer.from(payload)) === 0;
    console.log("dec2 (same geometry) reconstruct OK, byte-equal =", eq);
  } catch (e) {
    console.log("dec2 (same geometry) THREW:", e?.message ?? e);
  }

  // third: different k/len, like a final short wave
  try {
    const smallLen = symbolSize * 32;
    const sc = new Fountain(payload.subarray(0, smallLen), symbolSize);
    const dec3 = new Decoder(smallLen, symbolSize, 32, sc.checksumHex());
    c = false;
    for (let i = 0; !c && i < 32; i++) c = dec3.addSymbol(i, sc.encodeSymbol(i));
    const out3 = dec3.reconstruct();
    const eq = Buffer.compare(Buffer.from(out3), Buffer.from(payload.subarray(0,smallLen))) === 0;
    console.log("dec3 (k=32 wave) reconstruct OK, byte-equal =", eq);
  } catch (e) {
    console.log("dec3 THREW:", e?.message ?? e);
  }
} catch (e) {
  console.log("sequence probe exploded:", e?.message ?? e);
}
