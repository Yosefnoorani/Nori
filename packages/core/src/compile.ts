import type { FnNode, ModuleAst } from "./ast.js";
import { parse } from "./parser.js";
import { verifyModule, checkSource } from "./verifier.js";
import { attachFixes } from "./fixmeta.js";
import { decodeVrb, encodeVrb, type FunctionHash } from "./vrb.js";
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
  vrb: Uint8Array | null;
  hashes: FunctionHash[];
  wasm: WasmModule | null;
  reused: string[];
  rebuilt: string[];
  elapsedMs: number;
}

export function createCache(): CompileCache {
  return { functions: new Map(), verifyFunctions: new Map() };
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
          fix_hint: "Fix the syntax so the file matches the Verlo grammar.",
          line: 1,
          col: 1,
        }],
      },
      ast: null,
      vrb: null,
      hashes: [],
      wasm: null,
      reused: [],
      rebuilt: [],
      elapsedMs: nowMs() - t0,
    };
  }
}

function fnSpan(lines: string[], fnLine: number): { start: number; end: number; text: string } {
  let from = fnLine - 1;
  while (from > 0 && lines[from - 1]!.trim().startsWith("@")) from--;
  let depth = 0;
  let to = from;
  for (let i = from; i < lines.length; i++) {
    const l = lines[i]!;
    for (let c = 0; c < l.length; c++) {
      const ch = l.charCodeAt(c);
      if (ch === 123) depth++;
      if (ch === 125) depth--;
    }
    to = i;
    if (depth === 0 && l.includes("}")) break;
  }
  return { start: from + 1, end: to + 1, text: lines.slice(from, to + 1).join("\n") };
}

function parseIncremental(source: string, cache: CompileCache | undefined) {
  if (!cache?.lastResult?.ast || cache.lastSource === undefined) return null;
  const prev = cache.lastResult.ast;
  const oldLines = cache.lastSource.split(/\n/);
  const newLines = source.split(/\n/);
  if (oldLines.length !== newLines.length) return null;
  let first = 0;
  while (first < oldLines.length && oldLines[first] === newLines[first]) first++;
  if (first === oldLines.length) return { ast: { ...prev, source }, diagnostics: [] };
  let last = oldLines.length - 1;
  while (last >= 0 && oldLines[last] === newLines[last]) last--;
  const changedFns = prev.decls.filter((d): d is FnNode => {
    if (d.kind !== "fn") return false;
    const span = fnSpan(oldLines, d.line);
    return !(last + 1 < span.start || first + 1 > span.end);
  });
  if (changedFns.length !== 1) return null;
  const target = changedFns[0]!;
  const extracted = fnSpan(newLines, target.line);
  const padded = `${"\n".repeat(Math.max(extracted.start - 1, 0))}${extracted.text}`;
  const parsed = parse(padded);
  const fn = parsed.ast?.decls.find((d): d is FnNode => d.kind === "fn");
  if (!parsed.ast || parsed.diagnostics.length || !fn || fn.line !== target.line) return null;
  const decls = prev.decls.map((d) => (d.kind === "fn" && d.name === target.name && d.line === target.line ? fn : d));
  return { ast: { ...prev, decls, source }, diagnostics: [] };
}

function compileSourceInner(source: string, cache: CompileCache | undefined, t0: number): CompileResult {
  if (cache?.lastSource === source && cache.lastResult) {
    const reused = [...cache.functions.keys()];
    return { ...cache.lastResult, reused, rebuilt: [], elapsedMs: nowMs() - t0 };
  }
  const parsed = parseIncremental(source, cache) ?? parse(source);
  if (!parsed.ast || parsed.diagnostics.length) {
    return {
      ok: false,
      check: { status: "error", diagnostics: parsed.diagnostics },
      ast: parsed.ast,
      vrb: null,
      hashes: [],
      wasm: null,
      reused: [],
      rebuilt: [],
      elapsedMs: nowMs() - t0,
    };
  }
  const verified = verifyModule(parsed.ast, cache);
  const check = { ...verified, diagnostics: attachFixes(source, verified.diagnostics) };
  const previous = new Map<string, string>();
  if (cache) {
    for (const [name, entry] of cache.functions) previous.set(name, entry.hash);
  }

  const vrb = encodeVrb(parsed.ast, cache);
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
    if (cache.verifyFunctions) {
      for (const key of [...cache.verifyFunctions.keys()]) {
        const name = key.split("\0")[0]!;
        if (!live.has(name)) cache.verifyFunctions.delete(key);
      }
    }
  }

  const result: CompileResult = {
    ok: check.status === "ok",
    check,
    ast: parsed.ast,
    vrb: vrb.bytes,
    hashes: vrb.hashes,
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

export function roundTripVrb(source: string): { ok: boolean; error?: string } {
  const parsed = parse(source);
  if (!parsed.ast) return { ok: false, error: "parse failed" };
  const enc = encodeVrb(parsed.ast);
  const dec = decodeVrb(enc.bytes);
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

export { checkSource, decodeVrb, encodeVrb };
export type { FnNode };
export type { FunctionCacheEntry, FunctionBinaryCache, VerifyFnCacheEntry } from "./compile-cache.js";
export { moduleInterfaceFingerprint, moduleInterfaceSerial } from "./verifier.js";
