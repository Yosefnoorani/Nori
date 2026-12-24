import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { parse, runModule } from "@nori/core";
import { SqliteRuntimeHost, startServer } from "../dist/host.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const cli = resolve(root, "packages/cli/dist/main.js");
const ex = (n) => resolve(root, "examples", n);

function run(args) {
  return spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });
}

test("nori check succeeds on numeric example", () => {
  const r = run(["check", ex("01-numeric.nori")]);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /ok/);
});

test("nori check --json reports secret leak", () => {
  const r = run(["check", "--json", ex("05-break-secret.nori")]);
  assert.equal(r.status, 1);
  const body = JSON.parse(r.stdout);
  assert.equal(body.status, "error");
  assert.ok(body.diagnostics.some((d) => d.code === "E420_SECRET_LEAK"));
});

test("nori build writes .nrb and .wasm", () => {
  const dir = mkdtempSync(resolve(tmpdir(), "nori-"));
  const out = resolve(dir, "numeric.nrb");
  const r = run(["build", ex("01-numeric.nori"), "-o", out]);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  const nrb = readFileSync(out);
  assert.deepEqual([...nrb.subarray(0, 5)], [0x00, 0x6e, 0x6f, 0x72, 0x69]);
  const wasm = readFileSync(resolve(dir, "numeric.wasm"));
  assert.deepEqual([...wasm.subarray(0, 4)], [0x00, 0x61, 0x73, 0x6d]);
});

test("nori run executes wasm taxed", () => {
  const r = run(["run", ex("01-numeric.nori"), "--fn", "taxed"]);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /2/);
});

test("nori sim reports zero double charges", () => {
  const r = run(["sim", ex("02-billing.nori")]);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  const body = JSON.parse(r.stdout);
  assert.equal(body.doubleCharges, 0);
});

test("nori view prints human audit", () => {
  const r = run(["view", ex("02-billing.nori")]);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /Security audit/);
});

test("SqliteRuntimeHost persists tables and durable journal across reopen", async () => {
  const dir = mkdtempSync(resolve(tmpdir(), "nori-db-"));
  const dbPath = resolve(dir, "nori.db");
  const src = readFileSync(ex("02-billing.nori"), "utf8");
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

test("nori serve health, tenant isolation, and idempotent replay", async () => {
  const dir = mkdtempSync(resolve(tmpdir(), "nori-serve-"));
  const dbPath = resolve(dir, "serve.db");
  const handle = await startServer({ file: ex("02-billing.nori"), port: 0, dbPath });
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
        "x-nori-tenant": tenant,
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
  const ast = parse(readFileSync(ex("02-billing.nori"), "utf8")).ast;
  const tables = store.loadTables(ast);
  const rows = tables.charges.filter((r) => r.id.t === "str" && r.id.v === "ch_http");
  assert.equal(rows.length, 2);
  assert.ok(rows.some((r) => r.tenant.t === "str" && r.tenant.v === "t1"));
  assert.ok(rows.some((r) => r.tenant.t === "str" && r.tenant.v === "t2"));
  store.close();
});
