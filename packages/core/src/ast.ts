export type PrimName = "f64" | "i64" | "bool" | "str";
export type MemMode = "own" | "arena" | "raw";
export type FxMode = "pure" | "io" | "net" | "db_read" | "db_write" | "alloc";
export type ConcMode = "async" | "simd";

export type TypeNode =
  | { kind: "prim"; name: PrimName; line: number }
  | { kind: "secret"; inner: TypeNode; line: number }
  | { kind: "result"; ok: TypeNode; err: TypeNode; line: number }
  | { kind: "slice"; inner: TypeNode; line: number }
  | { kind: "named"; name: string; line: number }
  | { kind: "llmcap"; maxCost: number; timeoutMs: number; line: number }
  | { kind: "tablecap"; table: string; line: number }
  | { kind: "domain"; line: number };

export interface FieldNode {
  name: string;
  type: TypeNode;
  flags: Array<"pk" | "tenant">;
  line: number;
}

export interface ParamNode {
  name: string;
  type: TypeNode;
  cap: boolean;
  line: number;
}

export type Operand =
  | { kind: "ssa"; index: number; line: number }
  | { kind: "name"; name: string; line: number }
  | { kind: "f64"; value: number; line: number }
  | { kind: "i64"; value: bigint; line: number }
  | { kind: "bool"; value: boolean; line: number }
  | { kind: "str"; value: string; line: number }
  | { kind: "ctx_tenant"; line: number };

export type Opcode = string;

export interface AssignInstr {
  kind: "assign";
  dest: number;
  op: Opcode;
  schema?: string;
  args: Operand[];
  line: number;
}

export interface RetInstr {
  kind: "ret";
  value: Operand | null;
  line: number;
}

export interface BrIfInstr {
  kind: "br_if";
  cond: Operand;
  target: string;
  line: number;
}

export interface BrInstr {
  kind: "br";
  target: string;
  line: number;
}

export interface LabelInstr {
  kind: "label";
  name: string;
  line: number;
}

export interface SideInstr {
  kind: "side";
  op: "log" | "net.post" | "db.query" | "ai.infer";
  schema?: string;
  args: Operand[];
  line: number;
}

export type Instr = AssignInstr | RetInstr | BrIfInstr | BrInstr | LabelInstr | SideInstr;

export interface ModeAttr {
  mem: MemMode;
  fx: FxMode;
  conc: ConcMode;
  line: number;
}

export interface PolicyAttr {
  timeoutMs: number;
  retry: number;
  circuitBreaker: number;
  line: number;
}

export interface Contract {
  kind: "pre" | "post";
  expr: string;
  line: number;
}

export interface FnNode {
  kind: "fn";
  name: string;
  intent: string | null;
  mode: ModeAttr;
  policy: PolicyAttr | null;
  durable: boolean;
  params: ParamNode[];
  ret: TypeNode;
  contracts: Contract[];
  body: Instr[];
  line: number;
  source: string;
}

export interface SchemaNode {
  kind: "schema";
  name: string;
  fields: FieldNode[];
  line: number;
}

export interface TableNode {
  kind: "table";
  name: string;
  columns: FieldNode[];
  line: number;
}

export type QueryPred =
  | { kind: "eq_param"; column: string; param: string; line: number }
  | { kind: "eq_tenant"; column: string; line: number }
  | { kind: "eq_lit"; column: string; value: string; line: number };

export interface QueryJoin {
  table: string;
  left: string;
  right: string;
  line: number;
}

export interface QueryOrder {
  column: string;
  dir: "asc" | "desc";
  line: number;
}

export interface QueryNode {
  kind: "query";
  name: string;
  params: ParamNode[];
  table: string;
  op: "select" | "insert" | "upsert";
  columns: string[];
  preds: QueryPred[];
  joins: QueryJoin[];
  groupBy: string[];
  orderBy: QueryOrder[];
  limit: number | null;
  offset: number | null;
  line: number;
}

export interface FrameNode {
  kind: "frame";
  name: string;
  columns: FieldNode[];
  line: number;
}

export interface RouteNode {
  kind: "route";
  name: string;
  method: string;
  path: string;
  handler: string;
  line: number;
}

export interface ConnectorNode {
  kind: "connector";
  name: string;
  domain: string;
  allowSecrets: boolean;
  line: number;
}

export interface CapNode {
  kind: "cap";
  name: string;
  type: TypeNode;
  line: number;
}

export interface SimNode {
  kind: "sim";
  name: string;
  runs: number;
  seed: number;
  faults: { timeout: number; crash: number; deadlock: number };
  target: string;
  durable: boolean;
  line: number;
}

export interface CompatNode {
  kind: "compat";
  from: string;
  to: string;
  line: number;
}

export interface ModNode {
  kind: "mod";
  name: string;
  line: number;
}

export type TopLevel =
  | ModNode
  | CapNode
  | SchemaNode
  | TableNode
  | QueryNode
  | FrameNode
  | RouteNode
  | ConnectorNode
  | FnNode
  | SimNode
  | CompatNode
  | { kind: "intent"; text: string; line: number };

export interface ModuleAst {
  kind: "module";
  name: string;
  intent: string | null;
  decls: TopLevel[];
  source: string;
}

export function typeToString(t: TypeNode): string {
  switch (t.kind) {
    case "prim": return t.name;
    case "secret": return `secret<${typeToString(t.inner)}>`;
    case "result": return `result<${typeToString(t.ok)}, ${typeToString(t.err)}>`;
    case "slice": return `slice<${typeToString(t.inner)}>`;
    case "named": return t.name;
    case "llmcap": return `LlmCap<${t.maxCost}, ${t.timeoutMs}>`;
    case "tablecap": return `Table<${t.table}>`;
    case "domain": return "Domain";
  }
}

export function typesEqual(a: TypeNode, b: TypeNode): boolean {
  if (a.kind !== b.kind) return false;
  switch (a.kind) {
    case "prim": return a.name === (b as typeof a).name;
    case "secret": return typesEqual(a.inner, (b as typeof a).inner);
    case "result": {
      const bb = b as typeof a;
      return typesEqual(a.ok, bb.ok) && typesEqual(a.err, bb.err);
    }
    case "slice": return typesEqual(a.inner, (b as typeof a).inner);
    case "named": return a.name === (b as typeof a).name;
    case "llmcap": {
      const bb = b as typeof a;
      return a.maxCost === bb.maxCost && a.timeoutMs === bb.timeoutMs;
    }
    case "tablecap": return a.table === (b as typeof a).table;
    case "domain": return true;
  }
}

export function isSecretType(t: TypeNode): boolean {
  if (t.kind === "secret") return true;
  if (t.kind === "result") return isSecretType(t.ok) || isSecretType(t.err);
  if (t.kind === "slice") return isSecretType(t.inner);
  return false;
}

export function unwrapSecret(t: TypeNode): TypeNode {
  return t.kind === "secret" ? t.inner : t;
}
