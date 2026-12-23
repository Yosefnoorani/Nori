import type { FnNode, ModuleAst } from "./ast.js";
import { parse } from "./parser.js";
import { verifyModule, checkSource } from "./verifier.js";
import { decodeNrb, encodeNrb, type FunctionHash } from "./nrb.js";
import { emitWasm, type WasmModule } from "./wasm.js";
import { sha256Hex } from "./sha256.js";
import type { CheckResult } from "./diagnostics.js";

export interface CompileCache {
  functions: Map<string, { hash: string; payloadNote: string }>;
  lastSource?: string;
  lastResult?: CompileResult;
}

export interface CompileResult {
  ok: boolean;
  check: CheckResult;
  ast: ModuleAst | null;
  nrb: Uint8Array | null;
  hashes: FunctionHash[];
  wasm: WasmModule | null;
  reused: string[];
  rebuilt: string[];
  elapsedMs: number;
}

export function createCache(): CompileCache {
  return { functions: new Map() };
}

export function compileSource(source: string, cache?: CompileCache): CompileResult {
  const t0 = nowMs();
  if (cache?.lastSource === source && cache.lastResult) {
    const reused = [...cache.functions.keys()];
    return { ...cache.lastResult, reused, rebuilt: [], elapsedMs: nowMs() - t0 };
  }
  const parsed = parse(source);
  if (!parsed.ast || parsed.diagnostics.length) {
    return {
      ok: false,
      check: { status: "error", diagnostics: parsed.diagnostics },
      ast: parsed.ast,
      nrb: null,
      hashes: [],
      wasm: null,
      reused: [],
      rebuilt: [],
      elapsedMs: nowMs() - t0,
    };
  }
  const check = verifyModule(parsed.ast);
  const reused: string[] = [];
  const rebuilt: string[] = [];
  if (cache) {
    for (const d of parsed.ast.decls) {
      if (d.kind !== "fn") continue;
      const hash = sha256Hex(d.source);
      const prev = cache.functions.get(d.name);
      if (prev && prev.hash === hash) reused.push(d.name);
      else {
        rebuilt.push(d.name);
        cache.functions.set(d.name, { hash, payloadNote: d.name });
      }
    }
  } else {
    for (const d of parsed.ast.decls) if (d.kind === "fn") rebuilt.push(d.name);
  }

  const nrb = encodeNrb(parsed.ast);
  const wasm = emitWasm(parsed.ast);
  const result: CompileResult = {
    ok: check.status === "ok",
    check,
    ast: parsed.ast,
    nrb: nrb.bytes,
    hashes: nrb.hashes,
    wasm,
    reused,
    rebuilt,
    elapsedMs: nowMs() - t0,
  };
  if (cache) {
    cache.lastSource = source;
    cache.lastResult = result;
  }
  return result;
}

export function incrementalRecompile(source: string, cache: CompileCache): CompileResult {
  return compileSource(source, cache);
}

export function roundTripNrb(source: string): { ok: boolean; error?: string } {
  const parsed = parse(source);
  if (!parsed.ast) return { ok: false, error: "parse failed" };
  const enc = encodeNrb(parsed.ast);
  const dec = decodeNrb(enc.bytes);
  const a = JSON.stringify(parsed.ast, jsonSafe);
  const b = JSON.stringify(dec, jsonSafe);
  if (a !== b) return { ok: false, error: "round-trip AST mismatch" };
  return { ok: true };
}

function jsonSafe(_k: string, v: unknown): unknown {
  return typeof v === "bigint" ? v.toString() : v;
}

function nowMs(): number {
  if (typeof performance !== "undefined" && typeof performance.now === "function") return performance.now();
  return Date.now();
}

export { checkSource, decodeNrb, encodeNrb };
export type { FnNode };
