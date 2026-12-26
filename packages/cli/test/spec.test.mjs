import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

function read(rel) {
  return readFileSync(resolve(root, rel), "utf8");
}

/** Conservative cl100k_base upper bound: over-splits words and counts every punctuation mark. */
function conservativeCl100kTokens(text) {
  const re = /'(?:[sdmt]|ll|ve|re)| ?[A-Za-z]+| ?[0-9]{1,3}| ?[^A-Za-z0-9\s]+|\s+/g;
  let n = 0;
  let last = 0;
  for (const m of text.matchAll(re)) {
    if (m.index > last) n += m.index - last;
    last = m.index + m[0].length;
    const tok = m[0];
    if (/^\s+$/.test(tok)) {
      n += (tok.match(/\n/g) ?? []).length + (tok.replace(/\n/g, "") ? 1 : 0);
      continue;
    }
    const body = tok.startsWith(" ") ? tok.slice(1) : tok;
    if (/^[A-Za-z]+$/.test(body)) n += Math.max(1, Math.ceil(body.length / 5));
    else if (/^[0-9]+$/.test(body)) n += 1;
    else n += Math.max(1, Math.ceil(body.length / 2));
  }
  if (last < text.length) n += text.length - last;
  return n;
}

function emittedDiagnosticCodes() {
  const dir = resolve(root, "packages/core/src");
  const codes = new Set();
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".ts"))) {
    const src = readFileSync(resolve(dir, file), "utf8");
    for (const m of src.matchAll(/code:\s*"(E[0-9]{3}_[A-Z0-9_]+)"/g)) codes.add(m[1]);
  }
  return [...codes].sort();
}

function parseGbnf(text) {
  const rules = new Map();
  for (const raw of text.split(/\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^([A-Za-z][A-Za-z0-9_-]*)\s*::=\s*(.+)$/.exec(line);
    assert.ok(m, `malformed GBNF rule: ${raw}`);
    assert.equal(rules.has(m[1]), false, `duplicate GBNF rule ${m[1]}`);
    rules.set(m[1], m[2]);
  }
  assert.ok(rules.has("root"), "GBNF must define root");
  const defined = new Set(rules.keys());
  for (const [name, rhs] of rules) {
    const stripped = rhs
      .replace(/"(?:\\.|[^"\\])*"/g, " ")
      .replace(/\[(?:\\.|[^\]])*\]/g, " ");
    for (const ref of stripped.match(/[A-Za-z][A-Za-z0-9_-]*/g) ?? []) {
      assert.ok(defined.has(ref), `undefined nonterminal ${ref} in ${name}`);
    }
  }
  return rules;
}

function exampleSources() {
  const files = [];
  for (const dir of ["examples", "examples/rosetta"]) {
    for (const file of readdirSync(resolve(root, dir)).filter((f) => f.endsWith(".verlo"))) {
      files.push(resolve(root, dir, file));
    }
  }
  return files.map((path) => readFileSync(path, "utf8"));
}

test("VERLO-SPEC stays at or under 1400 conservative tokens and documents every core diagnostic", () => {
  const spec = read("spec/VERLO-SPEC.md");
  const tokens = conservativeCl100kTokens(spec);
  assert.ok(tokens <= 1400, `VERLO-SPEC.md conservative token count ${tokens} exceeds 1400`);
  const codes = emittedDiagnosticCodes();
  assert.ok(codes.length >= 20, `expected the core diagnostic catalog, got ${codes.join(",")}`);
  for (const code of codes) {
    assert.ok(spec.includes(code), `spec/VERLO-SPEC.md does not document ${code}`);
  }
});

test("verlo.gbnf is well-formed and covers example keywords, attributes, and opcodes", () => {
  const gbnf = read("spec/verlo.gbnf");
  parseGbnf(gbnf);
  const sources = exampleSources();
  const corpus = sources.join("\n");

  const keywords = ["mod", "cap", "schema", "table", "query", "frame", "route", "connector", "fn", "sim"];
  for (const kw of keywords) {
    if (new RegExp(`(?:^|\\n)${kw}\\b`).test(corpus) || corpus.includes(` ${kw} `)) {
      assert.ok(gbnf.includes(`"${kw}"`) || gbnf.includes(kw), `GBNF missing top-level keyword ${kw}`);
    }
  }
  assert.ok(gbnf.includes('"@compat"') || gbnf.includes("@compat"), "GBNF missing @compat");

  const attrs = new Set();
  for (const m of corpus.matchAll(/@([A-Za-z_][A-Za-z0-9_]*)/g)) attrs.add(m[1]);
  for (const attr of attrs) {
    assert.ok(gbnf.includes(`"@${attr}"`) || gbnf.includes(`@${attr}`), `GBNF missing attribute @${attr}`);
  }

  const opcodes = new Set();
  for (const src of sources) {
    for (const m of src.matchAll(/%\d+\s*=\s*([A-Za-z][A-Za-z0-9_.]*)/g)) opcodes.add(m[1]);
    for (const m of src.matchAll(/^\s*(log|net\.post|db\.query|ai\.infer)\b/gm)) opcodes.add(m[1]);
  }
  assert.ok(opcodes.size > 20, "expected opcodes in the example corpus");
  for (const op of opcodes) {
    assert.ok(gbnf.includes(`"${op}"`), `GBNF missing opcode ${op}`);
  }

  for (const needle of ["\"br\"", "\"phi\"", "upsert", "allow_secrets", "@policy", "@durable", "@pre", "@post", "result", "route", "frame", "DbRead", "ctx.tenant"]) {
    assert.ok(gbnf.includes(needle), `GBNF missing construct ${needle}`);
  }
});

test("playground public spec copies match spec/ byte-for-byte", () => {
  for (const file of ["VERLO-SPEC.md", "verlo.gbnf", "llms.txt"]) {
    const spec = readFileSync(resolve(root, "spec", file));
    const pub = readFileSync(resolve(root, "apps/playground/public", file));
    assert.equal(Buffer.compare(spec, pub), 0, `${file} differs between spec/ and apps/playground/public/`);
  }
});
