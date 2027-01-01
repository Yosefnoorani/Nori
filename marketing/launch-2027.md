<!-- Copy only the content inside each post block when publishing. -->
# Verlo launch copy — 2027

Prepared for review. Nothing in this file has been published. Every X post needs Yosef's approval before publishing.

## 1. X thread

Each post must stay within 280 characters. Counts below treat each URL as 23 characters, as X does. The first post is an excerpt of the real compiler output.

### Post 1/6 (187 characters)

```text
An AI agent added an export to this app. Verlo stopped it:

error[E900_EXCEEDS_APPROVED_VIEW]
+ new outbound host: 'api.x.com'
+ new public route: POST /admin/export -> export_to_external
```

Media: attach a screenshot of the full `E900_EXCEEDS_APPROVED_VIEW` output from the main README, or `assets/verlo-demo.mp4` (32 seconds; shows the `E430` tenant rejection and fix).

### Post 2/6 (202 characters)

```text
Meet Verlo, an open-source general-purpose language for AI agents.

The agent writes code faster because the language handles security. The developer approves a capability view instead of reading lines.
```

Media: no attachment, or a screenshot of the approval view. Do not use the current assets/social-preview.png; it shows older benchmark claims.

### Post 3/6 (250 characters)

```text
What does the developer approve? A view the compiler derives from the code:

- invoices: read | tenant-scoped (ctx.tenant)
- AI budget: $0.02 USD, 3000ms
- Outbound network: none

If a later change expands it, the compiler shows exactly what changed.
```

Media: no attachment, or a screenshot of the `verlo review` output from the main README.

### Post 4/6 (198 characters)

```text
Unsafe code fails even before approval. Here an agent dropped the tenant filter from an invoice query:

error[E430_TENANT_ISOLATION]: tenant-scoped table 'invoices' queried without tenant=ctx.tenant
```

Media: `assets/verlo-demo.mp4` if it was not attached to post 1; otherwise no attachment.

### Post 5/6 (216 characters)

```text
Blood and Anthropic's Rattle are impressive projects. Verlo focuses on what the human approves: a plain capability summary, rather than the source code or a formal contract. Rattle's formal guarantees go much deeper.
```

Media: no attachment.

### Post 6/6 (179 characters)

```text
Verlo v0.1 is an early prototype. The approval view and security checks work today; full WebAssembly and native backends are on the roadmap.

Try it (MIT): https://github.com/Yosefnoorani/Verlo
```

Media: no attachment; the repository link provides the preview.


## 2. Show HN

Note for posting: submit the repository as the link, or submit this as a text post. Hacker News text fields do not render Markdown; indent code and output by two spaces when pasting.

**Title:** Show HN: Verlo – approve what AI-written code can do instead of reading it

**Body:**

````markdown
I built Verlo because AI agents are writing more code than people can reasonably read, and the mistakes I worry about are often ones that still type-check. Verlo is an open-source (MIT), general-purpose language designed for this: the agent writes code faster because the language handles security, and the developer approves a capability view instead of reading lines.

Run `verlo review` and the compiler derives a summary of what the program can do. Save it with `verlo review --approve` as `verlo.approved`. Later changes that reduce access pass; changes that expand access fail until the new view is approved.

### Example: a multi-tenant invoicing API

Here is the complete [SaaS invoice example](https://github.com/Yosefnoorani/Verlo/blob/main/examples/saas-tenant-api/app.verlo). Agents write this flat SSA; people review the generated view instead.

```text
mod saas_tenant_api

@intent "Multi-tenant invoicing API: projects and invoices per tenant, plus a budgeted AI summary"

schema InvoiceSummary {
  text: str
}

table projects {
  id: str pk
  tenant: str tenant
  name: str
}

table invoices {
  id: str pk
  tenant: str tenant
  project: str
  amount: f64
  status: str
}

query list_projects() -> projects {
  select id, tenant, name from projects where tenant = ctx.tenant order by name asc limit 100
}

query insert_project(id: str, name: str) -> projects {
  insert into projects(id, tenant, name) values($id, ctx.tenant, $name)
}

query list_invoices() -> invoices {
  select id, tenant, project, amount, status from invoices where tenant = ctx.tenant order by id asc limit 100
}

query get_invoice(id: str) -> invoices {
  select id, tenant, project, amount, status from invoices where id = $id and tenant = ctx.tenant
}

query insert_invoice(id: str, project: str, amount: f64, status: str) -> invoices {
  insert into invoices(id, tenant, project, amount, status) values($id, ctx.tenant, $project, $amount, $status)
}

query invoices_with_project() -> invoices {
  select id, project, amount, status from invoices where tenant = ctx.tenant and projects.tenant = ctx.tenant join projects on project = id
}

route list_projects_route {
  method "GET"
  path "/projects"
  handler list_projects_handler
}

route create_invoice_route {
  method "POST"
  path "/invoices"
  handler create_invoice
}

route summarize_invoice_route {
  method "POST"
  path "/invoices/summary"
  handler summarize_invoice
}

@mode(mem=own, fx=db_read, conc=async)
fn list_projects_handler(cap projects: Table<projects>) -> projects
{
  %0 = db.query list_projects
  ret %0
}

@mode(mem=own, fx=db_write, conc=async)
fn create_project(cap projects: Table<projects>, id: str, name: str) -> projects
{
  %0 = db.query insert_project id name
  ret %0
}

@mode(mem=own, fx=db_read, conc=async)
fn list_invoices_handler(cap invoices: Table<invoices>) -> invoices
{
  %0 = db.query list_invoices
  ret %0
}

@mode(mem=own, fx=db_read, conc=async)
fn get_invoice_handler(cap invoices: Table<invoices>, id: str) -> invoices
{
  %0 = db.query get_invoice id
  ret %0
}

@mode(mem=own, fx=db_write, conc=async)
@durable
fn create_invoice(cap invoices: Table<invoices>, id: str, project: str, amount: f64) -> invoices
  @pre amount > 0.0
{
  %0 = db.query insert_invoice id project amount "open"
  ret %0
}

@mode(mem=own, fx=db_read, conc=async)
fn invoices_by_project(cap invoices: Table<invoices>, cap projects: Table<projects>) -> invoices
{
  %0 = db.query invoices_with_project
  ret %0
}

@mode(mem=own, fx=net, conc=async)
fn summarize_invoice(cap llm: LlmCap<0.02, 3000>, prompt: str) -> InvoiceSummary
{
  %0 = ai.infer<InvoiceSummary> llm prompt
  ret %0
}
```

If an agent drops `and tenant = ctx.tenant` from `get_invoice`, the compiler rejects the program. This is the actual output:

```text
examples/saas-tenant-api/broken/01-cross-tenant-leak.verlo:35:1: error[E430_TENANT_ISOLATION]: tenant-scoped table 'invoices' queried without tenant=ctx.tenant
   |
35 | query get_invoice(id: str) -> invoices {
   | ^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^
   = hint: Add `and tenant = ctx.tenant` to the query where clause.
```

This is the actual approval view for the correct program:

```text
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
```

Now suppose a valid change points `GET /projects` at the AI summary handler and raises the model budget. The compiler compares it with the approved view and reports:

```text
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
```

In CI, `verlo check --project` fails if approval is missing. The lockfile itself needs repository protection: CODEOWNERS plus branch protection, so an agent can't just approve its own expansion.

### Compared with Blood and Rattle

[Blood](https://github.com/anomalyco/blood), from Anomaly, is an impressive general-purpose systems language. It compiles to native code and WebAssembly, checks ownership without a garbage collector, and declares services and errors with `needs` and `fails`; developers still review the source. Anthropic's [Rattle](https://github.com/anthropics/rattle) also aims to free people from reading implementations, and goes much deeper: people approve `requires`/`ensures` contracts in the AnTT proof assistant, and the agent supplies proofs that are verified down to x86. Rattle is a research preview that Anthropic says is not maintained. Verlo asks the reviewer to approve something simpler: a readable list of data, tenant scope, routes, network hosts, secrets, and model budgets. That proves much less than Rattle, but it doesn't require formal-methods expertise. [Jacquard](https://research.friendmachine.co/jacquard/) is closely related as well, with inferred effects, manifests, and structural diffs for model-written code.

### Current limitations

Verlo v0.1 is an early prototype, not ready for production. It runs on a TypeScript runtime; only numeric code compiles to WebAssembly today. Full WebAssembly and native backends, ownership-based memory management, and general capabilities for files, network, and environment are designed in the [v2 RFC](https://github.com/Yosefnoorani/Verlo/blob/main/docs/design/VERLO-V2.md) but not built yet. The compiler has no formal soundness proof or security audit, and the view says nothing about whether the business logic inside the approved boundaries is correct.

There is no built-in authentication: the host supplies the tenant, and the dev server also exposes every function under `POST /fn/<name>`. The reference runtime uses a stub for model calls; the budget check verifies the declared capability, and real latency is not enforced.

### Links

- Repository: https://github.com/Yosefnoorani/Verlo
- Full invoice example: https://github.com/Yosefnoorani/Verlo/tree/main/examples/saas-tenant-api
- Approval example: https://github.com/Yosefnoorani/Verlo/tree/main/examples/approval-view
- Design and roadmap: https://github.com/Yosefnoorani/Verlo/blob/main/docs/design/VERLO-V2.md
- Demo video (tenant rejection and fix): https://github.com/Yosefnoorani/Verlo/blob/main/assets/verlo-demo.mp4
- Browser playground: https://yosefnoorani.github.io/Verlo/

I'd like feedback on whether a capability view like this would be enough for you to approve an agent's change, and what's missing from it.
````


## 3. Reddit

Post one version first and wait a few days before posting the other. Choose a flair when submitting. The direct Reddit rules pages could not be opened, so the rules below come from indexed moderator posts and Reddit search results checked on 2027-01-01; recheck the sidebar before posting. Do not ask others to upvote.

Avoid r/vibecoding (developer tools need prior moderator approval) and r/AI_Agents (project links are limited to a weekly thread).

### 3a. r/sideprojects

**Rules:** The moderator post on [new rules for r/sideprojects](https://reddit.com/r/sideprojects/comments/1ld5xve/my_side_project_rsideprojects_new_rules_and_an/) allows sharing your own project, but bans spam and excessive self-promotion. Repost only after significant changes, use a flair, and don't astroturf. Use **r/sideprojects** (plural).

**Title:** I built a programming language where you approve what AI-written code can do

````markdown
I wanted to try a different approach to reviewing code written by AI agents, so I built an open-source language called Verlo. The idea is that the agent writes code faster because the language handles security, and the developer approves a capability view instead of reading lines.

When you run `verlo review`, it shows what the app can actually do: which tables it reads or writes, whether the data is limited to the current customer, which routes are public, which external hosts it contacts, and how much it can spend on model calls. You save that as an approval. If the agent later adds a new external host or increases a budget, the compiler stops the change and shows the difference.

For example, this is part of a real error:

```text
error[E900_EXCEEDS_APPROVED_VIEW]
+ [table] new table access: 'payments' (write, tenant-scoped)
+ [network] new outbound host: 'api.x.com'
+ [ai_budget] max AI cost in 'summarize_invoice' rose from $0.02 to $0.05
+ [route] new public route: POST /admin/export -> export_to_external
```

It's an early prototype. The approval flow and checks work now, but it runs on TypeScript; full WebAssembly and native compilation are still plans. It's free and MIT licensed.

Repo: https://github.com/Yosefnoorani/Verlo
Try the browser playground: https://yosefnoorani.github.io/Verlo/

If you build with AI coding tools, would something like this make you more comfortable shipping what they write?
````

### 3b. r/LLMDevs

**Rules:** The moderator [rule update](https://www.reddit.com/r/LLMDevs/comments/1mvuw5x/community_rule_update_clarifying_our/) allows free, open-source projects to be posted without prior moderator approval. Commercial or open-core projects need approval. Disguised advertising is not allowed, so say that I made it.

**Title:** What would you need to see before approving agent-written code without reading it? I built a compiler experiment

````markdown
I'm the author of Verlo, a free MIT-licensed language I'm working on. It's meant for a world where agents write the code and people only decide what that code is allowed to do.

My concern with agents is less about syntax errors and more about changes that work but quietly expand access: a dropped tenant filter, a new outbound request, or an existing route that now points to a different handler.

Verlo derives a capability view from the program and stores the approved version in `verlo.approved`. The compiler then compares later versions against it. It tracks each route's handler and the capabilities, effects, and tables reachable from that handler. Separately, it rejects some mistakes outright, such as querying a tenant-scoped table without a tenant filter or logging a secret. Diagnostics are structured JSON with fix hints, and there's an MCP server, so the agent can repair its own code.

Cap expansion is different: the agent can't expand its approved authority without changing the approval file, which you can protect with CODEOWNERS and required reviews.

I know this overlaps with other work. Blood (from Anomaly) is a systems language with typed services and errors. Anthropic's Rattle has people approve formal contracts and proves much more. Jacquard also uses effects and manifests to review model-written code. What I'm trying to make is a review interface that a tech lead can read without writing proofs.

Limitations: it's v0.1, there's no formal proof that the checker is sound, the AI calls in the reference runtime are stubs, and the dev server doesn't provide authentication. Full WebAssembly and native backends are planned, not built.

https://github.com/Yosefnoorani/Verlo

The example I use to test it is here: https://github.com/Yosefnoorani/Verlo/tree/main/examples/saas-tenant-api

How are you reviewing agent-written code today? Would a capability summary be useful to you, or is it missing something essential?
````

## 4. LinkedIn

### English

````markdown
What if, instead of reading every line an AI agent writes, you approved what that code is allowed to do?

I'm building Verlo, an open-source, general-purpose programming language for a world where AI agents write the code. The agent writes code faster because the language handles security. The developer approves a capability view instead of reading lines.

The compiler derives that view itself: which data the program accesses and whose data it is, which routes it exposes, which external services it contacts, which secrets it handles, and how much its model calls may cost. If a later change expands those permissions, Verlo blocks it and shows the difference.

For engineering teams, the goal is to give developers and tech leads a clear way to decide what an agent can ship, without having to read every implementation detail. I haven't measured how much review time this saves yet, and that's one of the things I want to learn.

Verlo v0.1 is an early prototype. The capability view and security checks work today; full WebAssembly and native backends are on the roadmap.

Would your team be comfortable approving an agent's change based on a view like this?

https://github.com/Yosefnoorani/Verlo
````

### עברית

````markdown
מה אם במקום לקרוא כל שורה שסוכן AI כותב, היינו מאשרים רק מה מותר לקוד הזה לעשות?

אני בונה את Verlo, שפת תכנות כללית בקוד פתוח, לעולם שבו סוכני AI כותבים את הקוד. הסוכן כותב קוד מהר יותר כי השפה מטפלת באבטחה. המפתח מאשר תצוגת הרשאות במקום לקרוא שורות קוד.

הקומפיילר מפיק את התצוגה בעצמו: לאיזה מידע התוכנה ניגשת ולמי הוא שייך, אילו נתיבים היא חושפת, לאילו שירותים חיצוניים היא פונה, באילו סודות היא מטפלת, וכמה יכולות לעלות הקריאות שלה למודלים. אם שינוי מאוחר יותר מרחיב את ההרשאות, Verlo חוסמת אותו ומציגה את ההבדל.

המטרה היא לתת למפתחים ולמובילים טכניים דרך ברורה להחליט מה מותר לסוכן להעלות, בלי לקרוא כל פרט במימוש. עדיין לא מדדתי כמה זמן סקירה זה חוסך, וזה אחד הדברים שאני רוצה ללמוד.

Verlo v0.1 היא אב טיפוס בשלב מוקדם. תצוגת ההרשאות ובדיקות האבטחה עובדות כבר היום; קומפילציה מלאה ל-WebAssembly ולקוד נייטיב נמצאת במפת הדרכים.

האם הצוות שלכם היה מאשר שינוי של סוכן על סמך תצוגה כזו?

https://github.com/Yosefnoorani/Verlo
````

Media for both LinkedIn versions: `assets/verlo-demo.mp4` or `assets/verlo-demo.gif`. Do not use the current `assets/social-preview.png`; it shows older benchmark claims.

## 5. Anticipated Hacker News questions

### Why create a new language?

Adding Verlo means learning a new toolchain, which is a real cost. The reason to put these rules in the language is that the agent can't easily skip them: tenant isolation, capabilities, and model budgets are checked on every program, and the compiler can derive a consistent view from a small, flat representation designed for models. Whether that benefit is worth a new language is something I need to validate with real users.

### How is this different from Blood?

Blood is an impressive general-purpose systems language. It already has native and WebAssembly compilation, ownership without a garbage collector, and declared services (`needs`) and errors (`fails`). Verlo is also aiming to be general-purpose, but its main idea is the review interface: the compiler produces a capability view, and a person approves that view. Blood is much further along in compilation and libraries today.

### How is this different from Rattle?

Rattle is also built around the idea that humans don't need to read implementations, and its guarantees are much deeper. A person approves formal `requires`/`ensures` contracts in AnTT, and the agent provides proofs that are checked through verified backends down to x86-64. Anthropic itself lists making contracts readable to people unfamiliar with AnTT as an open question. Verlo's view is meant for any developer or tech lead: data and tenant ownership, routes, hosts, secrets, and budgets. It doesn't prove that the program computes the right result. Rattle is a research preview and, according to its repository, isn't maintained.

### What about Jacquard?

Jacquard, from FriendMachine, is one of the closest projects. It is a research language for model-written code that infers effects, compares them with an expected manifest, enforces grants at runtime, and provides structural diffs. I should credit it for working on the same review problem. Verlo adds application-level checks out of the box, particularly tenant-scoped tables, outbound hosts per domain, and model-call budgets, and presents them together in one approval view. According to Jacquard's documentation, its 0.3 version doesn't have host allowlists or path-scoped grants. Like Verlo, Jacquard doesn't claim a formal soundness proof.

### Why not TypeScript + Zod + linters?

That's a reasonable choice for an existing codebase, and I'd recommend it, along with database controls like Postgres row-level security, if you can't adopt a new language. Zod validates data at runtime; custom linters and tests can enforce conventions. The difference is that in Verlo these checks are mandatory and built into the compiler, and `verlo.approved` records a derived, whole-program view rather than relying on a set of independently configured rules. A well-configured TypeScript project can still be more mature and safer overall than Verlo is today.

### Why should I trust the view? Is it sound?

You shouldn't trust it blindly. The view is derived by the compiler from the program, including transitive calls, and tests cover the checks and the diff. But Verlo has no formal soundness proof and no security audit, so it is not a proven security boundary. The view also doesn't tell you whether the business logic is correct within the approved permissions. And the compiler can't know who ran `--approve`: protect `verlo.approved` with CODEOWNERS and branch protection, and always use `verlo check --project` in CI so deleting the approval file fails. For now, treat it as an experimental prototype.
