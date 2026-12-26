import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import { checkSource, parse, runModule } from "@verlo/core";
import { SqliteRuntimeHost, startServer } from "../dist/host.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const billingFile = resolve(root, "examples/02-billing.verlo");

const STRESS_SRC = readFileSync(billingFile, "utf8");

function tmpDir() {
  const dir = mkdtempSync(join(tmpdir(), "verlo-wal-stress-"));
  return { dir, dbPath: join(dir, "stress.db") };
}

test("parallel SqliteRuntimeHost writers under WAL preserve all journal steps and rows", async () => {
  const { dir, dbPath } = tmpDir();
  assert.equal(checkSource(STRESS_SRC).status, "ok");
  assert.equal(checkSource(STRESS_SRC).status, "ok");
  const ast = parse(STRESS_SRC).ast;
  assert.ok(ast);
  const hosts = [];
  try {
    for (let i = 0; i < 4; i++) {
      hosts.push(new SqliteRuntimeHost(dbPath));
    }
    const tasks = [];
    for (let i = 0; i < 32; i++) {
      const store = hosts[i % hosts.length];
      const tenant = i % 2 === 0 ? "acme" : "globex";
      const key = "wal-" + i;
      const host = store.hostState(ast, tenant, { runKey: tenant + ":charge:" + key });
      const args = [{ t: "str", v: "ch-" + i }, { t: "str", v: "cust-" + i }, { t: "f64", v: 10 + i }];
      tasks.push(
        runModule(ast, { fn: "charge", args, host, idempotencyKey: key, preferWasm: false }).then((r) => {
          store.flush(host);
          return r;
        }),
      );
    }
    const results = await Promise.all(tasks);
    for (const r of results) {
      assert.equal(r.ok, true, JSON.stringify(r));
    }
    const inspector = hosts[0];
    inspector.checkpoint();
    assert.equal(inspector.listJournal("acme").length, 16, "expected 16 acme journal entries");
    assert.equal(inspector.listJournal("globex").length, 16, "expected 16 globex journal entries");
    const loaded = inspector.loadTables(ast).charges ?? [];
    assert.equal(loaded.length, 32, "expected 32 total ledger rows across both tenants");
  } finally {
    for (const h of hosts) h.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("verlo serve handles parallel idempotent requests, conflicts, and cross-tenant isolation", async () => {
  const { dir, dbPath } = tmpDir();
  const handle = await startServer({ file: billingFile, port: 0, dbPath });
  try {
    const post = (tenant, key, args) =>
      fetch("http://127.0.0.1:" + handle.port + "/fn/charge", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-verlo-tenant": tenant,
          "x-idempotency-key": key,
        },
        body: JSON.stringify({ args }),
      }).then(async (res) => ({ status: res.status, body: await res.json() }));

    // 10 parallel identical requests under the same tenant + idempotency key.
    const sameKey = await Promise.all(
      Array.from({ length: 10 }, () => post("acme", "idem-race", ["ch_race", "cust_1", 99.5])),
    );
    assert.ok(sameKey.filter((r) => r.status === 200).length >= 1, JSON.stringify(sameKey));
    for (const r of sameKey) {
      assert.ok(r.status === 200 || r.status === 409, "unexpected status " + r.status + ": " + JSON.stringify(r.body));
      if (r.status === 200) {
        assert.equal(r.body.ok, true);
        assert.equal(r.body.value, 99.5);
      }
    }

    // Subsequent sequential retry MUST return 200 replayed.
    const replay = await post("acme", "idem-race", ["ch_race", "cust_1", 99.5]);
    assert.equal(replay.status, 200, JSON.stringify(replay.body));
    assert.equal(replay.body.replayed, true);
    assert.equal(replay.body.value, 99.5);

    // Different payload under same tenant + key MUST return 409 conflict.
    const conflict = await post("acme", "idem-race", ["ch_other", "cust_1", 123.0]);
    assert.equal(conflict.status, 409, JSON.stringify(conflict.body));

    // Different tenant with same idempotency key MUST succeed independently.
    const otherTenant = await post("globex", "idem-race", ["ch_globex", "cust_2", 42.0]);
    assert.equal(otherTenant.status, 200, JSON.stringify(otherTenant.body));
    assert.equal(otherTenant.body.replayed, false);
    assert.equal(otherTenant.body.value, 42.0);
  } finally {
    await handle.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("durable replay recovers cleanly across crash simulation and SQLite reopen", async () => {
  const { dir, dbPath } = tmpDir();
  const ast = parse(STRESS_SRC).ast;
  assert.ok(ast);
  let h1;
  let h2;
  try {
    h1 = new SqliteRuntimeHost(dbPath);
    const args = [{ t: "str", v: "ch-crash" }, { t: "str", v: "cust-crash" }, { t: "f64", v: 77 }];
    const host1 = h1.hostState(ast, "acme");
    const crashed = await runModule(ast, { fn: "charge", args, host: host1, idempotencyKey: "crash-key", failAtStep: 0, preferWasm: false });
    assert.equal(crashed.ok, false);
    h1.flush(host1);
    h1.close();
    h1 = undefined;

    // Reopen a fresh SQLite connection simulating restart and replay.
    h2 = new SqliteRuntimeHost(dbPath);
    const host2 = h2.hostState(ast, "acme", { runKey: "acme:charge:crash-key" });
    const recovered = await runModule(ast, { fn: "charge", args, host: host2, idempotencyKey: "crash-key", preferWasm: false });
    assert.equal(recovered.ok, true, JSON.stringify(recovered));
    assert.equal(recovered.value.v, 77);
    h2.flush(host2);

    const rowsAfterRecover = h2.loadTables(ast).charges ?? [];
    assert.equal(rowsAfterRecover.length, 1, "no duplicate rows after crash recovery");

    // Second retry after completion is a pure replay.
    const host3 = h2.hostState(ast, "acme", { runKey: "acme:charge:crash-key" });
    const replay = await runModule(ast, { fn: "charge", args, host: host3, idempotencyKey: "crash-key", preferWasm: false });
    assert.equal(replay.ok, true);
    assert.equal(replay.replayed, true);
    assert.equal((h2.loadTables(ast).charges ?? []).length, 1);
  } finally {
    if (h1) h1.close();
    if (h2) h2.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
