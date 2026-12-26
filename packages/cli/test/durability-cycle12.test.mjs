import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { parse, runModule } from "@verlo/core";
import { SqliteRuntimeHost, liveHttpTransport, startServer } from "../dist/host.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const billing = resolve(root, "examples/02-billing.verlo");
const cli = resolve(root, "packages/cli/dist/main.js");

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test("SqliteRuntimeHost enables WAL, busy timeout, synchronous NORMAL, and schema version", () => {
  const dir = mkdtempSync(resolve(tmpdir(), "verlo-wal-"));
  const dbPath = resolve(dir, "wal.db");
  const store = new SqliteRuntimeHost(dbPath);
  const pragmas = store.pragmas();
  assert.equal(pragmas.journal_mode, "wal");
  assert.equal(pragmas.busy_timeout, 5000);
  assert.equal(pragmas.synchronous, 1);
  assert.equal(pragmas.user_version, 2);
  store.journal.setStep("t1:charge:k", 0, { t: "f64", v: 1 });
  store.close();

  const other = new SqliteRuntimeHost(dbPath);
  assert.equal(other.journal.getStep("t1:charge:k", 0).v, 1);
  other.close();

  const raw = new DatabaseSync(dbPath);
  const mode = raw.prepare("PRAGMA journal_mode").get();
  assert.equal(String(mode.journal_mode).toLowerCase(), "wal");
  raw.close();
});

test("concurrent SQLite hosts can read a WAL journal written by another connection", () => {
  const dir = mkdtempSync(resolve(tmpdir(), "verlo-wal-conc-"));
  const dbPath = resolve(dir, "conc.db");
  const writer = new SqliteRuntimeHost(dbPath);
  const reader = new SqliteRuntimeHost(dbPath);
  writer.journal.setStep("t1:charge:conc", 0, { t: "str", v: "step" });
  const got = reader.journal.getStep("t1:charge:conc", 0);
  assert.equal(got.v, "step");
  writer.close();
  reader.close();
});

test("verlo serve rejects idempotency conflicts and short-circuits completed durable runs", async () => {
  const dir = mkdtempSync(resolve(tmpdir(), "verlo-idem-"));
  const dbPath = resolve(dir, "idem.db");
  const handle = await startServer({ file: billing, port: 0, dbPath });
  try {
    const post = (args, key = "idem-conflict") => fetch(`http://127.0.0.1:${handle.port}/fn/charge`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-verlo-tenant": "t1",
        "x-idempotency-key": key,
      },
      body: JSON.stringify({ args }),
    });
    const first = await post(["ch_idem", "cust_9", 12]);
    assert.equal(first.status, 200);
    const firstBody = await first.json();
    assert.equal(firstBody.ok, true);
    assert.equal(firstBody.replayed, false);

    const replay = await post(["ch_idem", "cust_9", 12]);
    const replayBody = await replay.json();
    assert.equal(replay.status, 200);
    assert.equal(replayBody.replayed, true);
    assert.equal(replayBody.value, 12);

    const conflict = await post(["ch_other", "cust_9", 44]);
    assert.equal(conflict.status, 409);
    const conflictBody = await conflict.json();
    assert.equal(conflictBody.error, "IDEMPOTENCY_CONFLICT");
    assert.equal(conflictBody.ok, false);
  } finally {
    await handle.close();
  }

  const store = new SqliteRuntimeHost(dbPath);
  const inspected = store.inspectJournal("t1", "idem-conflict");
  assert.equal(inspected.status, "completed");
  assert.equal(inspected.result, 12);
  assert.ok(inspected.completedAt);
  store.close();
});

test("completed durable replay returns the cached result after table state changes", async () => {
  const dir = mkdtempSync(resolve(tmpdir(), "verlo-replay-"));
  const dbPath = resolve(dir, "replay.db");
  const ast = parse(readFileSync(billing, "utf8")).ast;
  const store = new SqliteRuntimeHost(dbPath);
  const host = store.hostState(ast, "t1");
  const first = await runModule(ast, {
    fn: "charge",
    args: [{ t: "str", v: "ch_replay" }, { t: "str", v: "cust_9" }, { t: "f64", v: 17 }],
    host,
    journal: store.journal,
    tenant: "t1",
    idempotencyKey: "replay-1",
    preferWasm: false,
  });
  assert.equal(first.ok, true, first.error);
  store.flush(first.host);
  store.close();

  const mutated = new SqliteRuntimeHost(dbPath);
  const tables = mutated.loadTables(ast);
  tables.charges = tables.charges.filter((row) => !(row.id.t === "str" && row.id.v === "ch_replay"));
  mutated.flush({ tables, logs: [], tenant: "t1", net: [], llm: [], charges: 0 });
  const reloaded = mutated.hostState(ast, "t1");
  assert.equal(reloaded.tables.charges.some((row) => row.id.t === "str" && row.id.v === "ch_replay"), false);
  const replay = await runModule(ast, {
    fn: "charge",
    args: [{ t: "str", v: "ch_replay" }, { t: "str", v: "cust_9" }, { t: "f64", v: 17 }],
    host: reloaded,
    journal: mutated.journal,
    tenant: "t1",
    idempotencyKey: "replay-1",
    preferWasm: false,
  });
  assert.equal(replay.ok, true, replay.error);
  assert.equal(replay.replayed, true);
  assert.equal(replay.value.v, 17);
  mutated.close();
});

test("verlo serve circuit breaker opens across requests and recovers after cooldown", async () => {
  const dir = mkdtempSync(resolve(tmpdir(), "verlo-breaker-"));
  const file = resolve(dir, "net.verlo");
  writeFileSync(file, `mod t
connector billing_api { domain billing }
@mode(mem=own, fx=net, conc=async)
@policy(timeout=5000, retry=0, circuit_breaker=2)
fn post(cap billing: Domain, body: str) -> str {
  %0 = net.post billing_api "https://billing/charge" body
  ret %0
}
`);
  let mode = "fail";
  let calls = 0;
  const handle = await startServer({
    file,
    port: 0,
    dbPath: resolve(dir, "breaker.db"),
    breakerCooldownMs: 40,
    httpTransport: async () => {
      calls++;
      if (mode === "fail") throw new Error("down");
      return { t: "str", v: "ok" };
    },
  });
  try {
    const post = () => fetch(`http://127.0.0.1:${handle.port}/fn/post`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ args: ["hi"] }),
    });
    assert.equal((await post()).status, 500);
    assert.equal((await post()).status, 500);
    const opened = await post();
    const openedBody = await opened.json();
    assert.equal(opened.status, 500);
    assert.match(openedBody.error, /circuit breaker open/);
    const callsAfterOpen = calls;
    await sleep(50);
    mode = "ok";
    const probe = await post();
    assert.equal(probe.status, 200, await probe.clone().text());
    const closed = await post();
    assert.equal(closed.status, 200);
    assert.ok(calls > callsAfterOpen);
    const metrics = await (await fetch(`http://127.0.0.1:${handle.port}/metrics`)).json();
    const states = Object.values(metrics.circuit_breakers);
    assert.ok(states.some((s) => s.status === "closed"));
  } finally {
    await handle.close();
  }
});

test("verlo serve exposes ready, metrics, request ids, and tenant-scoped journal inspection", async () => {
  const dir = mkdtempSync(resolve(tmpdir(), "verlo-obs-"));
  const handle = await startServer({ file: billing, port: 0, dbPath: resolve(dir, "obs.db") });
  try {
    const ready = await fetch(`http://127.0.0.1:${handle.port}/ready`);
    assert.equal(ready.status, 200);
    const readyBody = await ready.json();
    assert.equal(readyBody.ready, true);
    assert.ok(ready.headers.get("x-request-id"));

    const echoed = await fetch(`http://127.0.0.1:${handle.port}/health`, {
      headers: { "x-request-id": "req-123" },
    });
    assert.equal(echoed.headers.get("x-request-id"), "req-123");

    const badId = await fetch(`http://127.0.0.1:${handle.port}/health`, {
      headers: { "x-request-id": "bad id" },
    });
    assert.equal(badId.status, 400);

    const charge = await fetch(`http://127.0.0.1:${handle.port}/fn/charge`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-verlo-tenant": "t1",
        "x-idempotency-key": "journal-1",
        "x-request-id": "charge-1",
      },
      body: JSON.stringify({ args: ["ch_journal", "cust_9", 8] }),
    });
    assert.equal(charge.status, 200);
    assert.equal(charge.headers.get("x-request-id"), "charge-1");

    const metrics = await fetch(`http://127.0.0.1:${handle.port}/metrics`);
    assert.equal(metrics.status, 200);
    const metricsBody = await metrics.json();
    assert.ok(metricsBody.requests_total.charge["200"] >= 1);
    assert.equal(typeof metricsBody.uptime_ms, "number");
    assert.equal(typeof metricsBody.latency_ms.avg, "number");
    assert.equal(typeof metricsBody.in_flight, "number");

    const missingTenant = await fetch(`http://127.0.0.1:${handle.port}/journal/journal-1`);
    assert.equal(missingTenant.status, 400);

    const journal = await fetch(`http://127.0.0.1:${handle.port}/journal/journal-1`, {
      headers: { "x-verlo-tenant": "t1" },
    });
    assert.equal(journal.status, 200);
    const journalBody = await journal.json();
    assert.equal(journalBody.journal.status, "completed");
    assert.equal(journalBody.journal.result, 8);
    assert.equal(JSON.stringify(journalBody).includes("s3cr3t"), false);

    const otherTenant = await fetch(`http://127.0.0.1:${handle.port}/journal/journal-1`, {
      headers: { "x-verlo-tenant": "t2" },
    });
    assert.equal(otherTenant.status, 404);
  } finally {
    await handle.close();
  }

  const listed = spawnSync(process.execPath, [cli, "journal", "list", "--db", resolve(dir, "obs.db"), "--tenant", "t1"], { encoding: "utf8" });
  assert.equal(listed.status, 0, listed.stderr + listed.stdout);
  const listBody = JSON.parse(listed.stdout);
  assert.ok(listBody.runs.some((r) => r.key === "journal-1" && r.tenant === "t1"));

  const inspected = spawnSync(process.execPath, [cli, "journal", "inspect", "--db", resolve(dir, "obs.db"), "--key", "journal-1", "--tenant", "t1"], { encoding: "utf8" });
  assert.equal(inspected.status, 0, inspected.stderr + inspected.stdout);
  const inspectBody = JSON.parse(inspected.stdout);
  assert.equal(inspectBody.journal.result, 8);
  assert.equal(inspected.stdout.includes("s3cr3t"), false);

  const isolated = spawnSync(process.execPath, [cli, "journal", "inspect", "--db", resolve(dir, "obs.db"), "--key", "journal-1", "--tenant", "t2"], { encoding: "utf8" });
  assert.equal(isolated.status, 1);
});

test("verlo serve close drains in-flight work and rejects later traffic", async () => {
  const dir = mkdtempSync(resolve(tmpdir(), "verlo-close-"));
  const handle = await startServer({ file: billing, port: 0, dbPath: resolve(dir, "close.db") });
  const pending = fetch(`http://127.0.0.1:${handle.port}/fn/charge`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-verlo-tenant": "t1",
      "x-idempotency-key": "close-1",
    },
    body: JSON.stringify({ args: ["ch_close", "cust_9", 6] }),
  });
  const body = await pending.then((r) => r.json());
  assert.equal(body.ok, true);
  await handle.close();
  await assert.rejects(() => fetch(`http://127.0.0.1:${handle.port}/health`));
  const store = new SqliteRuntimeHost(resolve(dir, "close.db"));
  assert.equal(store.inspectJournal("t1", "close-1").status, "completed");
  store.close();
});

test("live HTTP transport posts with redirect errors and SSRF allow-list checks", async () => {
  const upstream = createServer((req, res) => {
    if (req.url === "/redirect") {
      res.writeHead(302, { location: "http://127.0.0.1/secret" });
      res.end();
      return;
    }
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(`echo:${Buffer.concat(chunks).toString("utf8")}`);
    });
  });
  await new Promise((resolveListen) => upstream.listen(0, "127.0.0.1", resolveListen));
  const port = upstream.address().port;
  try {
    const ok = await liveHttpTransport({
      connector: "billing_api",
      url: `http://127.0.0.1:${port}/charge`,
      body: "payload",
      timeoutMs: 1000,
      domain: "127.0.0.1",
    });
    assert.equal(ok.v, "echo:payload");

    await assert.rejects(() => liveHttpTransport({
      connector: "billing_api",
      url: `http://user:pass@127.0.0.1:${port}/charge`,
      body: "payload",
      timeoutMs: 1000,
      domain: "127.0.0.1",
    }), /rejected URL host/);

    await assert.rejects(() => liveHttpTransport({
      connector: "billing_api",
      url: `http://127.0.0.1:${port}/redirect`,
      body: "payload",
      timeoutMs: 1000,
      domain: "127.0.0.1",
    }));
  } finally {
    await new Promise((resolveClose, reject) => upstream.close((err) => err ? reject(err) : resolveClose()));
  }
});

test("durable journal never stores secret payloads", async () => {
  const dir = mkdtempSync(resolve(tmpdir(), "verlo-journal-secret-"));
  const file = resolve(dir, "secret.verlo");
  writeFileSync(file, `mod secrets
@mode(mem=own, fx=pure, conc=async)
@durable
fn keep(api_key: secret<str>) -> secret<str> {
  ret api_key
}
`);
  const handle = await startServer({ file, port: 0, dbPath: resolve(dir, "secret.db") });
  try {
    const res = await fetch(`http://127.0.0.1:${handle.port}/fn/keep`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-idempotency-key": "secret-1",
      },
      body: JSON.stringify({ args: ["s3cr3t"] }),
    });
    const body = await res.json();
    assert.equal(res.status, 500);
    assert.equal(body.ok, false);
    assert.match(body.error, /secret value cannot be written to the durable journal/);
    assert.equal(JSON.stringify(body).includes("s3cr3t"), false);
  } finally {
    await handle.close();
  }
  const raw = new DatabaseSync(resolve(dir, "secret.db"));
  const journalRows = raw.prepare("SELECT value_json FROM _verlo_journal").all();
  const idemRows = raw.prepare("SELECT result_json FROM _verlo_idempotency").all();
  const dumped = JSON.stringify({ journalRows, idemRows });
  raw.close();
  assert.equal(dumped.includes("s3cr3t"), false);
});
