/**
 * Orbit-Transfer · TypeScript bindings for the WASM build of
 * `orbit-fountain` (rateless erasure codes with LDPC precoding).
 *
 * The package wraps the wasm-bindgen output produced by
 * `npm run build:wasm` (wasm-pack, `--target web`).
 *
 * @packageDocumentation
 */
import init, { Decoder as WasmDecoder, Fountain as WasmFountain, } from "../pkg/orbit_wasm";
let ready = null;
/**
 * Initializes the WASM module. Idempotent: calling it multiple times is
 * free. When `module_or_path` is omitted, the wasm binary is fetched from
 * the same origin (for bundlers, resolve it via `?url` imports or place
 * `orbit_wasm_bg.wasm` next to the bundle).
 */
export function loadOrbit(module_or_path) {
    ready ?? (ready = (async () => {
        await init({ module_or_path });
    })());
    return ready;
}
/** Encoding half of a fountain transfer. */
export class OrbitEncoder {
    /** Builds an encoder over `payload` with the given symbol size. */
    constructor(payload, symbolSize) {
        this.inner = new WasmFountain(payload, symbolSize);
    }
    /** Number of source symbols the payload is split into. */
    get k() {
        return this.inner.k();
    }
    /** Systematic phase length (K + S, S = LDPC precoding overhead). */
    get l() {
        return this.inner.l();
    }
    get payloadLength() {
        return this.inner.payloadLen();
    }
    get symbolSize() {
        return this.inner.symbolSize();
    }
    /** XXH3 checksum of the payload (hex), used by the decoder for integrity. */
    get checksumHex() {
        return this.inner.checksumHex();
    }
    /**
     * Produces the symbol with the given index. The encoder is truly
     * rateless: any `esi >= 0` is valid, so you can emit as many distinct
     * symbols as the link loss demands.
     */
    encodeSymbol(esi) {
        return this.inner.encodeSymbol(esi).slice();
    }
}
/** Decoding half of a fountain transfer. */
export class OrbitDecoder {
    /**
     * @param payloadLength size in bytes of the original payload
     * @param symbolSize symbol size used by the encoder
     * @param k number of source symbols
     * @param checksumHex XXH3 checksum as hex (from `OrbitEncoder.checksumHex`)
     */
    constructor(payloadLength, symbolSize, k, checksumHex) {
        this.inner = new WasmDecoder(payloadLength, symbolSize, k, checksumHex);
    }
    /**
     * Feeds a symbol into the decoder. Duplicates and out-of-order arrivals
     * are harmless (order never matters for a rateless decoder).
     * Returns `true` when the payload is fully decoded.
     */
    addSymbol(esi, data) {
        return this.inner.addSymbol(esi, data);
    }
    /** Number of distinct symbols fed so far. */
    get received() {
        return this.inner.received();
    }
    get isComplete() {
        return this.inner.isComplete();
    }
    /** Reconstructed payload. Throws if incomplete or checksum mismatch. */
    reconstruct() {
        return this.inner.reconstruct().slice();
    }
}
/**
 * Runs a complete end-to-end transfer in memory: encodes `payload`,
 * drops `loss`% of the symbols, decodes what remains and verifies the
 * checksum. This is the same math the native CLI runs over the network.
 */
export function simulateTransfer(payload, options = {}) {
    const symbolSize = options.symbolSize ?? 4096;
    const loss = options.loss ?? 0;
    const encoder = new OrbitEncoder(payload, symbolSize);
    const k = encoder.k;
    const decoder = new OrbitDecoder(encoder.payloadLength, encoder.symbolSize, k, encoder.checksumHex);
    let sent = 0;
    let esi = 0;
    let complete = false;
    // LDPC precoding needs L = K + S symbols in the worst case; emit enough
    // to survive the loss rate with high probability.
    const budget = Math.ceil(encoder.l * (1 + loss * 1.5)) + 10;
    while (esi < budget && !complete) {
        if (Math.random() >= loss) {
            sent += 1;
            const data = encoder.encodeSymbol(esi);
            complete = decoder.addSymbol(esi, data);
        }
        esi += 1;
    }
    return {
        sent,
        fed: decoder.received,
        needed: k,
        decoded: decoder.reconstruct(),
        overhead: decoder.received / k,
    };
}
