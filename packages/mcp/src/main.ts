#!/usr/bin/env node
import { createInterface } from "node:readline";
import {
  NORI_SPEC_SUMMARY,
  NORI_VERSION,
  applyFixes,
  checkSource,
  compileSource,
  formatSource,
  formatValue,
  humanView,
  inspectSource,
  parse,
  runModule,
  runSim,
} from "@nori/core";

interface JsonRpc {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

const TOOLS = [
  {
    name: "nori_spec",
    description: "Return the Nori v0.1 language summary and tool contract.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "nori_check",
    description: "Parse and verify Nori source. Returns structured JSON diagnostics with fix hints.",
    inputSchema: {
      type: "object",
      properties: { source: { type: "string" } },
      required: ["source"],
    },
  },
  {
    name: "nori_fix",
    description: "Apply safe machine-applicable fixes to Nori source.",
    inputSchema: {
      type: "object",
      properties: { source: { type: "string" }, index: { type: "number" } },
      required: ["source"],
    },
  },
  {
    name: "nori_fmt",
    description: "Canonically format Nori source.",
    inputSchema: {
      type: "object",
      properties: { source: { type: "string" } },
      required: ["source"],
    },
  },
  {
    name: "nori_inspect",
    description: "Compile Nori source and return structured module introspection.",
    inputSchema: {
      type: "object",
      properties: { source: { type: "string" } },
      required: ["source"],
    },
  },
  {
    name: "nori_compile",
    description: "Verify, encode .nrb, and emit Wasm for Nori source.",
    inputSchema: {
      type: "object",
      properties: { source: { type: "string" } },
      required: ["source"],
    },
  },
  {
    name: "nori_run",
    description: "Verify, compile, and execute the entry function.",
    inputSchema: {
      type: "object",
      properties: { source: { type: "string" }, fn: { type: "string" } },
      required: ["source"],
    },
  },
  {
    name: "nori_sim",
    description: "Run the deterministic fault simulator declared in the module.",
    inputSchema: {
      type: "object",
      properties: { source: { type: "string" }, sim: { type: "string" } },
      required: ["source"],
    },
  },
  {
    name: "nori_build_and_run",
    description: "Verify, encode .nrb, emit Wasm, and execute the entry function.",
    inputSchema: {
      type: "object",
      properties: { source: { type: "string" }, fn: { type: "string" } },
      required: ["source"],
    },
  },
  {
    name: "nori_simulate",
    description: "Run the deterministic fault simulator declared in the module.",
    inputSchema: {
      type: "object",
      properties: { source: { type: "string" }, sim: { type: "string" } },
      required: ["source"],
    },
  },
  {
    name: "nori_human_view",
    description: "Decompile Nori to TypeScript-like pseudocode plus a security audit.",
    inputSchema: {
      type: "object",
      properties: { source: { type: "string" } },
      required: ["source"],
    },
  },
];

function send(msg: unknown): void {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

function ok(id: JsonRpc["id"], result: unknown): void {
  send({ jsonrpc: "2.0", id: id ?? null, result });
}

function fail(id: JsonRpc["id"], message: string): void {
  send({ jsonrpc: "2.0", id: id ?? null, error: { code: -32000, message } });
}

function requireSource(args: Record<string, unknown>): string | { ok: false; error: string } {
  if (typeof args.source !== "string" || args.source.length === 0) {
    return { ok: false, error: "source is required" };
  }
  return args.source;
}

async function runSource(source: string, fn?: string): Promise<unknown> {
  const compiled = compileSource(source);
  if (!compiled.ast || compiled.check.status !== "ok") return { check: compiled.check, run: null };
  const run = await runModule(compiled.ast, fn ? { fn } : {});
  return {
    check: compiled.check,
    hashes: compiled.hashes,
    nrbBytes: compiled.nrb?.length ?? 0,
    wasmBytes: compiled.wasm?.bytes.length ?? 0,
    wasmExports: compiled.wasm?.exports.map((e) => e.name) ?? [],
    run: {
      ok: run.ok,
      value: formatValue(run.value),
      error: run.error,
      usedWasm: run.usedWasm,
      wasmMs: run.wasmMs,
      logs: run.logs,
    },
  };
}

async function callTool(name: string, args: Record<string, unknown>): Promise<unknown> {
  if (name === "nori_spec") {
    return {
      name: "nori",
      version: NORI_VERSION,
      summary: NORI_SPEC_SUMMARY,
      extensions: { source: ".nori", binary: ".nrb" },
      tools: TOOLS.map((t) => t.name),
    };
  }

  const sourceOrErr = requireSource(args);
  if (typeof sourceOrErr !== "string") return sourceOrErr;
  const source = sourceOrErr;

  if (name === "nori_check") return checkSource(source);

  if (name === "nori_fix") {
    const options = typeof args.index === "number" ? { index: args.index } : undefined;
    const fixed = applyFixes(source, undefined, options);
    return {
      ok: fixed.diagnostics.every((d) => d.status !== "error"),
      applied: fixed.applied,
      source: fixed.source,
      diagnostics: fixed.diagnostics,
    };
  }

  if (name === "nori_fmt") {
    const formatted = formatSource(source);
    return { formatted, changed: formatted !== source };
  }

  if (name === "nori_inspect") return inspectSource(source);

  if (name === "nori_compile") {
    const compiled = compileSource(source);
    return {
      ok: compiled.ok,
      check: compiled.check,
      hashes: compiled.hashes,
      nrbBytes: compiled.nrb?.length ?? 0,
      wasmBytes: compiled.wasm?.bytes.length ?? 0,
      wasmExports: compiled.wasm?.exports.map((e) => e.name) ?? [],
    };
  }

  if (name === "nori_run" || name === "nori_build_and_run") {
    const fn = typeof args.fn === "string" ? args.fn : undefined;
    return runSource(source, fn);
  }

  if (name === "nori_sim" || name === "nori_simulate") {
    const parsed = parse(source);
    if (!parsed.ast) return { ok: false, diagnostics: parsed.diagnostics };
    return runSim(parsed.ast, typeof args.sim === "string" ? args.sim : undefined);
  }

  if (name === "nori_human_view") {
    const parsed = parse(source);
    if (!parsed.ast) return { ok: false, diagnostics: parsed.diagnostics };
    return humanView(parsed.ast);
  }

  throw new Error(`unknown tool ${name}`);
}

async function handle(msg: JsonRpc): Promise<void> {
  const { id, method, params } = msg;
  if (method === "initialize") {
    ok(id, {
      protocolVersion: "2024-11-05",
      capabilities: { tools: {} },
      serverInfo: { name: "nori-mcp", version: NORI_VERSION },
    });
    return;
  }
  if (method === "notifications/initialized" || method === "initialized") return;
  if (method === "tools/list") {
    ok(id, { tools: TOOLS });
    return;
  }
  if (method === "tools/call") {
    const name = String(params?.name ?? "");
    const args = (params?.arguments ?? {}) as Record<string, unknown>;
    try {
      const result = await callTool(name, args);
      ok(id, { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] });
    } catch (err) {
      fail(id, err instanceof Error ? err.message : String(err));
    }
    return;
  }
  if (method === "ping") {
    ok(id, {});
    return;
  }
  if (id !== undefined) fail(id, `unknown method ${method ?? ""}`);
}

const rl = createInterface({ input: process.stdin });
let queue = Promise.resolve();
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  queue = queue.then(async () => {
    try {
      const msg = JSON.parse(trimmed) as JsonRpc;
      await handle(msg);
    } catch (err) {
      fail(null, err instanceof Error ? err.message : String(err));
    }
  });
});
