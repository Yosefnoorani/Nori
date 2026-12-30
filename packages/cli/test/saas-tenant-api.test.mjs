import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

for (const { file } of broken) {
  test(`saas-tenant-api: verlo fix never leaves ${file} unparsable`, () => {
    const tmp = mkdtempSync(join(tmpdir(), "verlo-saas-fix-"));
    try {
      const fixed = run(["fix", file]);
      const out = join(tmp, "fixed.verlo");
      writeFileSync(out, fixed.stdout);
      const checked = checkSource(fixed.stdout);
      assert.ok(!checked.diagnostics.some((d) => d.code === "E100_PARSE"), `fix output does not parse:\n${fixed.stdout}`);
      const cliCheck = run(["check", out]);
      assert.doesNotMatch(cliCheck.stdout + cliCheck.stderr, /E100_PARSE/);
      if (file.includes("03-")) {
        // No automatic fix is offered for a budget that is too small; the source is left as is.
        assert.equal(fixed.stdout.trimEnd(), readFileSync(resolve(root, file), "utf8").trimEnd());
        assert.equal(fixed.status, 1);
      } else {
        assert.equal(fixed.status, 0, fixed.stdout + fixed.stderr);
        assert.equal(cliCheck.status, 0, cliCheck.stdout + cliCheck.stderr);
        assert.equal(checked.status, "ok", JSON.stringify(checked.diagnostics));
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
}

test("saas-tenant-api: verlo fix restores the dropped capability without a trailing comma", () => {
  const fixed = run(["fix", `${dir}/broken/02-dropped-capability.verlo`]);
  assert.match(fixed.stdout, /^fn list_invoices_handler\(cap invoices: Table<invoices>\) -> invoices$/m);
  assert.doesNotMatch(fixed.stdout, /,\s*\)/);
});

test("saas-tenant-api: verlo fix adds the LlmCap to the function that calls ai.infer", () => {
  const fixed = run(["fix", `${dir}/broken/04-ai-without-budget.verlo`]);
  assert.match(fixed.stdout, /^fn summarize_invoice\(cap llm: LlmCap<0\.02, 3000>, prompt: str\) -> InvoiceSummary$/m);
  assert.match(fixed.stdout, /^fn list_projects_handler\(cap projects: Table<projects>\) -> projects$/m);
});

test("saas-tenant-api: declared routes are served with tenant isolation", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "verlo-saas-routes-"));
  const port = 40000 + Math.floor(Math.random() * 1000);
  const { spawn } = await import("node:child_process");
  const server = spawn(process.execPath, [cli, "serve", `${dir}/app.verlo`, "--port", String(port), "--db", join(tmp, "routes.db")], {
    cwd: root,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const base = `http://127.0.0.1:${port}`;
  const req = async (method, path, tenant, body) => {
    const headers = { "content-type": "application/json" };
    if (tenant) headers["x-verlo-tenant"] = tenant;
    const res = await fetch(`${base}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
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

    // POST /invoices -> create_invoice, with positional args and with named fields.
    assert.equal((await req("POST", "/invoices", "acme", { args: ["inv1", "p1", 1200] })).status, 200);
    assert.equal((await req("POST", "/invoices", "acme", { id: "inv2", project: "p1", amount: 450 })).status, 200);
    assert.equal((await req("POST", "/invoices", "globex", { args: ["inv9", "p9", 800] })).status, 200);
    assert.equal((await req("POST", "/fn/create_project", "acme", { args: ["p1", "Website redesign"] })).status, 200);

    // GET /projects -> list_projects_handler, isolated per tenant.
    const acmeProjects = await req("GET", "/projects", "acme");
    assert.equal(acmeProjects.status, 200);
    assert.deepEqual(acmeProjects.body.value.map((r) => r.tenant), ["acme"]);
    const globexProjects = await req("GET", "/projects", "globex");
    assert.equal(globexProjects.status, 200);
    assert.deepEqual(globexProjects.body.value, []);

    // POST /invoices/summary -> summarize_invoice.
    const summary = await req("POST", "/invoices/summary", "acme", { args: ["Summarize invoice inv1"] });
    assert.equal(summary.status, 200);
    assert.equal(summary.body.value.schema, "InvoiceSummary");

    // Same tenant rules as /fn/: tenant header required for tenant-scoped handlers.
    const noTenant = await req("GET", "/projects", null);
    assert.equal(noTenant.status, 400);
    assert.match(noTenant.body.error, /x-verlo-tenant is required/);

    // Contracts still enforced through declared routes.
    const negative = await req("POST", "/invoices", "acme", { args: ["inv3", "p1", -5] });
    assert.equal(negative.status, 500);
    assert.match(negative.body.error, /E230_CONTRACT_PRE/);

    // /fn/ keeps working alongside declared routes.
    const viaFn = await req("POST", "/fn/list_invoices_handler", "acme");
    assert.equal(viaFn.status, 200);
    assert.deepEqual(viaFn.body.value.map((r) => r.id), ["inv1", "inv2"]);
    const globexFn = await req("POST", "/fn/list_invoices_handler", "globex");
    assert.deepEqual(globexFn.body.value.map((r) => r.id), ["inv9"]);

    // Unknown routes are 404; a declared path with the wrong method is 405.
    assert.equal((await req("GET", "/does-not-exist", "acme")).status, 404);
    assert.equal((await req("POST", "/projects", "acme", {})).status, 405);
    assert.equal((await req("GET", "/invoices", "acme")).status, 405);
  } finally {
    server.kill("SIGTERM");
    await new Promise((r) => server.once("exit", r));
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("verlo serve binds path params of declared routes to handler arguments", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "verlo-route-params-"));
  const source = readFileSync(resolve(root, dir, "app.verlo"), "utf8") + `
route get_invoice_route {
  method "GET"
  path "/invoices/:id"
  handler get_invoice_handler
}

route get_invoice_brace_route {
  method "GET"
  path "/v2/invoices/{id}"
  handler get_invoice_handler
}
`;
  const file = join(tmp, "params.verlo");
  writeFileSync(file, source);
  const port = 41000 + Math.floor(Math.random() * 1000);
  const { spawn } = await import("node:child_process");
  const server = spawn(process.execPath, [cli, "serve", file, "--port", String(port), "--db", join(tmp, "params.db")], {
    cwd: root,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const base = `http://127.0.0.1:${port}`;
  const get = async (path, tenant) => {
    const headers = {};
    if (tenant) headers["x-verlo-tenant"] = tenant;
    const res = await fetch(`${base}${path}`, { headers });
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
    const created = await fetch(`${base}/invoices`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-verlo-tenant": "acme" },
      body: JSON.stringify({ args: ["inv1", "p1", 1200] }),
    });
    assert.equal(created.status, 200);

    const own = await get("/invoices/inv1", "acme");
    assert.equal(own.status, 200);
    assert.equal(own.body.value.id, "inv1");
    const brace = await get("/v2/invoices/inv1", "acme");
    assert.equal(brace.status, 200);
    assert.equal(brace.body.value.id, "inv1");

    // Another tenant cannot read acme's invoice through the path param.
    const other = await get("/invoices/inv1", "globex");
    assert.equal(other.status, 200);
    assert.deepEqual(other.body.value, { err: "not_found" });

    assert.equal((await get("/invoices/inv1", null)).status, 400);
    assert.equal((await get("/invoices/a/b", "acme")).status, 404);
  } finally {
    server.kill("SIGTERM");
    await new Promise((r) => server.once("exit", r));
    rmSync(tmp, { recursive: true, force: true });
  }
});
