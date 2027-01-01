> Superseded by [Verlo launch copy — 2027](launch-2027.md). This archived file uses Verlo's earlier positioning; use the 2027 copy for new posts.

---
title: "Why I Built Verlo: Catching Tenant Leaks in AI-Written Backend Code at Compile Time"
published: false
description: "An AI agent drops a tenant filter from an invoice query. Verlo is a small open-source language whose compiler rejects that, along with missing capabilities and model calls without budgets."
tags: ai, compilers, wasm, typescript
cover_image: https://raw.githubusercontent.com/Yosefnoorani/Verlo/main/assets/social-preview.png
canonical_url: https://github.com/Yosefnoorani/Verlo
---

An AI agent is asked to simplify an invoice lookup in a multi-tenant SaaS app. It removes what looks like a redundant condition:

```diff
 query get_invoice(id: str) -> invoices {
-  select id, tenant, project, amount, status from invoices where id = $id and tenant = ctx.tenant
+  select id, tenant, project, amount, status from invoices where id = $id
 }
```

The query is still syntactically valid and returns the same columns. But any customer who knows an invoice id can now read another customer's invoice. A refactor can just as easily drop the permission a handler needs to read a table, or add a model call with no cost or latency budget.

In Verlo, that edited query doesn't compile. This is the real output:

```text
examples/saas-tenant-api/broken/01-cross-tenant-leak.verlo:35:1: error[E430_TENANT_ISOLATION]: tenant-scoped table 'invoices' queried without tenant=ctx.tenant
   |
35 | query get_invoice(id: str) -> invoices {
   | ^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^
   = hint: Add `and tenant = ctx.tenant` to the query where clause.
```

**[Verlo v0.1.0](https://github.com/Yosefnoorani/Verlo)** (MIT) is a small, open-source language for AI agents writing backend and SaaS code. The model writes flat SSA, the compiler enforces business-level rules before anything runs, and JSON diagnostics tell the model how to repair its mistakes.

![32-second demo: Verlo rejects a missing tenant filter, applies a fix, and accepts the corrected code](https://raw.githubusercontent.com/Yosefnoorani/Verlo/main/assets/verlo-demo.gif)

*The [32-second demo](https://github.com/Yosefnoorani/Verlo/blob/main/assets/verlo-demo.mp4) shows the actual compiler rejecting the missing tenant filter, `verlo fix` restoring it, and the corrected program passing.*

> **Try it right now (no install):** [yosefnoorani.github.io/Verlo](https://yosefnoorani.github.io/Verlo/) — the entire compiler, verifier, Wasm emitter, and 10,000-run fault simulator run live in your browser.

---

## A Multi-Tenant Invoicing API, and Four Ways to Break It

The [`examples/saas-tenant-api/`](https://github.com/Yosefnoorani/Verlo/tree/main/examples/saas-tenant-api) directory contains a small invoicing API. Many customers (tenants) share one database with `projects` and `invoices` tables. Every query on those tables is scoped with `tenant = ctx.tenant`, including both sides of a join. Each database handler must receive a capability such as `cap invoices: Table<invoices>`, and the AI summary endpoint must hold `cap llm: LlmCap<0.02, 3000>`.

The working app compiles, and `verlo serve` serves its declared routes, such as `GET /projects` and `POST /invoices`. Next to it are four broken variants:

| Broken variant | Compiler error |
|---|---|
| `get_invoice` loses its tenant filter | `E430_TENANT_ISOLATION` |
| `list_invoices_handler` loses its table capability in a refactor | `E410_CAPABILITY_DENIED` |
| AI summary endpoint has a smaller budget than the helper it calls requires | `E410_CAPABILITY_DENIED` |
| AI summary endpoint calls the model with no budget | `E710_AI_BUDGET_REQUIRED` |

```bash
git clone https://github.com/Yosefnoorani/Verlo.git
cd Verlo
npm install
npm run build

node packages/cli/dist/main.js check examples/saas-tenant-api/app.verlo
node packages/cli/dist/main.js check examples/saas-tenant-api/broken/01-cross-tenant-leak.verlo
node packages/cli/dist/main.js serve examples/saas-tenant-api/app.verlo --port 3000 --db ./saas.db
```

The [example README](https://github.com/Yosefnoorani/Verlo/blob/main/examples/saas-tenant-api/README.md) includes every diagnostic and an honest comparison with TypeScript + Zod + ESLint. Those tools are a good choice if you're staying in TypeScript, especially with custom lint rules and database controls like Postgres row-level security. By default, though, none of them requires a tenant filter or a budget on a model call.

## How Verlo Relates to Blood

If you've seen [Blood](https://github.com/anomalyco/blood), it's an impressive general-purpose language with memory safety, native compilation, and typed effects. Verlo is narrower and complementary: a small backend/SaaS language whose compiler enforces tenant isolation, per-function capabilities, and budgets on model calls. Use Blood for general-purpose and systems work where native performance and memory safety matter; Verlo focuses on the business rules of agent-written backends. There's a [comparison table in the README](https://github.com/Yosefnoorani/Verlo#how-is-verlo-different-from-blood).

---

## What Verlo Looks Like

Models don't struggle with explicit, regular syntax. They struggle with implicit context, sprawling standard libraries, and silent side effects. Here is the actual `examples/05-break-secret.verlo` module from the repo:

```verlo
mod secrets

@intent "Demonstrate secret taint tracking catching a log leak"

@mode(mem=own, fx=io, conc=async)
fn leak(api_key: secret<str>, user: str) -> str
{
  log api_key
  ret user
}
```

Run `verlo check --json examples/05-break-secret.verlo`:

```json
{
  "status": "error",
  "diagnostics": [
    {
      "status": "error",
      "severity": "error",
      "fn": "leak",
      "instr": null,
      "code": "E420_SECRET_LEAK",
      "message": "secret value passed to log",
      "fix_hint": "Log a redacted identifier instead of the secret payload.",
      "line": 8,
      "col": 3,
      "fix": {
        "startLine": 8,
        "endLine": 8,
        "replacement": "  // fixed: secret is not logged"
      },
      "span": {
        "startLine": 8,
        "startCol": 3,
        "endLine": 8,
        "endCol": 14
      }
    }
  ]
}
```

No wall of text. No stack-trace archaeology. Just a typed diagnostic code (`E420_SECRET_LEAK`), an exact span, a concise `fix_hint`, and (when deterministic) an autofix patch.

And for math/pure compute, Verlo compiles directly to real WebAssembly (`00 61 73 6d`):

```verlo
mod numeric

@intent "Compute a taxed total and a fold checksum with real Wasm"

@mode(mem=own, fx=pure, conc=simd)
fn taxed(price: f64, rate: f64) -> f64
  @pre price >= 0.0
  @post result >= 0.0
{
  %0 = mul.f64 price rate
  %1 = add.f64 price %0
  ret %1
}
```

In the browser playground, clicking **Compile & run** on `taxed(10, 0.2)` compiles 554 bytes of genuine Wasm, instantiates it via `WebAssembly.instantiate`, and returns `12`.

---

## Five Design Pillars

### 1. Flat SSA With Real Static Verification
Every function declares `@mode(mem=..., fx=..., conc=...)` along with optional `@pre`/`@post` contracts, `@policy` retries/timeouts, `@durable`, and `@compat` schema transitions.

The verifier doesn't stop at syntax:
- **CFG / Dominator / SSA pass (`cfg.ts`):** Validates control flow, dominance, and `phi` predecessors (`E213_PHI_PREDS`).
- **Interval widening (`contracts.ts`):** Reasons about loops in `@pre`/`@post` checks without hanging.
- **26 diagnostic codes (`E100`–`E710`):** Maintained 1:1 across the verifier, `explain.ts`, `verlo explain <CODE|--list>`, and `spec/VERLO-SPEC.md`.

### 2. Object Capabilities, Taint, and Tenant Isolation
- Accessing a database table requires an explicit capability parameter: `cap charges: Table<charges>`.
- Calling an LLM requires a budgeted capability: `cap llm: LlmCap<0.02, 3000>`.
- Secret parameters (`secret<T>`) cannot leak into `log` (`E420_SECRET_LEAK`).
- Structured queries disallow raw SQL, check column names against declared tables, require tenant predicates (`tenant = ctx.tenant`), and detect DB queries inside loops (N+1).

### 3. A Deterministic Binary Format (`.vrb`) + Real Wasm
Compiling a module emits:
- **`.vrb` binary:** Magic header `\0verlo`, LEB128 encoding, per-function **SHA-256** hashes, and lossless encode/decode round-trip. That hash also powers incremental compilation caching.
- **`.wasm` binary:** Genuine WebAssembly (`00 61 73 6d`) executed identically in Node and the browser.

Three-way differential tests cross-check the interpreter, the Wasm emitter, and `.vrb` round-trips against each other.

### 4. Deterministic 10,000-Run Fault Simulation
Consider `examples/02-billing.verlo`:

```verlo
sim charge_crash {
  @runs(10000)
  @seed(42)
  @faults(timeout=0.05, crash=0.02, deadlock=0.03)
  target charge
  durable true
}
```

Running that simulation executes **10,000 seeded fault scenarios** (5% timeouts, 2% crashes, 3% deadlocks). With `@durable`, it completes in **2.311 ms** with **0 double-charges** (in the browser playground with seed 42: `10000 runs, 10000 charges, 0 double-charges, 182 recoveries in 2.30ms`).

And while stress-testing concurrent persistence under SQLite WAL, our fuzz/stress suite uncovered a *real* lost-update bug in `SqliteRuntimeHost.flush()`. Replacing naive writes with a diff-merge inside `BEGIN IMMEDIATE` fixed it so all 32 concurrent writes survive.

### 5. Human View for Code Review
Engineers shouldn't have to read raw SSA to approve an agent's PR. `verlo view` (and the **Human view** tab in the playground) projects any module into clean pseudocode plus a concise security audit listing:
- Module and function intents
- Required capabilities
- DB tables touched
- Secrets in scope
- Effects (e.g. `charge:db_write+durable`) and findings

---

## Built for LLM Token Budgets

Everything in `spec/` is engineered for constrained contexts:

- **`spec/VERLO-SPEC.md`:** **1,319** conservative tokens (under a strict ≤1,400 token budget), synced byte-for-byte with the playground.
- **`spec/llms.txt`:** Concise quick-reference entrypoint for agents.
- **`spec/verlo.gbnf`:** Grammar for constrained decoding (e.g. llama.cpp).
- **`examples/rosetta/`:** 9 cross-language modules + `dataset.jsonl` + **20 verified diagnostic-repair pairs** in `repairs.jsonl`.

The recommended agent loop is five lines:
1. Load `spec/llms.txt` and `spec/VERLO-SPEC.md`.
2. Constrain output with `spec/verlo.gbnf` if running locally.
3. Call `verlo_check`.
4. On error, call `verlo_fix`, then patch from `diagnostics[].fix_hint`.
5. Run `verlo_fmt`, then `verlo_sim` or `verlo_run`.

---

## One Zero-Dependency TypeScript Core, Four Runtimes

`packages/core` (`@verlo/core`) has **zero Node imports** and zero runtime dependencies. That lets the exact same compiler drive:

1. **CLI (`verlo`):** 15 commands — `check`, `fix`, `fmt`, `explain`, `lsp`, `build`, `run`, `serve`, `journal`, `sim`, `view`, `bench`, `compat`, `decode`, `hex`.
2. **MCP server (`verlo-mcp`):** 11 stdio tools — `verlo_spec`, `verlo_check`, `verlo_fix`, `verlo_fmt`, `verlo_inspect`, `verlo_compile`, `verlo_run`, `verlo_sim`, `verlo_build_and_run`, `verlo_simulate`, `verlo_human_view`.
3. **Stdio LSP server (`verlo lsp`):** Zero-dependency Language Server Protocol implementation with diagnostics, quickfix / Fix All, formatting, and hover.
4. **Browser Playground:** Vite + React app importing `@verlo/core` directly, executing Wasm and 10k-run fault sims completely client-side.

Drop-in MCP config:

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

---

## Measured Benchmarks (Honest Numbers)

Measured with `npm run bench` on Node 24 (`2026-12-24`):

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

Notice the honest caveat on `taxed`: for two floating-point ops, crossing the JS/Wasm boundary makes JS faster (0.006 µs vs 0.017 µs). On actual loops like `sum_to(1000)`, Wasm is **18.988×** faster than the interpreter.

Test status across the workspace: **144/144 passed** (`@verlo/core`: 86, `@verlo/cli`: 55, `@verlo/mcp`: 3).

---

## Current Limitations

Verlo v0.1 is an early project. It has no authentication or user roles: the host supplies the tenant, so put a real auth layer in front. The AI budget check verifies that a budget capability exists and is passed correctly; the reference runtime counts cost but doesn't measure real latency. The reference runtime also returns a stub response for model calls and doesn't validate model output against the declared schema fields. Verlo is a separate language, so using these checks means writing a backend service, or its sensitive parts, in Verlo and calling it over HTTP from your existing stack.

## Try It & Break It

- **Multi-tenant SaaS example:** https://github.com/Yosefnoorani/Verlo/tree/main/examples/saas-tenant-api
- **32-second demo:** https://github.com/Yosefnoorani/Verlo/blob/main/assets/verlo-demo.mp4
- **Live Playground:** [https://yosefnoorani.github.io/Verlo/](https://yosefnoorani.github.io/Verlo/)
- **Source & Release v0.1.0:** [https://github.com/Yosefnoorani/Verlo/releases/tag/v0.1.0](https://github.com/Yosefnoorani/Verlo/releases/tag/v0.1.0)
- **1,319-Token Spec:** [https://yosefnoorani.github.io/Verlo/VERLO-SPEC.md](https://yosefnoorani.github.io/Verlo/VERLO-SPEC.md)

Clone and run locally in 30 seconds:

```bash
git clone https://github.com/Yosefnoorani/Verlo.git
cd Verlo
npm install
npm test
npm run bench
npm run playground
```

If you're building AI coding agents, compiler toolchains, or sandboxed Wasm runtimes, I'd love your feedback on the capability model, diagnostic catalog, and what Verlo v0.2 should tackle next.
