import type { FnNode, ModuleAst } from "./ast.js";
import { parse } from "./parser.js";
import { verifyModule, checkSource } from "./verifier.js";
import { attachFixes } from "./fixmeta.js";
import { decodeNrb, encodeNrb, type FunctionHash } from "./nrb.js";
import { emitWasm, type WasmModule } from "./wasm.js";
import type { CheckResult } from "./diagnostics.js";
import type { FunctionBinaryCache, FunctionCacheEntry } from "./compile-cache.js";

export interface CompileCache extends FunctionBinaryCache {
  functions: Map<string, FunctionCacheEntry>;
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
  try {
    return compileSourceInner(source, cache, t0);
  } catch (err) {
    return {
      ok: false,
      check: {
        status: "error",
        diagnostics: [{
          status: "error",
          severity: "error",
          fn: null,
          instr: null,
          code: "E100_PARSE",
          message: err instanceof Error ? err.message : String(err),
          fix_hint: "Fix the syntax so the file matches the Nori grammar.",
          line: 1,
          col: 1,
        }],
      },
      ast: null,
      nrb: null,
      hashes: [],
      wasm: null,
      reused: [],
      rebuilt: [],
      elapsedMs: nowMs() - t0,
    };
  }
}

function compileSourceInner(source: string, cache: CompileCache | undefined, t0: number): CompileResult {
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
  const verified = verifyModule(parsed.ast);
  const check = { ...verified, diagnostics: attachFixes(source, verified.diagnostics) };
  const previous = new Map<string, string>();
  if (cache) {
    for (const [name, entry] of cache.functions) previous.set(name, entry.hash);
  }

  const nrb = encodeNrb(parsed.ast, cache);
  const wasm = emitWasm(parsed.ast, cache);
  const reused: string[] = [];
  const rebuilt: string[] = [];
  for (const d of parsed.ast.decls) {
    if (d.kind !== "fn") continue;
    const hash = cache?.functions.get(d.name)?.hash;
    if (cache && hash && previous.get(d.name) === hash) reused.push(d.name);
    else rebuilt.push(d.name);
  }
  if (cache) {
    const live = new Set(parsed.ast.decls.filter((d) => d.kind === "fn").map((d) => d.name));
    for (const name of [...cache.functions.keys()]) {
      if (!live.has(name)) cache.functions.delete(name);
    }
  }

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
export type { FunctionCacheEntry, FunctionBinaryCache } from "./compile-cache.js";
