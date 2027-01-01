# Verlo v0.1

**Verlo is a general-purpose programming language for a world where AI agents write the code and humans decide what that code is allowed to do.**

The agent writes code faster because the language handles security. The developer approves a capability view instead of reading lines.

Run `verlo review` to get a readable summary that the compiler derives from the program itself: which data it reads and writes and whose data that is, which routes it exposes, which hosts it contacts, which secrets it handles, and what each model call may cost. Approve that summary with `verlo review --approve`, and the compiler blocks any later change that exceeds it.

Verlo is being built to be fast and secure for many kinds of software. The approval view and the security checks below work today in v0.1; a full WebAssembly and native backend, ownership-based memory management, and capabilities for files, networking, and the environment are on the [roadmap](#status-and-roadmap).

## See what you are approving

This is the actual output of `verlo review` for the [approval-view example](examples/approval-view/):

```text
VERLO APPROVAL VIEW — module billing_service
Intent: Multi-tenant invoice reader and AI summarizer
============================================================

Public Routes:
  GET    /invoices  -> list_invoices_handler  [fx=db_read | tables=invoices]
  POST   /invoices/summary  -> summarize_invoice  [fx=net | ai<=$0.02/3000ms]

Data Access (Tables & Ownership):
  - invoices: read | tenant-scoped (ctx.tenant) | by: list_invoices_handler

Outbound Network:
  (none)

AI / LLM Budgets:
  Max per call: $0.02 USD, 3000ms timeout
  - summarize_invoice: ai.infer<InvoiceSummary> <= $0.02 USD, 3000ms

Effects: db_read, net
Capabilities:
  - list_invoices_handler: invoices: Table<invoices>
  - summarize_invoice: llm: LlmCap<0.02, 3000>

Secrets & Logging:
  Secrets: (none)
  Logs: (none)

Diff vs. verlo.approved:
  (no behavioral changes — matches approved view)
```

[`app-expanded.verlo`](examples/approval-view/app-expanded.verlo) is a version in which an agent added a payments table, an external host, a higher model budget, and an export route. It passes the other safety checks, but the compiler rejects it against [`verlo.approved`](examples/approval-view/verlo.approved):

```text
examples/approval-view/app-expanded.verlo:60:1: error[E900_EXCEEDS_APPROVED_VIEW]: Module 'billing_service' exceeds its approved behavioral view (9 unapproved expansions):
  + [table] new table access: 'payments' (write, tenant-scoped)
  + [network] new outbound host: 'api.x.com'
  + [ai_budget] max AI cost in 'summarize_invoice' rose from $0.02 to $0.05
  + [effect] new effect mode: 'db_write'
  + [capability] function 'create_payment' gained capability 'payments: Table<payments>'
  + [capability] function 'export_to_external' gained capability 'external_api: Domain'
  + [route] new public route: POST /admin/export -> export_to_external
  + [route] route POST /invoices/summary gained capability 'LlmCap<0.05, 3000>'
  + [route] route POST /invoices/summary max AI cost rose from $0.02 to $0.05
   |
60 | fn summarize_invoice(cap llm: LlmCap<0.05, 3000>, prompt: str) -> InvoiceSummary
   | ^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^
   = hint: Revert the unapproved capability/effect expansion, or inspect and approve it with 'verlo review --approve <file|dir>'.
```

## The language rejects unsafe code

Even before approval, the compiler rejects certain mistakes outright. If an agent removes the tenant filter from an invoice lookup:

```diff
 query get_invoice(id: str) -> invoices {
-  select id, tenant, project, amount, status from invoices where id = $id and tenant = ctx.tenant
+  select id, tenant, project, amount, status from invoices where id = $id
 }
```

it fails with:

```text
examples/saas-tenant-api/broken/01-cross-tenant-leak.verlo:35:1: error[E430_TENANT_ISOLATION]: tenant-scoped table 'invoices' queried without tenant=ctx.tenant
   |
35 | query get_invoice(id: str) -> invoices {
   | ^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^
   = hint: Add `and tenant = ctx.tenant` to the query where clause.
```

The compiler also rejects access to a table the function was not given (`E410_CAPABILITY_DENIED`), model calls without a budget (`E710_AI_BUDGET_REQUIRED`), secrets written to logs (`E420_SECRET_LEAK`), and database queries inside loops (`E510_DB_N_PLUS_ONE`). Diagnostics are available as JSON with a `fix_hint`, so the agent can repair its own code; expansions of authority still wait for a human.

![32-second demo: Verlo rejects a query missing its tenant filter with E430_TENANT_ISOLATION, then accepts the fixed code](assets/verlo-demo.gif)

The [32-second demo video](assets/verlo-demo.mp4) shows the compiler rejecting a missing tenant filter with `E430_TENANT_ISOLATION` and accepting the code after `verlo fix`.

## Quick start

Requires Node.js 22 or later.

```bash
git clone https://github.com/Yosefnoorani/Verlo.git
cd Verlo
npm ci
npm run build

# See the capability view and check the approved program
node packages/cli/dist/main.js review examples/approval-view/app.verlo
node packages/cli/dist/main.js check examples/approval-view/app.verlo --require-approved

# Both of these exit with an error
node packages/cli/dist/main.js check examples/approval-view/app-expanded.verlo --approved examples/approval-view/verlo.approved
node packages/cli/dist/main.js check examples/saas-tenant-api/broken/01-cross-tenant-leak.verlo

# Run a numeric program
node packages/cli/dist/main.js run examples/01-numeric.verlo --fn taxed
```

For your own program, review it and approve it yourself:

```bash
node packages/cli/dist/main.js review src/
node packages/cli/dist/main.js review src/ --approve
node packages/cli/dist/main.js check --project src/
```

Make `verlo check --project` the default in CI. Without an approval file, an ordinary local check warns; project mode fails. Add [CODEOWNERS and branch protection](docs/APPROVALS.md) so that changes to `verlo.approved` require human review.

The [multi-tenant SaaS invoice example](examples/saas-tenant-api/) walks through approval, rejected and expanded variants, automatic fixes, and a running API.

## How is Verlo different from Blood and Rattle?

[Blood](https://github.com/anomalyco/blood), from Anomaly (the company behind OpenCode), is an impressive general-purpose systems language designed with coding agents in mind. [Rattle](https://github.com/anthropics/rattle), from Anthropic, shares Verlo's premise that people should approve something other than every line of generated code. Verlo is designed as a general-purpose language with a different review interface: the compiler derives an everyday capability view that any development team or tech lead can read and approve.

| | [Blood](https://github.com/anomalyco/blood) | [Rattle](https://github.com/anthropics/rattle) | Verlo |
|---|---|---|---|
| **What the human reviews** | Source code, including function signatures that declare services with `needs { ... }` and errors with `fails { ... }` | `requires` and `ensures` contracts written in AnTT, a dependent type theory and proof assistant; agents can write the code and proofs | A capability view derived automatically by `verlo review`: data and tenant scope, routes, network hosts, secrets, logs, and model-call budgets |
| **What is guaranteed** | Memory safety through compile-time ownership, typed services and errors | Much deeper formal guarantees: memory safety and functional correctness against the contracts, with verified backends down to an x86-64 Linux executable model | The program stays within the capabilities recorded in `verlo.approved`, plus built-in checks for tenant isolation, table access, secrets, and mandatory model-call budgets. It does not prove functional correctness |
| **When behavior changes** | The developer reviews the code changes and signatures | The code and proofs must still satisfy the contracts | A semantic diff shows each expansion and fails with `E900_EXCEEDS_APPROVED_VIEW` until a new approval; narrowing changes pass |
| **Expertise needed to review** | Reading Blood code | Reading formal contracts in AnTT. Anthropic lists making contracts legible to readers unfamiliar with AnTT as an open question | Reading a plain summary; no proof writing required |
| **Execution and memory today** | Native code and WebAssembly; ownership without a garbage collector or lifetime parameters | x86-64 Linux; verified optimizing backend | TypeScript runtime in Node and the browser; WebAssembly for numeric code only. Full WebAssembly, native compilation, and ownership are on the roadmap |
| **Status** | Early pre-alpha, with a self-hosting compiler, many first-party libraries, a package manager, and editor support | Research preview released 2026-12-17; not maintained and not accepting contributions. About 34,800 GitHub stars on 2027-01-01 | Early v0.1 prototype with a CLI, MCP server, LSP, and browser playground; open source under MIT |

[Jacquard](https://research.friendmachine.co/jacquard/), from FriendMachine, is another language built for reviewing model-written code. It infers effects, compares them with an expected manifest, requires grants at runtime, and uses structural hashes for code identity. Verlo's focus is a single readable application-level view, with tenant scoping and model-call budgets, enforced by a checked-in approval file.

This comparison is based on the Blood, Rattle, and Jacquard documentation as of 2027-01-01. These projects evolve quickly.

**Related tools:** If you want to stay in TypeScript, TypeScript + Zod + custom ESLint rules, combined with database controls such as Postgres row-level security, cover many of the same risks in an existing codebase. See the [comparison with TypeScript, Zod, and ESLint](examples/saas-tenant-api/README.md#typescript--zod--eslint-vs-verlo).

## Status and roadmap

Verlo v0.1 is an early prototype and is not ready for production.

**Works today:** compiler checks for capabilities, tenant isolation, secrets, and model-call budgets; the approval view, `verlo.approved`, and `E900` enforcement; CLI, MCP server, language server, and browser playground.

**Current limits:**

- Programs run on a TypeScript runtime in Node or the browser. Only numeric functions compile to WebAssembly.
- The approval view covers the capabilities v0.1 has. It describes what a program can access, not whether its business logic is correct. Verlo has no formal soundness proof or security audit.
- `verlo serve` exposes declared routes and also every function as `POST /fn/<name>`.
- There is no authentication or user roles; the host supplies the tenant, so put a real auth layer in front of it.
- AI budget checks verify that a budget capability exists and is passed correctly. The reference runtime returns a stub model response and counts simulated cost; it does not measure real latency.

**Roadmap** ([Verlo v2 design RFC](docs/design/VERLO-V2.md)):

1. Generalized capabilities for files, network, environment, time, and processes; full WebAssembly backend with WASI.
2. Ownership and scoped arenas without explicit lifetimes; structs, enums, generics, and structured concurrency.
3. Native compilation through Cranelift; content-addressed packages with capability limits.
4. Production integrations, including Postgres, authentication, and enforced runtime AI budgets.

## What ships

Models write flat SSA; the same zero-dependency TypeScript core verifies, hashes, compiles, simulates, and explains the program in the CLI, the MCP server, and the browser playground.


| Piece | Path |
|---|---|
| Compiler, `.vrb` codec, verifier, Wasm, sim, human view | `packages/core` (`@verlo/core`) |
| CLI `verlo` | `packages/cli` |
| MCP server `verlo-mcp` | `packages/mcp` |
| Browser playground | `apps/playground` |
| Spec (1,319 tokens, &le;1,400 budget), GBNF, `llms.txt` | `spec/` |
| Examples | `examples/*.verlo`, `examples/approval-view/`, `examples/saas-tenant-api/` |
| Cross-language Rosetta library | `examples/rosetta/` |

## More commands

```bash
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

## Measured microbenchmarks

These are existing microbenchmarks of the v0.1 runtime, not measurements of the planned full WebAssembly or native backends.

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
- **CLI commands:** `check`, `review`, `fix`, `fmt`, `explain`, `lsp`, `build`, `run`, `serve`, `journal`, `sim`, `view`, `bench`, `compat`, `decode`, `hex`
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
