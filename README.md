# Verlo v0.1

Verlo is an AI-native programming language. Models write flat SSA; the same zero-dependency TypeScript core verifies, hashes, compiles, simulates, and explains the program in the CLI, the MCP server, and the browser playground.

## What ships

| Piece | Path |
|---|---|
| Compiler, `.vrb` codec, verifier, Wasm, sim, human view | `packages/core` (`@verlo/core`) |
| CLI `verlo` | `packages/cli` |
| MCP server `verlo-mcp` | `packages/mcp` |
| Browser playground | `apps/playground` |
| Spec (1,319 tokens, &le;1,400 budget), GBNF, `llms.txt` | `spec/` |
| Examples | `examples/*.verlo`, `examples/saas-tenant-api/` |
| Cross-language Rosetta library | `examples/rosetta/` |

## See it catch real AI mistakes

[`examples/saas-tenant-api/`](examples/saas-tenant-api/) is a small multi-tenant invoicing API in Verlo, plus copies with realistic AI-generated mistakes. The good version compiles; the compiler rejects a query that lost its `tenant = ctx.tenant` filter (`E430_TENANT_ISOLATION`), a handler that lost its table capability after a refactor (`E410_CAPABILITY_DENIED`), and an `ai.infer` call whose budget is missing or too small (`E710_AI_BUDGET_REQUIRED`, `E410_CAPABILITY_DENIED`).

```bash
npm install && npm run build
node packages/cli/dist/main.js check examples/saas-tenant-api/app.verlo
node packages/cli/dist/main.js check examples/saas-tenant-api/broken/01-cross-tenant-leak.verlo
```

The example README includes the real diagnostics and an honest comparison with TypeScript + Zod + ESLint.

![32-second demo: Verlo rejects a query missing its tenant filter with E430_TENANT_ISOLATION, then accepts the fixed code](assets/verlo-demo.gif)

The [32-second demo video](assets/verlo-demo.mp4) shows the compiler rejecting a missing tenant filter with `E430_TENANT_ISOLATION` and accepting the code after `verlo fix`.

## How is Verlo different from Blood?

[Blood](https://github.com/anomalyco/blood), from Anomaly, is a general-purpose programming language that compiles to native code and WebAssembly. It focuses on performance and memory safety, checks ownership at compile time without a garbage collector or lifetime parameters, and ships fast incremental checks, a broad set of first-party libraries, and a [skill guide for coding agents](https://github.com/anomalyco/blood/blob/dev/skills/blood/SKILL.md).

Verlo is a narrower, complementary language for backend and SaaS code written by AI agents. Its compiler enforces business-level rules by default: tenant isolation (`E430_TENANT_ISOLATION`), explicit capabilities for database access (`E410_CAPABILITY_DENIED`), mandatory budgets on model calls (`E710_AI_BUDGET_REQUIRED`), no secrets in logs (`E420_SECRET_LEAK`), and no database queries inside loops (`E510_DB_N_PLUS_ONE`). Its [spec](spec/VERLO-SPEC.md) is 1,319 tokens, so it fits in the model's context alongside the agent's task.

| | [Blood](https://github.com/anomalyco/blood) | Verlo |
|---|---|---|
| **Focus** | General-purpose language for building anything, from native apps to HTTP services; compiles to native code and WebAssembly | Small language for AI agents writing backend/SaaS code; runs in Node and the browser, with WebAssembly for numeric code |
| **Memory model** | Compile-time ownership checking, no garbage collector, no lifetime parameters | Programs run in a TypeScript runtime in Node or the browser (numeric code can compile to WebAssembly); Verlo does not do compile-time ownership checking |
| **Effects / capabilities** | Functions declare services with `needs { ... }` and errors with `fails { ... }`; `provide` swaps implementations, for example in tests | Functions receive object capabilities (for example `cap invoices: Table<invoices>`) and declare effects with `@mode(fx=...)` |
| **Tenant isolation** | No built-in tenant check described in its README or guides. Developers write their own filters; its SQL library offers helpers such as `sql.opt`, designed to make optional filters explicit | Every query on a tenant table, including joins, must be scoped to `ctx.tenant`, otherwise `E430_TENANT_ISOLATION` |
| **LLM call budgets** | General limits for execution steps and memory (`@budget`), task timeouts (`with_timeout`), and a rate-limiting library; no mandatory budget for model calls described in its README or guides | Every `ai.infer` requires `LlmCap<max_cost, timeout>` (`E710_AI_BUDGET_REQUIRED` if missing), and budgets cannot widen through helper calls |
| **Maturity / community** | Early pre-alpha, with a self-hosting compiler, many first-party libraries, package manager, language server, editor support, and a large, rapidly growing community (28,397 GitHub stars on 2026-12-30) | Early v0.1 project with a TypeScript core, CLI, MCP server, LSP, and browser playground; much smaller ecosystem and community |

This comparison is based on Blood's README and documentation as of 2026-12-30. Blood is evolving quickly, so check its [repository](https://github.com/anomalyco/blood) for the latest.

**Verlo's current limits:** Verlo has no authentication or user roles; the host supplies the tenant, so put a real auth layer in front of it. The AI budget check verifies that a budget capability exists and is passed correctly; the reference runtime counts cost but does not measure real latency. Verlo is an early project and not a replacement for a general-purpose language. See the [example limitations and the comparison with TypeScript, Zod, and ESLint](examples/saas-tenant-api/README.md#typescript--zod--eslint-vs-verlo).

**Related tools:** If you want to stay in TypeScript, TypeScript + Zod + custom ESLint rules, combined with database controls such as Postgres row-level security, cover many of the same risks in an existing codebase.

## Quick start

```bash
npm install
npm test
npm run bench
npm run playground
```

```bash
node packages/cli/dist/main.js check examples/01-numeric.verlo
node packages/cli/dist/main.js check examples/rosetta/01_math_algorithms.verlo
node packages/cli/dist/main.js check --json examples/05-break-secret.verlo
node packages/cli/dist/main.js build examples/01-numeric.verlo -o /tmp/numeric.vrb
node packages/cli/dist/main.js run examples/01-numeric.verlo --fn taxed
node packages/cli/dist/main.js sim examples/02-billing.verlo
node packages/cli/dist/main.js view examples/02-billing.verlo
node packages/cli/dist/main.js explain E213_PHI_PREDS
node packages/cli/dist/main.js lsp
node packages/cli/dist/main.js fix examples/05-break-secret.verlo
node packages/cli/dist/main.js fmt --check examples/01-numeric.verlo
node packages/cli/dist/main.js serve examples/02-billing.verlo --port 3000 --db ./verlo.db
```

## Language pillars

- Flat SSA with CFG/dominator verification, `phi` predecessor checks, loop interval widening, `@mode`, `@pre`/`@post`, `@policy`, `@durable`, `@compat`
- Object capabilities (`cap`), `secret<T>` taint, tenant isolation
- Structured queries (no raw SQL), N+1 detection, AI budget caps
- `.vrb` binary: magic `\0verlo`, LEB128, SHA-256 per function, lossless round-trip
- Real Wasm (`00 61 73 6d`) executed in Node and the browser
- Deterministic 10,000-run fault simulator
- Human view + security audit
- JSON diagnostics with `fix_hint` for LLM self-healing

## Measured benchmarks

Measured on this machine with `npm run bench` (Node 24, `2026-12-24`):

| Metric | Result | Target |
|---|---|---|
| Compile median (`01-numeric.verlo`) | **0.277 ms** (min **0.190 ms**) | <20 ms |
| Incremental whole-file cache hit | **0.001 ms** | <2 ms |
| 20-fn partial edit incremental | **0.172 ms** vs 0.833 ms cold (**4.852×**) | ≥2.5× |
| 50-fn partial edit incremental | **0.231 ms** vs 1.754 ms cold (**7.606×**) | ≥4× |
| `.vrb` encode/decode round-trip | **0.334 ms** (min **0.278 ms**) | report |
| Wasm `taxed` (200k calls, instantiated) | **0.017 µs/call** (JS: 0.006 µs/call) | report |
| Wasm `sum_to(1000)` loop | **27.746 µs** vs interpreter 526.857 µs (**18.988×**) | >1× |
| Wasm cached instantiate | **0.012 ms** (cold: 0.019 ms) | cache reuse |
| 10,000-run durable fault sim | **2.311 ms**, **0** double-charges | <1 s, 0 doubles |

## Verification status

- **Tests:** **144/144 passed** (`@verlo/core`: 86, `@verlo/cli`: 55, `@verlo/mcp`: 3)
- **Diagnostics:** 26 emitted `E100`–`E710` codes with 1:1 coverage across `verifier`/`cfg`/`contracts`, `explain.ts`, `verlo explain`, and `spec/VERLO-SPEC.md`
- **Rosetta repairs:** 20 verified diagnostic-repair pairs in `examples/rosetta/repairs.jsonl`
- **CLI commands:** `check`, `fix`, `fmt`, `explain`, `lsp`, `build`, `run`, `serve`, `journal`, `sim`, `view`, `bench`, `compat`, `decode`, `hex`
- **MCP tools (11):** `verlo_spec`, `verlo_check`, `verlo_fix`, `verlo_fmt`, `verlo_inspect`, `verlo_compile`, `verlo_run`, `verlo_sim`, `verlo_build_and_run`, `verlo_simulate`, `verlo_human_view`

Wasm is real and correct (`taxed(10, 0.2) = 12`). For the tiny `taxed` kernel the JS baseline is faster because each call crosses the JS/Wasm boundary; on the `sum_to(1000)` loop Wasm is **18.988×** faster than the interpreter.

## Drop-in integration

### Node / CLI

```ts
import { checkSource, compileSource, runModule, parse } from "@verlo/core";

const source = await fs.readFile("app.verlo", "utf8");
const check = checkSource(source);
if (check.status !== "ok") console.log(check.diagnostics);

const compiled = compileSource(source);
const ast = parse(source).ast!;
const result = await runModule(ast, { fn: "taxed" });
```

### MCP

```json
{
  "mcpServers": {
    "verlo": {
      "command": "node",
      "args": ["packages/mcp/dist/main.js"]
    }
  }
}
```

Tools: `verlo_spec`, `verlo_check`, `verlo_fix`, `verlo_fmt`, `verlo_inspect`, `verlo_compile`, `verlo_run`, `verlo_sim`, `verlo_build_and_run`, `verlo_simulate`, `verlo_human_view`.

### Browser

`@verlo/core` has no Node imports. The playground imports it directly, encodes `.vrb`, emits `.wasm`, and runs `WebAssembly.instantiate` in the page.

### LLM adoption

1. Put `spec/llms.txt` and `spec/VERLO-SPEC.md` in the model context.
2. Use `examples/rosetta/`, `dataset.jsonl`, and `repairs.jsonl` as few-shot translations and diagnostic repairs.
3. Optionally constrain decoding with `spec/verlo.gbnf`.
4. Call `verlo_check`. On error, `verlo_fix`, then repair from `diagnostics[].fix_hint`.
5. `verlo_fmt`, then `verlo_sim` or `verlo_run`.

## Playground

```bash
npm run playground
```

Open http://127.0.0.1:4173. Six presets include two “Break It” demos. Tabs: Verifier, `.vrb`, Wasm, Human view, Simulator. `/llms.txt` and `/VERLO-SPEC.md` are served from the playground public folder.

## Tests

`npm test` runs core unit/integration tests (binary round-trip, verifier codes, real Wasm execution, durable sim), CLI tests including `verlo check` over every `examples/rosetta/*.verlo` file, and an MCP stdio session.
