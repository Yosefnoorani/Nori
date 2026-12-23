export type DiagnosticStatus = "ok" | "error" | "warning";

export interface FixPatch {
  /** Inclusive 1-based start line to replace. */
  startLine: number;
  /** Inclusive 1-based end line to replace. */
  endLine: number;
  replacement: string;
}

export interface Diagnostic {
  status: DiagnosticStatus;
  fn: string | null;
  instr: number | null;
  code: string;
  message: string;
  fix_hint: string;
  line: number;
  fix?: FixPatch;
}

export interface CheckResult {
  status: "ok" | "error";
  diagnostics: Diagnostic[];
}

export function diag(
  partial: Omit<Diagnostic, "status"> & { status?: DiagnosticStatus },
): Diagnostic {
  const d: Diagnostic = {
    status: partial.status ?? "error",
    fn: partial.fn,
    instr: partial.instr,
    code: partial.code,
    message: partial.message,
    fix_hint: partial.fix_hint,
    line: partial.line,
  };
  if (partial.fix) d.fix = partial.fix;
  return d;
}

export function okResult(): CheckResult {
  return {
    status: "ok",
    diagnostics: [
      {
        status: "ok",
        fn: null,
        instr: null,
        code: "OK",
        message: "verification succeeded",
        fix_hint: "",
        line: 0,
      },
    ],
  };
}

export function failResult(diagnostics: Diagnostic[]): CheckResult {
  return { status: diagnostics.some((d) => d.status === "error") ? "error" : "ok", diagnostics };
}
