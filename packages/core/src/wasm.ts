import type { FnNode, Instr, ModuleAst, Operand } from "./ast.js";
import { ByteWriter, encodeSleb128, encodeUleb128 } from "./leb128.js";
import type { FunctionBinaryCache } from "./compile-cache.js";
import { sha256Hex } from "./sha256.js";

const TEXT_ENCODER = new TextEncoder();
const NUMERIC_OPS = new Set([
  "add.f64", "sub.f64", "mul.f64", "div.f64",
  "add.i64", "sub.i64", "mul.i64",
  "lt.f64", "gt.f64", "eq.i64", "fold.add.f64",
]);

const WASM_MAGIC = Uint8Array.of(0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00);

const VT = { i32: 0x7f, i64: 0x7e, f64: 0x7c } as const;

export interface WasmExport {
  name: string;
  params: Array<"i32" | "i64" | "f64">;
  result: "i32" | "i64" | "f64" | null;
  kind: "numeric" | "fold";
}

export interface WasmModule {
  bytes: Uint8Array;
  exports: WasmExport[];
}

function section(id: number, payload: Uint8Array): Uint8Array {
  const w = new ByteWriter();
  w.u8(id);
  w.uleb(payload.length);
  w.bytes(payload);
  return w.finish();
}

function vec(items: Uint8Array[]): Uint8Array {
  const w = new ByteWriter();
  w.uleb(items.length);
  for (const it of items) w.bytes(it);
  return w.finish();
}

function functype(params: number[], results: number[]): Uint8Array {
  const w = new ByteWriter();
  w.u8(0x60);
  w.uleb(params.length);
  for (const p of params) w.u8(p);
  w.uleb(results.length);
  for (const r of results) w.u8(r);
  return w.finish();
}

function nameBytes(name: string): Uint8Array {
  const enc = TEXT_ENCODER.encode(name);
  const w = new ByteWriter();
  w.uleb(enc.length);
  w.bytes(enc);
  return w.finish();
}

function isWasmFn(fn: FnNode): WasmExport | null {
  for (const ins of fn.body) {
    if (ins.kind === "assign" && !NUMERIC_OPS.has(ins.op)) return null;
    if (ins.kind === "side" || ins.kind === "br") return null;
  }
  const hasFold = fn.body.some((i) => i.kind === "assign" && i.op === "fold.add.f64");
  const valueParams = fn.params.filter((p) => !p.cap);
  if (hasFold) {
    if (fn.ret.kind !== "prim" || fn.ret.name !== "f64") return null;
    return { name: fn.name, params: ["i32", "i32"], result: "f64", kind: "fold" };
  }
  const params: Array<"i32" | "i64" | "f64"> = [];
  for (const p of valueParams) {
    if (p.type.kind === "prim" && p.type.name === "f64") params.push("f64");
    else if (p.type.kind === "prim" && p.type.name === "i64") params.push("i64");
    else if (p.type.kind === "prim" && p.type.name === "bool") params.push("i32");
    else return null;
  }
  let result: WasmExport["result"] = null;
  if (fn.ret.kind === "prim" && fn.ret.name === "f64") result = "f64";
  else if (fn.ret.kind === "prim" && fn.ret.name === "i64") result = "i64";
  else if (fn.ret.kind === "prim" && fn.ret.name === "bool") result = "i32";
  else return null;
  return { name: fn.name, params, result, kind: "numeric" };
}

class Code {
  w = new ByteWriter();
  u8(v: number) { this.w.u8(v); }
  bytes(b: Uint8Array) { this.w.bytes(b); }
  uleb(v: number) { this.w.uleb(v); }
  sleb(v: number) { this.w.sleb(v); }
  localGet(i: number) { this.u8(0x20); this.uleb(i); }
  localSet(i: number) { this.u8(0x21); this.uleb(i); }
  i32Const(v: number) { this.u8(0x41); this.bytes(encodeSleb128(v)); }
  i64Const(v: bigint) {
    this.u8(0x42);
    // signed LEB128 for i64
    let n = v;
    const out: number[] = [];
    let more = true;
    while (more) {
      let byte = Number(n & 0x7fn);
      n >>= 7n;
      const signBit = (byte & 0x40) !== 0;
      if ((n === 0n && !signBit) || (n === -1n && signBit)) more = false;
      else byte |= 0x80;
      out.push(byte);
    }
    this.bytes(Uint8Array.from(out));
  }
  f64Const(v: number) {
    this.u8(0x44);
    const tmp = new ArrayBuffer(8);
    new DataView(tmp).setFloat64(0, v, true);
    this.bytes(new Uint8Array(tmp));
  }
  finish(): Uint8Array { return this.w.finish(); }
}

interface Locals {
  paramCount: number;
  ssaIndex: Map<number, number>;
  ssaType: Map<number, "i32" | "i64" | "f64">;
  next: number;
  extra: Array<"i32" | "i64" | "f64">;
}

function operandType(op: Operand, fn: FnNode, locals: Locals): "i32" | "i64" | "f64" {
  if (op.kind === "f64") return "f64";
  if (op.kind === "i64") return "i64";
  if (op.kind === "bool") return "i32";
  if (op.kind === "ssa") return locals.ssaType.get(op.index) ?? "f64";
  if (op.kind === "name") {
    const p = fn.params.filter((x) => !x.cap).find((x) => x.name === op.name);
    if (p?.type.kind === "prim" && p.type.name === "i64") return "i64";
    if (p?.type.kind === "prim" && p.type.name === "bool") return "i32";
    return "f64";
  }
  return "f64";
}

function emitOperand(code: Code, op: Operand, fn: FnNode, locals: Locals, exportInfo: WasmExport): void {
  if (op.kind === "f64") { code.f64Const(op.value); return; }
  if (op.kind === "i64") { code.i64Const(op.value); return; }
  if (op.kind === "bool") { code.i32Const(op.value ? 1 : 0); return; }
  if (op.kind === "ssa") {
    const idx = locals.ssaIndex.get(op.index);
    if (idx === undefined) throw new Error(`wasm: missing ssa %${op.index}`);
    code.localGet(idx);
    return;
  }
  if (op.kind === "name") {
    if (exportInfo.kind === "fold") {
      // slice name maps to ptr/len params 0 and 1; fold handles this itself
      code.i32Const(0);
      return;
    }
    const valueParams = fn.params.filter((p) => !p.cap);
    const i = valueParams.findIndex((p) => p.name === op.name);
    if (i < 0) throw new Error(`wasm: unknown name ${op.name}`);
    code.localGet(i);
    return;
  }
  throw new Error("wasm: unsupported operand");
}

function parseSimpleContract(expr: string): { left: string; op: string; right: string } | null {
  const m = expr.trim().match(/^([A-Za-z0-9_.]+)\s*(>=|<=|>|<|==)\s*([A-Za-z0-9_.+-]+)$/);
  if (!m) return null;
  return { left: m[1]!, op: m[2]!, right: m[3]! };
}

function emitContractCheck(code: Code, fn: FnNode, expr: string, locals: Locals, exp: WasmExport, resultLocal: number | null): void {
  const parsed = parseSimpleContract(expr);
  if (!parsed) return;
  const leftName = parsed.left === "result" ? null : parsed.left;
  if (leftName) {
    const valueParams = fn.params.filter((p) => !p.cap);
    const i = valueParams.findIndex((p) => p.name === leftName);
    if (i < 0) return;
    code.localGet(i);
  } else if (resultLocal !== null) {
    code.localGet(resultLocal);
  } else {
    return;
  }
  const rightNum = Number(parsed.right);
  const leftIsI64 = leftName
    ? fn.params.find((p) => p.name === leftName)?.type.kind === "prim" && (fn.params.find((p) => p.name === leftName)?.type as { name: string }).name === "i64"
    : exp.result === "i64";
  if (leftIsI64) {
    code.i64Const(BigInt(Math.trunc(rightNum)));
    if (parsed.op === ">") code.u8(0x55); // i64.gt_s
    else if (parsed.op === ">=") code.u8(0x59);
    else if (parsed.op === "<") code.u8(0x53);
    else if (parsed.op === "<=") code.u8(0x57);
    else code.u8(0x51);
  } else {
    code.f64Const(rightNum);
    if (parsed.op === ">") code.u8(0x64);
    else if (parsed.op === ">=") code.u8(0x66);
    else if (parsed.op === "<") code.u8(0x63);
    else if (parsed.op === "<=") code.u8(0x65);
    else code.u8(0x61);
  }
  code.u8(0x45); // i32.eqz
  code.u8(0x04); // if
  code.u8(0x40);
  code.u8(0x00); // unreachable
  code.u8(0x0b); // end
  void locals;
}

function compileFn(fn: FnNode, exp: WasmExport): Uint8Array {
  const code = new Code();
  const valueParams = fn.params.filter((p) => !p.cap);
  const locals: Locals = {
    paramCount: exp.params.length,
    ssaIndex: new Map(),
    ssaType: new Map(),
    next: exp.params.length,
    extra: [],
  };

  const allocLocal = (ssa: number, ty: "i32" | "i64" | "f64") => {
    locals.ssaIndex.set(ssa, locals.next);
    locals.ssaType.set(ssa, ty);
    locals.extra.push(ty);
    locals.next++;
  };

  // Pre-allocate SSA locals
  for (const ins of fn.body) {
    if (ins.kind === "assign") {
      let ty: "i32" | "i64" | "f64" = "f64";
      if (ins.op.endsWith(".i64") || ins.op === "mul.i64") ty = ins.op === "eq.i64" ? "i32" : "i64";
      if (ins.op === "lt.f64" || ins.op === "gt.f64" || ins.op === "eq.i64") ty = "i32";
      if (ins.op === "fold.add.f64") ty = "f64";
      allocLocal(ins.dest, ty);
    }
  }

  // scratch locals for fold / pc
  const pcLocal = locals.next++;
  locals.extra.push("i32");
  const accLocal = locals.next++;
  locals.extra.push("f64");
  const idxLocal = locals.next++;
  locals.extra.push("i32");
  const resultLocal = locals.next++;
  locals.extra.push(exp.result ?? "f64");
  const fuelLocal = locals.next++;
  locals.extra.push("i32");

  // locals encoding
  const groups: Array<{ count: number; ty: number }> = [];
  for (const ty of locals.extra) {
    const codeTy = VT[ty];
    const last = groups[groups.length - 1];
    if (last && last.ty === codeTy) last.count++;
    else groups.push({ count: 1, ty: codeTy });
  }

  // Tier-3 @pre guards
  for (const c of fn.contracts) {
    if (c.kind === "pre") emitContractCheck(code, fn, c.expr, locals, exp, null);
  }

  const labels = new Map<string, number>();
  fn.body.forEach((ins, i) => { if (ins.kind === "label") labels.set(ins.name, i); });

  // PC dispatch loop for general control flow. Fuel stops runaway br_if loops.
  code.i32Const(0);
  code.localSet(pcLocal);
  code.i32Const(100_000);
  code.localSet(fuelLocal);
  code.u8(0x02); code.u8(0x40); // block
  code.u8(0x03); code.u8(0x40); // loop
  code.localGet(fuelLocal);
  code.u8(0x45); // i32.eqz
  code.u8(0x04); code.u8(0x40); // if fuel == 0
  code.u8(0x00); // unreachable
  code.u8(0x0b);
  code.localGet(fuelLocal);
  code.i32Const(1);
  code.u8(0x6b); // i32.sub
  code.localSet(fuelLocal);

  const emitPcEq = (pc: number) => {
    code.localGet(pcLocal);
    code.i32Const(pc);
    code.u8(0x46); // i32.eq
    code.u8(0x04); code.u8(0x40); // if
  };

  const setPc = (pc: number) => {
    code.i32Const(pc);
    code.localSet(pcLocal);
  };

  fn.body.forEach((ins: Instr, pc) => {
    emitPcEq(pc);
    if (ins.kind === "assign") {
      if (ins.op === "fold.add.f64") {
        // acc = 0; idx = 0; loop while idx < len: acc += load(ptr + idx*8)
        code.f64Const(0);
        code.localSet(accLocal);
        code.i32Const(0);
        code.localSet(idxLocal);
        code.u8(0x02); code.u8(0x40);
        code.u8(0x03); code.u8(0x40);
        code.localGet(idxLocal);
        code.localGet(1); // len
        code.u8(0x4f); // i32.ge_u
        code.u8(0x0d); code.uleb(1); // br_if 1 (exit inner block)
        code.localGet(0); // ptr
        code.localGet(idxLocal);
        code.i32Const(8);
        code.u8(0x6c); // i32.mul
        code.u8(0x6a); // i32.add
        code.u8(0x2b); code.uleb(3); code.uleb(0); // f64.load align=3 offset=0
        code.localGet(accLocal);
        code.u8(0xa0); // f64.add
        code.localSet(accLocal);
        code.localGet(idxLocal);
        code.i32Const(1);
        code.u8(0x6a);
        code.localSet(idxLocal);
        code.u8(0x0c); code.uleb(0); // br loop
        code.u8(0x0b); // end loop
        code.u8(0x0b); // end block
        code.localGet(accLocal);
        code.localSet(locals.ssaIndex.get(ins.dest)!);
      } else {
        const a = ins.args[0];
        const b = ins.args[1];
        if (a) emitOperand(code, a, fn, locals, exp);
        if (b) emitOperand(code, b, fn, locals, exp);
        switch (ins.op) {
          case "add.f64": code.u8(0xa0); break;
          case "sub.f64": code.u8(0xa1); break;
          case "mul.f64": code.u8(0xa2); break;
          case "div.f64": code.u8(0xa3); break;
          case "lt.f64": code.u8(0x63); break;
          case "gt.f64": code.u8(0x64); break;
          case "add.i64": code.u8(0x7c); break;
          case "sub.i64": code.u8(0x7d); break;
          case "mul.i64": code.u8(0x7e); break;
          case "eq.i64": code.u8(0x51); break;
          default: throw new Error(`wasm: unsupported op ${ins.op}`);
        }
        code.localSet(locals.ssaIndex.get(ins.dest)!);
      }
      setPc(pc + 1);
    } else if (ins.kind === "label") {
      setPc(pc + 1);
    } else if (ins.kind === "br_if") {
      emitOperand(code, ins.cond, fn, locals, exp);
      const target = labels.get(ins.target);
      if (target === undefined) throw new Error(`wasm: missing label ${ins.target}`);
      code.u8(0x04); code.u8(0x40); // if cond
      setPc(target);
      code.u8(0x05); // else
      setPc(pc + 1);
      code.u8(0x0b);
    } else if (ins.kind === "ret") {
      if (ins.value) {
        emitOperand(code, ins.value, fn, locals, exp);
        code.localSet(resultLocal);
      }
      for (const c of fn.contracts) {
        if (c.kind === "post") emitContractCheck(code, fn, c.expr, locals, exp, resultLocal);
      }
      if (exp.result) code.localGet(resultLocal);
      code.u8(0x0f); // return
    }
    code.u8(0x0b); // end if pc==
  });

  // if pc ran off the end, return default
  code.localGet(pcLocal);
  code.i32Const(fn.body.length);
  code.u8(0x4f);
  code.u8(0x0d); code.uleb(1); // br_if exit block
  code.u8(0x0c); code.uleb(0); // continue loop
  code.u8(0x0b); // end loop
  code.u8(0x0b); // end block

  if (exp.result) {
    if (exp.result === "f64") code.f64Const(0);
    else if (exp.result === "i64") code.i64Const(0n);
    else code.i32Const(0);
  }
  code.u8(0x0b); // end function

  const body = code.finish();
  const lw = new ByteWriter();
  lw.uleb(groups.length);
  for (const g of groups) {
    lw.uleb(g.count);
    lw.u8(g.ty);
  }
  lw.bytes(body);
  const payload = lw.finish();
  const out = new ByteWriter();
  out.uleb(payload.length);
  out.bytes(payload);
  void valueParams;
  void encodeUleb128;
  return out.finish();
}

export function emitWasm(mod: ModuleAst, cache?: FunctionBinaryCache): WasmModule {
  const fns = mod.decls.filter((d): d is FnNode => d.kind === "fn");
  const compiled: Array<{ fn: FnNode; exp: WasmExport; code: Uint8Array }> = [];
  for (const fn of fns) {
    const prev = cache?.functions.get(fn.name);
    const primed = Boolean(prev && prev.nrbPayload.length > 0);
    const sourceHash = cache ? (primed ? prev!.hash : sha256Hex(fn.source)) : "";
    if (prev?.wasmReady && prev.hash === sourceHash) {
      if (prev.wasmExport && prev.wasmCode) compiled.push({ fn, exp: prev.wasmExport, code: prev.wasmCode });
      continue;
    }
    const exp = isWasmFn(fn);
    const code = exp ? compileFn(fn, exp) : null;
    if (cache) {
      const entry = cache.functions.get(fn.name);
      if (entry) {
        entry.hash = sourceHash;
        entry.wasmReady = true;
        entry.wasmCode = code;
        entry.wasmExport = exp;
      } else {
        cache.functions.set(fn.name, {
          hash: sourceHash,
          line: fn.line,
          nrbPayload: new Uint8Array(),
          nrbHashBytes: new Uint8Array(),
          nrbHashHex: "",
          wasmReady: true,
          wasmCode: code,
          wasmExport: exp,
        });
      }
    }
    if (exp && code) compiled.push({ fn, exp, code });
  }

  const types = compiled.map((c) => functype(
    c.exp.params.map((p) => VT[p]),
    c.exp.result ? [VT[c.exp.result]] : [],
  ));
  // unique types by bytes
  const typeKeys: string[] = [];
  const typeIndex: number[] = [];
  const uniqueTypes: Uint8Array[] = [];
  for (const t of types) {
    const key = [...t].join(",");
    let idx = typeKeys.indexOf(key);
    if (idx < 0) {
      idx = uniqueTypes.length;
      uniqueTypes.push(t);
      typeKeys.push(key);
    }
    typeIndex.push(idx);
  }

  const typeSec = section(1, vec(uniqueTypes));
  const funcSec = section(3, (() => {
    const w = new ByteWriter();
    w.uleb(compiled.length);
    for (const i of typeIndex) w.uleb(i);
    return w.finish();
  })());
  const memSec = section(5, (() => {
    const w = new ByteWriter();
    w.uleb(1);
    w.u8(0x00); // no max
    w.uleb(1); // 1 page
    return w.finish();
  })());
  const exportItems: Uint8Array[] = [];
  compiled.forEach((c, i) => {
    const w = new ByteWriter();
    w.bytes(nameBytes(c.exp.name));
    w.u8(0x00);
    w.uleb(i);
    exportItems.push(w.finish());
  });
  {
    const w = new ByteWriter();
    w.bytes(nameBytes("memory"));
    w.u8(0x02);
    w.uleb(0);
    exportItems.push(w.finish());
  }
  const expSec = section(7, vec(exportItems));
  const codeSec = section(10, vec(compiled.map((c) => c.code)));

  const out = new ByteWriter();
  out.bytes(WASM_MAGIC);
  if (compiled.length > 0) {
    out.bytes(typeSec);
    out.bytes(funcSec);
    out.bytes(memSec);
    out.bytes(expSec);
    out.bytes(codeSec);
  } else {
    // still emit a valid empty-ish module with memory
    const emptyType = section(1, vec([]));
    out.bytes(emptyType);
    out.bytes(memSec);
    const w = new ByteWriter();
    w.bytes(nameBytes("memory"));
    w.u8(0x02);
    w.uleb(0);
    out.bytes(section(7, vec([w.finish()])));
  }

  return { bytes: out.finish(), exports: compiled.map((c) => c.exp) };
}

export async function instantiateWasm(bytes: Uint8Array): Promise<WebAssembly.Instance> {
  const result = await WebAssembly.instantiate(bytes as BufferSource);
  if (result instanceof WebAssembly.Instance) return result;
  return result.instance;
}

export async function runWasmExport(
  bytes: Uint8Array,
  name: string,
  args: Array<number | bigint>,
  memoryInit?: Float64Array,
): Promise<number | bigint> {
  const instance = await instantiateWasm(bytes);
  const exp = instance.exports[name];
  if (typeof exp !== "function") throw new Error(`wasm export '${name}' not found`);
  if (memoryInit) {
    const mem = instance.exports["memory"];
    if (!(mem instanceof WebAssembly.Memory)) throw new Error("wasm memory missing");
    new Float64Array(mem.buffer).set(memoryInit, 0);
  }
  const result = (exp as (...a: Array<number | bigint>) => number | bigint)(...args);
  return result;
}

export function wasmMagicOk(bytes: Uint8Array): boolean {
  return bytes.length >= 8 && WASM_MAGIC.every((b, i) => bytes[i] === b);
}
