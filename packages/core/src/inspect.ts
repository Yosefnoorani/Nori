import { typeToString, type ModuleAst } from "./ast.js";
import { compileSource } from "./compile.js";
import { parse } from "./parser.js";

export interface InspectFunction {
  name: string;
  params: Array<{ name: string; type: string; cap: boolean }>;
  ret: string;
  fx: string;
  mem: string;
  conc: string;
  durable: boolean;
  capabilities: string[];
  contracts: Array<{ kind: "pre" | "post"; expr: string }>;
}

export interface InspectResult {
  ok: boolean;
  module: string | null;
  intent: string | null;
  functions: InspectFunction[];
  tables: string[];
  connectors: Array<{ name: string; domain: string; allowSecrets: boolean }>;
  vrbBytes: number;
  hashes: Array<{ name: string; hash: string }>;
  wasmExports: string[];
  diagnostics: unknown[];
}

function inspectAst(ast: ModuleAst): Omit<InspectResult, "ok" | "vrbBytes" | "hashes" | "wasmExports" | "diagnostics"> {
  const functions: InspectFunction[] = [];
  const tables: string[] = [];
  const connectors: Array<{ name: string; domain: string; allowSecrets: boolean }> = [];
  for (const d of ast.decls) {
    if (d.kind === "fn") {
      functions.push({
        name: d.name,
        params: d.params.map((p) => ({ name: p.name, type: typeToString(p.type), cap: p.cap })),
        ret: typeToString(d.ret),
        fx: d.mode.fx,
        mem: d.mode.mem,
        conc: d.mode.conc,
        durable: d.durable,
        capabilities: d.params.filter((p) => p.cap).map((p) => `${p.name}: ${typeToString(p.type)}`),
        contracts: d.contracts.map((c) => ({ kind: c.kind, expr: c.expr })),
      });
    }
    if (d.kind === "table") tables.push(d.name);
    if (d.kind === "connector") connectors.push({ name: d.name, domain: d.domain, allowSecrets: d.allowSecrets });
  }
  return { module: ast.name, intent: ast.intent, functions, tables, connectors };
}

export function inspectSource(source: string): InspectResult {
  const parsed = parse(source);
  if (!parsed.ast) {
    return {
      ok: false,
      module: null,
      intent: null,
      functions: [],
      tables: [],
      connectors: [],
      vrbBytes: 0,
      hashes: [],
      wasmExports: [],
      diagnostics: parsed.diagnostics,
    };
  }
  const compiled = compileSource(source);
  const info = inspectAst(parsed.ast);
  return {
    ok: compiled.check.status === "ok",
    ...info,
    vrbBytes: compiled.vrb?.length ?? 0,
    hashes: compiled.hashes,
    wasmExports: compiled.wasm?.exports.map((e) => e.name) ?? [],
    diagnostics: compiled.check.diagnostics,
  };
}
