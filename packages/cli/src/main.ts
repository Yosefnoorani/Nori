#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  applyFixes,
  checkCompatModules,
  checkSource,
  compileSource,
  createCache,
  decodeNrb,
  formatValue,
  hexDump,
  humanView,
  parse,
  runModule,
  runSim,
} from "@nori/core";
import { SqliteRuntimeHost, startServer } from "./host.js";

function usage(): never {
  console.error(`nori <command> [args]

Commands:
  check <file.nori> [--json]
  build <file.nori> [-o out.nrb]
  run <file.nori> [--fn name] [--db path] [--tenant id] [--idempotency-key key]
  serve <file.nori> [--port 3000] [--db ./nori.db]
  sim <file.nori>
  view <file.nori>
  bench
  compat <old.nori> <new.nori>
`);
  process.exit(2);
}

function read(path: string): string {
  return readFileSync(resolve(path), "utf8");
}

async function main(argv: string[]): Promise<void> {
  const cmd = argv[0];
  if (!cmd) usage();

  if (cmd === "check") {
    const json = argv.includes("--json");
    const file = argv.find((a) => !a.startsWith("-") && a !== "check");
    if (!file) usage();
    const result = checkSource(read(file));
    if (json) {
      process.stdout.write(JSON.stringify(result, null, 2) + "\n");
    } else if (result.status === "ok") {
      console.log(`ok  ${file}`);
    } else {
      for (const d of result.diagnostics) {
        console.log(`${d.code}  ${file}:${d.line}  ${d.message}`);
        if (d.fix_hint) console.log(`  hint: ${d.fix_hint}`);
      }
    }
    process.exit(result.status === "ok" ? 0 : 1);
  }

  if (cmd === "build") {
    const file = argv[1];
    if (!file) usage();
    const outFlag = argv.indexOf("-o");
    const out = outFlag >= 0 ? argv[outFlag + 1] : file.replace(/\.nori$/, ".nrb");
    if (!out) usage();
    const compiled = compileSource(read(file));
    if (!compiled.nrb) {
      console.error(JSON.stringify(compiled.check, null, 2));
      process.exit(1);
    }
    writeFileSync(out, compiled.nrb);
    const wasmOut = out.replace(/\.nrb$/, ".wasm");
    if (compiled.wasm) writeFileSync(wasmOut, compiled.wasm.bytes);
    console.log(`built ${out} (${compiled.nrb.length} bytes)`);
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
    const parsed = parse(read(file));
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
    const dbPath = dbFlag >= 0 ? argv[dbFlag + 1] : "./nori.db";
    if (!dbPath) usage();
    const handle = await startServer({ file, port, dbPath });
    console.log(`serving ${file} on http://${handle.host}:${handle.port} db=${handle.dbPath}`);
    return;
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
    const ast = decodeNrb(readFileSync(resolve(file)));
    console.log(JSON.stringify(ast, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2));
    return;
  }

  if (cmd === "hex") {
    const file = argv[1];
    if (!file) usage();
    const compiled = compileSource(read(file));
    if (!compiled.nrb) process.exit(1);
    console.log(hexDump(compiled.nrb));
    return;
  }

  if (cmd === "fix") {
    const file = argv[1];
    if (!file) usage();
    const src = read(file);
    const result = checkSource(src);
    process.stdout.write(applyFixes(src, result.diagnostics));
    return;
  }

  usage();
}

main(process.argv.slice(2)).catch((err) => {
  console.error(err);
  process.exit(1);
});

void createCache;
