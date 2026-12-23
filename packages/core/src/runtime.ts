import type { FnNode, Instr, ModuleAst, Operand, QueryNode } from "./ast.js";
import { emitWasm, runWasmExport, wasmMagicOk } from "./wasm.js";

export type RuntimeValue =
  | { t: "f64"; v: number }
  | { t: "i64"; v: bigint }
  | { t: "bool"; v: boolean }
  | { t: "str"; v: string }
  | { t: "secret"; v: RuntimeValue }
  | { t: "result_ok"; v: RuntimeValue }
  | { t: "result_err"; v: RuntimeValue }
  | { t: "slice_f64"; v: number[] }
  | { t: "record"; v: Record<string, RuntimeValue> }
  | { t: "null" };

export interface HostState {
  tables: Record<string, Array<Record<string, RuntimeValue>>>;
  logs: string[];
  tenant: string;
  net: Array<{ connector: string; url: string; body: string }>;
  charges: number;
}

export interface RunResult {
  ok: boolean;
  value: RuntimeValue | null;
  error: string | null;
  logs: string[];
  usedWasm: boolean;
  wasmMs: number | null;
  host: HostState;
}

function asNumber(v: RuntimeValue): number {
  if (v.t === "f64") return v.v;
  if (v.t === "i64") return Number(v.v);
  if (v.t === "bool") return v.v ? 1 : 0;
  throw new Error(`expected number, got ${v.t}`);
}

function asBool(v: RuntimeValue): boolean {
  if (v.t === "bool") return v.v;
  if (v.t === "i64") return v.v !== 0n;
  if (v.t === "f64") return v.v !== 0;
  return false;
}

function evalContract(expr: string, env: Map<string, RuntimeValue>, result: RuntimeValue | null): boolean {
  const m = expr.trim().match(/^([A-Za-z0-9_.]+)\s*(>=|<=|>|<|==)\s*([A-Za-z0-9_.+-]+)$/);
  if (!m) return true;
  const leftName = m[1]!;
  const op = m[2]!;
  const rightRaw = m[3]!;
  const left = leftName === "result" ? result : env.get(leftName) ?? null;
  if (!left) return true;
  const rightVal = env.get(rightRaw);
  const l = asNumber(left);
  const r = rightVal ? asNumber(rightVal) : Number(rightRaw);
  if (op === ">") return l > r;
  if (op === ">=") return l >= r;
  if (op === "<") return l < r;
  if (op === "<=") return l <= r;
  return l === r;
}

function resolve(op: Operand, env: Map<string, RuntimeValue>, ssa: Map<number, RuntimeValue>, host: HostState): RuntimeValue {
  if (op.kind === "ssa") {
    const v = ssa.get(op.index);
    if (!v) throw new Error(`use before def %${op.index}`);
    return v;
  }
  if (op.kind === "name") {
    const v = env.get(op.name);
    if (!v) throw new Error(`unknown name ${op.name}`);
    return v;
  }
  if (op.kind === "f64") return { t: "f64", v: op.value };
  if (op.kind === "i64") return { t: "i64", v: op.value };
  if (op.kind === "bool") return { t: "bool", v: op.value };
  if (op.kind === "str") return { t: "str", v: op.value };
  if (op.kind === "ctx_tenant") return { t: "str", v: host.tenant };
  return { t: "null" };
}

function queryRows(q: QueryNode, args: RuntimeValue[], host: HostState): RuntimeValue {
  const rows = host.tables[q.table] ?? [];
  const match = rows.filter((row) => {
    for (const p of q.preds) {
      const cell = row[p.column];
      if (p.kind === "eq_tenant") {
        if (!cell || cell.t !== "str" || cell.v !== host.tenant) return false;
      } else if (p.kind === "eq_lit") {
        const s = cell?.t === "str" ? cell.v : cell?.t === "f64" ? String(cell.v) : "";
        if (s !== p.value) return false;
      } else if (p.kind === "eq_param") {
        const idx = q.params.findIndex((x) => x.name === p.param);
        const arg = args[idx];
        if (!arg || !cell) return false;
        if (arg.t === "str" && cell.t === "str" && arg.v !== cell.v) return false;
        if (arg.t === "f64" && cell.t === "f64" && arg.v !== cell.v) return false;
      }
    }
    return true;
  });
  if (q.op === "insert") {
    const rec: Record<string, RuntimeValue> = {};
    q.columns.forEach((c, i) => {
      const pred = q.preds[i];
      if (pred?.kind === "eq_tenant") rec[c] = { t: "str", v: host.tenant };
      else if (pred?.kind === "eq_param") {
        const idx = q.params.findIndex((x) => x.name === pred.param);
        rec[c] = args[idx] ?? { t: "null" };
      } else rec[c] = args[i] ?? { t: "null" };
    });
    rows.push(rec);
    host.tables[q.table] = rows;
    return { t: "record", v: rec };
  }
  const first = match[0];
  if (!first) return { t: "result_err", v: { t: "str", v: "not_found" } };
  return { t: "record", v: first };
}

function interpretFn(
  fn: FnNode,
  mod: ModuleAst,
  args: RuntimeValue[],
  host: HostState,
): RuntimeValue {
  const env = new Map<string, RuntimeValue>();
  const valueParams = fn.params.filter((p) => !p.cap);
  valueParams.forEach((p, i) => env.set(p.name, args[i] ?? { t: "null" }));
  for (const c of fn.contracts) {
    if (c.kind === "pre" && !evalContract(c.expr, env, null)) {
      throw new Error(`precondition failed: ${c.expr}`);
    }
  }
  const ssa = new Map<number, RuntimeValue>();
  const labels = new Map<string, number>();
  fn.body.forEach((ins, i) => { if (ins.kind === "label") labels.set(ins.name, i); });
  const queries = new Map(mod.decls.filter((d): d is QueryNode => d.kind === "query").map((q) => [q.name, q]));
  const fns = new Map(mod.decls.filter((d): d is FnNode => d.kind === "fn").map((f) => [f.name, f]));

  let pc = 0;
  let steps = 0;
  while (pc < fn.body.length) {
    if (++steps > 1_000_000) throw new Error("interpreter step limit");
    const ins: Instr = fn.body[pc]!;
    if (ins.kind === "label") { pc++; continue; }
    if (ins.kind === "br_if") {
      const cond = resolve(ins.cond, env, ssa, host);
      if (asBool(cond)) {
        const t = labels.get(ins.target);
        if (t === undefined) throw new Error(`missing label ${ins.target}`);
        pc = t;
      } else pc++;
      continue;
    }
    if (ins.kind === "ret") {
      const value = ins.value ? resolve(ins.value, env, ssa, host) : { t: "null" as const };
      for (const c of fn.contracts) {
        if (c.kind === "post" && !evalContract(c.expr, env, value)) {
          throw new Error(`postcondition failed: ${c.expr}`);
        }
      }
      return value;
    }
    const op = ins.kind === "assign" ? ins.op : ins.op;
    const iargs = ins.args;
    const schema = ins.schema;
    let produced: RuntimeValue = { t: "null" };
    if (op === "add.f64" || op === "sub.f64" || op === "mul.f64" || op === "div.f64") {
      const a = asNumber(resolve(iargs[0]!, env, ssa, host));
      const b = asNumber(resolve(iargs[1]!, env, ssa, host));
      const v = op === "add.f64" ? a + b : op === "sub.f64" ? a - b : op === "mul.f64" ? a * b : a / b;
      produced = { t: "f64", v };
    } else if (op === "add.i64" || op === "sub.i64" || op === "mul.i64") {
      const a = resolve(iargs[0]!, env, ssa, host);
      const b = resolve(iargs[1]!, env, ssa, host);
      const av = a.t === "i64" ? a.v : BigInt(asNumber(a));
      const bv = b.t === "i64" ? b.v : BigInt(asNumber(b));
      produced = { t: "i64", v: op === "add.i64" ? av + bv : op === "sub.i64" ? av - bv : av * bv };
    } else if (op === "lt.f64" || op === "gt.f64") {
      const a = asNumber(resolve(iargs[0]!, env, ssa, host));
      const b = asNumber(resolve(iargs[1]!, env, ssa, host));
      produced = { t: "bool", v: op === "lt.f64" ? a < b : a > b };
    } else if (op === "eq.i64") {
      const a = resolve(iargs[0]!, env, ssa, host);
      const b = resolve(iargs[1]!, env, ssa, host);
      const av = a.t === "i64" ? a.v : BigInt(asNumber(a));
      const bv = b.t === "i64" ? b.v : BigInt(asNumber(b));
      produced = { t: "bool", v: av === bv };
    } else if (op === "fold.add.f64") {
      const sl = resolve(iargs[0]!, env, ssa, host);
      const arr = sl.t === "slice_f64" ? sl.v : [];
      produced = { t: "f64", v: arr.reduce((s, x) => s + x, 0) };
    } else if (op === "call") {
      const name = iargs[0]?.kind === "name" ? iargs[0].name : "";
      const callee = fns.get(name);
      if (!callee) throw new Error(`unknown fn ${name}`);
      const cargs = iargs.slice(1).map((a) => resolve(a, env, ssa, host));
      produced = interpretFn(callee, mod, cargs, host);
    } else if (op === "try") {
      const r = resolve(iargs[0]!, env, ssa, host);
      if (r.t === "result_err") throw new Error(r.v.t === "str" ? r.v.v : "error");
      produced = r.t === "result_ok" ? r.v : r;
    } else if (op === "log") {
      const v = resolve(iargs[0]!, env, ssa, host);
      const text = v.t === "str" ? v.v : v.t === "f64" ? String(v.v) : v.t === "secret" ? "[secret]" : JSON.stringify(v);
      host.logs.push(text);
      produced = { t: "str", v: text };
    } else if (op === "net.post") {
      const connector = iargs[0]?.kind === "name" ? iargs[0].name : "unknown";
      const url = resolve(iargs[1]!, env, ssa, host);
      const body = iargs[2] ? resolve(iargs[2], env, ssa, host) : { t: "str" as const, v: "" };
      host.net.push({
        connector,
        url: url.t === "str" ? url.v : "",
        body: body.t === "str" ? body.v : JSON.stringify(body),
      });
      produced = { t: "str", v: "ok" };
    } else if (op === "db.query") {
      const qn = iargs[0]?.kind === "name" ? iargs[0].name : "";
      const q = queries.get(qn);
      if (!q) throw new Error(`unknown query ${qn}`);
      const qargs = iargs.slice(1).map((a) => resolve(a, env, ssa, host));
      produced = queryRows(q, qargs, host);
    } else if (op === "ai.infer") {
      produced = { t: "record", v: { schema: { t: "str", v: schema ?? "" }, text: { t: "str", v: "inferred" } } };
    }
    if (ins.kind === "assign") ssa.set(ins.dest, produced);
    pc++;
  }
  return { t: "null" };
}

export function defaultHost(): HostState {
  return {
    tables: {
      charges: [
        {
          id: { t: "str", v: "ch_1" },
          tenant: { t: "str", v: "t1" },
          customer: { t: "str", v: "cust_9" },
          amount: { t: "f64", v: 42 },
        },
      ],
    },
    logs: [],
    tenant: "t1",
    net: [],
    charges: 0,
  };
}

export async function runModule(
  mod: ModuleAst,
  opts: { fn?: string; args?: RuntimeValue[]; host?: HostState; preferWasm?: boolean } = {},
): Promise<RunResult> {
  const host = opts.host ?? defaultHost();
  const fns = mod.decls.filter((d): d is FnNode => d.kind === "fn");
  const fn = (opts.fn ? fns.find((f) => f.name === opts.fn) : fns[0]) ?? null;
  if (!fn) {
    return { ok: false, value: null, error: "no function to run", logs: host.logs, usedWasm: false, wasmMs: null, host };
  }
  const args = opts.args ?? fn.params.filter((p) => !p.cap).map((p) => {
    if (p.type.kind === "prim" && p.type.name === "f64") return { t: "f64" as const, v: 1 };
    if (p.type.kind === "prim" && p.type.name === "i64") return { t: "i64" as const, v: 1n };
    if (p.type.kind === "prim" && p.type.name === "bool") return { t: "bool" as const, v: true };
    if (p.type.kind === "slice") return { t: "slice_f64" as const, v: [1, 2, 3, 4] };
    if (p.type.kind === "secret") return { t: "secret" as const, v: { t: "str" as const, v: "s3cr3t" } };
    return { t: "str" as const, v: "x" };
  });

  const preferWasm = opts.preferWasm !== false;
  if (preferWasm) {
    try {
      const wasm = emitWasm(mod);
      const exp = wasm.exports.find((e) => e.name === fn.name);
      if (exp && wasmMagicOk(wasm.bytes)) {
        const t0 = nowMs();
        let result: number | bigint;
        if (exp.kind === "fold") {
          const slice = args.find((a) => a.t === "slice_f64");
          const data = slice && slice.t === "slice_f64" ? slice.v : [1, 2, 3, 4];
          result = await runWasmExport(wasm.bytes, fn.name, [0, data.length], Float64Array.from(data));
        } else {
          const nums = args.map((a) => (a.t === "i64" ? Number(a.v) : a.t === "bool" ? (a.v ? 1 : 0) : asNumber(a)));
          result = await runWasmExport(wasm.bytes, fn.name, nums);
        }
        const wasmMs = nowMs() - t0;
        const value: RuntimeValue = typeof result === "bigint"
          ? { t: "i64", v: result }
          : exp.result === "i32"
            ? { t: "bool", v: result !== 0 }
            : exp.result === "i64"
              ? { t: "i64", v: BigInt(result) }
              : { t: "f64", v: Number(result) };
        return { ok: true, value, error: null, logs: host.logs, usedWasm: true, wasmMs, host };
      }
    } catch (err) {
      // fall through to interpreter if wasm path cannot run this function
      void err;
    }
  }

  try {
    const value = interpretFn(fn, mod, args, host);
    return { ok: true, value, error: null, logs: host.logs, usedWasm: false, wasmMs: null, host };
  } catch (err) {
    return { ok: false, value: null, error: err instanceof Error ? err.message : String(err), logs: host.logs, usedWasm: false, wasmMs: null, host };
  }
}

function nowMs(): number {
  if (typeof performance !== "undefined" && typeof performance.now === "function") return performance.now();
  return Date.now();
}

export function formatValue(v: RuntimeValue | null): string {
  if (!v) return "null";
  if (v.t === "f64" || v.t === "bool") return String(v.v);
  if (v.t === "i64") return v.v.toString();
  if (v.t === "str") return v.v;
  if (v.t === "secret") return "secret(… )";
  if (v.t === "slice_f64") return `[${v.v.join(", ")}]`;
  if (v.t === "record") return JSON.stringify(Object.fromEntries(Object.entries(v.v).map(([k, val]) => [k, formatValue(val)])));
  if (v.t === "result_ok") return `ok(${formatValue(v.v)})`;
  if (v.t === "result_err") return `err(${formatValue(v.v)})`;
  return "null";
}
