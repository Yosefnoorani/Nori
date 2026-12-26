import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  analyzeIntervals,
  buildCfg,
  checkSource,
  computeDominators,
  decodeVrb,
  dominates,
  encodeVrb,
  findLoops,
  parse,
  runModule,
  widenInterval,
} from "../dist/index.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const mathSrc = readFileSync(resolve(root, "examples/rosetta/01_math_algorithms.verlo"), "utf8");

test("CFG dominators and natural loop detection work on loops and diamonds", () => {
  const { ast } = parse(mathSrc);
  const gcd = ast.decls.find((d) => d.kind === "fn" && d.name === "gcd");
  assert.ok(gcd);
  const cfg = buildCfg(gcd);
  const domInfo = computeDominators(cfg);
  const loops = findLoops(cfg, domInfo);

  const headBlock = cfg.labelToBlock.get("head");
  const doneBlock = cfg.labelToBlock.get("done");
  assert.ok(headBlock !== undefined && doneBlock !== undefined);
  assert.equal(dominates(domInfo, 0, headBlock), true);
  assert.equal(dominates(domInfo, headBlock, doneBlock), true);
  assert.equal(dominates(domInfo, doneBlock, headBlock), false);
  assert.equal(loops.length, 1);
  assert.equal(loops[0].header, headBlock);
  assert.equal(loops[0].latches.length, 1);
});

test("CFG verifier rejects cross-branch use-before-def and unreachable block is reported", () => {
  const crossBranch = `mod t
@mode(mem=own, fx=pure, conc=async)
fn bad(flag: bool) -> i64 {
  br_if flag then_b
  %0 = add.i64 1 2
  br join
  label then_b
  %1 = add.i64 3 4
  label join
  %2 = add.i64 %1 1
  ret %2
}
`;
  const r = checkSource(crossBranch);
  assert.equal(r.status, "error");
  assert.ok(
    r.diagnostics.some((d) => d.code === "E211_USE_BEFORE_DEF"),
    JSON.stringify(r.diagnostics),
  );

  // Confirm unreachable block detection directly via CFG API.
  const deadSrc = `mod t
@mode(mem=own, fx=pure, conc=async)
fn f() -> i64 {
  ret 1
  label dead
  %0 = add.i64 2 3
  ret %0
}
`;
  const { ast } = parse(deadSrc);
  const fn = ast.decls.find((d) => d.kind === "fn" && d.name === "f");
  const cfg = buildCfg(fn);
  const domInfo = computeDominators(cfg);
  const deadBlock = cfg.labelToBlock.get("dead");
  assert.ok(deadBlock !== undefined);
  assert.equal(domInfo.reachable.has(deadBlock), false);
});

test("CFG verifier rejects phi predecessor mismatch and non-loop forward refs", () => {
  const badPhiArity = `mod t
@mode(mem=own, fx=pure, conc=async)
fn f(n: i64) -> i64 {
  label head
  %0 = phi 0 %2 99
  %1 = eq.i64 %0 n
  br_if %1 done
  %2 = add.i64 %0 1
  br head
  label done
  ret %0
}
`;
  const r1 = checkSource(badPhiArity);
  assert.equal(r1.status, "error");
  assert.ok(
    r1.diagnostics.some((d) => d.code === "E213_PHI_PREDS"),
    JSON.stringify(r1.diagnostics),
  );

  const forwardPhiNoLoop = `mod t
@mode(mem=own, fx=pure, conc=async)
fn f(a: i64) -> i64 {
  %0 = phi a %1
  %1 = add.i64 %0 1
  ret %0
}
`;
  const r2 = checkSource(forwardPhiNoLoop);
  assert.equal(r2.status, "error");
  assert.ok(
    r2.diagnostics.some((d) => d.code === "E211_USE_BEFORE_DEF"),
    JSON.stringify(r2.diagnostics),
  );
});

test("loop interval widening converges soundly without false-positive postcondition failures", () => {
  const w1 = widenInterval({ lo: 0, hi: 0, loOpen: false, hiOpen: false }, { lo: 0, hi: 1, loOpen: false, hiOpen: false });
  assert.equal(w1.lo, 0);
  assert.equal(w1.hi, Number.POSITIVE_INFINITY);

  // Incrementing counter from 0 widens to [0, +inf):
  // - @post result > 100 MUST NOT falsely fail (old 32-iter cap produced [0, 32] -> false E232!)
  // - @post result >= 0 MUST pass
  const incPass = `mod t
@mode(mem=own, fx=pure, conc=async)
fn count_up(n: i64) -> i64
  @pre n >= 0
  @post result > 100
{
  label head
  %0 = phi 0 %2
  %1 = eq.i64 %0 n
  br_if %1 done
  %2 = add.i64 %0 1
  br head
  label done
  ret %0
}
`;
  const rPass = checkSource(incPass);
  assert.equal(rPass.status, "ok", JSON.stringify(rPass.diagnostics));

  // Verify the widened interval itself is [0, +Infinity).
  const { ast } = parse(incPass);
  const iv = analyzeIntervals(ast.decls.find((d) => d.kind === "fn" && d.name === "count_up")).ssa.get(0);
  assert.ok(iv);
  assert.equal(iv.lo, 0);
  assert.equal(iv.hi, Number.POSITIVE_INFINITY);

  // Whereas @post result < 0 is strictly disjoint from [0, +inf) and MUST still fail.
  const incFail = incPass.replace("@post result > 100", "@post result < 0");
  const rFail = checkSource(incFail);
  assert.equal(rFail.status, "error");
  assert.ok(
    rFail.diagnostics.some((d) => d.code === "E232_CONTRACT_POST_VIOLATED"),
    JSON.stringify(rFail.diagnostics),
  );

  // Decrementing counter from n <= 10 widens to (-inf, 10].
  const decSrc = `mod t
@mode(mem=own, fx=pure, conc=async)
fn count_down(n: i64) -> i64
  @pre n <= 10
  @post result < -100
{
  label head
  %0 = phi n %2
  %1 = eq.i64 %0 0
  br_if %1 done
  %2 = sub.i64 %0 1
  br head
  label done
  ret %0
}
`;
  const decCheck = checkSource(decSrc);
  assert.equal(decCheck.status, "ok", JSON.stringify(decCheck.diagnostics));
  const decIv = analyzeIntervals(parse(decSrc).ast.decls.find((d) => d.kind === "fn" && d.name === "count_down")).ssa.get(0);
  assert.ok(decIv);
  assert.equal(decIv.lo, Number.NEGATIVE_INFINITY);
  assert.equal(decIv.hi, 10);

  // Non-growing loop keeps tight bounds [0, 5].
  const constLoop = `mod t
@mode(mem=own, fx=pure, conc=async)
fn stay(flag: bool) -> i64 {
  label head
  %0 = phi 0 %1
  %1 = phi 5 %0
  br_if flag done
  br head
  label done
  ret %0
}
`;
  const constIv = analyzeIntervals(parse(constLoop).ast.decls.find((d) => d.kind === "fn" && d.name === "stay")).ssa.get(0);
  assert.ok(constIv);
  assert.equal(constIv.lo, 0);
  assert.equal(constIv.hi, 5);
});

test("3-way differential parity: interpreter vs Wasm vs VRB round-trip", async () => {
  const { ast } = parse(mathSrc);
  const vrb = encodeVrb(ast);
  const roundTripped = decodeVrb(vrb.bytes);

  const cases = [
    ["taxed", [{ t: "f64", v: 100 }, { t: "f64", v: 0.17 }], true],
    ["clamp", [{ t: "f64", v: 42 }, { t: "f64", v: 0 }, { t: "f64", v: 10 }], false],
    ["lerp", [{ t: "f64", v: 10 }, { t: "f64", v: 20 }, { t: "f64", v: 0.25 }], false],
    ["min2", [{ t: "f64", v: -3.5 }, { t: "f64", v: 2.5 }], false],
    ["max2", [{ t: "f64", v: -3.5 }, { t: "f64", v: 2.5 }], false],
    ["gcd", [{ t: "i64", v: 1071n }, { t: "i64", v: 462n }], true],
    ["factorial", [{ t: "i64", v: 10n }], true],
    ["fibonacci", [{ t: "i64", v: 12n }], true],
    ["power", [{ t: "i64", v: 3n }, { t: "i64", v: 7n }], true],
  ];

  for (const [fn, args, expectWasm] of cases) {
    const interp = await runModule(ast, { fn, args, preferWasm: false });
    const wasm = await runModule(ast, { fn, args, preferWasm: true });
    const vrbInterp = await runModule(roundTripped, { fn, args, preferWasm: false });
    const vrbWasm = await runModule(roundTripped, { fn, args, preferWasm: true });

    assert.equal(interp.ok, true, `${fn} interp: ${interp.error}`);
    assert.equal(wasm.ok, true, `${fn} wasm: ${wasm.error}`);
    assert.equal(vrbInterp.ok, true, `${fn} vrbInterp: ${vrbInterp.error}`);
    assert.equal(vrbWasm.ok, true, `${fn} vrbWasm: ${vrbWasm.error}`);
    if (expectWasm) {
      assert.equal(wasm.usedWasm, true, `${fn} should run on Wasm`);
      assert.equal(vrbWasm.usedWasm, true, `${fn} round-tripped should run on Wasm`);
    }

    assert.deepEqual(wasm.value, interp.value, `${fn} wasm vs interp`);
    assert.deepEqual(vrbInterp.value, interp.value, `${fn} vrbInterp vs interp`);
    assert.deepEqual(vrbWasm.value, interp.value, `${fn} vrbWasm vs interp`);
  }

  // Also test negative i64 + branching + recursion in 3-way differential mode.
  const extraSrc = `mod diff
@mode(mem=own, fx=pure, conc=async)
fn abs_i64(x: i64) -> i64 {
  %0 = lt.i64 x 0
  br_if %0 neg
  ret x
  label neg
  %1 = sub.i64 0 x
  ret %1
}

@mode(mem=own, fx=pure, conc=async)
fn sum_rec(n: i64) -> i64 {
  %0 = eq.i64 n 0
  br_if %0 base
  %1 = sub.i64 n 1
  %2 = call sum_rec %1
  %3 = add.i64 n %2
  ret %3
  label base
  ret 0
}
`;
  assert.equal(checkSource(extraSrc).status, "ok");
  const extraAst = parse(extraSrc).ast;
  const extraVrb = decodeVrb(encodeVrb(extraAst).bytes);
  for (const [fn, args] of [
    ["abs_i64", [{ t: "i64", v: -42n }]],
    ["abs_i64", [{ t: "i64", v: 17n }]],
    ["sum_rec", [{ t: "i64", v: 25n }]],
  ]) {
    const a = await runModule(extraAst, { fn, args, preferWasm: false });
    const b = await runModule(extraAst, { fn, args, preferWasm: true });
    const c = await runModule(extraVrb, { fn, args, preferWasm: false });
    const d = await runModule(extraVrb, { fn, args, preferWasm: true });
    assert.deepEqual(b.value, a.value, `${fn} b vs a`);
    assert.deepEqual(c.value, a.value, `${fn} c vs a`);
    assert.deepEqual(d.value, a.value, `${fn} d vs a`);
  }
});
