import type { FnNode, Instr, ModuleAst, Operand } from "./ast.js";
import { ByteWriter, encodeSleb128, encodeUleb128 } from "./leb128.js";
import type { FunctionBinaryCache } from "./compile-cache.js";
import { sha256Hex } from "./sha256.js";

const TEXT_ENCODER = new TextEncoder();
const NUMERIC_OPS = new Set([
  "add.f64", "sub.f64", "mul.f64", "div.f64",
  "add.i64", "sub.i64", "mul.i64", "div.i64", "rem.i64",
  "lt.f64", "gt.f64", "lt.i64", "gt.i64", "eq.i64",
  "fold.add.f64", "phi", "call",
]);

const WASM_MAGIC = Uint8Array.of(0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00);
const WASM_MAX_CALL_DEPTH = 256;
const WASM_FUEL = 100_000;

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
  wasmSkipped: Record<string, string>;
}

interface CompileCtx {
  funcIndex: Map<string, number>;
  exports: Map<string, WasmExport>;
}

interface PhiNode {
  dest: number;
  args: Operand[];
  pc: number;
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

function wasmShape(fn: FnNode): WasmExport | string {
  for (const ins of fn.body) {
    if (ins.kind === "assign" && !NUMERIC_OPS.has(ins.op)) return `unsupported op ${ins.op}`;
    if (ins.kind === "side") return `side effect ${ins.op}`;
    if (ins.kind === "assign" && ins.op === "phi" && (ins.args.length < 1 || ins.args.length > 2)) {
      return "phi arity must be 1 or 2";
    }
  }
  const hasFold = fn.body.some((i) => i.kind === "assign" && i.op === "fold.add.f64");
  const valueParams = fn.params.filter((p) => !p.cap);
  if (hasFold) {
    if (fn.ret.kind !== "prim" || fn.ret.name !== "f64") return "fold requires f64 return";
    return { name: fn.name, params: ["i32", "i32"], result: "f64", kind: "fold" };
  }
  const params: Array<"i32" | "i64" | "f64"> = [];
  for (const p of valueParams) {
    if (p.type.kind === "prim" && p.type.name === "f64") params.push("f64");
    else if (p.type.kind === "prim" && p.type.name === "i64") params.push("i64");
    else if (p.type.kind === "prim" && p.type.name === "bool") params.push("i32");
    else return `unsupported parameter type on ${p.name}`;
  }
  let result: WasmExport["result"] = null;
  if (fn.ret.kind === "prim" && fn.ret.name === "f64") result = "f64";
  else if (fn.ret.kind === "prim" && fn.ret.name === "i64") result = "i64";
  else if (fn.ret.kind === "prim" && fn.ret.name === "bool") result = "i32";
  else return "unsupported return type";
  return { name: fn.name, params, result, kind: "numeric" };
}

function callSkipReason(fn: FnNode, eligible: Map<string, WasmExport>, known: Set<string>): string | null {
  for (const ins of fn.body) {
    if (ins.kind !== "assign" || ins.op !== "call") continue;
    const callee = ins.args[0]?.kind === "name" ? ins.args[0].name : "";
    if (!callee) return "call is missing a callee name";
    if (!known.has(callee)) return `call to unknown function ${callee}`;
    if (!eligible.has(callee)) return `call to non-Wasm function ${callee}`;
    const exp = eligible.get(callee)!;
    if (ins.args.length - 1 !== exp.params.length) return `call to ${callee} has mismatched arity`;
  }
  return null;
}

function analyzeWasm(mod: ModuleAst): { eligible: Map<string, WasmExport>; skipped: Record<string, string> } {
  const fns = mod.decls.filter((d): d is FnNode => d.kind === "fn");
  const known = new Set(fns.map((f) => f.name));
  const shapes = new Map<string, WasmExport | string>();
  for (const fn of fns) shapes.set(fn.name, wasmShape(fn));

  // Candidates are every function whose shape is Wasm-legal, including recursive
  // and mutually recursive callees. Eligibility is then a call-graph fixed point
  // over that candidate set so fib/mutual recursion can compile and be fuel-sandboxed.
  const candidates = new Map<string, WasmExport>();
  for (const fn of fns) {
    const shape = shapes.get(fn.name)!;
    if (typeof shape !== "string") candidates.set(fn.name, shape);
  }

  const eligible = new Map<string, WasmExport>();
  for (const fn of fns) {
    const shape = candidates.get(fn.name);
    if (!shape) continue;
    if (callSkipReason(fn, candidates, known) === null) eligible.set(fn.name, shape);
  }

  let changed = true;
  while (changed) {
    changed = false;
    for (const fn of fns) {
      if (!eligible.has(fn.name)) continue;
      if (callSkipReason(fn, eligible, known) !== null) {
        eligible.delete(fn.name);
        changed = true;
      }
    }
  }

  const skipped: Record<string, string> = {};
  for (const fn of fns) {
    if (eligible.has(fn.name)) continue;
    const shape = shapes.get(fn.name)!;
    skipped[fn.name] = typeof shape === "string" ? shape : (callSkipReason(fn, eligible, known) ?? "not Wasm-eligible");
  }
  return { eligible, skipped };
}

class Code {
  w = new ByteWriter();
  u8(v: number) { this.w.u8(v); }
  bytes(b: Uint8Array) { this.w.bytes(b); }
  uleb(v: number) { this.w.uleb(v); }
  sleb(v: number) { this.w.sleb(v); }
  localGet(i: number) { this.u8(0x20); this.uleb(i); }
  localSet(i: number) { this.u8(0x21); this.uleb(i); }
  globalGet(i: number) { this.u8(0x23); this.uleb(i); }
  globalSet(i: number) { this.u8(0x24); this.uleb(i); }
  call(i: number) { this.u8(0x10); this.uleb(i); }
  block() { this.u8(0x02); this.u8(0x40); }
  loop() { this.u8(0x03); this.u8(0x40); }
  ifVoid() { this.u8(0x04); this.u8(0x40); }
  else() { this.u8(0x05); }
  end() { this.u8(0x0b); }
  br(depth: number) { this.u8(0x0c); this.uleb(depth); }
  brIf(depth: number) { this.u8(0x0d); this.uleb(depth); }
  brTable(labels: number[], fallback: number) {
    this.u8(0x0e);
    this.uleb(labels.length);
    for (const label of labels) this.uleb(label);
    this.uleb(fallback);
  }
  ret() { this.u8(0x0f); }
  unreachable() { this.u8(0x00); }
  i32Const(v: number) { this.u8(0x41); this.bytes(encodeSleb128(v)); }
  i64Const(v: bigint) {
    this.u8(0x42);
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
  private readonly f64Scratch = new ArrayBuffer(8);
  private readonly f64View = new DataView(this.f64Scratch);
  private readonly f64Bytes = new Uint8Array(this.f64Scratch);
  f64Const(v: number) {
    this.u8(0x44);
    this.f64View.setFloat64(0, v, true);
    this.bytes(this.f64Bytes);
  }
  finish(): Uint8Array { return this.w.finish(); }
}

interface Locals {
  paramCount: number;
  ssaIndex: Map<number, number>;
  ssaType: Map<number, "i32" | "i64" | "f64">;
  next: number;
  extra: Array<"i32" | "i64" | "f64">;
  phiTemp: Map<number, number>;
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
  const m = expr.trim().match(/^([A-Za-z0-9_.]+)\s*(>=|<=|>|<|==|!=)\s*([A-Za-z0-9_.+-]+)$/);
  if (!m) return null;
  return { left: m[1]!, op: m[2]!, right: m[3]! };
}

function emitContractCheck(code: Code, fn: FnNode, expr: string, locals: Locals, exp: WasmExport, resultLocal: number | null): void {
  const parsed = parseSimpleContract(expr);
  if (!parsed) return;
  const leftName = parsed.left === "result" || parsed.left === "ret" ? null : parsed.left;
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
    if (parsed.op === ">") code.u8(0x55);
    else if (parsed.op === ">=") code.u8(0x59);
    else if (parsed.op === "<") code.u8(0x53);
    else if (parsed.op === "<=") code.u8(0x57);
    else if (parsed.op === "!=") code.u8(0x52);
    else code.u8(0x51);
  } else {
    code.f64Const(rightNum);
    if (parsed.op === ">") code.u8(0x64);
    else if (parsed.op === ">=") code.u8(0x66);
    else if (parsed.op === "<") code.u8(0x63);
    else if (parsed.op === "<=") code.u8(0x65);
    else if (parsed.op === "!=") code.u8(0x62);
    else code.u8(0x61);
  }
  code.u8(0x45);
  code.u8(0x04);
  code.u8(0x40);
  code.u8(0x00);
  code.u8(0x0b);
  void locals;
}

function phiGroups(fn: FnNode): Map<number, PhiNode[]> {
  const groups = new Map<number, PhiNode[]>();
  fn.body.forEach((ins, pc) => {
    if (ins.kind !== "label") return;
    const phis: PhiNode[] = [];
    for (let i = pc + 1; i < fn.body.length; i++) {
      const next = fn.body[i]!;
      if (next.kind !== "assign" || next.op !== "phi") break;
      phis.push({ dest: next.dest, args: next.args, pc: i });
    }
    if (phis.length) groups.set(pc, phis);
  });
  return groups;
}

function operandLocal(op: Operand, fn: FnNode, locals: Locals, exp: WasmExport): number | undefined {
  if (op.kind === "ssa") return locals.ssaIndex.get(op.index);
  if (op.kind === "name" && exp.kind !== "fold") {
    const valueParams = fn.params.filter((p) => !p.cap);
    const i = valueParams.findIndex((p) => p.name === op.name);
    return i >= 0 ? i : undefined;
  }
  return undefined;
}

function emitPhiCopies(
  code: Code,
  fn: FnNode,
  locals: Locals,
  exp: WasmExport,
  groups: Map<number, PhiNode[]>,
  labelPc: number,
  predPc: number | "entry",
): void {
  const phis = groups.get(labelPc);
  if (!phis?.length) return;
  const useSecond = predPc !== "entry" && predPc > labelPc;
  const copies = phis.map((phi) => {
    const src = phi.args[useSecond ? Math.min(1, phi.args.length - 1) : 0]!;
    const dest = locals.ssaIndex.get(phi.dest);
    if (dest === undefined) throw new Error(`wasm: missing phi %${phi.dest}`);
    return { dest, src, temp: locals.phiTemp.get(phi.dest)! };
  });
  const dests = new Set(copies.map((c) => c.dest));
  const needsTemp = copies.some((copy) => {
    const srcLocal = operandLocal(copy.src, fn, locals, exp);
    return srcLocal !== undefined && dests.has(srcLocal) && copies.some((other) => other.dest === srcLocal);
  });
  if (!needsTemp) {
    for (const copy of copies) {
      emitOperand(code, copy.src, fn, locals, exp);
      code.localSet(copy.dest);
    }
    return;
  }
  for (const copy of copies) {
    emitOperand(code, copy.src, fn, locals, exp);
    code.localSet(copy.temp);
  }
  for (const copy of copies) {
    code.localGet(copy.temp);
    code.localSet(copy.dest);
  }
}

function emitDepthEnter(code: Code): void {
  code.globalGet(0);
  code.i32Const(1);
  code.u8(0x6a);
  code.globalSet(0);
  code.globalGet(0);
  code.i32Const(WASM_MAX_CALL_DEPTH);
  code.u8(0x4a); // i32.gt_s
  code.u8(0x04);
  code.u8(0x40);
  code.u8(0x00);
  code.u8(0x0b);
}

function emitDepthLeave(code: Code): void {
  code.globalGet(0);
  code.i32Const(1);
  code.u8(0x6b);
  code.globalSet(0);
}

function emitChargeFuel(code: Code): void {
  code.globalGet(1);
  code.u8(0x45);
  code.ifVoid();
  code.unreachable();
  code.end();
  code.globalGet(1);
  code.i32Const(1);
  code.u8(0x6b);
  code.globalSet(1);
}

function wasmGlobalsSection(): Uint8Array {
  const w = new ByteWriter();
  w.uleb(2);
  w.u8(0x7f);
  w.u8(0x01);
  w.u8(0x41);
  w.u8(0x00);
  w.u8(0x0b);
  w.u8(0x7f);
  w.u8(0x01);
  w.u8(0x41);
  w.bytes(encodeSleb128(WASM_FUEL));
  w.u8(0x0b);
  return section(6, w.finish());
}

function inferAssignType(
  ins: Extract<Instr, { kind: "assign" }>,
  fn: FnNode,
  locals: Locals,
  ctx: CompileCtx,
): "i32" | "i64" | "f64" {
  if (ins.op === "phi") {
    const known = ins.args.map((a) => {
      if (a.kind === "ssa" && !locals.ssaType.has(a.index)) return null;
      return operandType(a, fn, locals);
    }).find((t) => t !== null);
    return known ?? "i64";
  }
  if (ins.op === "call") {
    const callee = ins.args[0]?.kind === "name" ? ins.args[0].name : "";
    const exp = ctx.exports.get(callee);
    if (exp?.result === "i32") return "i32";
    if (exp?.result === "i64") return "i64";
    return "f64";
  }
  if (ins.op === "lt.i64" || ins.op === "gt.i64" || ins.op === "eq.i64" || ins.op === "lt.f64" || ins.op === "gt.f64") return "i32";
  if (ins.op.endsWith(".i64") || ins.op === "mul.i64") return "i64";
  if (ins.op === "fold.add.f64") return "f64";
  return "f64";
}

function fnHasCfg(fn: FnNode): boolean {
  return fn.body.some((ins) => ins.kind === "label" || ins.kind === "br" || ins.kind === "br_if" || (ins.kind === "assign" && ins.op === "phi"));
}

function fnHasCall(fn: FnNode): boolean {
  return fn.body.some((ins) => ins.kind === "assign" && ins.op === "call");
}

function wasmIndexKey(ordered: FnNode[]): string {
  return ordered.map((fn) => fn.name).join("\0");
}

function compileFn(fn: FnNode, exp: WasmExport, ctx: CompileCtx): Uint8Array {
  const code = new Code();
  const locals: Locals = {
    paramCount: exp.params.length,
    ssaIndex: new Map(),
    ssaType: new Map(),
    next: exp.params.length,
    extra: [],
    phiTemp: new Map(),
  };

  const allocLocal = (ssa: number, ty: "i32" | "i64" | "f64") => {
    locals.ssaIndex.set(ssa, locals.next);
    locals.ssaType.set(ssa, ty);
    locals.extra.push(ty);
    locals.next++;
  };

  const pending = fn.body.filter((ins): ins is Extract<Instr, { kind: "assign" }> => ins.kind === "assign");
  let progressed = true;
  while (pending.length && progressed) {
    progressed = false;
    for (let i = 0; i < pending.length; ) {
      const ins = pending[i]!;
      if (ins.op === "phi" && ins.args.some((a) => a.kind === "ssa" && !locals.ssaType.has(a.index) && pending.some((p) => p.dest === a.index))) {
        i++;
        continue;
      }
      allocLocal(ins.dest, inferAssignType(ins, fn, locals, ctx));
      pending.splice(i, 1);
      progressed = true;
    }
  }
  for (const ins of pending) allocLocal(ins.dest, inferAssignType(ins, fn, locals, ctx));

  for (const ins of fn.body) {
    if (ins.kind === "assign" && ins.op === "phi") {
      const ty = locals.ssaType.get(ins.dest) ?? "i64";
      locals.phiTemp.set(ins.dest, locals.next);
      locals.extra.push(ty);
      locals.next++;
    }
  }

  const cfg = fnHasCfg(fn);
  const hasFold = fn.body.some((ins) => ins.kind === "assign" && ins.op === "fold.add.f64");
  const pcLocal = cfg ? locals.next++ : -1;
  if (cfg) locals.extra.push("i32");
  const accLocal = hasFold ? locals.next++ : -1;
  if (hasFold) locals.extra.push("f64");
  const idxLocal = hasFold ? locals.next++ : -1;
  if (hasFold) locals.extra.push("i32");
  const resultLocal = locals.next++;
  locals.extra.push(exp.result ?? "f64");
  const fuelLocal = cfg ? locals.next++ : -1;
  if (cfg) locals.extra.push("i32");

  const groups: Array<{ count: number; ty: number }> = [];
  for (const ty of locals.extra) {
    const codeTy = VT[ty];
    const last = groups[groups.length - 1];
    if (last && last.ty === codeTy) last.count++;
    else groups.push({ count: 1, ty: codeTy });
  }

  emitDepthEnter(code);

  for (const c of fn.contracts) {
    if (c.kind === "pre") emitContractCheck(code, fn, c.expr, locals, exp, null);
  }

  const labels = new Map<string, number>();
  fn.body.forEach((ins, i) => { if (ins.kind === "label") labels.set(ins.name, i); });
  const phis = phiGroups(fn);

  const emitRet = (ins: Extract<Instr, { kind: "ret" }>) => {
    if (ins.value) {
      emitOperand(code, ins.value, fn, locals, exp);
      code.localSet(resultLocal);
    }
    for (const c of fn.contracts) {
      if (c.kind === "post") emitContractCheck(code, fn, c.expr, locals, exp, resultLocal);
    }
    emitDepthLeave(code);
    if (exp.result) code.localGet(resultLocal);
    code.ret();
  };

  const emitAssign = (ins: Extract<Instr, { kind: "assign" }>) => {
    if (ins.op === "phi") return;
    if (ins.op === "fold.add.f64") {
      code.f64Const(0);
      code.localSet(accLocal);
      code.i32Const(0);
      code.localSet(idxLocal);
      code.block();
      code.loop();
      code.localGet(idxLocal);
      code.localGet(1);
      code.u8(0x4f);
      code.brIf(1);
      code.localGet(0);
      code.localGet(idxLocal);
      code.i32Const(8);
      code.u8(0x6c);
      code.u8(0x6a);
      code.u8(0x2b); code.uleb(3); code.uleb(0);
      code.localGet(accLocal);
      code.u8(0xa0);
      code.localSet(accLocal);
      code.localGet(idxLocal);
      code.i32Const(1);
      code.u8(0x6a);
      code.localSet(idxLocal);
      code.br(0);
      code.end();
      code.end();
      code.localGet(accLocal);
      code.localSet(locals.ssaIndex.get(ins.dest)!);
      return;
    }
    if (ins.op === "call") {
      const callee = ins.args[0]?.kind === "name" ? ins.args[0].name : "";
      const idx = ctx.funcIndex.get(callee);
      if (idx === undefined) throw new Error(`wasm: missing callee ${callee}`);
      for (const arg of ins.args.slice(1)) emitOperand(code, arg, fn, locals, exp);
      emitChargeFuel(code);
      code.call(idx);
      code.localSet(locals.ssaIndex.get(ins.dest)!);
      return;
    }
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
      case "div.i64": code.u8(0x7f); break;
      case "rem.i64": code.u8(0x81); break;
      case "lt.i64": code.u8(0x53); break;
      case "gt.i64": code.u8(0x55); break;
      case "eq.i64": code.u8(0x51); break;
      default: throw new Error(`wasm: unsupported op ${ins.op}`);
    }
    code.localSet(locals.ssaIndex.get(ins.dest)!);
  };

  const emitDefaultReturn = () => {
    emitDepthLeave(code);
    if (exp.result) {
      if (exp.result === "f64") code.f64Const(0);
      else if (exp.result === "i64") code.i64Const(0n);
      else code.i32Const(0);
    }
    code.end();
  };

  if (!cfg) {
    for (const ins of fn.body) {
      if (ins.kind === "assign") emitAssign(ins);
      else if (ins.kind === "ret") emitRet(ins);
    }
    emitDefaultReturn();
  } else {
    if (fn.body[0]?.kind === "label") emitPhiCopies(code, fn, locals, exp, phis, 0, "entry");

    const setPc = (pc: number) => {
      code.i32Const(pc);
      code.localSet(pcLocal);
    };

    const chargeBackEdge = (from: number, target: number) => {
      if (target > from) return;
      code.localGet(fuelLocal);
      code.u8(0x45);
      code.ifVoid();
      code.unreachable();
      code.end();
      code.localGet(fuelLocal);
      code.i32Const(1);
      code.u8(0x6b);
      code.localSet(fuelLocal);
    };

    const n = fn.body.length;
    const dispatchDepth = (pc: number) => n - pc;

    const continueDispatch = (pc: number) => {
      code.br(dispatchDepth(pc));
    };

    const fallthroughSet = (pc: number) => {
      const next = pc + 1;
      if (fn.body[next]?.kind === "label") emitPhiCopies(code, fn, locals, exp, phis, next, pc);
      setPc(next);
    };

    const jumpSet = (pc: number, target: number) => {
      chargeBackEdge(pc, target);
      if (fn.body[target]?.kind === "label") emitPhiCopies(code, fn, locals, exp, phis, target, pc);
      setPc(target);
    };

    const fallthrough = (pc: number) => {
      fallthroughSet(pc);
      continueDispatch(pc);
    };

    const jump = (pc: number, target: number) => {
      jumpSet(pc, target);
      continueDispatch(pc);
    };

    code.i32Const(0);
    code.localSet(pcLocal);
    code.i32Const(WASM_FUEL);
    code.localSet(fuelLocal);
    code.block();
    code.loop();
    code.block();
    for (let i = n - 1; i >= 0; i--) code.block();
    code.localGet(pcLocal);
    const table = Array.from({ length: n }, (_, i) => i);
    code.brTable(table, n);
    code.end();

    fn.body.forEach((ins: Instr, pc) => {
      if (ins.kind === "assign") {
        emitAssign(ins);
        fallthrough(pc);
      } else if (ins.kind === "label") {
        fallthrough(pc);
      } else if (ins.kind === "br") {
        const target = labels.get(ins.target);
        if (target === undefined) throw new Error(`wasm: missing label ${ins.target}`);
        jump(pc, target);
      } else if (ins.kind === "br_if") {
        emitOperand(code, ins.cond, fn, locals, exp);
        const target = labels.get(ins.target);
        if (target === undefined) throw new Error(`wasm: missing label ${ins.target}`);
        code.ifVoid();
        jumpSet(pc, target);
        code.else();
        fallthroughSet(pc);
        code.end();
        continueDispatch(pc);
      } else if (ins.kind === "ret") {
        emitRet(ins);
      }
      code.end();
    });

    code.localGet(pcLocal);
    code.i32Const(n);
    code.u8(0x4f);
    code.brIf(1);
    code.br(0);
    code.end();
    code.end();

    emitDefaultReturn();
  }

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
  void encodeUleb128;
  return out.finish();
}

export function emitWasm(mod: ModuleAst, cache?: FunctionBinaryCache): WasmModule {
  const fns = mod.decls.filter((d): d is FnNode => d.kind === "fn");
  const { eligible, skipped } = analyzeWasm(mod);
  const compiled: Array<{ fn: FnNode; exp: WasmExport; code: Uint8Array }> = [];
  const ordered = fns.filter((fn) => eligible.has(fn.name));
  const funcIndex = new Map(ordered.map((fn, i) => [fn.name, i]));
  const indexKey = wasmIndexKey(ordered);
  const ctx: CompileCtx = { funcIndex, exports: eligible };

  for (const fn of ordered) {
    const exp = eligible.get(fn.name)!;
    const prev = cache?.functions.get(fn.name);
    const sourceHash = cache
      ? (prev?.source === fn.source && prev.hash ? prev.hash : sha256Hex(fn.source))
      : "";
    const indexOk = !fnHasCall(fn) || prev?.wasmIndexKey === indexKey;
    if (prev?.wasmReady && prev.hash === sourceHash && prev.wasmExport && prev.wasmCode && indexOk) {
      compiled.push({ fn, exp: prev.wasmExport, code: prev.wasmCode });
      continue;
    }
    const code = compileFn(fn, exp, ctx);
    if (cache) {
      const entry = cache.functions.get(fn.name);
      if (entry) {
        entry.hash = sourceHash;
        entry.source = fn.source;
        entry.wasmReady = true;
        entry.wasmCode = code;
        entry.wasmExport = exp;
        entry.wasmIndexKey = indexKey;
        entry.wasmSkipReason = null;
      } else {
        cache.functions.set(fn.name, {
          hash: sourceHash,
          line: fn.line,
          source: fn.source,
          vrbPayload: new Uint8Array(),
          vrbHashBytes: new Uint8Array(),
          vrbHashHex: "",
          wasmReady: true,
          wasmCode: code,
          wasmExport: exp,
          wasmIndexKey: indexKey,
          wasmSkipReason: null,
        });
      }
    }
    compiled.push({ fn, exp, code });
  }

  for (const fn of fns) {
    if (eligible.has(fn.name) || !cache) continue;
    const prev = cache.functions.get(fn.name);
    const sourceHash = prev?.source === fn.source && prev.hash ? prev.hash : sha256Hex(fn.source);
    const reason = skipped[fn.name] ?? "not Wasm-eligible";
    if (prev) {
      prev.wasmReady = true;
      prev.wasmCode = null;
      prev.wasmExport = null;
      prev.wasmSkipReason = reason;
      prev.source = fn.source;
      prev.hash = sourceHash;
    } else {
      cache.functions.set(fn.name, {
        hash: sourceHash,
        line: fn.line,
        source: fn.source,
        vrbPayload: new Uint8Array(),
        vrbHashBytes: new Uint8Array(),
        vrbHashHex: "",
        wasmReady: true,
        wasmCode: null,
        wasmExport: null,
        wasmSkipReason: reason,
      });
    }
  }

  if (cache) {
    cache.wasmIndexKey = indexKey;
    cache.wasmSkipped = { ...skipped };
    cache.wasmSkipKey = `${indexKey}|${fns.map((fn) => cache.functions.get(fn.name)?.hash ?? "").join(",")}`;
  }

  const prefixKey = compiled.map((c) => `${c.exp.name}:${c.exp.kind}:${c.exp.params.join(",")}:${c.exp.result ?? ""}`).join("|");
  let prefix = cache?.wasmPrefixKey === prefixKey ? cache.wasmPrefix : undefined;
  if (!prefix) {
    const types = compiled.map((c) => functype(
      c.exp.params.map((p) => VT[p]),
      c.exp.result ? [VT[c.exp.result]] : [],
    ));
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
      w.u8(0x00);
      w.uleb(1);
      return w.finish();
    })());
    const globSec = wasmGlobalsSection();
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
    {
      const w = new ByteWriter();
      w.bytes(nameBytes("__verlo_depth"));
      w.u8(0x03);
      w.uleb(0);
      exportItems.push(w.finish());
    }
    {
      const w = new ByteWriter();
      w.bytes(nameBytes("__verlo_fuel"));
      w.u8(0x03);
      w.uleb(1);
      exportItems.push(w.finish());
    }
    const expSec = section(7, vec(exportItems));
    const prefixWriter = new ByteWriter();
    prefixWriter.bytes(WASM_MAGIC);
    if (compiled.length > 0) {
      prefixWriter.bytes(typeSec);
      prefixWriter.bytes(funcSec);
      prefixWriter.bytes(memSec);
      prefixWriter.bytes(globSec);
      prefixWriter.bytes(expSec);
    } else {
      const emptyType = section(1, vec([]));
      prefixWriter.bytes(emptyType);
      prefixWriter.bytes(memSec);
      prefixWriter.bytes(wasmGlobalsSection());
      const memExp = new ByteWriter();
      memExp.bytes(nameBytes("memory"));
      memExp.u8(0x02);
      memExp.uleb(0);
      const depthExp = new ByteWriter();
      depthExp.bytes(nameBytes("__verlo_depth"));
      depthExp.u8(0x03);
      depthExp.uleb(0);
      const fuelExp = new ByteWriter();
      fuelExp.bytes(nameBytes("__verlo_fuel"));
      fuelExp.u8(0x03);
      fuelExp.uleb(1);
      prefixWriter.bytes(section(7, vec([memExp.finish(), depthExp.finish(), fuelExp.finish()])));
    }
    prefix = prefixWriter.finish();
    if (cache) {
      cache.wasmPrefix = prefix;
      cache.wasmPrefixKey = prefixKey;
    }
  }

  const out = new ByteWriter();
  out.bytes(prefix);
  if (compiled.length > 0) out.bytes(section(10, vec(compiled.map((c) => c.code))));
  return { bytes: out.finish(), exports: compiled.map((c) => c.exp), wasmSkipped: skipped };
}

const WASM_MODULES = new WeakMap<Uint8Array, WebAssembly.Module>();
let wasmModuleCompiles = 0;

export function wasmModuleCompileCount(): number {
  return wasmModuleCompiles;
}

export function getWasmModule(bytes: Uint8Array): WebAssembly.Module {
  const cached = WASM_MODULES.get(bytes);
  if (cached) return cached;
  const module = new WebAssembly.Module(bytes as BufferSource);
  wasmModuleCompiles++;
  WASM_MODULES.set(bytes, module);
  return module;
}

function resetWasmSandbox(instance: WebAssembly.Instance): void {
  const depth = instance.exports["__verlo_depth"];
  const fuel = instance.exports["__verlo_fuel"];
  if (depth instanceof WebAssembly.Global) depth.value = 0;
  if (fuel instanceof WebAssembly.Global) fuel.value = WASM_FUEL;
}

export async function instantiateWasm(bytes: Uint8Array): Promise<WebAssembly.Instance> {
  const module = getWasmModule(bytes);
  const instance = await WebAssembly.instantiate(module);
  resetWasmSandbox(instance);
  return instance;
}

export async function runWasmExport(
  bytes: Uint8Array,
  name: string,
  args: Array<number | bigint>,
  memoryInit?: Float64Array,
): Promise<number | bigint> {
  const instance = await instantiateWasm(bytes);
  resetWasmSandbox(instance);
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
