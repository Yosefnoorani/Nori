import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, relative, resolve } from "node:path";
import {
  checkAgainstApprovedView,
  diag,
  formatDiagnosticPretty,
  parse,
  type ApprovalLockfile,
  type ApprovalView,
  type Diagnostic,
} from "@verlo/core";

export interface ApprovalOptions {
  explicit?: string;
  require?: boolean;
  skip?: boolean;
}

export interface FileApproval {
  lockPath: string | null;
  lock: ApprovalLockfile | null;
  view: ApprovalView | null;
  key: string | null;
  diagnostics: Diagnostic[];
}

export function relPath(from: string, to: string): string {
  return relative(from, to).split("\\").join("/");
}

function present(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return existsSync(path);
  }
}

/** Find the nearest lockfile, stopping at the repository root. */
export function discoverLockfile(startDir: string): string | null {
  let dir = resolve(startDir);
  while (true) {
    const candidate = resolve(dir, "verlo.approved");
    if (present(candidate)) return candidate;
    if (present(resolve(dir, ".git"))) return null;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

export function loadLockfile(path: string): ApprovalLockfile | null {
  if (!present(path)) return null;
  let raw: ApprovalLockfile;
  try {
    raw = JSON.parse(readFileSync(path, "utf8")) as ApprovalLockfile;
  } catch (err) {
    throw new Error(`Invalid approval lockfile ${path}: ${err instanceof Error ? err.message : String(err)}`);
  }
  const invalid = () => new Error(`Invalid approval lockfile ${path}: expected a verlo-approval-view file`);
  if (!raw || typeof raw !== "object" || raw.version !== 1 || raw.format !== "verlo-approval-view" ||
      !raw.modules || typeof raw.modules !== "object" || Array.isArray(raw.modules)) {
    throw invalid();
  }
  for (const view of Object.values(raw.modules)) {
    if (!view || typeof view !== "object" || typeof view.module !== "string") throw invalid();
    for (const k of ["routes", "tables", "outboundDomains", "aiBudgets", "effects", "capabilities", "secrets", "logs"] as const) {
      if (!Array.isArray(view[k])) throw invalid();
    }
  }
  return raw;
}

/**
 * Match by path relative to the lockfile. An explicitly supplied lockfile may also
 * compare a differently named copy of the same module, which is useful for demos.
 */
export function findApprovedEntry(
  lock: ApprovalLockfile,
  lockPath: string,
  fileAbs: string,
  modName: string,
  explicit = false,
): { key: string; view: ApprovalView } | null {
  const key = relPath(dirname(lockPath), fileAbs);
  if (Object.hasOwn(lock.modules, key)) return { key, view: lock.modules[key]! };

  const entries = Object.entries(lock.modules);
  if (explicit) {
    const matches = entries.filter(([, v]) => v.module === modName);
    if (matches.length === 1) return { key: matches[0]![0], view: matches[0]![1] };
    if (entries.length === 1) {
      const [onlyKey, only] = entries[0]!;
      if (basename(onlyKey) === basename(fileAbs)) return { key: onlyKey, view: only };
    }
  }
  return null;
}

export function collectVerloFiles(target: string): { baseDir: string; isDir: boolean; files: Array<{ abs: string; rel: string }> } {
  const absTarget = resolve(target);
  const st = statSync(absTarget);
  if (!st.isDirectory()) {
    return {
      baseDir: dirname(absTarget),
      isDir: false,
      files: [{ abs: absTarget, rel: basename(absTarget) }],
    };
  }
  const files: Array<{ abs: string; rel: string }> = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === ".git" || entry.name === "dist") continue;
      const full = resolve(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith(".verlo")) {
        files.push({ abs: full, rel: relPath(absTarget, full) });
      }
    }
  };
  walk(absTarget);
  files.sort((a, b) => a.rel.localeCompare(b.rel));
  return { baseDir: absTarget, isDir: true, files };
}

export function flagValue(argv: string[], flag: string): string | undefined {
  const i = argv.indexOf(flag);
  if (i < 0) {
    const inline = argv.find((a) => a.startsWith(flag + "="));
    if (inline === undefined) return undefined;
    const value = inline.slice(flag.length + 1);
    if (!value) throw new Error(`${flag} requires a path`);
    return value;
  }
  const value = argv[i + 1];
  if (!value || value.startsWith("--")) throw new Error(`${flag} requires a path`);
  return value;
}

export function approvalOptions(argv: string[]): ApprovalOptions {
  const env = process.env["VERLO_REQUIRE_APPROVED"];
  const envRequire = env === "1" || env === "true";
  const require = argv.includes("--require-approved") || argv.includes("--project") || envRequire;
  const skip = argv.includes("--no-approval");
  if (require && skip) {
    throw new Error("--no-approval cannot be combined with --require-approved, --project, or VERLO_REQUIRE_APPROVED=1");
  }
  const explicit = flagValue(argv, "--approved");
  if (explicit && skip) throw new Error("--no-approval cannot be combined with --approved");
  if (explicit && !present(resolve(explicit))) {
    throw new Error('Approval lockfile not found: ' + explicit);
  }
  return { require, skip, ...(explicit ? { explicit: resolve(explicit) } : {}) };
}

function approvalDiag(status: "error" | "warning", code: string, message: string): Diagnostic {
  return diag({
    status,
    fn: null,
    instr: null,
    code,
    message,
    fix_hint: "Review the program with 'verlo review <file|dir>', then have a human approve it with 'verlo review --approve <file|dir>'. Use 'verlo check --project <dir>' in CI.",
    line: 1,
    col: 1,
  });
}

export function inspectApproval(file: string, source: string, options: ApprovalOptions = {}): FileApproval {
  const abs = resolve(file);
  if (options.skip) {
    return {
      lockPath: null, lock: null, view: null, key: null,
      diagnostics: [approvalDiag("warning", "W901_APPROVAL_SKIPPED",
        `approval check skipped for ${file} because --no-approval was used`)],
    };
  }
  const lockPath = options.explicit ?? discoverLockfile(dirname(abs));
  const lock = lockPath ? loadLockfile(lockPath) : null;
  const parsed = parse(source);

  if (!lock || !lockPath) {
    const required = Boolean(options.require || options.explicit);
    return {
      lockPath, lock: null, view: null, key: null,
      diagnostics: [approvalDiag(
        required ? "error" : "warning",
        required ? "E901_APPROVAL_REQUIRED" : "W901_NO_APPROVAL",
        required
          ? `approval required for ${file}: no verlo.approved found`
          : `no verlo.approved found for ${file}; its capabilities have not been approved by a human`,
      )],
    };
  }

  if (!parsed.ast) return { lockPath, lock, view: null, key: null, diagnostics: [] };
  const found = findApprovedEntry(lock, lockPath, abs, parsed.ast.name, Boolean(options.explicit));
  if (!found) {
    // A project lockfile is a closed list: a newly added module is not approved.
    return {
      lockPath, lock, view: null, key: null,
      diagnostics: [approvalDiag("error", "E901_APPROVAL_REQUIRED",
        `no approved view for ${file} (module '${parsed.ast.name}') in ${relPath(process.cwd(), lockPath) || lockPath}`)],
    };
  }
  const { diagnostics } = checkAgainstApprovedView(parsed.ast, found.view);
  return { lockPath, lock, view: found.view, key: found.key, diagnostics };
}

export function printApprovalDiagnostic(source: string, d: Diagnostic, file: string): void {
  if (d.status === "warning") {
    console.error(`${file}: warning[${d.code}]: ${d.message}. ${d.fix_hint}`);
  } else {
    console.log(formatDiagnosticPretty(source, d, file));
    console.log("");
  }
}

/** Enforce approval before building, running, or serving a file. */
export function runtimeApproval(file: string, source: string, options: ApprovalOptions = {}): Diagnostic[] {
  const result = inspectApproval(file, source, options);
  return result.diagnostics;
}

export function enforceRuntimeApproval(file: string, source: string, argv: string[]): void {
  const diagnostics = runtimeApproval(file, source, approvalOptions(argv));
  for (const d of diagnostics) {
    if (d.status === "warning") printApprovalDiagnostic(source, d, file);
    else {
      console.error(formatDiagnosticPretty(source, d, file));
    }
  }
  if (diagnostics.some((d) => d.status === "error")) process.exit(1);
}
