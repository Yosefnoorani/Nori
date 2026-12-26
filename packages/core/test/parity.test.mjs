import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  checkSource,
  compileSource,
  parse,
  runModule,
} from "../dist/index.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const math = readFileSync(resolve(root, "examples/rosetta/01_math_algorithms.verlo"), "utf8");

async function both(ast, fn, args) {
  const wasm = await runModule(ast, { fn, args, preferWasm: true });
  const interp = await runModule(ast, { fn, args, preferWasm: false });
  return { wasm, interp };
}

test("Wasm phi loops run gcd, factorial, and fibonacci with interpreter parity", async () => {
  assert.equal(checkSource(math).status, "ok");
  const ast = parse(math).ast;
  const cases = [
    ["gcd", [{ t: "i64", v: 48n }, { t: "i64", v: 18n }], 6n],
    ["factorial", [{ t: "i64", v: 5n }], 120n],
    ["fibonacci", [{ t: "i64", v: 7n }], 13n],
  ];
  for (const [fn, args, expected] of cases) {
    const { wasm, interp } = await both(ast, fn, args);
    assert.equal(wasm.ok, true, `${fn} wasm ${wasm.error}`);
    assert.equal(interp.ok, true, `${fn} interp ${interp.error}`);
    assert.equal(wasm.usedWasm, true, `${fn} should compile to Wasm`);
    assert.equal(wasm.value.v, expected);
    assert.equal(interp.value.v, expected);
  }
});

test("div.i64 and rem.i64 trap on zero and INT64_MIN / -1 in Wasm and interpreter", async () => {
  const src = `mod t
@mode(mem=own, fx=pure, conc=async)
fn divi(a: i64, b: i64) -> i64 {
  %0 = div.i64 a b
  ret %0
}
@mode(mem=own, fx=pure, conc=async)
fn remi(a: i64, b: i64) -> i64 {
  %0 = rem.i64 a b
  ret %0
}
`;
  const ast = parse(src).ast;
  const compiled = compileSource(src);
  assert.equal(compiled.wasm.exports.some((e) => e.name === "divi"), true);
  assert.equal(compiled.wasm.exports.some((e) => e.name === "remi"), true);

  for (const preferWasm of [true, false]) {
    const div0 = await runModule(ast, { fn: "divi", preferWasm, args: [{ t: "i64", v: 10n }, { t: "i64", v: 0n }] });
    assert.equal(div0.ok, false, `div0 preferWasm=${preferWasm}`);
    const ov = await runModule(ast, { fn: "divi", preferWasm, args: [{ t: "i64", v: -9223372036854775808n }, { t: "i64", v: -1n }] });
    assert.equal(ov.ok, false, `overflow preferWasm=${preferWasm}`);
    const rem0 = await runModule(ast, { fn: "remi", preferWasm, args: [{ t: "i64", v: 10n }, { t: "i64", v: 0n }] });
    assert.equal(rem0.ok, false, `rem0 preferWasm=${preferWasm}`);
    const remMin = await runModule(ast, { fn: "remi", preferWasm, args: [{ t: "i64", v: -9223372036854775808n }, { t: "i64", v: -1n }] });
    assert.equal(remMin.ok, true, remMin.error);
    assert.equal(remMin.value.v, 0n);
    if (preferWasm) assert.equal(remMin.usedWasm, true);
  }
});

test("infinite phi loops trap on the Wasm fuel counter", async () => {
  const src = `mod t
@mode(mem=own, fx=pure, conc=async)
fn spin(n: i64) -> i64 {
  label head
  %0 = phi n %0
  %1 = eq.i64 0 0
  br_if %1 head
  ret %0
}
`;
  const ast = parse(src).ast;
  const wasm = await runModule(ast, { fn: "spin", preferWasm: true, args: [{ t: "i64", v: 1n }], maxSteps: 200 });
  assert.equal(wasm.ok, false);
  assert.equal(wasm.usedWasm, true);
});

test("intra-module Wasm call runs on Wasm", async () => {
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
  const compiled = compileSource(src);
  assert.equal(compiled.ok, true, JSON.stringify(compiled.check.diagnostics));
  const ast = compiled.ast;
  const wasm = await runModule(ast, { fn: "twice", preferWasm: true, args: [{ t: "i64", v: 40n }] });
  const interp = await runModule(ast, { fn: "twice", preferWasm: false, args: [{ t: "i64", v: 40n }] });
  assert.equal(wasm.ok, true, wasm.error);
  assert.equal(wasm.usedWasm, true);
  assert.equal(wasm.value.v, 42n);
  assert.equal(interp.value.v, 42n);
});

test("wasmSkipped explains why a function was not compiled", () => {
  const src = `mod t
@mode(mem=own, fx=pure, conc=async)
fn ok(x: f64) -> f64 {
  %0 = add.f64 x 1.0
  ret %0
}
@mode(mem=own, fx=io, conc=async)
fn noisy(x: f64) -> f64 {
  log "x"
  ret x
}
@mode(mem=own, fx=pure, conc=async)
fn text(s: str) -> str {
  ret s
}
`;
  const compiled = compileSource(src);
  assert.ok(compiled.wasm);
  assert.equal(compiled.wasm.exports.some((e) => e.name === "ok"), true);
  assert.match(compiled.wasm.wasmSkipped.noisy ?? "", /side effect|log/);
  assert.match(compiled.wasm.wasmSkipped.text ?? "", /parameter|return|unsupported/);
});

test("json.parse and base64.decode agree on Result types at verify and runtime", async () => {
  const src = `mod t
@mode(mem=own, fx=pure, conc=async)
fn parse_ok(s: str) -> result<str, str> {
  %0 = json.parse s
  ret %0
}
@mode(mem=own, fx=pure, conc=async)
fn decode_ok(s: str) -> result<str, str> {
  %0 = str.base64_decode s
  ret %0
}
@mode(mem=own, fx=pure, conc=async)
fn decode_str(s: str) -> str {
  %0 = str.base64_decode s
  ret %0
}
`;
  const checked = checkSource(src);
  assert.equal(checked.status, "error");
  assert.ok(checked.diagnostics.some((d) => d.code === "E200_TYPE" && d.fn === "decode_str"));

  const ast = parse(src).ast;
  const parsed = await runModule(ast, { fn: "parse_ok", preferWasm: false, args: [{ t: "str", v: "{\"a\":1}" }] });
  assert.equal(parsed.ok, true, parsed.error);
  assert.equal(parsed.value.t, "result_ok");
  assert.equal(parsed.value.v.t, "str");

  const bad = await runModule(ast, { fn: "parse_ok", preferWasm: false, args: [{ t: "str", v: "{bad" }] });
  assert.equal(bad.ok, true, bad.error);
  assert.equal(bad.value.t, "result_err");

  const decoded = await runModule(ast, { fn: "decode_ok", preferWasm: false, args: [{ t: "str", v: "YQ==" }] });
  assert.equal(decoded.ok, true, decoded.error);
  assert.equal(decoded.value.t, "result_ok");
  assert.equal(decoded.value.v.v, "a");

  const badB64 = await runModule(ast, { fn: "decode_ok", preferWasm: false, args: [{ t: "str", v: "!!!" }] });
  assert.equal(badB64.ok, true, badB64.error);
  assert.equal(badB64.value.t, "result_err");
});

test("runtime @pre/@post contracts reject violations including != and Wasm parity", async () => {
  const src = `mod t
@mode(mem=own, fx=pure, conc=async)
fn taxed(price: f64, rate: f64) -> f64
  @pre price >= 0.0
  @post result >= 0.0
{
  %0 = mul.f64 price rate
  %1 = add.f64 price %0
  ret %1
}
@mode(mem=own, fx=pure, conc=async)
fn nonzero(x: i64) -> i64
  @pre x != 0
  @post result != 0
{
  ret x
}
@mode(mem=own, fx=pure, conc=async)
fn badpost() -> f64
  @post result >= 0.0
{
  ret -5.0
}
`;
  assert.equal(checkSource(`mod t
@mode(mem=own, fx=pure, conc=async)
fn taxed(price: f64, rate: f64) -> f64
  @pre price >= 0.0
  @post result >= 0.0
{
  %0 = mul.f64 price rate
  %1 = add.f64 price %0
  ret %1
}
`).status, "ok");

  const ast = parse(src).ast;
  for (const preferWasm of [true, false]) {
    const ok = await runModule(ast, { fn: "taxed", preferWasm, args: [{ t: "f64", v: 10 }, { t: "f64", v: 0.2 }] });
    assert.equal(ok.ok, true, ok.error);
    assert.equal(ok.value.v, 12);

    const pre = await runModule(ast, { fn: "taxed", preferWasm, args: [{ t: "f64", v: -1 }, { t: "f64", v: 0.2 }] });
    assert.equal(pre.ok, false);
    assert.match(pre.error ?? "", /E230_CONTRACT_PRE/);

    const nz = await runModule(ast, { fn: "nonzero", preferWasm, args: [{ t: "i64", v: 4n }] });
    assert.equal(nz.ok, true, nz.error);
    assert.equal(nz.value.v, 4n);

    const nzPre = await runModule(ast, { fn: "nonzero", preferWasm, args: [{ t: "i64", v: 0n }] });
    assert.equal(nzPre.ok, false);
    assert.match(nzPre.error ?? "", /E230_CONTRACT_PRE/);
  }

  const post = await runModule(ast, { fn: "badpost", preferWasm: false });
  assert.equal(post.ok, false);
  assert.match(post.error ?? "", /E231_CONTRACT_POST/);

  const postWasm = await runModule(ast, { fn: "badpost", preferWasm: true });
  assert.equal(postWasm.ok, false);
  assert.match(postWasm.error ?? "", /E231_CONTRACT_POST|unreachable|trap/i);
});
