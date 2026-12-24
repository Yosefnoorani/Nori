import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  checkSource,
  decodeRuntimeValue,
  encodeRuntimeValue,
  parse,
  runModule,
  type DurableJournal,
  type FnNode,
  type HostState,
  type ModuleAst,
  type RuntimeValue,
  type QueryNode,
  type TableNode,
  type TypeNode,
} from "@nori/core";

const COMPLETED_STEP = -1;
export const MAX_REQUEST_BODY_BYTES = 1_000_000;

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export class SqliteJournal implements DurableJournal {
  constructor(private readonly db: DatabaseSync) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS _nori_journal (
        run_key TEXT NOT NULL,
        step_idx INTEGER NOT NULL,
        value_json TEXT NOT NULL,
        PRIMARY KEY (run_key, step_idx)
      )
    `);
  }

  getStep(runKey: string, stepIdx: number): RuntimeValue | null {
    const row = this.db.prepare(
      "SELECT value_json FROM _nori_journal WHERE run_key = ? AND step_idx = ?",
    ).get(runKey, stepIdx) as { value_json: string } | undefined;
    return row ? decodeRuntimeValue(row.value_json) : null;
  }

  setStep(runKey: string, stepIdx: number, value: RuntimeValue): void {
    this.db.prepare(
      `INSERT INTO _nori_journal (run_key, step_idx, value_json) VALUES (?, ?, ?)
       ON CONFLICT(run_key, step_idx) DO UPDATE SET value_json = excluded.value_json`,
    ).run(runKey, stepIdx, encodeRuntimeValue(value));
  }

  getCompleted(runKey: string): RuntimeValue | null {
    return this.getStep(runKey, COMPLETED_STEP);
  }

  setCompleted(runKey: string, value: RuntimeValue): void {
    this.setStep(runKey, COMPLETED_STEP, value);
  }
}

export class SqliteRuntimeHost {
  readonly dbPath: string;
  readonly journal: SqliteJournal;
  private readonly db: DatabaseSync;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS _nori_tables (
        table_name TEXT NOT NULL,
        tenant TEXT NOT NULL,
        row_idx INTEGER NOT NULL,
        row_json TEXT NOT NULL,
        PRIMARY KEY (table_name, tenant, row_idx)
      )
    `);
    this.journal = new SqliteJournal(this.db);
  }

  loadTables(mod: ModuleAst): Record<string, Array<Record<string, RuntimeValue>>> {
    const tables: Record<string, Array<Record<string, RuntimeValue>>> = {};
    for (const d of mod.decls) {
      if (d.kind === "table") tables[d.name] = [];
    }
    const rows = this.db.prepare(
      "SELECT table_name, tenant, row_idx, row_json FROM _nori_tables ORDER BY table_name, tenant, row_idx",
    ).all() as Array<{ table_name: string; tenant: string; row_idx: number; row_json: string }>;
    for (const row of rows) {
      const decoded = decodeRuntimeValue(row.row_json);
      const rec = decoded.t === "record" ? decoded.v : {};
      if (!tables[row.table_name]) tables[row.table_name] = [];
      tables[row.table_name]!.push(rec);
    }
    return tables;
  }

  hostState(mod: ModuleAst, tenant: string): HostState {
    return {
      tables: this.loadTables(mod),
      logs: [],
      tenant,
      net: [],
      llm: [],
      charges: 0,
      journal: this.journal,
    };
  }

  flush(host: HostState): void {
    this.db.exec("BEGIN");
    try {
      this.db.exec("DELETE FROM _nori_tables");
      const insert = this.db.prepare(
        "INSERT INTO _nori_tables (table_name, tenant, row_idx, row_json) VALUES (?, ?, ?, ?)",
      );
      for (const [table, rows] of Object.entries(host.tables)) {
        const counters = new Map<string, number>();
        rows.forEach((rec) => {
          const tenant = rec.tenant?.t === "str" ? rec.tenant.v : host.tenant;
          const idx = counters.get(tenant) ?? 0;
          counters.set(tenant, idx + 1);
          insert.run(table, tenant, idx, encodeRuntimeValue({ t: "record", v: rec }));
        });
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  close(): void {
    this.db.close();
  }
}

export interface ServeOptions {
  file: string;
  port?: number;
  host?: string;
  dbPath?: string;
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

const MAX_HEADER_BYTES = 256;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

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

function send(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "x-content-type-options": "nosniff",
    "cache-control": "no-store",
  });
  res.end(text);
}

function moduleMeta(mod: ModuleAst): { fns: string[]; tables: string[] } {
  return {
    fns: mod.decls.filter((d): d is FnNode => d.kind === "fn").map((f) => f.name),
    tables: mod.decls.filter((d): d is TableNode => d.kind === "table").map((t) => t.name),
  };
}

export async function startServer(options: ServeOptions): Promise<ServeHandle> {
  const file = resolve(options.file);
  const source = readFileSync(file, "utf8");
  const checked = checkSource(source);
  if (checked.status !== "ok") {
    const detail = checked.diagnostics.map((d) => `${d.code} ${d.message}`).join("; ");
    throw new Error(`refusing to serve ${file}: ${detail}`);
  }
  const parsed = parse(source);
  if (!parsed.ast) throw new Error(`parse failed for ${file}`);
  const ast = parsed.ast;
  const dbPath = resolve(options.dbPath ?? "./nori.db");
  const store = new SqliteRuntimeHost(dbPath);
  const bindHost = options.host ?? "127.0.0.1";
  const meta = moduleMeta(ast);

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
      if (req.method === "GET" && url.pathname === "/health") {
        send(res, 200, { ok: true, module: ast.name, fns: meta.fns, tables: meta.tables, db: dbPath });
        return;
      }
      const fnMatch = /^\/fn\/([A-Za-z0-9_]+)$/.exec(url.pathname);
      if (req.method === "POST" && fnMatch) {
        const fnName = fnMatch[1]!;
        const fn = ast.decls.find((d): d is FnNode => d.kind === "fn" && d.name === fnName);
        if (!fn) {
          send(res, 404, { ok: false, value: null, replayed: false, logs: [], error: `unknown function '${fnName}'` });
          return;
        }
        let body: { args?: unknown[] } = {};
        const raw = await readBody(req);
        if (raw.trim()) {
          try {
            body = JSON.parse(raw) as { args?: unknown[] };
          } catch {
            send(res, 400, { ok: false, value: null, replayed: false, logs: [], error: "invalid JSON body" });
            return;
          }
        }
        if (body === null || typeof body !== "object" || Array.isArray(body)) {
          send(res, 400, { ok: false, value: null, replayed: false, logs: [], error: "JSON body must be an object" });
          return;
        }
        const valueParams = fn.params.filter((p) => !p.cap);
        if (body.args !== undefined && !Array.isArray(body.args)) {
          send(res, 400, { ok: false, value: null, replayed: false, logs: [], error: "args must be an array" });
          return;
        }
        if (valueParams.length > 0 && body.args === undefined) {
          send(res, 400, { ok: false, value: null, replayed: false, logs: [], error: `expected ${valueParams.length} argument(s)` });
          return;
        }
        if (body.args && body.args.length !== valueParams.length) {
          send(res, 400, { ok: false, value: null, replayed: false, logs: [], error: `expected ${valueParams.length} argument(s)` });
          return;
        }
        const args = (body.args ?? []).map((arg, i) => jsonToRuntime(arg, valueParams[i]?.type ?? { kind: "prim", name: "str", line: 1 }));
        const tenantRequired = fnRequiresTenant(ast, fn);
        const tenant = validateHeader("x-nori-tenant", req.headers["x-nori-tenant"], tenantRequired) ?? "default";
        const idempotencyKey = validateHeader("x-idempotency-key", req.headers["x-idempotency-key"], false);
        const hostState = store.hostState(ast, tenant);
        const runOpts: Parameters<typeof runModule>[1] = {
          fn: fnName,
          host: hostState,
          journal: store.journal,
          tenant,
          preferWasm: false,
        };
        if (body.args) runOpts.args = args;
        if (idempotencyKey) runOpts.idempotencyKey = idempotencyKey;
        const result = await runModule(ast, runOpts);
        store.flush(result.host);
        send(res, result.ok ? 200 : 500, {
          ok: result.ok,
          value: runtimeToJson(result.value),
          replayed: result.replayed ?? false,
          logs: result.logs.map((line) => (line.includes("\"t\":\"secret\"") ? "[secret]" : line)),
          error: result.error ? publicError(result.error) : result.error,
        });
        return;
      }
      send(res, 404, { ok: false, error: "not found" });
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      send(res, status, { ok: false, value: null, replayed: false, logs: [], error: publicError(err) });
    }
  });

  await new Promise<void>((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 3000, bindHost, () => resolveListen());
  });
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : (options.port ?? 3000);

  return {
    server,
    port,
    host: bindHost,
    dbPath,
    close: () => new Promise((resolveClose, reject) => {
      server.close((err) => {
        store.close();
        if (err) reject(err);
        else resolveClose();
      });
    }),
  };
}
