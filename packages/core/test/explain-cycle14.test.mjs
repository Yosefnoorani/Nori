import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { explainDiagnostic, formatExplanation, listDiagnosticCodes } from "../dist/index.js";

const srcDir = resolve(dirname(fileURLToPath(import.meta.url)), "../src");

test("diagnostic catalog covers every E-code emitted in @verlo/core", () => {
  const emitted = new Set();
  for (const name of readdirSync(srcDir)) {
    if (!name.endsWith(".ts") || name === "explain.ts") continue;
    const text = readFileSync(resolve(srcDir, name), "utf8");
    for (const m of text.matchAll(/code:\s*"(E[0-9]{3}_[A-Z0-9_]+)"/g)) {
      emitted.add(m[1]);
    }
  }
  const catalog = new Set(listDiagnosticCodes());
  for (const code of emitted) {
    assert.ok(catalog.has(code), "missing explanation for " + code);
    const info = explainDiagnostic(code);
    assert.ok(info && info.summary.length > 10 && info.fix.length > 5);
    assert.ok(formatExplanation(info).includes(code));
  }
  assert.equal(explainDiagnostic("e420_secret_leak")?.code, "E420_SECRET_LEAK");
  assert.equal(explainDiagnostic("E999_NOPE"), null);
});
