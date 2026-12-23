import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const cli = resolve(root, "packages/cli/dist/main.js");
const ex = (n) => resolve(root, "examples", n);

function run(args) {
  return spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });
}

test("nori check succeeds on numeric example", () => {
  const r = run(["check", ex("01-numeric.nori")]);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /ok/);
});

test("nori check --json reports secret leak", () => {
  const r = run(["check", "--json", ex("05-break-secret.nori")]);
  assert.equal(r.status, 1);
  const body = JSON.parse(r.stdout);
  assert.equal(body.status, "error");
  assert.ok(body.diagnostics.some((d) => d.code === "E420_SECRET_LEAK"));
});

test("nori build writes .nrb and .wasm", () => {
  const dir = mkdtempSync(resolve(tmpdir(), "nori-"));
  const out = resolve(dir, "numeric.nrb");
  const r = run(["build", ex("01-numeric.nori"), "-o", out]);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  const nrb = readFileSync(out);
  assert.deepEqual([...nrb.subarray(0, 5)], [0x00, 0x6e, 0x6f, 0x72, 0x69]);
  const wasm = readFileSync(resolve(dir, "numeric.wasm"));
  assert.deepEqual([...wasm.subarray(0, 4)], [0x00, 0x61, 0x73, 0x6d]);
});

test("nori run executes wasm taxed", () => {
  const r = run(["run", ex("01-numeric.nori"), "--fn", "taxed"]);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /2/);
});

test("nori sim reports zero double charges", () => {
  const r = run(["sim", ex("02-billing.nori")]);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  const body = JSON.parse(r.stdout);
  assert.equal(body.doubleCharges, 0);
});

test("nori view prints human audit", () => {
  const r = run(["view", ex("02-billing.nori")]);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /Security audit/);
});
