# Verlo v0.1

AI-native flat-SSA language. Verifies caps, secrets, tenants, CFG/SSA, contracts, and queries; emits `.vrb`+Wasm.

## Files
`.verlo` source. `.vrb` magic `\0verlo`, v1, LEB128, SHA-256/fn. Wasm runs numeric, fold, `phi`, `div.i64`/`rem.i64`, and pure/recursive `call` with fuel sandboxing.

## Module
`mod` `@intent` `cap` `schema` `table` `query` `frame` `route` `connector` `fn` `sim` `@compat`.
Queries: `select|insert|upsert`, `where|join|group by|order by|limit|offset`; preds `col = $p|ctx.tenant|lit`; JOIN `table.col`.
`connector { domain d allow_secrets true }`. `@mode(mem, fx, conc)` `@policy(timeout, retry, circuit_breaker)` `@durable`.
`fn f(...) -> T` `@pre/@post` `{ instr* }`. `sim { @runs @seed @faults target durable }`.

## Types
`f64` `i64` `bool` `str` `secret<T>` `result<T,E>` `slice<T>` `frame` `Table<T>` `DbRead<T, tenant=ctx.tenant>` `LlmCap<cost, ms>` `Domain` schemas.

## SSA & CFG
Assign `%N` once; definitions dominate uses across CFG blocks. `ret`, `br label`, `br_if %c label`, `label name`. Loops/merges use `phi` (1 operand per reachable pred; forward before back-edges). `i64` allows negatives.
Ops: math, `phi`, `call`, `try`, `log`, `net.post`, `db.query`, `db.query_batch`, `ai.infer<S>`, `slice.*`, `str.*`, `json.*`, `result.*`, `async.*`, `policy.retry`, `stats.*`, `frame.*`, `hmac.sha256`, `webhook.verify`, `rag.retrieve`. `json.parse`/`str.base64_decode` return `result<str,str>`. Grammar: `verlo.gbnf`.

## Security
- `fx=pure` bans `log|net.post|db.query|ai.infer`. Indirect ops inherit callee `fx`, caps, and secret taint.
- Every queried/joined table needs `Table<T>` or `DbRead<T, tenant=ctx.tenant>`. Domain caps match by name.
- `ai.infer` needs `cap: LlmCap<cost, ms>` with `have >= need > 0`.
- `secret<T>` taint survives assign, `phi`, `str.*`, `json.*`, and queries; only `hmac.sha256`/`webhook.verify` declassify. `net.post` needs `allow_secrets true`.
- Tenant tables & JOIN partners need `tenant = ctx.tenant` or tenant join. No raw SQL; loop `db.query` is N+1.

## Contracts
`@pre/@post`: `id|result|ret >=|<=|>|<|==|!= id|num`. Static intervals use loop widening; runtime enforces contracts. `@durable` journals steps; `@policy` runs timeout/retry/breaker.

## Diagnostics
`{status, severity, fn, instr, code, message, fix_hint, line, col, span?, fix?}`

`E100_PARSE` syntax. `E200_UNKNOWN_NAME` name. `E200_TYPE` type. `E200_UNKNOWN_CALL` callee. `E200_ARITY` arity. `E200_UNKNOWN_LABEL` label. `E210_SSA_REASSIGN` reassign. `E211_USE_BEFORE_DEF` dom/use. `E212_DUPLICATE_LABEL` dup label. `E213_PHI_PREDS` phi preds. `E213_DUPLICATE_DECL` dup decl. `E214_MISSING_RET` no ret. `E230_CONTRACT_INVALID` contract. `E230_CONTRACT_UNSAT` unsat. `E231_CONTRACT_PRE_VIOLATED` pre. `E232_CONTRACT_POST_VIOLATED` post. `E233_DIV_BY_ZERO` div0. `E300_EFFECT` fx. `E410_CAPABILITY_DENIED` cap. `E420_SECRET_LEAK` secret. `E430_TENANT_ISOLATION` tenant. `E501_UNKNOWN_COLUMN` col. `E502_SQL_INJECTION` SQL. `E510_DB_N_PLUS_ONE` N+1. `E610_BREAKING_SCHEMA` compat. `E710_AI_BUDGET_REQUIRED` LlmCap. `E900_EXCEEDS_APPROVED_VIEW` approval.

## Tooling
Loop: `verlo_check` -> `verlo_fix` -> `verlo_fmt` -> `verlo_sim|verlo_run`.
CLI: `check|review|fix|fmt|explain|lsp|build|run|serve|journal|sim|view|bench|compat|decode|hex`.
MCP: `verlo_check|fix|fmt|inspect|compile|run|sim`.
Serve: `POST /fn/<name>` calls a function; each declared `route` is served at its method+path (segments `:id`/`{id}` bind path params by name). Tenant: `x-verlo-tenant` header.
Runtime: SQLite WAL + per-tenant idempotency + redaction. Rosetta: `examples/rosetta/`.
