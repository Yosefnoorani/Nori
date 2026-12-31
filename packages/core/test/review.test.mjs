import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  checkAgainstApprovedView,
  deriveApprovalView,
  diffApprovalViews,
  formatApprovalView,
  parse,
} from "../dist/index.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

function loadAst(rel) {
  const src = readFileSync(resolve(root, rel), "utf8");
  const parsed = parse(src);
  assert.ok(parsed.ast, `expected ${rel} to parse`);
  return parsed.ast;
}

test("deriveApprovalView extracts routes, tenant-scoped tables, AI budgets, effects, and capabilities", () => {
  const ast = loadAst("examples/approval-view/app.verlo");
  const view = deriveApprovalView(ast);

  assert.equal(view.module, "billing_service");
  assert.equal(view.routes.length, 2);
  assert.deepEqual(view.routes.map((r) => `${r.method} ${r.path}`), [
    "GET /invoices",
    "POST /invoices/summary",
  ]);
  assert.equal(view.tables.length, 1);
  assert.deepEqual(view.tables[0], {
    name: "invoices",
    hasTenantColumn: true,
    operations: ["read"],
    tenantScoped: true,
    accessedBy: ["list_invoices_handler"],
  });
  assert.equal(view.outboundDomains.length, 0);
  assert.equal(view.maxAiCostPerCallUsd, 0.02);
  assert.equal(view.maxAiTimeoutMs, 3000);
  assert.deepEqual(view.effects, ["db_read", "net"]);
  assert.deepEqual(view.logs, []);

  const text = formatApprovalView(view);
  assert.match(text, /VERLO APPROVAL VIEW — module billing_service/);
  assert.match(text, /invoices: read | tenant-scoped/);
  assert.match(text, /summarize_invoice: ai.infer<InvoiceSummary> <= \$0.02 USD, 3000ms/);
});

test("diffApprovalViews flags widening expansions and emits E900_EXCEEDS_APPROVED_VIEW", () => {
  const beforeAst = loadAst("examples/approval-view/app.verlo");
  const afterAst = loadAst("examples/approval-view/app-expanded.verlo");

  const approved = deriveApprovalView(beforeAst);
  const { diff, diagnostics } = checkAgainstApprovedView(afterAst, approved);

  assert.equal(diff.exceeds, true);
  assert.equal(diagnostics.length, 1);
  assert.equal(diagnostics[0].code, "E900_EXCEEDS_APPROVED_VIEW");
  assert.match(diagnostics[0].message, /payments/);
  assert.match(diagnostics[0].message, /api.x.com/);
  assert.match(diagnostics[0].message, /rose from \$0\.02 to \$0\.05/);
  assert.match(diagnostics[0].message, /POST \/admin\/export/);
  assert.match(diagnostics[0].message, /db_write/);
});

test("diffApprovalViews allows narrowing changes without exceeding approved view", () => {
  const expandedAst = loadAst("examples/approval-view/app-expanded.verlo");
  const narrowedAst = loadAst("examples/approval-view/app.verlo");

  const approved = deriveApprovalView(expandedAst);
  const { diff, diagnostics } = checkAgainstApprovedView(narrowedAst, approved);

  assert.equal(diff.exceeds, false);
  assert.equal(diagnostics.length, 0);
  assert.ok(diff.narrowing.length >= 4);
  assert.ok(diff.narrowing.some((n) => n.message.includes("payments")));
  assert.ok(diff.narrowing.some((n) => n.message.includes("api.x.com")));
  assert.ok(diff.narrowing.some((n) => n.message.includes("lowered from $0.05 to $0.02")));
});

test("deriveApprovalView detects secrets, logs, and unscoped tables", () => {
  const src = `mod sec_demo
table audit {
  id: str pk
  msg: str
}
connector hook {
  domain hook
  allow_secrets true
}
query write_audit(id: str, msg: str) -> audit {
  insert into audit(id, msg) values($id, $msg)
}
@mode(mem=own, fx=net, conc=async)
fn send_hook(cap audit: Table<audit>, cap hook: Domain, token: secret<str>) -> str
{
  log "sending"
  %0 = db.query write_audit "1" "ok"
  %1 = net.post hook "https://hooks.example.com/notify" token
  ret %1
}
`;
  const parsed = parse(src);
  assert.ok(parsed.ast);
  const view = deriveApprovalView(parsed.ast);
  assert.deepEqual(view.logs, ["send_hook"]);
  assert.equal(view.tables[0].tenantScoped, false);
  assert.equal(view.secrets.length, 1);
  assert.equal(view.secrets[0].canLeaveViaNetwork, true);
  assert.equal(view.outboundDomains[0].allowSecrets, true);
});
