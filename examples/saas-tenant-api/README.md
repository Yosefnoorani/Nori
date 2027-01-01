# Multi-tenant SaaS API: see Verlo catch real AI mistakes

A small multi-tenant invoicing API written in Verlo, plus copies of it with the kind of
mistake an AI coding agent (or a tired human) realistically makes during a refactor.
The good version compiles. Every broken variant is rejected by the real compiler with a
specific diagnostic, before anything runs.

| File | What it is | `verlo check` |
|---|---|---|
| [`app.verlo`](app.verlo) | The working API | passes |
| [`broken/01-cross-tenant-leak.verlo`](broken/01-cross-tenant-leak.verlo) | `get_invoice` lost its `tenant = ctx.tenant` filter | `E430_TENANT_ISOLATION` |
| [`broken/02-dropped-capability.verlo`](broken/02-dropped-capability.verlo) | `list_invoices_handler` lost its `cap invoices: Table<invoices>` parameter | `E410_CAPABILITY_DENIED` |
| [`broken/03-ai-budget-exceeded.verlo`](broken/03-ai-budget-exceeded.verlo) | The AI summary endpoint was given a smaller budget than the model helper requires | `E410_CAPABILITY_DENIED` |
| [`broken/04-ai-without-budget.verlo`](broken/04-ai-without-budget.verlo) | Bonus: the AI summary endpoint lost its `LlmCap` entirely | `E710_AI_BUDGET_REQUIRED` |

## What the app is

`app.verlo` is an invoicing backend for many customers ("tenants") sharing one database:

- **Tables** `projects` and `invoices`, both with a `tenant` column marked `tenant`.
- **Queries**: list projects, create a project, list invoices, fetch one invoice by id,
  create an invoice, and a join of invoices with their project. Every query on a tenant
  table is scoped with `tenant = ctx.tenant`, and the join scopes both sides.
- **Handlers**: each database handler declares the table capability it needs, for example
  `fn list_invoices_handler(cap invoices: Table<invoices>)`. A function cannot touch a
  table it was not handed a capability for.
- **Writes**: `create_invoice` is `@durable` (journaled, idempotent per tenant) and has
  `@pre amount > 0.0`.
- **AI feature**: `summarize_invoice` calls `ai.infer<InvoiceSummary>` and must hold
  `cap llm: LlmCap<0.02, 3000>` (at most 0.02 cost units and 3000 ms).
- **Routes**: `route` declarations map `GET /projects`, `POST /invoices` and
  `POST /invoices/summary` to their handlers. `verlo serve` serves them alongside
  `POST /fn/<name>`.

## Approve what the API can do

The committed [`verlo.approved`](verlo.approved) records the capabilities a human approved for
[`app.verlo`](app.verlo). The broken variants and [`app-expanded.verlo`](app-expanded.verlo) are
separate demonstration files and are not part of that approval.

~~~bash
node packages/cli/dist/main.js review examples/saas-tenant-api/app.verlo
node packages/cli/dist/main.js check examples/saas-tenant-api/app.verlo --require-approved
~~~

Actual output of `verlo review`:

~~~text
VERLO APPROVAL VIEW — module saas_tenant_api
Intent: Multi-tenant invoicing API: projects and invoices per tenant, plus a budgeted AI summary
============================================================

Public Routes:
  GET    /projects  -> list_projects_handler  [fx=db_read | tables=projects]
  POST   /invoices  -> create_invoice  [fx=db_write | tables=invoices]
  POST   /invoices/summary  -> summarize_invoice  [fx=net | ai<=$0.02/3000ms]

Data Access (Tables & Ownership):
  - invoices: read, write | tenant-scoped (ctx.tenant) | by: create_invoice, get_invoice_handler, invoices_by_project, list_invoices_handler
  - projects: read, write | tenant-scoped (ctx.tenant) | by: create_project, invoices_by_project, list_projects_handler

Outbound Network:
  (none)

AI / LLM Budgets:
  Max per call: $0.02 USD, 3000ms timeout
  - summarize_invoice: ai.infer<InvoiceSummary> <= $0.02 USD, 3000ms

Effects: db_read, db_write, net
Capabilities:
  - create_invoice: invoices: Table<invoices>
  - create_project: projects: Table<projects>
  - get_invoice_handler: invoices: Table<invoices>
  - invoices_by_project: invoices: Table<invoices>, projects: Table<projects>
  - list_invoices_handler: invoices: Table<invoices>
  - list_projects_handler: projects: Table<projects>
  - summarize_invoice: llm: LlmCap<0.02, 3000>

Secrets & Logging:
  Secrets: (none)
  Logs: (none)

Guarantees & Failure Modes:
  - create_invoice: @durable | @pre amount > 0.0

Diff vs. verlo.approved:
  (no behavioral changes — matches approved view)
~~~

As elsewhere in this view, `verlo serve` also exposes every function under `POST /fn/<name>`;
the route list above shows declared routes only.

[`app-expanded.verlo`](app-expanded.verlo) simulates an agent change: it points `GET /projects`
at the AI summary handler and raises the model budget from $0.02 / 3000ms to $0.10 / 5000ms.
It passes the static safety checks, but it exceeds the approved view:

~~~bash
node packages/cli/dist/main.js check examples/saas-tenant-api/app-expanded.verlo --approved examples/saas-tenant-api/verlo.approved
~~~

Exit code 1:

~~~text
examples/saas-tenant-api/app-expanded.verlo:110:1: error[E900_EXCEEDS_APPROVED_VIEW]: Module 'saas_tenant_api' exceeds its approved behavioral view (10 unapproved expansions):
  + [ai_budget] max AI cost in 'summarize_invoice' rose from $0.02 to $0.1
  + [ai_budget] max AI timeout in 'summarize_invoice' rose from 3000ms to 5000ms
  + [route] route GET /projects handler changed from 'list_projects_handler' to 'summarize_invoice'
  + [route] route GET /projects gained effect 'net'
  + [route] route GET /projects gained capability 'LlmCap<0.1, 5000>'
  + [route] route GET /projects max AI cost rose from $0 to $0.1
  + [route] route GET /projects max AI timeout rose from 0ms to 5000ms
  + [route] route POST /invoices/summary gained capability 'LlmCap<0.1, 5000>'
  + [route] route POST /invoices/summary max AI cost rose from $0.02 to $0.1
  + [route] route POST /invoices/summary max AI timeout rose from 3000ms to 5000ms
    |
110 | fn summarize_invoice(cap llm: LlmCap<0.10, 5000>, prompt: str) -> InvoiceSummary
    | ^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^
    = hint: Revert the unapproved capability/effect expansion, or inspect and approve it with 'verlo review --approve <file|dir>'.
~~~

To try approving a change without modifying the committed example:

~~~bash
mkdir -p /tmp/verlo-saas
cp examples/saas-tenant-api/app.verlo /tmp/verlo-saas/app.verlo
node packages/cli/dist/main.js review /tmp/verlo-saas/app.verlo --approve
cp examples/saas-tenant-api/app-expanded.verlo /tmp/verlo-saas/app.verlo
node packages/cli/dist/main.js review /tmp/verlo-saas/app.verlo
node packages/cli/dist/main.js check /tmp/verlo-saas/app.verlo --require-approved   # exits 1
node packages/cli/dist/main.js review /tmp/verlo-saas/app.verlo --approve             # after a human reviews the diff
node packages/cli/dist/main.js check /tmp/verlo-saas/app.verlo --require-approved   # passes
rm -rf /tmp/verlo-saas
~~~

In CI, use `verlo check --project <dir>` so that missing approvals fail.
See [approval enforcement and CODEOWNERS](../../docs/APPROVALS.md).

## Run it from a fresh clone

```bash
git clone https://github.com/Yosefnoorani/Verlo.git
cd Verlo
npm install
npm run build

# 1. The good version compiles
node packages/cli/dist/main.js check examples/saas-tenant-api/app.verlo
ok  examples/saas-tenant-api/app.verlo

# 2. Each AI-style mistake is rejected (each command exits 1)
node packages/cli/dist/main.js check examples/saas-tenant-api/broken/01-cross-tenant-leak.verlo
node packages/cli/dist/main.js check examples/saas-tenant-api/broken/02-dropped-capability.verlo
node packages/cli/dist/main.js check examples/saas-tenant-api/broken/03-ai-budget-exceeded.verlo
node packages/cli/dist/main.js check examples/saas-tenant-api/broken/04-ai-without-budget.verlo

# Optional: a capability/security audit of the module
node packages/cli/dist/main.js view examples/saas-tenant-api/app.verlo
```

### Run the API

```bash
node packages/cli/dist/main.js serve examples/saas-tenant-api/app.verlo --port 3000 --db ./saas.db
```

In another terminal, create data for two tenants. `verlo serve` serves the declared
routes (`GET /projects`, `POST /invoices`, `POST /invoices/summary`) and also exposes
every function as `POST /fn/<name>`. The tenant comes from the `x-verlo-tenant` header.
Route arguments can be positional (`{"args":[...]}`, same as `/fn/`) or named after the
handler parameters:

```bash
curl -s -X POST localhost:3000/fn/create_project -H 'content-type: application/json' -H 'x-verlo-tenant: acme' -d '{"args":["p1","Website redesign"]}'
curl -s -X POST localhost:3000/fn/create_invoice -H 'content-type: application/json' -H 'x-verlo-tenant: acme' -H 'x-idempotency-key: inv-1' -d '{"args":["inv1","p1",1200]}'
curl -s -X POST localhost:3000/fn/create_invoice -H 'content-type: application/json' -H 'x-verlo-tenant: acme' -d '{"args":["inv2","p1",450]}'
curl -s -X POST localhost:3000/fn/create_project -H 'content-type: application/json' -H 'x-verlo-tenant: globex' -d '{"args":["p9","Payroll migration"]}'
curl -s -X POST localhost:3000/fn/create_invoice -H 'content-type: application/json' -H 'x-verlo-tenant: globex' -d '{"args":["inv9","p9",800]}'

# the same kind of write through the declared route POST /invoices, with named arguments
curl -s -X POST localhost:3000/invoices -H 'content-type: application/json' -H 'x-verlo-tenant: acme' -d '{"id":"inv4","project":"p1","amount":75}'
```

Each tenant only sees its own rows. The declared routes use the same tenant handling:

```text
$ curl -s localhost:3000/projects -H 'x-verlo-tenant: acme'
{"ok":true,"value":[{"id":"p1","tenant":"acme","name":"Website redesign"}],"replayed":false,"logs":[],"error":null}

$ curl -s localhost:3000/projects -H 'x-verlo-tenant: globex'
{"ok":true,"value":[{"id":"p9","tenant":"globex","name":"Payroll migration"}],"replayed":false,"logs":[],"error":null}

# the budgeted AI summary through its declared route
$ curl -s -X POST localhost:3000/invoices/summary -H 'content-type: application/json' -H 'x-verlo-tenant: acme' -d '{"prompt":"Summarize invoice inv1"}'
{"ok":true,"value":{"schema":"InvoiceSummary","text":"inferred"},"replayed":false,"logs":[],"error":null}

# unknown route
$ curl -s localhost:3000/customers -H 'x-verlo-tenant: acme'
{"ok":false,"error":"not found"}
```

And through `/fn/`:

```text
$ curl -s -X POST localhost:3000/fn/list_invoices_handler -H 'x-verlo-tenant: acme'
{"ok":true,"value":[{"id":"inv1","tenant":"acme","project":"p1","amount":1200,"status":"open"},{"id":"inv2","tenant":"acme","project":"p1","amount":450,"status":"open"},{"id":"inv4","tenant":"acme","project":"p1","amount":75,"status":"open"}],"replayed":false,"logs":[],"error":null}

$ curl -s -X POST localhost:3000/fn/list_invoices_handler -H 'x-verlo-tenant: globex'
{"ok":true,"value":[{"id":"inv9","tenant":"globex","project":"p9","amount":800,"status":"open"}],"replayed":false,"logs":[],"error":null}

# globex asks for acme's invoice inv1 by id
$ curl -s -X POST localhost:3000/fn/get_invoice_handler -H 'content-type: application/json' -H 'x-verlo-tenant: globex' -d '{"args":["inv1"]}'
{"ok":true,"value":{"err":"not_found"},"replayed":false,"logs":[],"error":null}

# no tenant header on a tenant-scoped handler
$ curl -s -X POST localhost:3000/fn/list_invoices_handler
{"ok":false,"value":null,"replayed":false,"logs":[],"error":"x-verlo-tenant is required"}

# the budgeted AI summary (the reference runtime returns a stub inference)
$ curl -s -X POST localhost:3000/fn/summarize_invoice -H 'content-type: application/json' -H 'x-verlo-tenant: acme' -d '{"args":["Summarize invoice inv1"]}'
{"ok":true,"value":{"schema":"InvoiceSummary","text":"inferred"},"replayed":false,"logs":[],"error":null}

# @pre amount > 0.0 is enforced at runtime
$ curl -s -X POST localhost:3000/fn/create_invoice -H 'content-type: application/json' -H 'x-verlo-tenant: acme' -d '{"args":["inv3","p1",-5]}'
{"ok":false,"value":null,"replayed":false,"logs":[],"error":"E230_CONTRACT_PRE: amount > 0.0"}

# retrying with the same x-idempotency-key replays instead of inserting twice
$ curl -s -X POST localhost:3000/fn/create_invoice -H 'content-type: application/json' -H 'x-verlo-tenant: acme' -H 'x-idempotency-key: inv-1' -d '{"args":["inv1","p1",1200]}'
{"ok":true,"value":{"id":"inv1","tenant":"acme","project":"p1","amount":1200,"status":"open"},"replayed":true,"logs":[],"error":null}
```

`verlo serve` refuses to start on any broken variant, for example:

```text
$ node packages/cli/dist/main.js serve examples/saas-tenant-api/broken/01-cross-tenant-leak.verlo --port 3000
Error: refusing to serve .../broken/01-cross-tenant-leak.verlo: E430_TENANT_ISOLATION tenant-scoped table 'invoices' queried without tenant=ctx.tenant
```

`verlo run` also works, but it calls functions with default arguments (`"x"` for `str`,
`1` for `f64`), so `serve` is the better way to try real inputs:

```bash
node packages/cli/dist/main.js run examples/saas-tenant-api/app.verlo --fn create_invoice --db ./run.db --tenant acme
node packages/cli/dist/main.js build examples/saas-tenant-api/app.verlo -o /tmp/saas.vrb
```

## The broken variants and the real diagnostics

All output below is copied from `verlo check` runs on these files.

### 1. Cross-tenant data leak

An agent "simplifies" `get_invoice` and drops `and tenant = ctx.tenant`:

```diff
 query get_invoice(id: str) -> invoices {
-  select id, tenant, project, amount, status from invoices where id = $id and tenant = ctx.tenant
+  select id, tenant, project, amount, status from invoices where id = $id
 }
```

```text
$ node packages/cli/dist/main.js check examples/saas-tenant-api/broken/01-cross-tenant-leak.verlo
examples/saas-tenant-api/broken/01-cross-tenant-leak.verlo:35:1: error[E430_TENANT_ISOLATION]: tenant-scoped table 'invoices' queried without tenant=ctx.tenant
   |
35 | query get_invoice(id: str) -> invoices {
   | ^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^
   = hint: Add `and tenant = ctx.tenant` to the query where clause.
```

The same check rejects `tenant = $tenant` (a tenant id passed in by the caller) and
inserts that write `$tenant` instead of `ctx.tenant`.

### 2. Authorization capability dropped after a refactor

An agent moves `list_invoices_handler` and loses its capability parameter:

```diff
-fn list_invoices_handler(cap invoices: Table<invoices>) -> invoices
+fn list_invoices_handler() -> invoices
```

```text
$ node packages/cli/dist/main.js check examples/saas-tenant-api/broken/02-dropped-capability.verlo
examples/saas-tenant-api/broken/02-dropped-capability.verlo:82:3: error[E410_CAPABILITY_DENIED]: query 'list_invoices' touches table 'invoices' without a Table cap
   |
82 |   %0 = db.query list_invoices
   |   ^^^^^^^^^^^^^^^^^^^^^^^^^^^
   = hint: Add parameter 'cap invoices: Table<invoices>' to list_invoices_handler.
```

In Verlo, authorization to touch a resource is an object capability that must be declared
and threaded through callers. There are no user roles in v0.1 (see limitations).

### 3. AI call with a budget that is too small

The summary endpoint is refactored to call a shared model helper that requires
`LlmCap<0.02, 3000>`, but the endpoint is only granted `LlmCap<0.005, 1500>`:

```diff
-fn summarize_invoice(cap llm: LlmCap<0.02, 3000>, prompt: str) -> InvoiceSummary
+fn summarize_invoice(cap llm: LlmCap<0.005, 1500>, prompt: str) -> InvoiceSummary
 {
-  %0 = ai.infer<InvoiceSummary> llm prompt
+  %0 = call summarize_with_model llm prompt
   ret %0
 }
+
+@mode(mem=own, fx=net, conc=async)
+fn summarize_with_model(cap llm: LlmCap<0.02, 3000>, prompt: str) -> InvoiceSummary
+{
+  %0 = ai.infer<InvoiceSummary> llm prompt
+  ret %0
+}
```

```text
$ node packages/cli/dist/main.js check examples/saas-tenant-api/broken/03-ai-budget-exceeded.verlo
examples/saas-tenant-api/broken/03-ai-budget-exceeded.verlo:112:3: error[E410_CAPABILITY_DENIED]: call to summarize_with_model requires capability LlmCap<0.02, 3000> for 'llm'
    |
112 |   %0 = call summarize_with_model llm prompt
    |   ^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^
    = hint: Pass a matching cap argument for 'llm'.
```

A caller can only pass an `LlmCap` whose cost and latency limits are at least what the
callee requires, so a budget cannot be widened by calling through a helper.

### 4. Bonus: AI call with no budget at all

```diff
-fn summarize_invoice(cap llm: LlmCap<0.02, 3000>, prompt: str) -> InvoiceSummary
+fn summarize_invoice(prompt: str) -> InvoiceSummary
 {
-  %0 = ai.infer<InvoiceSummary> llm prompt
+  %0 = ai.infer<InvoiceSummary> prompt
   ret %0
 }
```

```text
$ node packages/cli/dist/main.js check examples/saas-tenant-api/broken/04-ai-without-budget.verlo
examples/saas-tenant-api/broken/04-ai-without-budget.verlo:112:3: error[E710_AI_BUDGET_REQUIRED]: ai.infer requires an LlmCap<max_cost, timeout> parameter
    |
112 |   %0 = ai.infer<InvoiceSummary> prompt
    |   ^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^
    = hint: Add `cap llm: LlmCap<0.02, 3000>` (or another positive budget) to the function.
```

An `LlmCap` with a zero budget (`LlmCap<0, 0>`), or an `LlmCap` parameter that is not
marked `cap`, is rejected too. A misspelled schema such as `ai.infer<InvoiceSumary>` is
rejected with `E200_TYPE`.

## Fix the broken variants

`verlo fix` prints the repaired source; with `--write` it changes the file. Try it on copies:

~~~bash
mkdir -p /tmp/verlo-saas-fix
cp examples/saas-tenant-api/broken/* /tmp/verlo-saas-fix/
node packages/cli/dist/main.js fix /tmp/verlo-saas-fix/01-cross-tenant-leak.verlo --write
node packages/cli/dist/main.js fix /tmp/verlo-saas-fix/02-dropped-capability.verlo --write
node packages/cli/dist/main.js fix /tmp/verlo-saas-fix/04-ai-without-budget.verlo --write
node packages/cli/dist/main.js check /tmp/verlo-saas-fix/01-cross-tenant-leak.verlo /tmp/verlo-saas-fix/02-dropped-capability.verlo /tmp/verlo-saas-fix/04-ai-without-budget.verlo
node packages/cli/dist/main.js fix /tmp/verlo-saas-fix/03-ai-budget-exceeded.verlo --write   # exits 1, no automatic fix
rm -rf /tmp/verlo-saas-fix
~~~

The copies are outside the approved project, so `verlo check` prints a warning that they have
no approval. Variants 1, 2, and 4 are restored exactly to `app.verlo`. Variant 3 is left
unchanged because choosing a budget is a product decision.

## TypeScript + Zod + ESLint vs Verlo

This compares what each toolchain reports **by default, at compile/lint time**, for the
mistakes above. TypeScript, Zod and ESLint are all extensible, so the right-hand column is
about defaults and typical setups, not about what is theoretically impossible.

| Mistake | TypeScript | Zod | ESLint (default + typescript-eslint recommended) | Verlo (compile time) |
|---|---|---|---|---|
| Query on a tenant table without a tenant filter | Not caught: a SQL string or query-builder call is just a string/value | Not caught: Zod validates data shapes, not queries | Not caught by default; needs a custom rule or a DB layer that forces tenant scoping (e.g. Postgres row-level security) | `E430_TENANT_ISOLATION` |
| Tenant id taken from a request parameter instead of the request context | Not caught | Not caught | Not caught by default | `E430_TENANT_ISOLATION` (only `ctx.tenant` counts) |
| Handler loses the authorization/capability it needs | Not caught unless you model permissions in the type system yourself (e.g. branded capability types threaded through every call) | Not caught | Not caught by default | `E410_CAPABILITY_DENIED` |
| Model call without a cost/latency budget | Not caught | Not caught | Not caught by default | `E710_AI_BUDGET_REQUIRED` |
| Helper called with a smaller LLM budget than it requires | Not caught | Not caught | Not caught by default | `E410_CAPABILITY_DENIED` |
| Model output that does not match the declared schema | Caught if you type and validate the response | Caught **at runtime** when parsing the response | Not caught | Schema must be declared (`E200_TYPE`); the reference runtime does **not** validate model output against the schema fields |
| Wrong argument types, unknown names | Caught | n/a | Partly | Caught (`E200_*`) |
| Secret written to logs | Not caught | Not caught | Not caught by default | `E420_SECRET_LEAK` |
| Query inside a loop (N+1) | Not caught | Not caught | Not caught by default | `E510_DB_N_PLUS_ONE` |

### What Verlo does not do yet

- **No authentication or user roles.** `ctx.tenant` is supplied by the host: the
  `x-verlo-tenant` header in `verlo serve`, or `--tenant` in `verlo run`. Nothing in v0.1
  verifies that the caller is allowed to act as that tenant. Put a real auth layer in
  front, or treat the server as trusted-network only.
- **The LLM budget is a capability check, not a static cost analysis.** The compiler
  requires a positive `LlmCap` and checks budgets passed between functions. Actual spend is
  metered at runtime (each `ai.infer` costs 0.001 in the reference runtime, which returns a
  stub response instead of calling a model). The latency limit is part of the capability
  type; it is not measured by the compiler.
- **Runtime returns one row for plain selects.** A `select` without `join`, `group by` or
  `limit` returns only the first matching row, which is why the list queries here use
  `limit 100`.
- **`verlo fix` does not repair every diagnostic.** It repairs variants 1, 2 and 4
  automatically. For variant 3 (a budget that is too small) it offers no fix and leaves
  the file unchanged, because the right budget is a product decision; apply the hint by
  hand.
- **The approval view lists declared routes.** `verlo serve` also exposes every function as
  `POST /fn/<name>`. Those functions' capabilities are listed in the view, but they are not
  shown as declared routes.
- **Verlo is a separate language.** Using these checks means writing the backend (or the
  sensitive parts of it) in Verlo, not adding a plugin to an existing TypeScript codebase.

## Tests

`packages/cli/test/saas-tenant-api.test.mjs` runs as part of `npm test`. It asserts that
`app.verlo` passes `verlo check`, that each broken variant fails with exactly the expected
diagnostic code, that `verlo serve` refuses the broken variants, and that the diagnostic
blocks in this README match the real CLI output.
