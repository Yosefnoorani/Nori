import { checkSource } from "./verifier.js";
import { parse } from "./parser.js";
import { attachFixes, synthesizeFix } from "./fixmeta.js";
import type { Diagnostic, FixPatch } from "./diagnostics.js";

export interface ApplyFixesResult {
  source: string;
  applied: number;
  diagnostics: Diagnostic[];
}

function overlaps(a: FixPatch, b: FixPatch): boolean {
  return !(a.endLine < b.startLine || b.endLine < a.startLine);
}

function applyPatch(source: string, patch: FixPatch): string {
  const lines = source.split(/\r?\n/);
  const start = Math.max(patch.startLine - 1, 0);
  const end = Math.max(patch.endLine, patch.startLine);
  const replacement = patch.replacement.split(/\r?\n/);
  lines.splice(start, end - start, ...replacement);
  return lines.join("\n");
}

export function applyFixes(
  source: string,
  diagnostics?: Diagnostic[],
  options?: { index?: number },
): ApplyFixesResult {
  try {
    const current = diagnostics ?? checkSource(source).diagnostics;
    const selected = options?.index !== undefined
      ? current.filter((_, i) => i === options.index)
      : current;
    const patches: Array<{ diag: Diagnostic; fix: FixPatch }> = [];
    for (const d of selected) {
      if (d.status === "ok") continue;
      const fix = synthesizeFix(source, d);
      if (!fix) continue;
      if (patches.some((p) => overlaps(p.fix, fix))) continue;
      patches.push({ diag: d, fix });
    }
    patches.sort((a, b) => b.fix.startLine - a.fix.startLine || b.fix.endLine - a.fix.endLine);
    let next = source;
    for (const p of patches) next = applyPatch(next, p.fix);
    // Connect shorthand ai.infer calls in functions whose missing budget was just repaired.
    const repaired = new Set(
      patches.filter((p) => p.diag.code === "E710_AI_BUDGET_REQUIRED" && p.diag.fn).map((p) => p.diag.fn!),
    );
    if (repaired.size > 0) {
      const parsed = parse(next);
      const lines = next.replace(String.fromCharCode(13), "").split(String.fromCharCode(10));
      let changed = false;
      for (const d of parsed.ast?.decls ?? []) {
        if (d.kind !== "fn" || !repaired.has(d.name)) continue;
        if (!d.params.some((p) => p.cap && p.name === "llm" && p.type.kind === "llmcap")) continue;
        for (const ins of d.body) {
          if ((ins.kind === "assign" || ins.kind === "side") && ins.op === "ai.infer" && ins.args.length === 1) {
            const i = ins.line - 1;
            const line = lines[i];
            if (line === undefined) continue;
            const updated = line.replace(/(ai\.infer(?:<[^>]+>)?)(\s+)/, "$1 llm$2");
            if (updated !== line) {
              lines[i] = updated;
              changed = true;
            }
          }
        }
      }
      if (changed) next = lines.join("\n");
    }

    let rechecked = checkSource(next);
    // Never hand back source that no longer parses: if a patch broke the syntax,
    // drop the fixes and return the original source unchanged.
    const parsedBefore = !current.some((d) => d.code === "E100_PARSE");
    if (patches.length && parsedBefore && rechecked.diagnostics.some((d) => d.code === "E100_PARSE")) {
      next = source;
      patches.length = 0;
      rechecked = checkSource(source);
    }
    return {
      source: next,
      applied: patches.length,
      diagnostics: attachFixes(next, rechecked.diagnostics),
    };
  } catch (err) {
    const checked = checkSource(source);
    return {
      source,
      applied: 0,
      diagnostics: checked.diagnostics.length ? checked.diagnostics : [{
        status: "error",
        severity: "error",
        fn: null,
        instr: null,
        code: "E100_PARSE",
        message: err instanceof Error ? err.message : String(err),
        fix_hint: "Fix the syntax so the file matches the Verlo grammar.",
        line: 1,
        col: 1,
      }],
    };
  }
}

export { attachFixes, isFixable, synthesizeFix } from "./fixmeta.js";