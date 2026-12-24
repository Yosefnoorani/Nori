import { readFileSync, writeFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  compileSource,
  createCache,
  parse,
  runSim,
  instantiateWasm,
  encodeNrb,
  decodeNrb,
} from "../packages/core/dist/index.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const numeric = readFileSync(resolve(root, "examples/01-numeric.nori"), "utf8");
const billing = readFileSync(resolve(root, "examples/02-billing.nori"), "utf8");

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

const compile = time(() => compileSource(numeric), 50);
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

function module20(mutated) {
  const fns = [];
  for (let i = 0; i < 20; i++) {
    const add = i === 7 && mutated ? "2.0" : "1.0";
    fns.push(`@mode(mem=own, fx=pure, conc=simd)
fn f${i}(x: f64) -> f64 {
  %0 = add.f64 x ${add}
  ret %0
}`);
  }
  return `mod bench20\n${fns.join("\n")}\n`;
}

const cold20 = time(() => compileSource(module20(false)), 30);
const partialCache = createCache();
let partialFlip = false;
compileSource(module20(false), partialCache);
let lastPartial = null;
const partial = time(() => {
  partialFlip = !partialFlip;
  lastPartial = compileSource(module20(partialFlip), partialCache);
}, 40);
const partialColdMedian = cold20.median;
const partialIncMedian = partial.median;
const nrbAst = parse(module20(false)).ast;
const nrbRound = time(() => {
  const enc = encodeNrb(nrbAst);
  decodeNrb(enc.bytes);
}, 40);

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
  partialColdMedianMs: Number(partialColdMedian.toFixed(3)),
  partialIncrementalMedianMs: Number(partialIncMedian.toFixed(3)),
  partialSpeedup: Number((partialColdMedian / Math.max(partialIncMedian, 1e-9)).toFixed(3)),
  partialReused: lastPartial?.reused.length ?? 0,
  partialRebuilt: lastPartial?.rebuilt.length ?? 0,
  nrbRoundTripMedianMs: Number(nrbRound.median.toFixed(3)),
  nrbRoundTripMinMs: Number(nrbRound.min.toFixed(3)),
  targets: {
    compileUnder20ms: compile.median < 20,
    incrementalUnder2ms: incremental.median < 2,
    simUnder1s: simMs < 1000,
    durableZeroDoubleCharge: sim.doubleCharges === 0,
  },
};

writeFileSync(resolve(root, "benchmarks/results.json"), JSON.stringify(results, null, 2) + "\n");
console.log(JSON.stringify(results, null, 2));
if (!results.targets.compileUnder20ms || !results.targets.incrementalUnder2ms || !results.targets.simUnder1s || !results.targets.durableZeroDoubleCharge) {
  process.exit(1);
}
