import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { checkSource, formatSource } from "@verlo/core";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const cli = resolve(root, "packages/cli/dist/main.js");
const dir = resolve(root, "examples/rosetta");

function run(args) {
  return spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });
}

function extractFns(source) {
  const lines = source.split("\n");
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const m = /^fn ([A-Za-z0-9_]+)/.exec(lines[i]);
    if (!m) continue;
    let from = i;
    while (from > 0 && lines[from - 1].trim().startsWith("@")) from--;
    let to = i;
    while (to < lines.length && lines[to] !== "}") to++;
    out.push({ name: m[1], from, to, code: lines.slice(from, to + 1).join("\n") });
    i = to;
  }
  return out;
}

function moduleForFunctions(source, names) {
  const lines = source.split("\n");
  const fns = extractFns(source);
  const keep = new Set(names);
  const drop = new Set();
  for (const fn of fns) {
    if (keep.has(fn.name)) continue;
    for (let i = fn.from; i <= fn.to; i++) drop.add(i);
  }
  return lines.filter((_, i) => !drop.has(i)).join("\n");
}

function neededFunctions(source, start) {
  const fns = extractFns(source);
  const byName = new Map(fns.map((fn) => [fn.name, fn]));
  const need = new Set([start]);
  for (const m of source.matchAll(/\bhandler\s+([A-Za-z0-9_]+)/g)) {
    if (byName.has(m[1])) need.add(m[1]);
  }
  for (const m of source.matchAll(/\btarget\s+([A-Za-z0-9_]+)/g)) {
    if (byName.has(m[1])) need.add(m[1]);
  }
  let grew = true;
  while (grew) {
    grew = false;
    for (const name of [...need]) {
      const code = byName.get(name)?.code ?? "";
      for (const other of byName.keys()) {
        if (!need.has(other) && new RegExp(`\\b${other}\\b`).test(code)) {
          need.add(other);
          grew = true;
        }
      }
    }
  }
  return need;
}

test("verlo check reports 0 errors for every Rosetta example", () => {
  const files = readdirSync(dir).filter((f) => f.endsWith(".verlo")).sort();
  assert.equal(files.length, 9);
  for (const file of files) {
    const path = resolve(dir, file);
    const src = readFileSync(path, "utf8");
    const formatted = formatSource(src);
    assert.equal(formatted, src, `${file} is not canonically formatted`);
    assert.equal(formatSource(formatted), formatted, `${file} formatSource is not idempotent`);
    const checked = checkSource(src);
    assert.equal(checked.status, "ok", `${file} ${JSON.stringify(checked.diagnostics)}`);
    assert.equal(checked.diagnostics.filter((d) => d.status === "error").length, 0);

    const r = run(["check", "--json", path]);
    assert.equal(r.status, 0, `${file}\n${r.stderr}\n${r.stdout}`);
    const body = JSON.parse(r.stdout);
    assert.equal(body.status, "ok", `${file} ${r.stdout}`);
    const errors = (body.diagnostics ?? []).filter((d) => d.status === "error");
    assert.equal(errors.length, 0, `${file} ${r.stdout}`);
  }
});

test("Rosetta dataset rows match source functions and check cleanly", () => {
  const lines = readFileSync(resolve(dir, "dataset.jsonl"), "utf8").trim().split("\n");
  assert.ok(lines.length >= 80);
  const ids = new Set();
  const sources = new Map();
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".verlo"))) {
    sources.set(file.replace(/\.verlo$/, ""), readFileSync(resolve(dir, file), "utf8"));
  }
  for (const line of lines) {
    const row = JSON.parse(line);
    assert.ok(row.id && row.category && row.function_name && row.prompt && row.verlo_code);
    assert.ok(Array.isArray(row.source_languages) && row.source_languages.length > 0);
    assert.equal(ids.has(row.id), false);
    ids.add(row.id);
    const source = sources.get(row.category);
    assert.ok(source, `missing source for ${row.id}`);
    const extracted = extractFns(source).find((fn) => fn.name === row.function_name);
    assert.ok(extracted, `${row.id} is not in ${row.category}.verlo`);
    assert.equal(row.verlo_code, extracted.code, `${row.id} drifted from source`);
    const parent = checkSource(source);
    assert.equal(parent.status, "ok", `${row.category} ${JSON.stringify(parent.diagnostics)}`);
    const unit = moduleForFunctions(source, neededFunctions(source, row.function_name));
    const checked = checkSource(unit);
    assert.equal(checked.status, "ok", `${row.id} ${JSON.stringify(checked.diagnostics)}`);
    assert.equal(checked.diagnostics.filter((d) => d.status === "error").length, 0);
  }
  assert.equal(ids.size, lines.length);
});

test("Rosetta repairs trigger the expected diagnostic and the fix checks clean", () => {
  const lines = readFileSync(resolve(dir, "repairs.jsonl"), "utf8").trim().split("\n");
  assert.ok(lines.length >= 20, `expected >= 20 repair pairs, got ${lines.length}`);
  const required = [
    "E200_TYPE",
    "E212_DUPLICATE_LABEL",
    "E214_MISSING_RET",
    "E230_CONTRACT_INVALID",
    "E231_CONTRACT_PRE_VIOLATED",
    "E232_CONTRACT_POST_VIOLATED",
    "E300_EFFECT",
    "E410_CAPABILITY_DENIED",
    "E420_SECRET_LEAK",
    "E430_TENANT_ISOLATION",
    "E510_DB_N_PLUS_ONE",
  ];
  const seen = new Set();
  const ids = new Set();
  for (const line of lines) {
    const row = JSON.parse(line);
    assert.ok(row.id && row.expected_code && row.prompt && row.broken && row.fixed);
    assert.equal(ids.has(row.id), false);
    ids.add(row.id);
    seen.add(row.expected_code);
    const broken = checkSource(row.broken);
    assert.equal(broken.status, "error", `${row.id} broken module should fail`);
    assert.ok(
      broken.diagnostics.some((d) => d.code === row.expected_code),
      `${row.id} expected ${row.expected_code}, got ${broken.diagnostics.map((d) => d.code).join(",")}`,
    );
    const fixed = checkSource(row.fixed);
    assert.equal(fixed.status, "ok", `${row.id} fixed ${JSON.stringify(fixed.diagnostics)}`);
    assert.equal(fixed.diagnostics.filter((d) => d.status === "error").length, 0);
  }
  for (const code of required) {
    assert.ok(seen.has(code), `repairs.jsonl missing ${code}`);
  }
});
