# Launch kit — Verlo v0.1

## Show HN

**Title:** Show HN: Verlo – an AI-native language that verifies what the model wrote

**Body:**

Verlo is a small language designed for models, not humans. The model emits flat SSA (`.verlo`). A zero-dependency TypeScript core then:

- type-checks SSA and effects
- enforces object capabilities, `secret<T>` taint, and tenant isolation
- checks structured queries (unknown columns, N+1, no raw SQL)
- emits a `.vrb` binary (`\0verlo` + SHA-256 per function) and real Wasm
- returns JSON diagnostics with `fix_hint` so the model can repair itself

The same core runs in the CLI, a stdio MCP server (`verlo-mcp`), and a browser playground that compiles and executes Wasm on the page.

Measured here: cold compile **0.277 ms**, incremental cache hit **0.001 ms**, 50-fn partial edit **7.606×** faster, Wasm loop **18.988×** faster than the interpreter, 10,000-run durable crash simulation **2.311 ms** with **0** double-charges. **128/128** tests passing.

Repo: https://github.com/Yosefnoorani/Verlo
Playground: https://yosefnoorani.github.io/Verlo/

Happy to hear where the verifier is too strict or too loose.

## X thread

1/ Models already write code. They should write a language that can *check* them. Meet Verlo.

2/ Verlo is flat SSA + capabilities. `fx=pure` cannot touch the network. A table query needs an explicit `cap`. A `secret<T>` cannot be logged.

3/ Every failure is JSON: `{code, message, fix_hint, line}`. The model reads the hint and patches the SSA. No essay, no stack trace archaeology.

4/ The compiler is boring on purpose: `.vrb` with `\0verlo`, LEB128, SHA-256 per function, then real Wasm. Same core in CLI, MCP, and the browser.

5/ I also shipped a 10k-run fault simulator. Durable billing recovers crashes with 0 double-charges.

6/ Playground + spec at **1,319** conservative tokens (≤1,400 budget) + GBNF + stdio LSP server (`verlo lsp`) + `verlo explain`. If you build agents, steal the verifier loop.

## Reddit (r/ProgrammingLanguages / r/LocalLLaMA)

**Title:** Verlo: a tiny AI-native language with a JSON verifier, `.vrb` binaries, and in-browser Wasm

I wanted a target language that an LLM can emit and a checker can reject. Verlo is that target.

What works today (v0.1):
- parser + 3-tier verifier
- capability / secret / tenant / SQL / compat / AI-budget checks
- lossless `.vrb` round-trip
- Wasm emitter + runner
- MCP tools for check / build+run / simulate / human view
- playground with “Break It” presets

Looking for reviews of the diagnostic codes and the capability model.

## 60-second demo script

1. (0–8s) Open the playground. “This is Verlo. The model writes SSA; the page verifies it.”
2. (8–20s) Load **Numeric Wasm**. Open the Wasm tab, run `taxed`. Show `12` and the `00 61 73 6d` magic.
3. (20–35s) Load **Break: secret leak**. Verifier tab shows `E420_SECRET_LEAK`. Click **Fix**.
4. (35–48s) Load **Durable billing**. Simulator tab: 10,000 runs, 0 double-charges.
5. (48–60s) Human view tab: pseudocode + security audit. “CLI, MCP, and this page share one core.”
