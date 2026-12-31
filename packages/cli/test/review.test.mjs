import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const cli = resolve(root, "packages/cli/dist/main.js");

function runCli(args) {
  return spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });
}

test("verlo review prints human-readable view and --json", () => {
  const rText = runCli(["review", resolve(root, "examples/approval-view/app.verlo")]);
  assert.equal(rText.status, 0, rText.stderr);
  assert.match(rText.stdout, /VERLO APPROVAL VIEW — module billing_service/);
  assert.match(rText.stdout, /GET\s+\/invoices/);
  assert.match(rText.stdout, /invoices: read | tenant-scoped/);

  const rJson = runCli(["review", resolve(root, "examples/approval-view/app.verlo"), "--json"]);
  assert.equal(rJson.status, 0, rJson.stderr);
  const parsed = JSON.parse(rJson.stdout);
  assert.equal(parsed.view.module, "billing_service");
  assert.equal(parsed.view.maxAiCostPerCallUsd, 0.02);
});

test("verlo review --approve writes verlo.approved and verlo check enforces E900_EXCEEDS_APPROVED_VIEW", () => {
  const dir = mkdtempSync(join(tmpdir(), "verlo-review-test-"));
  try {
    const appPath = join(dir, "app.verlo");
    copyFileSync(resolve(root, "examples/approval-view/app.verlo"), appPath);

    // 1. Approve baseline
    const approveRes = runCli(["review", "--approve", appPath]);
    assert.equal(approveRes.status, 0, approveRes.stderr);
    const lockPath = join(dir, "verlo.approved");
    assert.ok(existsSync(lockPath), "expected verlo.approved to be written");
    const lock = JSON.parse(readFileSync(lockPath, "utf8"));
    assert.equal(lock.format, "verlo-approval-view");
    assert.ok(lock.modules["app.verlo"]);

    // 2. Check baseline passes
    const okCheck = runCli(["check", appPath]);
    assert.equal(okCheck.status, 0, okCheck.stdout + okCheck.stderr);
    assert.match(okCheck.stdout, /^ok\s+/m);

    // 3. Replace with expanded version -> check must fail with E900_EXCEEDS_APPROVED_VIEW
    copyFileSync(resolve(root, "examples/approval-view/app-expanded.verlo"), appPath);
    const failCheck = runCli(["check", appPath]);
    assert.equal(failCheck.status, 1, "expected expanded code to fail check");
    assert.match(failCheck.stdout, /E900_EXCEEDS_APPROVED_VIEW/);
    assert.match(failCheck.stdout, /payments/);
    assert.match(failCheck.stdout, /api.x.com/);
    assert.match(failCheck.stdout, /rose from \$0\.02 to \$0\.05/);

    // 4. --json check also returns structured E900 diagnostic
    const failJson = runCli(["check", appPath, "--json"]);
    assert.equal(failJson.status, 1);
    const report = JSON.parse(failJson.stdout);
    assert.equal(report.status, "error");
    assert.ok(report.diagnostics.some((d) => d.code === "E900_EXCEEDS_APPROVED_VIEW"));

    // 5. verlo review shows semantic diff against verlo.approved
    const diffReview = runCli(["review", appPath]);
    assert.equal(diffReview.status, 0);
    assert.match(diffReview.stdout, /Diff vs. verlo.approved:/);
    assert.match(diffReview.stdout, /\[\+\] EXCEEDS/);

    // 6. --no-approval skips lockfile enforcement
    const bypassCheck = runCli(["check", appPath, "--no-approval"]);
    assert.equal(bypassCheck.status, 0, bypassCheck.stdout + bypassCheck.stderr);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("verlo review supports directory targets", () => {
  const r = runCli(["review", resolve(root, "examples/approval-view"), "--json"]);
  assert.equal(r.status, 0, r.stderr);
  const data = JSON.parse(r.stdout);
  assert.ok(Array.isArray(data.modules));
  assert.ok(data.modules.some((m) => m.file === "app.verlo"));
  assert.ok(data.modules.some((m) => m.file === "app-expanded.verlo"));
});
