# RFC: Verlo v2 — General-Purpose AI-Native Language with Compiler-Verified Approval Views

- **Status:** Draft RFC (v0.1 prototype implemented for Approval Views)
- **Author:** Yosef Noorani / Verlo Design
- **Date:** 2026-12-31
- **Applies to:** Verlo core language, IR, backends, CLI, and MCP toolchain

---

## 1. Premise, Goals, and Non-Goals

### Premise
AI agents now write and modify most code. Humans increasingly do not read the generated source line by line; they inspect what the program *appears* to do, test it, and hope nothing dangerous slipped in.

Most languages—even modern agent-friendly ones—still assume a human reads the code during review. Verlo v2 returns to its original thesis:

> **The human should not have to read the code. The compiler must derive a sound, human-readable Approval View of everything the program can do, the human approves that view, and the compiler guarantees the code can never exceed it.**

### Goals
1. **General-purpose:** Suitable for CLIs, servers, data pipelines, libraries, edge functions, and systems utilities—not restricted to backend SaaS APIs.
2. **Fast:** Predictable native and WebAssembly performance with zero GC pauses and fast compile times for tight agent edit-check-test loops.
3. **Secure by construction:** Explicit capability-based authority (no ambient I/O), taint-tracked secrets, typed failure modes, and compile-time resource/cost budgets.
4. **Approval-View workflow:** Every build derives a verified behavioral summary and semantic diff against a checked-in lockfile (`verlo.approved`). Any capability, data, network, or budget expansion fails compilation (`E900_EXCEEDS_APPROVED_VIEW`) until a human explicitly approves it.
5. **Agent-ergonomic:** Compact specification that fits in a small prompt budget, canonical formatting, machine-readable JSON diagnostics with safe auto-fixes, MCP integration, and an agent skill file.

### Non-Goals
- **Not a TypeScript wrapper or backend-only DSL:** v0.1's TypeScript runtime is a bootstrap prototype, not the target execution model.
- **Not optimized for hand-writing brevity over analyzability:** Syntax may evolve to be cleaner than raw SSA, but never at the cost of ambiguous control flow, implicit effects, or dynamic escape hatches.
- **No ambient authority, reflection, or `eval`:** Sound approval views require that every external effect be statically visible in the type and capability graph.
- **No speculative benchmark claims:** Performance targets are architectural; benchmarks will only be reported once measured on real backends.

---

## 2. The Approval-View Model

### 2.1 What the Human Sees and Approves
When a human runs `verlo review <file|dir>` (or inspects a PR check in CI), the compiler produces a structured, readable summary of the program's **maximum possible behavior**:

1. **Public Surface:** Exported functions, CLI entry points, and HTTP routes (method, path, handler, transitive effects).
2. **Data Access & Ownership:** Every table, file path prefix, or store read/written, the operations (`read`, `write`), and **whose data** can be touched (e.g., tenant-scoped `tenant = ctx.tenant` vs. global/unscoped).
3. **Outbound Network & External Systems:** Every allowed host/domain, protocol/connector, and whether secrets are permitted to leave to that host.
4. **Capabilities & Effects:** Generalized system authority (`fs`, `net`, `env`, `time`, `random`, `process`, `db`, `ai`) per function and per module.
5. **Secrets & Logging:** Which functions receive `secret<T>` values, where secrets are declassified (e.g., HMAC/signature verification), whether any secret can leave over the network, and which functions emit logs.
6. **Cost & Latency Budgets:** Per-call and per-route `ai.infer` max USD cost and timeout bounds (extensible in v2 to CPU fuel, memory caps, and external API rate budgets).
7. **Failure Modes & Guarantees:** Fallible `result<T, E>` return paths, `@pre`/`@post` contracts, `@durable` journaled steps, and retry/circuit-breaker policies.

### 2.2 Sound Derivation (Why the View Cannot Lie)
An approval view is only useful if the code cannot lie to it. Soundness comes from four language invariants:

- **No ambient authority:** Standard library operations that touch the outside world take an explicit capability parameter (`cap`). A function without a capability cannot perform the effect—not directly, not via a transitive callee, and not via a third-party package.
- **Closed effect propagation:** Every function's effect set is checked against its callees. Pure functions (`fx=pure`) cannot call effectful functions.
- **Taint lattice for secrets:** `secret<T>` propagates through assignments, branches (`phi`), string/JSON operations, and queries; it cannot be logged or sent to a host unless explicitly declassified or sent to a connector marked `allow_secrets true`.
- **No dynamic code loading or reflection:** The compiler sees the complete call graph of the module and its content-addressed dependencies.

Therefore, the derived Approval View is a **sound over-approximation** (upper bound) of runtime behavior.

### 2.3 The Approved Lockfile (`verlo.approved`)
Running `verlo review --approve <file|dir>` writes a deterministic JSON lockfile (`verlo.approved`) checked into version control alongside the code:

```json
{
  "version": 1,
  "format": "verlo-approval-view",
  "approvedAt": "2026-12-31T20:00:00.000Z",
  "modules": {
    "app.verlo": { "...derived ApprovalView..." }
  }
}
```

### 2.4 Enforcement in Compile and CI
- `verlo check` automatically loads `verlo.approved` (when present alongside the target or passed via `--approved <path>`) and compares the newly derived view against the approved view.
- **Narrowing is safe:** Removing a table write, dropping an outbound host, or lowering an AI cost cap passes `verlo check` (and is displayed as `[-]` in `verlo review`).
- **Widening is a hard error (`E900_EXCEEDS_APPROVED_VIEW`):** Any expansion of authority fails compilation and CI with a semantic diff:
  - *"this version can now also write to table 'payments'"*
  - *"table 'invoices' is no longer tenant-scoped"*
  - *"new outbound host: 'api.x.com'"*
  - *"max AI cost in 'summarize_invoice' rose from $0.02 to $0.05"*
  - *"new public route: POST /admin/export"*
- The agent cannot silently bypass `verlo.approved` in CI: PR review rules (e.g., `CODEOWNERS` on `verlo.approved`) ensure a human approves every diff to the lockfile.

---

## 3. Language Core for General-Purpose Computing

### 3.1 Type System
- **Primitives:** `i64`, `u64`, `f64`, `bool`, `str`, `bytes`, `unit`.
- **Algebraic Data Types:** Nominal `struct` records, tagged `enum` sum types with exhaustive `match`, and parametric generics (`vec<T>`, `map<K, V>`, `option<T>`, `result<T, E>`).
- **Ranged & Refinement Types:** Unify v0.1's `@pre`/`@post` interval contracts into first-class types—e.g. `i64[0..100]`, `f64[> 0.0]`, `str[len > 0]`. The compiler verifies bounds statically using interval/range analysis and inserts checked casts only at untrusted boundaries (CLI args, HTTP inputs, file/network deserialization).
- **Information-Flow Types:** `secret<T>` remains a built-in taint wrapper across all types, preventing accidental logging or unapproved network exfiltration.

### 3.2 Generalized Capabilities and Effects
v0.1's `Table<T>`, `LlmCap<cost, ms>`, and `Domain` capabilities generalize into a single capability mechanism covering all host interactions:

| Capability | Example Type | What the Approval View Shows |
|---|---|---|
| Filesystem | `FsRead<"/etc/app">`, `FsWrite<"/var/data">` | Exact path prefixes read/written |
| Network | `NetOut<"api.stripe.com:443">`, `NetListen<8080>` | Outbound hosts/ports, listening ports, secret allowance |
| Environment | `EnvRead<"DATABASE_URL">` | Exact env var names read |
| Time / Random | `Clock`, `Random` | Nondeterminism sources (enables deterministic `sim` replay) |
| Subprocess | `Process<"/usr/bin/ffmpeg">` | Allowed executables spawned |
| Database | `DbRead<T, scope=tenant>`, `DbWrite<T, scope=tenant>` | Tables, read/write ops, tenant vs. global scoping |
| AI / Budgets | `LlmCap<max_usd, timeout_ms>`, `BudgetCap<unit, limit>` | Hard cost & latency ceilings |

Capabilities are passed down from `main` or a route/task entry point. Sub-capabilities can be attenuated (narrowed) before passing to callees, never forged.

### 3.3 Memory Model: Tradeoffs and Recommendation
Three models were evaluated:

1. **Tracing Garbage Collector (Go / TypeScript / Java):**
   - *Pros:* Easiest for agents to emit; cyclic structures work freely.
   - *Cons:* Pause-time unpredictability, larger runtime footprint in WASM/native binaries, poor C/WASI FFI ergonomics, harder to bound memory usage statically.
2. **Full Rust-Style Borrow Checker with Explicit Lifetimes:**
   - *Pros:* Zero-cost abstractions, maximal control.
   - *Cons:* Lifetime annotations (`'a`, `'b: 'a`) cause high repair-loop churn for AI agents and bloat the language spec.
3. **Recommended — Affine Ownership + Scoped Arenas without Explicit Lifetimes:**
   - Builds directly on v0.1's `@mode(mem=own|arena|raw)` concept:
     - **Single-owner move semantics (`mem=own`):** Values have one owner and are freed deterministically at scope exit.
     - **Second-class lexical borrows:** Functions can borrow parameters (`borrow x: T` / `mut x: T`) without lifetime parameters; borrows cannot be stored inside structs or returned across escaping scopes. When data must be kept, the code moves or clones explicitly.
     - **Scoped arenas (`mem=arena`):** Request handlers, parsers, and graph/tree workloads allocate inside a lexical/task arena and free everything in O(1) when the arena exits—eliminating cyclic-graph pain without a global GC.
     - **Explicit `rc<T>` / `arc<T>`:** Opt-in reference counting for shared immutable data across tasks.
     - **`mem=raw`:** Restricted to capability-gated FFI/unsafe blocks (explicitly surfaced in the Approval View as `unsafe_ffi`).
   - *Why this wins:* Predictable native & WASM performance, zero GC pauses, small spec, and low agent friction.

### 3.4 Error Handling
- No untyped exceptions and no silent panics on recoverable failures.
- Fallible operations return `result<T, E>` with structured error enums and `try` / `?` propagation.
- Every unhandled error variant at a public entry point appears in the Approval View's **Failure Modes** section.

### 3.5 Concurrency
- **Structured concurrency:** Async tasks live inside a lexical `scope` (nursery); a parent scope cannot exit until all child tasks finish or are cancelled.
- **Typed channels & cancellation:** Tasks communicate via bounded typed channels; timeouts and cancellation propagate downward.
- **Capability-checked tasks:** Spawning a task explicitly passes the subset of capabilities that task may use.
- **Deterministic simulation:** Because `Clock`, `Random`, `Net`, and `Db` are capabilities, `verlo sim` can swap them for deterministic fault-injecting fakes across any general-purpose program—not just durable handlers.

### 3.6 Modules and Capability-Verified Content-Addressed Packages
- Every compiled function already carries a SHA-256 hash in `.vrb`. v2 extends this to whole-package content addressing (`pkg@sha256:...`).
- **Package capability ceilings:** A manifest declares the maximum capabilities each dependency is granted:
  - `json_parser@sha256:... { caps = [] }` (guaranteed pure—cannot read env vars, files, or network)
  - `stripe_sdk@sha256:... { caps = [NetOut<"api.stripe.com">] }`
- If a compromised dependency update attempts to add `EnvRead` or `NetOut<"evil.example">`, compilation fails with `E900_EXCEEDS_APPROVED_VIEW` before a single line executes.

---

## 4. Performance Strategy

### Current Reality (v0.1)
Today, Verlo runs on a TypeScript interpreter/runtime in Node and the browser. Only pure numeric/loop/recursive functions compile to WebAssembly. This is fine for proving semantics, not for production speed.

### Target Pipeline
```
.verlo source
   │  (parse + type/effect/cap/taint/refinement verify + approval view)
   ▼
Typed SSA IR (.vrb)
   ├──▶ Phase 1: Full WebAssembly + WASI Preview 2 backend
   └──▶ Phase 2: Native backend via Cranelift (optional LLVM -O3 later)
```

### Why WASM First, Cranelift Second
1. **WASM + WASI Preview 2 first (v0.2–v0.3):**
   - Extends the existing `packages/core/src/wasm.ts` emitter from numeric-only to the full typed IR (structs, enums, strings, slices, arena allocator in linear memory, WASI capability imports).
   - Runs everywhere: server (Wasmtime/Node), edge workers, and the browser Playground.
   - WASI's capability-based import model maps 1:1 to Verlo's Approval View.
   - Eliminates the TypeScript interpreter bottleneck across all general-purpose code.
2. **Native via Cranelift second (v0.4–v1.0):**
   - Cranelift compiles SSA IR to fast x86_64/arm64 machine code with very low compile latency—critical when AI agents run `verlo check && verlo test` dozens of times per minute.
   - Shares the same Rust/Wasmtime ecosystem as WASI.
   - Avoids maintaining a fragile C transpiler (UB pitfalls, slow C compiler invocations) and avoids blocking v1 on LLVM's heavy build/compile-time footprint. LLVM can be added later as an optional `--release` backend if peak `-O3` throughput is needed.

---

## 5. Preserving Existing v0.1 Guarantees as Standard Capabilities

Verlo v0.1's signature checks are **not discarded**—they become standard library capability/policy instances built on the general v2 mechanism:

| v0.1 Built-in Check | v2 Generalization |
|---|---|
| `E430_TENANT_ISOLATION` | `DbCap<Table, Scope=Tenant>` policy using refinement/scope predicates on query builders |
| `E410_CAPABILITY_DENIED` | General capability type checking across `fs`, `net`, `env`, `db`, `ai`, `proc` |
| `E420_SECRET_LEAK` | General `secret<T>` information-flow taint lattice with explicit declassifiers |
| `E710_AI_BUDGET_REQUIRED` | General `BudgetCap<USD, Ms>` resource-accounting capability with runtime enforcement |
| `E510_DB_N_PLUS_ONE` | Loop-effect static lint generalized to any I/O capability inside unbounded loops |

Backend/SaaS apps remain a first-class strength of Verlo—now powered by the same general machinery that secures CLIs, data tools, and distributed services.

---

## 6. Agent Ergonomics

- **Compact spec + GBNF:** Keep `spec/VERLO-SPEC.md` concise enough to fit comfortably in an agent prompt alongside task context, paired with `verlo.gbnf` for constrained decoding.
- **Structured JSON diagnostics & `verlo fix`:** Every error (including `E900_EXCEEDS_APPROVED_VIEW`) emits stable JSON with spans and actionable hints.
- **MCP server:** Expose `verlo_check`, `verlo_review`, `verlo_fix`, `verlo_fmt`, `verlo_compile`, `verlo_run`, and `verlo_sim` so agents can query the Approval View directly and present semantic diffs to the user.
- **Agent skill file:** Ship a first-class `SKILL.md` teaching Claude Code, Cursor, and OpenCode how to write idiomatic Verlo, resolve diagnostics, and surface Approval View diffs for human sign-off.

---

## 7. Honest Comparison: Verlo vs. Blood, Rust, and TypeScript

| Dimension | Verlo (v0.1 today → v2 target) | Blood (Anomaly / OpenCode) | Rust | TypeScript |
|---|---|---|---|---|
| **Primary workflow** | **Humans approve compiler-verified behavioral views & semantic diffs; agents write code** | Agent-first general systems language; humans/agents read & review code | Human-authored systems programming | Human/agent web & backend apps |
| **Maturity (today)** | Early v0.1 prototype (TS runtime, partial WASM, 144+ tests) | Much more mature: self-hosted compiler, native+WASM, ecosystem, agent skill | Production-standard | Production-standard |
| **Execution speed** | v0.1: slow (TS runtime; numeric WASM only). v2: full WASM + Cranelift native | Fast (native + WASM) | Fast (LLVM native) | JIT (V8), GC pauses |
| **Memory model** | v2: affine ownership + scoped arenas, no explicit lifetimes | Ownership without lifetimes | Borrow checker with explicit lifetimes | Tracing GC |
| **Effects & capabilities** | Explicit capability values; no ambient authority; sound module/package ceilings | `needs` / `fails` effect system | No built-in effect/capability system | None (ambient authority) |
| **Approval View & lockfile** | **Core feature** (`verlo review`, `verlo.approved`, `E900` semantic diff) | Not a built-in lockfile/view workflow | Not built-in | Not built-in |
| **Domain guarantees** | Tenant isolation, secret taint, AI cost/latency budgets (std caps in v2) | General systems/ranged types; no built-in tenant/LLM budget model | Library-level | Library-level |

Blood is a serious, mature general-purpose systems language with an impressive compiler. Verlo's differentiation is **not** "being a smaller backend-only helper to Blood"—it is betting on a fundamentally different review loop: **verified behavioral approval views instead of line-by-line code review**, backed by strict capability confinement and package capability ceilings.

---

## 8. Migration from v0.1

- **IR continuity:** The flat-SSA `.vrb` format remains the canonical intermediate representation. Any ergonomic surface syntax added in v2 lowers directly into the same SSA IR.
- **Additive Approval Views:** `verlo review` and `verlo.approved` work on v0.1 `.verlo` files today without breaking existing modules—when no `verlo.approved` file is present, `verlo check` behaves identically to v0.1.
- **Automated migration:** When v2 introduces general capability types or surface syntax updates, `verlo migrate` will mechanically rewrite v0.1 files and regenerate `verlo.approved` for human review.

---

## 9. Phased Roadmap

| Phase | Scope | Status | Exit Criteria |
|---|---|---|---|
| **Phase 0: Approval View Prototype** | `verlo review`, `verlo review --approve`, `verlo.approved`, `E900_EXCEEDS_APPROVED_VIEW` in `verlo check`, MCP `verlo_review`, example & tests on v0.1 compiler | **Implemented (prototype)** | `verlo review` derives sound view from v0.1 AST; `verlo check` fails with `E900` and semantic diff on widening; all tests pass |
| **Phase 1: General Capabilities & Full WASM** | Generalized `fs`/`net`/`env`/`time`/`random`/`proc` caps; typed SSA IR; full WASM + WASI Preview 2 backend replacing TS runtime for execution | Conceptual / Next | Non-trivial CLI + HTTP server + data pipeline run natively on Wasmtime with zero TS runtime; Approval View covers all generalized caps |
| **Phase 2: General-Purpose Core** | Affine ownership + scoped arenas (no lifetimes), `struct`/`enum`/generics, ranged/refinement types, `result<T, E>` error exhaustiveness, structured concurrency | Conceptual | Memory-safe arena/ownership checker passes fuzz & soundness suite; deterministic `sim` works on general async programs |
| **Phase 3: Native Backend & Package Security** | Cranelift native backend (x86_64/arm64), content-addressed packages with capability ceilings, first-class agent `SKILL.md`, VS Code extension | Conceptual | Single-binary native builds; supply-chain test proves unapproved dependency capability fails with `E900`; reproducible benchmarks published |
| **Phase 4: Production Hardening** | Real Postgres/JWT/HTTP/AI-budget stdlib modules, optional LLVM release backend, self-hosting evaluation, v1.0 stability | Conceptual | Production pilot apps running on native/WASM binaries with CI-enforced `verlo.approved` |

---

## 10. Open Decisions for Review

1. **Surface syntax vs. flat SSA:** Should v2 keep flat SSA as the only user-facing syntax (best for GBNF/agent determinism), or add a minimal structured surface syntax that formats canonically and lowers to flat SSA?
2. **Compiler implementation language for v2:** Move the v2 compiler core to Rust (natural fit for Cranelift + Wasmtime + native CLI distribution) while keeping a WASM build for the browser Playground, or stay in TypeScript through Phase 1 (WASM backend) before rewriting?
3. **CI default for missing `verlo.approved`:** Should `verlo check` stay opt-in (enforce when `verlo.approved` exists, plus a `--require-approved` flag for CI), or require `verlo.approved` by default in project mode?
