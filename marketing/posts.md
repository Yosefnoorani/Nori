# Verlo v0.1.0 — Final Launch Posts

All links verified HTTP 200 on 2026-12-26:
- **Repo:** https://github.com/Yosefnoorani/Verlo
- **Live Playground:** https://yosefnoorani.github.io/Verlo/
- **Spec (1,319 tokens):** https://yosefnoorani.github.io/Verlo/VERLO-SPEC.md
- **Release v0.1.0:** https://github.com/Yosefnoorani/Verlo/releases/tag/v0.1.0
- **Media:** `assets/social-preview.png` (1280×640), `assets/verlo-demo.mp4` (1280×720 H.264, 29.25s), `assets/verlo-demo.gif` (960×540, 1.4 MB)

---

## 1. Show HN

**Title:** Show HN: Verlo – an AI-native language that verifies what the model wrote

**Body:**

Verlo is a small programming language designed for LLMs to emit rather than humans to hand-author. The model writes flat SSA (`.verlo`), and a zero-dependency TypeScript core parses, verifies, hashes, simulates, and compiles it to real WebAssembly.

Why build a separate target language? Because when an agent writes general-purpose TypeScript or Python, most safety checks (did it leak a secret into logs, forget a tenant predicate, hit the DB inside a loop, exceed an AI token budget, or break crash idempotency?) end up as ad-hoc prompts or post-hoc linters. In Verlo those constraints live directly in the verifier:

- Flat SSA with CFG/dominator verification, `phi` predecessor checks (`E213_PHI_PREDS`), and loop interval widening
- Explicit `@mode(mem=..., fx=..., conc=...)`, `@pre`/`@post`, `@policy`, `@durable`, and `@compat`
- Object capabilities (`cap`), `secret<T>` taint tracking (`E420_SECRET_LEAK`), and tenant isolation
- Structured queries (no raw SQL), unknown-column checks, N+1 detection, and `LlmCap` budget caps
- Lossless `.vrb` binary format (magic `\0verlo`, LEB128, per-function SHA-256) and real Wasm (`00 61 73 6d`)
- JSON diagnostics with `fix_hint` (and deterministic autofixes where safe) across 26 `E100`–`E710` codes

The same `@verlo/core` package runs in the CLI (`verlo`), a stdio MCP server (`verlo-mcp`, 11 tools), a zero-dependency stdio LSP server (`verlo lsp`), and the browser playground.

Measured benchmarks (`npm run bench`, Node 24):
- Cold compile median (`01-numeric.verlo`): **0.277 ms** (min 0.190 ms)
- Whole-file incremental cache hit: **0.001 ms**
- 20-fn partial edit incremental: **0.172 ms** vs 0.833 ms cold (**4.852×**)
- 50-fn partial edit incremental: **0.231 ms** vs 1.754 ms cold (**7.606×**)
- Wasm `sum_to(1000)` loop: **27.746 µs** vs 526.857 µs interpreter (**18.988×**)
- 10,000-run durable fault simulator: **2.311 ms**, **0** double-charges
- Spec: **1,319** conservative tokens (≤1,400 budget), plus GBNF grammar and 20 verified Rosetta repair pairs
- Test suite: **128/128** passing (`@verlo/core`: 86, `@verlo/cli`: 39, `@verlo/mcp`: 3), MIT license

Playground: https://yosefnoorani.github.io/Verlo/
Repo: https://github.com/Yosefnoorani/Verlo
Spec: https://yosefnoorani.github.io/Verlo/VERLO-SPEC.md
Release: https://github.com/Yosefnoorani/Verlo/releases/tag/v0.1.0

Happy to hear where the capability model, diagnostic set, or SSA design is too strict or too loose.

**First comment (technical notes):**

A few honest notes on trade-offs and current scope in v0.1.0:

1. **Wasm vs JS baseline on tiny kernels:** For the trivial `taxed(10, 0.2)` call (200k iterations), instantiated Wasm averages **0.017 µs/call** vs **0.006 µs/call** in JS because crossing the JS/Wasm boundary dominates two floating-point ops. Wasm pulls ahead once work stays inside the module (the `sum_to(1000)` loop is **18.988×** faster than the interpreter).
2. **Where the verifier helped catch a real runtime bug:** While adding WAL stress tests under concurrent `SqliteRuntimeHost.flush()` calls, we hit a genuine lost-update bug. Flushing now does a diff-merge inside `BEGIN IMMEDIATE` and preserves all 32 concurrent writes.
3. **Human readability:** Humans shouldn't have to read raw SSA to review changes, so `verlo view` (and the **Human view** tab in the playground) renders pseudocode alongside a capability/effect/secret security audit.
4. **Constrained decoding & repair:** `spec/verlo.gbnf` targets llama.cpp-style constrained decoding, `examples/rosetta/` has 9 cross-language modules, and `examples/rosetta/repairs.jsonl` has 20 verified broken→fixed diagnostic pairs.
5. **Known limitation:** Verlo v0.1 is a small, sharp toolchain rather than a general-purpose ecosystem language. It's built to test the verifier-loop hypothesis for agentic backends and sandboxed logic.

---

## 2. X Thread (6 tweets — each strictly ≤280 chars)

> Attach `assets/verlo-demo.mp4` to Tweet #1 (or `assets/social-preview.png`).

### Tweet 1/6 (253 chars)
```text
Models already write code. They should write a language that verifies what they wrote.

Meet Verlo v0.1 — flat SSA + capabilities + real Wasm + JSON self-repair.

Playground: https://yosefnoorani.github.io/Verlo/
Repo: https://github.com/Yosefnoorani/Verlo
```

### Tweet 2/6 (246 chars)
```text
In Verlo, constraints are in the language, not a lint rule you forget.

- fx=pure can't touch the network
- DB queries need an explicit cap
- secret<T> can't be logged
- Tenant filters + N+1 are checked statically

Fail fast before anything ships.
```

### Tweet 3/6 (268 chars)
```text
Every verifier failure is structured JSON:
{ code, message, fix_hint, line, span, fix }

No stack-trace archaeology. The model reads E420_SECRET_LEAK + fix_hint, calls verlo_fix (or patches the SSA), and reruns verlo_check. 26 diagnostic codes, 20 verified repair pairs.
```

### Tweet 4/6 (242 chars)
```text
Zero-dependency TypeScript core. Same engine runs in CLI, stdio MCP server (11 tools), stdio LSP (`verlo lsp`), and the browser playground.

Emits deterministic .vrb binaries (\0verlo, LEB128, SHA-256 per fn) and real WebAssembly (00 61 73 6d).
```

### Tweet 5/6 (232 chars)
```text
Measured numbers (Node 24, npm run bench):
- 0.277 ms cold compile
- 7.606x faster 50-fn incremental edit
- 18.988x Wasm loop speedup vs interpreter
- 10,000-run crash sim in 2.311 ms · 0 double-charges
- 128/128 tests passing (MIT)
```

### Tweet 6/6 (257 chars)
```text
Whole spec fits in 1,319 tokens (≤1,400 budget) — plus GBNF grammar for constrained decoding and llms.txt.

Try Break: secret leak in the browser:
https://yosefnoorani.github.io/Verlo/

Release v0.1.0:
https://github.com/Yosefnoorani/Verlo/releases/tag/v0.1.0
```

---

## 3. Reddit (3 tailored posts)

### 3A. `r/ProgrammingLanguages`

**Title:** Verlo v0.1: a flat-SSA language designed for LLM emitters, with capabilities, `secret<T>` taint, CFG/dominator checks, and Wasm output

I've been exploring a question: if the primary author of a module is an LLM rather than a human, what changes in the language and verifier design?

Verlo v0.1 is my concrete experiment. Models write flat SSA (`.verlo`); a zero-dependency TypeScript core runs static verification, emits a deterministic binary (`.vrb`) with per-function SHA-256 hashes, compiles numeric code to real WebAssembly, and renders a human-readable pseudocode + security audit view.

Design choices I'd love PL feedback on:
- **Flat SSA + explicit modes:** Functions declare `@mode(mem=..., fx=..., conc=...)`. A `fx=pure` function can't perform network or DB I/O. We run CFG/dominator/SSA validation (including `phi` predecessor checks via `E213_PHI_PREDS`) and loop interval widening in the contract checker (`@pre`/`@post`).
- **Object capabilities + taint:** Database access requires an explicit `cap charges: Table<charges>`, LLM calls require `LlmCap<cost, tokens>`, and values typed `secret<T>` can't flow into `log` (`E420_SECRET_LEAK`).
- **Structured queries, no raw SQL:** Queries reference declared schemas/tables with typed tenant predicates (`tenant = ctx.tenant`). The verifier checks unknown columns and flags DB queries inside loops (N+1).
- **Deterministic binary IR (`.vrb`):** Magic `\0verlo`, LEB128 encoding, per-function SHA-256 hashes, lossless encode/decode round-trip (0.334 ms median).
- **Human audit projection:** Since humans review rather than type SSA, `verlo view` emits pseudocode plus a summary of intents, capabilities, DB tables, secrets, and effects.
- **Durability as a checked simulation:** `@durable` modules can include a `sim` block with fault rates (timeout, crash, deadlock). On `02-billing.verlo`, 10,000 simulated runs execute in **2.311 ms** with **0** double-charges.

Current scope: 26 emitted diagnostic codes (`E100`–`E710`) with 1:1 coverage across the verifier, `verlo explain`, and the spec; **128/128** tests passing; **0.277 ms** cold compile; **18.988×** Wasm speedup on `sum_to(1000)` vs the interpreter; MIT license.

- Live browser playground (try the **Break: secret leak** and **Break: tenant / N+1** presets): https://yosefnoorani.github.io/Verlo/
- Repo: https://github.com/Yosefnoorani/Verlo
- Spec (1,319 tokens): https://yosefnoorani.github.io/Verlo/VERLO-SPEC.md

I'm especially interested in critiques of the effect/capability split, our interval widening approach for `@pre`/`@post`, and whether flat SSA is actually better than ANF or a small expression IR for model generation.

---

### 3B. `r/LocalLLaMA`

**Title:** I compressed a whole programming language spec to 1,319 tokens (+ GBNF grammar + 20 verified repair pairs) so local models can emit checked Wasm

One big headache with local coding models is prompt bloat + hallucinated side effects. If you want a small model to reliably emit code with zero capability bugs, feeding it a 30k-token docs dump eats your context window before it writes line 1.

I built **Verlo v0.1** around a tight LLM generation and self-repair loop:

1. **1,319-token spec (`≤1,400` budget):** The entire language specification fits in `spec/VERLO-SPEC.md` alongside `spec/llms.txt`. You can drop it straight into a system prompt with room to spare.
2. **GBNF grammar for constrained decoding:** `spec/verlo.gbnf` ships right in the repo for grammar-constrained sampling (e.g., llama.cpp).
3. **Structured JSON diagnostics with `fix_hint`:** When a model gets something wrong (e.g. logging a `secret<str>`, missing a DB capability, querying in a loop), `verlo check --json` outputs `{ status, severity, fn, code, message, fix_hint, line, col, fix, span }` across 26 diagnostic codes. No prose walls to parse.
4. **Deterministic autofix + repair dataset:** `verlo fix` handles safe automated patches, and `examples/rosetta/repairs.jsonl` gives **20 verified broken→fixed pairs** plus 9 Rosetta translation modules in `examples/rosetta/` for few-shot prompting or fine-tuning.
5. **Fast feedback loop:** Cold compile median is **0.277 ms**, 50-fn incremental edits hit **0.231 ms** (**7.606×** faster), and the 10,000-run durable crash simulator finishes in **2.311 ms** with **0** double-charges.
6. **Ready for agents via MCP:** Ships a stdio MCP server (`verlo-mcp`) with 11 tools (`verlo_spec`, `verlo_check`, `verlo_fix`, `verlo_fmt`, `verlo_inspect`, `verlo_compile`, `verlo_run`, `verlo_sim`, `verlo_build_and_run`, `verlo_simulate`, `verlo_human_view`).

Everything runs in Node or right in the browser (real WebAssembly, no backend):
- Playground: https://yosefnoorani.github.io/Verlo/
- Spec: https://yosefnoorani.github.io/Verlo/VERLO-SPEC.md
- Repo (MIT, 128/128 tests): https://github.com/Yosefnoorani/Verlo

If anyone benchmarks smaller local models (Qwen/Llama/Gemma) against the spec + GBNF + repair loop, I'd love to see the pass@1 and pass@repair numbers.

---

### 3C. `r/typescript`

**Title:** Verlo v0.1: a zero-dependency TypeScript compiler, Wasm emitter, stdio LSP, and MCP server that all run from one core (including in the browser)

I wanted to share a fun TypeScript architecture project I just open-sourced under MIT: **Verlo v0.1**, an AI-native flat-SSA language whose entire toolchain lives in a single zero-dependency TS package (`@verlo/core`).

Because `@verlo/core` has **zero Node imports**, the exact same code powers four targets:
- **CLI (`@verlo/cli`):** 15 commands (`check`, `fix`, `fmt`, `explain`, `lsp`, `build`, `run`, `serve`, `journal`, `sim`, `view`, `bench`, `compat`, `decode`, `hex`).
- **Stdio LSP server (`verlo lsp`):** Written from scratch with zero external LSP dependencies — diagnostics, quickfix / Fix All, formatting, and hover.
- **MCP server (`@verlo/mcp`):** 11 stdio tools for AI coding agents to fetch the spec, check/fix/format, compile, run Wasm, simulate crashes, and render human views.
- **Browser Playground (Vite + React):** Imports `@verlo/core` directly, encodes binary `.vrb`, emits raw WebAssembly (`00 61 73 6d`), executes `WebAssembly.instantiate` in-page, and runs 10,000-run fault simulations client-side.

A few TypeScript engineering highlights:
- Hand-written lexer, parser, CFG/dominator SSA checker, contract interval widening, LEB128/SHA-256 `.vrb` codec, and binary Wasm emitter in ~25 small focused modules under `packages/core/src/`.
- Incremental per-function compilation cache: **0.001 ms** whole-file hit, **0.172 ms** on a 20-fn partial edit (**4.852×**), **0.231 ms** on a 50-fn partial edit (**7.606×**).
- Cold compile median: **0.277 ms**. Wasm `sum_to(1000)` loop: **18.988×** faster than the TS interpreter (while honest microbenchmark note: tiny `taxed` calls are faster in JS due to boundary overhead).
- Fuzz + WAL concurrency tests caught a real lost-update bug in `SqliteRuntimeHost.flush()`, fixed with a diff-merge inside `BEGIN IMMEDIATE`.
- **128/128** tests passing (`@verlo/core`: 86, `@verlo/cli`: 39, `@verlo/mcp`: 3), clean green CI on Node 22.

- Try it live in the browser: https://yosefnoorani.github.io/Verlo/
- Repo: https://github.com/Yosefnoorani/Verlo
- Release v0.1.0: https://github.com/Yosefnoorani/Verlo/releases/tag/v0.1.0

Happy to answer questions about hand-rolling a Wasm emitter or a zero-dep stdio LSP in TypeScript!

---

## 4. LinkedIn

### 4A. Hebrew (Yosef Noorani)

> מומלץ לצרף את הסרטון `assets/verlo-demo.mp4` (29 שניות) או את התמונה `assets/social-preview.png`.

כולנו כבר מבינים שמודלים כותבים קוד. השאלה שמעניינת אותי כמנהל פיתוח וארכיטקט היא אחרת:
**למה אנחנו עדיין מכריחים מודלים לכתוב שפות שתוכננו לאצבעות של בני אדם — ואז בונים שכבות של פרומפטים, לינטרים ו-PR Reviews רק כדי לוודא שהם לא הדליפו סוד ללוג או שכחו פילטר Tenant?**

שחררתי עכשיו בקוד פתוח (MIT) את **Verlo v0.1.0** — שפת תכנות AI-Native שבניתי כדי לבדוק גישה אחרת: המודל כותב flat SSA קומפקטי, וליבת קומפיילר אחת ב-TypeScript (בלי תלויות חיצוניות) מאמתת, מגינה, ומקמפלת הכול ל-WebAssembly אמיתי.

מה ה-Verifier תופס לפני שקוד בכלל רץ?
• **Capabilities והרשאות מפורשות:** אי אפשר לגשת לטבלת DB בלי `cap`, ופונקציה שמוגדרת `fx=pure` לא יכולה לגעת ברשת.
• **Taint tracking ל-`secret<T>`:** מנסה לעשות `log api_key`? מקבל מיד `E420_SECRET_LEAK`.
• **Tenant isolation, זיהוי N+1 ותקציבי AI:** הכול נאכף סטטית עם 26 קודי שגיאה ו-JSON diagnostics שמחזיר `fix_hint` מדויק כך שהמודל יודע לתקן את עצמו.
• **סימולציית תקלות מובנית:** 10,000 ריצות של crash/timeout/deadlock ב-**2.311 ms** עם **0** חיובים כפולים.

כמה מספרים אמיתיים שנמדדו (Node 24, `npm run bench`):
• קומפילציה קרה: **0.277 ms** (ועריכה חלקית ב-50 פונקציות מהירה פי **7.606×**)
• לולאת Wasm (`sum_to(1000)`) מהירה פי **18.988×** מהאינטרפרטר
• כל ה-Spec נכנס ב-**1,319 טוקנים** בלבד (+ GBNF ו-20 זוגות תיקון מאומתים)
• **128/128** טסטים ירוקים + שרת MCP (11 כלים) + שרת LSP ב-stdio

הכי מגניב? אותו `@verlo/core` רץ גם ב-CLI, גם ב-MCP וגם ישירות בדפדפן בלי התקנה. אפשר לשבור ולתקן דוגמה אמיתית כאן:
https://yosefnoorani.github.io/Verlo/

קוד פתוח ב-GitHub:
https://github.com/Yosefnoorani/Verlo

סקרן מאוד לשמוע מאנשי AI, פלטפורמה ו-AppSec: לדעתכם העתיד של פיתוח סוכנים הוא להוסיף עוד Guardrails מסביב לשפות קיימות, או לייצר שכבת ביניים שמיועדת מלכתחילה לאימות ממוכן?

#AI #SoftwareEngineering #WebAssembly #TypeScript #OpenSource #LLM #AgenticAI

---

### 4B. English (Yosef Noorani)

> Attach `assets/verlo-demo.mp4` (29s) or `assets/social-preview.png`.

AI models already write code. The real bottleneck for production engineering teams isn't generation speed — it's **verification**.

When an agent writes Python or TypeScript, critical invariants (secret handling, tenant isolation, DB access in loops, AI token budgets, crash idempotency) usually end up scattered across system prompts, linters, and human PR review.

I just open-sourced **Verlo v0.1.0** (MIT) to test a different premise: give the model a tiny language built to be **verified**, not hand-typed.

The model emits flat SSA (`.verlo`). One zero-dependency TypeScript core (`@verlo/core`) runs in the CLI, an MCP server (11 tools), a stdio LSP server, and directly in the browser to:
• Enforce object capabilities (`cap`), `fx=pure` effects, `secret<T>` taint tracking (`E420_SECRET_LEAK`), and tenant isolation
• Check structured queries (no raw SQL), N+1 loops, and `LlmCap` budget caps
• Emit lossless `.vrb` binaries (`\0verlo`, LEB128, per-function SHA-256) and real WebAssembly (`00 61 73 6d`)
• Return structured JSON diagnostics with `fix_hint` so the model repairs its own errors across 26 codes (`E100`–`E710`)
• Render a human-readable pseudocode + security audit view so engineers review intent and risk, not raw SSA

Measured benchmarks (`npm run bench`, Node 24):
• **0.277 ms** cold compile median (**7.606×** faster 50-fn incremental edits)
• **18.988×** Wasm speedup on `sum_to(1000)` vs interpreter
• **2.311 ms** for a 10,000-run durable crash/timeout/deadlock simulation with **0** double-charges
• **1,319-token** spec (≤1,400 budget), GBNF grammar, and **20** verified repair pairs
• **128/128** tests passing

Try the live browser playground (nothing to install — click **Break: secret leak** → **Fix**):
https://yosefnoorani.github.io/Verlo/

GitHub: https://github.com/Yosefnoorani/Verlo
Spec: https://yosefnoorani.github.io/Verlo/VERLO-SPEC.md

I'd love to hear from engineering leaders and AI builders: are you betting on guardrails around existing languages, or tighter verifiable IRs for agentic workflows?

#AI #SoftwareArchitecture #WebAssembly #TypeScript #OpenSource #AgenticAI #DevTools
