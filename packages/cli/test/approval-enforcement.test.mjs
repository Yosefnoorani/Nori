import { deriveApprovalView, diffApprovalViews, parse } from "@verlo/core";
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { startServer } from "../dist/host.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const cli = resolve(root, "packages/cli/dist/main.js");
const base = readFileSync(join(root, "examples/approval-view/app.verlo"), "utf8");
const expanded = readFileSync(join(root, "examples/approval-view/app-expanded.verlo"), "utf8");

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "verlo-approval-"));
  mkdirSync(join(dir, ".git"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const write = (rel, content) => {
    const p = join(dir, rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, content);
    return p;
  };
  const run = (args, extraEnv = {}) => {
    const env = { ...process.env, ...extraEnv };
    if (!("VERLO_REQUIRE_APPROVED" in extraEnv)) delete env.VERLO_REQUIRE_APPROVED;
    return spawnSync(process.execPath, [cli, ...args], { cwd: dir, encoding: "utf8", env, timeout: 5000 });
  };
  return { dir, write, run };
}

function fails(r, pattern) {
  assert.notEqual(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout + r.stderr, pattern);
}

test("missing approval warns locally and fails in required and project modes", (t) => {
  const { write, run } = fixture(t);
  write("app.verlo", expanded);

  const local = run(["check", "app.verlo"]);
  assert.equal(local.status, 0);
  assert.match(local.stdout, /^ok  app.verlo/m);
  assert.match(local.stderr, /warning\[W901_NO_APPROVAL\]/);

  const json = run(["check", "app.verlo", "--json"]);
  assert.equal(json.status, 0);
  assert.ok(JSON.parse(json.stdout).diagnostics.some((d) => d.code === "W901_NO_APPROVAL" && d.status === "warning"));

  const sarif = run(["check", "app.verlo", "--format", "sarif"]);
  assert.match(sarif.stdout, /W901_NO_APPROVAL/);

  for (const args of [["check", "app.verlo", "--require-approved"], ["check", "--project", "."]]) {
    fails(run(args), /E901_APPROVAL_REQUIRED/);
  }
  fails(run(["check", "app.verlo"], { VERLO_REQUIRE_APPROVED: "1" }), /E901_APPROVAL_REQUIRED/);
  fails(run(["check", "app.verlo", "--require-approved", "--no-approval"]), /cannot be combined/);
  fails(run(["check", "app.verlo", "--approved"]), /--approved requires a path/);
  fails(run(["check", "app.verlo", "--approved", "missing.approved"]), /Approval lockfile not found/);

  const skipped = run(["check", "app.verlo", "--no-approval"]);
  assert.equal(skipped.status, 0);
  assert.match(skipped.stderr, /W901_APPROVAL_SKIPPED/);

  assert.match(run(["review", "app.verlo"]).stderr, /has not been approved/);
});

test("project approval covers nested files and rejects new or deleted approvals", (t) => {
  const { dir, write, run } = fixture(t);
  write("src/app.verlo", base);
  write("main.verlo", base.replace("mod billing_service", "mod main_service"));
  assert.equal(run(["review", "--approve", ".", "--json"]).status, 0);
  assert.equal(run(["check", "--project", "."]).status, 0);
  assert.equal(run(["check", "src/app.verlo", "--require-approved"]).status, 0);

  write("src/app.verlo", expanded);
  fails(run(["check", "src/app.verlo"]), /E900_EXCEEDS_APPROVED_VIEW/);
  fails(run(["check", "--project", "."]), /E900_EXCEEDS_APPROVED_VIEW/);

  const review = JSON.parse(run(["review", "src/app.verlo", "--json"]).stdout);
  assert.equal(review.diff.exceeds, true);
  assert.equal(run(["review", "--approve", "src/app.verlo", "--json"]).status, 0);
  assert.equal(existsSync(join(dir, "src/verlo.approved")), false);
  const lock = JSON.parse(readFileSync(join(dir, "verlo.approved"), "utf8"));
  assert.deepEqual(Object.keys(lock.modules).sort(), ["main.verlo", "src/app.verlo"]);
  assert.equal(run(["check", "--project", "."]).status, 0);

  write("other.verlo", base.replace("mod billing_service", "mod other_service"));
  fails(run(["check", "other.verlo"]), /E901_APPROVAL_REQUIRED/);
  fails(run(["check", "--project", "."]), /E901_APPROVAL_REQUIRED/);
  unlinkSync(join(dir, "other.verlo"));

  unlinkSync(join(dir, "verlo.approved"));
  fails(run(["check", "--project", "."]), /E901_APPROVAL_REQUIRED/);
});

test("directory approval of a subdirectory preserves approvals elsewhere", (t) => {
  const { dir, write, run } = fixture(t);
  write("a/app.verlo", base);
  write("b/app.verlo", base);
  assert.equal(run(["review", "--approve", ".", "--json"]).status, 0);
  write("a/app.verlo", expanded);
  assert.equal(run(["review", "--approve", "a", "--json"]).status, 0);
  const lock = JSON.parse(readFileSync(join(dir, "verlo.approved"), "utf8"));
  assert.deepEqual(Object.keys(lock.modules).sort(), ["a/app.verlo", "b/app.verlo"]);
  assert.equal(run(["check", "--project", "."]).status, 0);
});

test("invalid programs cannot be approved and invalid lockfiles fail closed", (t) => {
  const { dir, write, run } = fixture(t);
  const app = write("app.verlo", base);
  assert.equal(run(["review", "--approve", "app.verlo", "--json"]).status, 0);
  const lockPath = join(dir, "verlo.approved");
  const before = readFileSync(lockPath, "utf8");

  copyFileSync(join(root, "examples/saas-tenant-api/broken/01-cross-tenant-leak.verlo"), app);
  fails(run(["review", "--approve", "app.verlo"]), /Cannot approve/);
  assert.equal(readFileSync(lockPath, "utf8"), before);
  const preview = run(["review", "app.verlo"]);
  assert.match(preview.stderr, /fails verification/);

  write("app.verlo", base);
  for (const content of ["{}", "not json", '{"version":1,"format":"verlo-approval-view","modules":{"app.verlo":{}}}']) {
    write("verlo.approved", content);
    fails(run(["check", "app.verlo"]), /Invalid approval lockfile/);
    fails(run(["review", "--approve", "app.verlo"]), /Invalid approval lockfile/);
    assert.equal(readFileSync(lockPath, "utf8"), content);
  }
});

test("build, run, and serve enforce the approved view", async (t) => {
  const { dir, write, run } = fixture(t);
  write("app.verlo", base);
  fails(run(["build", "app.verlo", "-o", "strict.vrb", "--require-approved"]), /E901_APPROVAL_REQUIRED/);
  fails(run(["run", "app.verlo", "--fn", "summarize_invoice", "--require-approved"]), /E901_APPROVAL_REQUIRED/);

  assert.equal(run(["review", "--approve", "app.verlo", "--json"]).status, 0);
  assert.equal(run(["build", "app.verlo", "-o", "base.vrb", "--require-approved"]).status, 0);
  assert.equal(run(["run", "app.verlo", "--fn", "summarize_invoice", "--require-approved"]).status, 0);

  write("app.verlo", expanded);
  fails(run(["build", "app.verlo", "-o", "expanded.vrb"]), /E900_EXCEEDS_APPROVED_VIEW/);
  assert.equal(existsSync(join(dir, "expanded.vrb")), false);
  fails(run(["run", "app.verlo", "--fn", "summarize_invoice", "--db", "run.db"]), /E900_EXCEEDS_APPROVED_VIEW/);
  fails(run(["serve", "app.verlo", "--port", "0", "--db", "serve.db"]), /E900_EXCEEDS_APPROVED_VIEW/);
  await assert.rejects(
    startServer({ file: join(dir, "app.verlo"), port: 0, dbPath: join(dir, "direct.db") }),
    /refusing to serve .*E900_EXCEEDS_APPROVED_VIEW/,
  );
  assert.equal(existsSync(join(dir, "serve.db")), false);
});

test("route changes include handler, capabilities, effects, tables, and AI budgets", (t) => {
  const { write, run } = fixture(t);
  write("app.verlo", base);
  assert.equal(run(["review", "--approve", "app.verlo", "--json"]).status, 0);

  write("app.verlo", base.replace("handler list_invoices_handler", "handler summarize_invoice"));
  const swapped = run(["check", "app.verlo"]);
  assert.equal(swapped.status, 1, swapped.stdout + swapped.stderr);
  for (const text of [
    "E900_EXCEEDS_APPROVED_VIEW",
    "route GET /invoices handler changed from 'list_invoices_handler' to 'summarize_invoice'",
    "route GET /invoices gained effect 'net'",
    "route GET /invoices gained capability 'LlmCap<0.02, 3000>'",
    "route GET /invoices max AI cost rose from $0 to $0.02",
  ]) assert.ok(swapped.stdout.includes(text), text + String.fromCharCode(10) + swapped.stdout);

  write("app.verlo", base.replace(/route summarize_route [{][^}]+[}]/, "").replace("LlmCap<0.02, 3000>", "LlmCap<0.01, 1000>"));
  const narrowed = run(["check", "app.verlo", "--require-approved"]);
  assert.equal(narrowed.status, 0, narrowed.stdout + narrowed.stderr);
});

test("same route handler gaining transitive table access requires approval", () => {
  const saas = readFileSync(join(root, "examples/saas-tenant-api/app.verlo"), "utf8");
  const derive = (s) => {
    const p = parse(s);
    assert.ok(p.ast, JSON.stringify(p.diagnostics));
    return deriveApprovalView(p.ast);
  };
  const approved = derive(saas);
  for (const call of ["call list_invoices_handler", "async.spawn list_invoices_handler", "policy.retry list_invoices_handler"]) {
    const changed = saas.replace("%0 = db.query list_projects", "%0 = db.query list_projects" + String.fromCharCode(10) + "  %1 = " + call);
    const diff = diffApprovalViews(approved, derive(changed));
    assert.equal(diff.exceeds, true);
    const messages = diff.widening.map((w) => w.message);
    assert.ok(messages.includes("route GET /projects gained table 'invoices'"), messages.join(String.fromCharCode(10)));
    assert.ok(messages.includes("route GET /projects gained capability 'Table<invoices>'"), messages.join(String.fromCharCode(10)));
    assert.ok(messages.includes("route GET /projects gained table access 'invoices:read'"), messages.join(String.fromCharCode(10)));
  }

  const writeSameTable = saas.replace(
    "%0 = db.query list_projects",
    "%0 = db.query list_projects" + String.fromCharCode(10) + '  %1 = db.query insert_project "p2" "name"',
  );
  const diff = diffApprovalViews(approved, derive(writeSameTable));
  assert.ok(diff.widening.some((w) => w.message === "route GET /projects gained table access 'projects:write'"),
    JSON.stringify(diff.widening));
});

test("legacy approval lockfiles still detect changed route handlers and capabilities", (t) => {
  const { dir, write, run } = fixture(t);
  write("app.verlo", base);
  assert.equal(run(["review", "--approve", "app.verlo", "--json"]).status, 0);
  const p = join(dir, "verlo.approved");
  const lock = JSON.parse(readFileSync(p, "utf8"));
  for (const r of lock.modules["app.verlo"].routes) {
    delete r.capabilities;
    delete r.tableAccess;
    delete r.secrets;
    delete r.logs;
  }
  writeFileSync(p, JSON.stringify(lock));
  assert.equal(run(["check", "app.verlo", "--require-approved"]).status, 0);
  write("app.verlo", base.replace("handler list_invoices_handler", "handler summarize_invoice"));
  fails(run(["check", "app.verlo"]), /E900_EXCEEDS_APPROVED_VIEW/);
});

test("SaaS example: documented approval, expansion, and repair flows", (t) => {
  const { dir, write, run } = fixture(t);
  const src = join(root, "examples/saas-tenant-api");
  const readme = readFileSync(join(src, "README.md"), "utf8");
  const app = join(src, "app.verlo");

  const approval = run(["check", app, "--require-approved"]);
  assert.equal(approval.status, 0, approval.stdout + approval.stderr);

  const expandCmd = ["check", "examples/saas-tenant-api/app-expanded.verlo", "--approved", "examples/saas-tenant-api/verlo.approved"];
  const env = { ...process.env };
  delete env.VERLO_REQUIRE_APPROVED;
  for (const args of [expandCmd, ["review", "examples/saas-tenant-api/app.verlo"]]) {
    const r = spawnSync(process.execPath, [cli, ...args], { cwd: root, encoding: "utf8", env });
    assert.equal(r.status, args[0] === "check" ? 1 : 0, r.stdout + r.stderr);
    assert.ok(readme.includes(r.stdout.trimEnd()), "README is missing real output for " + args.join(" ") + String.fromCharCode(10) + r.stdout);
  }

  for (const name of ["01-cross-tenant-leak", "02-dropped-capability", "04-ai-without-budget"]) {
    const copied = write(name + ".verlo", readFileSync(join(src, "broken", name + ".verlo"), "utf8"));
    const fixed = run(["fix", copied, "--write"]);
    assert.equal(fixed.status, 0, fixed.stdout + fixed.stderr);
    assert.equal(readFileSync(copied, "utf8"), readFileSync(app, "utf8"));
  }

  write("copy/app.verlo", readFileSync(app, "utf8"));
  assert.equal(run(["review", "--approve", "copy/app.verlo", "--json"]).status, 0);
  copyFileSync(join(src, "app-expanded.verlo"), join(dir, "copy/app.verlo"));
  fails(run(["check", "copy/app.verlo", "--require-approved"]), /E900_EXCEEDS_APPROVED_VIEW/);
  assert.equal(run(["review", "--approve", "copy/app.verlo", "--json"]).status, 0);
  assert.equal(run(["check", "copy/app.verlo", "--require-approved"]).status, 0);
});
