import type {
  FnNode, Instr, ModuleAst, Operand, Opcode, ParamNode, QueryNode, TableNode, TopLevel, TypeNode,
} from "./ast.js";
import { isSecretType, typeToString, typesEqual, unwrapSecret } from "./ast.js";
import { buildCfg, computeDominators, dominates, loopHeaderBlocks, verifyCfgAndSsa } from "./cfg.js";
import { checkCompat } from "./compat.js";
import { diag, failResult, okResult, type CheckResult, type Diagnostic } from "./diagnostics.js";
import { attachFixes } from "./fixmeta.js";
import { parse } from "./parser.js";
import { isStdlibOp, SYMBOL_FIRST_ARG } from "./builtins.js";
import {
  analyzeIntervals,
  checkCallPreconditions,
  checkDivZero,
  checkReturnPostconditions,
  validateContracts,
} from "./contracts.js";
import {
  cloneDiagnostics,
  verifyCacheKey,
  type FunctionBinaryCache,
} from "./compile-cache.js";
import { sha256Hex } from "./sha256.js";

interface Symbols {
  schemas: Map<string, { fields: Map<string, TypeNode> }>;
  tables: Map<string, TableNode>;
  queries: Map<string, QueryNode>;
  connectors: Map<string, { domain: string; allowSecrets: boolean }>;
  fns: Map<string, FnNode>;
  frames: Set<string>;
  routes: Map<string, string>;
}

interface ValueInfo {
  type: TypeNode;
  secret: boolean;
  isCap: boolean;
  name?: string;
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

function collect(mod: ModuleAst, out: Diagnostic[]): Symbols {
  const s: Symbols = {
    schemas: new Map(),
    tables: new Map(),
    queries: new Map(),
    connectors: new Map(),
    fns: new Map(),
    frames: new Set(),
    routes: new Map(),
  };
  const noteDup = (kind: string, name: string, line: number, exists: boolean) => {
    if (!exists) return;
    out.push(diag({
      fn: kind === "fn" ? name : null, instr: null, code: "E213_DUPLICATE_DECL",
      message: `duplicate ${kind} '${name}'`,
      fix_hint: `Rename or remove the duplicate ${kind} declaration.`,
      line,
    }));
  };
  for (const d of mod.decls) {
    if (d.kind === "schema") {
      noteDup("schema", d.name, d.line, s.schemas.has(d.name));
      s.schemas.set(d.name, { fields: new Map(d.fields.map((f) => [f.name, f.type])) });
    }
    if (d.kind === "table") {
      noteDup("table", d.name, d.line, s.tables.has(d.name));
      s.tables.set(d.name, d);
    }
    if (d.kind === "query") {
      noteDup("query", d.name, d.line, s.queries.has(d.name));
      s.queries.set(d.name, d);
    }
    if (d.kind === "connector") {
      noteDup("connector", d.name, d.line, s.connectors.has(d.name));
      s.connectors.set(d.name, { domain: d.domain, allowSecrets: d.allowSecrets });
    }
    if (d.kind === "fn") {
      noteDup("fn", d.name, d.line, s.fns.has(d.name));
      s.fns.set(d.name, d);
    }
    if (d.kind === "frame") s.frames.add(d.name);
    if (d.kind === "route") s.routes.set(d.name, d.handler);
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
  }
  return out;
}

const FX_CALLEES: Record<string, Set<string>> = {
  pure: new Set(["pure"]),
  io: new Set(["pure", "io"]),
  alloc: new Set(["pure", "io", "alloc"]),
  net: new Set(["pure", "io", "net"]),
  db_read: new Set(["pure", "io", "alloc", "db_read"]),
  db_write: new Set(["pure", "io", "alloc", "db_read", "db_write"]),
};

function fxAllowsCallee(callerFx: string, calleeFx: string): boolean {
  return (FX_CALLEES[callerFx] ?? new Set()).has(calleeFx);
}

function capMatches(arg: ValueInfo, paramName: string, param: TypeNode): boolean {
  if (!arg.isCap) return false;
  const t = unwrapSecret(arg.type);
  if (param.kind === "domain") return t.kind === "domain" && arg.name === paramName;
  if (param.kind === "tablecap") return t.kind === "tablecap" && t.table === param.table;
  if (param.kind === "llmcap") {
    return t.kind === "llmcap"
      && t.maxCost > 0 && t.timeoutMs > 0
      && param.maxCost > 0 && param.timeoutMs > 0
      && t.maxCost >= param.maxCost && t.timeoutMs >= param.timeoutMs;
  }
  return typesEqual(t, param);
}

function callerHoldsCap(fn: FnNode, param: { name: string; type: TypeNode }): boolean {
  return fn.params.some((p) => {
    if (!p.cap) return false;
    if (param.type.kind === "domain") return p.type.kind === "domain" && p.name === param.name;
    if (param.type.kind === "tablecap") return p.type.kind === "tablecap" && p.type.table === param.type.table;
    if (param.type.kind === "llmcap") {
      return p.type.kind === "llmcap"
        && p.type.maxCost > 0 && p.type.timeoutMs > 0
        && param.type.maxCost > 0 && param.type.timeoutMs > 0
        && p.type.maxCost >= param.type.maxCost && p.type.timeoutMs >= param.type.timeoutMs;
    }
    return false;
  });
}

function typesCompatible(actual: TypeNode, expected: TypeNode): boolean {
  const a = unwrapSecret(actual);
  const e = unwrapSecret(expected);
  if (typesEqual(a, e)) return true;
  if (a.kind === "named" && e.kind === "named" && a.name === e.name) return true;
  return false;
}

function hasLlmCap(fn: FnNode): boolean {
  return fn.params.some((p) => p.cap && p.type.kind === "llmcap" && p.type.maxCost > 0 && p.type.timeoutMs > 0);
}

function queryTables(q: QueryNode): string[] {
  return [q.table, ...(q.joins ?? []).map((j) => j.table)];
}

function bareCol(column: string): string {
  return column.includes(".") ? column.slice(column.lastIndexOf(".") + 1) : column;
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
    if (ins.kind === "br_if" || ins.kind === "br") {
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
    if (op.name === "na") return { type: prim("f64", op.line), secret: false, isCap: false };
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
  if (op.kind === "f64") return { type: prim("f64", op.line), secret: false, isCap: false };
  if (op.kind === "i64") return { type: prim("i64", op.line), secret: false, isCap: false };
  if (op.kind === "bool") return { type: prim("bool", op.line), secret: false, isCap: false };
  if (op.kind === "str") return { type: prim("str", op.line), secret: false, isCap: false };
  if (op.kind === "ctx_tenant") return { type: prim("str", op.line), secret: false, isCap: false };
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

const INDIRECT_OPS = new Set([
  "async.spawn", "async.fanout", "policy.retry",
  "slice.map", "slice.filter", "slice.flat_map", "slice.group_by",
  "slice.any", "slice.all", "slice.reduce",
]);

function pushUnique(out: Diagnostic[], d: Diagnostic): void {
  if (out.some((x) => x.code === d.code && x.fn === d.fn && x.line === d.line && x.message === d.message)) return;
  out.push(d);
}

function checkQuerySecrets(
  fn: FnNode,
  q: QueryNode,
  argOps: Operand[],
  env: Map<string, ValueInfo>,
  ssa: Map<number, ValueInfo>,
  dest: number | null,
  line: number,
  out: Diagnostic[],
): void {
  const n = Math.min(argOps.length, q.params.length);
  for (let i = 0; i < n; i++) {
    const param = q.params[i]!;
    const arg = resolveOperand(argOps[i]!, env, ssa, fn, dest, out);
    if (!arg) continue;
    if ((arg.secret || isSecretType(arg.type)) && !isSecretType(param.type)) {
      pushUnique(out, diag({
        fn: fn.name, instr: dest, code: "E420_SECRET_LEAK",
        message: `secret value passed to non-secret query parameter '${param.name}' of ${q.name}`,
        fix_hint: `Declare query parameter '${param.name}' as secret<${typeToString(unwrapSecret(param.type))}> or pass a non-secret value.`,
        line,
      }));
    }
  }
}

function checkIndirectCallee(
  fn: FnNode,
  op: string,
  args: Operand[],
  vals: Array<ValueInfo | null>,
  env: Map<string, ValueInfo>,
  ssa: Map<number, ValueInfo>,
  sym: Symbols,
  line: number,
  dest: number | null,
  out: Diagnostic[],
): void {
  if (!INDIRECT_OPS.has(op)) return;
  const calleeIdx = op.startsWith("slice.") ? 1 : 0;
  const calleeOp = args[calleeIdx];
  const calleeName = calleeOp?.kind === "name" ? calleeOp.name : null;
  if (!calleeName) return;
  const callee = sym.fns.get(calleeName);
  if (!callee) return;

  if (!fxAllowsCallee(fn.mode.fx, callee.mode.fx)) {
    pushUnique(out, diag({
      fn: fn.name, instr: dest, code: "E300_EFFECT",
      message: `fx=${fn.mode.fx} cannot call ${calleeName} with fx=${callee.mode.fx}`,
      fix_hint: `Raise ${fn.name} to an fx mode that subsumes ${callee.mode.fx}, or call a callee whose effects ${fn.mode.fx} already permits.`,
      line,
    }));
  }

  for (const param of callee.params) {
    if (!param.cap) continue;
    if (!callerHoldsCap(fn, param)) {
      pushUnique(out, diag({
        fn: fn.name, instr: dest, code: "E410_CAPABILITY_DENIED",
        message: `${op} of ${calleeName} requires capability ${typeToString(param.type)} for '${param.name}'`,
        fix_hint: `Add a matching cap parameter to ${fn.name} so ${calleeName} can be invoked indirectly.`,
        line,
      }));
    }
  }

  const valueParams = callee.params.filter((p) => !p.cap);
  const leak = (arg: ValueInfo | null | undefined, param: ParamNode | undefined) => {
    if (!arg || !param) return;
    if ((arg.secret || isSecretType(arg.type)) && !isSecretType(param.type)) {
      pushUnique(out, diag({
        fn: fn.name, instr: dest, code: "E420_SECRET_LEAK",
        message: `secret value passed to non-secret parameter '${param.name}' of ${calleeName}`,
        fix_hint: `Change '${param.name}' to secret<${typeToString(unwrapSecret(param.type))}> or pass a non-secret handle.`,
        line,
      }));
    }
  };

  if (op === "async.spawn" || op === "policy.retry" || op === "async.fanout") {
    const n = Math.min(args.length - 1, valueParams.length);
    for (let i = 0; i < n; i++) {
      const arg = vals[i + 1] ?? resolveOperand(args[i + 1]!, env, ssa, fn, dest, out);
      leak(arg, valueParams[op === "async.fanout" ? 0 : i]);
    }
    return;
  }

  const sliceVal = vals[0] ?? (args[0] ? resolveOperand(args[0], env, ssa, fn, dest, out) : null);
  if (op === "slice.reduce") {
    leak(vals[2] ?? (args[2] ? resolveOperand(args[2], env, ssa, fn, dest, out) : null), valueParams[0]);
    leak(sliceVal, valueParams[1] ?? valueParams[0]);
    return;
  }
  leak(sliceVal, valueParams[0]);
}

function isSecretVal(v: ValueInfo | null | undefined): boolean {
  return !!v && (v.secret || isSecretType(v.type));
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
  validateContracts(fn, out);
  const env = new Map<string, ValueInfo>();
  for (const p of fn.params) {
    env.set(p.name, { type: p.type, secret: isSecretType(p.type), isCap: p.cap, name: p.name });
  }
  const ssa = new Map<number, ValueInfo>();
  const defined = new Set<number>();
  const tables = grantedTables(fn);
  const domains = grantedDomains(fn);
  const cfg = buildCfg(fn);
  const domInfo = computeDominators(cfg);
  const loopHeaders = loopHeaderBlocks(cfg, domInfo);
  const ranges = loopRanges(fn);
  const labels = new Set<string>();
  const laterDefs = new Map<number, number>();
  fn.body.forEach((ins, i) => {
    if (ins.kind === "assign" && !laterDefs.has(ins.dest)) laterDefs.set(ins.dest, cfg.instrToBlock[i]!);
    if (ins.kind !== "label") return;
    if (labels.has(ins.name)) {
      out.push(diag({
        fn: fn.name, instr: null, code: "E212_DUPLICATE_LABEL",
        message: `duplicate label '${ins.name}'`,
        fix_hint: `Use a unique label name inside ${fn.name}.`,
        line: ins.line,
      }));
    }
    labels.add(ins.name);
  });

  const handleOp = (op: string, args: Operand[], schema: string | undefined, dest: number | null, line: number, idx: number) => {
    checkEffect(fn, op, line, dest, out);
    const vals = args.map((a, i) => {
      // First argument of several ops is a symbol, not a value.
      if (i === 0 && a.kind === "name" && SYMBOL_FIRST_ARG.has(op) && op !== "slice.map" && op !== "slice.filter" && op !== "slice.flat_map" && op !== "slice.group_by" && op !== "slice.any" && op !== "slice.all" && op !== "slice.reduce") {
        return null;
      }
      if ((op === "slice.map" || op === "slice.filter" || op === "slice.flat_map" || op === "slice.group_by" || op === "slice.any" || op === "slice.all" || op === "slice.reduce" || op === "async.spawn" || op === "async.fanout" || op === "policy.retry") && a.kind === "name" && sym.fns.has(a.name)) {
        return null;
      }
      if (op === "phi" && i >= 1 && a.kind === "ssa" && !ssa.has(a.index) && laterDefs.has(a.index)) {
        const phiBlock = cfg.instrToBlock[idx]!;
        if (loopHeaders.has(phiBlock)) {
          const backPreds = cfg.blocks[phiBlock]!.preds.filter((p) => domInfo.reachable.has(p) && dominates(domInfo, phiBlock, p));
          const defBlock = laterDefs.get(a.index)!;
          if (backPreds.some((p) => dominates(domInfo, defBlock, p))) {
            return { type: prim("f64", a.line), secret: false, isCap: false };
          }
        }
      }
      return resolveOperand(a, env, ssa, fn, dest, out);
    });

    if (op === "add.f64" || op === "sub.f64" || op === "mul.f64" || op === "div.f64" || op === "lt.f64" || op === "gt.f64") {
      expectPrim(vals[0] ?? null, "f64", fn, dest ?? idx, line, out);
      expectPrim(vals[1] ?? null, "f64", fn, dest ?? idx, line, out);
    } else if (op === "add.i64" || op === "sub.i64" || op === "mul.i64" || op === "eq.i64" || op === "lt.i64" || op === "gt.i64" || op === "div.i64" || op === "rem.i64") {
      expectPrim(vals[0] ?? null, "i64", fn, dest ?? idx, line, out);
      expectPrim(vals[1] ?? null, "i64", fn, dest ?? idx, line, out);
    } else if (isStdlibOp(op) && op !== "phi") {
      if (op === "db.query_batch") {
        checkEffect(fn, "db.query", line, dest, out);
        const qn = args[0]?.kind === "name" ? args[0].name : null;
        const q = qn ? sym.queries.get(qn) : undefined;
        if (!q) {
          out.push(diag({
            fn: fn.name, instr: dest, code: "E501_UNKNOWN_COLUMN",
            message: `unknown query '${qn ?? "?"}'`,
            fix_hint: "Declare the query before calling db.query_batch.",
            line,
          }));
        } else {
          for (const tname of queryTables(q)) {
            if (!tables.has(tname)) {
              out.push(diag({
                fn: fn.name, instr: dest, code: "E410_CAPABILITY_DENIED",
                message: `query '${q.name}' touches table '${tname}' without a Table cap`,
                fix_hint: `Add parameter 'cap ${tname}: Table<${tname}>' to ${fn.name}.`,
                line,
              }));
            }
          }
          checkQuerySecrets(fn, q, args.slice(1), env, ssa, dest, line, out);
        }
      }
      checkIndirectCallee(fn, op, args, vals, env, ssa, sym, line, dest, out);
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
        if (!fxAllowsCallee(fn.mode.fx, callee.mode.fx)) {
          out.push(diag({
            fn: fn.name, instr: dest, code: "E300_EFFECT",
            message: `fx=${fn.mode.fx} cannot call ${calleeName} with fx=${callee.mode.fx}`,
            fix_hint: `Raise ${fn.name} to an fx mode that subsumes ${callee.mode.fx}, or call a callee whose effects ${fn.mode.fx} already permits.`,
            line,
          }));
        }
        if (callArgs.length !== callee.params.length) {
          out.push(diag({
            fn: fn.name, instr: dest, code: "E200_ARITY",
            message: `${calleeName} expects ${callee.params.length} args, got ${callArgs.length}`,
            fix_hint: `Pass ${callee.params.length} arguments.`,
            line,
          }));
        }
        const n = Math.min(callArgs.length, callee.params.length);
        for (let i = 0; i < n; i++) {
          const param = callee.params[i]!;
          const argOp = callArgs[i]!;
          const arg = resolveOperand(argOp, env, ssa, fn, dest, out);
          if (!arg) continue;
          if (param.cap) {
            if (!arg.isCap || !capMatches(arg, param.name, param.type)) {
              out.push(diag({
                fn: fn.name, instr: dest, code: "E410_CAPABILITY_DENIED",
                message: `call to ${calleeName} requires capability ${typeToString(param.type)} for '${param.name}'`,
                fix_hint: `Pass a matching cap argument for '${param.name}'.`,
                line,
              }));
            }
            continue;
          }
          if ((arg.secret || isSecretType(arg.type)) && !isSecretType(param.type)) {
            out.push(diag({
              fn: fn.name, instr: dest, code: "E420_SECRET_LEAK",
              message: `secret value passed to non-secret parameter '${param.name}' of ${calleeName}`,
              fix_hint: `Change '${param.name}' to secret<${typeToString(unwrapSecret(param.type))}> or pass a non-secret handle.`,
              line,
            }));
          }
          if (!typesCompatible(arg.type, param.type)) {
            out.push(diag({
              fn: fn.name, instr: dest, code: "E200_TYPE",
              message: `argument ${i + 1} of ${calleeName} expects ${typeToString(param.type)}, got ${typeToString(arg.type)}`,
              fix_hint: `Pass a value of type ${typeToString(param.type)}.`,
              line,
            }));
          }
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
      if (vals.some((v) => isSecretVal(v))) {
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
        if (vals.slice(1).some((v) => isSecretVal(v)) && !conn.allowSecrets) {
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
        for (const tname of queryTables(q)) {
          if (!tables.has(tname)) {
            out.push(diag({
              fn: fn.name, instr: dest, code: "E410_CAPABILITY_DENIED",
              message: `query '${q.name}' touches table '${tname}' without a Table cap`,
              fix_hint: `Add parameter 'cap ${tname}: Table<${tname}>' to ${fn.name}.`,
              line,
            }));
          }
        }
        checkQuerySecrets(fn, q, args.slice(1), env, ssa, dest, line, out);
        const table = sym.tables.get(q.table);
        // Tenant isolation is reported once per query in verifyQueries.
        if (q.op === "select" && fn.mode.fx === "db_write") {
          // allowed
        }
        if ((q.op === "insert" || q.op === "upsert") && fn.mode.fx !== "db_write") {
          out.push(diag({
            fn: fn.name, instr: dest, code: "E300_EFFECT",
            message: `${q.op} query '${q.name}' requires fx=db_write`,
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
        if (fn.params.some((p) => !p.cap && p.type.kind === "llmcap")) {
          out.push(diag({
            fn: fn.name, instr: dest, code: "E410_CAPABILITY_DENIED",
            message: "ai.infer requires an explicit cap LlmCap parameter",
            fix_hint: "Mark the LlmCap parameter with `cap`, for example `cap llm: LlmCap<0.02, 3000>`.",
            line,
          }));
        }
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
      if (vals.some((v) => isSecretVal(v))) {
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
      let secret = vals.some((v) => isSecretVal(v));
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
      } else if (op === "phi") {
        type = vals[0]?.type ?? prim("f64", line);
        secret = vals.some((v) => v?.secret);
      } else if (op === "lt.i64" || op === "gt.i64" || op === "result.is_ok" || op === "na.is" || op === "slice.any" || op === "slice.all" || op === "str.regex_match" || op === "webhook.verify" || op === "rate.limit") {
        type = prim("bool", line);
      } else if (op === "div.i64" || op === "rem.i64" || op === "slice.len") {
        type = prim("i64", line);
      } else if (op === "str.split") {
        type = { kind: "slice", inner: prim("str", line), line };
      } else if (op === "json.parse" || op === "str.base64_decode") {
        type = { kind: "result", ok: prim("str", line), err: prim("str", line), line };
      } else if (op === "slice.get") {
        const src = vals[0]?.type;
        const inner = src && unwrapSecret(src).kind === "slice" ? (unwrapSecret(src) as { inner: TypeNode }).inner : prim("f64", line);
        type = inner;
        if (isSecretType(inner)) secret = true;
      } else if (op.startsWith("str.") || op.startsWith("url.") || op === "json.stringify" || op === "hmac.sha256") {
        type = prim("str", line);
      } else if (op === "stats.rolling_mean" || op === "na.fill") {
        type = { kind: "slice", inner: prim("f64", line), line };
      } else if (op === "stats.linreg" || op === "frame.select") {
        type = op === "stats.linreg" ? prim("str", line) : { kind: "slice", inner: prim("f64", line), line };
      } else if (op.startsWith("stats.") || op === "min.f64" || op === "max.f64" || op === "abs.f64" || op === "clamp.f64" || op === "lerp.f64" || op === "vec.dot" || op === "vec.cosine" || op === "frame.summarize" || op === "slice.reduce") {
        type = prim("f64", line);
      } else if (op === "frame.filter" || op === "frame.mutate") {
        type = { kind: "named", name: "frame", line };
      } else if (op.startsWith("slice.") || op === "db.query_batch" || op.startsWith("frame.") || op === "rag.retrieve" || op === "async.fanout") {
        type = { kind: "slice", inner: prim("f64", line), line };
        if (op === "rag.retrieve") type = { kind: "slice", inner: prim("str", line), line };
        if (op === "slice.map" && vals[0]) type = vals[0].type;
      } else if (op === "result.ok" || op === "result.err") {
        if (fn.ret.kind === "result") {
          type = fn.ret;
        } else if (op === "result.ok") {
          type = { kind: "result", ok: vals[0]?.type ?? prim("str", line), err: prim("str", line), line };
        } else {
          type = { kind: "result", ok: prim("f64", line), err: vals[0]?.type ?? prim("str", line), line };
        }
      } else if (op === "async.spawn" || op === "policy.retry") {
        const calleeName = args[0]?.kind === "name" ? args[0].name : "";
        const callee = sym.fns.get(calleeName);
        type = callee?.ret ?? prim("str", line);
        if (callee && isSecretType(callee.ret)) secret = true;
      } else if (op === "async.fanout") {
        const calleeName = args[0]?.kind === "name" ? args[0].name : "";
        const callee = sym.fns.get(calleeName);
        type = { kind: "slice", inner: callee?.ret ?? prim("f64", line), line };
        if (callee && isSecretType(callee.ret)) secret = true;
      } else if (op === "result.unwrap_or" || op === "try" || op === "async.await" || op === "actor.recv") {
        type = vals[0]?.type ?? prim("str", line);
        if (op === "result.unwrap_or" && vals[0] && unwrapSecret(vals[0].type).kind === "result") {
          type = (unwrapSecret(vals[0].type) as { ok: TypeNode }).ok;
        }
      } else if (op === "actor.send") {
        type = prim("str", line);
      }
      if (op === "hmac.sha256" || op === "webhook.verify") secret = false;
      if (INDIRECT_OPS.has(op)) {
        const calleeIdx = op.startsWith("slice.") ? 1 : 0;
        const calleeOp = args[calleeIdx];
        const callee = calleeOp?.kind === "name" ? sym.fns.get(calleeOp.name) : undefined;
        if (callee && isSecretType(callee.ret)) secret = true;
      }
      ssa.set(dest, { type, secret, isCap: false });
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
        if (v && isSecretVal(v) && !isSecretType(fn.ret)) {
          out.push(diag({
            fn: fn.name, instr: null, code: "E420_SECRET_LEAK",
            message: "secret value returned from function",
            fix_hint: `Change the return type to ${typeToString({ kind: "secret", inner: unwrapSecret(v.type), line: ins.line })} or return a non-secret handle.`,
            line: ins.line,
          }));
        } else if (v && !typesCompatible(v.type, fn.ret)) {
          out.push(diag({
            fn: fn.name, instr: null, code: "E200_TYPE",
            message: `return type ${typeToString(v.type)} does not match ${typeToString(fn.ret)}`,
            fix_hint: `Return a value of type ${typeToString(fn.ret)}.`,
            line: ins.line,
          }));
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
    } else if (ins.kind === "br") {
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

  const lookup = (op: Operand): ValueInfo | null => {
    if (op.kind === "ssa") return ssa.get(op.index) ?? null;
    if (op.kind === "name") return env.get(op.name) ?? null;
    return null;
  };
  let taintChanged = true;
  while (taintChanged) {
    taintChanged = false;
    for (const ins of fn.body) {
      if (ins.kind !== "assign") continue;
      const cur = ssa.get(ins.dest);
      if (!cur) continue;
      let secret = ins.args.some((a) => lookup(a)?.secret);
      if (ins.op === "call") {
        const calleeName = ins.args[0]?.kind === "name" ? ins.args[0].name : "";
        const callee = sym.fns.get(calleeName);
        if (callee && isSecretType(callee.ret)) secret = true;
      } else if (INDIRECT_OPS.has(ins.op)) {
        const calleeIdx = ins.op.startsWith("slice.") ? 1 : 0;
        const calleeOp = ins.args[calleeIdx];
        const callee = calleeOp?.kind === "name" ? sym.fns.get(calleeOp.name) : undefined;
        if (callee && isSecretType(callee.ret)) secret = true;
      } else if (ins.op === "db.query" || ins.op === "ai.infer" || ins.op === "net.post") {
        secret = false;
      }
      if (ins.op === "hmac.sha256" || ins.op === "webhook.verify") secret = false;
      if (secret !== cur.secret) {
        ssa.set(ins.dest, { ...cur, secret });
        taintChanged = true;
      }
    }
  }

  fn.body.forEach((ins: Instr, idx) => {
    if (ins.kind === "ret") {
      if (ins.value && isSecretVal(lookup(ins.value)) && !isSecretType(fn.ret)) {
        pushUnique(out, diag({
          fn: fn.name, instr: null, code: "E420_SECRET_LEAK",
          message: "secret value returned from function",
          fix_hint: `Change the return type to ${typeToString({ kind: "secret", inner: unwrapSecret(lookup(ins.value)!.type), line: ins.line })} or return a non-secret handle.`,
          line: ins.line,
        }));
      }
      return;
    }
    if (ins.kind !== "assign" && ins.kind !== "side") return;
    const op = ins.op;
    const args = ins.args;
    const dest = ins.kind === "assign" ? ins.dest : null;
    const line = ins.line;
    if (op === "log" && args.some((a) => isSecretVal(lookup(a)))) {
      pushUnique(out, diag({
        fn: fn.name, instr: dest, code: "E420_SECRET_LEAK",
        message: "secret value passed to log",
        fix_hint: "Log a redacted identifier instead of the secret payload.",
        line,
        fix: { startLine: line, endLine: line, replacement: `  // fixed: secret is not logged` },
      }));
    } else if (op === "ai.infer" && args.some((a) => isSecretVal(lookup(a)))) {
      pushUnique(out, diag({
        fn: fn.name, instr: dest, code: "E420_SECRET_LEAK",
        message: "secret value passed to ai.infer",
        fix_hint: "Send a non-secret prompt or a redacted handle.",
        line,
      }));
    } else if (op === "net.post") {
      const connName = args[0]?.kind === "name" ? args[0].name : null;
      const conn = connName ? sym.connectors.get(connName) : undefined;
      if (conn && args.slice(1).some((a) => isSecretVal(lookup(a))) && !conn.allowSecrets) {
        pushUnique(out, diag({
          fn: fn.name, instr: dest, code: "E420_SECRET_LEAK",
          message: `secret sent to unauthorized domain '${conn.domain}'`,
          fix_hint: "Do not send secrets over net.post, or mark the connector allow_secrets true.",
          line,
        }));
      }
    } else if (op === "call") {
      const calleeName = args[0]?.kind === "name" ? args[0].name : null;
      const callee = calleeName ? sym.fns.get(calleeName) : undefined;
      if (!callee) return;
      const n = Math.min(args.length - 1, callee.params.length);
      for (let i = 0; i < n; i++) {
        const param = callee.params[i]!;
        if (param.cap) continue;
        const arg = lookup(args[i + 1]!);
        if (arg && (arg.secret || isSecretType(arg.type)) && !isSecretType(param.type)) {
          pushUnique(out, diag({
            fn: fn.name, instr: dest, code: "E420_SECRET_LEAK",
            message: `secret value passed to non-secret parameter '${param.name}' of ${calleeName}`,
            fix_hint: `Change '${param.name}' to secret<${typeToString(unwrapSecret(param.type))}> or pass a non-secret handle.`,
            line,
          }));
        }
      }
    } else if (op === "db.query" || op === "db.query_batch") {
      const qn = args[0]?.kind === "name" ? args[0].name : null;
      const q = qn ? sym.queries.get(qn) : undefined;
      if (q) checkQuerySecrets(fn, q, args.slice(1), env, ssa, dest, line, out);
    } else if (INDIRECT_OPS.has(op)) {
      const vals = args.map((a) => lookup(a));
      checkIndirectCallee(fn, op, args, vals, env, ssa, sym, line, dest, out);
    }
    void idx;
  });

  if (!fn.body.some((ins) => ins.kind === "ret")) {
    out.push(diag({
      fn: fn.name, instr: null, code: "E214_MISSING_RET",
      message: `function '${fn.name}' has no ret instruction`,
      fix_hint: `Add 'ret <value>' at the end of ${fn.name}.`,
      line: fn.line,
    }));
  }

  const lookupResolved = (op: Operand): ValueInfo | null => {
    if (op.kind === "ssa") return ssa.get(op.index) ?? null;
    if (op.kind === "name") return env.get(op.name) ?? null;
    if (op.kind === "f64") return { type: prim("f64", op.line), secret: false, isCap: false };
    if (op.kind === "i64") return { type: prim("i64", op.line), secret: false, isCap: false };
    if (op.kind === "bool") return { type: prim("bool", op.line), secret: false, isCap: false };
    if (op.kind === "str") return { type: prim("str", op.line), secret: false, isCap: false };
    return null;
  };
  for (const ins of fn.body) {
    if (ins.kind !== "assign" || ins.op !== "phi") continue;
    if (ins.args.length < 2) {
      out.push(diag({
        fn: fn.name, instr: ins.dest, code: "E200_TYPE",
        message: `phi requires at least 2 operands, got ${ins.args.length}`,
        fix_hint: "Pass the initial value and the loop back-edge value to phi.",
        line: ins.line,
      }));
      continue;
    }
    const incoming = ins.args.map((a) => lookupResolved(a)).filter((v): v is ValueInfo => v !== null);
    if (incoming.length < 2) continue;
    const expected = incoming[0]!;
    for (let i = 1; i < incoming.length; i++) {
      const got = incoming[i]!;
      if (!typesCompatible(got.type, expected.type) && !typesCompatible(expected.type, got.type)) {
        out.push(diag({
          fn: fn.name, instr: ins.dest, code: "E200_TYPE",
          message: `phi operands have incompatible types ${typeToString(expected.type)} and ${typeToString(got.type)}`,
          fix_hint: "Make every phi incoming value the same type.",
          line: ins.line,
        }));
      }
    }
  }

  verifyCfgAndSsa(fn, cfg, domInfo, out);

  const intervals = analyzeIntervals(fn);
  for (const ins of fn.body) {
    if (ins.kind === "assign") {
      checkDivZero(fn, ins, intervals, out);
      if (ins.op === "call") {
        const calleeName = ins.args[0]?.kind === "name" ? ins.args[0].name : null;
        const callee = calleeName ? sym.fns.get(calleeName) : undefined;
        if (callee) {
          checkCallPreconditions(fn, callee, ins.args.slice(1), intervals, ins.dest, ins.line, out);
        }
      }
    } else if (ins.kind === "ret") {
      checkReturnPostconditions(fn, ins.value, intervals, ins.line, out);
    }
  }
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
    const known = new Set<string>();
    const addTableCols = (tname: string) => {
      const t = sym.tables.get(tname);
      if (!t) return;
      for (const c of t.columns) {
        known.add(c.name);
        known.add(`${tname}.${c.name}`);
      }
    };
    addTableCols(d.table);
    for (const j of d.joins ?? []) {
      if (!sym.tables.has(j.table)) {
        out.push(diag({
          fn: null, instr: null, code: "E501_UNKNOWN_COLUMN",
          message: `query '${d.name}' joins unknown table '${j.table}'`,
          fix_hint: `Declare table ${j.table}.`,
          line: j.line,
        }));
      }
      addTableCols(j.table);
    }
    const colOk = (c: string) => {
      if (known.has(c)) return true;
      const bare = c.includes(".") ? c.slice(c.lastIndexOf(".") + 1) : c;
      return known.has(bare);
    };
    for (const c of d.columns) {
      if (!colOk(c)) {
        out.push(diag({
          fn: null, instr: null, code: "E501_UNKNOWN_COLUMN",
          message: `query '${d.name}' references unknown column '${c}' on table '${d.table}'`,
          fix_hint: `Use a column declared on table ${d.table}.`,
          line: d.line,
        }));
      }
    }
    for (const p of d.preds) {
      if (!colOk(p.column)) {
        out.push(diag({
          fn: null, instr: null, code: "E501_UNKNOWN_COLUMN",
          message: `query '${d.name}' filters unknown column '${p.column}'`,
          fix_hint: `Filter on a real column of ${d.table}.`,
          line: p.line,
        }));
      }
    }
    const scoped = [d.table, ...(d.joins ?? []).map((j) => j.table)];
    const joined = (d.joins ?? []).length > 0;
    const isolated = new Set<string>();
    for (const tname of scoped) {
      const t = sym.tables.get(tname);
      if (!t || !tenantScoped(t)) {
        isolated.add(tname);
        continue;
      }
      const ok = d.preds.some((p) => {
        if (p.kind !== "eq_tenant") return false;
        if (!joined) return true;
        if (tname === d.table) return p.column === "tenant" || p.column === `${tname}.tenant`;
        return p.column === `${tname}.tenant`;
      });
      if (ok) isolated.add(tname);
    }
    let grew = true;
    while (grew) {
      grew = false;
      for (const j of d.joins ?? []) {
        const leftTenant = bareCol(j.left) === "tenant";
        const rightTenant = bareCol(j.right) === "tenant";
        if (!leftTenant || !rightTenant) continue;
        const leftTable = j.left.includes(".") ? j.left.slice(0, j.left.lastIndexOf(".")) : d.table;
        const rightTable = j.right.includes(".") ? j.right.slice(0, j.right.lastIndexOf(".")) : j.table;
        if (isolated.has(leftTable) && !isolated.has(rightTable)) {
          isolated.add(rightTable);
          grew = true;
        }
        if (isolated.has(rightTable) && !isolated.has(leftTable)) {
          isolated.add(leftTable);
          grew = true;
        }
      }
    }
    for (const tname of scoped) {
      const t = sym.tables.get(tname);
      if (t && tenantScoped(t) && !isolated.has(tname)) {
        out.push(diag({
          fn: null, instr: null, code: "E430_TENANT_ISOLATION",
          message: `tenant-scoped table '${tname}' queried without tenant=ctx.tenant`,
          fix_hint: joined
            ? `Add \`${tname}.tenant = ctx.tenant\` or join ${tname} on tenant.`
            : "Add `and tenant = ctx.tenant` to the query where clause.",
          line: d.line,
        }));
      }
    }
  }
}

/** Serialize every security-relevant non-function declaration field for cache fingerprints. */
function serializeNonFn(d: TopLevel): string {
  switch (d.kind) {
    case "mod": return `mod ${d.name}`;
    case "intent": return `intent ${d.text}`;
    case "cap": return `cap ${d.name}:${typeToString(d.type)}`;
    case "schema":
      return `schema ${d.name}{${d.fields.map((f) => `${f.name}:${typeToString(f.type)}:${f.flags.join("+")}`).join(";")}}`;
    case "table":
      return `table ${d.name}{${d.columns.map((c) => `${c.name}:${typeToString(c.type)}:${c.flags.join("+")}`).join(";")}}`;
    case "query": {
      const params = d.params.map((p) => `${p.cap ? "cap " : ""}${p.name}:${typeToString(p.type)}`).join(",");
      const preds = d.preds.map((p) => {
        if (p.kind === "eq_param") return `${p.column}=$${p.param}`;
        if (p.kind === "eq_tenant") return `${p.column}=ctx.tenant`;
        return `${p.column}=${p.value}`;
      }).join("&");
      const joins = d.joins.map((j) => `${j.table}:${j.left}=${j.right}`).join(",");
      const order = d.orderBy.map((o) => `${o.column}:${o.dir}`).join(",");
      return `query ${d.name}(${params})->${d.table}|${d.op}|${d.columns.join(",")}|${preds}|${joins}|${d.groupBy.join(",")}|${order}|${d.limit ?? ""}|${d.offset ?? ""}`;
    }
    case "frame":
      return `frame ${d.name}{${d.columns.map((c) => `${c.name}:${typeToString(c.type)}`).join(";")}}`;
    case "route":
      return `route ${d.name} ${d.method} ${d.path} ${d.handler}`;
    case "connector":
      return `connector ${d.name} ${d.domain} ${d.allowSecrets ? 1 : 0}`;
    case "sim":
      return `sim ${d.name} ${d.runs} ${d.seed} ${d.faults.timeout},${d.faults.crash},${d.faults.deadlock} ${d.target} ${d.durable ? 1 : 0}`;
    case "compat":
      return `compat ${d.from}->${d.to}`;
    case "fn":
      return "";
  }
}

/** Serialize every security-relevant function signature field; bodies are hashed separately. */
function serializeFnInterface(fn: FnNode): string {
  const params = fn.params.map((p) => `${p.cap ? "cap " : ""}${p.name}:${typeToString(p.type)}`).join(",");
  const contracts = fn.contracts.map((c) => `${c.kind}:${c.expr}`).join(";");
  const policy = fn.policy ? `${fn.policy.timeoutMs},${fn.policy.retry},${fn.policy.circuitBreaker}` : "";
  return `fn ${fn.name}(${params})->${typeToString(fn.ret)}|${fn.mode.mem},${fn.mode.fx},${fn.mode.conc}|dur=${fn.durable ? 1 : 0}|pol=${policy}|${contracts}`;
}

export function moduleInterfaceSerial(mod: ModuleAst): string {
  const parts: string[] = [`module ${mod.name}`];
  for (const d of mod.decls) {
    if (d.kind === "fn") parts.push(serializeFnInterface(d));
    else parts.push(serializeNonFn(d));
  }
  return parts.join("\n");
}

export function moduleInterfaceFingerprint(mod: ModuleAst): string {
  return sha256Hex(moduleInterfaceSerial(mod));
}

function cachedSourceHash(fn: FnNode, cache: FunctionBinaryCache): string {
  const prev = cache.functions.get(fn.name);
  if (prev?.source === fn.source && prev.line === fn.line && prev.hash) return prev.hash;
  return sha256Hex(fn.source);
}

export function verifyModule(mod: ModuleAst, cache?: FunctionBinaryCache): CheckResult {
  const out: Diagnostic[] = [];
  const sym = collect(mod, out);
  verifyQueries(mod, sym, out);
  let fingerprint = "";
  if (cache) {
    const serial = moduleInterfaceSerial(mod);
    fingerprint = cache.interfaceSerial === serial && cache.interfaceFingerprint
      ? cache.interfaceFingerprint
      : sha256Hex(serial);
    cache.interfaceSerial = serial;
    if (!cache.verifyFunctions) cache.verifyFunctions = new Map();
    if (cache.interfaceFingerprint !== fingerprint) {
      cache.interfaceFingerprint = fingerprint;
      cache.verifyFunctions.clear();
    }
  }
  for (const d of mod.decls) {
    if (d.kind === "fn") {
      if (cache?.verifyFunctions) {
        const hash = cachedSourceHash(d, cache);
        const key = verifyCacheKey(d.name, d.line);
        const hit = cache.verifyFunctions.get(key);
        if (hit && hit.fingerprint === fingerprint && hit.hash === hash && hit.line === d.line) {
          if (hit.diagnostics.length) out.push(...cloneDiagnostics(hit.diagnostics));
        } else {
          const start = out.length;
          verifyFn(d, sym, out);
          cache.verifyFunctions.set(key, {
            fingerprint,
            hash,
            line: d.line,
            diagnostics: start === out.length ? [] : cloneDiagnostics(out.slice(start)),
          });
        }
      } else {
        verifyFn(d, sym, out);
      }
    }
    if (d.kind === "route" && !sym.fns.has(d.handler)) {
      out.push(diag({
        fn: d.handler, instr: null, code: "E200_UNKNOWN_CALL",
        message: `route '${d.name}' handler '${d.handler}' is not declared`,
        fix_hint: `Declare fn ${d.handler}.`,
        line: d.line,
      }));
    }
  }
  if (cache?.verifyFunctions) {
    const live = new Set(mod.decls.filter((d): d is FnNode => d.kind === "fn").map((d) => verifyCacheKey(d.name, d.line)));
    for (const key of [...cache.verifyFunctions.keys()]) {
      if (!live.has(key)) cache.verifyFunctions.delete(key);
    }
  }
  out.push(...checkCompat(mod));
  if (out.length === 0) return okResult();
  return failResult(out);
}

export function checkSource(source: string): CheckResult {
  try {
    const parsed = parse(source);
    if (!parsed.ast || parsed.diagnostics.length > 0) {
      const diagnostics = parsed.diagnostics.length ? parsed.diagnostics : [diag({
        fn: null, instr: null, code: "E100_PARSE",
        message: "parse failed",
        fix_hint: "Fix syntax errors.",
        line: 1,
      })];
      return failResult(attachFixes(source, diagnostics));
    }
    const result = verifyModule(parsed.ast);
    return { ...result, diagnostics: attachFixes(source, result.diagnostics) };
  } catch (err) {
    return failResult([diag({
      fn: null, instr: null, code: "E100_PARSE",
      message: err instanceof Error ? err.message : String(err),
      fix_hint: "Fix the syntax so the file matches the Verlo grammar.",
      line: 1,
    })]);
  }
}
