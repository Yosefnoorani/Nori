import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const server = resolve(root, "packages/mcp/dist/main.js");

function rpc(proc, msg) {
  return new Promise((resolveP, reject) => {
    const timer = setTimeout(() => reject(new Error("mcp timeout")), 5000);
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

test("nori-mcp lists and calls tools", async () => {
  const proc = spawn(process.execPath, [server], { stdio: ["pipe", "pipe", "pipe"] });
  try {
    const init = await rpc(proc, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "0" } } });
    assert.equal(init.result.serverInfo.name, "nori-mcp");
    const list = await rpc(proc, { jsonrpc: "2.0", id: 2, method: "tools/list" });
    const names = list.result.tools.map((t) => t.name);
    assert.deepEqual(names, ["nori_spec", "nori_check", "nori_build_and_run", "nori_simulate", "nori_human_view"]);

    const spec = await rpc(proc, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "nori_spec", arguments: {} } });
    const specBody = JSON.parse(spec.result.content[0].text);
    assert.equal(specBody.name, "nori");

    const source = readFileSync(resolve(root, "examples/01-numeric.nori"), "utf8");
    const check = await rpc(proc, { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "nori_check", arguments: { source } } });
    const checkBody = JSON.parse(check.result.content[0].text);
    assert.equal(checkBody.status, "ok");

    const run = await rpc(proc, { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "nori_build_and_run", arguments: { source, fn: "taxed" } } });
    const runBody = JSON.parse(run.result.content[0].text);
    assert.equal(runBody.run.ok, true);

    const view = await rpc(proc, { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "nori_human_view", arguments: { source } } });
    const viewBody = JSON.parse(view.result.content[0].text);
    assert.match(viewBody.pseudocode, /function taxed/);

    const bill = readFileSync(resolve(root, "examples/02-billing.nori"), "utf8");
    const sim = await rpc(proc, { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "nori_simulate", arguments: { source: bill } } });
    const simBody = JSON.parse(sim.result.content[0].text);
    assert.equal(simBody.doubleCharges, 0);
  } finally {
    proc.kill();
  }
});
