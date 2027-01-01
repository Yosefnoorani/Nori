export interface DiagnosticExplanation {
  code: string;
  title: string;
  category: "syntax" | "types" | "ssa" | "contracts" | "effects" | "security" | "database" | "compat" | "ai";
  severity: "error" | "warning";
  summary: string;
  causes: string[];
  fix: string;
  example: { broken: string; fixed: string };
}

const CATALOG: readonly DiagnosticExplanation[] = [
  {
    "code": "E100_PARSE",
    "title": "Syntax / parse error",
    "category": "syntax",
    "severity": "error",
    "summary": "The lexer or parser encountered unexpected tokens or malformed syntax.",
    "causes": [
      "Missing brace, parenthesis, or module header.",
      "Invalid literal, attribute, or instruction form."
    ],
    "fix": "Fix the syntax at the reported line and column; run `verlo fmt` once valid.",
    "example": {
      "broken": "fn add(a: f64 b: f64) -> f64 { ret a }",
      "fixed": "fn add(a: f64, b: f64) -> f64 { ret a }"
    }
  },
  {
    "code": "E200_ARITY",
    "title": "Wrong argument count",
    "category": "types",
    "severity": "error",
    "summary": "A function or query call passed a different number of arguments than declared.",
    "causes": [
      "Omitted a required parameter or capability.",
      "Passed an extra operand."
    ],
    "fix": "Match the call argument list to the callee's declared parameters.",
    "example": {
      "broken": "%0 = call add 1.0",
      "fixed": "%0 = call add 1.0 2.0"
    }
  },
  {
    "code": "E200_TYPE",
    "title": "Type mismatch",
    "category": "types",
    "severity": "error",
    "summary": "An operand, return value, or phi incoming value does not match the expected type.",
    "causes": [
      "Mixing f64 and i64 without matching opcodes.",
      "Returning the wrong type or mixing phi branch types."
    ],
    "fix": "Use values and opcodes whose types match the declared signature.",
    "example": {
      "broken": "%0 = add.f64 1 2",
      "fixed": "%0 = add.f64 1.0 2.0"
    }
  },
  {
    "code": "E200_UNKNOWN_CALL",
    "title": "Unknown callee",
    "category": "types",
    "severity": "error",
    "summary": "A call, indirect op, or route references a function not declared in this module.",
    "causes": [
      "Typo in the function name.",
      "Handler function was removed or renamed."
    ],
    "fix": "Declare the target function in the module or fix the referenced name.",
    "example": {
      "broken": "%0 = call missing_fn 1.0",
      "fixed": "%0 = call existing_fn 1.0"
    }
  },
  {
    "code": "E200_UNKNOWN_LABEL",
    "title": "Missing branch target label",
    "category": "ssa",
    "severity": "error",
    "summary": "A branch instruction (`br` or `br_if`) targets a label that does not exist in the function.",
    "causes": [
      "Typo in the label name.",
      "Target label was deleted."
    ],
    "fix": "Add the missing `label <name>` block or update the branch target.",
    "example": {
      "broken": "br_if cond done",
      "fixed": "br_if cond done\n  label done\n  ret 0"
    }
  },
  {
    "code": "E200_UNKNOWN_NAME",
    "title": "Unknown identifier",
    "category": "types",
    "severity": "error",
    "summary": "An instruction references a variable or symbol that is not a parameter or declared symbol.",
    "causes": [
      "Typo in a parameter name.",
      "Forgot to prefix an SSA register with `%`."
    ],
    "fix": "Reference a declared parameter, `%n` SSA register, or module symbol.",
    "example": {
      "broken": "%0 = add.f64 amt 1.0",
      "fixed": "%0 = add.f64 amount 1.0"
    }
  },
  {
    "code": "E210_SSA_REASSIGN",
    "title": "SSA register reassigned",
    "category": "ssa",
    "severity": "error",
    "summary": "Verlo enforces single static assignment: each `%n` register may be defined only once per function.",
    "causes": [
      "Reusing `%0` on two lines instead of incrementing to `%1`."
    ],
    "fix": "Assign the new instruction to a fresh `%n` register index and update downstream uses.",
    "example": {
      "broken": "%0 = add.f64 x 1.0\n  %0 = mul.f64 %0 2.0",
      "fixed": "%0 = add.f64 x 1.0\n  %1 = mul.f64 %0 2.0"
    }
  },
  {
    "code": "E211_USE_BEFORE_DEF",
    "title": "Use before definition / dominance violation",
    "category": "ssa",
    "severity": "error",
    "summary": "An SSA register is used before it is defined or in a CFG block not dominated by its definition.",
    "causes": [
      "Using `%2` on an earlier line than its definition.",
      "Using a value defined only inside one branch after a merge."
    ],
    "fix": "Define the register in a dominating block or merge branch values with `phi`.",
    "example": {
      "broken": "br_if flag t\n  br j\n  label t\n  %0 = add.i64 1 2\n  label j\n  ret %0",
      "fixed": "br_if flag t\n  %0 = add.i64 0 0\n  br j\n  label t\n  %1 = add.i64 1 2\n  label j\n  %2 = phi %0 %1\n  ret %2"
    }
  },
  {
    "code": "E212_DUPLICATE_LABEL",
    "title": "Duplicate label",
    "category": "ssa",
    "severity": "error",
    "summary": "Two `label` instructions in the same function share the same name.",
    "causes": [
      "Copy-pasted loop or branch block without renaming its label."
    ],
    "fix": "Give every label in the function a unique name.",
    "example": {
      "broken": "label done\n  label done",
      "fixed": "label done_a\n  label done_b"
    }
  },
  {
    "code": "E213_DUPLICATE_DECL",
    "title": "Duplicate top-level declaration",
    "category": "types",
    "severity": "error",
    "summary": "Two declarations in the same module share the same kind and name.",
    "causes": [
      "Defining the same `fn`, `table`, `schema`, `query`, or `connector` twice."
    ],
    "fix": "Rename or remove the duplicate declaration.",
    "example": {
      "broken": "fn f() -> i64 { ret 1 }\nfn f() -> i64 { ret 2 }",
      "fixed": "fn f1() -> i64 { ret 1 }\nfn f2() -> i64 { ret 2 }"
    }
  },
  {
    "code": "E213_PHI_PREDS",
    "title": "Phi predecessor count mismatch",
    "category": "ssa",
    "severity": "error",
    "summary": "A `phi` instruction in a merge or loop-header block has a different operand count than reachable predecessors.",
    "causes": [
      "Adding a new branch edge into a block without updating its `phi`.",
      "Extra trailing operand in a `phi`."
    ],
    "fix": "Provide exactly one incoming operand per reachable predecessor (forward preds first, back-edges after).",
    "example": {
      "broken": "label head\n  %0 = phi 0 %2 99",
      "fixed": "label head\n  %0 = phi 0 %2"
    }
  },
  {
    "code": "E214_MISSING_RET",
    "title": "Missing return instruction",
    "category": "ssa",
    "severity": "error",
    "summary": "Every Verlo function must contain at least one `ret` instruction.",
    "causes": [
      "Incomplete function body or omitted `ret` at the end."
    ],
    "fix": "Add `ret <value>` matching the declared return type.",
    "example": {
      "broken": "fn one() -> i64 {\n  %0 = add.i64 0 1\n}",
      "fixed": "fn one() -> i64 {\n  %0 = add.i64 0 1\n  ret %0\n}"
    }
  },
  {
    "code": "E230_CONTRACT_INVALID",
    "title": "Malformed contract expression",
    "category": "contracts",
    "severity": "error",
    "summary": "A `@pre` or `@post` contract has invalid syntax or references an unknown identifier.",
    "causes": [
      "Typo in a parameter name.",
      "Using `result` inside `@pre` (only allowed in `@post`)."
    ],
    "fix": "Use `<id> <op> <num|id>` referencing parameters (or `ret`/`result` in `@post`).",
    "example": {
      "broken": "@pre nope >= 0.0",
      "fixed": "@pre x >= 0.0"
    }
  },
  {
    "code": "E230_CONTRACT_UNSAT",
    "title": "Unsatisfiable precondition",
    "category": "contracts",
    "severity": "error",
    "summary": "The combined `@pre` bounds on a numeric parameter yield an empty interval.",
    "causes": [
      "Contradictory bounds such as `x >= 10` and `x <= 5`."
    ],
    "fix": "Relax or correct the `@pre` constraints so valid inputs exist.",
    "example": {
      "broken": "@pre x >= 10.0\n  @pre x <= 5.0",
      "fixed": "@pre x >= 5.0\n  @pre x <= 10.0"
    }
  },
  {
    "code": "E231_CONTRACT_PRE_VIOLATED",
    "title": "Call violates callee precondition",
    "category": "contracts",
    "severity": "error",
    "summary": "The statically inferred interval of a call argument is strictly disjoint from the callee's `@pre`.",
    "causes": [
      "Passing a negative constant to a parameter requiring `@pre x >= 0`."
    ],
    "fix": "Validate/clamp the argument or tighten the caller's `@pre` so intervals overlap.",
    "example": {
      "broken": "%0 = call sqrt_safe -1.0",
      "fixed": "%0 = call sqrt_safe 4.0"
    }
  },
  {
    "code": "E232_CONTRACT_POST_VIOLATED",
    "title": "Return violates postcondition",
    "category": "contracts",
    "severity": "error",
    "summary": "The statically inferred interval of the returned value is strictly disjoint from `@post`.",
    "causes": [
      "Returning a negative value when `@post result >= 0` is declared."
    ],
    "fix": "Clamp or fix the returned expression, or adjust `@post` if the contract was wrong.",
    "example": {
      "broken": "@post result >= 0.0\n{ ret -1.0 }",
      "fixed": "@post result >= 0.0\n{ ret 1.0 }"
    }
  },
  {
    "code": "E233_DIV_BY_ZERO",
    "title": "Division by constant zero",
    "category": "contracts",
    "severity": "error",
    "summary": "Static interval analysis proved the divisor in `div.f64` or `div.i64` is exactly zero.",
    "causes": [
      "Literal `0` / `0.0` divisor.",
      "Computed expression whose interval collapses to `[0, 0]`."
    ],
    "fix": "Guard against zero with `br_if` or use a non-zero divisor.",
    "example": {
      "broken": "%0 = div.f64 x 0.0",
      "fixed": "%0 = div.f64 x 2.0"
    }
  },
  {
    "code": "E300_EFFECT",
    "title": "Effect exceeds @mode(fx=...)",
    "category": "effects",
    "severity": "error",
    "summary": "A function performs an effect (`log`, `net.post`, `db.query`, `ai.infer`, `upsert`) or calls a callee whose `fx` exceeds its own `@mode(fx=...)`.",
    "causes": [
      "Declaring `fx=pure` on a function that logs, queries, or calls an effectful helper."
    ],
    "fix": "Raise `@mode(fx=...)` to the minimal mode permitting the effect (e.g. `io`, `net`, `db_read`, `db_write`).",
    "example": {
      "broken": "@mode(mem=own, fx=pure, conc=simd)\nfn f(x: str) -> str { log x\n  ret x }",
      "fixed": "@mode(mem=own, fx=io, conc=simd)\nfn f(x: str) -> str { log x\n  ret x }"
    }
  },
  {
    "code": "E410_CAPABILITY_DENIED",
    "title": "Missing or insufficient capability",
    "category": "security",
    "severity": "error",
    "summary": "An operation requires an explicit `cap` parameter (Table, Domain, or LlmCap) that is absent, wrong-kind, or weaker than required.",
    "causes": [
      "Querying a table or joined table without `cap t: Table<t>`.",
      "Passing a non-cap value to a `cap` parameter."
    ],
    "fix": "Add the required `cap` parameter with sufficient scope/budget and thread it through callers.",
    "example": {
      "broken": "fn load(id: i64) -> slice<Invoice> { ... }",
      "fixed": "fn load(cap db: Table<Invoice>, id: i64) -> slice<Invoice> { ... }"
    }
  },
  {
    "code": "E420_SECRET_LEAK",
    "title": "Secret taint leak",
    "category": "security",
    "severity": "error",
    "summary": "A `secret<T>` value (or value tainted by one) flows to a sink such as `log`, `ai.infer`, a non-secret return/param/query arg, or a connector without `allow_secrets true`.",
    "causes": [
      "Logging a token or passing it through `str.trim`/`json.stringify` hoping taint clears."
    ],
    "fix": "Remove the leak, declassify only via `hmac.sha256`/`webhook.verify`, or mark the target `secret<T>`.",
    "example": {
      "broken": "log api_key",
      "fixed": "// fixed: secret is not logged"
    }
  },
  {
    "code": "E430_TENANT_ISOLATION",
    "title": "Missing tenant isolation filter",
    "category": "security",
    "severity": "error",
    "summary": "A query touches a table with a `tenant` column without scoping it to `ctx.tenant` (or joining it on `tenant`).",
    "causes": [
      "Forgetting `where tenant = ctx.tenant` on a tenant-scoped table or joined table."
    ],
    "fix": "Add `where tenant = ctx.tenant` (or join on `<joined>.tenant = <base>.tenant`).",
    "example": {
      "broken": "query get_inv(id: i64) select id from Invoice where id = $id",
      "fixed": "query get_inv(id: i64) select id from Invoice where id = $id and tenant = ctx.tenant"
    }
  },
  {
    "code": "E501_UNKNOWN_COLUMN",
    "title": "Unknown query, table, or column",
    "category": "database",
    "severity": "error",
    "summary": "A query or `db.query` call references a table, column, join field, or query name that is not declared.",
    "causes": [
      "Typo in table/column/query name.",
      "Column removed from a table definition."
    ],
    "fix": "Declare the table/column/query or fix the spelling in the query.",
    "example": {
      "broken": "query q() select nope from Invoice",
      "fixed": "query q() select id from Invoice"
    }
  },
  {
    "code": "E502_SQL_INJECTION",
    "title": "Raw SQL string rejected",
    "category": "database",
    "severity": "error",
    "summary": "Verlo forbids raw SQL strings passed to `db.query`; all queries must be structured `query` declarations.",
    "causes": [
      "Passing a raw SQL string literal directly to `db.query` instead of a declared query name."
    ],
    "fix": "Replace `db.query` with a typed `query` declaration and invoke it with `db.query`.",
    "example": {
      "broken": "%0 = db.query \"SELECT * FROM Invoice\"",
      "fixed": "%0 = db.query list_invoices"
    }
  },
  {
    "code": "E510_DB_N_PLUS_ONE",
    "title": "Database query inside a loop",
    "category": "database",
    "severity": "error",
    "summary": "A `db.query` call executes inside a loop back-edge (`br` or `br_if`), risking N+1 database round trips.",
    "causes": [
      "Calling `db.query` between a loop header label and its backward branch."
    ],
    "fix": "Hoist the query outside the loop or replace it with `db.query_batch`.",
    "example": {
      "broken": "label loop\n  %0 = db.query get_inv id\n  br_if cond loop",
      "fixed": "%0 = db.query_batch get_inv ids"
    }
  },
  {
    "code": "E610_BREAKING_SCHEMA",
    "title": "Breaking @compat schema change",
    "category": "compat",
    "severity": "error",
    "summary": "A schema marked for compatibility dropped a field or changed an existing field's type.",
    "causes": [
      "Removing or retyping a field compared against the previous module version."
    ],
    "fix": "Keep existing fields with compatible types and add new optional fields instead.",
    "example": {
      "broken": "schema User { id: str }",
      "fixed": "schema User { id: i64, handle: str }"
    }
  },
  {
    "code": "E710_AI_BUDGET_REQUIRED",
    "title": "AI inference without LlmCap budget",
    "category": "ai",
    "severity": "error",
    "summary": "Calling `ai.infer` requires a `cap` parameter of type `LlmCap` with a positive `max_cost` budget.",
    "causes": [
      "Missing `cap llm: LlmCap<max_cost=...>` parameter.",
      "Setting `max_cost <= 0`."
    ],
    "fix": "Add `cap llm: LlmCap<max_cost=0.05>` (or higher) and ensure `@mode(fx=net)`.",
    "example": {
      "broken": "fn ask(prompt: str) -> str { %0 = ai.infer prompt\n  ret %0 }",
      "fixed": "fn ask(cap llm: LlmCap<max_cost=0.05>, prompt: str) -> str { %0 = ai.infer llm prompt\n  ret %0 }"
    }
  },
  {
    "code": "E900_EXCEEDS_APPROVED_VIEW",
    "title": "Module exceeds approved behavioral view",
    "category": "security",
    "severity": "error",
    "summary": "The module's derived Approval View expands capabilities, data access, outbound hosts, AI budgets, secrets, logs, or routes beyond what is recorded in verlo.approved.",
    "causes": [
      "Added a new table read/write, dropped tenant scoping, or added a new outbound connector/host.",
      "Raised an LlmCap cost/timeout budget, added a new route, effect, log, or secret handler without human re-approval."
    ],
    "fix": "Revert the unapproved expansion, or inspect the semantic diff and run `verlo review --approve <file|dir>` after human sign-off.",
    "example": {
      "broken": "fn summarize(cap llm: LlmCap<0.05, 3000>, p: str) -> Summary { ... }",
      "fixed": "fn summarize(cap llm: LlmCap<0.02, 3000>, p: str) -> Summary { ... }"
    }
  },
{
  "code": "E901_APPROVAL_REQUIRED",
  "title": "Program has no approved view",
  "category": "security",
  "severity": "error",
  "summary": "The program has no matching entry in verlo.approved, and an approval is required.",
  "causes": [
    "The approval lockfile is missing or was deleted.",
    "A new file was added to a project without human approval."
  ],
  "fix": "Review the program with verlo review and have a human approve it with verlo review --approve.",
  "example": {
    "broken": "mod service",
    "fixed": "mod service"
  }
}
];

const BY_CODE = new Map<string, DiagnosticExplanation>(CATALOG.map((e) => [e.code, e]));

export function listDiagnosticCodes(): string[] {
  return CATALOG.map((e) => e.code);
}

export function listDiagnosticExplanations(): readonly DiagnosticExplanation[] {
  return CATALOG;
}

export function explainDiagnostic(code: string): DiagnosticExplanation | null {
  return BY_CODE.get(code.trim().toUpperCase()) ?? null;
}

export function formatExplanation(info: DiagnosticExplanation): string {
  return [
    `${info.code} — ${info.title} [${info.category}, ${info.severity}]`,
    "",
    info.summary,
    "",
    "Common causes:",
    ...info.causes.map((c) => `  - ${c}`),
    "",
    "How to fix:",
    `  ${info.fix}`,
    "",
    "Example (broken):",
    ...info.example.broken.split("\n").map((l) => `  ${l}`),
    "",
    "Example (fixed):",
    ...info.example.fixed.split("\n").map((l) => `  ${l}`),
  ].join("\n");
}
