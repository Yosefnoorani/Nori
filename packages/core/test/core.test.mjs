import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  parse,
  checkSource,
  compileSource,
  createCache,
  decodeVrb,
  encodeVrb,
  roundTripVrb,
  runModule,
  defaultHost,
  runSim,
  humanView,
  sha256Hex,
  encodeUleb128,
  decodeUleb128,
  wasmMagicOk,
  runWasmExport,
  VRB_MAGIC,
  applyFixes,
  checkCompatModules,
  verifyModule,
  astCanonical,
  formatSource,
  formatDiagnosticPretty,
  toSarif,
} from "../dist/index.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const ex = (name) => readFileSync(resolve(root, "examples", name), "utf8");

test("sha256 empty and abc", () => {
  assert.equal(sha256Hex(""), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  assert.equal(sha256Hex("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
});

test("uleb128 round trip", () => {
  for (const n of [0, 1, 127, 128, 255, 624485, 1000000]) {
    const enc = encodeUleb128(n);
    const dec = decodeUleb128(enc, 0);
    assert.equal(dec.value, n);
    assert.equal(dec.next, enc.length);
  }
});

test("vrb magic is \\0verlo", () => {
  assert.deepEqual([...VRB_MAGIC], [0x00, 0x76, 0x65, 0x72, 0x6c, 0x6f]);
});

test("examples parse and round-trip", () => {
  for (const name of ["01-numeric.verlo", "02-billing.verlo", "03-tenant.verlo", "04-ai-budget.verlo", "05-break-secret.verlo", "06-break-tenant.verlo"]) {
    const src = ex(name);
    const parsed = parse(src);
    assert.equal(parsed.diagnostics.length, 0, name + " " + JSON.stringify(parsed.diagnostics));
    assert.ok(parsed.ast);
    const rt = roundTripVrb(src);
    assert.equal(rt.ok, true, name + " " + rt.error);
    const enc = encodeVrb(parsed.ast);
    const dec = decodeVrb(enc.bytes);
    assert.equal(dec.name, parsed.ast.name);
  }
});

test("good examples verify", () => {
  for (const name of ["01-numeric.verlo", "02-billing.verlo", "03-tenant.verlo", "04-ai-budget.verlo"]) {
    const result = checkSource(ex(name));
    assert.equal(result.status, "ok", name + " " + JSON.stringify(result.diagnostics));
  }
});

test("secret leak is E420", () => {
  const result = checkSource(ex("05-break-secret.verlo"));
  assert.equal(result.status, "error");
  assert.ok(result.diagnostics.some((d) => d.code === "E420_SECRET_LEAK"));
  const d = result.diagnostics.find((x) => x.code === "E420_SECRET_LEAK");
  assert.equal(typeof d.fix_hint, "string");
  assert.equal(typeof d.line, "number");
  assert.ok("fn" in d && "instr" in d && "message" in d && "status" in d);
});

test("tenant, capability, and N+1 diagnostics", () => {
  const result = checkSource(ex("06-break-tenant.verlo"));
  const codes = result.diagnostics.map((d) => d.code);
  assert.ok(codes.includes("E430_TENANT_ISOLATION"));
  assert.ok(codes.includes("E410_CAPABILITY_DENIED"));
  assert.ok(codes.includes("E510_DB_N_PLUS_ONE"));
});

test("pure function cannot log", () => {
  const src = `mod t
@mode(mem=own, fx=pure, conc=async)
fn f(x: f64) -> f64 {
  log x
  ret x
}
`;
  const result = checkSource(src);
  assert.ok(result.diagnostics.some((d) => d.code === "E300_EFFECT"));
});

test("SSA reassignment and use-before-def", () => {
  const re = checkSource(`mod t
fn f(a: f64) -> f64 {
  %0 = add.f64 a a
  %0 = add.f64 a a
  ret %0
}
`);
  assert.ok(re.diagnostics.some((d) => d.code === "E210_SSA_REASSIGN"));
  const ub = checkSource(`mod t
fn f(a: f64) -> f64 {
  %1 = add.f64 a %0
  ret %1
}
`);
  assert.ok(ub.diagnostics.some((d) => d.code === "E211_USE_BEFORE_DEF"));
});

test("unknown column and raw SQL", () => {
  const col = checkSource(`mod t
table charges {
  id: str pk
  tenant: str tenant
}
query q(id: str) -> charges {
  select id, nope from charges where id = $id and tenant = ctx.tenant
}
`);
  assert.ok(col.diagnostics.some((d) => d.code === "E501_UNKNOWN_COLUMN"));
  const sql = checkSource(`mod t
@mode(mem=own, fx=db_read, conc=async)
fn f(cap charges: Table<charges>) -> str {
  %0 = db.query "select * from charges"
  ret "x"
}
`);
  assert.ok(sql.diagnostics.some((d) => d.code === "E502_SQL_INJECTION"));
});

test("AI budget required", () => {
  const result = checkSource(`mod t
schema Answer { text: str }
@mode(mem=own, fx=net, conc=async)
fn ask(prompt: str) -> str {
  %0 = ai.infer<Answer> prompt
  ret prompt
}
`);
  assert.ok(result.diagnostics.some((d) => d.code === "E710_AI_BUDGET_REQUIRED"));
});

test("compat breaking schema", () => {
  const oldS = `mod t
schema Charge { id: str  amount: f64 }
`;
  const newS = `mod t
schema Charge { id: str }
`;
  const a = parse(oldS).ast;
  const b = parse(newS).ast;
  const diags = checkCompatModules(a, b);
  assert.ok(diags.some((d) => d.code === "E610_BREAKING_SCHEMA"));
});

test("wasm magic and numeric execution", async () => {
  const compiled = compileSource(ex("01-numeric.verlo"));
  assert.equal(compiled.ok, true);
  assert.ok(compiled.wasm);
  assert.equal(wasmMagicOk(compiled.wasm.bytes), true);
  const taxed = await runWasmExport(compiled.wasm.bytes, "taxed", [10, 0.2]);
  assert.equal(taxed, 12);
  const sum = await runModule(compiled.ast, { fn: "checksum", args: [{ t: "slice_f64", v: [1, 2, 3, 4] }] });
  assert.equal(sum.ok, true);
  assert.equal(sum.value.v, 10);
  assert.equal(sum.usedWasm, true);
  const pos = await runModule(compiled.ast, { fn: "classify", args: [{ t: "f64", v: 5 }] });
  assert.equal(pos.value.v, 5);
  const neg = await runModule(compiled.ast, { fn: "classify", args: [{ t: "f64", v: -3 }] });
  assert.equal(neg.value.v + 0, 0);
});

test("wasm pre guard traps", async () => {
  const compiled = compileSource(ex("01-numeric.verlo"));
  await assert.rejects(() => runWasmExport(compiled.wasm.bytes, "taxed", [-1, 0.2]));
});

test("billing run and durable sim", async () => {
  const src = ex("02-billing.verlo");
  const ast = parse(src).ast;
  const run = await runModule(ast, {
    fn: "charge",
    args: [{ t: "str", v: "ch_1" }, { t: "str", v: "cust_9" }, { t: "f64", v: 42 }],
  });
  assert.equal(run.ok, true);
  assert.equal(run.value.v, 42);
  const sim = runSim(ast);
  assert.equal(sim.runs, 10000);
  assert.equal(sim.doubleCharges, 0);
  assert.equal(sim.ok, true);
  assert.ok(sim.elapsedMs < 1000);
});

test("human view includes audit", () => {
  const view = humanView(parse(ex("02-billing.verlo")).ast);
  assert.match(view.pseudocode, /function charge/);
  assert.match(view.auditText, /Security audit/);
  assert.ok(view.audit.tables.includes("charges"));
});

test("incremental cache reuses unchanged functions", () => {
  const cache = createCache();
  const src = ex("01-numeric.verlo");
  const first = compileSource(src, cache);
  assert.equal(first.rebuilt.length, 3);
  const second = compileSource(src, cache);
  assert.equal(second.reused.length, 3);
  const changed = src.replace("add.f64 price %0", "add.f64 price price");
  const third = compileSource(changed, cache);
  assert.ok(third.rebuilt.includes("taxed"));
  assert.ok(third.reused.includes("checksum"));
});

function bytesEqual(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

test("partial-edit incremental compile matches cold bytes", () => {
  const src = ex("01-numeric.verlo");
  const cache = createCache();
  compileSource(src, cache);
  const edited = src.replace("add.f64 price %0", "add.f64 price price");
  const incremental = compileSource(edited, cache);
  const cold = compileSource(edited);
  assert.equal(bytesEqual(incremental.vrb, cold.vrb), true);
  assert.equal(bytesEqual(incremental.wasm.bytes, cold.wasm.bytes), true);
  assert.deepEqual(incremental.hashes, cold.hashes);

  const shifted = `// pad\n${edited}`;
  const shiftedInc = compileSource(shifted, cache);
  const shiftedCold = compileSource(shifted);
  assert.equal(bytesEqual(shiftedInc.vrb, shiftedCold.vrb), true);
  assert.equal(bytesEqual(shiftedInc.wasm.bytes, shiftedCold.wasm.bytes), true);
  assert.deepEqual(shiftedInc.hashes, shiftedCold.hashes);
});

test("incremental cache reports reuse, rebuild, and eviction", () => {
  const cache = createCache();
  const src = `mod t
@mode(mem=own, fx=pure, conc=async)
fn a(x: f64) -> f64 { ret x }
@mode(mem=own, fx=pure, conc=async)
fn b(x: f64) -> f64 { ret x }
`;
  const first = compileSource(src, cache);
  assert.deepEqual(first.rebuilt.sort(), ["a", "b"]);
  const edited = src.replace("fn b(x: f64) -> f64 { ret x }", "fn b(x: f64) -> f64 {\n  %0 = add.f64 x x\n  ret %0\n}");
  const second = compileSource(edited, cache);
  assert.ok(second.reused.includes("a"));
  assert.ok(second.rebuilt.includes("b"));
  const removed = `mod t
@mode(mem=own, fx=pure, conc=async)
fn a(x: f64) -> f64 { ret x }
`;
  compileSource(removed, cache);
  assert.equal(cache.functions.has("b"), false);
  assert.equal(cache.functions.has("a"), true);
});

test("non-function declaration edits still match cold output", () => {
  const src = `mod t
schema Answer { text: str }
table charges {
  id: str pk
  tenant: str tenant
}
@mode(mem=own, fx=pure, conc=async)
fn id(x: f64) -> f64 { ret x }
`;
  const cache = createCache();
  compileSource(src, cache);
  const edited = src.replace("text: str", "text: str\n  code: str");
  const incremental = compileSource(edited, cache);
  const cold = compileSource(edited);
  assert.equal(bytesEqual(incremental.vrb, cold.vrb), true);
  assert.equal(bytesEqual(incremental.wasm.bytes, cold.wasm.bytes), true);
  assert.deepEqual(incremental.hashes, cold.hashes);
  assert.ok(incremental.reused.includes("id"));
});

test("CRLF, secret return, net cap, and module compat", () => {
  const crlf = checkSource("mod t\r\nfn f(a: f64) -> f64 {\r\n  %0 = add.f64 a a\r\n  ret %0\r\n}\r\n");
  assert.equal(crlf.status, "ok");
  const secretRet = checkSource(`mod t
fn f(api_key: secret<str>) -> str {
  ret api_key
}
`);
  assert.ok(secretRet.diagnostics.some((d) => d.code === "E420_SECRET_LEAK"));
  const net = checkSource(`mod t
connector stripe { domain payments }
@mode(mem=own, fx=net, conc=async)
fn pay(body: str) -> str {
  %0 = net.post stripe "https://pay.example" body
  ret %0
}
`);
  assert.ok(net.diagnostics.some((d) => d.code === "E410_CAPABILITY_DENIED"));
  const compat = checkSource(`mod t
schema V1 { id: str  amount: f64 }
schema V2 { id: str }
@compat(V1 -> V2)
`);
  assert.ok(compat.diagnostics.some((d) => d.code === "E610_BREAKING_SCHEMA"));
});

test("applyFixes can add tenant predicate", () => {
  const src = ex("06-break-tenant.verlo");
  const result = checkSource(src);
  const fixed = applyFixes(src, result.diagnostics);
  assert.match(fixed.source, /ctx.tenant/);
  assert.ok(fixed.applied >= 1);
});

test("phi loops compute gcd and factorial", async () => {
  const src = readFileSync(resolve(root, "examples/rosetta/01_math_algorithms.verlo"), "utf8");
  assert.equal(checkSource(src).status, "ok");
  const ast = parse(src).ast;
  const gcd = await runModule(ast, { fn: "gcd", args: [{ t: "i64", v: 48n }, { t: "i64", v: 18n }], preferWasm: false });
  const fact = await runModule(ast, { fn: "factorial", args: [{ t: "i64", v: 5n }], preferWasm: false });
  assert.equal(gcd.ok, true, gcd.error);
  assert.equal(fact.ok, true, fact.error);
  assert.equal(gcd.value.v, 6n);
  assert.equal(fact.value.v, 120n);
});

test("DbRead tenant capability and batched query verify", () => {
  const src = readFileSync(resolve(root, "examples/rosetta/06_databases_sql.verlo"), "utf8");
  const result = checkSource(src);
  assert.equal(result.status, "ok", JSON.stringify(result.diagnostics));
  const parsed = parse(src);
  assert.ok(parsed.ast.decls.some((d) => d.kind === "query" && d.op === "upsert"));
  assert.ok(parsed.ast.decls.some((d) => d.kind === "query" && (d.joins ?? []).length > 0));
});

test("HMAC-SHA256 webhook sign and verify", async () => {
  const src = readFileSync(resolve(root, "examples/rosetta/08_web_apis_security.verlo"), "utf8");
  assert.equal(checkSource(src).status, "ok");
  const ast = parse(src).ast;
  const key = { t: "secret", v: { t: "str", v: "key" } };
  const body = { t: "str", v: "The quick brown fox jumps over the lazy dog" };
  const signed = await runModule(ast, { fn: "sign_webhook", args: [key, body], preferWasm: false });
  assert.equal(signed.ok, true, signed.error);
  assert.equal(signed.value.v, "f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8");
  const verified = await runModule(ast, {
    fn: "verify_webhook",
    args: [key, body, { t: "str", v: signed.value.v }],
    preferWasm: false,
  });
  assert.equal(verified.value.v, true);
});

test("call effect subsumption is E300", () => {
  const bad = checkSource(`mod t
connector stripe { domain payments }
@mode(mem=own, fx=net, conc=async)
fn post(cap payments: Domain, body: str) -> str {
  %0 = net.post stripe "https://pay.example" body
  ret %0
}
@mode(mem=own, fx=pure, conc=async)
fn wrap(cap payments: Domain, body: str) -> str {
  %0 = call post payments body
  ret %0
}
`);
  assert.equal(bad.status, "error");
  assert.ok(bad.diagnostics.some((d) => d.code === "E300_EFFECT"));
  const good = checkSource(`mod t
@mode(mem=own, fx=pure, conc=async)
fn add1(x: f64) -> f64 {
  %0 = add.f64 x 1.0
  ret %0
}
@mode(mem=own, fx=pure, conc=async)
fn wrap(x: f64) -> f64 {
  %0 = call add1 x
  ret %0
}
`);
  assert.equal(good.status, "ok", JSON.stringify(good.diagnostics));
});

test("call checks argument types, secrets, and caps", () => {
  const typed = checkSource(`mod t
@mode(mem=own, fx=pure, conc=async)
fn takes_f64(x: f64) -> f64 { ret x }
@mode(mem=own, fx=pure, conc=async)
fn wrap(s: str) -> f64 {
  %0 = call takes_f64 s
  ret %0
}
`);
  assert.ok(typed.diagnostics.some((d) => d.code === "E200_TYPE"));
  const leak = checkSource(`mod t
@mode(mem=own, fx=pure, conc=async)
fn takes_str(x: str) -> str { ret x }
@mode(mem=own, fx=pure, conc=async)
fn wrap(api_key: secret<str>) -> str {
  %0 = call takes_str api_key
  ret %0
}
`);
  assert.ok(leak.diagnostics.some((d) => d.code === "E420_SECRET_LEAK"));
  const cap = checkSource(`mod t
table charges {
  id: str pk
  tenant: str tenant
}
@mode(mem=own, fx=db_read, conc=async)
fn load(cap charges: Table<charges>, id: str) -> str { ret id }
@mode(mem=own, fx=db_read, conc=async)
fn wrap(id: str) -> str {
  %0 = call load id id
  ret %0
}
`);
  assert.ok(cap.diagnostics.some((d) => d.code === "E410_CAPABILITY_DENIED"));
  const good = checkSource(`mod t
@mode(mem=own, fx=pure, conc=async)
fn takes_f64(x: f64) -> f64 { ret x }
@mode(mem=own, fx=pure, conc=async)
fn wrap(x: f64) -> f64 {
  %0 = call takes_f64 x
  ret %0
}
`);
  assert.equal(good.status, "ok", JSON.stringify(good.diagnostics));
});

test("unconditional br back-edge flags N+1", () => {
  const bad = checkSource(`mod t
table charges {
  id: str pk
  tenant: str tenant
}
query get_charge(id: str) -> charges {
  select id, tenant from charges where id = $id and tenant = ctx.tenant
}
@mode(mem=own, fx=db_read, conc=async)
fn scan(cap charges: Table<charges>, id: str) -> str {
  label loop
  %0 = db.query get_charge id
  br loop
}
`);
  assert.ok(bad.diagnostics.some((d) => d.code === "E510_DB_N_PLUS_ONE"));
  const good = checkSource(`mod t
table charges {
  id: str pk
  tenant: str tenant
}
query get_charge(id: str) -> charges {
  select id, tenant from charges where id = $id and tenant = ctx.tenant
}
@mode(mem=own, fx=db_read, conc=async)
fn load(cap charges: Table<charges>, id: str) -> str {
  %0 = db.query get_charge id
  ret id
}
`);
  assert.equal(good.status, "ok", JSON.stringify(good.diagnostics));
});

test("upsert requires fx=db_write", () => {
  const bad = checkSource(`mod t
table charges {
  id: str pk
  tenant: str tenant
  amount: f64
}
query save(id: str, amount: f64) -> charges {
  upsert into charges (id, tenant, amount) values ($id, ctx.tenant, $amount)
}
@mode(mem=own, fx=db_read, conc=async)
fn write(cap charges: Table<charges>, id: str, amount: f64) -> charges {
  %0 = db.query save id amount
  ret %0
}
`);
  assert.ok(bad.diagnostics.some((d) => d.code === "E300_EFFECT"));
  const good = checkSource(`mod t
table charges {
  id: str pk
  tenant: str tenant
  amount: f64
}
query save(id: str, amount: f64) -> charges {
  upsert into charges (id, tenant, amount) values ($id, ctx.tenant, $amount)
}
@mode(mem=own, fx=db_write, conc=async)
fn write(cap charges: Table<charges>, id: str, amount: f64) -> charges {
  %0 = db.query save id amount
  ret %0
}
`);
  assert.equal(good.status, "ok", JSON.stringify(good.diagnostics));
});

test("return type mismatch is E200", () => {
  const bad = checkSource(`mod t
@mode(mem=own, fx=pure, conc=async)
fn f() -> f64 {
  ret "nope"
}
`);
  assert.ok(bad.diagnostics.some((d) => d.code === "E200_TYPE"));
  const good = checkSource(`mod t
@mode(mem=own, fx=pure, conc=async)
fn f(x: f64) -> f64 {
  ret x
}
`);
  assert.equal(good.status, "ok", JSON.stringify(good.diagnostics));
});

test("domain caps match by name without a wildcard", () => {
  const bad = checkSource(`mod t
connector stripe { domain payments }
@mode(mem=own, fx=net, conc=async)
fn pay(cap net: Domain, body: str) -> str {
  %0 = net.post stripe "https://pay.example" body
  ret %0
}
`);
  assert.ok(bad.diagnostics.some((d) => d.code === "E410_CAPABILITY_DENIED"));
  const good = checkSource(`mod t
connector stripe { domain payments }
@mode(mem=own, fx=net, conc=async)
fn pay(cap payments: Domain, body: str) -> str {
  %0 = net.post stripe "https://pay.example" body
  ret %0
}
`);
  assert.equal(good.status, "ok", JSON.stringify(good.diagnostics));
});

test("frame stats and durable 10k sim", async () => {
  const ds = readFileSync(resolve(root, "examples/rosetta/07_data_science_r.verlo"), "utf8");
  const mean = await runModule(parse(ds).ast, {
    fn: "mean_xs",
    args: [{ t: "slice_f64", v: [1, 2, 3, 4] }],
    preferWasm: false,
  });
  assert.equal(mean.value.v, 2.5);
  const ai = readFileSync(resolve(root, "examples/rosetta/09_ai_durable_sim.verlo"), "utf8");
  assert.equal(checkSource(ai).status, "ok");
  const report = runSim(parse(ai).ast);
  assert.equal(report.runs, 10000);
  assert.equal(report.doubleCharges, 0);
  assert.equal(report.ok, true);
});

test("secret taint survives string, json, and phi transforms", () => {
  const trim = checkSource(`mod t
@mode(mem=own, fx=io, conc=async)
fn leak(s: secret<str>) -> str {
  %0 = str.trim s
  log %0
  ret "ok"
}
`);
  assert.ok(trim.diagnostics.some((d) => d.code === "E420_SECRET_LEAK"), JSON.stringify(trim.diagnostics));

  const json = checkSource(`mod t
@mode(mem=own, fx=io, conc=async)
fn leak(s: secret<str>) -> str {
  %0 = json.stringify s
  log %0
  ret "ok"
}
`);
  assert.ok(json.diagnostics.some((d) => d.code === "E420_SECRET_LEAK"), JSON.stringify(json.diagnostics));

  const phi = checkSource(`mod t
@mode(mem=own, fx=io, conc=async)
fn leak(safe: str, secret_val: secret<str>) -> str {
  %0 = phi safe secret_val
  log %0
  ret safe
}
`);
  assert.ok(phi.diagnostics.some((d) => d.code === "E420_SECRET_LEAK"), JSON.stringify(phi.diagnostics));

  const hmac = checkSource(`mod t
@mode(mem=own, fx=pure, conc=async)
fn sign_webhook(key: secret<str>, body: str) -> str {
  %0 = hmac.sha256 key body
  ret %0
}
`);
  assert.equal(hmac.status, "ok", JSON.stringify(hmac.diagnostics));

  const webhook = checkSource(`mod t
@mode(mem=own, fx=pure, conc=async)
fn verify_webhook(key: secret<str>, body: str, sig: str) -> bool {
  %0 = webhook.verify key body sig
  ret %0
}
`);
  assert.equal(webhook.status, "ok", JSON.stringify(webhook.diagnostics));

  const querySecret = checkSource(`mod t
table charges {
  id: str pk
  tenant: str tenant
}
query get_charge(id: str) -> charges {
  select id, tenant from charges where id = $id and tenant = ctx.tenant
}
@mode(mem=own, fx=db_read, conc=async)
fn load(cap charges: Table<charges>, id: secret<str>) -> str {
  %0 = db.query get_charge id
  ret "ok"
}
`);
  assert.ok(querySecret.diagnostics.some((d) => d.code === "E420_SECRET_LEAK"), JSON.stringify(querySecret.diagnostics));
});

test("capability identity and non-cap parameters are E410", () => {
  const cross = checkSource(`mod t
@mode(mem=own, fx=pure, conc=async)
fn callee(cap b: Domain) -> str { ret "ok" }
@mode(mem=own, fx=pure, conc=async)
fn caller(cap a: Domain) -> str {
  %0 = call callee a
  ret %0
}
`);
  assert.ok(cross.diagnostics.some((d) => d.code === "E410_CAPABILITY_DENIED"), JSON.stringify(cross.diagnostics));

  const llm = checkSource(`mod t
schema Answer { text: str }
@mode(mem=own, fx=net, conc=async)
fn ask(llm: LlmCap<0.02, 3000>, prompt: str) -> str {
  %0 = ai.infer<Answer> llm prompt
  ret prompt
}
`);
  assert.ok(llm.diagnostics.some((d) => d.code === "E410_CAPABILITY_DENIED"), JSON.stringify(llm.diagnostics));

  const table = checkSource(`mod t
table charges {
  id: str pk
  tenant: str tenant
}
query get_charge(id: str) -> charges {
  select id, tenant from charges where id = $id and tenant = ctx.tenant
}
@mode(mem=own, fx=db_read, conc=async)
fn load(charges: Table<charges>, id: str) -> str {
  %0 = db.query get_charge id
  ret id
}
`);
  assert.ok(table.diagnostics.some((d) => d.code === "E410_CAPABILITY_DENIED"), JSON.stringify(table.diagnostics));

  const passTable = checkSource(`mod t
table charges {
  id: str pk
  tenant: str tenant
}
@mode(mem=own, fx=db_read, conc=async)
fn load(cap charges: Table<charges>, id: str) -> str { ret id }
@mode(mem=own, fx=db_read, conc=async)
fn wrap(charges: Table<charges>, id: str) -> str {
  %0 = call load charges id
  ret %0
}
`);
  assert.ok(passTable.diagnostics.some((d) => d.code === "E410_CAPABILITY_DENIED"), JSON.stringify(passTable.diagnostics));
});

test("indirect calls enforce fx, caps, and secrets", () => {
  const spawn = checkSource(`mod t
connector stripe { domain payments }
@mode(mem=own, fx=net, conc=async)
fn post(cap payments: Domain, body: str) -> str {
  %0 = net.post stripe "https://pay.example" body
  ret %0
}
@mode(mem=own, fx=pure, conc=async)
fn wrap(cap payments: Domain, body: str) -> str {
  %0 = async.spawn post body
  ret %0
}
`);
  assert.ok(spawn.diagnostics.some((d) => d.code === "E300_EFFECT"), JSON.stringify(spawn.diagnostics));

  const retry = checkSource(`mod t
table charges {
  id: str pk
  tenant: str tenant
  amount: f64
}
query save(id: str, amount: f64) -> charges {
  upsert into charges (id, tenant, amount) values ($id, ctx.tenant, $amount)
}
@mode(mem=own, fx=db_write, conc=async)
fn write(cap charges: Table<charges>, id: str, amount: f64) -> charges {
  %0 = db.query save id amount
  ret %0
}
@mode(mem=own, fx=pure, conc=async)
fn wrap(cap charges: Table<charges>, id: str, amount: f64) -> charges {
  %0 = policy.retry write id amount
  ret %0
}
`);
  assert.ok(retry.diagnostics.some((d) => d.code === "E300_EFFECT"), JSON.stringify(retry.diagnostics));

  const missingCap = checkSource(`mod t
connector stripe { domain payments }
@mode(mem=own, fx=net, conc=async)
fn post(cap payments: Domain, body: str) -> str {
  %0 = net.post stripe "https://pay.example" body
  ret %0
}
@mode(mem=own, fx=net, conc=async)
fn wrap(body: str) -> str {
  %0 = async.spawn post body
  ret %0
}
`);
  assert.ok(missingCap.diagnostics.some((d) => d.code === "E410_CAPABILITY_DENIED"), JSON.stringify(missingCap.diagnostics));
});

test("join caps, tenant isolation, and tenant-scoped upsert", async () => {
  const noJoinCap = checkSource(`mod t
table charges {
  id: str pk
  tenant: str tenant
  customer: str
}
table customers {
  id: str pk
  tenant: str tenant
  name: str
}
query join_customer() -> charges {
  select id, customer from charges where tenant = ctx.tenant and customers.tenant = ctx.tenant join customers on customer = id
}
@mode(mem=own, fx=db_read, conc=async)
fn joined(cap charges: Table<charges>) -> charges {
  %0 = db.query join_customer
  ret %0
}
`);
  assert.ok(noJoinCap.diagnostics.some((d) => d.code === "E410_CAPABILITY_DENIED"), JSON.stringify(noJoinCap.diagnostics));

  const noJoinTenant = checkSource(`mod t
table charges {
  id: str pk
  tenant: str tenant
  customer: str
}
table customers {
  id: str pk
  tenant: str tenant
  name: str
}
query join_customer() -> charges {
  select id, customer from charges where tenant = ctx.tenant join customers on customer = id
}
@mode(mem=own, fx=db_read, conc=async)
fn joined(cap charges: Table<charges>, cap customers: Table<customers>) -> charges {
  %0 = db.query join_customer
  ret %0
}
`);
  assert.ok(noJoinTenant.diagnostics.some((d) => d.code === "E430_TENANT_ISOLATION"), JSON.stringify(noJoinTenant.diagnostics));
  assert.ok(noJoinTenant.diagnostics.some((d) => d.message.includes("customers")), JSON.stringify(noJoinTenant.diagnostics));

  const sql = readFileSync(resolve(root, "examples/rosetta/06_databases_sql.verlo"), "utf8");
  assert.equal(checkSource(sql).status, "ok", JSON.stringify(checkSource(sql).diagnostics));
  const ast = parse(sql).ast;
  const joined = await runModule(ast, { fn: "joined_charges", preferWasm: false });
  assert.equal(joined.ok, true, joined.error);

  const host = defaultHost();
  host.tables.charges.push({
    id: { t: "str", v: "ch_shared" },
    tenant: { t: "str", v: "t2" },
    customer: { t: "str", v: "cust_other" },
    amount: { t: "f64", v: 3 },
  });
  const saved = await runModule(ast, {
    fn: "save_charge",
    args: [
      { t: "str", v: "ch_shared" },
      { t: "str", v: "cust_9" },
      { t: "f64", v: 11 },
    ],
    host,
    preferWasm: false,
  });
  assert.equal(saved.ok, true, saved.error);
  const other = host.tables.charges.find((r) => r.id.t === "str" && r.id.v === "ch_shared" && r.tenant.t === "str" && r.tenant.v === "t2");
  assert.ok(other);
  assert.equal(other.customer.t === "str" ? other.customer.v : "", "cust_other");
  const mine = host.tables.charges.find((r) => r.id.t === "str" && r.id.v === "ch_shared" && r.tenant.t === "str" && r.tenant.v === "t1");
  assert.ok(mine);
});

test("runtime net.post rejects secrets unless connector allows them", async () => {
  const blocked = parse(`mod t
connector billing_api { domain billing }
@mode(mem=own, fx=net, conc=async)
fn leak(cap billing: Domain, api_key: secret<str>) -> str {
  %0 = net.post billing_api "https://billing" api_key
  ret %0
}
`);
  assert.equal(blocked.diagnostics.length, 0, JSON.stringify(blocked.diagnostics));
  const denied = await runModule(blocked.ast, {
    fn: "leak",
    args: [{ t: "secret", v: { t: "str", v: "s3cr3t" } }],
    preferWasm: false,
  });
  assert.equal(denied.ok, false);
  assert.equal(denied.host.net.length, 0);
  assert.equal(JSON.stringify(denied.host.net).includes("s3cr3t"), false);

  const allowed = parse(`mod t
connector billing_api {
  domain billing
  allow_secrets true
}
@mode(mem=own, fx=net, conc=async)
fn send(cap billing: Domain, api_key: secret<str>) -> str {
  %0 = net.post billing_api "https://billing" api_key
  ret %0
}
`);
  assert.equal(checkSource(`mod t
connector billing_api {
  domain billing
  allow_secrets true
}
@mode(mem=own, fx=net, conc=async)
fn send(cap billing: Domain, api_key: secret<str>) -> str {
  %0 = net.post billing_api "https://billing" api_key
  ret %0
}
`).status, "ok");
  const sent = await runModule(allowed.ast, {
    fn: "send",
    args: [{ t: "secret", v: { t: "str", v: "s3cr3t" } }],
    preferWasm: false,
  });
  assert.equal(sent.ok, true, sent.error);
  assert.equal(sent.host.net.length, 1);
});

const durableSrc = `mod durable_host
table charges {
  id: str pk
  tenant: str tenant
  customer: str
  amount: f64
}
query insert_charge(id: str, customer: str, amount: f64) -> charges {
  insert into charges (id, tenant, customer, amount) values ($id, ctx.tenant, $customer, $amount)
}
query insert_audit(id: str, customer: str, amount: f64) -> charges {
  insert into charges (id, tenant, customer, amount) values ($id, ctx.tenant, $customer, $amount)
}
connector billing_api { domain billing }
@mode(mem=own, fx=db_write, conc=async)
@durable
fn persist_charge(cap charges: Table<charges>, id: str, customer: str, amount: f64) -> f64 {
  %0 = db.query insert_charge id customer amount
  %1 = db.query insert_audit id customer amount
  ret amount
}
@mode(mem=own, fx=net, conc=async)
@durable
fn notify_charge(cap billing: Domain, body: str) -> str {
  %0 = net.post billing_api "https://billing/charge" body
  ret %0
}
`;

test("durable idempotent replay skips duplicate side effects", async () => {
  const ast = parse(durableSrc).ast;
  assert.equal(checkSource(durableSrc).status, "ok", JSON.stringify(checkSource(durableSrc).diagnostics));
  const host = defaultHost();
  host.tables.charges = [];
  const args = [{ t: "str", v: "ch_d1" }, { t: "str", v: "cust_9" }, { t: "f64", v: 7 }];
  const first = await runModule(ast, {
    fn: "persist_charge",
    args,
    host,
    idempotencyKey: "pay-1",
    preferWasm: false,
  });
  assert.equal(first.ok, true, first.error);
  const posted = await runModule(ast, {
    fn: "notify_charge",
    args: [{ t: "str", v: "cust_9" }],
    host,
    idempotencyKey: "pay-1-notify",
    preferWasm: false,
  });
  assert.equal(posted.ok, true, posted.error);
  assert.equal(host.tables.charges.length, 2);
  assert.equal(host.net.length, 1);
  const second = await runModule(ast, {
    fn: "persist_charge",
    args,
    host,
    idempotencyKey: "pay-1",
    preferWasm: false,
  });
  const postedAgain = await runModule(ast, {
    fn: "notify_charge",
    args: [{ t: "str", v: "cust_9" }],
    host,
    idempotencyKey: "pay-1-notify",
    preferWasm: false,
  });
  assert.equal(second.ok, true, second.error);
  assert.equal(second.replayed, true);
  assert.equal(postedAgain.replayed, true);
  assert.equal(host.tables.charges.length, 2);
  assert.equal(host.net.length, 1);
});

test("durable crash recovery replays persisted steps", async () => {
  const ast = parse(durableSrc).ast;
  const host = defaultHost();
  host.tables.charges = [];
  const args = [{ t: "str", v: "ch_d2" }, { t: "str", v: "cust_9" }, { t: "f64", v: 9 }];
  const crashed = await runModule(ast, {
    fn: "persist_charge",
    args,
    host,
    idempotencyKey: "pay-crash",
    failAtStep: 0,
    preferWasm: false,
  });
  assert.equal(crashed.ok, false);
  assert.match(crashed.error ?? "", /simulated crash after durable step 0/);
  assert.equal(host.tables.charges.length, 1);
  const recovered = await runModule(ast, {
    fn: "persist_charge",
    args,
    host,
    idempotencyKey: "pay-crash",
    preferWasm: false,
  });
  assert.equal(recovered.ok, true, recovered.error);
  assert.equal(host.tables.charges.length, 2);
});

test("runtime connector domain mismatch is rejected", async () => {
  const src = `mod t
connector billing_api { domain billing }
@mode(mem=own, fx=net, conc=async)
fn post(cap billing: Domain, body: str) -> str {
  %0 = net.post billing_api "https://evil.example/charge" body
  ret %0
}
`;
  const ast = parse(src).ast;
  const result = await runModule(ast, {
    fn: "post",
    args: [{ t: "str", v: "hi" }],
    preferWasm: false,
  });
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /domain/);
  assert.equal(result.host.net.length, 0);
});

test("policy retry recovers and circuit breaker opens", async () => {
  const src = `mod t
connector billing_api { domain billing }
@mode(mem=own, fx=net, conc=async)
@policy(timeout=5000, retry=2, circuit_breaker=2)
fn post(cap billing: Domain, body: str) -> str {
  %0 = net.post billing_api "https://billing/charge" body
  ret %0
}
`;
  assert.equal(checkSource(src).status, "ok", JSON.stringify(checkSource(src).diagnostics));
  const ast = parse(src).ast;
  let calls = 0;
  const host = defaultHost();
  const recovered = await runModule(ast, {
    fn: "post",
    args: [{ t: "str", v: "hi" }],
    host,
    preferWasm: false,
    netHandler: () => {
      calls++;
      if (calls === 1) throw new Error("transient");
      return { t: "str", v: "ok" };
    },
  });
  assert.equal(recovered.ok, true, recovered.error);
  assert.equal(calls, 2);

  const failing = defaultHost();
  const firstFail = await runModule(ast, {
    fn: "post",
    args: [{ t: "str", v: "hi" }],
    host: failing,
    preferWasm: false,
    netHandler: () => { throw new Error("down"); },
  });
  assert.equal(firstFail.ok, false);
  const secondFail = await runModule(ast, {
    fn: "post",
    args: [{ t: "str", v: "hi" }],
    host: failing,
    preferWasm: false,
    netHandler: () => { throw new Error("down"); },
  });
  assert.equal(secondFail.ok, false);
  let thirdCalls = 0;
  const opened = await runModule(ast, {
    fn: "post",
    args: [{ t: "str", v: "hi" }],
    host: failing,
    preferWasm: false,
    netHandler: () => {
      thirdCalls++;
      return { t: "str", v: "ok" };
    },
  });
  assert.equal(opened.ok, false);
  assert.match(opened.error ?? "", /circuit breaker open/);
  assert.equal(thirdCalls, 0);
});

test("contract validation rejects invalid, unsat, pre, and post violations", () => {
  const invalid = checkSource(`mod t
@mode(mem=own, fx=pure, conc=async)
fn f(x: f64) -> f64
  @pre y >= 0.0
{
  ret x
}
`);
  assert.ok(invalid.diagnostics.some((d) => d.code === "E230_CONTRACT_INVALID"), JSON.stringify(invalid.diagnostics));

  const unsat = checkSource(`mod t
@mode(mem=own, fx=pure, conc=async)
fn f(x: f64) -> f64
  @pre x > 10.0
  @pre x < 5.0
{
  ret x
}
`);
  assert.ok(unsat.diagnostics.some((d) => d.code === "E230_CONTRACT_UNSAT"), JSON.stringify(unsat.diagnostics));

  const pre = checkSource(`mod t
@mode(mem=own, fx=pure, conc=async)
fn taxed(amount: f64, rate: f64) -> f64
  @pre amount >= 0.0
{
  %0 = mul.f64 amount rate
  %1 = add.f64 amount %0
  ret %1
}
@mode(mem=own, fx=pure, conc=async)
fn wrap() -> f64 {
  %0 = call taxed -1.0 0.1
  ret %0
}
`);
  assert.ok(pre.diagnostics.some((d) => d.code === "E231_CONTRACT_PRE_VIOLATED"), JSON.stringify(pre.diagnostics));
  const preDiag = pre.diagnostics.find((d) => d.code === "E231_CONTRACT_PRE_VIOLATED");
  assert.equal(typeof preDiag.fix_hint, "string");
  assert.ok(preDiag.fix_hint.length > 0);

  const post = checkSource(`mod t
@mode(mem=own, fx=pure, conc=async)
fn f() -> f64
  @post result >= 0.0
{
  ret -5.0
}
`);
  assert.ok(post.diagnostics.some((d) => d.code === "E232_CONTRACT_POST_VIOLATED"), JSON.stringify(post.diagnostics));

  const proven = checkSource(`mod t
@mode(mem=own, fx=pure, conc=async)
fn f(x: f64) -> f64
  @pre x >= 0.0
  @post result >= 0.0
{
  %0 = add.f64 x 1.0
  ret %0
}
@mode(mem=own, fx=pure, conc=async)
fn wrap(x: f64) -> f64
  @pre x >= 0.0
{
  %0 = call f x
  ret %0
}
`);
  assert.equal(proven.status, "ok", JSON.stringify(proven.diagnostics));
});

test("SSA and IR invariants reject phi mismatch, duplicate labels, duplicate decls, missing ret, and weak LlmCap", () => {
  const phiDirect = checkSource(`mod t
@mode(mem=own, fx=pure, conc=async)
fn f() -> f64 {
  %0 = add.f64 1.0 2.0
  %1 = add.i64 1 2
  %2 = phi %0 %1
  ret %2
}
`);
  assert.ok(phiDirect.diagnostics.some((d) => d.code === "E200_TYPE"), JSON.stringify(phiDirect.diagnostics));

  const phiBack = checkSource(`mod t
@mode(mem=own, fx=pure, conc=async)
fn f(n: i64) -> i64 {
  label head
  %0 = phi 0 %2
  %1 = add.i64 %0 1
  %2 = add.f64 1.0 2.0
  %3 = eq.i64 %1 3
  br_if %3 done
  %4 = eq.i64 0 0
  br_if %4 head
  label done
  ret %0
}
`);
  assert.ok(phiBack.diagnostics.some((d) => d.code === "E200_TYPE"), JSON.stringify(phiBack.diagnostics));

  const dupLabel = checkSource(`mod t
@mode(mem=own, fx=pure, conc=async)
fn f() -> f64 {
  label again
  %0 = add.f64 1.0 2.0
  label again
  ret %0
}
`);
  assert.ok(dupLabel.diagnostics.some((d) => d.code === "E212_DUPLICATE_LABEL"), JSON.stringify(dupLabel.diagnostics));

  const dupDecl = checkSource(`mod t
@mode(mem=own, fx=pure, conc=async)
fn f() -> f64 { ret 1.0 }
@mode(mem=own, fx=pure, conc=async)
fn f() -> f64 { ret 2.0 }
`);
  assert.ok(dupDecl.diagnostics.some((d) => d.code === "E213_DUPLICATE_DECL"), JSON.stringify(dupDecl.diagnostics));

  const missingRet = checkSource(`mod t
@mode(mem=own, fx=pure, conc=async)
fn f() -> f64 {
  %0 = add.f64 1.0 2.0
}
`);
  assert.ok(missingRet.diagnostics.some((d) => d.code === "E214_MISSING_RET"), JSON.stringify(missingRet.diagnostics));

  const weakDirect = checkSource(`mod t
@mode(mem=own, fx=pure, conc=async)
fn callee(cap llm: LlmCap<0.02, 3000>) -> f64 { ret 1.0 }
@mode(mem=own, fx=pure, conc=async)
fn caller(cap llm: LlmCap<0.01, 1000>) -> f64 {
  %0 = call callee llm
  ret %0
}
`);
  assert.ok(weakDirect.diagnostics.some((d) => d.code === "E410_CAPABILITY_DENIED"), JSON.stringify(weakDirect.diagnostics));

  const strongDirect = checkSource(`mod t
@mode(mem=own, fx=pure, conc=async)
fn callee(cap llm: LlmCap<0.02, 3000>) -> f64 { ret 1.0 }
@mode(mem=own, fx=pure, conc=async)
fn caller(cap llm: LlmCap<0.05, 5000>) -> f64 {
  %0 = call callee llm
  ret %0
}
`);
  assert.equal(strongDirect.status, "ok", JSON.stringify(strongDirect.diagnostics));

  const weakIndirect = checkSource(`mod t
@mode(mem=own, fx=pure, conc=async)
fn callee(cap llm: LlmCap<0.02, 3000>) -> f64 { ret 1.0 }
@mode(mem=own, fx=pure, conc=async)
fn wrap(cap llm: LlmCap<0.01, 1000>) -> f64 {
  %0 = async.spawn callee
  ret %0
}
`);
  assert.ok(weakIndirect.diagnostics.some((d) => d.code === "E410_CAPABILITY_DENIED"), JSON.stringify(weakIndirect.diagnostics));

  const strongIndirect = checkSource(`mod t
@mode(mem=own, fx=pure, conc=async)
fn callee(cap llm: LlmCap<0.02, 3000>) -> f64 { ret 1.0 }
@mode(mem=own, fx=pure, conc=async)
fn wrap(cap llm: LlmCap<0.05, 5000>) -> f64 {
  %0 = async.spawn callee
  ret %0
}
`);
  assert.equal(strongIndirect.status, "ok", JSON.stringify(strongIndirect.diagnostics));
});

function skipVrbString(bytes, offset) {
  let n = 0;
  let shift = 0;
  let i = offset;
  while (i < bytes.length) {
    const byte = bytes[i++];
    n += (byte & 0x7f) * 2 ** shift;
    if ((byte & 0x80) === 0) break;
    shift += 7;
  }
  return i + n;
}

test("vrb lossless round-trip covers every example, negative i64, and rejects corrupt buffers", () => {
  const files = [
    ...readdirSync(resolve(root, "examples")).filter((f) => f.endsWith(".verlo")).map((f) => resolve(root, "examples", f)),
    ...readdirSync(resolve(root, "examples/rosetta")).filter((f) => f.endsWith(".verlo")).map((f) => resolve(root, "examples/rosetta", f)),
  ].sort();
  assert.ok(files.length >= 15);
  for (const file of files) {
    const src = readFileSync(file, "utf8");
    const parsed = parse(src);
    assert.equal(parsed.diagnostics.length, 0, file + " " + JSON.stringify(parsed.diagnostics));
    assert.ok(parsed.ast);
    const enc1 = encodeVrb(parsed.ast);
    const enc2 = encodeVrb(parsed.ast);
    assert.deepEqual(enc1.hashes, enc2.hashes, file);
    const dec = decodeVrb(enc1.bytes);
    assert.equal(astCanonical(dec), astCanonical(parsed.ast), file);
    const original = verifyModule(parsed.ast);
    const decoded = verifyModule(dec);
    assert.equal(decoded.status, original.status, file + " " + JSON.stringify(decoded.diagnostics));
    if (!file.includes("break-")) {
      assert.equal(decoded.status, "ok", file + " " + JSON.stringify(decoded.diagnostics));
    }
    const rt = roundTripVrb(src);
    assert.equal(rt.ok, true, file + " " + rt.error);
  }

  const negSrc = `mod t
@mode(mem=own, fx=pure, conc=async)
fn f() -> i64 {
  %0 = add.i64 -9223372036854775807 -3
  ret %0
}
`;
  const negParsed = parse(negSrc);
  assert.equal(negParsed.diagnostics.length, 0, JSON.stringify(negParsed.diagnostics));
  const negEnc = encodeVrb(negParsed.ast);
  const negDec = decodeVrb(negEnc.bytes);
  assert.equal(astCanonical(negDec), astCanonical(negParsed.ast));
  const add = negDec.decls.find((d) => d.kind === "fn").body.find((ins) => ins.kind === "assign");
  assert.equal(add.args[0].kind, "i64");
  assert.equal(add.args[0].value, -9223372036854775807n);
  assert.equal(add.args[1].value, -3n);

  const sample = parse(ex("01-numeric.verlo")).ast;
  const bytes = encodeVrb(sample).bytes;
  assert.throws(() => decodeVrb(bytes.subarray(0, Math.max(8, Math.floor(bytes.length / 2)))), /truncated|uleb128|vrb/);
  const trailing = new Uint8Array(bytes.length + 1);
  trailing.set(bytes);
  trailing[bytes.length] = 0xff;
  assert.throws(() => decodeVrb(trailing), /trailing bytes/);

  const tampered = bytes.slice();
  let off = 7; // 6-byte magic \0verlo + 1-byte version
  off = skipVrbString(tampered, off);
  off = skipVrbString(tampered, off);
  off = skipVrbString(tampered, off);
  let n = 0;
  let shift = 0;
  while (off < tampered.length) {
    const byte = tampered[off++];
    n += (byte & 0x7f) * 2 ** shift;
    if ((byte & 0x80) === 0) break;
    shift += 7;
  }
  let foundHash = false;
  for (let d = 0; d < n; d++) {
    const tag = tampered[off++];
    if (tag === 8) {
      tampered[off] ^= 0xff;
      foundHash = true;
      break;
    }
    if (tag === 1 || tag === 2) {
      off = skipVrbString(tampered, off);
      while (off < tampered.length && (tampered[off++] & 0x80) !== 0) { /* skip line uleb */ }
    } else {
      break;
    }
  }
  assert.equal(foundHash, true);
  assert.throws(() => decodeVrb(tampered), /hash mismatch/);
});

test("applyFixes, formatSource, pretty diagnostics, and SARIF share one DX engine", () => {
  const secret = ex("05-break-secret.verlo");
  const secretCheck = checkSource(secret);
  const leak = secretCheck.diagnostics.find((d) => d.code === "E420_SECRET_LEAK");
  assert.ok(leak);
  assert.equal(leak.severity, "error");
  assert.equal(typeof leak.col, "number");
  assert.ok(leak.span);
  assert.ok(leak.fix);
  const pretty = formatDiagnosticPretty(secret, leak, "examples/05-break-secret.verlo");
  assert.match(pretty, /examples\/05-break-secret\.verlo:\d+:\d+: error\[E420_SECRET_LEAK\]/);
  assert.match(pretty, /\^/);
  assert.match(pretty, /hint:/);

  const fixedSecret = applyFixes(secret, secretCheck.diagnostics);
  assert.ok(fixedSecret.applied >= 1);
  assert.equal(fixedSecret.diagnostics.some((d) => d.code === "E420_SECRET_LEAK"), false);

  const tenant = ex("06-break-tenant.verlo");
  const tenantCheck = checkSource(tenant);
  const tenantIdx = tenantCheck.diagnostics.findIndex((d) => d.code === "E430_TENANT_ISOLATION");
  const one = applyFixes(tenant, tenantCheck.diagnostics, { index: tenantIdx });
  assert.equal(one.applied, 1);
  assert.match(one.source, /ctx\.tenant/);

  const sarif = JSON.parse(toSarif([{ file: "examples/05-break-secret.verlo", diagnostics: secretCheck.diagnostics }]));
  assert.equal(sarif.version, "2.1.0");
  assert.equal(sarif.runs[0].tool.driver.name, "verlo");
  assert.ok(sarif.runs[0].results.some((r) => r.ruleId === "E420_SECRET_LEAK"));
  assert.equal(sarif.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri, "examples/05-break-secret.verlo");

  const files = [
    ...readdirSync(resolve(root, "examples")).filter((f) => f.endsWith(".verlo")).map((f) => resolve(root, "examples", f)),
    ...readdirSync(resolve(root, "examples/rosetta")).filter((f) => f.endsWith(".verlo")).map((f) => resolve(root, "examples/rosetta", f)),
  ];
  for (const file of files) {
    const src = readFileSync(file, "utf8");
    const formatted = formatSource(src);
    assert.equal(formatSource(formatted), formatted, file + " not idempotent");
    const before = checkSource(src);
    const after = checkSource(formatted);
    assert.equal(after.status, before.status, file);
    assert.deepEqual(after.diagnostics.map((d) => d.code), before.diagnostics.map((d) => d.code), file);
    assert.equal(formatted.endsWith("\n"), true);
    assert.equal(formatted.endsWith("\n\n"), false);
    assert.equal(/[ \t]+\n/.test(formatted), false);
  }

  const messy = "mod t\nfn f(x:f64)->f64{ret x}\n";
  const formattedMessy = formatSource(messy);
  assert.match(formattedMessy, /fn f\(x: f64\) -> f64/);
  assert.equal(checkSource(formattedMessy).status, "ok");
});

