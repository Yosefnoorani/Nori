import type {
  Contract, FieldNode, FnNode, Instr, ModeAttr, ModuleAst, Operand, ParamNode,
  PolicyAttr, QueryNode, QueryPred, SchemaNode, SimNode, TableNode, TopLevel, TypeNode,
} from "./ast.js";
import { ByteReader, ByteWriter } from "./leb128.js";
import { bytesToHex, sha256Bytes, sha256Hex } from "./sha256.js";
import type { FunctionBinaryCache, FunctionCacheEntry } from "./compile-cache.js";

export const VRB_MAGIC = Uint8Array.of(0x00, 0x76, 0x65, 0x72, 0x6c, 0x6f); // \0verlo
export const VRB_VERSION = 1;

export interface FunctionHash {
  name: string;
  hash: string;
}

export interface VrbModule {
  bytes: Uint8Array;
  hashes: FunctionHash[];
}

const TYPE_TAG = { prim: 1, secret: 2, result: 3, slice: 4, named: 5, llmcap: 6, tablecap: 7, domain: 8 } as const;
const DECL_TAG = { mod: 1, intent: 2, cap: 3, schema: 4, table: 5, query: 6, connector: 7, fn: 8, sim: 9, compat: 10, frame: 11, route: 12 } as const;
const OPND_TAG = { ssa: 1, name: 2, f64: 3, i64: 4, bool: 5, str: 6, ctx_tenant: 7 } as const;
const INSTR_TAG = { assign: 1, ret: 2, br_if: 3, label: 4, side: 5, br: 6 } as const;

function writeType(w: ByteWriter, t: TypeNode): void {
  w.u8(TYPE_TAG[t.kind]);
  w.uleb(t.line);
  switch (t.kind) {
    case "prim": w.str(t.name); break;
    case "secret": writeType(w, t.inner); break;
    case "result": writeType(w, t.ok); writeType(w, t.err); break;
    case "slice": writeType(w, t.inner); break;
    case "named": w.str(t.name); break;
    case "llmcap": w.f64(t.maxCost); w.uleb(t.timeoutMs); break;
    case "tablecap": w.str(t.table); break;
    case "domain": break;
  }
}

function readType(r: ByteReader, depth = 0): TypeNode {
  if (depth > 64) throw new Error("vrb: type nesting exceeds 64 levels");
  const tag = r.u8();
  const line = r.uleb();
  switch (tag) {
    case 1: return { kind: "prim", name: r.str() as "f64" | "i64" | "bool" | "str", line };
    case 2: return { kind: "secret", inner: readType(r, depth + 1), line };
    case 3: return { kind: "result", ok: readType(r, depth + 1), err: readType(r, depth + 1), line };
    case 4: return { kind: "slice", inner: readType(r, depth + 1), line };
    case 5: return { kind: "named", name: r.str(), line };
    case 6: return { kind: "llmcap", maxCost: r.f64(), timeoutMs: r.uleb(), line };
    case 7: return { kind: "tablecap", table: r.str(), line };
    case 8: return { kind: "domain", line };
    default: throw new Error(`vrb: unknown type tag ${tag}`);
  }
}

function writeField(w: ByteWriter, f: FieldNode): void {
  w.str(f.name);
  writeType(w, f.type);
  w.uleb(f.flags.length);
  for (const fl of f.flags) w.str(fl);
  w.uleb(f.line);
}

function readField(r: ByteReader): FieldNode {
  const name = r.str();
  const type = readType(r);
  const n = r.count("field flag");
  const flags: Array<"pk" | "tenant"> = [];
  for (let i = 0; i < n; i++) flags.push(r.str() as "pk" | "tenant");
  return { name, type, flags, line: r.uleb() };
}

function writeParam(w: ByteWriter, p: ParamNode): void {
  w.str(p.name);
  writeType(w, p.type);
  w.u8(p.cap ? 1 : 0);
  w.uleb(p.line);
}

function readParam(r: ByteReader): ParamNode {
  return { name: r.str(), type: readType(r), cap: r.u8() === 1, line: r.uleb() };
}

function writeOperand(w: ByteWriter, o: Operand): void {
  w.u8(OPND_TAG[o.kind]);
  w.uleb(o.line);
  switch (o.kind) {
    case "ssa": w.uleb(o.index); break;
    case "name": w.str(o.name); break;
    case "f64": w.f64(o.value); break;
    case "i64": w.str(o.value.toString()); break;
    case "bool": w.u8(o.value ? 1 : 0); break;
    case "str": w.str(o.value); break;
    case "ctx_tenant": break;
  }
}

function readOperand(r: ByteReader): Operand {
  const tag = r.u8();
  const line = r.uleb();
  switch (tag) {
    case 1: return { kind: "ssa", index: r.uleb(), line };
    case 2: return { kind: "name", name: r.str(), line };
    case 3: return { kind: "f64", value: r.f64(), line };
    case 4: {
      const raw = r.str();
      try {
        return { kind: "i64", value: BigInt(raw), line };
      } catch {
        throw new Error("vrb: invalid i64 literal");
      }
    }
    case 5: return { kind: "bool", value: r.u8() === 1, line };
    case 6: return { kind: "str", value: r.str(), line };
    case 7: return { kind: "ctx_tenant", line };
    default: throw new Error(`vrb: unknown operand tag ${tag}`);
  }
}

function writeInstr(w: ByteWriter, ins: Instr): void {
  w.u8(INSTR_TAG[ins.kind]);
  w.uleb(ins.line);
  switch (ins.kind) {
    case "assign":
      w.uleb(ins.dest);
      w.str(ins.op);
      w.str(ins.schema ?? "");
      w.uleb(ins.args.length);
      for (const a of ins.args) writeOperand(w, a);
      break;
    case "ret":
      w.u8(ins.value ? 1 : 0);
      if (ins.value) writeOperand(w, ins.value);
      break;
    case "br_if":
      writeOperand(w, ins.cond);
      w.str(ins.target);
      break;
    case "br":
      w.str(ins.target);
      break;
    case "label":
      w.str(ins.name);
      break;
    case "side":
      w.str(ins.op);
      w.str(ins.schema ?? "");
      w.uleb(ins.args.length);
      for (const a of ins.args) writeOperand(w, a);
      break;
  }
}

function readInstr(r: ByteReader): Instr {
  const tag = r.u8();
  const line = r.uleb();
  switch (tag) {
    case 1: {
      const dest = r.uleb();
      const op = r.str() as Extract<Instr, { kind: "assign" }>["op"];
      const schema = r.str();
      const n = r.count("operand");
      const args: Operand[] = [];
      for (let i = 0; i < n; i++) args.push(readOperand(r));
      const ins: Extract<Instr, { kind: "assign" }> = { kind: "assign", dest, op, args, line };
      if (schema) ins.schema = schema;
      return ins;
    }
    case 2: {
      const has = r.u8() === 1;
      return { kind: "ret", value: has ? readOperand(r) : null, line };
    }
    case 3:
      return { kind: "br_if", cond: readOperand(r), target: r.str(), line };
    case 4:
      return { kind: "label", name: r.str(), line };
    case 6:
      return { kind: "br", target: r.str(), line };
    case 5: {
      const op = r.str() as Extract<Instr, { kind: "side" }>["op"];
      const schema = r.str();
      const n = r.count("operand");
      const args: Operand[] = [];
      for (let i = 0; i < n; i++) args.push(readOperand(r));
      const ins: Extract<Instr, { kind: "side" }> = { kind: "side", op, args, line };
      if (schema) ins.schema = schema;
      return ins;
    }
    default:
      throw new Error(`vrb: unknown instr tag ${tag}`);
  }
}

function writeMode(w: ByteWriter, m: ModeAttr): void {
  w.str(m.mem); w.str(m.fx); w.str(m.conc); w.uleb(m.line);
}
function readMode(r: ByteReader): ModeAttr {
  return { mem: r.str() as ModeAttr["mem"], fx: r.str() as ModeAttr["fx"], conc: r.str() as ModeAttr["conc"], line: r.uleb() };
}
function writePolicy(w: ByteWriter, p: PolicyAttr): void {
  w.uleb(p.timeoutMs); w.uleb(p.retry); w.uleb(p.circuitBreaker); w.uleb(p.line);
}
function readPolicy(r: ByteReader): PolicyAttr {
  return { timeoutMs: r.uleb(), retry: r.uleb(), circuitBreaker: r.uleb(), line: r.uleb() };
}
function writeContract(w: ByteWriter, c: Contract): void {
  w.str(c.kind); w.str(c.expr); w.uleb(c.line);
}
function readContract(r: ByteReader): Contract {
  return { kind: r.str() as "pre" | "post", expr: r.str(), line: r.uleb() };
}

export function encodeFunctionPayload(fn: FnNode): Uint8Array {
  const w = new ByteWriter();
  w.str(fn.name);
  w.str(fn.intent ?? "");
  writeMode(w, fn.mode);
  w.u8(fn.policy ? 1 : 0);
  if (fn.policy) writePolicy(w, fn.policy);
  w.u8(fn.durable ? 1 : 0);
  w.uleb(fn.params.length);
  for (const p of fn.params) writeParam(w, p);
  writeType(w, fn.ret);
  w.uleb(fn.contracts.length);
  for (const c of fn.contracts) writeContract(w, c);
  w.uleb(fn.body.length);
  for (const ins of fn.body) writeInstr(w, ins);
  w.uleb(fn.line);
  w.str(fn.source);
  return w.finish();
}

export function decodeFunctionPayload(bytes: Uint8Array): FnNode {
  const r = new ByteReader(bytes);
  const name = r.str();
  const intentRaw = r.str();
  const mode = readMode(r);
  const policy = r.u8() === 1 ? readPolicy(r) : null;
  const durable = r.u8() === 1;
  const pn = r.count("param");
  const params: ParamNode[] = [];
  for (let i = 0; i < pn; i++) params.push(readParam(r));
  const ret = readType(r);
  const cn = r.count("contract");
  const contracts: Contract[] = [];
  for (let i = 0; i < cn; i++) contracts.push(readContract(r));
  const bn = r.count("instr");
  const body: Instr[] = [];
  for (let i = 0; i < bn; i++) body.push(readInstr(r));
  const fn: FnNode = {
    kind: "fn",
    name,
    intent: intentRaw === "" ? null : intentRaw,
    mode,
    policy,
    durable,
    params,
    ret,
    contracts,
    body,
    line: r.uleb(),
    source: r.str(),
  };
  if (r.remaining !== 0) throw new Error("vrb: unexpected trailing bytes in function payload");
  return fn;
}

function writeSchema(w: ByteWriter, s: SchemaNode): void {
  w.str(s.name);
  w.uleb(s.fields.length);
  for (const f of s.fields) writeField(w, f);
  w.uleb(s.line);
}
function readSchema(r: ByteReader): SchemaNode {
  const name = r.str();
  const n = r.count("schema field");
  const fields: FieldNode[] = [];
  for (let i = 0; i < n; i++) fields.push(readField(r));
  return { kind: "schema", name, fields, line: r.uleb() };
}
function writeTable(w: ByteWriter, t: TableNode): void {
  w.str(t.name);
  w.uleb(t.columns.length);
  for (const c of t.columns) writeField(w, c);
  w.uleb(t.line);
}
function readTable(r: ByteReader): TableNode {
  const name = r.str();
  const n = r.count("table column");
  const columns: FieldNode[] = [];
  for (let i = 0; i < n; i++) columns.push(readField(r));
  return { kind: "table", name, columns, line: r.uleb() };
}
function writePred(w: ByteWriter, p: QueryPred): void {
  w.str(p.kind);
  w.str(p.column);
  w.uleb(p.line);
  if (p.kind === "eq_param") w.str(p.param);
  if (p.kind === "eq_lit") w.str(p.value);
}
function readPred(r: ByteReader): QueryPred {
  const kind = r.str() as QueryPred["kind"];
  const column = r.str();
  const line = r.uleb();
  if (kind === "eq_param") return { kind, column, param: r.str(), line };
  if (kind === "eq_lit") return { kind, column, value: r.str(), line };
  return { kind: "eq_tenant", column, line };
}
function writeQuery(w: ByteWriter, q: QueryNode): void {
  w.str(q.name);
  w.uleb(q.params.length);
  for (const p of q.params) writeParam(w, p);
  w.str(q.table);
  w.str(q.op);
  w.uleb(q.columns.length);
  for (const c of q.columns) w.str(c);
  w.uleb(q.preds.length);
  for (const p of q.preds) writePred(w, p);
  w.uleb((q.joins ?? []).length);
  for (const j of q.joins ?? []) { w.str(j.table); w.str(j.left); w.str(j.right); w.uleb(j.line); }
  w.uleb((q.groupBy ?? []).length);
  for (const g of q.groupBy ?? []) w.str(g);
  w.uleb((q.orderBy ?? []).length);
  for (const o of q.orderBy ?? []) { w.str(o.column); w.str(o.dir); w.uleb(o.line); }
  w.u8(q.limit == null ? 0 : 1);
  if (q.limit != null) w.uleb(q.limit);
  w.u8(q.offset == null ? 0 : 1);
  if (q.offset != null) w.uleb(q.offset);
  w.uleb(q.line);
}
function readQuery(r: ByteReader): QueryNode {
  const name = r.str();
  const pn = r.count("query param");
  const params: ParamNode[] = [];
  for (let i = 0; i < pn; i++) params.push(readParam(r));
  const table = r.str();
  const op = r.str() as "select" | "insert" | "upsert";
  const cn = r.count("query column");
  const columns: string[] = [];
  for (let i = 0; i < cn; i++) columns.push(r.str());
  const pr = r.count("query pred");
  const preds: QueryPred[] = [];
  for (let i = 0; i < pr; i++) preds.push(readPred(r));
  const jn = r.count("query join");
  const joins = [];
  for (let i = 0; i < jn; i++) joins.push({ table: r.str(), left: r.str(), right: r.str(), line: r.uleb() });
  const gn = r.count("query group");
  const groupBy: string[] = [];
  for (let i = 0; i < gn; i++) groupBy.push(r.str());
  const on = r.count("query order");
  const orderBy = [];
  for (let i = 0; i < on; i++) orderBy.push({ column: r.str(), dir: r.str() as "asc" | "desc", line: r.uleb() });
  const limit = r.u8() === 1 ? r.uleb() : null;
  const offset = r.u8() === 1 ? r.uleb() : null;
  return { kind: "query", name, params, table, op, columns, preds, joins, groupBy, orderBy, limit, offset, line: r.uleb() };
}
function writeSim(w: ByteWriter, s: SimNode): void {
  w.str(s.name);
  w.uleb(s.runs);
  w.uleb(s.seed);
  w.f64(s.faults.timeout);
  w.f64(s.faults.crash);
  w.f64(s.faults.deadlock);
  w.str(s.target);
  w.u8(s.durable ? 1 : 0);
  w.uleb(s.line);
}
function readSim(r: ByteReader): SimNode {
  return {
    kind: "sim",
    name: r.str(),
    runs: r.uleb(),
    seed: r.uleb(),
    faults: { timeout: r.f64(), crash: r.f64(), deadlock: r.f64() },
    target: r.str(),
    durable: r.u8() === 1,
    line: r.uleb(),
  };
}

function writeDecl(w: ByteWriter, d: TopLevel, hashes: FunctionHash[], cache?: FunctionBinaryCache): void {
  w.u8(DECL_TAG[d.kind]);
  switch (d.kind) {
    case "mod": w.str(d.name); w.uleb(d.line); break;
    case "intent": w.str(d.text); w.uleb(d.line); break;
    case "cap": w.str(d.name); writeType(w, d.type); w.uleb(d.line); break;
    case "schema": writeSchema(w, d); break;
    case "table": writeTable(w, d); break;
    case "query": writeQuery(w, d); break;
    case "frame":
      w.str(d.name);
      w.uleb(d.columns.length);
      for (const c of d.columns) writeField(w, c);
      w.uleb(d.line);
      break;
    case "route":
      w.str(d.name); w.str(d.method); w.str(d.path); w.str(d.handler); w.uleb(d.line);
      break;
    case "connector":
      w.str(d.name); w.str(d.domain); w.u8(d.allowSecrets ? 1 : 0); w.uleb(d.line); break;
    case "fn": {
      const prev = cache?.functions.get(d.name);
      const sourceUnchanged = Boolean(prev && prev.source === d.source && prev.line === d.line && prev.hash);
      const sourceHash = cache ? (sourceUnchanged ? prev!.hash : sha256Hex(d.source)) : "";
      let payload: Uint8Array;
      let hashBytes: Uint8Array;
      let hashHex: string;
      if (prev && prev.hash === sourceHash && prev.line === d.line && prev.vrbPayload.length > 0) {
        payload = prev.vrbPayload;
        hashBytes = prev.vrbHashBytes;
        hashHex = prev.vrbHashHex;
      } else {
        payload = encodeFunctionPayload(d);
        hashBytes = sha256Bytes(payload);
        hashHex = bytesToHex(hashBytes);
      }
      hashes.push({ name: d.name, hash: hashHex });
      w.bytes(hashBytes);
      w.uleb(payload.length);
      w.bytes(payload);
      if (cache) {
        const keepWasm = Boolean(prev && prev.hash === sourceHash && prev.wasmReady);
        const entry: FunctionCacheEntry = {
          hash: sourceHash,
          line: d.line,
          source: d.source,
          vrbPayload: payload,
          vrbHashBytes: hashBytes,
          vrbHashHex: hashHex,
          wasmReady: keepWasm,
          wasmCode: keepWasm ? prev!.wasmCode : null,
          wasmExport: keepWasm ? prev!.wasmExport : null,
        };
        if (keepWasm && prev?.wasmIndexKey !== undefined) entry.wasmIndexKey = prev.wasmIndexKey;
        if (keepWasm && prev?.wasmSkipReason !== undefined) entry.wasmSkipReason = prev.wasmSkipReason;
        cache.functions.set(d.name, entry);
      }
      break;
    }
    case "sim": writeSim(w, d); break;
    case "compat": w.str(d.from); w.str(d.to); w.uleb(d.line); break;
  }
}

function readDecl(r: ByteReader): TopLevel {
  const tag = r.u8();
  switch (tag) {
    case 1: return { kind: "mod", name: r.str(), line: r.uleb() };
    case 2: return { kind: "intent", text: r.str(), line: r.uleb() };
    case 3: return { kind: "cap", name: r.str(), type: readType(r), line: r.uleb() };
    case 4: return readSchema(r);
    case 5: return readTable(r);
    case 6: return readQuery(r);
    case 7: return { kind: "connector", name: r.str(), domain: r.str(), allowSecrets: r.u8() === 1, line: r.uleb() };
    case 8: {
      const stored = r.bytes(32);
      const len = r.uleb();
      if (len > r.remaining) throw new Error("vrb: truncated bytes");
      const payload = r.bytes(len);
      const actual = sha256Bytes(payload);
      for (let i = 0; i < 32; i++) {
        if (stored[i] !== actual[i]) throw new Error("vrb: function content hash mismatch");
      }
      return decodeFunctionPayload(payload);
    }
    case 9: return readSim(r);
    case 10: return { kind: "compat", from: r.str(), to: r.str(), line: r.uleb() };
    case 11: {
      const name = r.str();
      const n = r.count("frame column");
      const columns: FieldNode[] = [];
      for (let i = 0; i < n; i++) columns.push(readField(r));
      return { kind: "frame", name, columns, line: r.uleb() };
    }
    case 12: return { kind: "route", name: r.str(), method: r.str(), path: r.str(), handler: r.str(), line: r.uleb() };
    default: throw new Error(`vrb: unknown decl tag ${tag}`);
  }
}

export function encodeVrb(mod: ModuleAst, cache?: FunctionBinaryCache): VrbModule {
  const w = new ByteWriter();
  w.bytes(VRB_MAGIC);
  w.u8(VRB_VERSION);
  w.str(mod.name);
  w.str(mod.intent ?? "");
  w.str(mod.source);
  const hashes: FunctionHash[] = [];
  w.uleb(mod.decls.length);
  for (const d of mod.decls) writeDecl(w, d, hashes, cache);
  if (cache) {
    const live = new Set(mod.decls.filter((d) => d.kind === "fn").map((d) => d.name));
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
  return { bytes: w.finish(), hashes };
}

export function decodeVrb(bytes: Uint8Array): ModuleAst {
  try {
    if (!(bytes instanceof Uint8Array)) throw new Error("vrb: expected byte buffer");
    const r = new ByteReader(bytes);
    const magic = r.bytes(VRB_MAGIC.length);
    for (let i = 0; i < VRB_MAGIC.length; i++) {
      if (magic[i] !== VRB_MAGIC[i]) throw new Error("vrb: bad magic (expected \\0verlo)");
    }
    const version = r.u8();
    if (version !== VRB_VERSION) throw new Error(`vrb: unsupported version ${version}`);
    const name = r.str();
    const intentRaw = r.str();
    const source = r.str();
    const n = r.count("decl");
    const decls: TopLevel[] = [];
    for (let i = 0; i < n; i++) decls.push(readDecl(r));
    if (r.remaining !== 0) throw new Error("vrb: unexpected trailing bytes");
    return { kind: "module", name, intent: intentRaw === "" ? null : intentRaw, decls, source };
  } catch (err) {
    if (err instanceof Error && /^(vrb|uleb128|sleb128):/.test(err.message)) throw err;
    throw new Error(`vrb: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export function hexDump(bytes: Uint8Array, width = 16): string {
  const lines: string[] = [];
  for (let i = 0; i < bytes.length; i += width) {
    const slice = bytes.subarray(i, i + width);
    const hex = [...slice].map((b) => b.toString(16).padStart(2, "0")).join(" ");
    const ascii = [...slice].map((b) => (b >= 32 && b < 127 ? String.fromCharCode(b) : ".")).join("");
    lines.push(`${i.toString(16).padStart(6, "0")}  ${hex.padEnd(width * 3, " ")} ${ascii}`);
  }
  return lines.join("\n");
}

export function astCanonical(mod: ModuleAst): string {
  return JSON.stringify(mod, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
}
