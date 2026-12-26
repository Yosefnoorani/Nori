import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { connect } from "node:net";
import { startServer } from "../dist/host.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const billing = resolve(root, "examples/02-billing.verlo");
const cli = resolve(root, "packages/cli/dist/main.js");

function rawPost(port, path, headerLines, body) {
  return new Promise((resolveP, reject) => {
    const sock = connect({ host: "127.0.0.1", port }, () => {
      const payload = [
        `POST ${path} HTTP/1.1`,
        `Host: 127.0.0.1:${port}`,
        "Connection: close",
        ...headerLines,
        `Content-Length: ${Buffer.byteLength(body)}`,
        "",
        body,
      ].join("\r\n");
      sock.write(payload);
    });
    const chunks = [];
    sock.on("data", (c) => chunks.push(c));
    sock.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const status = Number((raw.match(/^HTTP\/1.1 (\d+)/) ?? [])[1] ?? 0);
      const jsonStart = raw.indexOf("\r\n\r\n");
      const text = jsonStart >= 0 ? raw.slice(jsonStart + 4) : "";
      resolveP({ status, body: text ? JSON.parse(text) : null });
    });
    sock.on("error", reject);
  });
}

test("verlo serve sets defensive headers, validates tenant/idempotency, and isolates tenants", async () => {
  const dir = mkdtempSync(resolve(tmpdir(), "verlo-host-sec-"));
  const handle = await startServer({ file: billing, port: 0, dbPath: resolve(dir, "sec.db") });
  try {
    const health = await fetch(`http://127.0.0.1:${handle.port}/health`);
    assert.equal(health.headers.get("x-content-type-options"), "nosniff");
    assert.equal(health.headers.get("cache-control"), "no-store");

    const missingTenant = await fetch(`http://127.0.0.1:${handle.port}/fn/charge`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ args: ["ch_x", "cust_9", 3] }),
    });
    assert.equal(missingTenant.status, 400);

    const oversized = await fetch(`http://127.0.0.1:${handle.port}/fn/charge`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-verlo-tenant": "t".repeat(257),
      },
      body: JSON.stringify({ args: ["ch_x", "cust_9", 3] }),
    });
    assert.equal(oversized.status, 400);

    const control = await rawPost(handle.port, "/fn/charge", [
      "Content-Type: application/json",
      "x-verlo-tenant: t1\x01admin",
    ], JSON.stringify({ args: ["ch_x", "cust_9", 3] }));
    assert.equal(control.status, 400);

    const badIdem = await fetch(`http://127.0.0.1:${handle.port}/fn/charge`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-verlo-tenant": "t1",
        "x-idempotency-key": "k".repeat(257),
      },
      body: JSON.stringify({ args: ["ch_x", "cust_9", 3] }),
    });
    assert.equal(badIdem.status, 400);

    const post = (tenant, key, id) => fetch(`http://127.0.0.1:${handle.port}/fn/charge`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-verlo-tenant": tenant,
        "x-idempotency-key": key,
      },
      body: JSON.stringify({ args: [id, "cust_9", 5] }),
    });
    const a = await post("t1", "shared-key", "ch_shared");
    const aBody = await a.json();
    assert.equal(a.status, 200);
    assert.equal(aBody.ok, true);
    assert.equal(aBody.replayed, false);
    const b = await post("t2", "shared-key", "ch_shared");
    const bBody = await b.json();
    assert.equal(b.status, 200);
    assert.equal(bBody.ok, true);
    assert.equal(bBody.replayed, false);
    const a2 = await post("t1", "shared-key", "ch_shared");
    assert.equal((await a2.json()).replayed, true);
  } finally {
    await handle.close();
  }
});

test("verlo serve redacts secrets in HTTP JSON and refuses unverified modules", async () => {
  const dir = mkdtempSync(resolve(tmpdir(), "verlo-host-secret-"));
  const okFile = resolve(dir, "secret.verlo");
  writeFileSync(okFile, `mod secrets
@mode(mem=own, fx=pure, conc=async)
fn keep(api_key: secret<str>) -> secret<str> {
  ret api_key
}
`);
  const handle = await startServer({ file: okFile, port: 0, dbPath: resolve(dir, "secret.db") });
  try {
    const res = await fetch(`http://127.0.0.1:${handle.port}/fn/keep`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ args: ["s3cr3t"] }),
    });
    const body = await res.json();
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.equal(JSON.stringify(body).includes("s3cr3t"), false);
    assert.equal(body.value, "[secret]");
  } finally {
    await handle.close();
  }

  const badFile = resolve(dir, "leak.verlo");
  writeFileSync(badFile, readFileSync(resolve(root, "examples/05-break-secret.verlo"), "utf8"));
  await assert.rejects(() => startServer({ file: badFile, port: 0, dbPath: resolve(dir, "bad.db") }), /E420_SECRET_LEAK/);
});

test("verlo run refuses modules with verification errors", () => {
  const r = spawnSync(process.execPath, [cli, "run", resolve(root, "examples/05-break-secret.verlo")], { encoding: "utf8" });
  assert.equal(r.status, 1);
  assert.match(r.stderr + r.stdout, /E420_SECRET_LEAK/);
});
