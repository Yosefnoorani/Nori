import type {
  AssignInstr, BrIfInstr, BrInstr, CapNode, CompatNode, ConcMode, ConnectorNode, Contract,
  FieldNode, FnNode, FxMode, Instr, LabelInstr, MemMode, ModeAttr, ModuleAst,
  Operand, Opcode, ParamNode, PolicyAttr, QueryNode, QueryPred, RetInstr, SchemaNode,
  SideInstr, SimNode, TableNode, TopLevel, TypeNode,
} from "./ast.js";
import { lex, LexError, type Token } from "./lexer.js";
import { diag, type Diagnostic } from "./diagnostics.js";
import { ALL_OPS } from "./builtins.js";
import type { FrameNode, QueryJoin, QueryOrder, RouteNode } from "./ast.js";

export class ParseError extends Error {
  constructor(message: string, readonly line: number) {
    super(message);
  }
}

const OPS = ALL_OPS;

const SIDE = new Set(["log", "net.post", "db.query", "ai.infer"]);
const PRIM_TYPES = new Set(["f64", "i64", "bool", "str"]);
const DECL_START = new Set(["mod", "cap", "schema", "table", "query", "frame", "route", "connector", "fn", "sim"]);

export interface ParseResult {
  ast: ModuleAst | null;
  diagnostics: Diagnostic[];
}

class Parser {
  private i = 0;
  readonly diagnostics: Diagnostic[] = [];
  private readonly lines: string[];

  constructor(private readonly tokens: Token[], private readonly source: string) {
    this.lines = source.split(/\n/);
  }

  private peek(n = 0): Token {
    return this.tokens[Math.min(this.i + n, this.tokens.length - 1)]!;
  }

  private at(kind: Token["kind"], value?: string): boolean {
    const t = this.peek();
    return t.kind === kind && (value === undefined || t.value === value);
  }

  private eat(kind: Token["kind"], value?: string): Token {
    const t = this.peek();
    if (t.kind !== kind || (value !== undefined && t.value !== value)) {
      throw new ParseError(`expected ${value ?? kind}, got '${t.value || t.kind}'`, t.line);
    }
    this.i++;
    return t;
  }

  private match(kind: Token["kind"], value?: string): Token | null {
    if (this.at(kind, value)) {
      const t = this.peek();
      this.i++;
      return t;
    }
    return null;
  }

  parseModule(): ModuleAst {
    const decls: TopLevel[] = [];
    let name = "main";
    let intent: string | null = null;
    let guard = 0;
    const guardLimit = this.tokens.length * 4 + 8;
    while (!this.at("eof")) {
      if (++guard > guardLimit) {
        this.diagnostics.push(diag({
          fn: null, instr: null, code: "E100_PARSE",
          message: "parser recovery exceeded the token budget",
          fix_hint: "Fix the syntax so the file matches the Verlo grammar.",
          line: this.peek().line, col: this.peek().col,
        }));
        break;
      }
      const before = this.i;
      try {
        const d = this.parseDecl();
        if (d.kind === "mod") name = d.name;
        if (d.kind === "intent" && intent === null) intent = d.text;
        decls.push(d);
      } catch (err) {
        const line = err instanceof ParseError || err instanceof LexError ? err.line : this.peek().line;
        const col = err instanceof LexError ? err.col : this.peek().col;
        const message = err instanceof Error ? err.message : String(err);
        this.diagnostics.push(diag({
          fn: null, instr: null, code: "E100_PARSE", message,
          fix_hint: "Fix the syntax at this line so it matches the Verlo grammar.",
          line, col,
        }));
        this.sync();
      }
      if (this.i === before && !this.at("eof")) this.i++;
    }
    return { kind: "module", name, intent, decls, source: this.source };
  }

  private sync(): void {
    const start = this.i;
    while (!this.at("eof") && !this.at("rbrace") && !this.atKeywordStart()) this.i++;
    if (this.at("rbrace")) this.i++;
    else if (this.i === start && !this.at("eof")) this.i++;
  }

  private atKeywordStart(): boolean {
    const t = this.peek();
    if (t.kind === "attr") return true;
    if (t.kind !== "ident") return false;
    return DECL_START.has(t.value);
  }

  private parseDecl(): TopLevel {
    if (this.at("attr", "intent")) {
      const line = this.eat("attr", "intent").line;
      const text = this.eat("string").value;
      return { kind: "intent", text, line };
    }
    if (this.at("attr", "compat")) return this.parseCompat();
    if (this.at("ident", "mod")) {
      const line = this.eat("ident", "mod").line;
      return { kind: "mod", name: this.eat("ident").value, line };
    }
    if (this.at("ident", "cap")) return this.parseCap();
    if (this.at("ident", "schema")) return this.parseSchema();
    if (this.at("ident", "table")) return this.parseTable();
    if (this.at("ident", "query")) return this.parseQuery();
    if (this.at("ident", "frame")) return this.parseFrame();
    if (this.at("ident", "route")) return this.parseRoute();
    if (this.at("ident", "connector")) return this.parseConnector();
    if (this.at("ident", "fn") || this.at("attr")) return this.parseFn();
    if (this.at("ident", "sim")) return this.parseSim();
    const t = this.peek();
    throw new ParseError(`unexpected token '${t.value || t.kind}'`, t.line);
  }

  private parseCompat(): CompatNode {
    const line = this.eat("attr", "compat").line;
    this.eat("lparen");
    const from = this.eat("ident").value;
    this.eat("arrow");
    const to = this.eat("ident").value;
    this.eat("rparen");
    return { kind: "compat", from, to, line };
  }

  private parseCap(): CapNode {
    const line = this.eat("ident", "cap").line;
    const name = this.eat("ident").value;
    this.eat("colon");
    const type = this.parseType();
    return { kind: "cap", name, type, line };
  }

  private parseSchema(): SchemaNode {
    const line = this.eat("ident", "schema").line;
    const name = this.eat("ident").value;
    this.eat("lbrace");
    const fields: FieldNode[] = [];
    while (!this.at("rbrace") && !this.at("eof")) fields.push(this.parseField(false));
    this.eat("rbrace");
    return { kind: "schema", name, fields, line };
  }

  private parseTable(): TableNode {
    const line = this.eat("ident", "table").line;
    const name = this.eat("ident").value;
    this.eat("lbrace");
    const columns: FieldNode[] = [];
    while (!this.at("rbrace") && !this.at("eof")) columns.push(this.parseField(true));
    this.eat("rbrace");
    return { kind: "table", name, columns, line };
  }

  private parseField(allowFlags: boolean): FieldNode {
    const nameTok = this.eat("ident");
    this.eat("colon");
    const type = this.parseType();
    const flags: Array<"pk" | "tenant"> = [];
    if (allowFlags) {
      while ((this.at("ident", "pk") || this.at("ident", "tenant")) && this.peek().line === nameTok.line && this.peek(1).kind !== "colon") {
        flags.push(this.eat("ident").value as "pk" | "tenant");
      }
    }
    return { name: nameTok.value, type, flags, line: nameTok.line };
  }

  private parseQuery(): QueryNode {
    const line = this.eat("ident", "query").line;
    const name = this.eat("ident").value;
    this.eat("lparen");
    const params = this.parseParams();
    this.eat("rparen");
    this.eat("arrow");
    const table = this.eat("ident").value;
    this.eat("lbrace");
    let op: "select" | "insert" | "upsert" = "select";
    let columns: string[] = [];
    const preds: QueryPred[] = [];
    const joins: QueryJoin[] = [];
    const groupBy: string[] = [];
    const orderBy: QueryOrder[] = [];
    let limit: number | null = null;
    let offset: number | null = null;
    if (this.at("ident", "select")) {
      this.eat("ident", "select");
      columns.push(this.eat("ident").value);
      while (this.match("comma")) columns.push(this.eat("ident").value);
      this.eat("ident", "from");
      const from = this.eat("ident").value;
        if (from !== table) throw new ParseError(`query returns ${table} but selects from ${from}`, line);
      if (this.matchIdent("where")) {
        preds.push(this.parsePred());
        while (this.matchIdent("and")) preds.push(this.parsePred());
      }
      while (this.at("ident", "join") || this.at("ident", "where") || this.at("ident", "group") || this.at("ident", "order") || this.at("ident", "limit") || this.at("ident", "offset")) {
        if (this.matchIdent("where")) {
          preds.push(this.parsePred());
          while (this.matchIdent("and")) preds.push(this.parsePred());
          continue;
        }
        if (this.matchIdent("join")) {
          const jt = this.eat("ident");
          this.eat("ident", "on");
          const left = this.eat("ident").value;
          this.eat("eq");
          const right = this.eat("ident").value;
          joins.push({ table: jt.value, left, right, line: jt.line });
        } else if (this.matchIdent("group")) {
          this.eat("ident", "by");
          groupBy.push(this.eat("ident").value);
          while (this.match("comma")) groupBy.push(this.eat("ident").value);
        } else if (this.matchIdent("order")) {
          this.eat("ident", "by");
          const col = this.eat("ident");
          let dir: "asc" | "desc" = "asc";
          if (this.at("ident", "asc") || this.at("ident", "desc")) dir = this.eat("ident").value as "asc" | "desc";
          orderBy.push({ column: col.value, dir, line: col.line });
        } else if (this.matchIdent("limit")) {
          limit = Number(this.eat("number").value);
        } else if (this.matchIdent("offset")) {
          offset = Number(this.eat("number").value);
        }
      }
    } else if (this.at("ident", "insert") || this.at("ident", "upsert")) {
      op = this.eat("ident").value as "insert" | "upsert";
      this.eat("ident", "into");
      const into = this.eat("ident").value;
      if (into !== table) throw new ParseError(`query returns ${table} but inserts into ${into}`, line);
      this.eat("lparen");
      columns.push(this.eat("ident").value);
      while (this.match("comma")) columns.push(this.eat("ident").value);
      this.eat("rparen");
      this.eat("ident", "values");
      this.eat("lparen");
      // values are consumed as predicates-like bindings for tenant/param checks
      const vals: string[] = [];
      vals.push(this.parseValueToken());
      while (this.match("comma")) vals.push(this.parseValueToken());
      this.eat("rparen");
      for (let i = 0; i < columns.length; i++) {
        const col = columns[i]!;
        const v = vals[i] ?? "";
        if (v === "ctx.tenant") preds.push({ kind: "eq_tenant", column: col, line });
        else if (v.startsWith("$")) preds.push({ kind: "eq_param", column: col, param: v.slice(1), line });
        else preds.push({ kind: "eq_lit", column: col, value: v, line });
      }
    } else {
      throw new ParseError("query body must start with select, insert, or upsert", this.peek().line);
    }
    this.eat("rbrace");
    return { kind: "query", name, params, table, op, columns, preds, joins, groupBy, orderBy, limit, offset, line };
  }

  private parseFrame(): FrameNode {
    const line = this.eat("ident", "frame").line;
    const name = this.eat("ident").value;
    this.eat("lbrace");
    const columns: FieldNode[] = [];
    while (!this.at("rbrace") && !this.at("eof")) columns.push(this.parseField(false));
    this.eat("rbrace");
    return { kind: "frame", name, columns, line };
  }

  private parseRoute(): RouteNode {
    const line = this.eat("ident", "route").line;
    const name = this.eat("ident").value;
    this.eat("lbrace");
    this.eat("ident", "method");
    const method = this.eat("string").value;
    this.eat("ident", "path");
    const path = this.eat("string").value;
    this.eat("ident", "handler");
    const handler = this.eat("ident").value;
    this.eat("rbrace");
    return { kind: "route", name, method, path, handler, line };
  }

  private parseValueToken(): string {
    if (this.at("ident", "ctx.tenant") || (this.at("ident", "ctx") && this.peek(1).kind === "dot")) {
      if (this.at("ident", "ctx.tenant")) {
        this.eat("ident");
        return "ctx.tenant";
      }
      this.eat("ident", "ctx");
      this.eat("dot");
      this.eat("ident", "tenant");
      return "ctx.tenant";
    }
    if (this.match("dollar")) return `$${this.eat("ident").value}`;
    if (this.at("string")) return this.eat("string").value;
    if (this.at("number")) return this.eat("number").value;
    return this.eat("ident").value;
  }

  private parsePred(): QueryPred {
    const col = this.eat("ident");
    this.eat("eq");
    if (this.at("ident", "ctx.tenant")) {
      this.eat("ident");
      return { kind: "eq_tenant", column: col.value, line: col.line };
    }
    if (this.at("ident", "ctx")) {
      this.eat("ident");
      this.eat("dot");
      this.eat("ident", "tenant");
      return { kind: "eq_tenant", column: col.value, line: col.line };
    }
    if (this.match("dollar")) {
      return { kind: "eq_param", column: col.value, param: this.eat("ident").value, line: col.line };
    }
    if (this.at("string") || this.at("number") || this.at("ident")) {
      const value = this.peek().value;
      this.i++;
      return { kind: "eq_lit", column: col.value, value, line: col.line };
    }
    throw new ParseError("expected query predicate value", this.peek().line);
  }

  private matchIdent(value: string): boolean {
    return this.match("ident", value) !== null;
  }

  private parseConnector(): ConnectorNode {
    const line = this.eat("ident", "connector").line;
    const name = this.eat("ident").value;
    this.eat("lbrace");
    this.eat("ident", "domain");
    const domain = this.eat("ident").value;
    let allowSecrets = false;
    if (this.matchIdent("allow_secrets")) {
      const v = this.eat("ident").value;
      allowSecrets = v === "true";
    }
    this.eat("rbrace");
    return { kind: "connector", name, domain, allowSecrets, line };
  }

  private parseFn(): FnNode {
    let intent: string | null = null;
    let mode: ModeAttr = { mem: "own", fx: "pure", conc: "async", line: this.peek().line };
    let policy: PolicyAttr | null = null;
    let durable = false;
    while (this.at("attr")) {
      const a = this.peek();
      if (a.value === "intent") {
        this.i++;
        intent = this.eat("string").value;
      } else if (a.value === "mode") {
        mode = this.parseMode();
      } else if (a.value === "policy") {
        policy = this.parsePolicy();
      } else if (a.value === "durable") {
        this.i++;
        durable = true;
      } else {
        break;
      }
    }
    const line = this.eat("ident", "fn").line;
    const name = this.eat("ident").value;
    this.eat("lparen");
    const params = this.parseParams();
    this.eat("rparen");
    this.eat("arrow");
    const ret = this.parseType();
    const contracts: Contract[] = [];
    while (this.at("attr", "pre") || this.at("attr", "post")) {
      const kind = this.eat("attr").value as "pre" | "post";
      const exprLine = this.peek().line;
      const expr = this.parseContractExpr();
      contracts.push({ kind, expr, line: exprLine });
    }
    this.eat("lbrace");
    const bodyStart = this.peek();
    const body: Instr[] = [];
    while (!this.at("rbrace") && !this.at("eof")) body.push(this.parseInstr());
    this.eat("rbrace");
    const source = this.sliceFnSource(line);
    void bodyStart;
    return { kind: "fn", name, intent, mode, policy, durable, params, ret, contracts, body, line, source };
  }

  private sliceFnSource(startLine: number): string {
    const lines = this.lines;
    // include attributes immediately above fn
    let from = startLine - 1;
    while (from > 0 && lines[from - 1]!.trim().startsWith("@")) from--;
    let depth = 0;
    let to = from;
    for (let i = from; i < lines.length; i++) {
      const l = lines[i]!;
      for (let c = 0; c < l.length; c++) {
        const ch = l.charCodeAt(c);
        if (ch === 123) depth++;
        if (ch === 125) depth--;
      }
      to = i;
      if (depth === 0 && l.includes("}")) break;
    }
    return lines.slice(from, to + 1).join("\n");
  }

  private parseContractExpr(): string {
    const parts: string[] = [];
    while (!this.at("lbrace") && !this.at("attr") && !this.at("eof") && !this.at("ident", "fn")) {
      const t = this.peek();
      if (t.kind === "eof" || t.kind === "lbrace") break;
      // stop if next decl-like
      if (t.kind === "ident" && DECL_START.has(t.value) && parts.length > 0) break;
      parts.push(t.value);
      this.i++;
      if (this.at("lbrace")) break;
    }
    if (parts.length === 0) throw new ParseError("expected contract expression", this.peek().line);
    return parts.join(" ");
  }

  private parseMode(): ModeAttr {
    const line = this.eat("attr", "mode").line;
    this.eat("lparen");
    let mem: MemMode = "own";
    let fx: FxMode = "pure";
    let conc: ConcMode = "async";
    while (!this.at("rparen")) {
      const key = this.eat("ident").value;
      this.eat("eq");
      const val = this.eat("ident").value;
      if (key === "mem") mem = val as MemMode;
      else if (key === "fx") fx = val as FxMode;
      else if (key === "conc") conc = val as ConcMode;
      else throw new ParseError(`unknown mode key ${key}`, line);
      this.match("comma");
    }
    this.eat("rparen");
    return { mem, fx, conc, line };
  }

  private parsePolicy(): PolicyAttr {
    const line = this.eat("attr", "policy").line;
    this.eat("lparen");
    let timeoutMs = 0;
    let retry = 0;
    let circuitBreaker = 0;
    while (!this.at("rparen")) {
      const key = this.eat("ident").value;
      this.eat("eq");
      const val = Number(this.eat("number").value);
      if (key === "timeout") timeoutMs = val;
      else if (key === "retry") retry = val;
      else if (key === "circuit_breaker") circuitBreaker = val;
      else throw new ParseError(`unknown policy key ${key}`, line);
      this.match("comma");
    }
    this.eat("rparen");
    return { timeoutMs, retry, circuitBreaker, line };
  }

  private parseParams(): ParamNode[] {
    const params: ParamNode[] = [];
    if (this.at("rparen")) return params;
    params.push(this.parseParam());
    while (this.match("comma")) params.push(this.parseParam());
    return params;
  }

  private parseParam(): ParamNode {
    let cap = false;
    if (this.matchIdent("cap")) cap = true;
    const nameTok = this.eat("ident");
    this.eat("colon");
    const type = this.parseType();
    return { name: nameTok.value, type, cap, line: nameTok.line };
  }

  private typeDepth = 0;

  parseType(): TypeNode {
    if (this.typeDepth >= 64) {
      throw new ParseError("type nesting exceeds 64 levels", this.peek().line);
    }
    this.typeDepth++;
    try {
      return this.parseTypeInner();
    } finally {
      this.typeDepth--;
    }
  }

  private parseTypeInner(): TypeNode {
    const t = this.peek();
    if (this.matchIdent("secret")) {
      this.eat("langle");
      const inner = this.parseType();
      this.eat("rangle");
      return { kind: "secret", inner, line: t.line };
    }
    if (this.matchIdent("result")) {
      this.eat("langle");
      const ok = this.parseType();
      this.eat("comma");
      const err = this.parseType();
      this.eat("rangle");
      return { kind: "result", ok, err, line: t.line };
    }
    if (this.matchIdent("slice")) {
      this.eat("langle");
      const inner = this.parseType();
      this.eat("rangle");
      return { kind: "slice", inner, line: t.line };
    }
    if (this.matchIdent("LlmCap")) {
      this.eat("langle");
      const maxCost = Number(this.eat("number").value);
      this.eat("comma");
      const timeoutMs = Number(this.eat("number").value);
      this.eat("rangle");
      return { kind: "llmcap", maxCost, timeoutMs, line: t.line };
    }
    if (this.matchIdent("Table") || this.matchIdent("DbRead")) {
      this.eat("langle");
      const table = this.eat("ident").value;
      if (this.match("comma")) {
        this.eat("ident", "tenant");
        this.eat("eq");
        if (this.at("ident", "ctx.tenant")) this.eat("ident");
        else {
          this.eat("ident", "ctx");
          this.eat("dot");
          this.eat("ident", "tenant");
        }
      }
      this.eat("rangle");
      return { kind: "tablecap", table, line: t.line };
    }
    if (this.matchIdent("frame")) return { kind: "named", name: "frame", line: t.line };
    if (this.matchIdent("Domain")) return { kind: "domain", line: t.line };
    if (this.at("ident") && PRIM_TYPES.has(t.value)) {
      this.i++;
      return { kind: "prim", name: t.value as "f64" | "i64" | "bool" | "str", line: t.line };
    }
    if (this.at("ident")) {
      this.i++;
      return { kind: "named", name: t.value, line: t.line };
    }
    throw new ParseError("expected type", t.line);
  }

  private parseInstr(): Instr {
    if (this.at("ident", "label")) {
      const line = this.eat("ident").line;
      return { kind: "label", name: this.eat("ident").value, line } satisfies LabelInstr;
    }
    if (this.at("ident", "ret")) {
      const line = this.eat("ident").line;
      if (this.canStartOperand()) return { kind: "ret", value: this.parseOperand(), line };
      return { kind: "ret", value: null, line } satisfies RetInstr;
    }
    if (this.at("ident", "br_if")) {
      const line = this.eat("ident").line;
      const cond = this.parseOperand();
      const target = this.eat("ident").value;
      return { kind: "br_if", cond, target, line } satisfies BrIfInstr;
    }
    if (this.at("ident", "br")) {
      const line = this.eat("ident").line;
      const target = this.eat("ident").value;
      return { kind: "br", target, line } satisfies BrInstr;
    }
    if (this.at("ident") && SIDE.has(this.peek().value) && this.peek(1).kind !== "eq") {
      // bare side effect without assignment: log %0
      const opTok = this.eat("ident");
      let schema: string | undefined;
      if (opTok.value === "ai.infer" && this.match("langle")) {
        schema = this.eat("ident").value;
        this.eat("rangle");
      }
      const args: Operand[] = [];
      while (!this.at("rbrace") && !this.startsInstr() && !this.at("eof")) args.push(this.parseOperand());
      const side: SideInstr = { kind: "side", op: opTok.value as SideInstr["op"], args, line: opTok.line };
      if (schema) side.schema = schema;
      return side;
    }
    if (this.at("ssa")) {
      const destTok = this.eat("ssa");
      this.eat("eq");
      const opTok = this.eat("ident");
      if (!OPS.has(opTok.value)) throw new ParseError(`unknown opcode ${opTok.value}`, opTok.line);
      let schema: string | undefined;
      if (opTok.value === "ai.infer" && this.match("langle")) {
        schema = this.eat("ident").value;
        this.eat("rangle");
      }
      const args: Operand[] = [];
      while (!this.at("rbrace") && !this.startsInstr() && !this.at("eof")) args.push(this.parseOperand());
      const assign: AssignInstr = {
        kind: "assign",
        dest: Number(destTok.value),
        op: opTok.value as Opcode,
        args,
        line: destTok.line,
      };
      if (schema) assign.schema = schema;
      return assign;
    }
    throw new ParseError(`expected instruction, got '${this.peek().value}'`, this.peek().line);
  }

  private startsInstr(): boolean {
    const t = this.peek();
    if (t.kind === "rbrace") return true;
    if (t.kind === "ssa" && this.peek(1).kind === "eq") return true;
    if (t.kind === "ident" && ["ret", "br_if", "br", "label", "log", "net.post", "db.query", "ai.infer"].includes(t.value)) return true;
    return false;
  }

  private canStartOperand(): boolean {
    const t = this.peek();
    if (t.kind === "ssa" || t.kind === "string" || t.kind === "number") return true;
    if (t.kind === "ident" && !["ret", "br_if", "br", "label", "log", "net.post", "db.query", "ai.infer"].includes(t.value)) return true;
    return false;
  }

  private parseOperand(): Operand {
    const t = this.peek();
    if (t.kind === "ssa") {
      this.i++;
      return { kind: "ssa", index: Number(t.value), line: t.line };
    }
    if (t.kind === "string") {
      this.i++;
      return { kind: "str", value: t.value, line: t.line };
    }
    if (t.kind === "number") {
      this.i++;
      if (t.value.includes(".")) return { kind: "f64", value: Number(t.value), line: t.line };
      let value: bigint;
      try {
        value = BigInt(t.value);
      } catch {
        throw new ParseError(`invalid integer literal '${t.value}'`, t.line);
      }
      if (value < -9223372036854775808n || value > 9223372036854775807n) {
        throw new ParseError(`i64 literal '${t.value}' is outside the signed 64-bit range`, t.line);
      }
      return { kind: "i64", value, line: t.line };
    }
    if (t.kind === "ident" && (t.value === "true" || t.value === "false")) {
      this.i++;
      return { kind: "bool", value: t.value === "true", line: t.line };
    }
    if (t.kind === "ident" && t.value === "na") {
      this.i++;
      return { kind: "name", name: "na", line: t.line };
    }
    if (t.kind === "ident" && t.value === "ctx.tenant") {
      this.i++;
      return { kind: "ctx_tenant", line: t.line };
    }
    if (t.kind === "ident" && t.value === "ctx" && this.peek(1).kind === "dot") {
      this.i++;
      this.eat("dot");
      this.eat("ident", "tenant");
      return { kind: "ctx_tenant", line: t.line };
    }
    if (t.kind === "ident") {
      this.i++;
      return { kind: "name", name: t.value, line: t.line };
    }
    throw new ParseError(`expected operand, got '${t.value || t.kind}'`, t.line);
  }

  private parseSim(): SimNode {
    const line = this.eat("ident", "sim").line;
    const name = this.eat("ident").value;
    this.eat("lbrace");
    let runs = 10000;
    let seed = 1;
    const faults = { timeout: 0, crash: 0, deadlock: 0 };
    let target = "";
    let durable = true;
    while (!this.at("rbrace") && !this.at("eof")) {
      if (this.at("attr", "runs")) {
        this.i++;
        this.eat("lparen");
        runs = Number(this.eat("number").value);
        this.eat("rparen");
      } else if (this.at("attr", "seed")) {
        this.i++;
        this.eat("lparen");
        seed = Number(this.eat("number").value);
        this.eat("rparen");
      } else if (this.at("attr", "faults")) {
        this.i++;
        this.eat("lparen");
        while (!this.at("rparen")) {
          const key = this.eat("ident").value;
          this.eat("eq");
          const val = Number(this.eat("number").value);
          if (key === "timeout" || key === "crash" || key === "deadlock") faults[key] = val;
          this.match("comma");
        }
        this.eat("rparen");
      } else if (this.matchIdent("target")) {
        target = this.eat("ident").value;
      } else if (this.matchIdent("durable")) {
        const v = this.eat("ident").value;
        durable = v === "true";
      } else {
        throw new ParseError(`unexpected sim token '${this.peek().value}'`, this.peek().line);
      }
    }
    this.eat("rbrace");
    return { kind: "sim", name, runs, seed, faults, target, durable, line };
  }
}

export function parse(source: string): ParseResult {
  try {
    const tokens = lex(source);
    const p = new Parser(tokens, source);
    const ast = p.parseModule();
    return { ast, diagnostics: p.diagnostics };
  } catch (err) {
    const line = err instanceof LexError || err instanceof ParseError ? err.line : 1;
    const col = err instanceof LexError ? err.col : 1;
    const message = err instanceof Error ? err.message : String(err);
    return {
      ast: null,
      diagnostics: [diag({
        fn: null, instr: null, code: "E100_PARSE", message,
        fix_hint: "Fix the syntax so the file matches the Verlo grammar.",
        line, col,
      })],
    };
  }
}
