#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, relative, resolve } from "node:path";
import {
  applyFixes,
  checkAgainstApprovedView,
  checkCompatModules,
  checkSource,
  compileSource,
  createCache,
  decodeVrb,
  deriveApprovalView,
  diffApprovalViews,
  explainDiagnostic,
  formatApprovalView,
  formatExplanation,
  listDiagnosticCodes,
  formatDiagnosticPretty,
  formatSource,
  formatValue,
  hexDump,
  humanView,
  parse,
  runModule,
  runSim,
  toSarif,
  type ApprovalLockfile,
  type ApprovalView,
  type Diagnostic,
} from "@verlo/core";
import { SqliteRuntimeHost, startServer } from "./host.js";
import { startLspServer } from "./lsp.js";

function usage(): never {
  console.error(`verlo <command> [args]

Commands:
  check <file.verlo...> [--json] [--format sarif] [--approved <file>] [--no-approval]
  review <file|dir> [--json] [--approve] [--lockfile <file>]
      Parse and verify one or more Verlo files.
      Default output is human-readable diagnostics with file:line:col and carets.
      --json emits the structured CheckResult.
      --format sarif emits SARIF 2.1.0 JSON.

  fix <file.verlo> [--write] [--json]
      Apply safe machine-applicable fixes.
      Prints patched source unless --write updates the file in place.
      --json reports { source, applied, diagnostics, before, after }.
      Exits non-zero if errors remain after fixing.

  fmt <file.verlo...> [--check] [--write]
      Canonically format Verlo files.
      Default prints formatted source.
      --check exits non-zero if any file differs from canonical format.
      --write updates files in place.

  build <file.verlo> [-o out.vrb]
  run <file.verlo> [--fn name] [--db path] [--tenant id] [--idempotency-key key]
  serve <file.verlo> [--port 3000] [--db ./verlo.db] [--live-http]
  journal list --db <path> [--tenant id]
  journal inspect --db <path> --key <key> --tenant <tenant>
  sim <file.verlo>
  view <file.verlo>
  bench
  compat <old.verlo> <new.verlo>
  decode <file.vrb>
  hex <file.verlo>
  explain <CODE|--list> [--json]
  lsp
`);
  process.exit(2);
}

function read(path: string): string {
  return readFileSync(resolve(path), "utf8");
}

function filesFrom(argv: string[], cmd: string): string[] {
  return argv.filter((a) => a !== cmd && !a.startsWith("-") && a !== "sarif");
}


function collectVerloFiles(target: string): { baseDir: string; isDir: boolean; files: Array<{ abs: string; rel: string }> } {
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
        files.push({ abs: full, rel: relative(absTarget, full).split("\\").join("/") });
      }
    }
  };
  walk(absTarget);
  files.sort((a, b) => a.rel.localeCompare(b.rel));
  return { baseDir: absTarget, isDir: true, files };
}

function loadLockfile(path: string): ApprovalLockfile | null {
  if (!existsSync(path)) return null;
  const raw = JSON.parse(readFileSync(path, "utf8")) as ApprovalLockfile;
  if (!raw || raw.format !== "verlo-approval-view" || !raw.modules) return null;
  return raw;
}

function findApprovedView(lock: ApprovalLockfile, fileAbs: string, modName: string): ApprovalView | null {
  const base = basename(fileAbs);
  if (lock.modules[base]) return lock.modules[base]!;
  for (const [key, view] of Object.entries(lock.modules)) {
    if (key.endsWith("/" + base) || view.module === modName) return view;
  }
  return null;
}

function errorCount(diagnostics: Diagnostic[]): number {
  return diagnostics.filter((d) => d.status === "error").length;
}

async function main(argv: string[]): Promise<void> {
  const cmd = argv[0];
  if (!cmd || cmd === "--help" || cmd === "-h" || cmd === "help") usage();

  if (cmd === "check") {
    const json = argv.includes("--json");
    const noApproval = argv.includes("--no-approval");
    const formatFlag = argv.indexOf("--format");
    const format = formatFlag >= 0 ? argv[formatFlag + 1] : undefined;
    const approvedFlag = argv.indexOf("--approved");
    const explicitApproved = approvedFlag >= 0 ? argv[approvedFlag + 1] : undefined;
    if (explicitApproved && !existsSync(resolve(explicitApproved))) {
      console.error(`Approval lockfile not found: ${explicitApproved}`);
      process.exit(1);
    }
    const skipVals = new Set([format, explicitApproved].filter(Boolean));
    const files = filesFrom(argv, "check").filter((f) => !skipVals.has(f));
    if (!files.length) usage();
    const reports = files.map((file) => {
      const source = read(file);
      const result = checkSource(source);
      if (!noApproval) {
        const absFile = resolve(file);
        const lockPath = explicitApproved ? resolve(explicitApproved) : resolve(dirname(absFile), "verlo.approved");
        const lock = loadLockfile(lockPath);
        if (lock) {
          const parsed = parse(source);
          if (parsed.ast) {
            const approvedView = findApprovedView(lock, absFile, parsed.ast.name);
            if (approvedView) {
              const { diagnostics } = checkAgainstApprovedView(parsed.ast, approvedView);
              if (diagnostics.length > 0) {
                const kept = result.diagnostics.filter((d) => d.status !== "ok");
                result.diagnostics = [...kept, ...diagnostics];
                result.status = "error";
              }
            }
          }
        }
      }
      return { file, source, result };
    });
    const failed = reports.some((r) => r.result.status !== "ok");
    if (format === "sarif") {
      process.stdout.write(toSarif(reports.map((r) => ({ file: r.file, diagnostics: r.result.diagnostics }))) + "\n");
    } else if (json) {
      const payload = reports.length === 1 ? reports[0]!.result : reports.map((r) => ({ file: r.file, ...r.result }));
      process.stdout.write(JSON.stringify(payload, null, 2) + "\n");
    } else {
      for (const r of reports) {
        if (r.result.status === "ok") {
          console.log(`ok  ${r.file}`);
          continue;
        }
        for (const d of r.result.diagnostics) {
          if (d.status === "ok") continue;
          console.log(formatDiagnosticPretty(r.source, d, r.file));
          console.log("");
        }
      }
    }
    process.exit(failed ? 1 : 0);
  }

  if (cmd === "fix") {
    const file = argv.find((a) => a !== "fix" && !a.startsWith("-"));
    if (!file) usage();
    const src = read(file);
    const before = checkSource(src);
    const fixed = applyFixes(src, before.diagnostics);
    const afterErrors = errorCount(fixed.diagnostics);
    if (argv.includes("--write")) writeFileSync(resolve(file), fixed.source);
    if (argv.includes("--json")) {
      process.stdout.write(JSON.stringify({
        source: fixed.source,
        applied: fixed.applied,
        diagnostics: fixed.diagnostics,
        before: errorCount(before.diagnostics),
        after: afterErrors,
      }, null, 2) + "\n");
    } else {
      if (!argv.includes("--write")) process.stdout.write(fixed.source.endsWith("\n") ? fixed.source : fixed.source + "\n");
      console.error(`fixed ${file}: applied ${fixed.applied}, errors ${errorCount(before.diagnostics)} -> ${afterErrors}`);
    }
    process.exit(afterErrors ? 1 : 0);
  }

  if (cmd === "fmt") {
    const files = filesFrom(argv, "fmt");
    if (!files.length) usage();
    const check = argv.includes("--check");
    const write = argv.includes("--write");
    let dirty = false;
    for (const file of files) {
      const src = read(file);
      const formatted = formatSource(src);
      if (formatted !== src) dirty = true;
      if (check) {
        if (formatted !== src) console.error(`needs format  ${file}`);
        else console.log(`ok  ${file}`);
      } else if (write) {
        if (formatted !== src) writeFileSync(resolve(file), formatted);
        console.log(`formatted  ${file}`);
      } else {
        process.stdout.write(formatted);
      }
    }
    process.exit(check && dirty ? 1 : 0);
  }

  if (cmd === "build") {
    const file = argv[1];
    if (!file) usage();
    const outFlag = argv.indexOf("-o");
    const out = outFlag >= 0 ? argv[outFlag + 1] : file.replace(/\.verlo$/, ".vrb");
    if (!out) usage();
    const compiled = compileSource(read(file));
    if (!compiled.vrb) {
      console.error(JSON.stringify(compiled.check, null, 2));
      process.exit(1);
    }
    writeFileSync(out, compiled.vrb);
    const wasmOut = out.replace(/\.vrb$/, ".wasm");
    if (compiled.wasm) writeFileSync(wasmOut, compiled.wasm.bytes);
    console.log(`built ${out} (${compiled.vrb.length} bytes)`);
    for (const h of compiled.hashes) console.log(`  ${h.name}  sha256:${h.hash}`);
    if (compiled.wasm) console.log(`built ${wasmOut} (${compiled.wasm.bytes.length} bytes)`);
    if (compiled.check.status !== "ok") {
      console.error("warning: verifier reported errors; binary still written");
      process.exit(1);
    }
    return;
  }

  if (cmd === "run") {
    const file = argv[1];
    if (!file) usage();
    const fnFlag = argv.indexOf("--fn");
    const fn = fnFlag >= 0 ? argv[fnFlag + 1] : undefined;
    const dbFlag = argv.indexOf("--db");
    const dbPath = dbFlag >= 0 ? argv[dbFlag + 1] : undefined;
    const tenantFlag = argv.indexOf("--tenant");
    const tenant = tenantFlag >= 0 ? argv[tenantFlag + 1] : undefined;
    const idemFlag = argv.indexOf("--idempotency-key");
    const idempotencyKey = idemFlag >= 0 ? argv[idemFlag + 1] : undefined;
    const source = read(file);
    const checked = checkSource(source);
    if (checked.status !== "ok") {
      console.error(JSON.stringify(checked, null, 2));
      process.exit(1);
    }
    const parsed = parse(source);
    if (!parsed.ast) {
      console.error(JSON.stringify(parsed.diagnostics, null, 2));
      process.exit(1);
    }
    const store = dbPath ? new SqliteRuntimeHost(resolve(dbPath)) : null;
    const runOpts: Parameters<typeof runModule>[1] = {};
    if (fn) runOpts.fn = fn;
    if (tenant) runOpts.tenant = tenant;
    if (idempotencyKey) runOpts.idempotencyKey = idempotencyKey;
    if (store) {
      runOpts.host = store.hostState(parsed.ast, tenant ?? "default");
      runOpts.journal = store.journal;
      runOpts.preferWasm = false;
    }
    const result = await runModule(parsed.ast, runOpts);
    if (store) {
      store.flush(result.host);
      store.close();
    }
    if (!result.ok) {
      console.error(result.error);
      process.exit(1);
    }
    console.log(formatValue(result.value));
    if (result.replayed) console.error("replayed");
    if (result.usedWasm) console.error(`wasm ${result.wasmMs?.toFixed(3)}ms`);
    for (const line of result.logs) console.error(`log ${line}`);
    return;
  }

  if (cmd === "serve") {
    const file = argv[1];
    if (!file) usage();
    const portFlag = argv.indexOf("--port");
    const port = portFlag >= 0 ? Number(argv[portFlag + 1]) : 3000;
    const dbFlag = argv.indexOf("--db");
    const dbPath = dbFlag >= 0 ? argv[dbFlag + 1] : "./verlo.db";
    if (!dbPath) usage();
    const liveHttp = argv.includes("--live-http");
    const handle = await startServer({ file, port, dbPath, liveHttp });
    console.log(`serving ${file} on http://${handle.host}:${handle.port} db=${handle.dbPath}`);
    let shuttingDown = false;
    const shutdown = async (signal: string) => {
      if (shuttingDown) return;
      shuttingDown = true;
      console.error(`received ${signal}, shutting down`);
      try {
        await handle.close();
        process.exit(0);
      } catch (err) {
        console.error(err);
        process.exit(1);
      }
    };
    process.on("SIGINT", () => { void shutdown("SIGINT"); });
    process.on("SIGTERM", () => { void shutdown("SIGTERM"); });
    return;
  }

  if (cmd === "journal") {
    const sub = argv[1];
    const dbFlag = argv.indexOf("--db");
    const dbPath = dbFlag >= 0 ? argv[dbFlag + 1] : undefined;
    if (!dbPath) usage();
    const store = new SqliteRuntimeHost(resolve(dbPath));
    try {
      if (sub === "list") {
        const tenantFlag = argv.indexOf("--tenant");
        const tenant = tenantFlag >= 0 ? argv[tenantFlag + 1] : undefined;
        const rows = store.listJournal(tenant);
        process.stdout.write(JSON.stringify({ ok: true, runs: rows }, null, 2) + "\n");
        return;
      }
      if (sub === "inspect") {
        const keyFlag = argv.indexOf("--key");
        const tenantFlag = argv.indexOf("--tenant");
        const key = keyFlag >= 0 ? argv[keyFlag + 1] : undefined;
        const tenant = tenantFlag >= 0 ? argv[tenantFlag + 1] : undefined;
        if (!key || !tenant) usage();
        const inspected = store.inspectJournal(tenant, key);
        if (!inspected) {
          console.error("journal entry not found");
          process.exit(1);
        }
        process.stdout.write(JSON.stringify({ ok: true, journal: inspected }, null, 2) + "\n");
        return;
      }
      usage();
    } finally {
      store.close();
    }
  }

  if (cmd === "sim") {
    const file = argv[1];
    if (!file) usage();
    const parsed = parse(read(file));
    if (!parsed.ast) {
      console.error(JSON.stringify(parsed.diagnostics, null, 2));
      process.exit(1);
    }
    const report = runSim(parsed.ast);
    console.log(JSON.stringify(report, null, 2));
    process.exit(report.ok ? 0 : 1);
  }


  if (cmd === "review") {
    const json = argv.includes("--json");
    const approve = argv.includes("--approve");
    const lockFlag = argv.indexOf("--lockfile");
    const explicitLock = lockFlag >= 0 ? argv[lockFlag + 1] : undefined;
    const target = argv.find((a, i) => i > 0 && !a.startsWith("-") && a !== explicitLock);
    if (!target) usage();

    const collected = collectVerloFiles(target);
    if (collected.files.length === 0) {
      console.error(`No .verlo files found in ${target}`);
      process.exit(1);
    }

    const lockPath = explicitLock ? resolve(explicitLock) : resolve(collected.baseDir, "verlo.approved");
    const existingLock = loadLockfile(lockPath);

    const entries: Array<{
      file: string;
      view: ApprovalView;
      diff: ReturnType<typeof diffApprovalViews> | null;
    }> = [];

    for (const f of collected.files) {
      const src = readFileSync(f.abs, "utf8");
      const parsed = parse(src);
      if (!parsed.ast) {
        console.error(JSON.stringify(parsed.diagnostics, null, 2));
        process.exit(1);
      }
      const view = deriveApprovalView(parsed.ast);
      const prev = existingLock ? findApprovedView(existingLock, f.abs, parsed.ast.name) : null;
      const diff = prev ? diffApprovalViews(prev, view) : null;
      entries.push({ file: f.rel, view, diff });
    }

    if (approve) {
      const mergedModules: Record<string, ApprovalView> =
        !collected.isDir && existingLock ? { ...existingLock.modules } : {};
      for (const e of entries) {
        mergedModules[e.file] = e.view;
      }
      const lockfile: ApprovalLockfile = {
        version: 1,
        format: "verlo-approval-view",
        approvedAt: new Date().toISOString(),
        modules: mergedModules,
      };
      writeFileSync(lockPath, JSON.stringify(lockfile, null, 2) + "\n");
      if (json) {
        process.stdout.write(JSON.stringify({ approved: true, lockfile: lockPath, modules: entries.map((e) => e.file) }, null, 2) + "\n");
      } else {
        for (const e of entries) {
          console.log(formatApprovalView(e.view, e.diff));
          console.log("");
        }
        console.log(`Approved ${entries.length} module${entries.length === 1 ? "" : "s"} -> ${lockPath}`);
      }
      return;
    }

    if (json) {
      const payload =
        entries.length === 1
          ? { file: entries[0]!.file, view: entries[0]!.view, diff: entries[0]!.diff }
          : { lockfile: existingLock ? lockPath : null, modules: entries };
      process.stdout.write(JSON.stringify(payload, null, 2) + "\n");
    } else {
      for (let i = 0; i < entries.length; i++) {
        const e = entries[i]!;
        if (i > 0) console.log("");
        console.log(formatApprovalView(e.view, e.diff));
      }
    }
    return;
  }

  if (cmd === "view") {
    const file = argv[1];
    if (!file) usage();
    const parsed = parse(read(file));
    if (!parsed.ast) {
      console.error(JSON.stringify(parsed.diagnostics, null, 2));
      process.exit(1);
    }
    const view = humanView(parsed.ast);
    console.log(view.pseudocode);
    console.log("");
    console.log(view.auditText);
    return;
  }

  if (cmd === "bench") {
    const { spawnSync } = await import("node:child_process");
    const r = spawnSync(process.execPath, [resolve("benchmarks/run.mjs")], { stdio: "inherit" });
    process.exit(r.status ?? 1);
  }

  if (cmd === "compat") {
    const a = argv[1];
    const b = argv[2];
    if (!a || !b) usage();
    const pa = parse(read(a));
    const pb = parse(read(b));
    if (!pa.ast || !pb.ast) {
      console.error("parse failed");
      process.exit(1);
    }
    const diags = checkCompatModules(pa.ast, pb.ast);
    const result = { status: diags.length ? "error" : "ok", diagnostics: diags };
    console.log(JSON.stringify(result, null, 2));
    process.exit(diags.length ? 1 : 0);
  }

  if (cmd === "decode") {
    const file = argv[1];
    if (!file) usage();
    const ast = decodeVrb(readFileSync(resolve(file)));
    console.log(JSON.stringify(ast, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2));
    return;
  }

  if (cmd === "hex") {
    const file = argv[1];
    if (!file) usage();
    const compiled = compileSource(read(file));
    if (!compiled.vrb) process.exit(1);
    console.log(hexDump(compiled.vrb));
    return;
  }

  if (cmd === "explain") {
    const json = argv.includes("--json");
    if (argv.includes("--list")) {
      const codes = listDiagnosticCodes();
      console.log(json ? JSON.stringify({ codes }, null, 2) : codes.join("\n"));
      return;
    }
    const code = argv.find((a, i) => i > 0 && !a.startsWith("-"));
    if (!code) usage();
    const info = explainDiagnostic(code);
    if (!info) {
      console.error("Unknown diagnostic code: " + code + ". Run 'verlo explain --list' to see valid codes.");
      process.exit(1);
    }
    console.log(json ? JSON.stringify(info, null, 2) : formatExplanation(info));
    return;
  }

  if (cmd === "lsp") {
    startLspServer(process.stdin, process.stdout);
    await new Promise<void>((resolveDone) => { process.stdin.on("end", () => resolveDone()); });
    return;
  }
  usage();
}

main(process.argv.slice(2)).catch((err) => {
  console.error(err);
  process.exit(1);
});

void createCache;
