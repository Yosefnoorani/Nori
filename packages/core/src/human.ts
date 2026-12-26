import type { FnNode, Instr, ModuleAst, Operand, TypeNode } from "./ast.js";
import { typeToString } from "./ast.js";

export interface SecurityAudit {
  module: string;
  intents: string[];
  capabilities: Array<{ fn: string; caps: string[] }>;
  allowedDomains: string[];
  tables: string[];
  secrets: Array<{ fn: string; params: string[] }>;
  effects: Array<{ fn: string; fx: string; durable: boolean }>;
  findings: string[];
}

export interface HumanView {
  pseudocode: string;
  audit: SecurityAudit;
  auditText: string;
}

function opnd(o: Operand): string {
  switch (o.kind) {
    case "ssa": return `v${o.index}`;
    case "name": return o.name;
    case "f64": return String(o.value);
    case "i64": return `${o.value}n`;
    case "bool": return String(o.value);
    case "str": return JSON.stringify(o.value);
    case "ctx_tenant": return "ctx.tenant";
  }
}

function instrLine(ins: Instr): string {
  if (ins.kind === "assign") {
    const schema = ins.schema ? `<${ins.schema}>` : "";
    return `  const v${ins.dest} = ${ins.op}${schema}(${ins.args.map(opnd).join(", ")});`;
  }
  if (ins.kind === "side") {
    const schema = ins.schema ? `<${ins.schema}>` : "";
    return `  ${ins.op}${schema}(${ins.args.map(opnd).join(", ")});`;
  }
  if (ins.kind === "ret") return `  return ${ins.value ? opnd(ins.value) : "undefined"};`;
  if (ins.kind === "br_if") return `  if (${opnd(ins.cond)}) goto ${ins.target};`;
  if (ins.kind === "br") return `  goto ${ins.target};`;
  return `  ${ins.name}:`;
}

function fnPseudo(fn: FnNode): string {
  const params = fn.params.map((p) => `${p.cap ? "cap " : ""}${p.name}: ${typeToString(p.type)}`).join(", ");
  const lines: string[] = [];
  if (fn.intent) lines.push(`/** @intent ${fn.intent} */`);
  lines.push(`/** @mode mem=${fn.mode.mem} fx=${fn.mode.fx} conc=${fn.mode.conc}${fn.durable ? " durable" : ""} */`);
  for (const c of fn.contracts) lines.push(`/** @${c.kind} ${c.expr} */`);
  lines.push(`function ${fn.name}(${params}): ${typeToString(fn.ret)} {`);
  for (const ins of fn.body) lines.push(instrLine(ins));
  lines.push(`}`);
  return lines.join("\n");
}

function secretParams(fn: FnNode): string[] {
  return fn.params.filter((p) => p.type.kind === "secret" || nestedSecret(p.type)).map((p) => p.name);
}

function nestedSecret(t: TypeNode): boolean {
  if (t.kind === "secret") return true;
  if (t.kind === "result") return nestedSecret(t.ok) || nestedSecret(t.err);
  if (t.kind === "slice") return nestedSecret(t.inner);
  return false;
}

export function humanView(mod: ModuleAst): HumanView {
  const chunks: string[] = [];
  chunks.push(`// Verlo human view — module ${mod.name}`);
  if (mod.intent) chunks.push(`// intent: ${mod.intent}`);
  chunks.push("");
  for (const d of mod.decls) {
    if (d.kind === "schema") {
      chunks.push(`type ${d.name} = {`);
      for (const f of d.fields) chunks.push(`  ${f.name}: ${typeToString(f.type)};`);
      chunks.push(`};`);
      chunks.push("");
    } else if (d.kind === "table") {
      chunks.push(`table ${d.name} {`);
      for (const c of d.columns) chunks.push(`  ${c.name}: ${typeToString(c.type)}${c.flags.length ? " " + c.flags.join(" ") : ""};`);
      chunks.push(`}`);
      chunks.push("");
    } else if (d.kind === "query") {
      chunks.push(`query ${d.name}(${d.params.map((p) => `${p.name}: ${typeToString(p.type)}`).join(", ")}) -> ${d.table}`);
      chunks.push(`  ${d.op} ${d.columns.join(", ")} ${d.op === "select" ? "from" : "into"} ${d.table}`);
      chunks.push("");
    } else if (d.kind === "fn") {
      chunks.push(fnPseudo(d));
      chunks.push("");
    } else if (d.kind === "sim") {
      chunks.push(`sim ${d.name} { runs=${d.runs} seed=${d.seed} target=${d.target} durable=${d.durable} }`);
      chunks.push("");
    }
  }

  const fns = mod.decls.filter((d): d is FnNode => d.kind === "fn");
  const audit: SecurityAudit = {
    module: mod.name,
    intents: [
      ...(mod.intent ? [mod.intent] : []),
      ...fns.filter((f) => f.intent).map((f) => `${f.name}: ${f.intent}`),
    ],
    capabilities: fns.map((f) => ({
      fn: f.name,
      caps: f.params.filter((p) => p.cap).map((p) => `${p.name}: ${typeToString(p.type)}`),
    })),
    allowedDomains: mod.decls.filter((d) => d.kind === "connector").map((d) => (d.kind === "connector" ? `${d.name}->${d.domain}` : "")),
    tables: mod.decls.filter((d) => d.kind === "table").map((d) => (d.kind === "table" ? d.name : "")),
    secrets: fns.map((f) => ({ fn: f.name, params: secretParams(f) })).filter((s) => s.params.length > 0),
    effects: fns.map((f) => ({ fn: f.name, fx: f.mode.fx, durable: f.durable })),
    findings: [],
  };

  for (const f of fns) {
    if (f.mode.fx === "pure") {
      const leak = f.body.some((i) => (i.kind === "assign" || i.kind === "side") && ["log", "net.post", "db.query", "ai.infer"].includes(i.op));
      if (leak) audit.findings.push(`${f.name} is marked pure but performs effects`);
    }
    if (secretParams(f).length && f.body.some((i) => (i.kind === "side" && i.op === "log") || (i.kind === "assign" && i.op === "log"))) {
      audit.findings.push(`${f.name} logs while holding secrets — confirm redaction`);
    }
  }

  const auditText = [
    `Security audit for module ${audit.module}`,
    `Intents: ${audit.intents.join(" | ") || "(none)"}`,
    `Capabilities:`,
    ...audit.capabilities.map((c) => `  ${c.fn}: ${c.caps.join(", ") || "(none)"}`),
    `Allowed domains: ${audit.allowedDomains.join(", ") || "(none)"}`,
    `DB tables: ${audit.tables.join(", ") || "(none)"}`,
    `Secrets: ${audit.secrets.map((s) => `${s.fn}(${s.params.join(", ")})`).join("; ") || "(none)"}`,
    `Effects: ${audit.effects.map((e) => `${e.fn}:${e.fx}${e.durable ? "+durable" : ""}`).join(", ")}`,
    `Findings: ${audit.findings.join("; ") || "none"}`,
  ].join("\n");

  return { pseudocode: chunks.join("\n"), audit, auditText };
}
