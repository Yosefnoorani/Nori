import { readFileSync, writeFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  compileSource,
  createCache,
  parse,
  runSim,
  instantiateWasm,
  encodeVrb,
  decodeVrb,
  runModule,
  runWasmExport,
  getWasmModule,
} from "../packages/core/dist/index.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const numeric = readFileSync(resolve(root, "examples/01-numeric.verlo"), "utf8");
const billing = readFileSync(resolve(root, "examples/02-billing.verlo"), "utf8");

function median(xs) {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

function time(fn, n = 40) {
  const samples = [];
  for (let i = 0; i < n; i++) {
    const t0 = performance.now();
    fn();
    samples.push(performance.now() - t0);
  }
  return { median: median(samples), min: Math.min(...samples), samples };
}

async function timeAsync(fn, n = 40) {
  const samples = [];
  for (let i = 0; i < n; i++) {
    const t0 = performance.now();
    await fn();
    samples.push(performance.now() - t0);
  }
  return { median: median(samples), min: Math.min(...samples), samples };
}

for (let i = 0; i < 30; i++) compileSource(numeric);
const compile = time(() => compileSource(numeric), 80);
const cache = createCache();
compileSource(numeric, cache);
const incremental = time(() => compileSource(numeric, cache), 80);

const compiled = compileSource(numeric);
const instance = await instantiateWasm(compiled.wasm.bytes);
const taxed = instance.exports.taxed;
const wasmIters = 200000;
const tW0 = performance.now();
let wasmAcc = 0;
for (let i = 0; i < wasmIters; i++) wasmAcc += taxed(10, 0.2);
const wasmMs = performance.now() - tW0;

const jsTaxed = (price, rate) => price + price * rate;
const tJ0 = performance.now();
let jsAcc = 0;
for (let i = 0; i < wasmIters; i++) jsAcc += jsTaxed(10, 0.2);
const jsMs = performance.now() - tJ0;

const ast = parse(billing).ast;
const tS0 = performance.now();
const sim = runSim(ast);
const simMs = performance.now() - tS0;

function moduleN(n, mutated) {
  const fns = [];
  for (let i = 0; i < n; i++) {
    const add = i === 7 && mutated ? "2.0" : "1.0";
    fns.push(`@mode(mem=own, fx=pure, conc=simd)
fn f${i}(x: f64) -> f64 {
  %0 = add.f64 x ${add}
  ret %0
}`);
  }
  return `mod bench${n}\n${fns.join("\n")}\n`;
}

function measurePartial(n, rounds = 40) {
  const srcA = moduleN(n, false);
  const srcB = moduleN(n, true);
  for (let i = 0; i < 10; i++) compileSource(srcA);
  const cold = time(() => compileSource(srcA), 30);
  const partialCache = createCache();
  let partialFlip = false;
  compileSource(srcA, partialCache);
  let lastPartial = null;
  const samples = [];
  for (let i = 0; i < 8; i++) {
    partialFlip = !partialFlip;
    compileSource(partialFlip ? srcB : srcA, partialCache);
  }
  for (let i = 0; i < rounds; i++) {
    partialFlip = !partialFlip;
    const t0 = performance.now();
    lastPartial = compileSource(partialFlip ? srcB : srcA, partialCache);
    samples.push(performance.now() - t0);
  }
  const incMedian = median(samples);
  return {
    coldMedianMs: cold.median,
    incrementalMedianMs: incMedian,
    speedup: cold.median / Math.max(incMedian, 1e-9),
    reused: lastPartial?.reused.length ?? 0,
    rebuilt: lastPartial?.rebuilt.length ?? 0,
  };
}

const partial20 = measurePartial(20);
const partial50 = measurePartial(50);

const vrbAst = parse(moduleN(20, false)).ast;
const vrbRound = time(() => {
  const enc = encodeVrb(vrbAst);
  decodeVrb(enc.bytes);
}, 40);

const loopSrc = `mod loops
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
`;
const loopCompiled = compileSource(loopSrc);
const loopAst = loopCompiled.ast;
const loopIters = 4000;
for (let i = 0; i < 20; i++) {
  await runWasmExport(loopCompiled.wasm.bytes, "sum_to", [1000n]);
  await runModule(loopAst, { fn: "sum_to", preferWasm: false, args: [{ t: "i64", v: 1000n }] });
}
const tLoopW0 = performance.now();
let loopWasmAcc = 0n;
for (let i = 0; i < loopIters; i++) {
  loopWasmAcc += await runWasmExport(loopCompiled.wasm.bytes, "sum_to", [1000n]);
}
const loopWasmMs = performance.now() - tLoopW0;
const tLoopJ0 = performance.now();
let loopJsAcc = 0n;
for (let i = 0; i < loopIters; i++) {
  const r = await runModule(loopAst, { fn: "sum_to", preferWasm: false, args: [{ t: "i64", v: 1000n }] });
  loopJsAcc += r.value.v;
}
const loopJsMs = performance.now() - tLoopJ0;

const invokeBytes = compiled.wasm.bytes;
const firstInstantiate = await timeAsync(async () => {
  const copy = Uint8Array.from(invokeBytes);
  await instantiateWasm(copy);
}, 20);
getWasmModule(invokeBytes);
const cachedInstantiate = await timeAsync(async () => {
  await instantiateWasm(invokeBytes);
}, 80);
const cachedInvoke = await timeAsync(async () => {
  await runWasmExport(invokeBytes, "taxed", [10, 0.2]);
}, 80);

const results = {
  measuredAt: new Date().toISOString(),
  compileMedianMs: Number(compile.median.toFixed(3)),
  compileMinMs: Number(compile.min.toFixed(3)),
  incrementalMedianMs: Number(incremental.median.toFixed(3)),
  incrementalMinMs: Number(incremental.min.toFixed(3)),
  wasmTaxedTotalMs: Number(wasmMs.toFixed(3)),
  wasmTaxedPerCallUs: Number(((wasmMs / wasmIters) * 1000).toFixed(3)),
  jsTaxedTotalMs: Number(jsMs.toFixed(3)),
  jsTaxedPerCallUs: Number(((jsMs / wasmIters) * 1000).toFixed(3)),
  jsAcc,
  wasmAcc,
  simRuns: sim.runs,
  simMs: Number(simMs.toFixed(3)),
  simDoubleCharges: sim.doubleCharges,
  partialColdMedianMs: Number(partial20.coldMedianMs.toFixed(3)),
  partialIncrementalMedianMs: Number(partial20.incrementalMedianMs.toFixed(3)),
  partialSpeedup: Number(partial20.speedup.toFixed(3)),
  partialReused: partial20.reused,
  partialRebuilt: partial20.rebuilt,
  partial20ColdMedianMs: Number(partial20.coldMedianMs.toFixed(3)),
  partial20IncrementalMedianMs: Number(partial20.incrementalMedianMs.toFixed(3)),
  partial20Speedup: Number(partial20.speedup.toFixed(3)),
  partial20Reused: partial20.reused,
  partial20Rebuilt: partial20.rebuilt,
  partial50ColdMedianMs: Number(partial50.coldMedianMs.toFixed(3)),
  partial50IncrementalMedianMs: Number(partial50.incrementalMedianMs.toFixed(3)),
  partial50Speedup: Number(partial50.speedup.toFixed(3)),
  partial50Reused: partial50.reused,
  partial50Rebuilt: partial50.rebuilt,
  vrbRoundTripMedianMs: Number(vrbRound.median.toFixed(3)),
  vrbRoundTripMinMs: Number(vrbRound.min.toFixed(3)),
  wasmLoopSumTo: 1000,
  wasmLoopPerCallUs: Number(((loopWasmMs / loopIters) * 1000).toFixed(3)),
  interpLoopPerCallUs: Number(((loopJsMs / loopIters) * 1000).toFixed(3)),
  wasmLoopSpeedup: Number((loopJsMs / Math.max(loopWasmMs, 1e-9)).toFixed(3)),
  wasmLoopAcc: loopWasmAcc.toString(),
  interpLoopAcc: loopJsAcc.toString(),
  wasmInstantiateColdMedianMs: Number(firstInstantiate.median.toFixed(3)),
  wasmInstantiateCachedMedianMs: Number(cachedInstantiate.median.toFixed(3)),
  wasmInvokeCachedMedianMs: Number(cachedInvoke.median.toFixed(3)),
  wasmModuleCacheReuse: cachedInstantiate.median <= firstInstantiate.median,
  targets: {
    compileUnder20ms: compile.median < 20,
    compileToward032ms: compile.median <= 0.32,
    incrementalUnder2ms: incremental.median < 2,
    simUnder1s: simMs < 1000,
    durableZeroDoubleCharge: sim.doubleCharges === 0,
    partial20SpeedupAtLeast2_5: partial20.speedup >= 2.5,
    partial50SpeedupAtLeast4: partial50.speedup >= 4,
    wasmLoopFasterThanInterp: loopWasmMs < loopJsMs,
    wasmModuleCacheReuse: cachedInstantiate.median <= firstInstantiate.median,
  },
};

writeFileSync(resolve(root, "benchmarks/results.json"), JSON.stringify(results, null, 2) + "\n");
console.log(JSON.stringify(results, null, 2));
if (
  !results.targets.compileUnder20ms
  || !results.targets.incrementalUnder2ms
  || !results.targets.simUnder1s
  || !results.targets.durableZeroDoubleCharge
  || !results.targets.partial20SpeedupAtLeast2_5
  || !results.targets.partial50SpeedupAtLeast4
  || !results.targets.wasmLoopFasterThanInterp
  || !results.targets.wasmModuleCacheReuse
) {
  process.exit(1);
}
