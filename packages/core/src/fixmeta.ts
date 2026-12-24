import { enrichDiagnostics, type Diagnostic, type FixPatch } from "./diagnostics.js";

const FIXABLE = new Set([
  "E430_TENANT_ISOLATION",
  "E420_SECRET_LEAK",
  "E710_AI_BUDGET_REQUIRED",
  "E410_CAPABILITY_DENIED",
]);

export function synthesizeFix(source: string, d: Diagnostic): FixPatch | null {
  if (d.fix) return d.fix;
  const lines = source.split(/\r?\n/);
  if (d.code === "E430_TENANT_ISOLATION") {
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i]!;
      if (l.includes("where ") && !l.includes("ctx.tenant") && !l.includes("tenant =")) {
        return { startLine: i + 1, endLine: i + 1, replacement: l.replace(/\s*$/, " and tenant = ctx.tenant") };
      }
      if (l.trim().startsWith("where ") && !lines.slice(i, i + 3).join(" ").includes("ctx.tenant")) {
        return { startLine: i + 1, endLine: i + 1, replacement: `${l} and tenant = ctx.tenant` };
      }
    }
  }
  if (d.code === "E420_SECRET_LEAK") {
    const idx = d.line - 1;
    if (idx >= 0 && idx < lines.length && /^\s*log\s+/.test(lines[idx]!)) {
      return { startLine: d.line, endLine: d.line, replacement: "  // fixed: secret is not logged" };
    }
  }
  if (d.code === "E710_AI_BUDGET_REQUIRED") {
    for (let i = 0; i < lines.length; i++) {
      if (lines[i]!.includes("fn ") && lines[i]!.includes("(") && !lines[i]!.includes("LlmCap")) {
        return {
          startLine: i + 1,
          endLine: i + 1,
          replacement: lines[i]!.replace("(", "(cap llm: LlmCap<0.02, 3000>, "),
        };
      }
    }
  }
  if (d.code === "E410_CAPABILITY_DENIED") {
    if (d.fix_hint.includes("Table<")) {
      const tm = /Table<([^>]+)>/.exec(d.fix_hint);
      const table = tm?.[1];
      if (table) {
        for (let i = 0; i < lines.length; i++) {
          if (d.fn && lines[i]!.includes(`fn ${d.fn}(`) && !lines[i]!.includes(`Table<${table}>`)) {
            return {
              startLine: i + 1,
              endLine: i + 1,
              replacement: lines[i]!.replace("(", `(cap ${table}: Table<${table}>, `),
            };
          }
        }
      }
    } else if (d.fix_hint.includes("Domain")) {
      const dm = /cap ([A-Za-z0-9_]+): Domain/.exec(d.fix_hint);
      const domain = dm?.[1];
      if (domain) {
        for (let i = 0; i < lines.length; i++) {
          if (d.fn && lines[i]!.includes(`fn ${d.fn}(`) && !lines[i]!.includes(`cap ${domain}`)) {
            return {
              startLine: i + 1,
              endLine: i + 1,
              replacement: lines[i]!.replace("(", `(cap ${domain}: Domain, `),
            };
          }
        }
      }
    } else if (d.fix_hint.includes("LlmCap") || d.message.includes("LlmCap")) {
      for (let i = 0; i < lines.length; i++) {
        if (d.fn && lines[i]!.includes(`fn ${d.fn}(`) && !lines[i]!.includes("cap ") && lines[i]!.includes("LlmCap")) {
          return {
            startLine: i + 1,
            endLine: i + 1,
            replacement: lines[i]!.replace(/(\s)([A-Za-z_][A-Za-z0-9_]*:\s*LlmCap)/, "$1cap $2"),
          };
        }
      }
    }
  }
  return null;
}

export function attachFixes(source: string, diagnostics: Diagnostic[]): Diagnostic[] {
  const enriched = enrichDiagnostics(source, diagnostics);
  if (enriched.every((d) => d.fix || !FIXABLE.has(d.code))) return enriched;
  return enriched.map((d) => {
    const fix = synthesizeFix(source, d);
    return fix ? { ...d, fix } : d;
  });
}

export function isFixable(d: Diagnostic): boolean {
  return Boolean(d.fix) || FIXABLE.has(d.code);
}
