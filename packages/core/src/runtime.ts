import type { FnNode, Instr, ModuleAst, Operand, QueryNode, TypeNode } from "./ast.js";
import { isSecretType } from "./ast.js";
import { emitWasm, runWasmExport, wasmMagicOk } from "./wasm.js";
import { evalStdlib, asList, asNums } from "./stdlib.js";
import { isStdlibOp } from "./builtins.js";
import { sha256Hex } from "./sha256.js";

export type RuntimeValue =
  | { t: "f64"; v: number }
  | { t: "i64"; v: bigint }
  | { t: "bool"; v: boolean }
  | { t: "str"; v: string }
  | { t: "secret"; v: RuntimeValue }
  | { t: "result_ok"; v: RuntimeValue }
  | { t: "result_err"; v: RuntimeValue }
  | { t: "slice_f64"; v: number[] }
  | { t: "slice"; v: RuntimeValue[] }
  | { t: "record"; v: Record<string, RuntimeValue> }
  | { t: "na" }
  | { t: "null" };

export type IdempotencyStatus = "started" | "completed";

export interface IdempotencyRecord {
  fingerprint: string;
  fn: string;
  status: IdempotencyStatus;
  result: RuntimeValue | null;
  createdAt: number;
  completedAt: number | null;
}

export interface DurableJournal {
  getStep(runKey: string, stepIdx: number): RuntimeValue | null;
  setStep(runKey: string, stepIdx: number, value: RuntimeValue): void;
  getCompleted(runKey: string): RuntimeValue | null;
  setCompleted(runKey: string, value: RuntimeValue): void;
  getIdempotency?(tenant: string, key: string): IdempotencyRecord | null;
  putIdempotency?(tenant: string, key: string, record: IdempotencyRecord): void;
}

export class MemoryJournal implements DurableJournal {
  private readonly steps = new Map<string, RuntimeValue>();
  private readonly completed = new Map<string, RuntimeValue>();
  private readonly idempotency = new Map<string, IdempotencyRecord>();

  getStep(runKey: string, stepIdx: number): RuntimeValue | null {
    return this.steps.get(`${runKey}#${stepIdx}`) ?? null;
  }

  setStep(runKey: string, stepIdx: number, value: RuntimeValue): void {
    this.steps.set(`${runKey}#${stepIdx}`, value);
  }

  getCompleted(runKey: string): RuntimeValue | null {
    return this.completed.get(runKey) ?? null;
  }

  setCompleted(runKey: string, value: RuntimeValue): void {
    this.completed.set(runKey, value);
  }

  getIdempotency(tenant: string, key: string): IdempotencyRecord | null {
    return this.idempotency.get(`${tenant}\0${key}`) ?? null;
  }

  putIdempotency(tenant: string, key: string, record: IdempotencyRecord): void {
    this.idempotency.set(`${tenant}\0${key}`, record);
  }
}

export type CircuitBreakerStatus = "closed" | "open" | "half_open";

export interface CircuitBreakerState {
  failures: number;
  open: boolean;
  status: CircuitBreakerStatus;
  openedAt: number;
  cooldownMs: number;
  halfOpenInFlight: boolean;
}

export const DEFAULT_BREAKER_COOLDOWN_MS = 1000;

export class CircuitBreakerRegistry {
  readonly states: Record<string, CircuitBreakerState> = {};

  constructor(readonly cooldownMs: number = DEFAULT_BREAKER_COOLDOWN_MS) {}

  snapshot(): Record<string, { status: CircuitBreakerStatus; failures: number; openedAt: number; cooldownMs: number }> {
    const out: Record<string, { status: CircuitBreakerStatus; failures: number; openedAt: number; cooldownMs: number }> = {};
    for (const [key, state] of Object.entries(this.states)) {
      out[key] = {
        status: state.status,
        failures: state.failures,
        openedAt: state.openedAt,
        cooldownMs: state.cooldownMs,
      };
    }
    return out;
  }

  load(snapshot: Record<string, Partial<CircuitBreakerState> & { failures?: number; open?: boolean }>): void {
    for (const key of Object.keys(this.states)) delete this.states[key];
    for (const [key, raw] of Object.entries(snapshot)) {
      this.states[key] = normalizeBreaker(raw, this.cooldownMs);
    }
  }
}

export interface NetRequest {
  connector: string;
  url: string;
  body: string;
}

export interface HttpTransportRequest {
  connector: string;
  url: string;
  body: string;
  timeoutMs: number;
  domain: string;
}

export type HttpTransport = (req: HttpTransportRequest) => RuntimeValue | Promise<RuntimeValue>;

export const DEFAULT_MAX_STEPS = 100_000;
export const DEFAULT_MAX_CALL_DEPTH = 256;

const I64_MIN = -9223372036854775808n;
const I64_MAX = 9223372036854775807n;
const I64_MASK = (1n << 64n) - 1n;

export interface HostState {
  tables: Record<string, Array<Record<string, RuntimeValue>>>;
  logs: string[];
  tenant: string;
  net: Array<{ connector: string; url: string; body: string }>;
  llm: Array<{ schema: string; prompt: string }>;
  charges: number;
  journal?: DurableJournal;
  breakers?: Record<string, CircuitBreakerState>;
  breakerRegistry?: CircuitBreakerRegistry;
  breakerCooldownMs?: number;
  netHandler?: (req: NetRequest) => RuntimeValue;
  httpTransport?: HttpTransport;
  maxSteps?: number;
  maxCallDepth?: number;
}

const FX_ALLOWS: Record<string, Set<string>> = {
  pure: new Set(),
  io: new Set(["log"]),
  net: new Set(["log", "net.post", "ai.infer"]),
  db_read: new Set(["log", "db.query"]),
  db_write: new Set(["log", "db.query"]),
  alloc: new Set(["log"]),
};

const FX_CALLEES: Record<string, Set<string>> = {
  pure: new Set(["pure"]),
  io: new Set(["pure", "io"]),
  alloc: new Set(["pure", "io", "alloc"]),
  net: new Set(["pure", "io", "net"]),
  db_read: new Set(["pure", "io", "alloc", "db_read"]),
  db_write: new Set(["pure", "io", "alloc", "db_read", "db_write"]),
};

const AI_INFER_COST = 0.001;
const DECLASSIFY_OPS = new Set(["hmac.sha256", "webhook.verify"]);

export interface RunOptions {
  fn?: string;
  args?: RuntimeValue[];
  host?: Partial<HostState>;
  preferWasm?: boolean;
  idempotencyKey?: string;
  journal?: DurableJournal;
  tenant?: string;
  netHandler?: (req: NetRequest) => RuntimeValue;
  httpTransport?: HttpTransport;
  failAtStep?: number;
  maxSteps?: number;
  maxCallDepth?: number;
}

export interface RunResult {
  ok: boolean;
  value: RuntimeValue | null;
  error: string | null;
  logs: string[];
  usedWasm: boolean;
  wasmMs: number | null;
  host: HostState;
  replayed?: boolean;
  journalSteps?: number;
  conflict?: boolean;
}

interface DurableRun {
  journal: DurableJournal;
  runKey: string;
  step: number;
  failAtStep?: number;
  replayed: boolean;
}

interface ExecCtx {
  durable: DurableRun | null;
  startedAt: number;
  budget: { steps: number };
  maxSteps: number;
  depth: number;
  maxCallDepth: number;
}

function normalizeLimit(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  const n = Math.floor(value);
  return n >= 1 ? n : fallback;
}

function wrapI64(v: bigint): bigint {
  let x = v & I64_MASK;
  if (x > I64_MAX) x -= 1n << 64n;
  return x;
}

function asI64(v: RuntimeValue): bigint {
  if (v.t === "i64") return wrapI64(v.v);
  return wrapI64(BigInt(Math.trunc(asNumber(v))));
}

class RuntimeFault extends Error {
  constructor(message: string, readonly transient: boolean) {
    super(message);
  }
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

function unwrapContractValue(v: RuntimeValue | null): RuntimeValue | null {
  if (!v) return null;
  if (v.t === "secret") return unwrapContractValue(v.v);
  return v;
}

function parseContractLiteral(raw: string): RuntimeValue | null {
  if (raw === "true") return { t: "bool", v: true };
  if (raw === "false") return { t: "bool", v: false };
  if (/^-?[0-9]+$/.test(raw)) {
    try { return { t: "i64", v: BigInt(raw) }; } catch { return null; }
  }
  if (/^-?[0-9]+\.[0-9]+$/.test(raw)) return { t: "f64", v: Number(raw) };
  return { t: "str", v: raw };
}

function compareContract(left: RuntimeValue, op: string, right: RuntimeValue): boolean {
  const l = unwrapContractValue(left);
  const r = unwrapContractValue(right);
  if (!l || !r) return false;
  if (l.t === "str" || r.t === "str") {
    const ls = l.t === "str" ? l.v : l.t === "i64" ? l.v.toString() : l.t === "f64" || l.t === "bool" ? String(l.v) : "";
    const rs = r.t === "str" ? r.v : r.t === "i64" ? r.v.toString() : r.t === "f64" || r.t === "bool" ? String(r.v) : "";
    if (op === "==") return ls === rs;
    if (op === "!=") return ls !== rs;
    if (op === ">") return ls > rs;
    if (op === ">=") return ls >= rs;
    if (op === "<") return ls < rs;
    if (op === "<=") return ls <= rs;
    return false;
  }
  if (l.t === "bool" || r.t === "bool") {
    const lb = l.t === "bool" ? l.v : Boolean(l.t === "i64" ? l.v !== 0n : l.t === "f64" ? l.v : false);
    const rb = r.t === "bool" ? r.v : Boolean(r.t === "i64" ? r.v !== 0n : r.t === "f64" ? r.v : false);
    if (op === "==") return lb === rb;
    if (op === "!=") return lb !== rb;
    return false;
  }
  if (l.t === "i64" && r.t === "i64") {
    if (op === ">") return l.v > r.v;
    if (op === ">=") return l.v >= r.v;
    if (op === "<") return l.v < r.v;
    if (op === "<=") return l.v <= r.v;
    if (op === "!=") return l.v !== r.v;
    return l.v === r.v;
  }
  const ln = l.t === "i64" ? Number(l.v) : l.t === "f64" ? l.v : NaN;
  const rn = r.t === "i64" ? Number(r.v) : r.t === "f64" ? r.v : NaN;
  if (op === ">") return ln > rn;
  if (op === ">=") return ln >= rn;
  if (op === "<") return ln < rn;
  if (op === "<=") return ln <= rn;
  if (op === "!=") return ln !== rn;
  return ln === rn;
}

function evalContract(expr: string, env: Map<string, RuntimeValue>, result: RuntimeValue | null): boolean {
  const m = expr.trim().match(/^([A-Za-z0-9_.]+)\s*(>=|<=|==|!=|>|<)\s*("[^"]*"|[A-Za-z0-9_.+-]+)$/);
  if (!m) return false;
  const leftName = m[1]!;
  const op = m[2]!;
  const rightRaw = m[3]!.startsWith("\"") ? m[3]!.slice(1, -1) : m[3]!;
  const left = unwrapContractValue(leftName === "result" || leftName === "ret" ? result : env.get(leftName) ?? null);
  if (!left) return false;
  const rightVal = env.get(rightRaw) ?? parseContractLiteral(rightRaw);
  if (!rightVal) return false;
  return compareContract(left, op, rightVal);
}

export function checkFnContracts(
  fn: FnNode,
  args: RuntimeValue[],
  kind: "pre" | "post",
  result: RuntimeValue | null,
): string | null {
  const env = new Map<string, RuntimeValue>();
  fn.params.filter((p) => !p.cap).forEach((p, i) => env.set(p.name, args[i] ?? { t: "null" }));
  for (const c of fn.contracts) {
    if (c.kind !== kind) continue;
    if (!evalContract(c.expr, env, result)) {
      return kind === "pre" ? `E230_CONTRACT_PRE: ${c.expr}` : `E231_CONTRACT_POST: ${c.expr}`;
    }
  }
  return null;
}

function resolve(op: Operand, env: Map<string, RuntimeValue>, ssa: Map<number, RuntimeValue>, host: HostState): RuntimeValue {
  if (op.kind === "ssa") {
    const v = ssa.get(op.index);
    if (!v) throw new Error(`use before def %${op.index}`);
    return v;
  }
  if (op.kind === "name") {
    if (op.name === "na") return { t: "na" };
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

function cellOf(row: Record<string, RuntimeValue>, column: string): RuntimeValue | undefined {
  if (row[column] !== undefined) return row[column];
  const bare = column.includes(".") ? column.slice(column.lastIndexOf(".") + 1) : column;
  return row[bare];
}

function predTable(column: string, fallback: string): string {
  return column.includes(".") ? column.slice(0, column.lastIndexOf(".")) : fallback;
}

function rowMatches(
  row: Record<string, RuntimeValue>,
  preds: QueryNode["preds"],
  q: QueryNode,
  args: RuntimeValue[],
  host: HostState,
): boolean {
  for (const p of preds) {
    const cell = cellOf(row, p.column);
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
}

function queryRows(q: QueryNode, args: RuntimeValue[], host: HostState): RuntimeValue {
  const rows = host.tables[q.table] ?? [];
  const joinedTables = new Set((q.joins ?? []).map((j) => j.table));
  const primaryPreds = q.preds.filter((p) => !joinedTables.has(predTable(p.column, q.table)));
  const visible = rows.filter((row) => {
    const tenant = row.tenant;
    return !tenant || tenant.t !== "str" || tenant.v === host.tenant;
  });
  const match = visible.filter((row) => rowMatches(row, primaryPreds, q, args, host));
  if (q.op === "insert" || q.op === "upsert") {
    const rec: Record<string, RuntimeValue> = {};
    q.columns.forEach((c, i) => {
      const pred = q.preds[i];
      if (pred?.kind === "eq_tenant") rec[c] = { t: "str", v: host.tenant };
      else if (pred?.kind === "eq_param") {
        const idx = q.params.findIndex((x) => x.name === pred.param);
        rec[c] = args[idx] ?? { t: "null" };
      } else rec[c] = args[i] ?? { t: "null" };
    });
    if (q.op === "upsert") {
      const pk = Object.keys(rec)[0];
      const idx = pk ? rows.findIndex((r) => {
        if (formatCell(r[pk]) !== formatCell(rec[pk])) return false;
        const rowHasTenant = r.tenant != null;
        const recHasTenant = rec.tenant != null;
        if (rowHasTenant || recHasTenant) {
          const rt = r.tenant;
          return !!rt && rt.t === "str" && rt.v === host.tenant;
        }
        return true;
      }) : -1;
      if (idx >= 0) rows[idx] = rec;
      else rows.push(rec);
    } else {
      rows.push(rec);
    }
    host.tables[q.table] = rows;
    return { t: "record", v: rec };
  }
  let out = match;
  for (const j of q.joins ?? []) {
    const right = host.tables[j.table] ?? [];
    const joined: Array<Record<string, RuntimeValue>> = [];
    const joinPreds = q.preds.filter((p) => predTable(p.column, q.table) === j.table);
    for (const row of out) {
      for (const other of right) {
        const lv = cellOf(row, j.left);
        const rv = cellOf(other, j.right);
        const tenant = other.tenant;
        if (tenant && tenant.t === "str" && tenant.v !== host.tenant) continue;
        if (!rowMatches(other, joinPreds, q, args, host)) continue;
        if (formatCell(lv) === formatCell(rv)) joined.push({ ...other, ...row });
      }
    }
    out = joined;
  }
  if ((q.groupBy ?? []).length) {
    const groups = new Map<string, Record<string, RuntimeValue>>();
    for (const row of out) {
      const key = (q.groupBy ?? []).map((c) => formatCell(row[c] ?? row[c.split(".").pop() ?? ""])).join("|");
      if (!groups.has(key)) groups.set(key, row);
    }
    out = [...groups.values()];
  }
  if ((q.orderBy ?? []).length) {
    const ord = q.orderBy[0]!;
    out = [...out].sort((a, b) => {
      const av = formatCell(a[ord.column] ?? a[ord.column.split(".").pop() ?? ""]);
      const bv = formatCell(b[ord.column] ?? b[ord.column.split(".").pop() ?? ""]);
      return ord.dir === "desc" ? bv.localeCompare(av) : av.localeCompare(bv);
    });
  }
  const start = q.offset ?? 0;
  const end = q.limit != null ? start + q.limit : undefined;
  out = out.slice(start, end);
  if ((q.joins ?? []).length || (q.groupBy ?? []).length || q.limit != null) {
    return { t: "slice", v: out.map((r) => ({ t: "record", v: r })) };
  }
  const first = out[0];
  if (!first) return { t: "result_err", v: { t: "str", v: "not_found" } };
  return { t: "record", v: first };
}

function formatCell(v: RuntimeValue | undefined): string {
  if (!v) return "";
  if (v.t === "str") return v.v;
  if (v.t === "f64") return String(v.v);
  if (v.t === "i64") return v.v.toString();
  return "";
}

function valueHasSecret(v: RuntimeValue): boolean {
  if (v.t === "secret") return true;
  if (v.t === "slice") return v.v.some(valueHasSecret);
  if (v.t === "record") return Object.values(v.v).some(valueHasSecret);
  if (v.t === "result_ok" || v.t === "result_err") return valueHasSecret(v.v);
  return false;
}

function wrapIfSecret(args: RuntimeValue[], produced: RuntimeValue): RuntimeValue {
  if (produced.t === "secret") return produced;
  if (args.some(valueHasSecret)) return { t: "secret", v: produced };
  return produced;
}

function redactValue(v: RuntimeValue): string {
  if (valueHasSecret(v)) return "[secret]";
  if (v.t === "str") return v.v;
  if (v.t === "f64" || v.t === "bool") return String(v.v);
  if (v.t === "i64") return v.v.toString();
  return JSON.stringify(v, (_k, val) => (typeof val === "bigint" ? val.toString() : val));
}

function netPayload(v: RuntimeValue): string {
  if (v.t === "secret") return netPayload(v.v);
  if (v.t === "str") return v.v;
  return JSON.stringify(v);
}

function assertNoSecret(v: RuntimeValue, sink: string): void {
  if (valueHasSecret(v)) throw new RuntimeFault(`secret value rejected by ${sink}`, false);
}

function assertFx(fn: FnNode, op: string): void {
  const allowed = FX_ALLOWS[fn.mode.fx] ?? new Set();
  if ((op === "log" || op === "net.post" || op === "db.query" || op === "ai.infer") && !allowed.has(op)) {
    throw new RuntimeFault(`fx=${fn.mode.fx} cannot invoke ${op}`, false);
  }
}

function assertCalleeFx(fn: FnNode, callee: FnNode): void {
  if (!(FX_CALLEES[fn.mode.fx] ?? new Set()).has(callee.mode.fx)) {
    throw new RuntimeFault(`fx=${fn.mode.fx} cannot call ${callee.name} with fx=${callee.mode.fx}`, false);
  }
}

function llmCapOf(fn: FnNode): { maxCost: number; timeoutMs: number } | null {
  for (const p of fn.params) {
    if (p.cap && p.type.kind === "llmcap" && p.type.maxCost > 0 && p.type.timeoutMs > 0) {
      return { maxCost: p.type.maxCost, timeoutMs: p.type.timeoutMs };
    }
  }
  return null;
}

function persistable(value: RuntimeValue): RuntimeValue {
  if (valueHasSecret(value)) {
    throw new RuntimeFault("secret value cannot be written to the durable journal", false);
  }
  return value;
}

function normalizeHost(host: string): string {
  let h = host.trim().toLowerCase();
  while (h.endsWith(".")) h = h.slice(0, -1);
  return h;
}

export function urlHostAllowed(url: string, domain: string): boolean {
  const allowed = normalizeHost(domain);
  if (!allowed) return false;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  if (parsed.username || parsed.password) return false;
  const host = normalizeHost(parsed.hostname);
  if (!host) return false;
  return host === allowed || host.endsWith(`.${allowed}`);
}

export function encodeRuntimeValue(v: RuntimeValue): string {
  return JSON.stringify(v, (_k, val) => (typeof val === "bigint" ? { $verlo_i64: val.toString() } : val));
}

export function decodeRuntimeValue(raw: string): RuntimeValue {
  return JSON.parse(raw, (_k, val) => {
    if (val && typeof val === "object" && "$verlo_i64" in val) return BigInt((val as { $verlo_i64: string }).$verlo_i64);
    return val;
  }) as RuntimeValue;
}

function stableArgsKey(args: RuntimeValue[]): string {
  return JSON.stringify(args, (_k, val) => (typeof val === "bigint" ? val.toString() : val));
}

export function requestFingerprint(fnName: string, args: RuntimeValue[]): string {
  return sha256Hex(`${fnName}\n${encodeRuntimeValue({ t: "slice", v: args })}`);
}

function wallMs(): number {
  return Date.now();
}

function breakerCooldownOf(host: HostState): number {
  const raw = host.breakerCooldownMs ?? host.breakerRegistry?.cooldownMs ?? DEFAULT_BREAKER_COOLDOWN_MS;
  return Number.isFinite(raw) && raw >= 0 ? raw : DEFAULT_BREAKER_COOLDOWN_MS;
}

function normalizeBreaker(
  raw: Partial<CircuitBreakerState> & { failures?: number; open?: boolean },
  cooldownMs: number,
): CircuitBreakerState {
  const failures = typeof raw.failures === "number" && Number.isFinite(raw.failures) ? Math.max(0, Math.floor(raw.failures)) : 0;
  const status: CircuitBreakerStatus = raw.status === "open" || raw.status === "half_open" || raw.status === "closed"
    ? raw.status
    : raw.open ? "open" : "closed";
  return {
    failures,
    open: status === "open" || status === "half_open",
    status,
    openedAt: typeof raw.openedAt === "number" && Number.isFinite(raw.openedAt) ? raw.openedAt : 0,
    cooldownMs: typeof raw.cooldownMs === "number" && Number.isFinite(raw.cooldownMs) ? raw.cooldownMs : cooldownMs,
    halfOpenInFlight: raw.halfOpenInFlight === true,
  };
}

function breakerStore(host: HostState): Record<string, CircuitBreakerState> {
  if (host.breakerRegistry) {
    host.breakers = host.breakerRegistry.states;
    return host.breakerRegistry.states;
  }
  if (!host.breakers) host.breakers = {};
  return host.breakers;
}

function breakerOf(host: HostState, key: string): CircuitBreakerState {
  const store = breakerStore(host);
  const cur = store[key];
  if (cur) {
    const normalized = normalizeBreaker(cur, breakerCooldownOf(host));
    store[key] = normalized;
    return normalized;
  }
  const created = normalizeBreaker({ failures: 0, open: false, status: "closed" }, breakerCooldownOf(host));
  store[key] = created;
  return created;
}

export function resetCircuitBreakers(host: HostState): void {
  host.breakers = {};
  if (host.breakerRegistry) host.breakerRegistry.load({});
}

function assertCircuitClosed(host: HostState, key: string): void {
  const b = breakerOf(host, key);
  if (b.status === "open") {
    const cooldown = b.cooldownMs || breakerCooldownOf(host);
    if (wallMs() - b.openedAt >= cooldown) {
      b.status = "half_open";
      b.open = true;
      b.halfOpenInFlight = true;
      return;
    }
    throw new RuntimeFault(`circuit breaker open for '${key}'`, false);
  }
  if (b.status === "half_open") {
    if (b.halfOpenInFlight) throw new RuntimeFault(`circuit breaker open for '${key}'`, false);
    b.halfOpenInFlight = true;
  }
}

function recordSuccess(host: HostState, key: string): void {
  const b = breakerOf(host, key);
  b.failures = 0;
  b.open = false;
  b.status = "closed";
  b.openedAt = 0;
  b.halfOpenInFlight = false;
}

function recordFailure(host: HostState, key: string, threshold: number): void {
  const b = breakerOf(host, key);
  b.failures += 1;
  b.halfOpenInFlight = false;
  if (b.status === "half_open" || (threshold > 0 && b.failures >= threshold)) {
    b.open = true;
    b.status = "open";
    b.openedAt = wallMs();
    b.cooldownMs = breakerCooldownOf(host);
  }
}

function checkTimeout(fn: FnNode, ctx: ExecCtx): void {
  const timeoutMs = fn.policy?.timeoutMs ?? 0;
  if (timeoutMs > 0 && nowMs() - ctx.startedAt > timeoutMs) {
    throw new RuntimeFault(`timeout after ${timeoutMs}ms in ${fn.name}`, true);
  }
}

async function withPolicy<T>(
  fn: FnNode,
  host: HostState,
  ctx: ExecCtx,
  keys: string[],
  execute: () => T | Promise<T>,
): Promise<T> {
  const retries = fn.policy?.retry ?? 0;
  const threshold = fn.policy?.circuitBreaker ?? 0;
  for (const key of keys) assertCircuitClosed(host, key);
  checkTimeout(fn, ctx);
  let last: unknown = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const value = await execute();
      checkTimeout(fn, ctx);
      for (const key of keys) recordSuccess(host, key);
      return value;
    } catch (err) {
      last = err;
      const transient = err instanceof RuntimeFault ? err.transient : true;
      if (!transient) throw err;
      for (const key of keys) recordFailure(host, key, threshold);
      const opened = keys.some((key) => breakerOf(host, key).status === "open");
      if (opened) throw new RuntimeFault(`circuit breaker open for '${keys[0]}'`, false);
      if (attempt === retries) break;
      checkTimeout(fn, ctx);
    }
  }
  throw last instanceof Error ? last : new Error(String(last));
}

function isDurableStep(op: string, iargs: Operand[], queries: Map<string, QueryNode>): boolean {
  if (op === "net.post" || op === "ai.infer") return true;
  if (op !== "db.query") return false;
  const qn = iargs[0]?.kind === "name" ? iargs[0].name : "";
  const q = queries.get(qn);
  return !!q && (q.op === "insert" || q.op === "upsert");
}

async function executeNetPost(
  fn: FnNode,
  mod: ModuleAst,
  iargs: Operand[],
  env: Map<string, RuntimeValue>,
  ssa: Map<number, RuntimeValue>,
  host: HostState,
): Promise<RuntimeValue> {
  const connector = iargs[0]?.kind === "name" ? iargs[0].name : "unknown";
  const url = resolve(iargs[1]!, env, ssa, host);
  const body = iargs[2] ? resolve(iargs[2], env, ssa, host) : { t: "str" as const, v: "" };
  const conn = mod.decls.find((d) => d.kind === "connector" && d.name === connector);
  const allowSecrets = conn?.kind === "connector" ? conn.allowSecrets : false;
  const domain = conn?.kind === "connector" ? conn.domain : "";
  if ((valueHasSecret(url) || valueHasSecret(body)) && !allowSecrets) {
    throw new RuntimeFault(`secret payload rejected for connector '${connector}'`, false);
  }
  const urlText = url.t === "str" || url.t === "secret" ? netPayload(url) : "";
  const bodyText = body.t === "str" || body.t === "secret" ? netPayload(body) : JSON.stringify(body);
  if (!domain || !urlHostAllowed(urlText, domain)) {
    throw new RuntimeFault(`connector '${connector}' domain '${domain}' rejected URL host`, false);
  }
  const req = { connector, url: urlText, body: bodyText };
  let produced: RuntimeValue = { t: "str", v: "ok" };
  if (host.httpTransport) {
    const timeoutMs = fn.policy?.timeoutMs && fn.policy.timeoutMs > 0 ? fn.policy.timeoutMs : 5000;
    produced = await host.httpTransport({ connector, url: urlText, body: bodyText, timeoutMs, domain });
  } else if (host.netHandler) {
    produced = host.netHandler(req);
  }
  host.net.push(req);
  return produced.t === "str" || produced.t === "record" || produced.t === "result_ok" || produced.t === "result_err"
    ? produced
    : { t: "str", v: formatValue(produced) };
}

async function runDurableStep(
  ctx: ExecCtx,
  execute: () => RuntimeValue | Promise<RuntimeValue>,
): Promise<RuntimeValue> {
  const durable = ctx.durable;
  if (!durable) return await execute();
  const k = durable.step++;
  const cached = durable.journal.getStep(durable.runKey, k);
  if (cached) {
    durable.replayed = true;
    return cached;
  }
  const produced = persistable(await execute());
  durable.journal.setStep(durable.runKey, k, produced);
  // Crash simulation happens after step k executes and persists, before step k+1.
  if (durable.failAtStep === k) {
    throw new RuntimeFault(`simulated crash after durable step ${k}`, false);
  }
  return produced;
}

async function interpretFn(
  fn: FnNode,
  mod: ModuleAst,
  args: RuntimeValue[],
  host: HostState,
  ctx: ExecCtx,
): Promise<RuntimeValue> {
  const env = new Map<string, RuntimeValue>();
  const valueParams = fn.params.filter((p) => !p.cap);
  valueParams.forEach((p, i) => env.set(p.name, args[i] ?? { t: "null" }));
  const preError = checkFnContracts(fn, args, "pre", null);
  if (preError) throw new Error(preError);
  const ssa = new Map<number, RuntimeValue>();
  const phiSeen = new Set<number>();
  const labels = new Map<string, number>();
  fn.body.forEach((ins, i) => { if (ins.kind === "label") labels.set(ins.name, i); });
  const queries = new Map(mod.decls.filter((d): d is QueryNode => d.kind === "query").map((q) => [q.name, q]));
  const fns = new Map(mod.decls.filter((d): d is FnNode => d.kind === "fn").map((f) => [f.name, f]));
  if (ctx.depth > ctx.maxCallDepth) {
    throw new Error(`call depth limit ${ctx.maxCallDepth} exceeded in ${fn.name}`);
  }
  const fnCtx: ExecCtx = { ...ctx, startedAt: nowMs() };

  let pc = 0;
  while (pc < fn.body.length) {
    if (++ctx.budget.steps > ctx.maxSteps) throw new Error(`step limit ${ctx.maxSteps} exceeded`);
    checkTimeout(fn, fnCtx);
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
    if (ins.kind === "br") {
      const t = labels.get(ins.target);
      if (t === undefined) throw new Error(`missing label ${ins.target}`);
      pc = t;
      continue;
    }
    if (ins.kind === "ret") {
      const value = ins.value ? resolve(ins.value, env, ssa, host) : { t: "null" as const };
      if (valueHasSecret(value) && !isSecretType(fn.ret)) {
        throw new RuntimeFault("secret value returned from function", false);
      }
      const postError = checkFnContracts(fn, args, "post", value);
      if (postError) throw new Error(postError);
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
      const av = asI64(a);
      const bv = asI64(b);
      produced = { t: "i64", v: wrapI64(op === "add.i64" ? av + bv : op === "sub.i64" ? av - bv : av * bv) };
    } else if (op === "lt.f64" || op === "gt.f64") {
      const a = asNumber(resolve(iargs[0]!, env, ssa, host));
      const b = asNumber(resolve(iargs[1]!, env, ssa, host));
      produced = { t: "bool", v: op === "lt.f64" ? a < b : a > b };
    } else if (op === "lt.i64" || op === "gt.i64" || op === "div.i64" || op === "rem.i64") {
      const a = resolve(iargs[0]!, env, ssa, host);
      const b = resolve(iargs[1]!, env, ssa, host);
      const av = asI64(a);
      const bv = asI64(b);
      if (op === "lt.i64") produced = { t: "bool", v: av < bv };
      else if (op === "gt.i64") produced = { t: "bool", v: av > bv };
      else if (op === "div.i64") {
        if (bv === 0n) throw new Error("i64 division by zero");
        if (av === I64_MIN && bv === -1n) throw new Error("i64 division overflow");
        produced = { t: "i64", v: wrapI64(av / bv) };
      } else {
        if (bv === 0n) throw new Error("i64 remainder by zero");
        produced = { t: "i64", v: av === I64_MIN && bv === -1n ? 0n : wrapI64(av % bv) };
      }
    } else if (op === "phi") {
      const dest = ins.kind === "assign" ? ins.dest : -1;
      if (!phiSeen.has(dest)) {
        phiSeen.add(dest);
        produced = resolve(iargs[0]!, env, ssa, host);
      } else {
        produced = resolve(iargs[1]!, env, ssa, host);
      }
    } else if (op === "eq.i64") {
      const a = resolve(iargs[0]!, env, ssa, host);
      const b = resolve(iargs[1]!, env, ssa, host);
      const av = asI64(a);
      const bv = asI64(b);
      produced = { t: "bool", v: av === bv };
    } else if (op === "fold.add.f64") {
      const sl = resolve(iargs[0]!, env, ssa, host);
      const arr = sl.t === "slice_f64" ? sl.v : sl.t === "slice" ? asNums(sl) : [];
      produced = { t: "f64", v: arr.reduce((s, x) => s + x, 0) };
    } else if (op === "call") {
      const name = iargs[0]?.kind === "name" ? iargs[0].name : "";
      const callee = fns.get(name);
      if (!callee) throw new Error(`unknown fn ${name}`);
      assertCalleeFx(fn, callee);
      const cargs = iargs.slice(1).map((a) => resolve(a, env, ssa, host));
      const valueParams = callee.params.filter((p) => !p.cap);
      valueParams.forEach((p, i) => {
        const arg = cargs[i];
        if (arg && valueHasSecret(arg) && !isSecretType(p.type)) {
          throw new RuntimeFault(`secret value passed to non-secret parameter '${p.name}' of ${callee.name}`, false);
        }
      });
      produced = await interpretFn(callee, mod, cargs, host, { ...ctx, depth: ctx.depth + 1 });
    } else if (op === "try") {
      const r = resolve(iargs[0]!, env, ssa, host);
      if (r.t === "result_err") throw new Error(r.v.t === "str" ? r.v.v : "error");
      produced = r.t === "result_ok" ? r.v : r;
    } else if (op === "log") {
      assertFx(fn, "log");
      const v = resolve(iargs[0]!, env, ssa, host);
      const text = redactValue(v);
      host.logs.push(text);
      produced = { t: "str", v: text };
    } else if (op === "net.post") {
      assertFx(fn, "net.post");
      const connector = iargs[0]?.kind === "name" ? iargs[0].name : "unknown";
      produced = await runDurableStep(ctx, () => withPolicy(fn, host, fnCtx, [fn.name, connector], () => (
        executeNetPost(fn, mod, iargs, env, ssa, host)
      )));
    } else if (op === "db.query") {
      assertFx(fn, "db.query");
      const qn = iargs[0]?.kind === "name" ? iargs[0].name : "";
      const q = queries.get(qn);
      if (!q) throw new Error(`unknown query ${qn}`);
      const qargs = iargs.slice(1).map((a) => resolve(a, env, ssa, host));
      q.params.forEach((param, i) => {
        const arg = qargs[i];
        if (arg && valueHasSecret(arg) && !isSecretType(param.type)) {
          throw new RuntimeFault(`secret value passed to non-secret query parameter '${param.name}' of ${q.name}`, false);
        }
      });
      const exec = () => withPolicy(fn, host, fnCtx, [fn.name], () => queryRows(q, qargs, host));
      produced = isDurableStep(op, iargs, queries) ? await runDurableStep(ctx, exec) : await exec();
    } else if (op === "ai.infer") {
      assertFx(fn, "ai.infer");
      const cap = llmCapOf(fn);
      if (!cap) throw new RuntimeFault("ai.infer requires an LlmCap<max_cost, timeout> parameter", false);
      const prompt = iargs[1] ? resolve(iargs[1], env, ssa, host) : iargs[0] ? resolve(iargs[0], env, ssa, host) : { t: "str" as const, v: "" };
      assertNoSecret(prompt, "ai.infer");
      if (host.charges + AI_INFER_COST > cap.maxCost) {
        throw new RuntimeFault(`ai.infer exceeded LlmCap max_cost ${cap.maxCost}`, false);
      }
      produced = await runDurableStep(ctx, () => withPolicy(fn, host, fnCtx, [fn.name], () => {
        host.charges += AI_INFER_COST;
        const promptText = prompt.t === "str" ? prompt.v : redactValue(prompt);
        host.llm.push({ schema: schema ?? "", prompt: promptText });
        return { t: "record", v: { schema: { t: "str", v: schema ?? "" }, text: { t: "str", v: "inferred" } } };
      }));
    } else if (isStdlibOp(op)) {
      const rawNames = iargs.map((a) => a.kind === "name" ? a.name : "");
      const vals = iargs.map((a) => {
        if (a.kind === "name" && fns.has(a.name)) return { t: "str" as const, v: a.name };
        if (a.kind === "name" && queries.has(a.name)) return { t: "str" as const, v: a.name };
        return resolve(a, env, ssa, host);
      });
      if (op === "db.query_batch") {
        assertFx(fn, "db.query");
        const qn = rawNames[0] ?? "";
        const q = queries.get(qn);
        if (q) {
          for (const key of vals.slice(1)) {
            const first = q.params[0];
            if (first && valueHasSecret(key) && !isSecretType(first.type)) {
              throw new RuntimeFault(`secret value passed to non-secret query parameter '${first.name}' of ${q.name}`, false);
            }
          }
        }
      }
      const got = await evalStdlib(op, vals, rawNames, {
        callFn: async (name, cargs) => {
          const callee = fns.get(name);
          if (!callee) throw new Error(`unknown fn ${name}`);
          assertCalleeFx(fn, callee);
          return interpretFn(callee, mod, cargs, host, { ...ctx, depth: ctx.depth + 1 });
        },
        queryBatch: (name, keys) => {
          const q = queries.get(name);
          if (!q) throw new Error(`unknown query ${name}`);
          return { t: "slice", v: keys.map((k) => queryRows(q, [k], host)) };
        },
      });
      if (got) produced = DECLASSIFY_OPS.has(op) ? got : wrapIfSecret(vals, got);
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
        {
          id: { t: "str", v: "ch_2" },
          tenant: { t: "str", v: "t1" },
          customer: { t: "str", v: "cust_9" },
          amount: { t: "f64", v: 18 },
        },
        {
          id: { t: "str", v: "ch_3" },
          tenant: { t: "str", v: "t2" },
          customer: { t: "str", v: "cust_2" },
          amount: { t: "f64", v: 9 },
        },
      ],
      customers: [
        {
          id: { t: "str", v: "cust_9" },
          tenant: { t: "str", v: "t1" },
          name: { t: "str", v: "Ada" },
        },
      ],
    },
    logs: [],
    tenant: "t1",
    net: [],
    llm: [],
    charges: 0,
  };
}

function mergeHost(opts: RunOptions): HostState {
  const base = defaultHost();
  const partial = opts.host;
  const host: HostState = partial
    ? {
        tables: partial.tables ?? base.tables,
        logs: partial.logs ?? [],
        tenant: partial.tenant ?? base.tenant,
        net: partial.net ?? [],
        llm: partial.llm ?? [],
        charges: partial.charges ?? 0,
      }
    : base;
  if (partial) {
    // Reuse the caller-owned host object so journals and circuit breakers survive retries.
    partial.tables = host.tables;
    partial.logs = host.logs;
    partial.tenant = host.tenant;
    partial.net = host.net;
    partial.llm = host.llm;
    partial.charges = host.charges;
  }
  const target = (partial ?? host) as HostState;
  target.tenant = opts.tenant ?? target.tenant;
  if (partial?.journal) target.journal = partial.journal;
  if (partial?.breakers) target.breakers = partial.breakers;
  if (partial?.breakerRegistry) {
    target.breakerRegistry = partial.breakerRegistry;
    target.breakers = partial.breakerRegistry.states;
  }
  if (partial?.breakerCooldownMs !== undefined) target.breakerCooldownMs = partial.breakerCooldownMs;
  if (partial?.maxSteps !== undefined) target.maxSteps = partial.maxSteps;
  if (partial?.maxCallDepth !== undefined) target.maxCallDepth = partial.maxCallDepth;
  if (opts.journal) target.journal = opts.journal;
  if (opts.maxSteps !== undefined) target.maxSteps = opts.maxSteps;
  if (opts.maxCallDepth !== undefined) target.maxCallDepth = opts.maxCallDepth;
  const handler = opts.netHandler ?? partial?.netHandler;
  if (handler) target.netHandler = handler;
  const transport = opts.httpTransport ?? partial?.httpTransport;
  if (transport) target.httpTransport = transport;
  return target;
}

function defaultArgs(fn: FnNode): RuntimeValue[] {
  return fn.params.filter((p) => !p.cap).map((p) => defaultArg(p.type));
}

function defaultArg(type: TypeNode): RuntimeValue {
  if (type.kind === "prim" && type.name === "f64") return { t: "f64", v: 1 };
  if (type.kind === "prim" && type.name === "i64") return { t: "i64", v: 1n };
  if (type.kind === "prim" && type.name === "bool") return { t: "bool", v: true };
  if (type.kind === "slice" && type.inner.kind === "prim" && type.inner.name === "str") {
    return { t: "slice", v: [{ t: "str", v: "a" }, { t: "str", v: "b" }] };
  }
  if (type.kind === "slice") return { t: "slice_f64", v: [1, 2, 3, 4] };
  if (type.kind === "named" && type.name === "frame") {
    return { t: "slice", v: [
      { t: "record", v: { region: { t: "str", v: "west" }, amount: { t: "f64", v: 10 } } },
      { t: "record", v: { region: { t: "str", v: "east" }, amount: { t: "f64", v: 4 } } },
    ] };
  }
  if (type.kind === "result") return { t: "result_ok", v: { t: "f64", v: 1 } };
  if (type.kind === "secret") return { t: "secret", v: { t: "str", v: "s3cr3t" } };
  return { t: "str", v: "x" };
}

export async function runModule(
  mod: ModuleAst,
  opts: RunOptions = {},
): Promise<RunResult> {
  const host = mergeHost(opts);
  const fns = mod.decls.filter((d): d is FnNode => d.kind === "fn");
  const fn = (opts.fn ? fns.find((f) => f.name === opts.fn) : fns[0]) ?? null;
  if (!fn) {
    return { ok: false, value: null, error: "no function to run", logs: host.logs, usedWasm: false, wasmMs: null, host };
  }
  const args = opts.args ?? defaultArgs(fn);
  const journaling = fn.durable && (!!opts.journal || !!opts.idempotencyKey || !!host.journal);
  if (journaling && !host.journal) host.journal = new MemoryJournal();

  let durable: DurableRun | null = null;
  if (journaling && host.journal) {
    const idem = opts.idempotencyKey ?? stableArgsKey(args);
    const runKey = `${host.tenant}:${fn.name}:${idem}`;
    const fingerprint = requestFingerprint(fn.name, args);
    const existing = host.journal.getIdempotency?.(host.tenant, idem) ?? null;
    if (existing && existing.fingerprint !== fingerprint) {
      return {
        ok: false,
        value: null,
        error: "IDEMPOTENCY_CONFLICT",
        logs: host.logs,
        usedWasm: false,
        wasmMs: null,
        host,
        replayed: false,
        journalSteps: 0,
        conflict: true,
      };
    }
    const completed = existing?.status === "completed" && existing.result
      ? existing.result
      : host.journal.getCompleted(runKey);
    if (completed) {
      if (host.journal.putIdempotency && !existing) {
        const now = wallMs();
        host.journal.putIdempotency(host.tenant, idem, {
          fingerprint,
          fn: fn.name,
          status: "completed",
          result: persistable(completed),
          createdAt: now,
          completedAt: now,
        });
      }
      return {
        ok: true,
        value: completed,
        error: null,
        logs: host.logs,
        usedWasm: false,
        wasmMs: null,
        host,
        replayed: true,
        journalSteps: 0,
      };
    }
    if (host.journal.putIdempotency && !existing) {
      host.journal.putIdempotency(host.tenant, idem, {
        fingerprint,
        fn: fn.name,
        status: "started",
        result: null,
        createdAt: wallMs(),
        completedAt: null,
      });
    }
    durable = { journal: host.journal, runKey, step: 0, replayed: false };
    if (opts.failAtStep !== undefined) durable.failAtStep = opts.failAtStep;
  }

  const preferWasm = opts.preferWasm !== false && !journaling;
  if (preferWasm) {
    let wasmReady = false;
    try {
      const wasm = emitWasm(mod);
      const exp = wasm.exports.find((e) => e.name === fn.name);
      if (exp && wasmMagicOk(wasm.bytes)) {
        const preError = checkFnContracts(fn, args, "pre", null);
        if (preError) {
          return { ok: false, value: null, error: preError, logs: host.logs, usedWasm: false, wasmMs: null, host };
        }
        wasmReady = true;
        const t0 = nowMs();
        let result: number | bigint;
        if (exp.kind === "fold") {
          const slice = args.find((a) => a.t === "slice_f64");
          const data = slice && slice.t === "slice_f64" ? slice.v : [1, 2, 3, 4];
          result = await runWasmExport(wasm.bytes, fn.name, [0, data.length], Float64Array.from(data));
        } else {
          const nums = args.map((a) => (a.t === "i64" ? a.v : a.t === "bool" ? (a.v ? 1 : 0) : asNumber(a)));
          result = await runWasmExport(wasm.bytes, fn.name, nums);
        }
        const wasmMs = nowMs() - t0;
        const value: RuntimeValue = typeof result === "bigint"
          ? { t: "i64", v: wrapI64(result) }
          : exp.result === "i32"
            ? { t: "bool", v: result !== 0 }
            : exp.result === "i64"
              ? { t: "i64", v: wrapI64(BigInt(result)) }
              : { t: "f64", v: Number(result) };
        const postError = checkFnContracts(fn, args, "post", value);
        if (postError) {
          return { ok: false, value: null, error: postError, logs: host.logs, usedWasm: true, wasmMs, host };
        }
        return { ok: true, value, error: null, logs: host.logs, usedWasm: true, wasmMs, host };
      }
    } catch (err) {
      if (wasmReady) {
        return {
          ok: false,
          value: null,
          error: err instanceof Error ? err.message : String(err),
          logs: host.logs,
          usedWasm: true,
          wasmMs: null,
          host,
        };
      }
    }
  }

  try {
    const maxSteps = normalizeLimit(host.maxSteps ?? opts.maxSteps, DEFAULT_MAX_STEPS);
    const maxCallDepth = normalizeLimit(host.maxCallDepth ?? opts.maxCallDepth, DEFAULT_MAX_CALL_DEPTH);
    const value = await interpretFn(fn, mod, args, host, {
      durable,
      startedAt: nowMs(),
      budget: { steps: 0 },
      maxSteps,
      depth: 1,
      maxCallDepth,
    });
    if (durable) {
      const stored = persistable(value);
      durable.journal.setCompleted(durable.runKey, stored);
      const idem = opts.idempotencyKey ?? stableArgsKey(args);
      if (durable.journal.putIdempotency) {
        const prior = durable.journal.getIdempotency?.(host.tenant, idem);
        const now = wallMs();
        durable.journal.putIdempotency(host.tenant, idem, {
          fingerprint: requestFingerprint(fn.name, args),
          fn: fn.name,
          status: "completed",
          result: stored,
          createdAt: prior?.createdAt ?? now,
          completedAt: now,
        });
      }
    }
    const result: RunResult = {
      ok: true,
      value,
      error: null,
      logs: host.logs,
      usedWasm: false,
      wasmMs: null,
      host,
    };
    if (durable) {
      result.replayed = durable.replayed;
      result.journalSteps = durable.step;
    }
    return result;
  } catch (err) {
    const result: RunResult = {
      ok: false,
      value: null,
      error: err instanceof Error ? err.message : String(err),
      logs: host.logs,
      usedWasm: false,
      wasmMs: null,
      host,
    };
    if (durable) {
      result.replayed = durable.replayed;
      result.journalSteps = durable.step;
    }
    return result;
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
  if (v.t === "slice") return `[${v.v.map(formatValue).join(", ")}]`;
  if (v.t === "na") return "NA";
  if (v.t === "record") return JSON.stringify(Object.fromEntries(Object.entries(v.v).map(([k, val]) => [k, formatValue(val)])));
  if (v.t === "result_ok") return `ok(${formatValue(v.v)})`;
  if (v.t === "result_err") return `err(${formatValue(v.v)})`;
  return "null";
}
