# Nori v0.1

Models emit flat SSA. Nori verifies caps, secrets, tenants, contracts, and queries, then emits `.nrb`+Wasm.

## Files
`.nori` source. `.nrb` magic `\0nori`, version `1`, LEB128, SHA-256 per function. Wasm covers numeric, fold, `phi`, `div.i64`/`rem.i64`, and pure `call`.

## Module
`mod` `@intent` `cap` `schema` `table` `query` `frame` `route` `connector` `fn` `sim` `@compat`.
Queries: `select`/`insert`/`upsert`, `where`/`join`/`group by`/`order by`/`limit`/`offset`, predicates `col = $p|ctx.tenant|lit`, JOIN `table.col`.
`connector { domain d allow_secrets true }`. `@mode(mem, fx, conc)` `@policy(timeout, retry, circuit_breaker)` `@durable`.
`fn f(...) -> type` then `@pre`/`@post` then `{ instr* }`. `sim { @runs @seed @faults target durable }`.

## Types
`f64` `i64` `bool` `str` `secret<T>` `result<T,E>` `slice<T>` `frame` `Table<T>` `DbRead<T, tenant=ctx.tenant>` `LlmCap<cost, ms>` `Domain` schemas.

## SSA
Assign `%N` once; use after def. `ret`, `br label`, `br_if %c label`, `label name`. Loops use `phi`. `i64` literals may be negative. Predicates may use `table.col`.
Ops: arithmetic, `phi`, `call`, `try`, `log`, `net.post`, `db.query`, `ai.infer<S>`, `slice.*`, `str.*`, `json.*`, `result.*`, `async.*`, `policy.retry`, `db.query_batch`, `stats.*`, `frame.*`, `hmac.sha256`, `webhook.verify`, `rag.retrieve`. `json.parse`/`str.base64_decode` return `result<str,str>`. Full list: `nori.gbnf`.

## Security
- `fx=pure` bans `log`/`net.post`/`db.query`/`ai.infer`. `async.spawn`, `async.fanout`, `policy.retry`, and `slice.*` require the caller `fx` to subsume the callee.
- Each queried table, including JOIN targets, needs `Table<T>` or `DbRead<T, tenant=ctx.tenant>`.
- Domain caps match by name: `domain billing` needs `cap billing: Domain`.
- `ai.infer` needs `cap: LlmCap<cost, ms>` with both `> 0`. Passed caps need `have >= need > 0`.
- `secret<T>` taint survives assign, `phi`, strings, JSON, and queries. Declassify with `hmac.sha256` or `webhook.verify`. Secrets may cross `net.post` only with `allow_secrets true`.
- Tenant tables need `tenant = ctx.tenant`. JOIN partners need `table.tenant = ctx.tenant` or a tenant join.
- Structured queries only. Loop `db.query` is N+1; use `db.query_batch`.

## Contracts
`@pre`/`@post`: `name|result|ret` `>=|<=|>|<|==|!=` `name|number`. `@pre` names params; `@post` may use `result`. Intervals checked statically; runtime enforces them. `@durable` journals steps. `@policy` sets timeout, retry, circuit breaker.

## Diagnostics
`{status, severity, fn, instr, code, message, fix_hint, line, col, span?, fix?}`

`E100_PARSE` syntax. `E200_UNKNOWN_NAME` unknown value. `E200_TYPE` type mismatch. `E200_UNKNOWN_CALL` unknown function. `E200_ARITY` arity. `E200_UNKNOWN_LABEL` missing label. `E210_SSA_REASSIGN` reassign. `E211_USE_BEFORE_DEF` use before def. `E212_DUPLICATE_LABEL` duplicate label. `E213_DUPLICATE_DECL` duplicate decl. `E214_MISSING_RET` missing `ret`. `E230_CONTRACT_INVALID` bad contract. `E230_CONTRACT_UNSAT` contradictory `@pre`. `E231_CONTRACT_PRE_VIOLATED` call breaks `@pre`. `E232_CONTRACT_POST_VIOLATED` return breaks `@post`. `E233_DIV_BY_ZERO` divisor may be 0. `E300_EFFECT` effect exceeds `fx`. `E410_CAPABILITY_DENIED` missing or weak cap. `E420_SECRET_LEAK` secret leak. `E430_TENANT_ISOLATION` missing tenant filter. `E501_UNKNOWN_COLUMN` unknown query or column. `E502_SQL_INJECTION` raw SQL. `E510_DB_N_PLUS_ONE` query in a loop. `E610_BREAKING_SCHEMA` breaking `@compat`. `E710_AI_BUDGET_REQUIRED` `ai.infer` without `LlmCap`.

## LLM loop
`nori_check`; on error `nori_fix` from `fix_hint`; `nori_fmt`; then `nori_sim` or `nori_run`.
CLI `check|fix|fmt|build|run|serve|sim`. MCP `nori_check|fix|fmt|inspect|compile|run|sim`.

## Runtime
`@pre`/`@post` fail with `E230_CONTRACT_PRE`/`E231_CONTRACT_POST`. `sim` is seeded. Durable journals keep 0 double-charges. `nori serve` persists tables and journals in SQLite.

## Rosetta
`examples/rosetta/`, `dataset.jsonl`, `repairs.jsonl`.
