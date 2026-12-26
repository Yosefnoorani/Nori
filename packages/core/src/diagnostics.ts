export type DiagnosticStatus = "ok" | "error" | "warning";
export type DiagnosticSeverity = DiagnosticStatus;

export interface FixPatch {
  /** Inclusive 1-based start line to replace. */
  startLine: number;
  /** Inclusive 1-based end line to replace. */
  endLine: number;
  replacement: string;
}

export interface DiagnosticSpan {
  startLine: number;
  startCol: number;
  endLine: number;
  endCol: number;
}

export interface Diagnostic {
  status: DiagnosticStatus;
  severity: DiagnosticSeverity;
  fn: string | null;
  instr: number | null;
  code: string;
  message: string;
  fix_hint: string;
  line: number;
  col: number;
  span?: DiagnosticSpan;
  fix?: FixPatch;
}

export interface CheckResult {
  status: "ok" | "error";
  diagnostics: Diagnostic[];
}

export function diag(
  partial: Omit<Diagnostic, "status" | "severity" | "col"> & {
    status?: DiagnosticStatus;
    severity?: DiagnosticSeverity;
    col?: number;
  },
): Diagnostic {
  const status = partial.status ?? partial.severity ?? "error";
  const col = partial.col && partial.col > 0 ? partial.col : 1;
  const d: Diagnostic = {
    status,
    severity: partial.severity ?? status,
    fn: partial.fn,
    instr: partial.instr,
    code: partial.code,
    message: partial.message,
    fix_hint: partial.fix_hint,
    line: partial.line,
    col,
  };
  if (partial.span) d.span = partial.span;
  if (partial.fix) d.fix = partial.fix;
  return d;
}

export function okResult(): CheckResult {
  return {
    status: "ok",
    diagnostics: [
      diag({
        status: "ok",
        fn: null,
        instr: null,
        code: "OK",
        message: "verification succeeded",
        fix_hint: "",
        line: 0,
        col: 1,
      }),
    ],
  };
}

export function failResult(diagnostics: Diagnostic[]): CheckResult {
  return { status: diagnostics.some((d) => d.status === "error") ? "error" : "ok", diagnostics };
}

function splitLines(source: string): string[] {
  return source.split(/\r?\n/);
}

function lineText(source: string, line: number): string {
  if (line <= 0) return "";
  return splitLines(source)[line - 1] ?? "";
}

function firstNonWsCol(text: string): number {
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c !== 32 && c !== 9 && c !== 13) return i + 1;
  }
  return 1;
}

function enrichDiagnosticLines(lines: string[], d: Diagnostic): Diagnostic {
  const text = d.line <= 0 ? "" : (lines[d.line - 1] ?? "");
  const col = d.col > 1 ? d.col : firstNonWsCol(text);
  const endCol = Math.max(col, text.trimEnd().length + 1);
  const next: Diagnostic = {
    ...d,
    severity: d.severity ?? d.status,
    col,
    span: d.span ?? {
      startLine: Math.max(d.line, 1),
      startCol: col,
      endLine: Math.max(d.line, 1),
      endCol,
    },
  };
  if (d.fix) next.fix = d.fix;
  return next;
}

export function enrichDiagnostic(source: string, d: Diagnostic): Diagnostic {
  return enrichDiagnosticLines(splitLines(source), d);
}

export function enrichDiagnostics(source: string, diagnostics: Diagnostic[]): Diagnostic[] {
  const lines = splitLines(source);
  return diagnostics.map((d) => enrichDiagnosticLines(lines, d));
}

export function formatDiagnosticPretty(source: string, d: Diagnostic, file = "<source>"): string {
  const enriched = enrichDiagnostic(source, d);
  const locLine = Math.max(enriched.line, 1);
  const text = lineText(source, locLine);
  const col = Math.max(enriched.col, 1);
  const caretLen = Math.max(1, (enriched.span?.endCol ?? col + 1) - col);
  const header = `${file}:${locLine}:${col}: ${enriched.severity}[${enriched.code}]: ${enriched.message}`;
  const gutter = String(locLine);
  const pad = " ".repeat(gutter.length);
  const caret = `${" ".repeat(Math.max(col - 1, 0))}${"^".repeat(caretLen)}`;
  const lines = [
    header,
    `${pad} |`,
    `${gutter} | ${text}`,
    `${pad} | ${caret}`,
  ];
  if (enriched.fix_hint) lines.push(`${pad} = hint: ${enriched.fix_hint}`);
  return lines.join("\n");
}

export interface SarifInput {
  file: string;
  diagnostics: Diagnostic[];
}

export function toSarif(results: SarifInput[]): string {
  const rules = new Map<string, { id: string; shortDescription: { text: string } }>();
  const sarifResults: unknown[] = [];
  for (const fileResult of results) {
    for (const raw of fileResult.diagnostics) {
      if (raw.status === "ok" || raw.code === "OK") continue;
      const d = raw;
      if (!rules.has(d.code)) {
        rules.set(d.code, { id: d.code, shortDescription: { text: d.code } });
      }
      const level = d.severity === "warning" ? "warning" : d.severity === "ok" ? "note" : "error";
      sarifResults.push({
        ruleId: d.code,
        level,
        message: { text: d.message },
        locations: [
          {
            physicalLocation: {
              artifactLocation: { uri: fileResult.file },
              region: {
                startLine: Math.max(d.line, 1),
                startColumn: Math.max(d.col || 1, 1),
                endLine: d.span?.endLine ?? Math.max(d.line, 1),
                endColumn: d.span?.endCol ?? Math.max((d.col || 1) + 1, 2),
              },
            },
          },
        ],
        properties: {
          fn: d.fn,
          instr: d.instr,
          fix_hint: d.fix_hint,
        },
      });
    }
  }
  const doc = {
    $schema: "https://json.schemastore.org/sarif-2.1.0.json",
    version: "2.1.0",
    runs: [
      {
        tool: {
          driver: {
            name: "verlo",
            version: "0.1.0",
            informationUri: "https://verlo.local/spec",
            rules: [...rules.values()],
          },
        },
        results: sarifResults,
      },
    ],
  };
  return JSON.stringify(doc, null, 2);
}
