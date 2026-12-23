import type {
  FnNode, Instr, ModuleAst, Operand, Opcode, QueryNode, TableNode, TypeNode,
} from "./ast.js";
import { isSecretType, typeToString, typesEqual, unwrapSecret } from "./ast.js";
import { checkCompat } from "./compat.js";
import { diag, failResult, okResult, type CheckResult, type Diagnostic } from "./diagnostics.js";
import { parse } from "./parser.js";

interface Symbols {
  schemas: Map<string, { fields: Map<string, TypeNode> }>;
  tables: Map<string, TableNode>;
  queries: Map<string, QueryNode>;
  connectors: Map<string, { domain: string; allowSecrets: boolean }>;
  fns: Map<string, FnNode>;
}

interface ValueInfo {
  type: TypeNode;
  secret: boolean;
}

const FX_ALLOWS: Record<string, Set<string>> = {
  pure: new Set(),
  io: new Set(["log"]),
  net: new Set(["log", "net.post", "ai.infer"]),
  db_read: new Set(["log", "db.query"]),
  db_write: new Set(["log", "db.query"]),
  alloc: new Set(["log"]),
};

function prim(name: "f64" | "i64" | "bool" | "str", line: number): TypeNode {
  return { kind: "prim", name, line };
}

function collect(mod: ModuleAst): Symbols {
  const s: Symbols = {
    schemas: new Map(),
    tables: new Map(),
    queries: new Map(),
    connectors: new Map(),
    fns: new Map(),
  };
  for (const d of mod.decls) {
    if (d.kind === "schema") s.schemas.set(d.name, { fields: new Map(d.fields.map((f) => [f.name, f.type])) });
    if (d.kind === "table") s.tables.set(d.name, d);
    if (d.kind === "query") s.queries.set(d.name, d);
    if (d.kind === "connector") s.connectors.set(d.name, { domain: d.domain, allowSecrets: d.allowSecrets });
    if (d.kind === "fn") s.fns.set(d.name, d);
  }
  return s;
}

function grantedTables(fn: FnNode): Set<string> {
  const out = new Set<string>();
  for (const p of fn.params) {
    if (p.cap && p.type.kind === "tablecap") out.add(p.type.table);
  }
  return out;
}

function grantedDomains(fn: FnNode): Set<string> {
  const out = new Set<string>();
  for (const p of fn.params) {
    if (p.cap && p.type.kind === "domain") out.add(p.name);
    if (p.cap && p.type.kind === "domain") out.add("*");
  }
  // Domain caps are identified by the cap parameter name matching the domain or connector domain.
  for (const p of fn.params) {
    if (p.cap && p.type.kind === "domain") out.add(p.name);
  }
  return out;
}

function hasLlmCap(fn: FnNode): boolean {
  return fn.params.some((p) => p.type.kind === "llmcap" && p.type.maxCost > 0 && p.type.timeoutMs > 0);
}

function tenantScoped(table: TableNode): boolean {
  return table.columns.some((c) => c.flags.includes("tenant") || c.name === "tenant");
}

function loopRanges(fn: FnNode): Array<{ start: number; end: number }> {
  const labels = new Map<string, number>();
  fn.body.forEach((ins, i) => {
    if (ins.kind === "label") labels.set(ins.name, i);
  });
  const ranges: Array<{ start: number; end: number }> = [];
  fn.body.forEach((ins, i) => {
    if (ins.kind === "br_if") {
      const t = labels.get(ins.target);
      if (t !== undefined && t <= i) ranges.push({ start: t, end: i });
    }
  });
  return ranges;
}

function inLoop(ranges: Array<{ start: number; end: number }>, idx: number): boolean {
  return ranges.some((r) => idx >= r.start && idx <= r.end);
}

function resolveOperand(
  op: Operand,
  env: Map<string, ValueInfo>,
  ssa: Map<number, ValueInfo>,
  fn: FnNode,
  instr: number | null,
  out: Diagnostic[],
): ValueInfo | null {
  if (op.kind === "ssa") {
    const v = ssa.get(op.index);
    if (!v) {
      out.push(diag({
        fn: fn.name, instr, code: "E211_USE_BEFORE_DEF",
        message: `%${op.index} used before definition`,
        fix_hint: `Assign %${op.index} before this instruction.`,
        line: op.line,
      }));
      return null;
    }
    return v;
  }
  if (op.kind === "name") {
    const v = env.get(op.name);
    if (!v) {
      out.push(diag({
        fn: fn.name, instr, code: "E200_UNKNOWN_NAME",
        message: `unknown name '${op.name}'`,
        fix_hint: `Declare '${op.name}' as a parameter or SSA value.`,
        line: op.line,
      }));
      return null;
    }
    return v;
  }
  if (op.kind === "f64") return { type: prim("f64", op.line), secret: false };
  if (op.kind === "i64") return { type: prim("i64", op.line), secret: false };
  if (op.kind === "bool") return { type: prim("bool", op.line), secret: false };
  if (op.kind === "str") return { type: prim("str", op.line), secret: false };
  if (op.kind === "ctx_tenant") return { type: prim("str", op.line), secret: false };
  return null;
}

function expectPrim(v: ValueInfo | null, name: "f64" | "i64" | "bool" | "str", fn: FnNode, instr: number, line: number, out: Diagnostic[]): boolean {
  if (!v) return false;
  const t = unwrapSecret(v.type);
  if (t.kind !== "prim" || t.name !== name) {
    out.push(diag({
      fn: fn.name, instr, code: "E200_TYPE",
      message: `expected ${name}, got ${typeToString(v.type)}`,
      fix_hint: `Pass a ${name} operand.`,
      line,
    }));
    return false;
  }
  return true;
}

function arithResult(op: Opcode, line: number): TypeNode {
  if (op.endsWith(".f64") && (op.startsWith("lt") || op.startsWith("gt"))) return prim("bool", line);
  if (op === "eq.i64") return prim("bool", line);
  if (op.endsWith(".i64") || op === "mul.i64") return prim("i64", line);
  if (op === "fold.add.f64") return prim("f64", line);
  return prim("f64", line);
}

function checkEffect(fn: FnNode, op: string, line: number, instr: number | null, out: Diagnostic[]): void {
  const allowed = FX_ALLOWS[fn.mode.fx] ?? new Set();
  if (op === "log" || op === "net.post" || op === "db.query" || op === "ai.infer") {
    if (!allowed.has(op)) {
      out.push(diag({
        fn: fn.name, instr, code: "E300_EFFECT",
        message: `fx=${fn.mode.fx} cannot invoke ${op}`,
        fix_hint: `Change @mode fx to a mode that permits ${op}, or remove the effect.`,
        line,
      }));
    }
  }
}

function verifyFn(fn: FnNode, sym: Symbols, out: Diagnostic[]): void {
  const env = new Map<string, ValueInfo>();
  for (const p of fn.params) {
    env.set(p.name, { type: p.type, secret: isSecretType(p.type) });
  }
  const ssa = new Map<number, ValueInfo>();
  const defined = new Set<number>();
  const tables = grantedTables(fn);
  const domains = grantedDomains(fn);
  const ranges = loopRanges(fn);
  const labels = new Set(fn.body.filter((i) => i.kind === "label").map((i) => (i as { name: string }).name));

  const handleOp = (op: string, args: Operand[], schema: string | undefined, dest: number | null, line: number, idx: number) => {
    checkEffect(fn, op, line, dest, out);
    const vals = args.map((a, i) => {
      // First argument of call/db.query/net.post/ai.infer is a symbol, not a value.
      if (i === 0 && a.kind === "name" && (op === "call" || op === "db.query" || op === "net.post" || op === "ai.infer")) {
        return null;
      }
      return resolveOperand(a, env, ssa, fn, dest, out);
    });

    if (op === "add.f64" || op === "sub.f64" || op === "mul.f64" || op === "div.f64" || op === "lt.f64" || op === "gt.f64") {
      expectPrim(vals[0] ?? null, "f64", fn, dest ?? idx, line, out);
      expectPrim(vals[1] ?? null, "f64", fn, dest ?? idx, line, out);
    } else if (op === "add.i64" || op === "sub.i64" || op === "mul.i64" || op === "eq.i64") {
      expectPrim(vals[0] ?? null, "i64", fn, dest ?? idx, line, out);
      expectPrim(vals[1] ?? null, "i64", fn, dest ?? idx, line, out);
    } else if (op === "fold.add.f64") {
      const v = vals[0];
      if (v && (unwrapSecret(v.type).kind !== "slice" || (unwrapSecret(v.type) as { inner: TypeNode }).inner.kind !== "prim")) {
        out.push(diag({
          fn: fn.name, instr: dest, code: "E200_TYPE",
          message: `fold.add.f64 expects slice<f64>`,
          fix_hint: "Pass a slice<f64> operand.",
          line,
        }));
      }
    } else if (op === "call") {
      const calleeName = args[0]?.kind === "name" ? args[0].name : null;
      if (!calleeName || !sym.fns.has(calleeName)) {
        out.push(diag({
          fn: fn.name, instr: dest, code: "E200_UNKNOWN_CALL",
          message: `unknown function '${calleeName ?? "?"}'`,
          fix_hint: "Call a function declared in this module.",
          line,
        }));
      } else {
        const callee = sym.fns.get(calleeName)!;
        const callArgs = args.slice(1);
        if (callArgs.length !== callee.params.length) {
          out.push(diag({
            fn: fn.name, instr: dest, code: "E200_ARITY",
            message: `${calleeName} expects ${callee.params.length} args, got ${callArgs.length}`,
            fix_hint: `Pass ${callee.params.length} arguments.`,
            line,
          }));
        }
      }
    } else if (op === "try") {
      const v = vals[0];
      if (v && unwrapSecret(v.type).kind !== "result") {
        out.push(diag({
          fn: fn.name, instr: dest, code: "E200_TYPE",
          message: `try expects result<T, E>`,
          fix_hint: "Apply try to a result value.",
          line,
        }));
      }
    } else if (op === "log") {
      if (vals.some((v) => v?.secret)) {
        out.push(diag({
          fn: fn.name, instr: dest, code: "E420_SECRET_LEAK",
          message: "secret value passed to log",
          fix_hint: "Log a redacted identifier instead of the secret payload.",
          line,
          fix: { startLine: line, endLine: line, replacement: `  // fixed: secret is not logged` },
        }));
      }
    } else if (op === "net.post") {
      const connName = args[0]?.kind === "name" ? args[0].name : null;
      const conn = connName ? sym.connectors.get(connName) : undefined;
      if (!conn) {
        out.push(diag({
          fn: fn.name, instr: dest, code: "E410_CAPABILITY_DENIED",
          message: `net.post requires a declared connector`,
          fix_hint: "Declare a connector and pass its name as the first argument.",
          line,
        }));
      } else {
        const allowed = [...fn.params].some((p) => p.cap && p.type.kind === "domain" && (p.name === conn.domain || p.name === connName));
        if (!allowed && !domains.has(conn.domain)) {
          out.push(diag({
            fn: fn.name, instr: dest, code: "E410_CAPABILITY_DENIED",
            message: `calling domain '${conn.domain}' without an explicit cap parameter`,
            fix_hint: `Add parameter 'cap ${conn.domain}: Domain' to ${fn.name}.`,
            line,
          }));
        }
        if (vals.slice(1).some((v) => v?.secret) && !conn.allowSecrets) {
          out.push(diag({
            fn: fn.name, instr: dest, code: "E420_SECRET_LEAK",
            message: `secret sent to unauthorized domain '${conn.domain}'`,
            fix_hint: "Do not send secrets over net.post, or mark the connector allow_secrets true.",
            line,
          }));
        }
      }
    } else if (op === "db.query") {
      const qn = args[0]?.kind === "name" ? args[0].name : null;
      const q = qn ? sym.queries.get(qn) : undefined;
      if (!qn || !q) {
        if (args[0]?.kind === "str") {
          out.push(diag({
            fn: fn.name, instr: dest, code: "E502_SQL_INJECTION",
            message: "raw SQL strings are forbidden; use a structured query declaration",
            fix_hint: "Declare `query name(...) -> table { select ... }` and call db.query name.",
            line,
          }));
        } else {
          out.push(diag({
            fn: fn.name, instr: dest, code: "E501_UNKNOWN_COLUMN",
            message: `unknown query '${qn ?? "?"}'`,
            fix_hint: "Declare the query before calling db.query.",
            line,
          }));
        }
      } else {
        if (!tables.has(q.table)) {
          out.push(diag({
            fn: fn.name, instr: dest, code: "E410_CAPABILITY_DENIED",
            message: `query '${q.name}' touches table '${q.table}' without a Table cap`,
            fix_hint: `Add parameter 'cap ${q.table}: Table<${q.table}>' to ${fn.name}.`,
            line,
          }));
        }
        const table = sym.tables.get(q.table);
        // Tenant isolation is reported once per query in verifyQueries.
        if (q.op === "select" && fn.mode.fx === "db_write") {
          // allowed
        }
        if (q.op === "insert" && fn.mode.fx !== "db_write") {
          out.push(diag({
            fn: fn.name, instr: dest, code: "E300_EFFECT",
            message: `insert query '${q.name}' requires fx=db_write`,
            fix_hint: "Set @mode(..., fx=db_write, ...).",
            line,
          }));
        }
        if (inLoop(ranges, idx)) {
          out.push(diag({
            fn: fn.name, instr: dest, code: "E510_DB_N_PLUS_ONE",
            message: `db.query '${q.name}' inside a loop (N+1)`,
            fix_hint: "Hoist the query out of the loop or replace it with a batched query.",
            line,
          }));
        }
      }
    } else if (op === "ai.infer") {
      if (!hasLlmCap(fn)) {
        out.push(diag({
          fn: fn.name, instr: dest, code: "E710_AI_BUDGET_REQUIRED",
          message: "ai.infer requires an LlmCap<max_cost, timeout> parameter",
          fix_hint: "Add `cap llm: LlmCap<0.02, 3000>` (or another positive budget) to the function.",
          line,
        }));
      }
      if (schema && !sym.schemas.has(schema)) {
        out.push(diag({
          fn: fn.name, instr: dest, code: "E200_TYPE",
          message: `ai.infer schema '${schema}' is not declared`,
          fix_hint: `Declare schema ${schema}.`,
          line,
        }));
      }
      if (vals.some((v) => v?.secret)) {
        out.push(diag({
          fn: fn.name, instr: dest, code: "E420_SECRET_LEAK",
          message: "secret value passed to ai.infer",
          fix_hint: "Send a non-secret prompt or a redacted handle.",
          line,
        }));
      }
    }

    if (dest !== null) {
      if (defined.has(dest)) {
        out.push(diag({
          fn: fn.name, instr: dest, code: "E210_SSA_REASSIGN",
          message: `%${dest} assigned more than once`,
          fix_hint: `Use a fresh SSA index instead of reassigning %${dest}.`,
          line,
        }));
      }
      defined.add(dest);
      let type: TypeNode = arithResult(op as Opcode, line);
      let secret = vals.some((v) => v?.secret);
      if (op === "call") {
        const calleeName = args[0]?.kind === "name" ? args[0].name : "";
        const callee = sym.fns.get(calleeName);
        if (callee) {
          type = callee.ret;
          secret = secret || isSecretType(callee.ret);
        }
      } else if (op === "try") {
        const v = vals[0];
        if (v && unwrapSecret(v.type).kind === "result") type = (unwrapSecret(v.type) as { ok: TypeNode }).ok;
      } else if (op === "db.query") {
        const qn = args[0]?.kind === "name" ? args[0].name : "";
        const q = sym.queries.get(qn);
        type = q ? { kind: "named", name: q.table, line } : prim("str", line);
        secret = false;
      } else if (op === "ai.infer") {
        type = schema ? { kind: "named", name: schema, line } : prim("str", line);
        secret = false;
      } else if (op === "net.post") {
        type = prim("str", line);
        secret = false;
      } else if (op === "log") {
        type = prim("str", line);
      }
      ssa.set(dest, { type, secret });
    }
  };

  fn.body.forEach((ins: Instr, idx) => {
    if (ins.kind === "assign") {
      handleOp(ins.op, ins.args, ins.schema, ins.dest, ins.line, idx);
    } else if (ins.kind === "side") {
      handleOp(ins.op, ins.args, ins.schema, null, ins.line, idx);
    } else if (ins.kind === "ret") {
      if (ins.value) {
        const v = resolveOperand(ins.value, env, ssa, fn, null, out);
        if (v?.secret && !isSecretType(fn.ret)) {
          out.push(diag({
            fn: fn.name, instr: null, code: "E420_SECRET_LEAK",
            message: "secret value returned from function",
            fix_hint: `Change the return type to ${typeToString({ kind: "secret", inner: unwrapSecret(v.type), line: ins.line })} or return a non-secret handle.`,
            line: ins.line,
          }));
        }
        if (v && !isSecretType(fn.ret) && !typesEqual(unwrapSecret(v.type), unwrapSecret(fn.ret)) && fn.ret.kind !== "named" && unwrapSecret(v.type).kind !== "named") {
          // named/schema returns are structurally checked loosely
          if (fn.ret.kind === "prim" || v.type.kind === "prim") {
            if (!typesEqual(unwrapSecret(v.type), fn.ret) && !(fn.ret.kind === "result")) {
              out.push(diag({
                fn: fn.name, instr: null, code: "E200_TYPE",
                message: `return type ${typeToString(v.type)} does not match ${typeToString(fn.ret)}`,
                fix_hint: `Return a value of type ${typeToString(fn.ret)}.`,
                line: ins.line,
              }));
            }
          }
        }
      }
    } else if (ins.kind === "br_if") {
      const v = resolveOperand(ins.cond, env, ssa, fn, null, out);
      expectPrim(v, "bool", fn, idx, ins.line, out);
      if (!labels.has(ins.target)) {
        out.push(diag({
          fn: fn.name, instr: null, code: "E200_UNKNOWN_LABEL",
          message: `unknown label '${ins.target}'`,
          fix_hint: `Add 'label ${ins.target}' in the function body.`,
          line: ins.line,
        }));
      }
    }
  });
}

function verifyQueries(mod: ModuleAst, sym: Symbols, out: Diagnostic[]): void {
  for (const d of mod.decls) {
    if (d.kind !== "query") continue;
    const table = sym.tables.get(d.table);
    if (!table) {
      out.push(diag({
        fn: null, instr: null, code: "E501_UNKNOWN_COLUMN",
        message: `query '${d.name}' references unknown table '${d.table}'`,
        fix_hint: `Declare table ${d.table}.`,
        line: d.line,
      }));
      continue;
    }
    const cols = new Set(table.columns.map((c) => c.name));
    for (const c of d.columns) {
      if (!cols.has(c)) {
        out.push(diag({
          fn: null, instr: null, code: "E501_UNKNOWN_COLUMN",
          message: `query '${d.name}' references unknown column '${c}' on table '${d.table}'`,
          fix_hint: `Use a column declared on table ${d.table}.`,
          line: d.line,
        }));
      }
    }
    for (const p of d.preds) {
      if (!cols.has(p.column)) {
        out.push(diag({
          fn: null, instr: null, code: "E501_UNKNOWN_COLUMN",
          message: `query '${d.name}' filters unknown column '${p.column}'`,
          fix_hint: `Filter on a real column of ${d.table}.`,
          line: p.line,
        }));
      }
    }
    if (tenantScoped(table) && !d.preds.some((p) => p.kind === "eq_tenant")) {
      out.push(diag({
        fn: null, instr: null, code: "E430_TENANT_ISOLATION",
        message: `tenant-scoped table '${d.table}' queried without tenant=ctx.tenant`,
        fix_hint: "Add `and tenant = ctx.tenant` to the query where clause.",
        line: d.line,
      }));
    }
  }
}

export function verifyModule(mod: ModuleAst): CheckResult {
  const out: Diagnostic[] = [];
  const sym = collect(mod);
  verifyQueries(mod, sym, out);
  for (const d of mod.decls) {
    if (d.kind === "fn") verifyFn(d, sym, out);
  }
  out.push(...checkCompat(mod));
  if (out.length === 0) return okResult();
  return failResult(out);
}

export function checkSource(source: string): CheckResult {
  const parsed = parse(source);
  if (!parsed.ast || parsed.diagnostics.length > 0) {
    return failResult(parsed.diagnostics.length ? parsed.diagnostics : [diag({
      fn: null, instr: null, code: "E100_PARSE",
      message: "parse failed",
      fix_hint: "Fix syntax errors.",
      line: 1,
    })]);
  }
  return verifyModule(parsed.ast);
}

export function applyFixes(source: string, diagnostics: Diagnostic[]): string {
  const lines = source.split("\n");
  const patches = diagnostics.filter((d) => d.fix && d.fix.replacement !== undefined);
  // Apply tenant isolation by rewriting the query line block if hint says so.
  for (const d of diagnostics) {
    if (d.code === "E430_TENANT_ISOLATION") {
      for (let i = 0; i < lines.length; i++) {
        const l = lines[i]!;
        if (l.includes("where ") && !l.includes("ctx.tenant") && !l.includes("tenant =")) {
          lines[i] = l.replace(/\s*$/, " and tenant = ctx.tenant");
        } else if (l.trim().startsWith("where ") && !lines.slice(i, i + 3).join(" ").includes("ctx.tenant")) {
          lines[i] = `${l} and tenant = ctx.tenant`;
        }
      }
    }
    if (d.code === "E420_SECRET_LEAK") {
      const idx = d.line - 1;
      if (idx >= 0 && idx < lines.length && /^\s*log\s+/.test(lines[idx]!)) {
        lines[idx] = `  // fixed: secret is not logged`;
      }
    }
    if (d.code === "E710_AI_BUDGET_REQUIRED") {
      for (let i = 0; i < lines.length; i++) {
        if (lines[i]!.includes("fn ") && lines[i]!.includes("(") && !lines[i]!.includes("LlmCap")) {
          lines[i] = lines[i]!.replace("(", "(cap llm: LlmCap<0.02, 3000>, ");
        }
      }
    }
    if (d.code === "E410_CAPABILITY_DENIED") {
      const m = /Add parameter 'cap ([^']+)'/.exec(d.fix_hint) ?? /cap ([A-Za-z0-9_]+): Table<([^>]+)>/.exec(d.fix_hint);
      if (d.fix_hint.includes("Table<")) {
        const tm = /Table<([^>]+)>/.exec(d.fix_hint);
        const table = tm?.[1];
        if (table) {
          for (let i = 0; i < lines.length; i++) {
            if (d.fn && lines[i]!.includes(`fn ${d.fn}(`) && !lines[i]!.includes(`Table<${table}>`)) {
              lines[i] = lines[i]!.replace("(", `(cap ${table}: Table<${table}>, `);
            }
          }
        }
      } else if (d.fix_hint.includes("Domain")) {
        const dm = /cap ([A-Za-z0-9_]+): Domain/.exec(d.fix_hint);
        const domain = dm?.[1];
        if (domain) {
          for (let i = 0; i < lines.length; i++) {
            if (d.fn && lines[i]!.includes(`fn ${d.fn}(`) && !lines[i]!.includes(`cap ${domain}`)) {
              lines[i] = lines[i]!.replace("(", `(cap ${domain}: Domain, `);
            }
          }
        }
      }
      void m;
    }
  }
  void patches;
  return lines.join("\n");
}
