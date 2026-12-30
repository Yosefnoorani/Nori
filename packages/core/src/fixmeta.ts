import { enrichDiagnostics, type Diagnostic, type FixPatch } from "./diagnostics.js";

const FIXABLE = new Set([
  "E430_TENANT_ISOLATION",
  "E420_SECRET_LEAK",
  "E710_AI_BUDGET_REQUIRED",
  "E410_CAPABILITY_DENIED",
]);

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Locate the declaration line of the function a diagnostic belongs to.
 * Prefers the diagnostic's `fn` name; otherwise walks back from the diagnostic line
 * to the nearest enclosing `fn` declaration.
 */
function findFnDeclLine(lines: string[], d: Diagnostic): number {
  if (d.fn) {
    const re = new RegExp(`\\bfn\\s+${escapeRegExp(d.fn)}\\s*\\(`);
    const idx = lines.findIndex((l) => re.test(l));
    if (idx >= 0) return idx;
    const loose = new RegExp(`\\bfn\\s+${escapeRegExp(d.fn)}\\b`);
    const idx2 = lines.findIndex((l) => loose.test(l));
    if (idx2 >= 0) return idx2;
    return -1;
  }
  for (let i = Math.min(d.line - 1, lines.length - 1); i >= 0; i--) {
    if (/\bfn\s+[A-Za-z_]/.test(lines[i]!)) return i;
  }
  return -1;
}

/**
 * Insert `param` as the first parameter of the function declared at `declLine`.
 * Handles empty parameter lists (no trailing comma), existing parameters, and
 * signatures whose parameter list spans several lines.
 */
function insertFirstParam(lines: string[], declLine: number, param: string): FixPatch | null {
  // Find the opening parenthesis of the parameter list, starting at the declaration.
  let openLine = -1;
  let openCol = -1;
  for (let i = declLine; i < lines.length && i < declLine + 5; i++) {
    const text = lines[i]!;
    const from = i === declLine ? Math.max(text.search(/\bfn\b/), 0) : 0;
    const col = text.indexOf("(", from);
    if (col >= 0) {
      openLine = i;
      openCol = col;
      break;
    }
    if (i > declLine && /\{/.test(text)) break;
  }
  if (openLine < 0) return null;
  // Find the matching closing parenthesis.
  let depth = 0;
  let closeLine = -1;
  let closeCol = -1;
  outer: for (let i = openLine; i < lines.length; i++) {
    const text = lines[i]!;
    for (let c = i === openLine ? openCol : 0; c < text.length; c++) {
      const ch = text[c];
      if (ch === "(") depth++;
      else if (ch === ")") {
        depth--;
        if (depth === 0) {
          closeLine = i;
          closeCol = c;
          break outer;
        }
      } else if (ch === "{") {
        return null;
      }
    }
  }
  if (closeLine < 0) return null;
  const span = lines.slice(openLine, closeLine + 1);
  const before = span[0]!.slice(0, openCol + 1);
  const after = span[span.length - 1]!.slice(closeCol);
  const innerParts = [...span];
  innerParts[0] = innerParts[0]!.slice(openCol + 1);
  innerParts[innerParts.length - 1] = innerParts[innerParts.length - 1]!.slice(
    0,
    innerParts[innerParts.length - 1]!.length - after.length,
  );
  const inner = innerParts.join("\n");
  let replacement: string;
  if (inner.trim() === "") {
    replacement = before + param + after;
  } else if (innerParts.length === 1) {
    const lead = /^\s*/.exec(inner)![0];
    replacement = before + lead + param + ", " + inner.slice(lead.length) + after;
  } else {
    // Multi-line list: put the new parameter on its own line, matching the next line's indent.
    const nextIndent = /^\s*/.exec(innerParts[1] ?? "")![0] || "  ";
    replacement = before + "\n" + nextIndent + param + "," + inner + after;
  }
  return { startLine: openLine + 1, endLine: closeLine + 1, replacement };
}

function declHas(lines: string[], declLine: number, needle: string): boolean {
  // Look at the declaration line and the following few lines (multi-line signatures).
  return lines.slice(declLine, declLine + 5).join(" ").includes(needle);
}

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
    const declLine = findFnDeclLine(lines, d);
    if (declLine < 0) return null;
    if (declHas(lines, declLine, "LlmCap")) return null;
    return insertFirstParam(lines, declLine, "cap llm: LlmCap<0.02, 3000>");
  }
  if (d.code === "E410_CAPABILITY_DENIED") {
    const declLine = findFnDeclLine(lines, d);
    if (declLine < 0) return null;
    if (d.fix_hint.includes("Table<")) {
      const tm = /Table<([^>]+)>/.exec(d.fix_hint);
      const table = tm?.[1];
      if (table && !declHas(lines, declLine, `Table<${table}>`)) {
        return insertFirstParam(lines, declLine, `cap ${table}: Table<${table}>`);
      }
    } else if (d.fix_hint.includes("Domain")) {
      const dm = /cap ([A-Za-z0-9_]+): Domain/.exec(d.fix_hint);
      const domain = dm?.[1];
      if (domain && !declHas(lines, declLine, `cap ${domain}`)) {
        return insertFirstParam(lines, declLine, `cap ${domain}: Domain`);
      }
    } else if (d.fix_hint.includes("LlmCap") || d.message.includes("LlmCap")) {
      const line = lines[declLine]!;
      if (!line.includes("cap ") && line.includes("LlmCap")) {
        const replacement = line.replace(/(\s)([A-Za-z_][A-Za-z0-9_]*:\s*LlmCap)/, "$1cap $2");
        if (replacement !== line) return { startLine: declLine + 1, endLine: declLine + 1, replacement };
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
