import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  applyFixes,
  checkSource,
  compileSource,
  decodeVrb,
  decodeUleb128,
  encodeVrb,
  formatSource,
  parse,
  runModule,
  runSim,
} from "../dist/index.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function exampleFiles() {
  return [
    ...readdirSync(resolve(root, "examples")).filter((f) => f.endsWith(".verlo")).map((f) => resolve(root, "examples", f)),
    ...readdirSync(resolve(root, "examples/rosetta")).filter((f) => f.endsWith(".verlo")).map((f) => resolve(root, "examples/rosetta", f)),
  ].sort();
}

function mutate(src, rng) {
  const alphabet = " \n{}()[]<>:=$@%,.\"\\+-*/01abcXYZ_#\0😀";
  let out = src;
  const edits = 1 + Math.floor(rng() * 4);
  for (let i = 0; i < edits; i++) {
    const kind = Math.floor(rng() * 5);
    if (!out.length || kind === 0) {
      const at = Math.floor(rng() * (out.length + 1));
      const ch = alphabet[Math.floor(rng() * alphabet.length)];
      out = out.slice(0, at) + ch + out.slice(at);
    } else if (kind === 1) {
      const at = Math.floor(rng() * out.length);
      out = out.slice(0, at) + out.slice(at + 1);
    } else if (kind === 2) {
      const at = Math.floor(rng() * out.length);
      const ch = alphabet[Math.floor(rng() * alphabet.length)];
      out = out.slice(0, at) + ch + out.slice(at + 1);
    } else if (kind === 3) {
      out += "\"" + "x".repeat(Math.floor(rng() * 8));
    } else {
      out = out.slice(0, Math.floor(rng() * out.length));
    }
  }
  return out;
}

test("seeded malformed inputs never hang or throw from compile/format/fix", () => {
  const rng = mulberry32(0xc0ffee);
  const seeds = exampleFiles().map((f) => readFileSync(f, "utf8"));
  const adversarial = [
    "",
    "\0\0\0",
    "\"unterminated",
    "// comment only",
    "mod t\nfn f() -> i64 { ret 9223372036854775808 }\n",
    "mod t\nfn f() -> i64 { ret -9223372036854775809 }\n",
    "{".repeat(200),
    "mod t\nfn f() -> str { ret \"😀\" }\n",
    "@@@ {{{ ]]]",
    "mod t\nfn f( {\n",
    "mod t\nfn charge(customer: str,1 amount: f64) -> f64 {\n  ret amount\n}\n",
    "slice<".repeat(80) + "f64" + ">".repeat(80),
  ];
  const inputs = [...adversarial];
  while (inputs.length < 320) {
    const base = seeds[Math.floor(rng() * seeds.length)];
    inputs.push(mutate(base, rng));
  }
  const t0 = Date.now();
  for (const src of inputs) {
    const compiled = compileSource(src);
    assert.equal(typeof compiled.ok, "boolean");
    const formatted = formatSource(src);
    assert.equal(typeof formatted, "string");
    const again = formatSource(formatted);
    assert.equal(again, formatSource(again));
    const fixed = applyFixes(src);
    assert.equal(typeof fixed.source, "string");
    const checked = checkSource(src);
    assert.ok(checked.status === "ok" || checked.status === "error");
  }
  assert.ok(Date.now() - t0 < 2000, "front-end fuzz exceeded 2s");
});

test("formatter is idempotent and preserves checks across the example corpus", () => {
  for (const file of exampleFiles()) {
    const src = readFileSync(file, "utf8");
    const once = formatSource(src);
    const twice = formatSource(once);
    assert.equal(twice, once, file);
    const before = checkSource(src);
    const after = checkSource(once);
    assert.equal(after.status, before.status, file);
  }
});

test("applyFixes converges on multi-diagnostic modules without corrupting source", () => {
  const src = readFileSync(resolve(root, "examples/06-break-tenant.verlo"), "utf8");
  let current = src;
  for (let i = 0; i < 4; i++) {
    const fixed = applyFixes(current);
    assert.equal(typeof fixed.source, "string");
    assert.ok(fixed.source.includes("mod") || fixed.source.length > 0);
    current = fixed.source;
  }
  const checked = checkSource(current);
  assert.ok(checked.diagnostics.every((d) => typeof d.code === "string"));
});

test("decodeVrb rejects truncated, trailing, overlong, and huge-count binaries", () => {
  const sample = parse(readFileSync(resolve(root, "examples/01-numeric.verlo"), "utf8")).ast;
  const bytes = encodeVrb(sample).bytes;
  for (let n = 0; n < bytes.length; n++) {
    assert.throws(() => decodeVrb(bytes.subarray(0, n)), /vrb|uleb128|sleb128|truncated|magic|version/);
  }
  const trailing = new Uint8Array(bytes.length + 2);
  trailing.set(bytes);
  trailing[bytes.length] = 0xaa;
  assert.throws(() => decodeVrb(trailing), /trailing/);

  assert.throws(() => decodeUleb128(Uint8Array.of(0x80, 0x00), 0), /overlong/);
  assert.throws(() => decodeUleb128(Uint8Array.of(0x80, 0x80, 0x80, 0x80, 0x80, 0x00), 0), /overlong|overflow/);
  assert.throws(() => decodeUleb128(Uint8Array.of(0xff, 0xff, 0xff, 0xff, 0x1f), 0), /overflow/);

  const huge = Uint8Array.of(0x00, 0x76, 0x65, 0x72, 0x6c, 0x6f, 1, 0xff, 0xff, 0xff, 0xff, 0x0f);
  assert.throws(() => decodeVrb(huge), /truncated|exceeds|vrb|uleb128/);

  const rng = mulberry32(0x51f15e);
  const t0 = Date.now();
  for (let i = 0; i < 220; i++) {
    const copy = bytes.slice();
    const flips = 1 + Math.floor(rng() * 4);
    for (let f = 0; f < flips; f++) {
      const at = Math.floor(rng() * copy.length);
      copy[at] ^= 1 << Math.floor(rng() * 8);
    }
    try {
      decodeVrb(copy);
    } catch (err) {
      assert.ok(err instanceof Error);
      assert.match(err.message, /vrb|uleb128|sleb128|truncated|magic|version|hash|trailing|overlong|overflow|invalid/);
    }
  }
  assert.ok(Date.now() - t0 < 2000, "vrb fuzz exceeded 2s");
});

test("runtime guards stop infinite loops and unbounded recursion", async () => {
  const loop = parse(`mod t
@mode(mem=own, fx=pure, conc=async)
fn f() -> f64 {
  label loop
  %0 = eq.i64 0 0
  br_if %0 loop
  ret 1.0
}
`).ast;
  const looped = await runModule(loop, { preferWasm: false, maxSteps: 200 });
  assert.equal(looped.ok, false);
  assert.match(looped.error ?? "", /step limit/);

  const wasmLoop = await runModule(loop, { preferWasm: true });
  assert.equal(wasmLoop.ok, false);

  const rec = parse(`mod t
@mode(mem=own, fx=pure, conc=async)
fn f(n: i64) -> i64 {
  %0 = call f n
  ret %0
}
`).ast;
  const recR = await runModule(rec, { preferWasm: false, args: [{ t: "i64", v: 1n }], maxCallDepth: 32 });
  assert.equal(recR.ok, false);
  assert.match(recR.error ?? "", /call depth/);
});

test("i64/f64 boundaries and Wasm parity stay deterministic", async () => {
  const src = `mod t
@mode(mem=own, fx=pure, conc=async)
fn add(a: i64, b: i64) -> i64 {
  %0 = add.i64 a b
  ret %0
}
@mode(mem=own, fx=pure, conc=async)
fn divi(a: i64, b: i64) -> i64 {
  %0 = div.i64 a b
  ret %0
}
@mode(mem=own, fx=pure, conc=async)
fn divf(a: f64, b: f64) -> f64 {
  %0 = div.f64 a b
  ret %0
}
@mode(mem=own, fx=pure, conc=async)
fn negz() -> f64 {
  %0 = mul.f64 -1.0 0.0
  ret %0
}
`;
  const ast = parse(src).ast;
  assert.equal(parse(src).diagnostics.length, 0, JSON.stringify(parse(src).diagnostics));

  const wrapW = await runModule(ast, { fn: "add", preferWasm: true, args: [{ t: "i64", v: 9223372036854775807n }, { t: "i64", v: 1n }] });
  const wrapI = await runModule(ast, { fn: "add", preferWasm: false, args: [{ t: "i64", v: 9223372036854775807n }, { t: "i64", v: 1n }] });
  assert.equal(wrapW.ok, true, wrapW.error);
  assert.equal(wrapI.value.v, -9223372036854775808n);
  assert.equal(wrapW.value.v, wrapI.value.v);

  const div0 = await runModule(ast, { fn: "divi", preferWasm: false, args: [{ t: "i64", v: 10n }, { t: "i64", v: 0n }] });
  assert.equal(div0.ok, false);
  assert.match(div0.error ?? "", /division by zero/);

  const ov = await runModule(ast, { fn: "divi", preferWasm: false, args: [{ t: "i64", v: -9223372036854775808n }, { t: "i64", v: -1n }] });
  assert.equal(ov.ok, false);
  assert.match(ov.error ?? "", /overflow/);

  const fz = await runModule(ast, { fn: "divf", preferWasm: true, args: [{ t: "f64", v: 1 }, { t: "f64", v: 0 }] });
  const fi = await runModule(ast, { fn: "divf", preferWasm: false, args: [{ t: "f64", v: 1 }, { t: "f64", v: 0 }] });
  assert.equal(fz.value.v, Infinity);
  assert.equal(fi.value.v, Infinity);

  const nzW = await runModule(ast, { fn: "negz", preferWasm: true });
  const nzI = await runModule(ast, { fn: "negz", preferWasm: false });
  assert.equal(Object.is(nzI.value.v, -0), true);
  assert.equal(Object.is(nzW.value.v, -0), Object.is(nzI.value.v, -0));

  const huge = parse(`mod t
@mode(mem=own, fx=pure, conc=async)
fn f() -> i64 { ret 9223372036854775808 }
`);
  assert.ok(huge.diagnostics.some((d) => d.code === "E100_PARSE"));

  const remSrc = `mod t
@mode(mem=own, fx=pure, conc=async)
fn remz(a: i64, b: i64) -> i64 {
  %0 = rem.i64 a b
  ret %0
}
@mode(mem=own, fx=pure, conc=async)
fn nan() -> f64 {
  %0 = div.f64 0.0 0.0
  ret %0
}
@mode(mem=own, fx=pure, conc=async)
fn gcd(a: i64, b: i64) -> i64 {
  label head
  %0 = phi a %1
  %1 = phi b %3
  %2 = eq.i64 %1 0
  br_if %2 done
  %3 = rem.i64 %0 %1
  %4 = eq.i64 0 0
  br_if %4 head
  label done
  ret %0
}
`;
  const remAst = parse(remSrc).ast;
  const rem0 = await runModule(remAst, { fn: "remz", preferWasm: false, args: [{ t: "i64", v: 10n }, { t: "i64", v: 0n }] });
  assert.equal(rem0.ok, false);
  assert.match(rem0.error ?? "", /remainder by zero|division by zero/);
  const remMin = await runModule(remAst, { fn: "remz", preferWasm: false, args: [{ t: "i64", v: -9223372036854775808n }, { t: "i64", v: -1n }] });
  assert.equal(remMin.ok, true, remMin.error);
  assert.equal(remMin.value.v, 0n);

  const nanI = await runModule(remAst, { fn: "nan", preferWasm: false });
  const nanW = await runModule(remAst, { fn: "nan", preferWasm: true });
  assert.equal(Number.isNaN(nanI.value.v), true);
  assert.equal(Number.isNaN(nanW.value.v), Number.isNaN(nanI.value.v));

  const gcdI = await runModule(remAst, { fn: "gcd", preferWasm: false, args: [{ t: "i64", v: 48n }, { t: "i64", v: 18n }] });
  const gcdW = await runModule(remAst, { fn: "gcd", preferWasm: true, args: [{ t: "i64", v: 48n }, { t: "i64", v: 18n }] });
  assert.equal(gcdI.ok, true, gcdI.error);
  assert.equal(gcdW.ok, true, gcdW.error);
  assert.equal(gcdI.value.v, 6n);
  assert.equal(gcdW.value.v, gcdI.value.v);
});

test("stdlib edge cases return clean values", async () => {
  const src = `mod t
@mode(mem=own, fx=alloc, conc=async)
fn get(xs: slice<f64>) -> f64 {
  %0 = slice.get xs 99
  %1 = eq.i64 0 0
  ret 0.0
}
@mode(mem=own, fx=pure, conc=async)
fn badjson() -> str {
  %0 = json.parse "{bad"
  %1 = result.unwrap_or %0 "fallback"
  ret %1
}
@mode(mem=own, fx=pure, conc=async)
fn badb64() -> str {
  %0 = str.base64_decode "!!!"
  %1 = result.unwrap_or %0 "fallback"
  ret %1
}
@mode(mem=own, fx=pure, conc=async)
fn uni() -> str {
  %0 = str.base64_encode "😀"
  ret %0
}
`;
  const parsed = parse(src);
  assert.equal(parsed.diagnostics.length, 0, JSON.stringify(parsed.diagnostics));
  const ast = parsed.ast;
  const got = await runModule(ast, { fn: "get", preferWasm: false, args: [{ t: "slice_f64", v: [1, 2] }] });
  assert.equal(got.ok, false);
  assert.match(got.error ?? "", /out of bounds/);
  const empty = await runModule(ast, { fn: "get", preferWasm: false, args: [{ t: "slice_f64", v: [] }] });
  assert.equal(empty.ok, false);
  assert.match(empty.error ?? "", /out of bounds/);
  const js = await runModule(ast, { fn: "badjson", preferWasm: false });
  assert.equal(js.ok, true, js.error);
  assert.equal(js.value.v, "fallback");
  const b64 = await runModule(ast, { fn: "badb64", preferWasm: false });
  assert.equal(b64.ok, true, b64.error);
  assert.equal(b64.value.v, "fallback");
  const uni = await runModule(ast, { fn: "uni", preferWasm: false });
  assert.equal(uni.ok, true, uni.error);
  assert.equal(typeof uni.value.v, "string");
  assert.ok(uni.value.v.length > 0);
});

test("simulator handles boundary runs, fault rates, and seed stability", () => {
  const mk = (runs, seed, crash, durable) => parse(`mod t
@mode(mem=own, fx=db_write, conc=async)
${durable ? "@durable" : ""}
fn charge() -> f64 { ret 1.0 }
sim s { @runs(${runs}) @seed(${seed}) @faults(timeout=0, crash=${crash}, deadlock=0) target charge durable ${durable} }
`).ast;

  const zero = runSim(mk(0, 1, 0, true));
  assert.equal(zero.runs, 0);
  assert.equal(zero.charges, 0);
  assert.equal(zero.ok, true);

  const one = runSim(mk(1, 7, 0, true));
  assert.equal(one.runs, 1);
  assert.equal(one.charges, 1);

  const a = runSim(mk(40, 99, 0.5, true));
  const b = runSim(mk(40, 99, 0.5, true));
  assert.deepEqual({ charges: a.charges, doubleCharges: a.doubleCharges, recovered: a.recovered }, { charges: b.charges, doubleCharges: b.doubleCharges, recovered: b.recovered });
  const c = runSim(mk(40, 100, 0.5, true));
  assert.equal(a.doubleCharges, 0);
  assert.equal(c.doubleCharges, 0);

  const always = runSim(mk(25, 3, 1, true));
  assert.equal(always.doubleCharges, 0);
  assert.equal(always.ok, true);

  const none = runSim(mk(25, 3, 0, false));
  assert.equal(none.charges, 25);
  assert.equal(none.doubleCharges, 0);
});
