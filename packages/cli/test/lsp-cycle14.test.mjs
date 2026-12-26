import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const cliBin = resolve(root, "packages/cli/dist/main.js");

function frame(msg) {
  const body = JSON.stringify({ jsonrpc: "2.0", ...msg });
  return "Content-Length: " + Buffer.byteLength(body, "utf8") + "\r\n\r\n" + body;
}

function parseFrames(buf) {
  const out = [];
  let rest = buf;
  while (true) {
    const sep = rest.indexOf("\r\n\r\n");
    if (sep < 0) break;
    const header = rest.subarray(0, sep).toString("ascii");
    const m = /Content-Length:\s*(\d+)/i.exec(header);
    if (!m) break;
    const len = Number(m[1]);
    const end = sep + 4 + len;
    if (rest.length < end) break;
    out.push(JSON.parse(rest.subarray(sep + 4, end).toString("utf8")));
    rest = rest.subarray(end);
  }
  return { messages: out, rest };
}

test("verlo explain handles single code, --list, --json, and unknown code", () => {
  const single = spawnSync(process.execPath, [cliBin, "explain", "E213_PHI_PREDS"], { encoding: "utf8" });
  assert.equal(single.status, 0, single.stderr);
  assert.match(single.stdout, /E213_PHI_PREDS/);
  assert.match(single.stdout, /Common causes:/);

  const json = spawnSync(process.execPath, [cliBin, "explain", "E420_SECRET_LEAK", "--json"], { encoding: "utf8" });
  assert.equal(json.status, 0, json.stderr);
  const parsed = JSON.parse(json.stdout);
  assert.equal(parsed.code, "E420_SECRET_LEAK");
  assert.equal(parsed.category, "security");

  const list = spawnSync(process.execPath, [cliBin, "explain", "--list"], { encoding: "utf8" });
  assert.equal(list.status, 0, list.stderr);
  assert.ok(list.stdout.trim().split("\n").length >= 26);

  const bad = spawnSync(process.execPath, [cliBin, "explain", "E999_FAKE"], { encoding: "utf8" });
  assert.notEqual(bad.status, 0);
});

test("verlo lsp speaks stdio JSON-RPC for diagnostics, codeAction, formatting, and hover", async () => {
  const proc = spawn(process.execPath, [cliBin, "lsp"], { stdio: ["pipe", "pipe", "pipe"] });
  let buffer = Buffer.alloc(0);
  const received = [];
  const waiters = [];

  proc.stdout.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    const parsed = parseFrames(buffer);
    buffer = parsed.rest;
    for (const msg of parsed.messages) {
      received.push(msg);
      for (let i = waiters.length - 1; i >= 0; i--) {
        if (waiters[i].pred(msg)) {
          const w = waiters.splice(i, 1)[0];
          w.resolve(msg);
        }
      }
    }
  });

  const waitFor = (pred, label) => {
    const hit = received.find(pred);
    if (hit) return Promise.resolve(hit);
    return new Promise((resolveMsg, rejectMsg) => {
      const t = setTimeout(() => rejectMsg(new Error("timeout waiting for " + label)), 4000);
      waiters.push({ pred, resolve: (m) => { clearTimeout(t); resolveMsg(m); } });
    });
  };

  const uri = "file:///tmp/demo.verlo";
  const broken = [
    "mod demo",
    "@mode(mem=own, fx=pure, conc=simd)",
    "fn leak(tok: secret<str>, msg: str) -> str {",
    "  log tok",
    "  ret msg",
    "}",
    "",
  ].join("\n");
  const clean = [
    "mod demo",
    "@mode(mem=own, fx=pure, conc=simd)",
    "fn ok(x: f64) -> f64 {",
    "  %0 = add.f64 x 1.0",
    "  ret %0",
    "}",
    "",
  ].join("\n");
  const messy = "mod demo\n@mode(mem=own,fx=pure,conc=simd)\nfn ok(x:f64)->f64{\n%0=add.f64 x 1.0\nret %0\n}\n";

  proc.stdin.write(frame({ id: 1, method: "initialize", params: { processId: process.pid, rootUri: null, capabilities: {} } }));
  const initRes = await waitFor((m) => m.id === 1, "initialize");
  assert.equal(initRes.result.serverInfo.name, "verlo-lsp");
  assert.equal(initRes.result.capabilities.hoverProvider, true);
  assert.equal(initRes.result.capabilities.documentFormattingProvider, true);

  proc.stdin.write(frame({ method: "initialized", params: {} }));
  proc.stdin.write(frame({ method: "textDocument/didOpen", params: { textDocument: { uri, languageId: "verlo", version: 1, text: broken } } }));
  const diag1 = await waitFor((m) => m.method === "textDocument/publishDiagnostics" && m.params.version === 1, "didOpen diagnostics");
  assert.ok(diag1.params.diagnostics.some((d) => d.code === "E420_SECRET_LEAK"), JSON.stringify(diag1.params.diagnostics));

  proc.stdin.write(frame({ id: 2, method: "textDocument/codeAction", params: { textDocument: { uri }, range: { start: { line: 3, character: 0 }, end: { line: 3, character: 20 } }, context: { diagnostics: diag1.params.diagnostics } } }));
  const actionsRes = await waitFor((m) => m.id === 2, "codeAction");
  assert.ok(actionsRes.result.some((a) => a.kind === "quickfix"), JSON.stringify(actionsRes.result));
  assert.ok(actionsRes.result.some((a) => a.kind === "source.fixAll.verlo"), JSON.stringify(actionsRes.result));

  proc.stdin.write(frame({ id: 3, method: "textDocument/hover", params: { textDocument: { uri }, position: { line: 3, character: 2 } } }));
  const hoverRes = await waitFor((m) => m.id === 3, "hover");
  assert.ok(hoverRes.result?.contents?.value?.includes("E420_SECRET_LEAK") || hoverRes.result?.contents?.value?.includes("E300_EFFECT"), JSON.stringify(hoverRes.result));

  proc.stdin.write(frame({ method: "textDocument/didChange", params: { textDocument: { uri, version: 2 }, contentChanges: [{ text: messy }] } }));
  await waitFor((m) => m.method === "textDocument/publishDiagnostics" && m.params.version === 2, "didChange messy");

  proc.stdin.write(frame({ id: 4, method: "textDocument/formatting", params: { textDocument: { uri }, options: { tabSize: 2, insertSpaces: true } } }));
  const fmtRes = await waitFor((m) => m.id === 4, "formatting");
  assert.ok(fmtRes.result.length === 1 && fmtRes.result[0].newText.includes("fn ok("), JSON.stringify(fmtRes.result));

  proc.stdin.write(frame({ method: "textDocument/didChange", params: { textDocument: { uri, version: 3 }, contentChanges: [{ text: clean }] } }));
  const diagClean = await waitFor((m) => m.method === "textDocument/publishDiagnostics" && m.params.version === 3, "didChange clean");
  assert.equal(diagClean.params.diagnostics.length, 0);

  proc.stdin.write(frame({ id: 5, method: "textDocument/hover", params: { textDocument: { uri }, position: { line: 2, character: 4 } } }));
  const fnHover = await waitFor((m) => m.id === 5, "fn hover");
  assert.match(fnHover.result?.contents?.value ?? "", /fn ok/);

  proc.stdin.write(frame({ id: 6, method: "shutdown", params: null }));
  const shutRes = await waitFor((m) => m.id === 6, "shutdown");
  assert.equal(shutRes.result, null);
  proc.stdin.write(frame({ method: "exit" }));
  proc.stdin.end();
  const exitCode = await new Promise((r) => proc.on("close", r));
  assert.equal(exitCode, 0);
});
