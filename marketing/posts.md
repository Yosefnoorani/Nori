> Superseded by [Verlo launch copy — 2027](launch-2027.md). This archived file uses Verlo's earlier positioning; use the 2027 copy for new posts.

# Verlo v0.1.0 — Final Launch Posts

All links verified HTTP 200 on 2026-12-26:
- **Repo:** https://github.com/Yosefnoorani/Verlo
- **Live Playground:** https://yosefnoorani.github.io/Verlo/
- **Spec (1,319 tokens):** https://yosefnoorani.github.io/Verlo/VERLO-SPEC.md
- **Release v0.1.0:** https://github.com/Yosefnoorani/Verlo/releases/tag/v0.1.0
- **Media:** `assets/social-preview.png` (1280×640), `assets/verlo-demo.mp4` (1280×720 H.264, 32s), `assets/verlo-demo.gif` (960×540, 3.6 MB)---

## 1. Show HN

**Title:** Show HN: Verlo – a backend language that checks what AI agents wrote

**Body:**

An AI agent is asked to simplify an invoice lookup. It drops one condition: the filter that limits the query to the current tenant. The query is still valid, the types still line up, and now any customer who knows an invoice id can read another customer's invoice. The same kind of edit can drop a handler's permission to access a table or add a model call with no budget. I built **Verlo** so that mistakes like these fail at compile time.

Verlo is a small programming language (MIT) for LLMs to write backend and SaaS code. This is the real output for that invoice lookup:

```diff
 query get_invoice(id: str) -> invoices {
-  select id, tenant, project, amount, status from invoices where id = $id and tenant = ctx.tenant
+  select id, tenant, project, amount, status from invoices where id = $id
 }
```

```text
examples/saas-tenant-api/broken/01-cross-tenant-leak.verlo:35:1: error[E430_TENANT_ISOLATION]: tenant-scoped table 'invoices' queried without tenant=ctx.tenant
   |
35 | query get_invoice(id: str) -> invoices {
   | ^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^
   = hint: Add `and tenant = ctx.tenant` to the query where clause.
```

The [saas-tenant-api example](https://github.com/Yosefnoorani/Verlo/tree/main/examples/saas-tenant-api) is a multi-tenant invoicing API with four broken variants, each rejected by the compiler:
- Missing tenant filter: `E430_TENANT_ISOLATION`
- Handler lost its table capability after a refactor: `E410_CAPABILITY_DENIED`
- AI summary endpoint given a smaller budget than its helper requires: `E410_CAPABILITY_DENIED`
- Model call with no budget at all: `E710_AI_BUDGET_REQUIRED`

The [32-second demo](https://github.com/Yosefnoorani/Verlo/blob/main/assets/verlo-demo.mp4) shows the compiler rejecting the missing tenant filter and accepting the code after `verlo fix`.

If you've seen [Blood](https://github.com/anomalyco/blood), it's an impressive general-purpose language with memory safety, native compilation, and typed effects. Verlo is narrower and complementary: a small backend/SaaS language whose compiler enforces tenant isolation, per-function capabilities, and budgets on model calls.

Why build a separate target language? Because when an agent writes general-purpose TypeScript or Python, most of these checks end up as ad-hoc prompts or post-hoc linters. In Verlo the model writes flat SSA (`.verlo`), and a zero-dependency TypeScript core parses, verifies, hashes, simulates, and compiles it. The whole spec is **1,319** conservative tokens (≤1,400 budget), so an agent can have all of it in context.

The verifier also covers:
- `secret<T>` taint tracking: secrets can't flow into logs (`E420_SECRET_LEAK`)
- Structured queries (no raw SQL), unknown-column checks, and N+1 detection (`E510_DB_N_PLUS_ONE`)
- Flat SSA with CFG/dominator verification, `phi` predecessor checks (`E213_PHI_PREDS`), and loop interval widening
- Explicit `@mode(mem=..., fx=..., conc=...)`, `@pre`/`@post`, `@policy`, `@durable`, and `@compat`
- Lossless `.vrb` binary format (magic `\0verlo`, LEB128, per-function SHA-256) and real Wasm (`00 61 73 6d`) for numeric code
- JSON diagnostics with `fix_hint` (and deterministic autofixes where safe) across 26 `E100`–`E710` codes

The same `@verlo/core` package runs in the CLI (`verlo`), a stdio MCP server (`verlo-mcp`, 11 tools), a zero-dependency stdio LSP server (`verlo lsp`), and the browser playground. `verlo serve` serves the routes declared in the module.

Measured benchmarks (`npm run bench`, Node 24):
- Cold compile median (`01-numeric.verlo`): **0.277 ms** (min 0.190 ms)
- Whole-file incremental cache hit: **0.001 ms**
- 20-fn partial edit incremental: **0.172 ms** vs 0.833 ms cold (**4.852×**)
- 50-fn partial edit incremental: **0.231 ms** vs 1.754 ms cold (**7.606×**)
- Wasm `sum_to(1000)` loop: **27.746 µs** vs 526.857 µs interpreter (**18.988×**)
- 10,000-run durable fault simulator: **2.311 ms**, **0** double-charges
- Test suite: **144/144** passing (`@verlo/core`: 86, `@verlo/cli`: 55, `@verlo/mcp`: 3)

Verlo v0.1 is an early project. It has no authentication or user roles: the host supplies the tenant, so put a real auth layer in front. The AI budget check verifies that a budget capability exists and is passed correctly; the reference runtime counts cost but doesn't measure real latency.

Playground: https://yosefnoorani.github.io/Verlo/
Repo: https://github.com/Yosefnoorani/Verlo
Example: https://github.com/Yosefnoorani/Verlo/tree/main/examples/saas-tenant-api
Spec: https://yosefnoorani.github.io/Verlo/VERLO-SPEC.md
Release: https://github.com/Yosefnoorani/Verlo/releases/tag/v0.1.0

Happy to hear where the capability model, diagnostic set, or SSA design is too strict or too loose.

**First comment (technical notes):**

A few honest notes on trade-offs and current scope in v0.1.0:

1. **Wasm vs JS baseline on tiny kernels:** For the trivial `taxed(10, 0.2)` call (200k iterations), instantiated Wasm averages **0.017 µs/call** vs **0.006 µs/call** in JS because crossing the JS/Wasm boundary dominates two floating-point ops. Wasm pulls ahead once work stays inside the module (`sum_to(1000)` is **18.988×** faster than the interpreter).
2. **Where the verifier helped catch a real runtime bug:** While adding WAL stress tests under concurrent `SqliteRuntimeHost.flush()` calls, we hit a genuine lost-update bug. Flushing now does a diff-merge inside `BEGIN IMMEDIATE` and preserves all 32 concurrent writes.
3. **Human readability:** Humans shouldn't have to read raw SSA to review changes, so `verlo view` (and the **Human view** tab in the playground) renders pseudocode alongside a capability/effect/secret security audit.
4. **Constrained decoding & repair:** `spec/verlo.gbnf` targets llama.cpp-style constrained decoding, `examples/rosetta/` has 9 cross-language modules, and `examples/rosetta/repairs.jsonl` has 20 verified broken→fixed diagnostic pairs.
5. **Autofix scope:** `verlo fix` repairs three of the four broken variants in the example. It deliberately leaves the too-small AI budget unchanged, because choosing the right budget is the developer's decision.
6. **Known limitation:** Verlo v0.1 is a small toolchain rather than a general-purpose ecosystem language. It's built to test the verifier-loop hypothesis for agentic backends.

---

## 2. X Thread (7 tweets — each strictly ≤280 chars)

> Attach `assets/verlo-demo.mp4` (32s: missing tenant check → `E430_TENANT_ISOLATION` → fix → pass) to Tweet #1. Character counts treat each URL as 23 characters, as X does.

### Tweet 1/7 (237 chars)
```text
An AI agent refactors an invoice lookup and drops its tenant filter. The code still looks fine, but now one customer can read another customer's invoices.

Meet Verlo v0.1, a small language whose compiler stops this before the code runs.
```

### Tweet 2/7 (232 chars)
```text
Verlo's actual compiler output:

error[E430_TENANT_ISOLATION]: tenant-scoped table 'invoices' queried without tenant=ctx.tenant

Hint: Add `and tenant = ctx.tenant` to the query where clause.

32-second demo: https://github.com/Yosefnoorani/Verlo/blob/main/assets/verlo-demo.mp4
```

### Tweet 3/7 (222 chars)
```text
The same compiler also catches a dropped table capability (E410_CAPABILITY_DENIED) and an AI call with no budget (E710_AI_BUDGET_REQUIRED). Secrets in logs are E420_SECRET_LEAK; queries inside loops are E510_DB_N_PLUS_ONE.
```

### Tweet 4/7 (185 chars)
```text
Try the full multi-tenant invoicing API, plus four broken variants the compiler rejects. verlo serve exposes its routes, and each tenant only sees its own rows.

https://github.com/Yosefnoorani/Verlo/tree/main/examples/saas-tenant-api
```

### Tweet 5/7 (222 chars)
```text
If you've seen Blood, it's an impressive general-purpose language with memory safety and native compilation. Verlo is narrower: a backend language for AI agents, with business-level checks built in. https://github.com/anomalyco/blood
```

### Tweet 6/7 (200 chars)
```text
Models write flat SSA. The whole spec is 1,319 tokens, and diagnostics come back as JSON with fix_hint, through the CLI or MCP.

Playground: https://yosefnoorani.github.io/Verlo/
Repo (MIT): https://github.com/Yosefnoorani/Verlo
```

### Tweet 7/7 (229 chars)
```text
Verlo is early. It has no authentication yet (put your own auth layer in front), and AI budget checks verify declared capabilities; the runtime counts cost but doesn't measure real latency. Feedback on the design is very welcome.
```

---

## 3. Reddit (3 tailored posts)

### 3A. `r/ProgrammingLanguages`

**Title:** Verlo v0.1: a flat-SSA language where tenant isolation, capabilities, and LLM budgets are compiler errors

When an LLM rewrites a module, the mistakes that worry me most are the ones that type-check: a dropped tenant filter, a handler that no longer declares the capability it needs, a model call without a budget. I wanted to know what a language looks like if those mistakes are simply rejected by the compiler.

Here is Verlo's actual output when an invoice query loses its tenant filter:

```text
examples/saas-tenant-api/broken/01-cross-tenant-leak.verlo:35:1: error[E430_TENANT_ISOLATION]: tenant-scoped table 'invoices' queried without tenant=ctx.tenant
   |
35 | query get_invoice(id: str) -> invoices {
   | ^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^
   = hint: Add `and tenant = ctx.tenant` to the query where clause.
```

The [saas-tenant-api example](https://github.com/Yosefnoorani/Verlo/tree/main/examples/saas-tenant-api) contains the working multi-tenant API and four rejected variants (tenant leak, dropped table capability, AI budget too small, and no AI budget). The [32-second demo](https://github.com/Yosefnoorani/Verlo/blob/main/assets/verlo-demo.mp4) shows the reject → fix → pass cycle.

If you've seen [Blood](https://github.com/anomalyco/blood), it's an impressive general-purpose language with memory safety, native compilation, and typed effects. Verlo is narrower and complementary: a small backend/SaaS language whose compiler enforces tenant isolation, per-function capabilities, and budgets on model calls.

Verlo v0.1 is my concrete experiment. Models write flat SSA (`.verlo`); a zero-dependency TypeScript core runs static verification, emits a deterministic binary (`.vrb`) with per-function SHA-256 hashes, compiles numeric code to real WebAssembly, and renders a human-readable pseudocode + security audit view.

Design choices I'd love PL feedback on:
- **Flat SSA + explicit modes:** Functions declare `@mode(mem=..., fx=..., conc=...)`. A `fx=pure` function can't perform network or DB I/O. We run CFG/dominator/SSA validation (including `phi` predecessor checks via `E213_PHI_PREDS`) and loop interval widening in the contract checker (`@pre`/`@post`).
- **Object capabilities + taint:** Database access requires an explicit `cap charges: Table<charges>`, LLM calls require `LlmCap<cost, ms>`, and values typed `secret<T>` can't flow into `log` (`E420_SECRET_LEAK`).
- **Structured queries, no raw SQL:** Queries reference declared schemas/tables with typed tenant predicates (`tenant = ctx.tenant`). The verifier checks unknown columns and flags DB queries inside loops (N+1).
- **Deterministic binary IR (`.vrb`):** Magic `\0verlo`, LEB128 encoding, per-function SHA-256 hashes, lossless encode/decode round-trip (0.334 ms median).
- **Human audit projection:** Since humans review rather than type SSA, `verlo view` emits pseudocode plus a summary of intents, capabilities, DB tables, secrets, and effects.
- **Durability as a checked simulation:** `@durable` modules can include a `sim` block with fault rates (timeout, crash, deadlock). On `02-billing.verlo`, 10,000 simulated runs execute in **2.311 ms** with **0** double-charges.

Verlo v0.1 is an early project. It has no authentication or user roles: the host supplies the tenant, so put a real auth layer in front. The AI budget check verifies that a budget capability exists and is passed correctly; the reference runtime counts cost but doesn't measure real latency.

Current scope: 26 emitted diagnostic codes (`E100`–`E710`) with 1:1 coverage across the verifier, `verlo explain`, and the spec; **144/144** tests passing; **0.277 ms** cold compile; **18.988×** Wasm speedup on `sum_to(1000)` vs the interpreter; MIT license.

- Live browser playground (try the **Break: secret leak** and **Break: tenant / N+1** presets): https://yosefnoorani.github.io/Verlo/
- Repo: https://github.com/Yosefnoorani/Verlo
- Spec (1,319 tokens): https://yosefnoorani.github.io/Verlo/VERLO-SPEC.md

I'm especially interested in critiques of the effect/capability split, our interval widening approach for `@pre`/`@post`, and whether flat SSA is actually better than ANF or a small expression IR for model generation.

---

### 3B. `r/LocalLLaMA`

> Note for posting: check the current community rules before publishing. A previous post here was removed because the account needed at least 5 karma within this community, and the community restricts AI-written content.

**Title:** I compressed a whole programming language spec to 1,319 tokens (+ GBNF grammar + 20 verified repair pairs) so local models can emit checked backend code

A local coding model can produce a perfectly formatted backend endpoint that still leaks data between tenants, loses a permission check during a refactor, or calls another model without any cost budget. Fixing that by stuffing more rules and documentation into the prompt eats the context window.

I built **Verlo v0.1** so that these rules are enforced by the compiler instead. Here is its real output for a query that lost its tenant filter:

```text
examples/saas-tenant-api/broken/01-cross-tenant-leak.verlo:35:1: error[E430_TENANT_ISOLATION]: tenant-scoped table 'invoices' queried without tenant=ctx.tenant
   |
35 | query get_invoice(id: str) -> invoices {
   | ^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^
   = hint: Add `and tenant = ctx.tenant` to the query where clause.
```

You can run this yourself with the [multi-tenant invoicing API example](https://github.com/Yosefnoorani/Verlo/tree/main/examples/saas-tenant-api), which includes four broken variants: cross-tenant leak, dropped table capability, AI budget too small, and an AI call with no budget. The [32-second demo](https://github.com/Yosefnoorani/Verlo/blob/main/assets/verlo-demo.mp4) shows the error, the automatic fix, and the passing check.

If you've seen [Blood](https://github.com/anomalyco/blood), it's an impressive general-purpose language with memory safety, native compilation, and typed effects. Verlo is narrower and complementary: a small backend/SaaS language whose compiler enforces tenant isolation, per-function capabilities, and budgets on model calls.

The generation and self-repair loop:
1. **1,319-token spec (`≤1,400` budget):** The language specification lives in `spec/VERLO-SPEC.md`, alongside `spec/llms.txt`. You can drop it straight into a system prompt.
2. **GBNF grammar for constrained decoding:** `spec/verlo.gbnf` ships in the repo for grammar-constrained sampling (e.g., llama.cpp).
3. **Structured JSON diagnostics with `fix_hint`:** When a model gets something wrong (e.g. logging a `secret<str>`, missing a DB capability, querying in a loop), `verlo check --json` outputs `{ status, severity, fn, code, message, fix_hint, line, col, fix, span }` across 26 diagnostic codes.
4. **Deterministic autofix + repair dataset:** `verlo fix` handles safe automated patches, and `examples/rosetta/repairs.jsonl` gives **20 verified broken→fixed pairs**, plus 9 Rosetta translation modules in `examples/rosetta/` for few-shot prompting or fine-tuning.
5. **Fast feedback loop:** Cold compile median is **0.277 ms**, 50-fn incremental edits hit **0.231 ms** (**7.606×** faster), and the 10,000-run durable crash simulator finishes in **2.311 ms** with **0** double-charges.
6. **Ready for agents via MCP:** Ships a stdio MCP server (`verlo-mcp`) with 11 tools (`verlo_spec`, `verlo_check`, `verlo_fix`, `verlo_fmt`, `verlo_inspect`, `verlo_compile`, `verlo_run`, `verlo_sim`, `verlo_build_and_run`, `verlo_simulate`, `verlo_human_view`).

Verlo v0.1 is an early project. It has no authentication or user roles: the host supplies the tenant, so put a real auth layer in front. The AI budget check verifies that a budget capability exists and is passed correctly; the reference runtime counts cost but doesn't measure real latency.

Everything runs in Node or right in the browser (real WebAssembly, no backend):
- Playground: https://yosefnoorani.github.io/Verlo/
- Spec: https://yosefnoorani.github.io/Verlo/VERLO-SPEC.md
- Repo (MIT, 144/144 tests): https://github.com/Yosefnoorani/Verlo

If anyone benchmarks smaller local models (Qwen/Llama/Gemma) against the spec + GBNF + repair loop, I'd love to see the pass@1 and pass@repair numbers.

---

### 3C. `r/typescript`

> Note for posting: check the current community rules before publishing; this community restricts AI-written content.

**Title:** Verlo v0.1: a zero-dependency TypeScript compiler that catches tenant leaks and unbounded AI calls in LLM-written backends

Type-checking an AI agent's TypeScript won't tell you that it removed `WHERE tenant = ...` from a query, dropped an authorization check in a refactor, or added a model call with no budget. I wanted those to be compiler errors, so I built and open-sourced **Verlo v0.1** (MIT): an AI-native language for backend code whose entire toolchain lives in a single zero-dependency TypeScript package (`@verlo/core`).

This is the actual diagnostic when the tenant filter is missing:

```text
examples/saas-tenant-api/broken/01-cross-tenant-leak.verlo:35:1: error[E430_TENANT_ISOLATION]: tenant-scoped table 'invoices' queried without tenant=ctx.tenant
   |
35 | query get_invoice(id: str) -> invoices {
   | ^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^
   = hint: Add `and tenant = ctx.tenant` to the query where clause.
```

The [saas-tenant-api example](https://github.com/Yosefnoorani/Verlo/tree/main/examples/saas-tenant-api) is a runnable multi-tenant invoicing API with four broken variants, and its README has an honest comparison with TypeScript + Zod + ESLint: what each catches by default, and where TypeScript and Zod do better (for example, validating model output against a schema at runtime). The [32-second demo](https://github.com/Yosefnoorani/Verlo/blob/main/assets/verlo-demo.mp4) shows the compiler rejecting and then accepting the fixed query.

If you've seen [Blood](https://github.com/anomalyco/blood), it's an impressive general-purpose language with memory safety, native compilation, and typed effects. Verlo is narrower and complementary: a small backend/SaaS language whose compiler enforces tenant isolation, per-function capabilities, and budgets on model calls.

Because `@verlo/core` has **zero Node imports**, the exact same code powers four targets:
- **CLI (`@verlo/cli`):** 15 commands (`check`, `fix`, `fmt`, `explain`, `lsp`, `build`, `run`, `serve`, `journal`, `sim`, `view`, `bench`, `compat`, `decode`, `hex`). `verlo serve` serves declared routes.
- **Stdio LSP server (`verlo lsp`):** Written from scratch with zero external LSP dependencies — diagnostics, quickfix / Fix All, formatting, and hover.
- **MCP server (`@verlo/mcp`):** 11 stdio tools for AI coding agents to fetch the spec, check/fix/format, compile, run, simulate crashes, and render human views.
- **Browser Playground (Vite + React):** Imports `@verlo/core` directly, encodes binary `.vrb`, emits raw WebAssembly (`00 61 73 6d`), executes `WebAssembly.instantiate` in-page, and runs 10,000-run fault simulations client-side.

A few TypeScript engineering highlights:
- Hand-written lexer, parser, CFG/dominator SSA checker, contract interval widening, LEB128/SHA-256 `.vrb` codec, and binary Wasm emitter in ~25 small focused modules under `packages/core/src/`.
- Incremental per-function compilation cache: **0.001 ms** whole-file hit, **0.172 ms** on a 20-fn partial edit (**4.852×**), **0.231 ms** on a 50-fn partial edit (**7.606×**).
- Cold compile median: **0.277 ms**. Wasm `sum_to(1000)` loop: **18.988×** faster than the TS interpreter (while honest microbenchmark note: tiny `taxed` calls are faster in JS due to boundary overhead).
- Fuzz + WAL concurrency tests caught a real lost-update bug in `SqliteRuntimeHost.flush()`, fixed with a diff-merge inside `BEGIN IMMEDIATE`.
- **144/144** tests passing (`@verlo/core`: 86, `@verlo/cli`: 55, `@verlo/mcp`: 3).

Verlo v0.1 is an early project. It has no authentication or user roles: the host supplies the tenant, so put a real auth layer in front. The AI budget check verifies that a budget capability exists and is passed correctly; the reference runtime counts cost but doesn't measure real latency.

- Try it live in the browser: https://yosefnoorani.github.io/Verlo/
- Repo: https://github.com/Yosefnoorani/Verlo
- Release v0.1.0: https://github.com/Yosefnoorani/Verlo/releases/tag/v0.1.0

Happy to answer questions about hand-rolling a Wasm emitter or a zero-dep stdio LSP in TypeScript!

---

## 4. LinkedIn

### 4A. Hebrew (Yosef Noorani)

> מומלץ לצרף את הסרטון `assets/verlo-demo.mp4` (32 שניות) או את התמונה `assets/social-preview.png`.

סוכן AI מקבל משימה לפשט שאילתה שמחזירה חשבונית. הוא מפשט, ובדרך משמיט את הסינון לפי לקוח. השאילתה עדיין נראית תקינה לגמרי, רק שמעכשיו לקוח אחד יכול לראות את החשבוניות של לקוח אחר.

תקלות דומות קורות כשבמהלך שינוי בקוד נשמטת ההרשאה לגשת לטבלה, או כשהסוכן מוסיף קריאה למודל בלי להגדיר תקציב.

כדי לעצור את זה כבר בשלב הקומפילציה, בניתי את Verlo: שפת תכנות קטנה בקוד פתוח (MIT), שמיועדת לסוכני AI שכותבים Backend. זו הודעת השגיאה האמיתית שהקומפיילר מחזיר על השאילתה הזאת:

error[E430_TENANT_ISOLATION]: tenant-scoped table 'invoices' queried without tenant=ctx.tenant
   = hint: Add `and tenant = ctx.tenant` to the query where clause.

במאגר יש דוגמה מלאה ל-API של חשבוניות שמשרת כמה לקוחות. לצידה יש ארבע גרסאות שבורות שהקומפיילר דוחה: דליפה בין לקוחות, טבלה בלי הרשאת גישה, תקציב AI קטן מדי וקריאה למודל בלי תקציב.
https://github.com/Yosefnoorani/Verlo/tree/main/examples/saas-tenant-api

בסרטון של 32 שניות אפשר לראות את הקומפיילר עוצר את הדליפה, ואחרי התיקון מאשר את הקוד:
https://github.com/Yosefnoorani/Verlo/blob/main/assets/verlo-demo.mp4

בנוסף, Verlo מונעת כתיבה של סודות ללוגים ומזהה שאילתות בתוך לולאות (N+1). כל המפרט של השפה נכנס ב-1,319 טוקנים, כך שאפשר לתת אותו למודל כחלק מהפרומפט.

אם ראיתם את Blood, זו שפה כללית ומרשימה עם בטיחות זיכרון וקומפילציה לקוד נייטיב. Verlo ממוקדת יותר ונועדה להשלים אותה: היא מטפלת בכללים העסקיים של שירותי Backend ו-SaaS.

זו גרסה מוקדמת. עדיין אין ב-Verlo אימות זהות, ולכן צריך להוסיף שכבת אימות משלכם. בדיקת תקציב ה-AI מוודאת שהוגדר תקציב ושהוא מועבר נכון בין פונקציות; בזמן ריצה נספרת עלות, אבל זמן התגובה האמיתי לא נמדד.

איך אתם תופסים היום טעויות כאלה בקוד שסוכנים כותבים?

https://github.com/Yosefnoorani/Verlo

#AI #SoftwareArchitecture #OpenSource #AgenticAI #SaaS

---

### 4B. English (Yosef Noorani)

> Attach `assets/verlo-demo.mp4` (32s) or `assets/social-preview.png`.

An AI agent simplifies an invoice lookup and drops the tenant filter. The query still looks perfectly reasonable. Now one customer can read another customer's invoices.

The same kind of refactor can drop a handler's permission to read a table, or add a model call with no budget.

That's why I built Verlo v0.1.0, a small open-source (MIT) language for AI agents writing backend and SaaS code. Its compiler checks these rules before anything runs. This is the real output for that invoice lookup:

error[E430_TENANT_ISOLATION]: tenant-scoped table 'invoices' queried without tenant=ctx.tenant
   = hint: Add `and tenant = ctx.tenant` to the query where clause.

The repo includes a complete multi-tenant invoicing API and four broken variants that the compiler rejects: a cross-tenant leak (E430), a dropped table capability (E410), an AI budget that's too small (E410), and an AI call with no budget (E710).
https://github.com/Yosefnoorani/Verlo/tree/main/examples/saas-tenant-api

This 32-second demo shows the compiler rejecting the leak and accepting the fixed code:
https://github.com/Yosefnoorani/Verlo/blob/main/assets/verlo-demo.mp4

Verlo also blocks secrets from reaching logs (E420) and flags database queries inside loops (E510). The entire language spec is 1,319 tokens, small enough to put in the model's context, and agents get JSON diagnostics through the CLI or an MCP server.

If you've seen Blood, it's an impressive general-purpose language with memory safety, native compilation, and typed effects. Verlo is narrower and complementary: it focuses on the business-level rules of backend and SaaS code.

Verlo is early. It has no authentication yet, so you need your own auth layer in front. The AI budget check verifies declared capabilities; the runtime counts cost but doesn't measure real latency.

How does your team catch mistakes like these in agent-written code today?

GitHub: https://github.com/Yosefnoorani/Verlo
Playground: https://yosefnoorani.github.io/Verlo/

#AI #SoftwareArchitecture #OpenSource #AgenticAI #SaaS

---

## 5. Anticipated questions (for Yosef's replies — do not publish as a post)

**Why a new language instead of a library?**
A library can provide safe building blocks, but an agent can still bypass them by writing a raw query or calling a model directly. In Verlo there is no raw SQL, every query on a tenant table has to be scoped, and every `ai.infer` needs a budget capability; otherwise the program doesn't compile and `verlo serve` refuses to start. The trade-off is real: agents have to write a different language. I kept the spec to 1,319 tokens so that cost stays small. If your team already enforces these rules with a solid library and database policies, keep using them.

**How does it fit into an existing codebase?**
It isn't a plugin for existing TypeScript. You'd start with one new service, or the sensitive part of a backend, written in Verlo. `verlo serve` exposes its declared HTTP routes, which your existing app can call over HTTP, and a gateway in front can authenticate users and set the `x-verlo-tenant` header. Node code can also embed `@verlo/core` (`checkSource`, `compileSource`, `runModule`), and coding agents can use the MCP server.

**How is this different from Blood?**
[Blood](https://github.com/anomalyco/blood) is a general-purpose language that compiles to native code and WebAssembly. It has compile-time ownership checking without a garbage collector, declared effects, fast incremental checks, and a much broader ecosystem. Verlo is narrower and complementary: it's for backend/SaaS code written by agents, and its compiler enforces tenant isolation, table capabilities, and mandatory model-call budgets by default. Blood gives you general building blocks (SQL helpers, JWT, rate limiting, timeouts) to build similar protections yourself; in Verlo they're part of the language.

**Why not TypeScript + Zod + ESLint?**
For an existing TypeScript codebase, that's often the right answer, especially with custom ESLint rules and Postgres row-level security. By default, though, TypeScript doesn't analyze the contents of a query, Zod validates data shapes at runtime, and recommended ESLint rules don't require tenant filters or model budgets. Verlo checks those at compile time. TypeScript and Zod are better in other areas: Zod validates model output against a schema at runtime, which Verlo's reference runtime doesn't do. Full table: https://github.com/Yosefnoorani/Verlo/blob/main/examples/saas-tenant-api/README.md#typescript--zod--eslint-vs-verlo

**Does Verlo handle authentication?**
Not yet. `ctx.tenant` comes from the host (`x-verlo-tenant` in `verlo serve`). Verlo makes sure queries use that context, but nothing verifies that the caller may act as that tenant.

**Does the compiler guarantee the actual cost or latency of AI calls?**
No. It requires every `ai.infer` to have a positive `LlmCap` and checks that budgets don't widen when passed between functions. The reference runtime counts cost at runtime and returns a stub response; it doesn't measure real latency.
