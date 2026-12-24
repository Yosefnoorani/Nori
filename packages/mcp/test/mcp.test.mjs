import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const server = resolve(root, "packages/mcp/dist/main.js");

function start() {
  return spawn(process.execPath, [server], { stdio: ["pipe", "pipe", "pipe"] });
}

function rpc(proc, msg) {
  return new Promise((resolveP, reject) => {
    const timer = setTimeout(() => reject(new Error("mcp timeout")), 8000);
    const onData = (buf) => {
      const line = buf.toString("utf8").split("\n").find((l) => l.trim());
      if (!line) return;
      clearTimeout(timer);
      proc.stdout.off("data", onData);
      try { resolveP(JSON.parse(line)); } catch (err) { reject(err); }
    };
    proc.stdout.on("data", onData);
    proc.stdin.write(JSON.stringify(msg) + "\n");
  });
}

function toolBody(resp) {
  return JSON.parse(resp.result.content[0].text);
}

test("nori-mcp lists and calls tools", async () => {
  const proc = start();
  try {
    const init = await rpc(proc, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "0" } } });
    assert.equal(init.result.serverInfo.name, "nori-mcp");
    const list = await rpc(proc, { jsonrpc: "2.0", id: 2, method: "tools/list" });
    const names = list.result.tools.map((t) => t.name);
    for (const name of ["nori_spec", "nori_check", "nori_fix", "nori_fmt", "nori_inspect", "nori_compile", "nori_run", "nori_sim", "nori_build_and_run", "nori_simulate", "nori_human_view"]) {
      assert.ok(names.includes(name), name);
    }

    const spec = await rpc(proc, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "nori_spec", arguments: {} } });
    const specBody = toolBody(spec);
    assert.equal(specBody.name, "nori");

    const source = readFileSync(resolve(root, "examples/01-numeric.nori"), "utf8");
    const check = await rpc(proc, { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "nori_check", arguments: { source } } });
    const checkBody = toolBody(check);
    assert.equal(checkBody.status, "ok");

    const run = await rpc(proc, { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "nori_build_and_run", arguments: { source, fn: "taxed" } } });
    const runBody = toolBody(run);
    assert.equal(runBody.run.ok, true);

    const view = await rpc(proc, { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "nori_human_view", arguments: { source } } });
    const viewBody = toolBody(view);
    assert.match(viewBody.pseudocode, /function taxed/);

    const bill = readFileSync(resolve(root, "examples/02-billing.nori"), "utf8");
    const sim = await rpc(proc, { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "nori_simulate", arguments: { source: bill } } });
    const simBody = toolBody(sim);
    assert.equal(simBody.doubleCharges, 0);
  } finally {
    proc.kill();
  }
});

test("nori-mcp fix, fmt, inspect, compile, run, and sim", async () => {
  const proc = start();
  try {
    await rpc(proc, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "0" } } });
    const source = readFileSync(resolve(root, "examples/01-numeric.nori"), "utf8");
    const secret = readFileSync(resolve(root, "examples/05-break-secret.nori"), "utf8");
    const bill = readFileSync(resolve(root, "examples/02-billing.nori"), "utf8");

    const fmt = toolBody(await rpc(proc, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "nori_fmt", arguments: { source: "mod t\nfn f(x:f64)->f64{ret x}\n" } } }));
    assert.equal(fmt.changed, true);
    assert.match(fmt.formatted, /fn f\(x: f64\) -> f64/);

    const inspect = toolBody(await rpc(proc, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "nori_inspect", arguments: { source } } }));
    assert.equal(inspect.ok, true);
    assert.ok(inspect.functions.some((f) => f.name === "taxed" && f.contracts.length >= 1));
    assert.ok(inspect.nrbBytes > 0);
    assert.ok(inspect.hashes.some((h) => h.name === "taxed" && h.hash.length === 64));
    assert.ok(inspect.wasmExports.includes("taxed"));

    const compile = toolBody(await rpc(proc, { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "nori_compile", arguments: { source } } }));
    assert.equal(compile.ok, true);
    assert.ok(compile.nrbBytes > 0);

    const run = toolBody(await rpc(proc, { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "nori_run", arguments: { source, fn: "taxed" } } }));
    assert.equal(run.run.ok, true);

    const sim = toolBody(await rpc(proc, { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "nori_sim", arguments: { source: bill } } }));
    assert.equal(sim.doubleCharges, 0);

    const fix = toolBody(await rpc(proc, { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "nori_fix", arguments: { source: secret } } }));
    assert.ok(fix.applied >= 1);
    assert.equal(fix.diagnostics.some((d) => d.code === "E420_SECRET_LEAK"), false);
  } finally {
    proc.kill();
  }
});

test("nori-mcp returns structured errors for malformed input", async () => {
  const proc = start();
  try {
    await rpc(proc, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "0" } } });
    const missing = toolBody(await rpc(proc, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "nori_check", arguments: {} } }));
    assert.equal(missing.ok, false);
    assert.match(missing.error, /source is required/);

    const bad = toolBody(await rpc(proc, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "nori_inspect", arguments: { source: "fn" } } }));
    assert.equal(bad.ok, false);

    const unknown = await rpc(proc, { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "nori_nope", arguments: { source: "mod t" } } });
    assert.ok(unknown.error);
    assert.match(unknown.error.message, /unknown tool/);

    const secret = readFileSync(resolve(root, "examples/05-break-secret.nori"), "utf8");
    const refused = toolBody(await rpc(proc, { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "nori_run", arguments: { source: secret } } }));
    assert.equal(refused.run, null);
    assert.equal(refused.check.status, "error");
    assert.ok(refused.check.diagnostics.some((d) => d.code === "E420_SECRET_LEAK"));
  } finally {
    proc.kill();
  }
});
