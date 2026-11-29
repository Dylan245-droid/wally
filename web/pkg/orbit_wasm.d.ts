/* tslint:disable */
/* eslint-disable */

/**
 * Pure-JS-side decoding helper mirroring FountainDecoder, exposed so the
 * demo can implement "receiver" in the browser without network code.
 */
export class Decoder {
    free(): void;
    [Symbol.dispose](): void;
    addSymbol(esi: number, data: Uint8Array): boolean;
    isComplete(): boolean;
    constructor(payload_len: number, symbol_size: number, k: number, checksum_hex: string);
    received(): number;
    /**
     * Returns the reconstructed payload (throws if incomplete/checksum bad).
     */
    reconstruct(): Uint8Array;
}

/**
 * Encodes a payload into `count` fountain symbols (Uint8Arrays).
 * Returns [esi, data, ...] flattened for JS convenience.
 */
export class Fountain {
    free(): void;
    [Symbol.dispose](): void;
    /**
     * XXH3 checksum as hex string (u64 cannot cross wasm-bindgen cleanly).
     */
    checksumHex(): string;
    encodeSymbol(esi: number): Uint8Array;
    k(): number;
    l(): number;
    constructor(payload: Uint8Array, symbol_size: number);
    payloadLen(): number;
    symbolSize(): number;
}

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __wbg_decoder_free: (a: number, b: number) => void;
    readonly __wbg_fountain_free: (a: number, b: number) => void;
    readonly decoder_addSymbol: (a: number, b: number, c: number, d: number) => number;
    readonly decoder_isComplete: (a: number) => number;
    readonly decoder_new: (a: number, b: number, c: number, d: number, e: number) => number;
    readonly decoder_received: (a: number) => number;
    readonly decoder_reconstruct: (a: number) => [number, number, number];
    readonly fountain_checksumHex: (a: number) => [number, number];
    readonly fountain_encodeSymbol: (a: number, b: number) => any;
    readonly fountain_k: (a: number) => number;
    readonly fountain_l: (a: number) => number;
    readonly fountain_new: (a: number, b: number, c: number) => number;
    readonly fountain_payloadLen: (a: number) => number;
    readonly fountain_symbolSize: (a: number) => number;
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __wbindgen_malloc: (a: number, b: number) => number;
    readonly __wbindgen_realloc: (a: number, b: number, c: number, d: number) => number;
    readonly __externref_table_dealloc: (a: number) => void;
    readonly __wbindgen_free: (a: number, b: number, c: number) => void;
    readonly __wbindgen_start: () => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
 * Instantiates the given `module`, which can either be bytes or
 * a precompiled `WebAssembly.Module`.
 *
 * @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
 *
 * @returns {InitOutput}
 */
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
 * If `module_or_path` is {RequestInfo} or {URL}, makes a request and
 * for everything else, calls `WebAssembly.instantiate` directly.
 *
 * @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
 *
 * @returns {Promise<InitOutput>}
 */
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;
