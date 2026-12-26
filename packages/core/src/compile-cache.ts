import type { Diagnostic } from "./diagnostics.js";
import type { WasmExport } from "./wasm.js";

export interface FunctionCacheEntry {
  hash: string;
  line: number;
  source?: string;
  vrbPayload: Uint8Array;
  vrbHashBytes: Uint8Array;
  vrbHashHex: string;
  wasmReady: boolean;
  wasmCode: Uint8Array | null;
  wasmExport: WasmExport | null;
  wasmIndexKey?: string;
  wasmSkipReason?: string | null;
}

export interface VerifyFnCacheEntry {
  fingerprint: string;
  hash: string;
  line: number;
  diagnostics: Diagnostic[];
}

export interface FunctionBinaryCache {
  functions: Map<string, FunctionCacheEntry>;
  interfaceFingerprint?: string;
  interfaceSerial?: string;
  verifyFunctions?: Map<string, VerifyFnCacheEntry>;
  wasmIndexKey?: string;
  wasmSkipped?: Record<string, string>;
  wasmSkipKey?: string;
  wasmPrefix?: Uint8Array;
  wasmPrefixKey?: string;
}

export function verifyCacheKey(name: string, line: number): string {
  return `${name}\0${line}`;
}

export function cloneDiagnostics(diagnostics: Diagnostic[]): Diagnostic[] {
  return diagnostics.map((d) => {
    const next: Diagnostic = { ...d };
    if (d.span) next.span = { ...d.span };
    if (d.fix) next.fix = { ...d.fix };
    return next;
  });
}
