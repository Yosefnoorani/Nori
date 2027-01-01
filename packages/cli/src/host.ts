import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { approvalOptions, inspectApproval, printApprovalDiagnostic, type ApprovalOptions } from "./approval.js";
import { DatabaseSync } from "node:sqlite";
import {
  CircuitBreakerRegistry,
  checkSource,
  decodeRuntimeValue,
  encodeRuntimeValue,
  parse,
  runModule,
  urlHostAllowed,
  type CircuitBreakerState,
  type DurableJournal,
  type FnNode,
  type HostState,
  type HttpTransport,
  type HttpTransportRequest,
  type IdempotencyRecord,
  type ModuleAst,
  type RuntimeValue,
  type QueryNode,
  type RouteNode,
  type TableNode,
  type TypeNode,
} from "@verlo/core";

const COMPLETED_STEP = -1;
const SCHEMA_VERSION = 2;
export const MAX_REQUEST_BODY_BYTES = 1_000_000;
export const DEFAULT_HEADERS_TIMEOUT_MS = 10_000;
export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
export const DEFAULT_KEEPALIVE_TIMEOUT_MS = 5_000;

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

function applySqlitePragmas(db: DatabaseSync): void {
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA busy_timeout = 5000");
  db.exec("PRAGMA synchronous = NORMAL");
  db.exec("PRAGMA foreign_keys = ON");
}

function schemaVersion(db: DatabaseSync): number {
  const row = db.prepare("PRAGMA user_version").get() as { user_version: number } | undefined;
  return row?.user_version ?? 0;
}

function migrateSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS _verlo_tables (
      table_name TEXT NOT NULL,
      tenant TEXT NOT NULL,
      row_idx INTEGER NOT NULL,
      row_json TEXT NOT NULL,
      PRIMARY KEY (table_name, tenant, row_idx)
    );
    CREATE TABLE IF NOT EXISTS _verlo_journal (
      run_key TEXT NOT NULL,
      step_idx INTEGER NOT NULL,
      value_json TEXT NOT NULL,
      PRIMARY KEY (run_key, step_idx)
    );
    CREATE TABLE IF NOT EXISTS _verlo_idempotency (
      tenant TEXT NOT NULL,
      idem_key TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      fn_name TEXT NOT NULL,
      status TEXT NOT NULL,
      result_json TEXT,
      created_at INTEGER NOT NULL,
      completed_at INTEGER,
      PRIMARY KEY (tenant, idem_key)
    );
    CREATE TABLE IF NOT EXISTS _verlo_breakers (
      breaker_key TEXT PRIMARY KEY,
      failures INTEGER NOT NULL,
      status TEXT NOT NULL,
      opened_at INTEGER NOT NULL,
      cooldown_ms INTEGER NOT NULL
    );
  `);
  if (schemaVersion(db) < SCHEMA_VERSION) {
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  }
}

export class SqliteJournal implements DurableJournal {
  constructor(private readonly db: DatabaseSync) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS _verlo_journal (
        run_key TEXT NOT NULL,
        step_idx INTEGER NOT NULL,
        value_json TEXT NOT NULL,
        PRIMARY KEY (run_key, step_idx)
      )
    `);
  }

  getStep(runKey: string, stepIdx: number): RuntimeValue | null {
    const row = this.db.prepare(
      "SELECT value_json FROM _verlo_journal WHERE run_key = ? AND step_idx = ?",
    ).get(runKey, stepIdx) as { value_json: string } | undefined;
    return row ? decodeRuntimeValue(row.value_json) : null;
  }

  setStep(runKey: string, stepIdx: number, value: RuntimeValue): void {
    this.db.prepare(
      `INSERT INTO _verlo_journal (run_key, step_idx, value_json) VALUES (?, ?, ?)
       ON CONFLICT(run_key, step_idx) DO UPDATE SET value_json = excluded.value_json`,
    ).run(runKey, stepIdx, encodeRuntimeValue(value));
  }

  getCompleted(runKey: string): RuntimeValue | null {
    return this.getStep(runKey, COMPLETED_STEP);
  }

  setCompleted(runKey: string, value: RuntimeValue): void {
    this.setStep(runKey, COMPLETED_STEP, value);
  }

  getIdempotency(tenant: string, key: string): IdempotencyRecord | null {
    const row = this.db.prepare(
      `SELECT fingerprint, fn_name, status, result_json, created_at, completed_at
       FROM _verlo_idempotency WHERE tenant = ? AND idem_key = ?`,
    ).get(tenant, key) as {
      fingerprint: string;
      fn_name: string;
      status: string;
      result_json: string | null;
      created_at: number;
      completed_at: number | null;
    } | undefined;
    if (!row) return null;
    return {
      fingerprint: row.fingerprint,
      fn: row.fn_name,
      status: row.status === "completed" ? "completed" : "started",
      result: row.result_json ? decodeRuntimeValue(row.result_json) : null,
      createdAt: row.created_at,
      completedAt: row.completed_at,
    };
  }

  putIdempotency(tenant: string, key: string, record: IdempotencyRecord): void {
    this.db.prepare(
      `INSERT INTO _verlo_idempotency
        (tenant, idem_key, fingerprint, fn_name, status, result_json, created_at, completed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(tenant, idem_key) DO UPDATE SET
         fingerprint = excluded.fingerprint,
         fn_name = excluded.fn_name,
         status = excluded.status,
         result_json = excluded.result_json,
         created_at = excluded.created_at,
         completed_at = excluded.completed_at`,
    ).run(
      tenant,
      key,
      record.fingerprint,
      record.fn,
      record.status,
      record.result ? encodeRuntimeValue(record.result) : null,
      record.createdAt,
      record.completedAt,
    );
  }

  listSteps(runKey: string): Array<{ stepIdx: number; value: RuntimeValue }> {
    const rows = this.db.prepare(
      "SELECT step_idx, value_json FROM _verlo_journal WHERE run_key = ? ORDER BY step_idx",
    ).all(runKey) as Array<{ step_idx: number; value_json: string }>;
    return rows.map((row) => ({ stepIdx: row.step_idx, value: decodeRuntimeValue(row.value_json) }));
  }
}

export interface JournalRunSummary {
  tenant: string;
  key: string;
  fn: string;
  status: string;
  createdAt: number | null;
  completedAt: number | null;
}

export interface JournalInspectResult {
  tenant: string;
  key: string;
  fn: string | null;
  status: string | null;
  createdAt: number | null;
  completedAt: number | null;
  result: unknown;
  steps: Array<{ step: number; status: string; value: unknown }>;
}

export class SqliteRuntimeHost {
  readonly dbPath: string;
  readonly journal: SqliteJournal;
  private readonly db: DatabaseSync;
  private closed = false;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    this.db = new DatabaseSync(dbPath);
    applySqlitePragmas(this.db);
    migrateSchema(this.db);
    this.journal = new SqliteJournal(this.db);
  }

  pragmas(): { journal_mode: string; busy_timeout: number; synchronous: number; user_version: number } {
    const journal = this.db.prepare("PRAGMA journal_mode").get() as { journal_mode: string };
    const busy = this.db.prepare("PRAGMA busy_timeout").get() as { timeout: number };
    const sync = this.db.prepare("PRAGMA synchronous").get() as { synchronous: number };
    return {
      journal_mode: String(journal.journal_mode).toLowerCase(),
      busy_timeout: Number(busy.timeout),
      synchronous: Number(sync.synchronous),
      user_version: schemaVersion(this.db),
    };
  }

  ping(): boolean {
    if (this.closed) return false;
    const row = this.db.prepare("SELECT 1 AS ok").get() as { ok: number } | undefined;
    return row?.ok === 1;
  }

  loadTables(mod: ModuleAst): Record<string, Array<Record<string, RuntimeValue>>> {
    const tables: Record<string, Array<Record<string, RuntimeValue>>> = {};
    for (const d of mod.decls) {
      if (d.kind === "table") tables[d.name] = [];
    }
    const rows = this.db.prepare(
      "SELECT table_name, tenant, row_idx, row_json FROM _verlo_tables ORDER BY table_name, tenant, row_idx",
    ).all() as Array<{ table_name: string; tenant: string; row_idx: number; row_json: string }>;
    for (const row of rows) {
      const decoded = decodeRuntimeValue(row.row_json);
      const rec = decoded.t === "record" ? decoded.v : {};
      if (!tables[row.table_name]) tables[row.table_name] = [];
      tables[row.table_name]!.push(rec);
    }
    return tables;
  }

  private readonly snapshots = new WeakMap<HostState, Map<string, string[]>>();

  private snapshotTenantRows(tables: Record<string, Array<Record<string, RuntimeValue>>>, tenant: string): Map<string, string[]> {
    const snap = new Map<string, string[]>();
    for (const [table, rows] of Object.entries(tables)) {
      const encoded: string[] = [];
      for (const rec of rows) {
        const t = rec.tenant?.t === "str" ? rec.tenant.v : tenant;
        if (t !== tenant) continue;
        encoded.push(encodeRuntimeValue({ t: "record", v: rec }));
      }
      snap.set(table, encoded);
    }
    return snap;
  }

  hostState(mod: ModuleAst, tenant: string, extras?: Partial<HostState>): HostState {
    const tables = this.loadTables(mod);
    const host: HostState = {
      tables,
      logs: [],
      tenant,
      net: [],
      llm: [],
      charges: 0,
      journal: this.journal,
    };
    if (extras?.breakerRegistry) {
      host.breakerRegistry = extras.breakerRegistry;
      host.breakers = extras.breakerRegistry.states;
    }
    if (extras?.breakerCooldownMs !== undefined) host.breakerCooldownMs = extras.breakerCooldownMs;
    if (extras?.httpTransport) host.httpTransport = extras.httpTransport;
    if (extras?.netHandler) host.netHandler = extras.netHandler;
    this.snapshots.set(host, this.snapshotTenantRows(tables, tenant));
    return host;
  }

  flush(host: HostState): void {
    const snap = this.snapshots.get(host);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const existingByTable = new Map<string, string[]>();
      if (snap) {
        const existingRows = this.db
          .prepare("SELECT table_name, row_json FROM _verlo_tables WHERE tenant = ? ORDER BY table_name, row_idx")
          .all(host.tenant) as Array<{ table_name: string; row_json: string }>;
        for (const r of existingRows) {
          if (!existingByTable.has(r.table_name)) existingByTable.set(r.table_name, []);
          existingByTable.get(r.table_name)!.push(r.row_json);
        }
      }

      const nextByTable = new Map<string, string[]>();
      const allTables = new Set<string>([...Object.keys(host.tables), ...existingByTable.keys()]);
      for (const table of allTables) {
        const after: string[] = [];
        for (const rec of host.tables[table] ?? []) {
          const tenant = rec.tenant?.t === "str" ? rec.tenant.v : host.tenant;
          if (tenant !== host.tenant) continue;
          after.push(encodeRuntimeValue({ t: "record", v: rec }));
        }
        if (!snap) {
          nextByTable.set(table, after);
          continue;
        }
        const before = snap.get(table) ?? [];
        const current = [...(existingByTable.get(table) ?? [])];
        // Build multiset diff (before -> after) so concurrent inserts by other hosts are never lost.
        const beforeCount = new Map<string, number>();
        for (const row of before) beforeCount.set(row, (beforeCount.get(row) ?? 0) + 1);
        const afterCount = new Map<string, number>();
        for (const row of after) afterCount.set(row, (afterCount.get(row) ?? 0) + 1);

        // Remove rows that were in our snapshot but removed by this host.
        const toRemove = new Map<string, number>();
        for (const [row, count] of beforeCount) {
          const remain = afterCount.get(row) ?? 0;
          if (count > remain) toRemove.set(row, count - remain);
        }
        const merged: string[] = [];
        for (const row of current) {
          const rem = toRemove.get(row) ?? 0;
          if (rem > 0) {
            toRemove.set(row, rem - 1);
            continue;
          }
          merged.push(row);
        }
        // Append rows added/updated by this host (deduping identical idempotent inserts).
        const mergedCount = new Map<string, number>();
        for (const row of merged) mergedCount.set(row, (mergedCount.get(row) ?? 0) + 1);
        for (const row of after) {
          const prev = beforeCount.get(row) ?? 0;
          const cur = afterCount.get(row) ?? 0;
          if (cur > prev) {
            beforeCount.set(row, prev + 1);
            merged.push(row);
          }
        }
        nextByTable.set(table, merged);
      }

      this.db.prepare("DELETE FROM _verlo_tables WHERE tenant = ?").run(host.tenant);
      const insert = this.db.prepare(
        "INSERT INTO _verlo_tables (table_name, tenant, row_idx, row_json) VALUES (?, ?, ?, ?)",
      );
      for (const [table, rows] of nextByTable) {
        rows.forEach((rowJson, idx) => {
          insert.run(table, host.tenant, idx, rowJson);
        });
      }
      this.db.exec("COMMIT");
      this.snapshots.set(host, nextByTable);
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  loadBreakers(registry: CircuitBreakerRegistry): void {
    const rows = this.db.prepare(
      "SELECT breaker_key, failures, status, opened_at, cooldown_ms FROM _verlo_breakers",
    ).all() as Array<{
      breaker_key: string;
      failures: number;
      status: string;
      opened_at: number;
      cooldown_ms: number;
    }>;
    const snapshot: Record<string, Partial<CircuitBreakerState> & { failures?: number; open?: boolean }> = {};
    for (const row of rows) {
      snapshot[row.breaker_key] = {
        failures: row.failures,
        status: row.status === "open" || row.status === "half_open" ? row.status : "closed",
        open: row.status === "open" || row.status === "half_open",
        openedAt: row.opened_at,
        cooldownMs: row.cooldown_ms,
        halfOpenInFlight: false,
      };
    }
    registry.load(snapshot);
  }

  saveBreakers(registry: CircuitBreakerRegistry): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.exec("DELETE FROM _verlo_breakers");
      const insert = this.db.prepare(
        "INSERT INTO _verlo_breakers (breaker_key, failures, status, opened_at, cooldown_ms) VALUES (?, ?, ?, ?, ?)",
      );
      for (const [key, state] of Object.entries(registry.states)) {
        insert.run(key, state.failures, state.status, state.openedAt, state.cooldownMs);
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  listJournal(tenant?: string): JournalRunSummary[] {
    const rows = tenant
      ? this.db.prepare(
        `SELECT tenant, idem_key, fn_name, status, created_at, completed_at
         FROM _verlo_idempotency WHERE tenant = ? ORDER BY created_at, idem_key`,
      ).all(tenant)
      : this.db.prepare(
        `SELECT tenant, idem_key, fn_name, status, created_at, completed_at
         FROM _verlo_idempotency ORDER BY tenant, created_at, idem_key`,
      ).all();
    return (rows as Array<{
      tenant: string;
      idem_key: string;
      fn_name: string;
      status: string;
      created_at: number;
      completed_at: number | null;
    }>).map((row) => ({
      tenant: row.tenant,
      key: row.idem_key,
      fn: row.fn_name,
      status: row.status,
      createdAt: row.created_at,
      completedAt: row.completed_at,
    }));
  }

  inspectJournal(tenant: string, key: string): JournalInspectResult | null {
    const rec = this.journal.getIdempotency(tenant, key);
    if (!rec) return null;
    const runKey = `${tenant}:${rec.fn}:${key}`;
    const steps = this.journal.listSteps(runKey).map((step) => ({
      step: step.stepIdx,
      status: step.stepIdx === COMPLETED_STEP ? "completed" : "persisted",
      value: redactJson(step.value),
    }));
    return {
      tenant,
      key,
      fn: rec.fn,
      status: rec.status,
      createdAt: rec.createdAt,
      completedAt: rec.completedAt,
      result: rec.result ? redactJson(rec.result) : null,
      steps,
    };
  }

  checkpoint(): void {
    if (this.closed) return;
    this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  }

  close(): void {
    if (this.closed) return;
    try {
      this.checkpoint();
    } catch {
      // Closing still proceeds if the checkpoint cannot run.
    }
    this.db.close();
    this.closed = true;
  }
}

export async function liveHttpTransport(req: HttpTransportRequest): Promise<RuntimeValue> {
  if (!urlHostAllowed(req.url, req.domain)) {
    throw new Error(`connector '${req.connector}' domain '${req.domain}' rejected URL host`);
  }
  const timeoutMs = req.timeoutMs > 0 ? req.timeoutMs : 5000;
  const res = await fetch(req.url, {
    method: "POST",
    headers: { "content-type": "text/plain; charset=utf-8" },
    body: req.body,
    redirect: "error",
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`http transport status ${res.status}`);
  return { t: "str", v: text };
}

export interface ServeOptions {
  file: string;
  port?: number;
  host?: string;
  dbPath?: string;
  liveHttp?: boolean;
  approval?: ApprovalOptions;
  httpTransport?: HttpTransport;
  breakerCooldownMs?: number;
  headersTimeoutMs?: number;
  requestTimeoutMs?: number;
  keepAliveTimeoutMs?: number;
}

export interface ServeHandle {
  server: Server;
  port: number;
  host: string;
  dbPath: string;
  close: () => Promise<void>;
}

function jsonToRuntime(value: unknown, type: TypeNode): RuntimeValue {
  if (type.kind === "secret") return { t: "secret", v: jsonToRuntime(value, type.inner) };
  if (type.kind === "prim" && type.name === "i64") {
    try {
      const raw = typeof value === "bigint" ? value : BigInt(String(value ?? 0));
      if (raw < -9223372036854775808n || raw > 9223372036854775807n) {
        throw new HttpError(400, "i64 argument out of range");
      }
      return { t: "i64", v: raw };
    } catch (err) {
      if (err instanceof HttpError) throw err;
      throw new HttpError(400, "invalid i64 argument");
    }
  }
  if (type.kind === "prim" && type.name === "f64") {
    const n = Number(value);
    if (!Number.isFinite(n) && value !== "NaN" && value !== Infinity && value !== -Infinity) {
      // Number("abc") is NaN; reject non-numeric strings while allowing IEEE NaN payloads.
      if (typeof value === "string" && value.trim() !== "" && Number.isNaN(Number(value))) {
        throw new HttpError(400, "invalid f64 argument");
      }
    }
    return { t: "f64", v: n };
  }
  if (type.kind === "prim" && type.name === "bool") return { t: "bool", v: Boolean(value) };
  if (type.kind === "prim" && type.name === "str") return { t: "str", v: String(value ?? "") };
  if (type.kind === "slice") {
    const items = Array.isArray(value) ? value : [];
    if (type.inner.kind === "prim" && type.inner.name === "f64") {
      return { t: "slice_f64", v: items.map((x) => Number(x)) };
    }
    return { t: "slice", v: items.map((x) => jsonToRuntime(x, type.inner)) };
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const rec: Record<string, RuntimeValue> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      rec[k] = typeof v === "number" ? { t: "f64", v } : typeof v === "boolean" ? { t: "bool", v } : { t: "str", v: String(v) };
    }
    return { t: "record", v: rec };
  }
  return { t: "str", v: String(value ?? "") };
}

function valueHasSecret(v: RuntimeValue): boolean {
  if (v.t === "secret") return true;
  if (v.t === "slice") return v.v.some(valueHasSecret);
  if (v.t === "record") return Object.values(v.v).some(valueHasSecret);
  if (v.t === "result_ok" || v.t === "result_err") return valueHasSecret(v.v);
  return false;
}

function runtimeToJson(v: RuntimeValue | null): unknown {
  if (!v) return null;
  if (valueHasSecret(v)) return "[secret]";
  if (v.t === "f64" || v.t === "bool" || v.t === "str") return v.v;
  if (v.t === "i64") return v.v.toString();
  if (v.t === "secret") return "[secret]";
  if (v.t === "slice_f64") return v.v;
  if (v.t === "slice") return v.v.map(runtimeToJson);
  if (v.t === "record") {
    return Object.fromEntries(Object.entries(v.v).map(([k, val]) => [k, runtimeToJson(val)]));
  }
  if (v.t === "result_ok") return { ok: runtimeToJson(v.v) };
  if (v.t === "result_err") return { err: runtimeToJson(v.v) };
  if (v.t === "na") return null;
  return null;
}

function redactJson(v: RuntimeValue): unknown {
  return runtimeToJson(v);
}

const MAX_HEADER_BYTES = 256;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const REQUEST_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

function headerText(value: string | string[] | undefined): string | null {
  if (value === undefined) return null;
  if (Array.isArray(value)) {
    if (value.length !== 1) return null;
    return value[0] ?? null;
  }
  return value;
}

function validateHeader(name: string, value: string | string[] | undefined, required: boolean): string | undefined {
  const text = headerText(value);
  if (text === null || text === "") {
    if (required) throw new HttpError(400, `${name} is required`);
    return undefined;
  }
  if (CONTROL_CHARS.test(text) || Buffer.byteLength(text, "utf8") > MAX_HEADER_BYTES) {
    throw new HttpError(400, `${name} is invalid`);
  }
  return text;
}

function requestIdOf(req: IncomingMessage): string {
  const incoming = validateHeader("x-request-id", req.headers["x-request-id"], false);
  if (!incoming) return randomUUID();
  if (!REQUEST_ID_RE.test(incoming)) throw new HttpError(400, "x-request-id is invalid");
  return incoming;
}

function publicError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return raw.split("\n")[0]!.slice(0, 300);
}

function tenantScopedTable(table: TableNode): boolean {
  return table.columns.some((c) => c.flags.includes("tenant") || c.name === "tenant");
}

function fnRequiresTenant(mod: ModuleAst, fn: FnNode): boolean {
  const scoped = new Set(
    mod.decls.filter((d): d is TableNode => d.kind === "table" && tenantScopedTable(d)).map((t) => t.name),
  );
  if (!scoped.size) return false;
  if (fn.params.some((p) => p.cap && p.type.kind === "tablecap" && scoped.has(p.type.table))) return true;
  const queries = new Map(mod.decls.filter((d): d is QueryNode => d.kind === "query").map((q) => [q.name, q]));
  for (const ins of fn.body) {
    if (ins.kind !== "assign" && ins.kind !== "side") continue;
    if (ins.op !== "db.query" && ins.op !== "db.query_batch") continue;
    const qn = ins.args[0]?.kind === "name" ? ins.args[0].name : "";
    const q = queries.get(qn);
    if (!q) continue;
    if (scoped.has(q.table) || (q.joins ?? []).some((j) => scoped.has(j.table))) return true;
  }
  return fn.mode.fx === "db_read" || fn.mode.fx === "db_write";
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolveBody, reject) => {
    const declared = Number(req.headers["content-length"] ?? 0);
    if (Number.isFinite(declared) && declared > MAX_REQUEST_BODY_BYTES) {
      reject(new HttpError(413, "request body too large"));
      req.resume();
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let rejected = false;
    req.on("data", (chunk: Buffer) => {
      if (rejected) return;
      size += chunk.length;
      if (size > MAX_REQUEST_BODY_BYTES) {
        rejected = true;
        reject(new HttpError(413, "request body too large"));
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!rejected) resolveBody(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", reject);
  });
}

function send(res: ServerResponse, status: number, body: unknown, requestId: string): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "x-content-type-options": "nosniff",
    "cache-control": "no-store",
    "x-request-id": requestId,
  });
  res.end(text);
}


interface CompiledRoute {
  name: string;
  method: string;
  path: string;
  handler: string;
  segments: Array<{ literal: string } | { param: string }>;
}

function normalizePath(path: string): string {
  let p = path.trim();
  if (!p.startsWith("/")) p = "/" + p;
  while (p.length > 1 && p.endsWith("/")) p = p.slice(0, -1);
  return p;
}

/**
 * Route paths are plain strings. A segment written as `:name` or `{name}` is a path
 * parameter; every other segment is matched literally.
 */
function compileRoutes(mod: ModuleAst): CompiledRoute[] {
  const routes = mod.decls.filter((d): d is RouteNode => d.kind === "route");
  return routes.map((r) => ({
    name: r.name,
    method: r.method.trim().toUpperCase(),
    path: r.path,
    handler: r.handler,
    segments: normalizePath(r.path).split("/").slice(1).map((seg) => {
      const colon = /^:([A-Za-z_][A-Za-z0-9_]*)$/.exec(seg);
      const brace = /^\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(seg);
      const param = colon?.[1] ?? brace?.[1];
      return param ? { param } : { literal: seg };
    }),
  }));
}

function matchRoute(route: CompiledRoute, pathname: string): Record<string, string> | null {
  const parts = normalizePath(pathname).split("/").slice(1);
  if (route.segments.length === 1 && route.segments[0] && "literal" in route.segments[0] && route.segments[0].literal === "") {
    return parts.length === 1 && parts[0] === "" ? {} : null;
  }
  if (parts.length !== route.segments.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < parts.length; i++) {
    const seg = route.segments[i]!;
    const part = parts[i]!;
    if ("literal" in seg) {
      if (seg.literal !== part) return null;
    } else {
      if (part === "") return null;
      try {
        params[seg.param] = decodeURIComponent(part);
      } catch {
        return null;
      }
    }
  }
  return params;
}

function moduleMeta(mod: ModuleAst): { fns: string[]; tables: string[] } {
  return {
    fns: mod.decls.filter((d): d is FnNode => d.kind === "fn").map((f) => f.name),
    tables: mod.decls.filter((d): d is TableNode => d.kind === "table").map((t) => t.name),
  };
}

interface HostMetrics {
  requestsTotal: Record<string, Record<string, number>>;
  durableReplaysTotal: number;
  idempotencyConflictsTotal: number;
  latencyCount: number;
  latencySumMs: number;
  latencyMaxMs: number;
}

function bumpMetric(metrics: HostMetrics, fn: string, status: number): void {
  const byFn = metrics.requestsTotal[fn] ?? {};
  const key = String(status);
  byFn[key] = (byFn[key] ?? 0) + 1;
  metrics.requestsTotal[fn] = byFn;
}

export async function startServer(options: ServeOptions): Promise<ServeHandle> {
  const file = resolve(options.file);
  const source = readFileSync(file, "utf8");
  const checked = checkSource(source);
  if (checked.status !== "ok") {
    const detail = checked.diagnostics.map((d) => `${d.code} ${d.message}`).join("; ");
    throw new Error(`refusing to serve ${file}: ${detail}`);
  }
  const approval = inspectApproval(file, source, options.approval ?? approvalOptions([]));
  const approvalErrors = approval.diagnostics.filter((d) => d.status === "error");
  if (approvalErrors.length > 0) {
    const detail = approvalErrors.map((d) => d.code + " " + d.message).join("; ");
    throw new Error("refusing to serve " + file + ": " + detail);
  }
  for (const d of approval.diagnostics) printApprovalDiagnostic(source, d, options.file);
  const parsed = parse(source);
  if (!parsed.ast) throw new Error(`parse failed for ${file}`);
  const ast = parsed.ast;
  const dbPath = resolve(options.dbPath ?? "./verlo.db");
  const store = new SqliteRuntimeHost(dbPath);
  const bindHost = options.host ?? "127.0.0.1";
  const meta = moduleMeta(ast);
  const routes = compileRoutes(ast);
  const breakers = new CircuitBreakerRegistry(options.breakerCooldownMs ?? 1000);
  store.loadBreakers(breakers);
  const transport = options.httpTransport ?? (options.liveHttp ? liveHttpTransport : undefined);
  const startedAt = Date.now();
  const metrics: HostMetrics = {
    requestsTotal: {},
    durableReplaysTotal: 0,
    idempotencyConflictsTotal: 0,
    latencyCount: 0,
    latencySumMs: 0,
    latencyMaxMs: 0,
  };
  let inFlight = 0;
  let closing = false;
  let postChain = Promise.resolve();

  const withStoreLock = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = postChain.then(fn, fn);
    postChain = run.then(() => undefined, () => undefined);
    return run;
  };

  const server = createServer(async (req, res) => {
    const t0 = Date.now();
    inFlight += 1;
    let requestId = "unknown";
    let metricFn = "unknown";
    let metricStatus = 500;
    try {
      requestId = requestIdOf(req);
      if (closing) {
        metricStatus = 503;
        send(res, 503, { ok: false, ready: false, error: "shutting down" }, requestId);
        return;
      }
      const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
      if (req.method === "GET" && url.pathname === "/health") {
        metricFn = "health";
        metricStatus = 200;
        send(res, 200, { ok: true, module: ast.name, fns: meta.fns, tables: meta.tables, db: dbPath }, requestId);
        return;
      }
      if (req.method === "GET" && url.pathname === "/ready") {
        metricFn = "ready";
        let healthy = false;
        try {
          healthy = !closing && store.ping();
        } catch {
          healthy = false;
        }
        metricStatus = healthy ? 200 : 503;
        send(res, metricStatus, {
          ready: healthy,
          module: ast.name,
          db: dbPath,
          fns: meta.fns,
        }, requestId);
        return;
      }
      if (req.method === "GET" && url.pathname === "/metrics") {
        metricFn = "metrics";
        metricStatus = 200;
        send(res, 200, {
          requests_total: metrics.requestsTotal,
          durable_replays_total: metrics.durableReplaysTotal,
          idempotency_conflicts_total: metrics.idempotencyConflictsTotal,
          circuit_breakers: breakers.snapshot(),
          in_flight: inFlight,
          uptime_ms: Date.now() - startedAt,
          latency_ms: {
            avg: metrics.latencyCount ? metrics.latencySumMs / metrics.latencyCount : 0,
            max: metrics.latencyMaxMs,
            count: metrics.latencyCount,
          },
        }, requestId);
        return;
      }
      const journalMatch = /^\/journal\/([^/]+)$/.exec(url.pathname);
      if (req.method === "GET" && journalMatch) {
        metricFn = "journal";
        const key = decodeURIComponent(journalMatch[1] ?? "");
        if (!key || CONTROL_CHARS.test(key) || Buffer.byteLength(key, "utf8") > MAX_HEADER_BYTES) {
          throw new HttpError(400, "journal key is invalid");
        }
        const tenant = validateHeader("x-verlo-tenant", req.headers["x-verlo-tenant"], true)!;
        const inspected = await withStoreLock(async () => store.inspectJournal(tenant, key));
        if (!inspected) {
          metricStatus = 404;
          send(res, 404, { ok: false, error: "journal entry not found" }, requestId);
          return;
        }
        metricStatus = 200;
        send(res, 200, { ok: true, journal: inspected }, requestId);
        return;
      }
      const fnMatch = /^\/fn\/([A-Za-z0-9_]+)$/.exec(url.pathname);
      let target: { fnName: string; routeParams: Record<string, string> | null } | null = null;
      if (req.method === "POST" && fnMatch) {
        target = { fnName: fnMatch[1]!, routeParams: null };
      } else if (routes.length) {
        const pathMatches = routes
          .map((route) => ({ route, params: matchRoute(route, url.pathname) }))
          .filter((m): m is { route: CompiledRoute; params: Record<string, string> } => m.params !== null);
        if (pathMatches.length) {
          const method = (req.method ?? "GET").toUpperCase();
          const hit = pathMatches.find((m) => m.route.method === method)
            ?? (method === "HEAD" ? pathMatches.find((m) => m.route.method === "GET") : undefined);
          if (!hit) {
            metricFn = `route:${pathMatches[0]!.route.name}`;
            metricStatus = 405;
            const allow = [...new Set(pathMatches.map((m) => m.route.method))].join(", ");
            res.setHeader("allow", allow);
            send(res, 405, { ok: false, value: null, replayed: false, logs: [], error: `method ${method} not allowed for ${url.pathname}` }, requestId);
            return;
          }
          metricFn = `route:${hit.route.name}`;
          target = { fnName: hit.route.handler, routeParams: hit.params };
        }
      }
      if (target) {
        const fnName = target.fnName;
        const viaRoute = target.routeParams !== null;
        if (!viaRoute) metricFn = fnName;
        const fn = ast.decls.find((d): d is FnNode => d.kind === "fn" && d.name === fnName);
        if (!fn) {
          metricStatus = 404;
          send(res, 404, { ok: false, value: null, replayed: false, logs: [], error: `unknown function '${fnName}'` }, requestId);
          return;
        }
        let body: { args?: unknown[]; [key: string]: unknown } = {};
        const raw = req.method === "GET" || req.method === "HEAD" ? "" : await readBody(req);
        if (raw.trim()) {
          try {
            body = JSON.parse(raw) as { args?: unknown[] };
          } catch {
            metricStatus = 400;
            send(res, 400, { ok: false, value: null, replayed: false, logs: [], error: "invalid JSON body" }, requestId);
            return;
          }
        }
        if (body === null || typeof body !== "object" || Array.isArray(body)) {
          metricStatus = 400;
          send(res, 400, { ok: false, value: null, replayed: false, logs: [], error: "JSON body must be an object" }, requestId);
          return;
        }
        const valueParams = fn.params.filter((p) => !p.cap);
        if (body.args !== undefined && !Array.isArray(body.args)) {
          metricStatus = 400;
          send(res, 400, { ok: false, value: null, replayed: false, logs: [], error: "args must be an array" }, requestId);
          return;
        }
        let rawArgs: unknown[] | undefined = body.args;
        if (viaRoute && rawArgs === undefined) {
          // Declared routes may also take arguments by name: path params (`:id` / `{id}`),
          // the query string, or top-level JSON body fields named after the parameters.
          const named = new Map<string, unknown>();
          for (const [k, v] of url.searchParams) named.set(k, v);
          for (const [k, v] of Object.entries(body)) named.set(k, v);
          for (const [k, v] of Object.entries(target.routeParams ?? {})) named.set(k, v);
          if (valueParams.length > 0 && valueParams.every((p) => named.has(p.name))) {
            rawArgs = valueParams.map((p) => named.get(p.name));
          } else if (valueParams.length > 0 && (target.routeParams && Object.keys(target.routeParams).length > 0)) {
            const missing = valueParams.filter((p) => !named.has(p.name)).map((p) => p.name);
            metricStatus = 400;
            send(res, 400, { ok: false, value: null, replayed: false, logs: [], error: `missing argument(s): ${missing.join(", ")}` }, requestId);
            return;
          }
        }
        if (valueParams.length > 0 && rawArgs === undefined) {
          metricStatus = 400;
          send(res, 400, { ok: false, value: null, replayed: false, logs: [], error: `expected ${valueParams.length} argument(s)` }, requestId);
          return;
        }
        if (rawArgs && rawArgs.length !== valueParams.length) {
          metricStatus = 400;
          send(res, 400, { ok: false, value: null, replayed: false, logs: [], error: `expected ${valueParams.length} argument(s)` }, requestId);
          return;
        }
        const args = (rawArgs ?? []).map((arg, i) => jsonToRuntime(arg, valueParams[i]?.type ?? { kind: "prim", name: "str", line: 1 }));
        const tenantRequired = fnRequiresTenant(ast, fn);
        const tenant = validateHeader("x-verlo-tenant", req.headers["x-verlo-tenant"], tenantRequired) ?? "default";
        const idempotencyKey = validateHeader("x-idempotency-key", req.headers["x-idempotency-key"], false);
        const outcome = await withStoreLock(async () => {
          const extras: Partial<HostState> = { breakerRegistry: breakers };
          if (options.breakerCooldownMs !== undefined) extras.breakerCooldownMs = options.breakerCooldownMs;
          if (transport) extras.httpTransport = transport;
          const hostState = store.hostState(ast, tenant, extras);
          const runOpts: Parameters<typeof runModule>[1] = {
            fn: fnName,
            host: hostState,
            journal: store.journal,
            tenant,
            preferWasm: false,
          };
          if (rawArgs) runOpts.args = args;
          if (idempotencyKey) runOpts.idempotencyKey = idempotencyKey;
          if (transport) runOpts.httpTransport = transport;
          const result = await runModule(ast, runOpts);
          if (!result.conflict) store.flush(result.host);
          store.saveBreakers(breakers);
          return result;
        });
        if (outcome.conflict) {
          metrics.idempotencyConflictsTotal += 1;
          metricStatus = 409;
          send(res, 409, {
            ok: false,
            value: null,
            replayed: false,
            logs: [],
            error: "IDEMPOTENCY_CONFLICT",
          }, requestId);
          return;
        }
        if (outcome.replayed) metrics.durableReplaysTotal += 1;
        metricStatus = outcome.ok ? 200 : 500;
        send(res, metricStatus, {
          ok: outcome.ok,
          value: runtimeToJson(outcome.value),
          replayed: outcome.replayed ?? false,
          logs: outcome.logs.map((line) => (line.includes("\"t\":\"secret\"") ? "[secret]" : line)),
          error: outcome.error ? publicError(outcome.error) : outcome.error,
        }, requestId);
        return;
      }
      metricStatus = 404;
      send(res, 404, { ok: false, error: "not found" }, requestId);
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      metricStatus = status;
      try {
        send(res, status, { ok: false, value: null, replayed: false, logs: [], error: publicError(err) }, requestId);
      } catch {
        // Response may already be closed by a client abort.
      }
    } finally {
      const elapsed = Date.now() - t0;
      metrics.latencyCount += 1;
      metrics.latencySumMs += elapsed;
      if (elapsed > metrics.latencyMaxMs) metrics.latencyMaxMs = elapsed;
      bumpMetric(metrics, metricFn, metricStatus);
      inFlight -= 1;
    }
  });

  server.headersTimeout = options.headersTimeoutMs ?? DEFAULT_HEADERS_TIMEOUT_MS;
  server.requestTimeout = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  server.keepAliveTimeout = options.keepAliveTimeoutMs ?? DEFAULT_KEEPALIVE_TIMEOUT_MS;
  server.timeout = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;

  await new Promise<void>((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 3000, bindHost, () => resolveListen());
  });
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : (options.port ?? 3000);

  const close = async (): Promise<void> => {
    if (closing) return;
    closing = true;
    server.closeIdleConnections();
    await new Promise<void>((resolveClose, reject) => {
      server.close((err) => {
        if (err) reject(err);
        else resolveClose();
      });
    });
    const drainUntil = Date.now() + 10_000;
    while (inFlight > 0 && Date.now() < drainUntil) {
      await new Promise((r) => setTimeout(r, 10));
    }
    if (inFlight > 0) server.closeAllConnections();
    store.saveBreakers(breakers);
    store.close();
  };

  return {
    server,
    port,
    host: bindHost,
    dbPath,
    close,
  };
}
