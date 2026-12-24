import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CircuitBreakerRegistry,
  MemoryJournal,
  checkSource,
  parse,
  requestFingerprint,
  runModule,
} from "../dist/index.js";

const durableSrc = `mod billing
table charges {
  id: str pk
  tenant: str tenant
  customer: str
  amount: f64
}
query insert_charge(id: str, customer: str, amount: f64) -> charges {
  insert into charges (id, tenant, customer, amount) values ($id, ctx.tenant, $customer, $amount)
}
@mode(mem=own, fx=db_write, conc=async)
@durable
fn charge(cap charges: Table<charges>, id: str, customer: str, amount: f64) -> f64 {
  %0 = db.query insert_charge id customer amount
  ret amount
}
@mode(mem=own, fx=db_write, conc=async)
@durable
fn refund(cap charges: Table<charges>, id: str, customer: str, amount: f64) -> f64 {
  %0 = db.query insert_charge id customer amount
  ret amount
}
`;

const netSrc = `mod t
connector billing_api { domain billing }
@mode(mem=own, fx=net, conc=async)
@policy(timeout=5000, retry=0, circuit_breaker=2)
fn post(cap billing: Domain, body: str) -> str {
  %0 = net.post billing_api "https://billing/charge" body
  ret %0
}
`;

const timeoutSrc = `mod t
connector billing_api { domain billing }
@mode(mem=own, fx=net, conc=async)
@policy(timeout=30, retry=0, circuit_breaker=5)
fn post(cap billing: Domain, body: str) -> str {
  %0 = net.post billing_api "https://billing/charge" body
  ret %0
}
`;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test("idempotency fingerprint conflicts on changed args or function and replays completed runs", async () => {
  assert.equal(checkSource(durableSrc).status, "ok", JSON.stringify(checkSource(durableSrc).diagnostics));
  const ast = parse(durableSrc).ast;
  const journal = new MemoryJournal();
  const args = [{ t: "str", v: "ch_a" }, { t: "str", v: "cust_9" }, { t: "f64", v: 10 }];
  const first = await runModule(ast, {
    fn: "charge",
    args,
    journal,
    tenant: "t1",
    idempotencyKey: "same",
    preferWasm: false,
  });
  assert.equal(first.ok, true, first.error);
  assert.equal(first.replayed, false);
  const rec = journal.getIdempotency("t1", "same");
  assert.equal(rec.status, "completed");
  assert.equal(rec.fingerprint, requestFingerprint("charge", args));
  assert.ok(rec.completedAt);
  assert.equal(JSON.stringify(rec.result).includes("secret"), false);

  const replay = await runModule(ast, {
    fn: "charge",
    args,
    journal,
    tenant: "t1",
    idempotencyKey: "same",
    preferWasm: false,
  });
  assert.equal(replay.ok, true, replay.error);
  assert.equal(replay.replayed, true);
  assert.equal(replay.value.v, 10);

  const conflictArgs = await runModule(ast, {
    fn: "charge",
    args: [{ t: "str", v: "ch_b" }, { t: "str", v: "cust_9" }, { t: "f64", v: 99 }],
    journal,
    tenant: "t1",
    idempotencyKey: "same",
    preferWasm: false,
  });
  assert.equal(conflictArgs.ok, false);
  assert.equal(conflictArgs.conflict, true);
  assert.equal(conflictArgs.error, "IDEMPOTENCY_CONFLICT");

  const conflictFn = await runModule(ast, {
    fn: "refund",
    args,
    journal,
    tenant: "t1",
    idempotencyKey: "same",
    preferWasm: false,
  });
  assert.equal(conflictFn.ok, false);
  assert.equal(conflictFn.error, "IDEMPOTENCY_CONFLICT");
});

test("circuit breaker registry survives across calls and recovers through half-open", async () => {
  assert.equal(checkSource(netSrc).status, "ok", JSON.stringify(checkSource(netSrc).diagnostics));
  const ast = parse(netSrc).ast;
  const registry = new CircuitBreakerRegistry(40);
  const host = {
    tables: {},
    logs: [],
    tenant: "t1",
    net: [],
    llm: [],
    charges: 0,
    breakerRegistry: registry,
    breakerCooldownMs: 40,
  };
  let calls = 0;
  const fail = () => {
    calls++;
    throw new Error("down");
  };
  const first = await runModule(ast, { fn: "post", args: [{ t: "str", v: "hi" }], host, preferWasm: false, netHandler: fail });
  assert.equal(first.ok, false);
  const second = await runModule(ast, { fn: "post", args: [{ t: "str", v: "hi" }], host, preferWasm: false, netHandler: fail });
  assert.equal(second.ok, false);
  const key = Object.keys(registry.states)[0];
  assert.equal(registry.states[key].status, "open");
  let blockedCalls = 0;
  const blocked = await runModule(ast, {
    fn: "post",
    args: [{ t: "str", v: "hi" }],
    host,
    preferWasm: false,
    netHandler: () => {
      blockedCalls++;
      return { t: "str", v: "ok" };
    },
  });
  assert.equal(blocked.ok, false);
  assert.match(blocked.error ?? "", /circuit breaker open/);
  assert.equal(blockedCalls, 0);

  await sleep(50);
  const probe = await runModule(ast, {
    fn: "post",
    args: [{ t: "str", v: "hi" }],
    host,
    preferWasm: false,
    netHandler: () => ({ t: "str", v: "ok" }),
  });
  assert.equal(probe.ok, true, probe.error);
  assert.equal(registry.states[key].status, "closed");

  const after = await runModule(ast, {
    fn: "post",
    args: [{ t: "str", v: "hi" }],
    host,
    preferWasm: false,
    netHandler: () => ({ t: "str", v: "again" }),
  });
  assert.equal(after.ok, true, after.error);
  assert.equal(after.value.v, "again");
});

test("policy timeout enforces a wall-clock deadline", async () => {
  assert.equal(checkSource(timeoutSrc).status, "ok", JSON.stringify(checkSource(timeoutSrc).diagnostics));
  const ast = parse(timeoutSrc).ast;
  const result = await runModule(ast, {
    fn: "post",
    args: [{ t: "str", v: "hi" }],
    preferWasm: false,
    httpTransport: async () => {
      await sleep(80);
      return { t: "str", v: "late" };
    },
  });
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /timeout after 30ms/);
});

test("httpTransport is used when provided and stub mode stays the default", async () => {
  assert.equal(checkSource(netSrc).status, "ok");
  const ast = parse(netSrc).ast;
  const stub = await runModule(ast, {
    fn: "post",
    args: [{ t: "str", v: "hi" }],
    preferWasm: false,
  });
  assert.equal(stub.ok, true, stub.error);
  assert.equal(stub.value.v, "ok");

  let seen = null;
  const live = await runModule(ast, {
    fn: "post",
    args: [{ t: "str", v: "payload" }],
    preferWasm: false,
    httpTransport: async (req) => {
      seen = req;
      return { t: "str", v: "transported" };
    },
  });
  assert.equal(live.ok, true, live.error);
  assert.equal(live.value.v, "transported");
  assert.equal(seen.url, "https://billing/charge");
  assert.equal(seen.body, "payload");
  assert.equal(seen.domain, "billing");
});
