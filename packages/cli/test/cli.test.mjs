import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { parse, runModule } from "@verlo/core";
import { SqliteRuntimeHost, startServer } from "../dist/host.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const cli = resolve(root, "packages/cli/dist/main.js");
const ex = (n) => resolve(root, "examples", n);

function run(args) {
  return spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });
}

test("verlo check succeeds on numeric example", () => {
  const r = run(["check", ex("01-numeric.verlo")]);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /ok/);
});

test("verlo check --json reports secret leak", () => {
  const r = run(["check", "--json", ex("05-break-secret.verlo")]);
  assert.equal(r.status, 1);
  const body = JSON.parse(r.stdout);
  assert.equal(body.status, "error");
  assert.ok(body.diagnostics.some((d) => d.code === "E420_SECRET_LEAK"));
});

test("verlo check prints rich diagnostics and SARIF", () => {
  const pretty = run(["check", ex("05-break-secret.verlo")]);
  assert.equal(pretty.status, 1);
  assert.match(pretty.stdout, /05-break-secret\.verlo:\d+:\d+: error\[E420_SECRET_LEAK\]/);
  assert.match(pretty.stdout, /\^/);
  assert.match(pretty.stdout, /hint:/);

  const sarif = run(["check", "--format", "sarif", ex("05-break-secret.verlo")]);
  assert.equal(sarif.status, 1);
  const body = JSON.parse(sarif.stdout);
  assert.equal(body.version, "2.1.0");
  assert.ok(body.runs[0].results.some((r) => r.ruleId === "E420_SECRET_LEAK"));
});

test("verlo fix applies tenant and capability patches", () => {
  const dir = mkdtempSync(resolve(tmpdir(), "verlo-fix-"));
  const file = resolve(dir, "broken.verlo");
  writeFileSync(file, readFileSync(ex("06-break-tenant.verlo"), "utf8"));
  const printed = run(["fix", file, "--json"]);
  const body = JSON.parse(printed.stdout);
  assert.ok(body.applied >= 1);
  assert.match(body.source, /ctx\.tenant/);
  const written = run(["fix", file, "--write", "--json"]);
  const writtenBody = JSON.parse(written.stdout);
  assert.match(readFileSync(file, "utf8"), /ctx\.tenant/);
  assert.ok(writtenBody.after <= writtenBody.before);
});

test("verlo fmt checks and writes canonical source", () => {
  const dir = mkdtempSync(resolve(tmpdir(), "verlo-fmt-"));
  const file = resolve(dir, "messy.verlo");
  writeFileSync(file, "mod t\nfn f(x:f64)->f64{ret x}\n");
  const check = run(["fmt", "--check", file]);
  assert.equal(check.status, 1);
  const write = run(["fmt", "--write", file]);
  assert.equal(write.status, 0, write.stderr + write.stdout);
  const formatted = readFileSync(file, "utf8");
  assert.match(formatted, /fn f\(x: f64\) -> f64/);
  const again = run(["fmt", "--check", file]);
  assert.equal(again.status, 0, again.stderr + again.stdout);
  const numeric = run(["fmt", "--check", ex("01-numeric.verlo")]);
  assert.equal(numeric.status, 0, numeric.stderr + numeric.stdout);
});

test("verlo --help documents check, fix, and fmt", () => {
  const r = run(["--help"]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /check <file/);
  assert.match(r.stderr, /--format sarif/);
  assert.match(r.stderr, /fix <file/);
  assert.match(r.stderr, /fmt <file/);
  assert.match(r.stderr, /--write/);
});

test("verlo build writes .vrb and .wasm", () => {
  const dir = mkdtempSync(resolve(tmpdir(), "verlo-"));
  const out = resolve(dir, "numeric.vrb");
  const r = run(["build", ex("01-numeric.verlo"), "-o", out]);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  const vrb = readFileSync(out);
  assert.deepEqual([...vrb.subarray(0, 6)], [0x00, 0x76, 0x65, 0x72, 0x6c, 0x6f]);
  const wasm = readFileSync(resolve(dir, "numeric.wasm"));
  assert.deepEqual([...wasm.subarray(0, 4)], [0x00, 0x61, 0x73, 0x6d]);
});

test("verlo run executes wasm taxed", () => {
  const r = run(["run", ex("01-numeric.verlo"), "--fn", "taxed"]);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /2/);
});

test("verlo sim reports zero double charges", () => {
  const r = run(["sim", ex("02-billing.verlo")]);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  const body = JSON.parse(r.stdout);
  assert.equal(body.doubleCharges, 0);
});

test("verlo view prints human audit", () => {
  const r = run(["view", ex("02-billing.verlo")]);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /Security audit/);
});

test("SqliteRuntimeHost persists tables and durable journal across reopen", async () => {
  const dir = mkdtempSync(resolve(tmpdir(), "verlo-db-"));
  const dbPath = resolve(dir, "verlo.db");
  const src = readFileSync(ex("02-billing.verlo"), "utf8");
  const ast = parse(src).ast;
  const first = new SqliteRuntimeHost(dbPath);
  const host = first.hostState(ast, "t1");
  const run1 = await runModule(ast, {
    fn: "charge",
    args: [{ t: "str", v: "ch_persist" }, { t: "str", v: "cust_9" }, { t: "f64", v: 15 }],
    host,
    journal: first.journal,
    tenant: "t1",
    idempotencyKey: "persist-1",
    preferWasm: false,
  });
  assert.equal(run1.ok, true, run1.error);
  first.flush(run1.host);
  first.close();

  const second = new SqliteRuntimeHost(dbPath);
  const reloaded = second.hostState(ast, "t1");
  assert.ok(reloaded.tables.charges.some((r) => r.id.t === "str" && r.id.v === "ch_persist"));
  const run2 = await runModule(ast, {
    fn: "charge",
    args: [{ t: "str", v: "ch_persist" }, { t: "str", v: "cust_9" }, { t: "f64", v: 15 }],
    host: reloaded,
    journal: second.journal,
    tenant: "t1",
    idempotencyKey: "persist-1",
    preferWasm: false,
  });
  assert.equal(run2.ok, true, run2.error);
  assert.equal(run2.replayed, true);
  assert.equal(reloaded.tables.charges.filter((r) => r.id.t === "str" && r.id.v === "ch_persist").length, 1);
  second.close();
});

test("verlo serve health, tenant isolation, and idempotent replay", async () => {
  const dir = mkdtempSync(resolve(tmpdir(), "verlo-serve-"));
  const dbPath = resolve(dir, "serve.db");
  const handle = await startServer({ file: ex("02-billing.verlo"), port: 0, dbPath });
  try {
    const health = await fetch(`http://127.0.0.1:${handle.port}/health`);
    assert.equal(health.status, 200);
    const healthBody = await health.json();
    assert.equal(healthBody.ok, true);
    assert.equal(healthBody.module, "billing");
    assert.ok(healthBody.fns.includes("charge"));
    assert.ok(healthBody.tables.includes("charges"));

    const post = (tenant, key, id) => fetch(`http://127.0.0.1:${handle.port}/fn/charge`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-verlo-tenant": tenant,
        "x-idempotency-key": key,
      },
      body: JSON.stringify({ args: [id, "cust_9", 21] }),
    });

    const a1 = await post("t1", "idem-a", "ch_http");
    assert.equal(a1.status, 200);
    const a1body = await a1.json();
    assert.equal(a1body.ok, true);
    assert.equal(a1body.replayed, false);

    const a2 = await post("t1", "idem-a", "ch_http");
    const a2body = await a2.json();
    assert.equal(a2body.ok, true);
    assert.equal(a2body.replayed, true);

    const b1 = await post("t2", "idem-b", "ch_http");
    const b1body = await b1.json();
    assert.equal(b1body.ok, true);
    assert.equal(b1body.replayed, false);
  } finally {
    await handle.close();
  }

  const store = new SqliteRuntimeHost(dbPath);
  const ast = parse(readFileSync(ex("02-billing.verlo"), "utf8")).ast;
  const tables = store.loadTables(ast);
  const rows = tables.charges.filter((r) => r.id.t === "str" && r.id.v === "ch_http");
  assert.equal(rows.length, 2);
  assert.ok(rows.some((r) => r.tenant.t === "str" && r.tenant.v === "t1"));
  assert.ok(rows.some((r) => r.tenant.t === "str" && r.tenant.v === "t2"));
  store.close();
});
