---
title: "Why I Built Verlo: A 1,319-Token Programming Language That Verifies What the Model Wrote"
published: false
description: "Inside Verlo v0.1.0 — a flat-SSA language with capabilities, secret taint tracking, deterministic .vrb binaries, real WebAssembly, a 10k-run fault simulator, and a zero-dependency TypeScript core that runs in CLI, MCP, LSP, and the browser."
tags: ai, compilers, wasm, typescript
cover_image: https://raw.githubusercontent.com/Yosefnoorani/Verlo/main/assets/social-preview.png
canonical_url: https://github.com/Yosefnoorani/Verlo
---

LLMs already write working code remarkably fast. The hard problem in 2026 isn't *getting* a function out of a model — it's **knowing what that function is allowed to do** before it hits production.

When an agent emits general-purpose TypeScript or Python, critical engineering invariants get pushed outside the compiler:

- Did it log an API key or PII?
- Did it forget a `tenant = ctx.tenant` predicate?
- Did it put a database query inside a loop?
- Did it declare a cost/token cap before calling another model?
- Does a billing path double-charge when the process crashes mid-flight?

We usually patch those gaps with longer system prompts, brittle regexes, and exhausted human code reviewers.

**[Verlo v0.1.0](https://github.com/Yosefnoorani/Verlo)** (MIT) is my open-source experiment in flipping that equation: give the model a small, flat-SSA target language whose compiler *is* the guardrail — and return machine-readable JSON diagnostics so the model can repair itself in one hop.

> **Try it right now (no install):** [yosefnoorani.github.io/Verlo](https://yosefnoorani.github.io/Verlo/) — the entire compiler, verifier, Wasm emitter, and 10,000-run fault simulator run live in your browser.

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

Test status across the workspace: **128/128 passed** (`@verlo/core`: 86, `@verlo/cli`: 39, `@verlo/mcp`: 3), clean green GitHub Actions CI on Node 22.

---

## Try It & Break It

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
