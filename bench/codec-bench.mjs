// WAllY codec microbench — measures the orbit fountain WASM codec with zero noise:
//
//   node bench/codec-bench.mjs          (quick sweep, ~2-4 min)
//   node bench/codec-bench.mjs --full   (deep sweep for the paper, tens of minutes)
//
// Sweeps symbolSize x K x loss and reports, per point:
//   - overhead      distinct symbols needed to decode / K      (wire-byte multiplier)
//   - encode MB/s   symbol production throughput
//   - decode MB/s   addSymbol feed throughput
//   - reconstruct   final Gaussian-elimination solve time (ms)
//
// Everything is byte-verified (Buffer.compare against the original payload),
// so a "pass" here is a checksum-verified reconstruction.
//
// Results land in bench/results/*.csv (paper-ready) and the console table.

import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const webDir = join(__dirname, "..", "web");
const full = process.argv.includes("--full");

// --- Load WASM exactly like tests/datagram.test.mjs ---
const wasmBytes = readFileSync(join(webDir, "pkg", "orbit_wasm_bg.wasm"));
const wasmModule = await import(
  `file://${join(webDir, "pkg", "orbit_wasm.js").replace(/\\/g, "/")}`
);
const { default: init, Fountain, Decoder } = wasmModule;
await init({ module_or_path: wasmBytes });

// Framing constants for wire-byte accounting (what a dategram chain really costs).
const framesModule = await import(
  `file://${join(__dirname, "..", "shared", "frames.js").replace(/\\/g, "/")}`
);
const { FRAGMENT_HEADER_SIZE, FRAGMENT_MAX_PAYLOAD } = framesModule;

// --- Sweep grids ---
// quick: the operating points we care about this week.
// full : paper-grade sweep (add sizes/Ks).
const SYMBOL_SIZES = full
  ? [4096, 8192, 16384, 32768, 65536]
  : [4096, 16384, 65536];
const K_LIST = full ? [512, 1024, 2048, 4096, 8192] : [512, 2048, 4096];
const LOSSES = full ? [0, 0.05, 0.15, 0.3] : [0, 0.15];

const rows = []; // {symbolSize,K,loss,payloadLength,overhead,encodeMBps,decodeMBps,reconstructMs,totalMs,verified}
const tStart = performance.now();

/** One (symbolSize, K, loss) point. Encodes + feeds + solves + byte-verifies. */
function benchPoint(symbolSize, kTarget, loss) {
  const payloadLength = symbolSize * kTarget;

  // Random payload (crypto-quality, chunked to stay inside getRandomValues-less API)
  const fillT0 = performance.now();
  const payload = new Uint8Array(randomBytes(payloadLength));
  const fillMs = performance.now() - fillT0;

  const runT0 = performance.now();
  let constructT0 = performance.now();
  const encoder = new Fountain(payload, symbolSize);
  const k = Number(encoder.k());
  const checksum = encoder.checksumHex();
  const constructMs = performance.now() - constructT0;
  if (k !== kTarget) {
    console.log(`  ! codec returned K=${k} (target ${kTarget}) — using codec K`);
    kTarget = k;
  }

  const decoder = new Decoder(
    payloadLength,
    symbolSize,
    k,
    checksum
  );

  let encodeMs = 0;
  let decodeMs = 0;
  let fed = 0;
  let wireBytes = 0; // every encoded symbol's fragment bytes, incl. dropped ones
  let esi = 0;
  let complete = false;

  // Fragment count for this symbol size.
  const nseq = Math.ceil(symbolSize / FRAGMENT_MAX_PAYLOAD);
  const wirePerSym = symbolSize + FRAGMENT_HEADER_SIZE * nseq;

  // Encode lazily and interleave: we time encode and decode separately.
  // With loss, we simply skip feeding some symbols and keep drawing NEW ones
  // (exactly what the rateless design promises: any distinct symbols work).
  while (!complete) {
    let a = performance.now();
    const sym = encoder.encodeSymbol(esi);
    let b = performance.now();
    encodeMs += b - a;
    wireBytes += wirePerSym;
    if (loss > 0 && Math.random() < loss) {
      esi += 1;
      continue;
    }
    a = performance.now();
    complete = decoder.addSymbol(esi, sym);
    b = performance.now();
    decodeMs += b - a;
    fed += 1;
    esi += 1;

    if (esi > kTarget * 16) {
      // defensive: codec is unlikely to need 17*K distinct symbols; abort this point
      console.log(
        `  ! gave up at esi=${esi} (K=${kTarget}, loss=${loss})`
      );
      break;
    }
  }

  let reconstructMs = 0;
  let verifyMs = 0;
  let verified = false;
  try {
    const a = performance.now();
    const out2 = decoder.reconstruct();
    const b = performance.now();
    reconstructMs = b - a;
    const c = performance.now();
    verified = Buffer.compare(Buffer.from(out2), Buffer.from(payload)) === 0;
    verifyMs = performance.now() - c;
  } catch {
    verified = false;
  }

  const totalMs = performance.now() - runT0;
  const overhead = fed / kTarget;
  const row = {
    symbolSize,
    K: kTarget,
    loss,
    payloadLength,
    overhead: Math.round(overhead * 1000) / 1000,
    fedSymbols: fed,
    wireOverhead: Math.round((wireBytes / payloadLength) * 1000) / 1000,
    fillMs: Math.round(fillMs),
    constructMs: Math.round(constructMs),
    encodeMBps: (payloadLength / 1048576) / (encodeMs / 1000),
    decodeMBps: (payloadLength / 1048576) / (decodeMs / 1000),
    reconstructMs: Math.round(reconstructMs),
    verifyMs: Math.round(verifyMs),
    effectiveMBps: (payloadLength / 1048576) / (totalMs / 1000),
    totalMs: Math.round(totalMs),
    wireMB: Math.round(wireBytes / 1048576),
    verified,
  };

  console.log(
    `S=${symbolSize} K=${kTarget} loss=${String(Math.round(loss * 100)).padStart(2)}% | ` +
      `symOv x${row.overhead.toFixed(3)} wireOv x${row.wireOverhead.toFixed(3)} (${fed} syms) | ` +
      `enc ${row.encodeMBps.toFixed(0)} MB/s | dec ${row.decodeMBps.toFixed(0)} MB/s | ` +
      `recon ${row.reconstructMs} ms | eff ${row.effectiveMBps.toFixed(0)} MB/s | ` +
      `fill ${Math.round(fillMs)} ms constr ${row.constructMs} ms | total ${(totalMs / 1000).toFixed(1)} s | ` +
      `${verified ? "BYTES OK" : "BYTE MISMATCH!!"}`
  );
  return row;
}

// Drop the big buffer between runs so GC can reclaim.
function flushPoint(symbolSize, kTarget, loss) {
  const r = benchPoint(symbolSize, kTarget, loss);
  rows.push(r);
  return r;
}

console.log(`WAllY codec bench — ${full ? "FULL" : "quick"} sweep`);
console.log(
  `grid: symbolSize ∈ {${SYMBOL_SIZES.join(", ")}}, K ∈ {${K_LIST.join(
    ", "
  )}}, loss ∈ {${LOSSES.map((l) => Math.round(l * 100) + "%").join(", ")}}\n`
);

for (const symbolSize of SYMBOL_SIZES) {
  for (const kTarget of K_LIST) {
    for (const loss of LOSSES) {
      try {
        flushPoint(symbolSize, kTarget, loss);
      } catch (e) {
        console.log(
          `  ! FAIL S=${symbolSize} K=${kTarget} loss=${loss}: ${e?.message ?? e}`
        );
      }
    }
  }
}

// --- CSV out ---
mkdirSync(join(__dirname, "results"), { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const csvPath = join(__dirname, "results", `codec-bench-${stamp}.csv`);
const header = Object.keys(rows[0] ?? { empty: "" }).join(",");
const csv = [header, ...rows.map((r) => Object.values(r).join(","))].join("\n");
writeFileSync(csvPath, csv + "\n");

console.log(`\n${rows.length} points → ${csvPath}`);
console.log(
  `bench wall time: ${((performance.now() - tStart) / 1000).toFixed(1)} s`
);
