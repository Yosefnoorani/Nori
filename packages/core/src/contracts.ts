import type { Contract, FnNode, Instr, Operand } from "./ast.js";
import { buildCfg, computeDominators, loopHeaderBlocks } from "./cfg.js";
import { diag, type Diagnostic } from "./diagnostics.js";

export interface Interval {
  lo: number;
  hi: number;
  loOpen: boolean;
  hiOpen: boolean;
}

export interface ParsedContract {
  left: string;
  op: ">=" | "<=" | ">" | "<" | "==" | "!=";
  right: string;
  rightNum: number | null;
}

const CONTRACT_RE = /^([A-Za-z_][A-Za-z0-9_.]*)\s*(>=|<=|==|!=|>|<)\s*([A-Za-z_][A-Za-z0-9_.]*|-?[0-9]+(?:\.[0-9]+)?)$/;

export function unbounded(): Interval {
  return { lo: Number.NEGATIVE_INFINITY, hi: Number.POSITIVE_INFINITY, loOpen: true, hiOpen: true };
}

export function point(n: number): Interval {
  return { lo: n, hi: n, loOpen: false, hiOpen: false };
}

export function parseContractExpr(expr: string): ParsedContract | null {
  const m = CONTRACT_RE.exec(expr.trim());
  if (!m) return null;
  const right = m[3]!;
  const rightNum = /^-?[0-9]+(?:\.[0-9]+)?$/.test(right) ? Number(right) : null;
  return { left: m[1]!, op: m[2] as ParsedContract["op"], right, rightNum };
}

function isEmpty(iv: Interval): boolean {
  if (iv.lo > iv.hi) return true;
  if (iv.lo === iv.hi && (iv.loOpen || iv.hiOpen)) return true;
  return false;
}

function applyBound(iv: Interval, op: ParsedContract["op"], c: number): Interval {
  const next = { ...iv };
  if (op === ">=") {
    if (c > next.lo || (c === next.lo && next.loOpen)) {
      next.lo = c;
      next.loOpen = false;
    }
  } else if (op === ">") {
    if (c > next.lo || (c === next.lo && !next.loOpen)) {
      next.lo = c;
      next.loOpen = true;
    }
  } else if (op === "<=") {
    if (c < next.hi || (c === next.hi && next.hiOpen)) {
      next.hi = c;
      next.hiOpen = false;
    }
  } else if (op === "<") {
    if (c < next.hi || (c === next.hi && !next.hiOpen)) {
      next.hi = c;
      next.hiOpen = true;
    }
  } else if (op === "==") {
    next.lo = c;
    next.hi = c;
    next.loOpen = false;
    next.hiOpen = false;
  } else if (op === "!=") {
    if (next.lo === c && next.hi === c && !next.loOpen && !next.hiOpen) {
      next.lo = 1;
      next.hi = 0;
    }
  }
  return next;
}

export function intervalFromContracts(contracts: Contract[], name: string): Interval {
  let iv = unbounded();
  for (const c of contracts) {
    if (c.kind !== "pre") continue;
    const parsed = parseContractExpr(c.expr);
    if (!parsed || parsed.left !== name || parsed.rightNum === null) continue;
    iv = applyBound(iv, parsed.op, parsed.rightNum);
  }
  return iv;
}

export function requiredInterval(parsed: ParsedContract): Interval | null {
  if (parsed.rightNum === null) return null;
  return applyBound(unbounded(), parsed.op, parsed.rightNum);
}


export function widenInterval(prev: Interval, next: Interval): Interval {
  const lo = next.lo < prev.lo ? Number.NEGATIVE_INFINITY : prev.lo;
  const hi = next.hi > prev.hi ? Number.POSITIVE_INFINITY : prev.hi;
  const loOpen = lo === Number.NEGATIVE_INFINITY
    ? true
    : (next.lo === prev.lo ? prev.loOpen && next.loOpen : prev.loOpen);
  const hiOpen = hi === Number.POSITIVE_INFINITY
    ? true
    : (next.hi === prev.hi ? prev.hiOpen && next.hiOpen : prev.hiOpen);
  return { lo, hi, loOpen, hiOpen };
}

export function strictlyDisjoint(a: Interval, b: Interval): boolean {
  if (isEmpty(a) || isEmpty(b)) return true;
  if (a.hi < b.lo || b.hi < a.lo) return true;
  if (a.hi === b.lo && (a.hiOpen || b.loOpen)) return true;
  if (b.hi === a.lo && (b.hiOpen || a.loOpen)) return true;
  return false;
}

function hull(a: Interval, b: Interval): Interval {
  const lo = Math.min(a.lo, b.lo);
  const hi = Math.max(a.hi, b.hi);
  const loOpen = (a.lo === lo ? a.loOpen : true) && (b.lo === lo ? b.loOpen : true);
  const hiOpen = (a.hi === hi ? a.hiOpen : true) && (b.hi === hi ? b.hiOpen : true);
  return { lo, hi, loOpen, hiOpen };
}

function addIv(a: Interval, b: Interval): Interval {
  return { lo: a.lo + b.lo, hi: a.hi + b.hi, loOpen: a.loOpen || b.loOpen, hiOpen: a.hiOpen || b.hiOpen };
}

function subIv(a: Interval, b: Interval): Interval {
  return { lo: a.lo - b.hi, hi: a.hi - b.lo, loOpen: a.loOpen || b.hiOpen, hiOpen: a.hiOpen || b.loOpen };
}

function mulIv(a: Interval, b: Interval): Interval {
  const vals = [a.lo * b.lo, a.lo * b.hi, a.hi * b.lo, a.hi * b.hi];
  if (vals.some((v) => Number.isNaN(v))) return unbounded();
  return { lo: Math.min(...vals), hi: Math.max(...vals), loOpen: false, hiOpen: false };
}

function divIv(a: Interval, b: Interval): Interval {
  if (b.lo <= 0 && b.hi >= 0) return unbounded();
  return mulIv(a, { lo: 1 / b.hi, hi: 1 / b.lo, loOpen: b.hiOpen, hiOpen: b.loOpen });
}

function minIv(a: Interval, b: Interval): Interval {
  return { lo: Math.min(a.lo, b.lo), hi: Math.min(a.hi, b.hi), loOpen: false, hiOpen: false };
}

function maxIv(a: Interval, b: Interval): Interval {
  return { lo: Math.max(a.lo, b.lo), hi: Math.max(a.hi, b.hi), loOpen: false, hiOpen: false };
}

function absIv(a: Interval): Interval {
  if (a.lo >= 0) return { ...a };
  if (a.hi <= 0) return { lo: -a.hi, hi: -a.lo, loOpen: a.hiOpen, hiOpen: a.loOpen };
  return { lo: 0, hi: Math.max(-a.lo, a.hi), loOpen: false, hiOpen: false };
}

function clampIv(x: Interval, lo: Interval, hi: Interval): Interval {
  if (lo.lo === lo.hi && hi.lo === hi.hi) {
    const clo = lo.lo;
    const chi = hi.lo;
    return {
      lo: Math.min(chi, Math.max(clo, x.lo)),
      hi: Math.min(chi, Math.max(clo, x.hi)),
      loOpen: false,
      hiOpen: false,
    };
  }
  return unbounded();
}

function operandInterval(
  op: Operand,
  params: Map<string, Interval>,
  ssa: Map<number, Interval>,
): Interval {
  if (op.kind === "f64") return point(op.value);
  if (op.kind === "i64") return point(Number(op.value));
  if (op.kind === "name") return params.get(op.name) ?? unbounded();
  if (op.kind === "ssa") return ssa.get(op.index) ?? unbounded();
  return unbounded();
}

function sameInterval(a: Interval, b: Interval): boolean {
  return a.lo === b.lo && a.hi === b.hi && a.loOpen === b.loOpen && a.hiOpen === b.hiOpen;
}

export function validateContracts(fn: FnNode, out: Diagnostic[]): void {
  const params = new Set(fn.params.map((p) => p.name));
  for (const c of fn.contracts) {
    const parsed = parseContractExpr(c.expr);
    if (!parsed) {
      out.push(diag({
        fn: fn.name, instr: null, code: "E230_CONTRACT_INVALID",
        message: `malformed @${c.kind} expression '${c.expr}'`,
        fix_hint: "Use a comparison such as `x >= 0.0` or `result >= 0.0`.",
        line: c.line,
      }));
      continue;
    }
    const allowed = c.kind === "pre"
      ? params
      : new Set([...params, "ret", "result"]);
    if (!allowed.has(parsed.left)) {
      out.push(diag({
        fn: fn.name, instr: null, code: "E230_CONTRACT_INVALID",
        message: `@${c.kind} references unknown identifier '${parsed.left}'`,
        fix_hint: c.kind === "pre"
          ? `Reference a parameter of ${fn.name}.`
          : `Reference a parameter of ${fn.name}, ret, or result.`,
        line: c.line,
      }));
    }
    if (parsed.rightNum === null && !allowed.has(parsed.right)) {
      out.push(diag({
        fn: fn.name, instr: null, code: "E230_CONTRACT_INVALID",
        message: `@${c.kind} references unknown identifier '${parsed.right}'`,
        fix_hint: "Compare against a numeric literal or a known parameter.",
        line: c.line,
      }));
    }
  }

  const numericParams = fn.params.filter((p) => {
    const t = p.type.kind === "secret" ? p.type.inner : p.type;
    return t.kind === "prim" && (t.name === "f64" || t.name === "i64");
  });
  for (const p of numericParams) {
    const iv = intervalFromContracts(fn.contracts, p.name);
    if (isEmpty(iv)) {
      out.push(diag({
        fn: fn.name, instr: null, code: "E230_CONTRACT_UNSAT",
        message: `@pre constraints on '${p.name}' are unsatisfiable`,
        fix_hint: `Relax the @pre bounds on '${p.name}' so the interval is non-empty.`,
        line: fn.contracts.find((c) => c.kind === "pre")?.line ?? fn.line,
      }));
    }
  }
}

export function analyzeIntervals(fn: FnNode): { params: Map<string, Interval>; ssa: Map<number, Interval> } {
  const params = new Map<string, Interval>();
  for (const p of fn.params) params.set(p.name, intervalFromContracts(fn.contracts, p.name));
  const ssa = new Map<number, Interval>();

  const evalAssign = (ins: Extract<Instr, { kind: "assign" }>): Interval => {
    const a = ins.args[0] ? operandInterval(ins.args[0], params, ssa) : unbounded();
    const b = ins.args[1] ? operandInterval(ins.args[1], params, ssa) : unbounded();
    const c = ins.args[2] ? operandInterval(ins.args[2], params, ssa) : unbounded();
    switch (ins.op) {
      case "add.f64":
      case "add.i64": return addIv(a, b);
      case "sub.f64":
      case "sub.i64": return subIv(a, b);
      case "mul.f64":
      case "mul.i64": return mulIv(a, b);
      case "div.f64":
      case "div.i64": return divIv(a, b);
      case "min.f64": return minIv(a, b);
      case "max.f64": return maxIv(a, b);
      case "abs.f64": return absIv(a);
      case "clamp.f64": return clampIv(a, b, c);
      case "phi": {
        // Treat unvisited SSA back-edge operands as bottom (ignore in join) so
        // warm-up iterations start from the entry value instead of poisoning to unbounded.
        let iv: Interval | null = null;
        for (let i = 0; i < ins.args.length; i++) {
          const arg = ins.args[i]!;
          if (arg.kind === "ssa" && !ssa.has(arg.index)) continue;
          const cur = operandInterval(arg, params, ssa);
          iv = iv === null ? cur : hull(iv, cur);
        }
        return iv ?? unbounded();
      }
      default: return unbounded();
    }
  };

  const cfg = buildCfg(fn);
  const domInfo = computeDominators(cfg);
  const headers = loopHeaderBlocks(cfg, domInfo);
  const widenAfter = 3;

  let changed = true;
  let guard = 0;
  while (changed && guard++ < 32) {
    changed = false;
    for (let i = 0; i < fn.body.length; i++) {
      const ins = fn.body[i]!;
      if (ins.kind !== "assign") continue;
      let next = evalAssign(ins);
      const prev = ssa.get(ins.dest);
      // Apply interval widening at loop-header phis after warm-up iterations so loops converge soundly.
      if (prev && ins.op === "phi" && headers.has(cfg.instrToBlock[i]!) && guard >= widenAfter) {
        next = widenInterval(prev, next);
      }
      if (!prev || !sameInterval(prev, next)) {
        ssa.set(ins.dest, next);
        changed = true;
      }
    }
  }
  return { params, ssa };
}

export function checkCallPreconditions(
  caller: FnNode,
  callee: FnNode,
  argOps: Operand[],
  intervals: { params: Map<string, Interval>; ssa: Map<number, Interval> },
  dest: number | null,
  line: number,
  out: Diagnostic[],
): void {
  const n = Math.min(argOps.length, callee.params.length);
  for (let i = 0; i < n; i++) {
    const param = callee.params[i]!;
    if (param.cap) continue;
    const required = intervalFromContracts(callee.contracts, param.name);
    if (required.lo === Number.NEGATIVE_INFINITY && required.hi === Number.POSITIVE_INFINITY) continue;
    const actual = operandInterval(argOps[i]!, intervals.params, intervals.ssa);
    if (strictlyDisjoint(actual, required)) {
      out.push(diag({
        fn: caller.name, instr: dest, code: "E231_CONTRACT_PRE_VIOLATED",
        message: `call to ${callee.name} violates @pre on '${param.name}'`,
        fix_hint: `Pass a value that satisfies ${callee.name}'s @pre for '${param.name}'.`,
        line,
      }));
    }
  }
}

export function checkReturnPostconditions(
  fn: FnNode,
  value: Operand | null,
  intervals: { params: Map<string, Interval>; ssa: Map<number, Interval> },
  line: number,
  out: Diagnostic[],
): void {
  if (!value) return;
  const actual = operandInterval(value, intervals.params, intervals.ssa);
  for (const c of fn.contracts) {
    if (c.kind !== "post") continue;
    const parsed = parseContractExpr(c.expr);
    if (!parsed) continue;
    if (parsed.left !== "ret" && parsed.left !== "result") continue;
    const required = requiredInterval(parsed);
    if (!required) continue;
    if (strictlyDisjoint(actual, required)) {
      out.push(diag({
        fn: fn.name, instr: null, code: "E232_CONTRACT_POST_VIOLATED",
        message: `@post '${c.expr}' is violated by the returned interval`,
        fix_hint: "Return a value that satisfies the postcondition, or relax @post.",
        line,
      }));
    }
  }
}

export function checkDivZero(
  fn: FnNode,
  ins: Extract<Instr, { kind: "assign" }>,
  intervals: { params: Map<string, Interval>; ssa: Map<number, Interval> },
  out: Diagnostic[],
): void {
  if (ins.op !== "div.f64" && ins.op !== "div.i64") return;
  const divisor = ins.args[1] ? operandInterval(ins.args[1], intervals.params, intervals.ssa) : unbounded();
  if (divisor.lo === 0 && divisor.hi === 0 && !divisor.loOpen && !divisor.hiOpen) {
    out.push(diag({
      fn: fn.name, instr: ins.dest, code: "E233_DIV_BY_ZERO",
      message: `${ins.op} divides by a constant zero`,
      fix_hint: "Guard the divisor or use a non-zero constant.",
      line: ins.line,
    }));
  }
}

export function operandIntervalOf(
  op: Operand,
  intervals: { params: Map<string, Interval>; ssa: Map<number, Interval> },
): Interval {
  return operandInterval(op, intervals.params, intervals.ssa);
}
