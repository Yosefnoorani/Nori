import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkSource } from "@verlo/core";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const cli = resolve(root, "packages/cli/dist/main.js");
const dir = "examples/saas-tenant-api";

const broken = [
  { file: `${dir}/broken/01-cross-tenant-leak.verlo`, code: "E430_TENANT_ISOLATION" },
  { file: `${dir}/broken/02-dropped-capability.verlo`, code: "E410_CAPABILITY_DENIED" },
  { file: `${dir}/broken/03-ai-budget-exceeded.verlo`, code: "E410_CAPABILITY_DENIED" },
  { file: `${dir}/broken/04-ai-without-budget.verlo`, code: "E710_AI_BUDGET_REQUIRED" },
];

function run(args) {
  return spawnSync(process.execPath, [cli, ...args], { cwd: root, encoding: "utf8" });
}

function errorCodes(result) {
  return [...new Set(result.diagnostics.filter((d) => d.status === "error").map((d) => d.code))];
}

test("saas-tenant-api: the good app compiles cleanly", () => {
  const result = checkSource(readFileSync(resolve(root, dir, "app.verlo"), "utf8"));
  assert.equal(result.status, "ok", JSON.stringify(result.diagnostics));
  const cliResult = run(["check", `${dir}/app.verlo`]);
  assert.equal(cliResult.status, 0, cliResult.stdout + cliResult.stderr);
  assert.match(cliResult.stdout, /^ok\s/m);
});

for (const { file, code } of broken) {
  test(`saas-tenant-api: ${file} is rejected with ${code}`, () => {
    const result = checkSource(readFileSync(resolve(root, file), "utf8"));
    assert.equal(result.status, "error");
    assert.deepEqual(errorCodes(result), [code], JSON.stringify(result.diagnostics));
    const cliResult = run(["check", file]);
    assert.equal(cliResult.status, 1);
    assert.match(cliResult.stdout + cliResult.stderr, new RegExp(`error\\[${code}\\]`));
  });
}

test("saas-tenant-api: verlo serve refuses every broken variant", () => {
  const tmp = mkdtempSync(join(tmpdir(), "verlo-saas-"));
  try {
    for (const { file, code } of broken) {
      const result = run(["serve", file, "--port", "0", "--db", join(tmp, "refuse.db")]);
      assert.notEqual(result.status, 0, `expected serve to refuse ${file}`);
      assert.match(result.stderr, new RegExp(`refusing to serve .* ${code}`));
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("saas-tenant-api: README diagnostics match real verlo check output", () => {
  const readme = readFileSync(resolve(root, dir, "README.md"), "utf8");
  for (const file of [`${dir}/app.verlo`, ...broken.map((b) => b.file)]) {
    const result = run(["check", file]);
    const output = (result.stdout + result.stderr).trimEnd();
    assert.ok(readme.includes(output), `README is missing the real output of: verlo check ${file}\n${output}`);
  }
});

test("saas-tenant-api: served API keeps tenants isolated", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "verlo-saas-"));
  const port = 39000 + Math.floor(Math.random() * 1000);
  const { spawn } = await import("node:child_process");
  const server = spawn(process.execPath, [cli, "serve", `${dir}/app.verlo`, "--port", String(port), "--db", join(tmp, "saas.db")], {
    cwd: root,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const base = `http://127.0.0.1:${port}`;
  const call = async (fn, tenant, args) => {
    const headers = { "content-type": "application/json" };
    if (tenant) headers["x-verlo-tenant"] = tenant;
    const res = await fetch(`${base}/fn/${fn}`, {
      method: "POST",
      headers,
      body: JSON.stringify(args ? { args } : {}),
    });
    return { status: res.status, body: await res.json() };
  };
  try {
    let ready = false;
    for (let i = 0; i < 100 && !ready; i++) {
      try {
        ready = (await fetch(`${base}/health`)).ok;
      } catch {
        await new Promise((r) => setTimeout(r, 50));
      }
    }
    assert.ok(ready, "server did not become healthy");

    assert.equal((await call("create_project", "acme", ["p1", "Website redesign"])).status, 200);
    assert.equal((await call("create_invoice", "acme", ["inv1", "p1", 1200])).status, 200);
    assert.equal((await call("create_invoice", "acme", ["inv2", "p1", 450])).status, 200);
    assert.equal((await call("create_invoice", "globex", ["inv9", "p9", 800])).status, 200);

    const acme = await call("list_invoices_handler", "acme");
    assert.deepEqual(acme.body.value.map((r) => r.id), ["inv1", "inv2"]);
    const globex = await call("list_invoices_handler", "globex");
    assert.deepEqual(globex.body.value.map((r) => r.id), ["inv9"]);

    const crossTenant = await call("get_invoice_handler", "globex", ["inv1"]);
    assert.deepEqual(crossTenant.body.value, { err: "not_found" });

    const noTenant = await call("list_invoices_handler", null);
    assert.equal(noTenant.status, 400);

    const summary = await call("summarize_invoice", "acme", ["Summarize invoice inv1"]);
    assert.equal(summary.status, 200);
    assert.equal(summary.body.value.schema, "InvoiceSummary");

    const negative = await call("create_invoice", "acme", ["inv3", "p1", -5]);
    assert.equal(negative.status, 500);
    assert.match(negative.body.error, /E230_CONTRACT_PRE/);
  } finally {
    server.kill("SIGTERM");
    await new Promise((r) => server.once("exit", r));
    rmSync(tmp, { recursive: true, force: true });
  }
});
