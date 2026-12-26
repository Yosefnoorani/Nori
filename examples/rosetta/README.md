# Verlo Rosetta examples

These nine modules show how classic and modern patterns from Python, JavaScript/TypeScript, Rust, Go, C/Assembly, SQL, and R are written in Verlo. Every `.verlo` file is real source: `verlo check` accepts it, and the functions run on the interpreter (numeric kernels can also emit Wasm).

Train or prompt from `dataset.jsonl`. Each line is one function:

```json
{ "id", "category", "function_name", "source_languages", "prompt", "verlo_code" }
```

Diagnostic-repair few-shots live in `repairs.jsonl`. Each line is one broken/fixed pair:

```json
{ "id", "expected_code", "prompt", "broken", "fixed" }
```

```bash
node packages/cli/dist/main.js check examples/rosetta/01_math_algorithms.verlo
node packages/cli/dist/main.js run examples/rosetta/01_math_algorithms.verlo --fn taxed
```

## Files

| File | Topic |
|---|---|
| `01_math_algorithms.verlo` | Arithmetic, clamp/lerp, gcd, factorial, fibonacci, power, moving average, SIMD dot / fold |
| `02_collections_functional.verlo` | map, filter, reduce/fold, zip, flat_map, group_by, sort, dedup, chunk, any/all |
| `03_strings_json.verlo` | split, join, trim, replace, regex, JSON, URL, base64 |
| `04_errors_contracts.verlo` | `result<T,E>`, `try`, fallbacks, `@pre`/`@post` |
| `05_async_concurrency.verlo` | async/await, fan-out/fan-in, rate limit, actor, `@policy` retry + circuit breaker |
| `06_databases_sql.verlo` | tables, SELECT/WHERE/JOIN/GROUP BY/ORDER BY/LIMIT, pagination, upsert, `DbRead`, batch |
| `07_data_science_r.verlo` | `frame` filter/select/mutate/summarize, stats, NA, correlation, regression, rolling window |
| `08_web_apis_security.verlo` | HTTP `route`, connector, HMAC webhook, `secret<T>`, domain cap, `@compat` |
| `09_ai_durable_sim.verlo` | `@durable` workflow, `ai.infer` + `LlmCap`, RAG / cosine, 10,000-run `sim` |

## Side-by-side map

| Pattern | Python / JS / other | Verlo |
|---|---|---|
| Taxed total | `price * (1 + rate)` | `mul.f64` then `add.f64` in `taxed` |
| clamp | `max(lo, min(hi, x))` / `x.clamp(lo, hi)` | `clamp.f64 x lo hi` |
| lerp | `a + (b - a) * t` | `lerp.f64 a b t` |
| min / max | `min(a, b)` / `Math.min` | `min.f64` / `max.f64` |
| gcd | `while b: a, b = b, a % b` | `phi` + `rem.i64` loop |
| factorial | `for i in 1..n: acc *= i` | `phi` + `mul.i64` loop |
| fibonacci | iterative `a, b = b, a+b` | three `phi` registers |
| power | `base ** exp` | `phi` + `mul.i64` |
| moving average | `rolling(3).mean()` | `stats.rolling_mean` then `stats.mean` |
| dot product | `numpy.dot` / SIMD mul-add | `vec.dot a b` |
| checksum | `sum(xs)` | `fold.add.f64 xs` |
| map | `[x*2 for x in xs]` / `xs.map` | `slice.map xs double` |
| filter | `filter(pred, xs)` | `slice.filter xs positive` |
| reduce / fold | `reduce(add, xs, 0)` | `slice.reduce` or `fold.add.f64` |
| zip | `zip(a, b)` | `slice.zip a b` |
| flat_map | `xs.flatMap(f)` | `slice.flat_map xs wrap` |
| group_by | `groupby` / `Map.groupBy` | `slice.group_by xs key_of` |
| sort | `sorted(xs)` | `slice.sort xs` |
| dedup | `dict.fromkeys` / `unique` | `slice.dedup xs` |
| chunk | `[xs[i:i+n] ...]` | `slice.chunk xs 2` |
| any / all | `any()` / `all()` | `slice.any` / `slice.all` |
| split / join | `s.split(",")` / `",".join` | `str.split` / `str.join` |
| trim / replace | `strip` / `replace` | `str.trim` / `str.replace` |
| regex | `re.match` / `RegExp.test` | `str.regex_match s pattern` |
| JSON | `json.loads` / `JSON.parse` | `json.parse` / `json.stringify` |
| URL / base64 | `urllib` / `btoa` | `url.parse`, `url.encode`, `str.base64_*` |
| Result | `Result` / `{ok, err}` | `result<f64, str>` + `result.ok` / `result.err` |
| try / `?` | `raise` / `?` | `try %r` |
| fallback | `dict.get` / `unwrap_or` | `result.unwrap_or %r 0.0` |
| contracts | `assert` / debug asserts | `@pre` / `@post` |
| async/await | `async def` / `Promise` | `async.spawn` + `async.await` |
| fan-out / fan-in | `asyncio.gather` / goroutines | `async.fanout` then `fold.add.f64` |
| rate limit | token bucket check | `rate.limit used budget` |
| actor | `send` / `recv` | `actor.send` / `actor.recv` |
| retry + breaker | `@retry` / policy | `@policy(timeout, retry, circuit_breaker)` + `policy.retry` |
| SELECT / WHERE | SQL | `query ... { select ... where ... }` + `db.query` |
| JOIN | `JOIN customers ON ...` | `join customers on customer = id` |
| GROUP BY / ORDER BY | SQL | `group by customer` / `order by amount desc` |
| pagination | `LIMIT n OFFSET k` | `limit 2 offset 0` |
| upsert | `INSERT ... ON CONFLICT` | `upsert into charges (...) values (...)` |
| tenant read | Prisma `where: { tenant }` | `cap charges: DbRead<charges, tenant=ctx.tenant>` |
| batched load | `WHERE id IN (...)` | `db.query_batch get_charge ids` |
| DataFrame filter | `df[df.amount >= 5]` / `dplyr::filter` | `frame.filter df "amount" 5.0` |
| select / mutate / summarize | pandas / dplyr | `frame.select` / `frame.mutate` / `frame.summarize` |
| mean / median / sd / percentile | `statistics` / R | `stats.mean` / `median` / `stddev` / `percentile` |
| NA | `fillna` / `is.na` | `na.fill` / `na.is` |
| correlation / lm | `corr` / `lm` | `stats.corr` / `stats.linreg` |
| rolling window | `rolling(3).mean()` | `stats.rolling_mean xs 3` |
| HTTP route | FastAPI / Express | `route create_charge { method path handler }` |
| OpenAPI / MCP connector | client with a base domain | `connector billing_api { domain billing }` |
| HMAC webhook | `hmac.new(..., sha256)` | `hmac.sha256` / `webhook.verify` |
| secret auth | never log the key | `secret<str>` in, digest or bool out |
| domain capability | allow-list the callee | `cap billing: Domain` |
| schema evolution | additive API versions | `@compat(ChargeRes_v1 -> ChargeRes_v2)` |
| durable workflow | Temporal activity | `@durable` + tenant queries |
| LLM call | LangChain invoke | `ai.infer<Answer>` with `LlmCap<0.02, 3000>` |
| vector / RAG | cosine nearest docs | `vec.cosine` / `rag.retrieve` |
| fault sim | chaos test | `sim charge_faults { @runs(10000) ... }` |

## Check

`packages/cli/test/rosetta.test.mjs` runs `verlo check` on every file in this directory and asserts zero errors.
