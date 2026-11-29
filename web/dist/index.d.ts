/**
 * Orbit-Transfer · TypeScript bindings for the WASM build of
 * `orbit-fountain` (rateless erasure codes with LDPC precoding).
 *
 * The package wraps the wasm-bindgen output produced by
 * `npm run build:wasm` (wasm-pack, `--target web`).
 *
 * @packageDocumentation
 */
import { type InitInput } from "../pkg/orbit_wasm";
/**
 * Initializes the WASM module. Idempotent: calling it multiple times is
 * free. When `module_or_path` is omitted, the wasm binary is fetched from
 * the same origin (for bundlers, resolve it via `?url` imports or place
 * `orbit_wasm_bg.wasm` next to the bundle).
 */
export declare function loadOrbit(module_or_path?: InitInput | Promise<InitInput>): Promise<void>;
/** Encoding half of a fountain transfer. */
export declare class OrbitEncoder {
    private readonly inner;
    /** Builds an encoder over `payload` with the given symbol size. */
    constructor(payload: Uint8Array, symbolSize: number);
    /** Number of source symbols the payload is split into. */
    get k(): number;
    /** Systematic phase length (K + S, S = LDPC precoding overhead). */
    get l(): number;
    get payloadLength(): number;
    get symbolSize(): number;
    /** XXH3 checksum of the payload (hex), used by the decoder for integrity. */
    get checksumHex(): string;
    /**
     * Produces the symbol with the given index. The encoder is truly
     * rateless: any `esi >= 0` is valid, so you can emit as many distinct
     * symbols as the link loss demands.
     */
    encodeSymbol(esi: number): Uint8Array;
}
/** Decoding half of a fountain transfer. */
export declare class OrbitDecoder {
    private readonly inner;
    /**
     * @param payloadLength size in bytes of the original payload
     * @param symbolSize symbol size used by the encoder
     * @param k number of source symbols
     * @param checksumHex XXH3 checksum as hex (from `OrbitEncoder.checksumHex`)
     */
    constructor(payloadLength: number, symbolSize: number, k: number, checksumHex: string);
    /**
     * Feeds a symbol into the decoder. Duplicates and out-of-order arrivals
     * are harmless (order never matters for a rateless decoder).
     * Returns `true` when the payload is fully decoded.
     */
    addSymbol(esi: number, data: Uint8Array): boolean;
    /** Number of distinct symbols fed so far. */
    get received(): number;
    get isComplete(): boolean;
    /** Reconstructed payload. Throws if incomplete or checksum mismatch. */
    reconstruct(): Uint8Array;
}
/** Options for {@link simulateTransfer}. */
export interface SimulateOptions {
    /** Symbol size in bytes (default 4096). */
    symbolSize?: number;
    /** Simulated packet-loss probability per symbol, 0..1 (default 0). */
    loss?: number;
}
/** Outcome of {@link simulateTransfer}. */
export interface SimulateResult {
    /** Symbols emitted by the sender. */
    sent: number;
    /** Symbols that actually reached the decoder. */
    fed: number;
    /** Symbols the decoder needed (K ≤ fed). */
    needed: number;
    /** Decoded payload (byte-identical to the input). */
    decoded: Uint8Array;
    /** Decoding overhead factor: fed / K. */
    overhead: number;
}
/**
 * Runs a complete end-to-end transfer in memory: encodes `payload`,
 * drops `loss`% of the symbols, decodes what remains and verifies the
 * checksum. This is the same math the native CLI runs over the network.
 */
export declare function simulateTransfer(payload: Uint8Array, options?: SimulateOptions): SimulateResult;
