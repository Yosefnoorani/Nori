import { checkSource } from "./verifier.js";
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
