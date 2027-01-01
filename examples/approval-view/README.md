# Approval View Example (`verlo review` & `E900_EXCEEDS_APPROVED_VIEW`)

This example demonstrates Verlo's compiler-verified Approval View workflow:

1. **Inspect the baseline view:**
   ```bash
   npm run verlo -- review examples/approval-view/app.verlo
   ```
   Shows that `billing_service` can only read tenant-scoped `invoices` and call `ai.infer<InvoiceSummary>` up to `$0.02 / 3000ms`, with no outbound connectors and no database writes.

2. **Approve the baseline into `verlo.approved`:**
   ```bash
   npm run verlo -- review --approve examples/approval-view/app.verlo
   ```
   Writes `examples/approval-view/verlo.approved`. Running `verlo check examples/approval-view/app.verlo` passes.

3. **Catch an unapproved agent expansion:**
   `app-expanded.verlo` is a valid Verlo program (it passes all static safety checks on its own), **but** it expands what the program can do:
   - writes to a new `payments` table
   - adds outbound host `api.x.com`
   - raises `summarize_invoice` AI budget from `$0.02` to `$0.05`
   - adds `db_write` effect and a new `POST /admin/export` route

   Checking it against the approved lockfile fails with `E900_EXCEEDS_APPROVED_VIEW` and a semantic diff:
   ```bash
   npm run verlo -- check examples/approval-view/app-expanded.verlo --approved examples/approval-view/verlo.approved
   ```

4. **Enforce approval in CI:**
   ~~~bash
   npm run verlo -- check examples/approval-view/app.verlo --require-approved
   ~~~
   For your own application directory, use `verlo check --project <dir>` by default in CI.
   This example directory also contains the unapproved expanded variant, so the command above
   names `app.verlo` directly. Without a lockfile, an ordinary check prints a warning;
   `--require-approved` and `--project` fail with `E901_APPROVAL_REQUIRED`.

Changing a route's handler, or adding capabilities, effects, tables, or outbound hosts to an
existing route, also requires approval. See [approval enforcement and CODEOWNERS](../../docs/APPROVALS.md).
