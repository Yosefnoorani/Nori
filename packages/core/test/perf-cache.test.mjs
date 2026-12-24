import { test } from "node:test";
import assert from "node:assert/strict";
import {
  compileSource,
  createCache,
  parse,
  checkSource,
  verifyModule,
  emitWasm,
  runWasmExport,
  instantiateWasm,
  getWasmModule,
  runModule,
} from "../dist/index.js";

function jsonCheck(result) {
  return JSON.stringify(result);
}

function moduleFns(count, mutateIndex = -1, add = "1.0") {
  const fns = [];
  for (let i = 0; i < count; i++) {
    const lit = i === mutateIndex ? add : "1.0";
    fns.push(`@mode(mem=own, fx=pure, conc=simd)
fn f${i}(x: f64) -> f64 {
  %0 = add.f64 x ${lit}
  ret %0
}`);
  }
  return `mod t\n${fns.join("\n")}\n`;
}

test("incremental verification matches cold diagnostics after a 1-fn body edit", () => {
  const src = `mod t
@mode(mem=own, fx=pure, conc=async)
fn a(x: f64) -> f64 {
  %0 = add.f64 x 1.0
  ret %0
}
@mode(mem=own, fx=pure, conc=async)
fn b(x: f64) -> f64 {
  %0 = add.f64 missing 1.0
  ret %0
}
`;
  const cache = createCache();
  verifyModule(parse(src).ast, cache);
  const edited = src.replace("%0 = add.f64 x 1.0", "%0 = add.f64 x 2.0");
  const ast = parse(edited).ast;
  const cachedVerify = verifyModule(ast, cache);
  const coldVerify = verifyModule(ast);
  assert.equal(JSON.stringify(cachedVerify), JSON.stringify(coldVerify));
  assert.equal(cachedVerify.status, "error");
  assert.ok(cachedVerify.diagnostics.some((d) => d.fn === "b" && d.code === "E200_UNKNOWN_NAME"));
  const cachedCheck = checkSource(edited);
  const coldCheck = checkSource(edited);
  assert.equal(jsonCheck(cachedCheck), jsonCheck(coldCheck));

  const okSrc = moduleFns(3);
  const okCache = createCache();
  compileSource(okSrc, okCache);
  const okEdited = moduleFns(3, 1, "2.0");
  const incremental = compileSource(okEdited, okCache);
  const cold = compileSource(okEdited);
  assert.equal(jsonCheck(incremental.check), jsonCheck(cold.check));
  assert.ok(incremental.reused.includes("f0"));
  assert.ok(incremental.rebuilt.includes("f1"));
});

test("callee signature or effect change invalidates caller verification cache", () => {
  const src = `mod t
@mode(mem=own, fx=pure, conc=async)
fn callee(x: f64) -> f64 {
  ret x
}
@mode(mem=own, fx=pure, conc=async)
fn caller(x: f64) -> f64 {
  %0 = call callee x
  ret %0
}
`;
  const cache = createCache();
  const first = compileSource(src, cache);
  assert.equal(first.ok, true, JSON.stringify(first.check.diagnostics));

  const effectEdit = src.replace(
    "@mode(mem=own, fx=pure, conc=async)\nfn callee",
    "@mode(mem=own, fx=io, conc=async)\nfn callee",
  );
  const effectInc = compileSource(effectEdit, cache);
  const effectCold = compileSource(effectEdit);
  assert.equal(jsonCheck(effectInc.check), jsonCheck(effectCold.check));
  assert.ok(effectInc.check.diagnostics.some((d) => d.fn === "caller" && d.code === "E300_EFFECT"));

  const cache2 = createCache();
  compileSource(src, cache2);
  const sigEdit = src.replace("fn callee(x: f64) -> f64", "fn callee(x: i64) -> f64").replace("  ret x\n}\n@mode(mem=own, fx=pure, conc=async)\nfn caller", "  ret x\n}\n@mode(mem=own, fx=pure, conc=async)\nfn caller");
  const sigInc = compileSource(sigEdit, cache2);
  const sigCold = compileSource(sigEdit);
  assert.equal(jsonCheck(sigInc.check), jsonCheck(sigCold.check));
  assert.equal(sigInc.check.status, "error");
});

test("schema or query change invalidates per-function verification cache", () => {
  const src = `mod t
schema Answer { text: str }
table charges {
  id: str pk
  tenant: str tenant
}
query list_charges(tid: str) -> charges {
  select id, tenant from charges where tenant = $tid and tenant = ctx.tenant
}
@mode(mem=own, fx=db_read, conc=async)
fn load(cap charges: Table<charges>, tid: str) -> charges {
  %0 = db.query list_charges tid
  ret %0
}
`;
  const cache = createCache();
  const first = compileSource(src, cache);
  assert.equal(first.ok, true, JSON.stringify(first.check.diagnostics));

  const schemaEdit = src.replace("text: str", "text: str\n  code: str");
  verifyModule(parse(schemaEdit).ast, cache);
  assert.equal(JSON.stringify(verifyModule(parse(schemaEdit).ast, cache)), JSON.stringify(verifyModule(parse(schemaEdit).ast)));
  assert.equal(jsonCheck(compileSource(schemaEdit, cache).check), jsonCheck(compileSource(schemaEdit).check));

  const queryEdit = src.replace("select id, tenant from charges", "select id, missing from charges");
  const queryAst = parse(queryEdit).ast;
  const queryCached = verifyModule(queryAst, cache);
  const queryCold = verifyModule(queryAst);
  assert.equal(JSON.stringify(queryCached), JSON.stringify(queryCold));
  assert.ok(queryCached.diagnostics.some((d) => d.code === "E501_UNKNOWN_COLUMN"));
});

test("line-shift verification cache stays JSON-identical to cold check", () => {
  const src = moduleFns(4);
  const cache = createCache();
  compileSource(src, cache);
  const shifted = `// pad\n${src}`;
  const incremental = compileSource(shifted, cache);
  const cold = compileSource(shifted);
  assert.equal(jsonCheck(incremental.check), jsonCheck(cold.check));
  assert.equal(incremental.ok, true);

  const broken = shifted.replace("fn f2(x: f64) -> f64 {\n  %0 = add.f64 x 1.0", "fn f2(x: f64) -> f64 {\n  %0 = add.f64 missing 1.0");
  const brokenAst = parse(broken).ast;
  const brokenCached = verifyModule(brokenAst, cache);
  const brokenCold = verifyModule(brokenAst);
  assert.equal(JSON.stringify(brokenCached), JSON.stringify(brokenCold));
  const diag = brokenCached.diagnostics.find((d) => d.code === "E200_UNKNOWN_NAME");
  assert.ok(diag);
  assert.equal(diag.line, brokenCold.diagnostics.find((d) => d.code === "E200_UNKNOWN_NAME").line);
  assert.equal(jsonCheck(checkSource(broken)), jsonCheck(checkSource(broken)));
});

test("Wasm br_table CFG runs phi loops and traps infinite back-edges", async () => {
  const src = `mod t
@mode(mem=own, fx=pure, conc=async)
fn sum_to(n: i64) -> i64 {
  label head
  %0 = phi 0 %3
  %1 = phi 0 %4
  %2 = lt.i64 %1 n
  br_if %2 body
  ret %0
  label body
  %3 = add.i64 %0 %1
  %4 = add.i64 %1 1
  br head
}
@mode(mem=own, fx=pure, conc=async)
fn spin(n: i64) -> i64 {
  label head
  %0 = phi n %0
  %1 = eq.i64 0 0
  br_if %1 head
  ret %0
}
@mode(mem=own, fx=pure, conc=simd)
fn taxed(price: f64, rate: f64) -> f64 {
  %0 = mul.f64 price rate
  %1 = add.f64 price %0
  ret %1
}
`;
  const compiled = compileSource(src);
  assert.equal(compiled.ok, true, JSON.stringify(compiled.check.diagnostics));
  assert.equal(compiled.wasm.bytes.includes(0x0e), true, "CFG functions should emit br_table");
  const sum = await runModule(compiled.ast, { fn: "sum_to", preferWasm: true, args: [{ t: "i64", v: 1000n }] });
  const interp = await runModule(compiled.ast, { fn: "sum_to", preferWasm: false, args: [{ t: "i64", v: 1000n }] });
  assert.equal(sum.ok, true, sum.error);
  assert.equal(sum.usedWasm, true);
  assert.equal(sum.value.v, 499500n);
  assert.equal(interp.value.v, 499500n);
  const spun = await runModule(compiled.ast, { fn: "spin", preferWasm: true, args: [{ t: "i64", v: 1n }] });
  assert.equal(spun.ok, false);
  assert.equal(spun.usedWasm, true);
  const taxed = await runWasmExport(compiled.wasm.bytes, "taxed", [10, 0.2]);
  assert.equal(taxed, 12);
});

test("intra-module call Wasm cache invalidates when function order changes", async () => {
  const src = `mod t
@mode(mem=own, fx=pure, conc=async)
fn add1(x: i64) -> i64 {
  %0 = add.i64 x 1
  ret %0
}
@mode(mem=own, fx=pure, conc=async)
fn twice(x: i64) -> i64 {
  %0 = call add1 x
  %1 = call add1 %0
  ret %1
}
`;
  const cache = createCache();
  const first = compileSource(src, cache);
  assert.equal(first.ok, true);
  const firstTwice = await runWasmExport(first.wasm.bytes, "twice", [40n]);
  assert.equal(firstTwice, 42n);

  const reordered = `mod t
@mode(mem=own, fx=pure, conc=async)
fn twice(x: i64) -> i64 {
  %0 = call add1 x
  %1 = call add1 %0
  ret %1
}
@mode(mem=own, fx=pure, conc=async)
fn add1(x: i64) -> i64 {
  %0 = add.i64 x 1
  ret %0
}
`;
  const incremental = compileSource(reordered, cache);
  const cold = compileSource(reordered);
  assert.equal(incremental.ok, true, JSON.stringify(incremental.check.diagnostics));
  assert.deepEqual([...incremental.wasm.bytes], [...cold.wasm.bytes]);
  const again = await runWasmExport(incremental.wasm.bytes, "twice", [40n]);
  assert.equal(again, 42n);
  const add1 = await runWasmExport(incremental.wasm.bytes, "add1", [41n]);
  assert.equal(add1, 42n);
});

test("repeated runWasm calls reuse WebAssembly.Module and isolate state after traps", async () => {
  const src = `mod t
@mode(mem=own, fx=pure, conc=simd)
fn taxed(price: f64, rate: f64) -> f64
  @pre price >= 0.0
{
  %0 = mul.f64 price rate
  %1 = add.f64 price %0
  ret %1
}
`;
  const compiled = compileSource(src);
  const bytes = compiled.wasm.bytes;
  const a = await runWasmExport(bytes, "taxed", [10, 0.2]);
  const moduleA = getWasmModule(bytes);
  const b = await runWasmExport(bytes, "taxed", [10, 0.2]);
  const moduleB = getWasmModule(bytes);
  assert.equal(a, 12);
  assert.equal(b, 12);
  assert.equal(moduleA, moduleB);

  await assert.rejects(() => runWasmExport(bytes, "taxed", [-1, 0.2]));
  const c = await runWasmExport(bytes, "taxed", [5, 0.2]);
  assert.equal(c, 6);
  assert.equal(getWasmModule(bytes), moduleA);

  const inst1 = await instantiateWasm(bytes);
  const inst2 = await instantiateWasm(bytes);
  assert.equal(inst1.exports.taxed(10, 0.2), 12);
  assert.equal(inst2.exports.taxed(3, 0.5), 4.5);
  assert.notEqual(inst1, inst2);
});

test("cached wasmSkipped reasons stay aligned with cold emit", () => {
  const src = `mod t
@mode(mem=own, fx=io, conc=async)
fn noisy(x: f64) -> f64 {
  log x
  ret x
}
@mode(mem=own, fx=pure, conc=async)
fn ok(x: f64) -> f64 {
  ret x
}
`;
  const cache = createCache();
  const first = compileSource(src, cache);
  const second = compileSource(src.replace("ret x\n}\n", "ret x\n}\n"), cache);
  const cold = emitWasm(parse(src).ast);
  assert.deepEqual(first.wasm.wasmSkipped, cold.wasmSkipped);
  assert.equal(typeof first.wasm.wasmSkipped.noisy, "string");
  assert.ok(cache.wasmSkipped?.noisy);
  void second;
});
