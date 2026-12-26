import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "@verlo/core";
import { SqliteRuntimeHost, startServer } from "../dist/host.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const billing = resolve(root, "examples/02-billing.verlo");

test("verlo serve rejects malformed JSON, unknown functions, and oversized bodies", async () => {
  const dir = mkdtempSync(resolve(tmpdir(), "verlo-host-edge-"));
  const handle = await startServer({ file: billing, port: 0, dbPath: resolve(dir, "edge.db") });
  try {
    const badJson = await fetch(`http://127.0.0.1:${handle.port}/fn/charge`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{nope",
    });
    assert.equal(badJson.status, 400);
    const badBody = await badJson.json();
    assert.equal(badBody.ok, false);

    const unknown = await fetch(`http://127.0.0.1:${handle.port}/fn/missing`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ args: [] }),
    });
    assert.equal(unknown.status, 404);

    const badArgs = await fetch(`http://127.0.0.1:${handle.port}/fn/charge`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-verlo-tenant": "t1" },
      body: JSON.stringify({ args: ["only-one"] }),
    });
    assert.equal(badArgs.status, 400);

    const missing = await fetch(`http://127.0.0.1:${handle.port}/fn/charge`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-verlo-tenant": "t1" },
      body: JSON.stringify({}),
    });
    assert.equal(missing.status, 400);

    const huge = await fetch(`http://127.0.0.1:${handle.port}/fn/charge`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "x".repeat(1_000_001),
    });
    assert.equal(huge.status, 413);
  } finally {
    await handle.close();
  }
});

test("verlo serve idempotent replay survives repeats and host restart", async () => {
  const dir = mkdtempSync(resolve(tmpdir(), "verlo-host-idem-"));
  const dbPath = resolve(dir, "idem.db");
  const key = "stress-key";
  const post = (port) => fetch(`http://127.0.0.1:${port}/fn/charge`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-verlo-tenant": "t1",
      "x-idempotency-key": key,
    },
    body: JSON.stringify({ args: ["ch_stress", "cust_9", 11] }),
  });

  const first = await startServer({ file: billing, port: 0, dbPath });
  try {
    const a = await post(first.port);
    assert.equal(a.status, 200);
    const aBody = await a.json();
    assert.equal(aBody.ok, true);
    assert.equal(aBody.replayed, false);
    for (let i = 0; i < 12; i++) {
      const again = await post(first.port);
      const body = await again.json();
      assert.equal(body.ok, true);
      assert.equal(body.replayed, true);
    }
  } finally {
    await first.close();
  }

  const second = await startServer({ file: billing, port: 0, dbPath });
  try {
    const replay = await post(second.port);
    const body = await replay.json();
    assert.equal(body.ok, true);
    assert.equal(body.replayed, true);
  } finally {
    await second.close();
  }

  const store = new SqliteRuntimeHost(dbPath);
  const ast = parse(readFileSync(billing, "utf8")).ast;
  const rows = store.loadTables(ast).charges.filter((r) => r.id.t === "str" && r.id.v === "ch_stress");
  assert.equal(rows.length, 1);
  store.close();
});
