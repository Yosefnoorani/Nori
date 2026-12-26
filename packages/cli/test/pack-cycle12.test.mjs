import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

function pack(workspace) {
  const r = spawnSync("npm", ["pack", "--dry-run", "--json", "-w", workspace], {
    cwd: root,
    encoding: "utf8",
  });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  const parsed = JSON.parse(r.stdout);
  const entry = Array.isArray(parsed) ? parsed[0] : parsed;
  return entry.files.map((f) => f.path);
}

test("package manifests declare engines, files, exports, and bins", () => {
  const rootPkg = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"));
  assert.equal(rootPkg.engines.node, ">=22");
  for (const name of ["core", "cli", "mcp"]) {
    const pkg = JSON.parse(readFileSync(resolve(root, "packages", name, "package.json"), "utf8"));
    assert.equal(pkg.engines.node, ">=22");
    assert.deepEqual(pkg.files, ["dist"]);
    assert.ok(pkg.exports["."]);
  }
  const cli = JSON.parse(readFileSync(resolve(root, "packages/cli/package.json"), "utf8"));
  const mcp = JSON.parse(readFileSync(resolve(root, "packages/mcp/package.json"), "utf8"));
  assert.equal(cli.bin.verlo, "./dist/main.js");
  assert.equal(mcp.bin["verlo-mcp"], "./dist/main.js");
});

test("npm pack --dry-run ships dist files without leaking sources or tests", () => {
  for (const workspace of ["@verlo/core", "@verlo/cli", "@verlo/mcp"]) {
    const files = pack(workspace);
    assert.ok(files.includes("package.json"));
    assert.ok(files.some((f) => f.startsWith("dist/")));
    assert.equal(files.some((f) => f.startsWith("src/") || f.startsWith("test/") || f === "tsconfig.json"), false, files.join(","));
  }
});
