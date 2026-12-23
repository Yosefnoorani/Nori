import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const cli = resolve(root, "packages/cli/dist/main.js");
const dir = resolve(root, "examples/rosetta");

function run(args) {
  return spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });
}

test("nori check reports 0 errors for every Rosetta example", () => {
  const files = readdirSync(dir).filter((f) => f.endsWith(".nori")).sort();
  assert.equal(files.length, 9);
  for (const file of files) {
    const path = resolve(dir, file);
    const r = run(["check", "--json", path]);
    assert.equal(r.status, 0, `${file}\n${r.stderr}\n${r.stdout}`);
    const body = JSON.parse(r.stdout);
    assert.equal(body.status, "ok", `${file} ${r.stdout}`);
    const errors = (body.diagnostics ?? []).filter((d) => d.status === "error");
    assert.equal(errors.length, 0, `${file} ${r.stdout}`);
  }
});

test("Rosetta dataset has one verified row per function", () => {
  const lines = readFileSync(resolve(dir, "dataset.jsonl"), "utf8").trim().split("\n");
  assert.ok(lines.length >= 80);
  const ids = new Set();
  for (const line of lines) {
    const row = JSON.parse(line);
    assert.ok(row.id && row.category && row.function_name && row.prompt && row.nori_code);
    assert.ok(Array.isArray(row.source_languages) && row.source_languages.length > 0);
    assert.equal(ids.has(row.id), false);
    ids.add(row.id);
    assert.match(row.nori_code, new RegExp(`fn ${row.function_name}\\b`));
  }
});
