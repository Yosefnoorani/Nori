import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  analyzeIntervals,
  buildCfg,
  checkSource,
  computeDominators,
  decodeVrb,
  encodeVrb,
  findLoops,
  parse,
  runModule,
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

test("deterministic .vrb fuzzing rejects truncated, mutated, bit-flipped, and trailing-byte payloads", () => {
  const rng = mulberry32(0xc1601337);
  const validPayloads = [];
  for (const file of exampleFiles()) {
    const src = readFileSync(file, "utf8");
    const parsed = parse(src);
    if (!parsed.ast) continue;
    const encoded = encodeVrb(parsed.ast);
    // Clean round-trip must always succeed.
    const decoded = decodeVrb(encoded.bytes);
    assert.equal(decoded.name, parsed.ast.name);
    validPayloads.push(encoded.bytes);
  }
  assert.ok(validPayloads.length >= 10);

  // 1. Every prefix truncation across a sample of valid payloads must throw cleanly.
  for (const bytes of validPayloads.slice(0, 4)) {
    for (let len = 0; len < bytes.length; len += Math.max(1, Math.floor(bytes.length / 25))) {
      assert.throws(() => decodeVrb(bytes.subarray(0, len)), /./, "truncated len=" + len + " should fail");
    }
  }

  // 2. Trailing garbage bytes must always be rejected.
  for (const bytes of validPayloads) {
    const extended = new Uint8Array(bytes.length + 1);
    extended.set(bytes);
    extended[bytes.length] = 0xaa;
    assert.throws(() => decodeVrb(extended));
  }

  // 3. 300 seeded bit-flip / byte-mutation / random-buffer cases must never crash or hang.
  for (let i = 0; i < 300; i++) {
    const mode = i % 3;
    let buf;
    if (mode === 0) {
      // Bit-flip inside a valid VRB payload.
      const base = validPayloads[Math.floor(rng() * validPayloads.length)];
      buf = new Uint8Array(base);
      const pos = Math.floor(rng() * buf.length);
      buf[pos] ^= 1 << Math.floor(rng() * 8);
    } else if (mode === 1) {
      // Random slice + random byte edits.
      const base = validPayloads[Math.floor(rng() * validPayloads.length)];
      const end = Math.max(1, Math.floor(rng() * base.length));
      buf = new Uint8Array(base.subarray(0, end));
      for (let j = 0; j < 2; j++) {
        buf[Math.floor(rng() * buf.length)] = Math.floor(rng() * 256);
      }
    } else {
      // Totally random bytes (some with valid magic prefix).
      const len = Math.floor(rng() * 128);
      buf = new Uint8Array(len);
      for (let j = 0; j < len; j++) buf[j] = Math.floor(rng() * 256);
      if (len >= 6 && rng() < 0.5) buf.set([0x00, 0x76, 0x65, 0x72, 0x6c, 0x6f], 0);
    }

    try {
      const ast = decodeVrb(buf);
      assert.ok(ast && typeof ast.name === "string");
    } catch (err) {
      assert.ok(err instanceof Error);
    }
  }
});

test("Wasm fuel, recursion, extreme i64 edge cases, and cached module isolation", async () => {
  const src = `mod fuzz_wasm
@mode(mem=own, fx=pure, conc=async)
fn boom_rec(n: i64) -> i64 {
  %0 = eq.i64 n 0
  br_if %0 done
  %1 = add.i64 n 1
  %2 = call boom_rec %1
  ret %2
  label done
  ret 0
}

@mode(mem=own, fx=pure, conc=async)
fn spin(n: i64) -> i64 {
  label head
  %0 = phi n %1
  %1 = add.i64 %0 1
  br head
  label unreachable_done
  ret %0
}

@mode(mem=own, fx=pure, conc=async)
fn safe_add(a: i64, b: i64) -> i64 {
  %0 = add.i64 a b
  ret %0
}

@mode(mem=own, fx=pure, conc=async)
fn safe_div(a: i64, b: i64) -> i64 {
  %0 = div.i64 a b
  ret %0
}
`;
  assert.equal(checkSource(src).status, "ok");
  const ast = parse(src).ast;

  // Alternate traps with valid calls on the cached Wasm module to verify fuel/depth reset cleanly.
  for (let i = 0; i < 10; i++) {
    const recTrap = await runModule(ast, { fn: "boom_rec", args: [{ t: "i64", v: 1n }], preferWasm: true });
    assert.equal(recTrap.ok, false);

    const spinTrap = await runModule(ast, { fn: "spin", args: [{ t: "i64", v: 0n }], preferWasm: true });
    assert.equal(spinTrap.ok, false);

    const okCall = await runModule(ast, { fn: "safe_add", args: [{ t: "i64", v: BigInt(i) }, { t: "i64", v: 42n }], preferWasm: true });
    assert.equal(okCall.ok, true);
    assert.equal(okCall.value.v, BigInt(i) + 42n);
  }

  // Extreme i64 arithmetic parity (wrapping + trapping on INT64_MIN / -1 and / 0).
  const I64_MIN = -(1n << 63n);
  const I64_MAX = (1n << 63n) - 1n;
  for (const [a, b] of [
    [I64_MAX, 1n],
    [I64_MIN, -1n],
    [I64_MIN, 0n],
    [0n, 0n],
    [-123456789n, 987654321n],
  ]) {
    const w = await runModule(ast, { fn: "safe_add", args: [{ t: "i64", v: a }, { t: "i64", v: b }], preferWasm: true });
    const interp = await runModule(ast, { fn: "safe_add", args: [{ t: "i64", v: a }, { t: "i64", v: b }], preferWasm: false });
    assert.deepEqual(w.value, interp.value, "add parity for " + a + "," + b);
  }
  for (const [a, b] of [[I64_MIN, -1n], [42n, 0n], [I64_MIN, 0n]]) {
    const w = await runModule(ast, { fn: "safe_div", args: [{ t: "i64", v: a }, { t: "i64", v: b }], preferWasm: true });
    const interp = await runModule(ast, { fn: "safe_div", args: [{ t: "i64", v: a }, { t: "i64", v: b }], preferWasm: false });
    assert.equal(w.ok, false);
    assert.equal(interp.ok, false);
  }
});

test("seeded CFG and interval analyzer fuzzing always terminates cleanly", () => {
  const rng = mulberry32(0x1337c16);
  for (let i = 0; i < 60; i++) {
    const steps = 1 + Math.floor(rng() * 6);
    const ops = ["add.i64", "sub.i64", "mul.i64"];
    const op = ops[Math.floor(rng() * ops.length)];
    const hasLoop = rng() < 0.7;
    const body = hasLoop
      ? [
          "  label head",
          "  %0 = phi x %2",
          "  %1 = eq.i64 %0 0",
          "  br_if %1 done",
          "  %2 = " + op + " %0 " + (1 + Math.floor(rng() * 5)),
          "  br head",
          "  label done",
          "  ret %0",
        ].join("\n")
      : [
          "  br_if flag alt",
          "  %0 = " + op + " x " + steps,
          "  br merge",
          "  label alt",
          "  %1 = " + op + " x " + (steps + 1),
          "  label merge",
          "  %2 = phi %0 %1",
          "  ret %2",
        ].join("\n");
    const src = `mod fz_${i}
@mode(mem=own, fx=pure, conc=async)
fn f(x: i64, flag: bool) -> i64
  @pre x >= 0
{
${body}
}
`;
    const checked = checkSource(src);
    assert.ok(checked.status === "ok" || checked.status === "error");
    const parsed = parse(src);
    assert.ok(parsed.ast);
    const fn = parsed.ast.decls.find((d) => d.kind === "fn");
    const cfg = buildCfg(fn);
    const dom = computeDominators(cfg);
    findLoops(cfg, dom);
    const ivs = analyzeIntervals(fn);
    assert.ok(ivs.ssa instanceof Map);
  }
});
