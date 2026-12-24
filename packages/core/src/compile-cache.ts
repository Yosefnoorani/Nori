import type { WasmExport } from "./wasm.js";

export interface FunctionCacheEntry {
  hash: string;
  line: number;
  nrbPayload: Uint8Array;
  nrbHashBytes: Uint8Array;
  nrbHashHex: string;
  wasmReady: boolean;
  wasmCode: Uint8Array | null;
  wasmExport: WasmExport | null;
}

export interface FunctionBinaryCache {
  functions: Map<string, FunctionCacheEntry>;
}
