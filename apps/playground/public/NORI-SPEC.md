# Nori v0.1

Nori is an AI-native language. Models emit flat SSA; the toolchain verifies, hashes, compiles, and explains it.

## Files
- Source: `.nori`
- Binary: `.nrb` magic `\0nori`, version `1`, LEB128, SHA-256 per function
- Wasm: numeric / control-flow / fold functions

## Module
```
mod name
@intent "..."
cap x: Domain | Table<t> | LlmCap<cost, ms>
schema S { field: type }
table T { col: type [pk|tenant] }
query q(p: type) -> T { select cols from T where col = $p and tenant = ctx.tenant }
query q(...) -> T { insert|upsert into T (cols) values (...) }
query q(...) -> T { select cols from T where tenant = ctx.tenant join U on a = b group by c order by d desc limit N offset K }
frame F { col: type }
route r { method "POST"  path "/x"  handler f }
connector c { domain d  [allow_secrets true] }
@mode(mem=own|arena|raw, fx=pure|io|net|db_read|db_write|alloc, conc=async|simd)
@policy(timeout=N, retry=N, circuit_breaker=N)
@durable
fn f(cap c: Domain, x: type) -> type
  @pre expr
  @post expr
{ instr* }
sim s { @runs(N) @seed(N) @faults(timeout=p, crash=p, deadlock=p) target f  durable true|false }
@compat(Old -> New)
```

## Types
`f64` `i64` `bool` `str` `secret<T>` `result<T,E>` `slice<T>` `frame` `Table<T>` `DbRead<T, tenant=ctx.tenant>` schema names.

## SSA
`%N = op args` once. Use after def. `ret`, `br_if %c label`, `br label`, `label name`.

Ops: `add.f64 sub.f64 mul.f64 div.f64 add.i64 sub.i64 mul.i64 lt.f64 gt.f64 eq.i64 fold.add.f64 call try log net.post db.query ai.infer<S>`.
Also: `phi`, `clamp.f64`, `slice.map/filter/reduce`, `str.split`, `json.parse`, `result.ok`, `async.fanout`, `db.query_batch`, `stats.mean`, `frame.filter`, `hmac.sha256`, `rag.retrieve`. Loops use `phi` because SSA names are assigned once.

## Verifier
JSON: `{status, fn, instr, code, message, fix_hint, line}`.

| Code | Rule |
|---|---|
| E210 | SSA reassignment |
| E211 | use before def |
| E300 | effect vs `@mode fx` (`pure` bans io/net/db/ai) |
| E410 | missing `cap` for table/domain |
| E420 | `secret<T>` logged, returned plain, or sent to unauthorized domain |
| E430 | tenant table without `tenant = ctx.tenant` |
| E501 | unknown column |
| E502 | raw SQL string |
| E510 | `db.query` in a loop |
| E610 | breaking `@compat` change |
| E710 | `ai.infer` without `LlmCap` |

Queries are structured, so injection is unrepresentable.

## Runtime
Tier-3 `@pre`/`@post` guards trap in Wasm (`unreachable`). `sim` uses a seeded PRNG. Durable journals recover crashes with 0 double-charges.

## Human view
Deterministic TypeScript-like pseudocode plus a security audit of intents, caps, domains, tables, and secrets.

## Rosetta
See `examples/rosetta/` and `examples/rosetta/dataset.jsonl` for cross-language translations.
