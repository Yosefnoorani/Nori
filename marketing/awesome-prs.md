# Awesome-List PR Drafts — Verlo v0.1.0

> **Status:** Read-only research complete. **No forks or external PRs have been opened yet.** Review and approve each target below before opening.

All targets checked via `gh api` on **2026-12-26** — all 4 are active, non-archived repositories.

---

## 1. `punkpeye/awesome-mcp-servers`

- **Repo:** https://github.com/punkpeye/awesome-mcp-servers
- **Stats:** 99,611 stars · pushed `2026-12-23` · archived: `false` · default branch: `main`
- **Target section:** `### 💻 <a name="developer-tools"></a>Developer Tools` (alphabetical order, under `N`, near `n8daniels/RulesetMCP` / `neilberkman/editorconfig_mcp`)
- **Required prerequisite from `CONTRIBUTING.md`:**
  > **IMPORTANT:** `CONTRIBUTING.md` explicitly states: *"PRs must include a backlink to your `https://glama.ai/mcp/servers` MCP server listing. It can be a backlink from your website or badge included in the `README.md`... Backlinks are checked before merging the PR."*
  - **Action needed before opening this PR:** Submit `Yosefnoorani/Verlo` to Glama, add the Glama badge/section to `README.md`, and note the backlink in the PR description.
- **Exact Legend icons (verified from `## Legend`):**
  - `📇` — TypeScript codebase
  - `🏠` — Local Service (stdio)
- **Exact Markdown entry:**
```markdown
- [Yosefnoorani/Verlo](https://github.com/Yosefnoorani/Verlo) 📇 🏠 - MCP server (`verlo-mcp`, 11 tools) for Verlo, an AI-native flat-SSA language with capability/secret/tenant verification, JSON `fix_hint` repair diagnostics, `.vrb` hashing, real WebAssembly compilation, and a 10,000-run durable fault simulator.
```
- **Suggested PR title:** `Add Yosefnoorani/Verlo MCP server`
- **Suggested PR body:**
```markdown
Adds **Verlo** (`verlo-mcp`), an MIT-licensed zero-dependency TypeScript MCP server (11 stdio tools) for verifying, repairing, compiling to WebAssembly, and fault-simulating AI-generated flat-SSA programs.

- **Repository:** https://github.com/Yosefnoorani/Verlo
- **Live Playground:** https://yosefnoorani.github.io/Verlo/
- **Release:** https://github.com/Yosefnoorani/Verlo/releases/tag/v0.1.0
- **Category:** Developer Tools (`📇 🏠`, alphabetical order)
- **Glama backlink:** _[insert Glama listing URL & note README badge commit before submitting]_
```

---

## 2. `mbasso/awesome-wasm`

- **Repo:** https://github.com/mbasso/awesome-wasm
- **Stats:** 9,716 stars · pushed `2026-10-09` · archived: `false` · default branch: `master`
- **Target section:** `## Languages` → `### Other` (verified L260, alongside `Lys` and `Never`). *(Alternative: `## Online Playground` for the browser playground, though one concise language entry per PR fits best.)*
- **Rules from `CONTRIBUTING.md`:**
  - Search previous suggestions first (avoid duplicates).
  - Succinct description matching `- [Name - description](url)` style.
  - Individual PR for each suggestion, clean spelling/grammar, no trailing whitespace, useful commit/PR title.
- **Exact Markdown entry:**
```markdown
- [Verlo - AI-native flat-SSA language with capability verification, deterministic `.vrb` binaries, real Wasm output, and an in-browser playground](https://github.com/Yosefnoorani/Verlo)
```
- **Suggested PR title:** `Add Verlo to Languages > Other`
- **Suggested PR body:**
```markdown
Adds **Verlo** (MIT, v0.1.0) under **Languages → Other**.

Verlo is an AI-native flat-SSA programming language powered by a zero-dependency TypeScript core that emits real WebAssembly (`00 61 73 6d`) and runs in Node, MCP, LSP, and the browser.

- **Repository:** https://github.com/Yosefnoorani/Verlo
- **Browser Playground (executes Wasm in-page):** https://yosefnoorani.github.io/Verlo/
- **Benchmarks:** 18.988× Wasm loop speedup (`sum_to(1000)`) vs interpreter, 0.277 ms cold compile, 128/128 tests passing.
```

---

## 3. `jamesmurdza/awesome-ai-devtools`

- **Repo:** https://github.com/jamesmurdza/awesome-ai-devtools
- **Stats:** 4,012 stars · pushed `2026-12-26` · archived: `false` · default branch: `main`
- **Target section:** `## Agent Infrastructure` → `### Configuration & Context Management` (verified L333) or `### Sandboxing & Isolation` (verified L322). **Best fit:** `### Configuration & Context Management` — note entries use `- [Name](url) — Description.` (em-dash `—`) and it's a developer tool, not a general-purpose AI framework.
- **Rules from `.github/PULL_REQUEST_TEMPLATE.md`:**
  - Must be a developer-focused tool that uses/supports AI (not a general-purpose agent/framework/data analysis tool).
  - Unambiguous, clear description matching existing style.
  - Complete the 4-item PR checklist.
- **Exact Markdown entry:**
```markdown
- [Verlo](https://github.com/Yosefnoorani/Verlo) — Open-source AI-native flat-SSA language and verifier toolchain (CLI, stdio LSP, 11-tool MCP server, browser Wasm playground) with a 1,319-token spec, GBNF grammar, capability/secret/tenant checks, and JSON `fix_hint` repair loops. MIT.
```
- **Suggested PR title:** `Add Verlo to Agent Infrastructure`
- **Suggested PR body:**
```markdown
## Description

Adds **Verlo v0.1.0** (MIT), an open-source developer toolchain and verifiable target language for AI coding agents. It provides a 1,319-token spec, GBNF grammar, 20 verified repair pairs, a zero-dependency stdio LSP (`verlo lsp`), an 11-tool MCP server (`verlo-mcp`), real WebAssembly compilation, and a 10,000-run durable fault simulator.

- Repo: https://github.com/Yosefnoorani/Verlo
- Live Playground: https://yosefnoorani.github.io/Verlo/

## Checklist

- [x] The entry is a tool that uses AI
- [x] The entry is a developer-focused tool
- [x] The description is unambiguous and clear
- [x] The description matches the style of other entries
```

---

## 4. `appcypher/awesome-wasm-langs`

- **Repo:** https://github.com/appcypher/awesome-wasm-langs
- **Stats:** 4,454 stars · pushed `2026-05-22` · archived: `false` · default branch: `master`
- **Target section:**
  1. Add `  - [Verlo](#verlo)` to `## Contents` under `:egg: - Work in progress.` (or `:hatching_chick: - Unstable but usable.`, alphabetical order)
  2. Add new language block alphabetically right after `### <a name="nim"></a>Nim` (verified L493–L499) and before `### <a name="ocaml"></a>Ocaml` (L501)
- **Rules from `CONTRIBUTING.md`:**
  - Search previous suggestions for duplicates.
  - Individual PR for this suggestion; AP title-casing; alphabetical order; no trailing whitespace.
  - Match exact heading/blockquote/bullet style shown in Nim/Ocaml entries.
- **Exact Markdown entries:**

In `## Contents` (under `:egg: - Work in progress.`, alphabetical order):
```markdown
  - [Verlo](#verlo)
```

Language section (between `Nim` and `Ocaml`):
```markdown
### <a name="verlo"></a>Verlo <sup>[top⇈](#contents)</sup>
> An AI-native flat-SSA programming language with object capabilities, `secret<T>` taint tracking, tenant isolation, deterministic `.vrb` binaries, and a 10,000-run fault simulator.
* [Verlo](https://github.com/Yosefnoorani/Verlo) - Zero-dependency TypeScript compiler targeting real WebAssembly (`00 61 73 6d`), shipped with CLI, MCP server, stdio LSP, and a [live browser playground](https://yosefnoorani.github.io/Verlo/).

--------------------
```
- **Suggested PR title:** `Add Verlo (WebAssembly target)`
- **Suggested PR body:**
```markdown
Adds **Verlo v0.1.0** (MIT) — an AI-native flat-SSA language that compiles numeric functions directly to real WebAssembly (`00 61 73 6d`) from a zero-dependency TypeScript core.

- **Repository:** https://github.com/Yosefnoorani/Verlo
- **Browser Playground:** https://yosefnoorani.github.io/Verlo/
- **Status:** Marked under `:egg: - Work in progress.` (v0.1.0 initial public release, 128/128 tests passing, MIT).
```

---

## Summary note on excluded candidates
- `aalhour/awesome-compilers` (9,986 stars) — last pushed `2024-05-26` (inactive >2 years)
- `Hannibal046/Awesome-LLM` (27,575 stars) — last pushed `2025-07-31` (inactive >16 months)
- `dzharii/awesome-typescript` — **archived**
- `appcypher/awesome-mcp-servers` — **archived**
- `sourcegraph/awesome-code-ai` — **archived**
