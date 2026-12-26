import { test } from "node:test";
import assert from "node:assert/strict";
import {
  checkSource,
  compileSource,
  createCache,
  parse,
  runModule,
  verifyModule,
  moduleInterfaceSerial,
  moduleInterfaceFingerprint,
  urlHostAllowed,
  MemoryJournal,
  instantiateWasm,
} from "../dist/index.js";

function codes(src) {
  return checkSource(src).diagnostics.map((d) => d.code);
}

const fibSrc = `mod t
@mode(mem=own, fx=pure, conc=async)
fn fib(n: i64) -> i64 {
  %0 = lt.i64 n 2
  br_if %0 base
  %1 = sub.i64 n 1
  %2 = call fib %1
  %3 = sub.i64 n 2
  %4 = call fib %3
  %5 = add.i64 %2 %4
  ret %5
  label base
  ret n
}
@mode(mem=own, fx=pure, conc=simd)
fn taxed(price: f64, rate: f64) -> f64 {
  %0 = mul.f64 price rate
  %1 = add.f64 price %0
  ret %1
}
`;

test("recursive Wasm fib traps on call fuel and cached modules reset after a trap", async () => {
  const compiled = compileSource(fibSrc);
  assert.equal(compiled.ok, true, JSON.stringify(compiled.check.diagnostics));
  assert.ok(compiled.wasm.exports.some((e) => e.name === "fib"), JSON.stringify(compiled.wasm.wasmSkipped));
  const small = await runModule(compiled.ast, { fn: "fib", preferWasm: true, args: [{ t: "i64", v: 10n }] });
  assert.equal(small.ok, true, small.error);
  assert.equal(small.usedWasm, true);
  assert.equal(small.value.v, 55n);

  const t0 = Date.now();
  const boom = await runModule(compiled.ast, { fn: "fib", preferWasm: true, args: [{ t: "i64", v: 30n }] });
  assert.equal(boom.ok, false);
  assert.equal(boom.usedWasm, true);
  assert.ok(Date.now() - t0 < 4000, "exponential recursion must trap instead of hanging");

  const again = await runModule(compiled.ast, { fn: "fib", preferWasm: true, args: [{ t: "i64", v: 10n }] });
  assert.equal(again.ok, true, again.error);
  assert.equal(again.value.v, 55n);

  const inst = await instantiateWasm(compiled.wasm.bytes);
  const fuel = inst.exports["__verlo_fuel"];
  const depth = inst.exports["__verlo_depth"];
  assert.equal(fuel.value, 100000);
  assert.equal(depth.value, 0);
  try { inst.exports.fib(30n); } catch { /* trap */ }
  const inst2 = await instantiateWasm(compiled.wasm.bytes);
  assert.equal(inst2.exports["__verlo_fuel"].value, 100000);
  assert.equal(inst2.exports["__verlo_depth"].value, 0);
  assert.equal(inst2.exports.fib(10n), 55n);
  const taxed = await runModule(compiled.ast, { fn: "taxed", preferWasm: true, args: [{ t: "f64", v: 10 }, { t: "f64", v: 0.2 }] });
  assert.equal(taxed.ok, true, taxed.error);
  assert.equal(taxed.usedWasm, true);
  assert.equal(taxed.value.v, 12);
});

test("mutual recursion is Wasm-eligible and fuel-sandboxed", async () => {
  const src = `mod t
@mode(mem=own, fx=pure, conc=async)
fn even(n: i64) -> i64 {
  %0 = eq.i64 n 0
  br_if %0 yes
  %1 = sub.i64 n 1
  %2 = call odd %1
  ret %2
  label yes
  ret 1
}
@mode(mem=own, fx=pure, conc=async)
fn odd(n: i64) -> i64 {
  %0 = eq.i64 n 0
  br_if %0 yes
  %1 = sub.i64 n 1
  %2 = call even %1
  ret %2
  label yes
  ret 0
}
`;
  const compiled = compileSource(src);
  assert.equal(compiled.ok, true, JSON.stringify(compiled.check.diagnostics));
  assert.ok(compiled.wasm.exports.some((e) => e.name === "even"));
  const even4 = await runModule(compiled.ast, { fn: "even", preferWasm: true, args: [{ t: "i64", v: 4n }] });
  assert.equal(even4.ok, true, even4.error);
  assert.equal(even4.usedWasm, true);
  assert.equal(even4.value.v, 1n);
});

test("interface fingerprint covers security declarations and invalidates verification cache", () => {
  const secretSend = `mod t
connector billing_api { domain billing allow_secrets true }
@mode(mem=own, fx=net, conc=async)
fn send(cap billing: Domain, api_key: secret<str>) -> str {
  %0 = net.post billing_api "https://billing" api_key
  ret %0
}
`;
  const blocked = secretSend.replace("allow_secrets true", "allow_secrets false");
  assert.equal(checkSource(secretSend).status, "ok", JSON.stringify(checkSource(secretSend).diagnostics));
  assert.ok(codes(blocked).includes("E420_SECRET_LEAK"));
  assert.notEqual(moduleInterfaceFingerprint(parse(secretSend).ast), moduleInterfaceFingerprint(parse(blocked).ast));
  assert.match(moduleInterfaceSerial(parse(secretSend).ast), /allow_secrets|billing 1/);

  const cache = createCache();
  const first = compileSource(secretSend, cache);
  assert.equal(first.ok, true);
  const flipped = compileSource(blocked, cache);
  const cold = compileSource(blocked);
  assert.equal(JSON.stringify(flipped.check), JSON.stringify(cold.check));
  assert.equal(flipped.ok, false);
  assert.ok(flipped.check.diagnostics.some((d) => d.code === "E420_SECRET_LEAK"));

  const tenantOn = `mod t
table charges { id: str pk  org: str tenant  token: secret<str> }
query get_charge(id: str) -> charges { select id, org from charges where id = $id }
@mode(mem=own, fx=db_read, conc=async)
fn get(cap charges: Table<charges>, id: str) -> str {
  %0 = db.query get_charge id
  ret id
}
`;
  const tenantOff = tenantOn.replace("org: str tenant", "org: str");
  assert.ok(codes(tenantOn).includes("E430_TENANT_ISOLATION"));
  assert.equal(checkSource(tenantOff).status, "ok", JSON.stringify(checkSource(tenantOff).diagnostics));
  const tCache = createCache();
  verifyModule(parse(tenantOff).ast, tCache);
  const cachedTenant = verifyModule(parse(tenantOn).ast, tCache);
  const coldTenant = verifyModule(parse(tenantOn).ast);
  assert.equal(JSON.stringify(cachedTenant), JSON.stringify(coldTenant));
  assert.ok(cachedTenant.diagnostics.some((d) => d.code === "E430_TENANT_ISOLATION"));

  const calleePure = `mod t
@mode(mem=own, fx=pure, conc=async)
fn callee(x: f64) -> f64 { ret x }
@mode(mem=own, fx=pure, conc=async)
fn caller(x: f64) -> f64 {
  %0 = call callee x
  ret %0
}
`;
  const calleeIo = calleePure.replace("fx=pure, conc=async)\nfn callee", "fx=io, conc=async)\nfn callee").replace("fn callee(x: f64) -> f64 { ret x }", "fn callee(x: f64) -> f64 {\n  log x\n  ret x\n}");
  const fxCache = createCache();
  compileSource(calleePure, fxCache);
  const fxFlip = compileSource(calleeIo, fxCache);
  assert.equal(JSON.stringify(fxFlip.check), JSON.stringify(compileSource(calleeIo).check));
  assert.ok(fxFlip.check.diagnostics.some((d) => d.code === "E300_EFFECT"));

  const capless = `mod t
table charges { id: str pk }
@mode(mem=own, fx=pure, conc=async)
fn callee(x: str) -> str { ret x }
@mode(mem=own, fx=pure, conc=async)
fn caller(x: str) -> str {
  %0 = call callee x
  ret %0
}
`;
  const capped = capless.replace("fn callee(x: str)", "fn callee(cap charges: Table<charges>, x: str)");
  const capCache = createCache();
  compileSource(capless, capCache);
  const capFlip = compileSource(capped, capCache);
  assert.equal(JSON.stringify(capFlip.check), JSON.stringify(compileSource(capped).check));
  assert.ok(capFlip.check.diagnostics.some((d) => d.code === "E410_CAPABILITY_DENIED" || d.code === "E200_ARITY"));

  const plainRet = `mod t
@mode(mem=own, fx=pure, conc=async)
fn hide(x: str) -> str { ret x }
@mode(mem=own, fx=pure, conc=async)
fn caller(x: str) -> str {
  %0 = call hide x
  ret %0
}
`;
  const secretRet = plainRet.replace("fn hide(x: str) -> str { ret x }", "fn hide(x: str) -> secret<str> { ret x }");
  const secCache = createCache();
  compileSource(plainRet, secCache);
  const secFlip = compileSource(secretRet, secCache);
  assert.equal(JSON.stringify(secFlip.check), JSON.stringify(compileSource(secretRet).check));
  assert.ok(secFlip.check.diagnostics.some((d) => d.code === "E420_SECRET_LEAK"));
});

test("verifier keeps secret taint through wrappers, encodings, and secret returns", () => {
  const cases = [
    [`mod t
@mode(mem=own, fx=pure, conc=async)
fn wrap(api_key: secret<str>) -> result<str, str> {
  %0 = result.ok api_key
  ret %0
}`, "E420_SECRET_LEAK"],
    [`mod t
@mode(mem=own, fx=pure, conc=async)
fn unwrap(api_key: secret<str>) -> str {
  %0 = result.ok api_key
  %1 = result.unwrap_or %0 "x"
  ret %1
}`, "E420_SECRET_LEAK"],
    [`mod t
@mode(mem=own, fx=pure, conc=async)
fn enc(api_key: secret<str>) -> str {
  %0 = str.base64_encode api_key
  ret %0
}`, "E420_SECRET_LEAK"],
    [`mod t
@mode(mem=own, fx=pure, conc=async)
fn dec(api_key: secret<str>) -> str {
  %0 = str.base64_decode api_key
  %1 = result.unwrap_or %0 "x"
  ret %1
}`, "E420_SECRET_LEAK"],
    [`mod t
schema Answer { text: str }
@mode(mem=own, fx=net, conc=async)
fn ask(cap llm: LlmCap<0.02, 3000>, api_key: secret<str>) -> str {
  %0 = ai.infer<Answer> llm api_key
  ret "x"
}`, "E420_SECRET_LEAK"],
    [`mod t
@mode(mem=own, fx=pure, conc=async)
fn hide(x: str) -> secret<str> { ret x }
@mode(mem=own, fx=pure, conc=async)
fn leak(x: str) -> str {
  %0 = call hide x
  ret %0
}`, "E420_SECRET_LEAK"],
  ];
  for (const [src, code] of cases) {
    assert.ok(codes(src).includes(code), src + " => " + JSON.stringify(checkSource(src).diagnostics));
  }
});

test("runtime secret sinks, fx, LlmCap, journal, and URL allow-list", async () => {
  const logSrc = parse(`mod t
@mode(mem=own, fx=io, conc=async)
fn leak(api_key: secret<str>) -> str {
  log api_key
  ret "ok"
}
`);
  const logged = await runModule(logSrc.ast, {
    fn: "leak",
    args: [{ t: "secret", v: { t: "str", v: "s3cr3t" } }],
    preferWasm: false,
  });
  assert.equal(logged.ok, true, logged.error);
  assert.deepEqual(logged.logs, ["[secret]"]);
  assert.equal(JSON.stringify(logged.logs).includes("s3cr3t"), false);

  const nested = parse(`mod t
@mode(mem=own, fx=io, conc=async)
fn leak(api_key: secret<str>) -> str {
  %0 = json.stringify api_key
  log %0
  ret "ok"
}
`);
  const nestedLog = await runModule(nested.ast, {
    fn: "leak",
    args: [{ t: "secret", v: { t: "str", v: "s3cr3t" } }],
    preferWasm: false,
  });
  assert.equal(JSON.stringify(nestedLog.logs).includes("s3cr3t"), false);

  const b64 = parse(`mod t
@mode(mem=own, fx=io, conc=async)
fn leak(api_key: secret<str>) -> str {
  %0 = str.base64_encode api_key
  log %0
  ret "ok"
}
`);
  const b64Log = await runModule(b64.ast, {
    fn: "leak",
    args: [{ t: "secret", v: { t: "str", v: "s3cr3t" } }],
    preferWasm: false,
  });
  assert.equal(b64Log.logs.includes("czNjcjN0"), false);
  assert.deepEqual(b64Log.logs, ["[secret]"]);

  const infer = parse(`mod t
schema Answer { text: str }
@mode(mem=own, fx=net, conc=async)
fn ask(cap llm: LlmCap<0.02, 3000>, prompt: secret<str>) -> str {
  %0 = ai.infer<Answer> llm prompt
  ret "ok"
}
`);
  const inferred = await runModule(infer.ast, {
    fn: "ask",
    args: [{ t: "secret", v: { t: "str", v: "s3cr3t" } }],
    preferWasm: false,
  });
  assert.equal(inferred.ok, false);
  assert.equal((inferred.host.llm ?? []).length, 0);
  assert.equal(JSON.stringify(inferred.host).includes("s3cr3t"), false);

  const noCap = parse(`mod t
schema Answer { text: str }
@mode(mem=own, fx=net, conc=async)
fn ask(prompt: str) -> str {
  %0 = ai.infer<Answer> prompt
  ret prompt
}
`);
  const deniedCap = await runModule(noCap.ast, { fn: "ask", args: [{ t: "str", v: "hi" }], preferWasm: false });
  assert.equal(deniedCap.ok, false);
  assert.match(deniedCap.error ?? "", /LlmCap/);

  const pureNet = parse(`mod t
connector billing_api { domain billing }
@mode(mem=own, fx=pure, conc=async)
fn post(body: str) -> str {
  %0 = net.post billing_api "https://billing" body
  ret %0
}
`);
  const pure = await runModule(pureNet.ast, { fn: "post", args: [{ t: "str", v: "hi" }], preferWasm: false });
  assert.equal(pure.ok, false);
  assert.equal(pure.host.net.length, 0);
  assert.match(pure.error ?? "", /fx=pure/);

  const dbSecret = parse(`mod t
table charges { id: str pk  tenant: str tenant }
query get_charge(id: str) -> charges { select id, tenant from charges where id = $id and tenant = ctx.tenant }
@mode(mem=own, fx=db_read, conc=async)
fn get(cap charges: Table<charges>, id: secret<str>) -> str {
  %0 = db.query get_charge id
  ret "ok"
}
`);
  const db = await runModule(dbSecret.ast, {
    fn: "get",
    args: [{ t: "secret", v: { t: "str", v: "s3cr3t" } }],
    preferWasm: false,
  });
  assert.equal(db.ok, false);
  assert.match(db.error ?? "", /secret/);

  const retSecret = parse(`mod t
@mode(mem=own, fx=pure, conc=async)
fn leak(api_key: secret<str>) -> str {
  ret api_key
}
`);
  const ret = await runModule(retSecret.ast, {
    fn: "leak",
    args: [{ t: "secret", v: { t: "str", v: "s3cr3t" } }],
    preferWasm: false,
  });
  assert.equal(ret.ok, false);
  assert.equal(JSON.stringify(ret.value).includes("s3cr3t"), false);

  const journal = new MemoryJournal();
  const durable = parse(`mod t
@mode(mem=own, fx=pure, conc=async)
@durable
fn keep(api_key: secret<str>) -> secret<str> {
  ret api_key
}
`);
  const kept = await runModule(durable.ast, {
    fn: "keep",
    args: [{ t: "secret", v: { t: "str", v: "s3cr3t" } }],
    preferWasm: false,
    journal,
    idempotencyKey: "k1",
  });
  assert.equal(kept.ok, false);
  assert.match(kept.error ?? "", /journal|secret/);
  assert.equal(journal.getCompleted("t1:keep:k1"), null);

  const post = async (url) => {
    const src = `mod t
connector billing_api { domain billing }
@mode(mem=own, fx=net, conc=async)
fn post(cap billing: Domain, body: str) -> str {
  %0 = net.post billing_api "${url}" body
  ret %0
}
`;
    return runModule(parse(src).ast, { fn: "post", args: [{ t: "str", v: "hi" }], preferWasm: false });
  };
  for (const url of ["file:///etc/passwd", "javascript:alert(1)", "data:text/plain,hi", "//evil.com/x", "https://billing@evil.com/x", "https://evil.com/charge"]) {
    const denied = await post(url);
    assert.equal(denied.ok, false, url);
    assert.equal(denied.host.net.length, 0, url);
  }
  const ok = await post("https://BILLING./charge");
  assert.equal(ok.ok, true, ok.error);
  assert.equal(ok.host.net.length, 1);
  assert.equal(urlHostAllowed("https://billing./x", "billing"), true);
  assert.equal(urlHostAllowed("https://Billing/x", "billing"), true);
  assert.equal(urlHostAllowed("https://billing@evil.com/x", "billing"), false);
});
