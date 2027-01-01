import {
  isSecretType,
  typeToString,
  type CapNode,
  type ConnectorNode,
  type FnNode,
  type Instr,
  type ModuleAst,
  type QueryNode,
  type RouteNode,
  type TableNode,
  type TypeNode,
} from "./ast.js";
import { diag, type Diagnostic } from "./diagnostics.js";
import { parse } from "./parser.js";

export interface TableAccessView {
  name: string;
  hasTenantColumn: boolean;
  operations: Array<"read" | "write">;
  tenantScoped: boolean;
  accessedBy: string[];
}

export interface OutboundDomainView {
  domain: string;
  connector: string | null;
  allowSecrets: boolean;
  usedBy: string[];
}

export interface AiBudgetView {
  fn: string;
  schema: string;
  maxCostUsd: number;
  timeoutMs: number;
}

export interface SecretHandlingView {
  fn: string;
  params: string[];
  declassified: boolean;
  canLeaveViaNetwork: boolean;
}

export interface RouteView {
  name: string;
  method: string;
  path: string;
  handler: string;
  effects: string[];
  tables: string[];
  outboundDomains: string[];
  maxAiCostUsd: number;
  maxAiTimeoutMs: number;
  /** Transitive capabilities reachable from the handler. Optional for legacy lockfiles. */
  capabilities?: string[];
  /** Transitive table operations, for example "invoices:read". */
  tableAccess?: string[];
  secrets?: string[];
  logs?: boolean;
}

export interface FunctionSummaryView {
  name: string;
  intent: string | null;
  fx: string;
  mem: string;
  conc: string;
  durable: boolean;
  caps: string[];
  contracts: string[];
  fallible: boolean;
}

export interface ApprovalView {
  module: string;
  intent: string | null;
  routes: RouteView[];
  tables: TableAccessView[];
  outboundDomains: OutboundDomainView[];
  aiBudgets: AiBudgetView[];
  maxAiCostPerCallUsd: number;
  maxAiTimeoutMs: number;
  effects: string[];
  capabilities: Array<{ fn: string; caps: string[] }>;
  secrets: SecretHandlingView[];
  logs: string[];
  functions: FunctionSummaryView[];
}

export interface ApprovalLockfile {
  version: 1;
  format: "verlo-approval-view";
  approvedAt: string;
  modules: Record<string, ApprovalView>;
}

export interface ApprovalDiffItem {
  kind: "widening" | "narrowing";
  category:
    | "table"
    | "network"
    | "ai_budget"
    | "effect"
    | "capability"
    | "secret"
    | "log"
    | "route";
  message: string;
  fn?: string;
}

export interface ApprovalDiff {
  exceeds: boolean;
  widening: ApprovalDiffItem[];
  narrowing: ApprovalDiffItem[];
}

const HIGHER_ORDER_SLICE = new Set([
  "slice.map", "slice.filter", "slice.reduce", "slice.flat_map", "slice.group_by", "slice.any", "slice.all",
]);

function sortedUnique(items: Iterable<string>): string[] {
  return [...new Set(items)].sort();
}

function isFallibleType(t: TypeNode): boolean {
  return t.kind === "result";
}

function queryUsesTenant(q: QueryNode, tableMap: Map<string, TableNode>): boolean {
  const tbl = tableMap.get(q.table);
  if (!tbl) return false;
  const hasTenant = tbl.columns.some((c) => c.flags.includes("tenant"));
  if (!hasTenant) return false;
  if (q.op === "select") {
    const mainScoped = q.preds.some((p) => p.kind === "eq_tenant" && (p.column === "tenant" || !p.column.includes(".")));
    if (!mainScoped) return false;
    for (const j of q.joins) {
      const jt = tableMap.get(j.table);
      if (jt && jt.columns.some((c) => c.flags.includes("tenant"))) {
        const joinScoped = q.preds.some(
          (p) => p.kind === "eq_tenant" && (p.column === `${j.table}.tenant` || p.column === "tenant"),
        );
        if (!joinScoped) return false;
      }
    }
    return true;
  }
  // insert / upsert: tenant column included in columns list
  return q.columns.includes("tenant");
}

function instrOps(body: Instr[]): Array<{ op: string; schema: string | undefined; args: any[]; line: number }> {
  const out: Array<{ op: string; schema: string | undefined; args: any[]; line: number }> = [];
  for (const ins of body) {
    if (ins.kind === "assign" || ins.kind === "side") {
      out.push({ op: ins.op, schema: ins.schema, args: ins.args, line: ins.line });
    }
  }
  return out;
}

export function deriveApprovalView(mod: ModuleAst): ApprovalView {
  const fns = mod.decls.filter((d): d is FnNode => d.kind === "fn");
  const tables = mod.decls.filter((d): d is TableNode => d.kind === "table");
  const queries = mod.decls.filter((d): d is QueryNode => d.kind === "query");
  const routes = mod.decls.filter((d): d is RouteNode => d.kind === "route");
  const connectors = mod.decls.filter((d): d is ConnectorNode => d.kind === "connector");
  const topCaps = mod.decls.filter((d): d is CapNode => d.kind === "cap");

  const fnMap = new Map(fns.map((f) => [f.name, f]));
  const tableMap = new Map(tables.map((t) => [t.name, t]));
  const queryMap = new Map(queries.map((q) => [q.name, q]));
  const connectorMap = new Map(connectors.map((c) => [c.name, c]));

  // Build direct call graph for transitive analysis
  const callees = new Map<string, Set<string>>();
  for (const fn of fns) {
    const set = new Set<string>();
    for (const op of instrOps(fn.body)) {
      let index = -1;
      if (op.op === "call" || op.op === "async.spawn" || op.op === "async.fanout" || op.op === "policy.retry") index = 0;
      else if (HIGHER_ORDER_SLICE.has(op.op)) index = 1;
      const target = index >= 0 ? op.args[index] : undefined;
      if (target?.kind === "name" && fnMap.has(target.name)) set.add(target.name);
    }
    callees.set(fn.name, set);
  }

  function reachableFns(start: string): Set<string> {
    const visited = new Set<string>();
    const stack = [start];
    while (stack.length) {
      const cur = stack.pop()!;
      if (visited.has(cur)) continue;
      visited.add(cur);
      for (const nxt of callees.get(cur) ?? []) {
        if (!visited.has(nxt)) stack.push(nxt);
      }
    }
    return visited;
  }

  // Table access tracking
  const tableOps = new Map<string, Set<"read" | "write">>();
  const tableAccessors = new Map<string, Set<string>>();
  const tableUnscoped = new Set<string>();

  for (const t of tables) {
    tableOps.set(t.name, new Set());
    tableAccessors.set(t.name, new Set());
  }

  // Outbound domain tracking
  const domainMap = new Map<string, { connector: string | null; allowSecrets: boolean; usedBy: Set<string> }>();
  for (const c of connectors) {
    domainMap.set(c.domain, { connector: c.name, allowSecrets: c.allowSecrets, usedBy: new Set() });
  }

  // AI budget tracking
  const aiBudgets: AiBudgetView[] = [];
  // Logs tracking (direct)
  const directLogs = new Set<string>();
  // Secret tracking
  const secrets: SecretHandlingView[] = [];

  for (const fn of fns) {
    const ops = instrOps(fn.body);

    // Table capabilities on params also indicate potential table access
    for (const p of fn.params) {
      if (p.cap && p.type.kind === "tablecap") {
        if (!tableOps.has(p.type.table)) tableOps.set(p.type.table, new Set());
        if (!tableAccessors.has(p.type.table)) tableAccessors.set(p.type.table, new Set());
        tableAccessors.get(p.type.table)!.add(fn.name);
      }
    }

    let fnDeclassifies = false;
    let fnSendsSecretNet = false;

    for (const op of ops) {
      if (op.op === "log") {
        directLogs.add(fn.name);
      }
      if (op.op === "hmac.sha256" || op.op === "webhook.verify") {
        fnDeclassifies = true;
      }
      if (op.op === "db.query" || op.op === "db.query_batch") {
        const qName = op.args[0]?.kind === "name" ? op.args[0].name : null;
        if (qName && queryMap.has(qName)) {
          const q = queryMap.get(qName)!;
          const kind: "read" | "write" = q.op === "select" ? "read" : "write";
          if (!tableOps.has(q.table)) tableOps.set(q.table, new Set());
          if (!tableAccessors.has(q.table)) tableAccessors.set(q.table, new Set());
          tableOps.get(q.table)!.add(kind);
          tableAccessors.get(q.table)!.add(fn.name);
          if (!queryUsesTenant(q, tableMap)) {
            tableUnscoped.add(q.table);
          }
          for (const j of q.joins) {
            if (!tableOps.has(j.table)) tableOps.set(j.table, new Set());
            if (!tableAccessors.has(j.table)) tableAccessors.set(j.table, new Set());
            tableOps.get(j.table)!.add("read");
            tableAccessors.get(j.table)!.add(fn.name);
            if (!queryUsesTenant(q, tableMap)) {
              tableUnscoped.add(j.table);
            }
          }
        }
      }
      if (op.op === "net.post") {
        const target = op.args[0];
        const urlArg = op.args[1];
        let domainName = "unknown";
        let connName: string | null = null;
        let allowSecrets = false;
        if (target?.kind === "name") {
          const conn = connectorMap.get(target.name);
          if (conn) {
            domainName = conn.domain;
            connName = conn.name;
            allowSecrets = conn.allowSecrets;
          } else {
            domainName = target.name;
          }
        } else if (target?.kind === "str") {
          domainName = target.value;
        }
        // Prefer explicit host from URL argument when present
        if (urlArg?.kind === "str") {
          try {
            const parsedUrl = new URL(urlArg.value);
            if (parsedUrl.host) {
              // Remove placeholder connector-only entry if we have a concrete host for this connector
              if (connName && domainMap.has(domainName) && domainMap.get(domainName)!.usedBy.size === 0 && domainName !== parsedUrl.host) {
                domainMap.delete(domainName);
              }
              domainName = parsedUrl.host;
            }
          } catch {
            // keep connector domain
          }
        }
        if (!domainMap.has(domainName)) {
          domainMap.set(domainName, { connector: connName, allowSecrets, usedBy: new Set() });
        }
        const entry = domainMap.get(domainName)!;
        entry.usedBy.add(fn.name);
        if (allowSecrets) {
          entry.allowSecrets = true;
          fnSendsSecretNet = true;
        }
      }
      if (op.op === "ai.infer") {
        // Match the runtime, which enforces the function's first positive LlmCap,
        // including for the shorthand form ai.infer<S> prompt.
        let maxCost = 0;
        let timeoutMs = 0;
        for (const p of fn.params) {
          if (p.cap && p.type.kind === "llmcap" && p.type.maxCost > 0 && p.type.timeoutMs > 0) {
            maxCost = p.type.maxCost;
            timeoutMs = p.type.timeoutMs;
            break;
          }
        }
        aiBudgets.push({
          fn: fn.name,
          schema: op.schema ?? "unknown",
          maxCostUsd: maxCost,
          timeoutMs,
        });
      }
    }

    const secParams = fn.params.filter((p) => isSecretType(p.type)).map((p) => p.name);
    if (secParams.length > 0) {
      secrets.push({
        fn: fn.name,
        params: secParams.sort(),
        declassified: fnDeclassifies,
        canLeaveViaNetwork: fnSendsSecretNet,
      });
    }
  }

  // Also include queries that exist even if not yet called, only when a table is accessed via query/fn
  const tableViews: TableAccessView[] = [...tableOps.keys()]
    .sort()
    .map((name) => {
      const tbl = tableMap.get(name);
      const hasTenantColumn = tbl ? tbl.columns.some((c) => c.flags.includes("tenant")) : false;
      const ops = [...(tableOps.get(name) ?? [])].sort() as Array<"read" | "write">;
      const accessedBy = sortedUnique(tableAccessors.get(name) ?? []);
      const tenantScoped = hasTenantColumn && !tableUnscoped.has(name);
      return { name, hasTenantColumn, operations: ops, tenantScoped, accessedBy };
    })
    .filter((t) => t.operations.length > 0 || t.accessedBy.length > 0);

  const outboundDomains: OutboundDomainView[] = [...domainMap.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([domain, info]) => ({
      domain,
      connector: info.connector,
      allowSecrets: info.allowSecrets,
      usedBy: sortedUnique(info.usedBy),
    }));

  aiBudgets.sort((a, b) => a.fn.localeCompare(b.fn) || a.schema.localeCompare(b.schema));
  const maxAiCostPerCallUsd = aiBudgets.reduce((m, b) => Math.max(m, b.maxCostUsd), 0);
  const maxAiTimeoutMs = aiBudgets.reduce((m, b) => Math.max(m, b.timeoutMs), 0);

  const effects = sortedUnique(fns.map((f) => f.mode.fx).filter((fx) => fx !== "pure"));

  const capabilities = fns
    .map((f) => ({
      fn: f.name,
      caps: f.params
        .filter((p) => p.cap)
        .map((p) => `${p.name}: ${typeToString(p.type)}`)
        .sort(),
    }))
    .filter((c) => c.caps.length > 0)
    .sort((a, b) => a.fn.localeCompare(b.fn));

  if (topCaps.length > 0) {
    capabilities.unshift({
      fn: "<module>",
      caps: topCaps.map((c) => `${c.name}: ${typeToString(c.type)}`).sort(),
    });
  }

  // Transitive logs
  const logs = sortedUnique(
    fns.filter((f) => [...reachableFns(f.name)].some((r) => directLogs.has(r))).map((f) => f.name),
  );

  // Routes with transitive summary
  const routeViews: RouteView[] = routes
    .map((r) => {
      const reach = reachableFns(r.handler);
      const rEffects = sortedUnique(
        [...reach]
          .map((name) => fnMap.get(name)?.mode.fx)
          .filter((fx): fx is NonNullable<typeof fx> => Boolean(fx) && fx !== "pure"),
      );
      const rTables = sortedUnique(
        tableViews.filter((t) => t.accessedBy.some((fn) => reach.has(fn))).map((t) => t.name),
      );
      const rDomains = sortedUnique(
        outboundDomains.filter((d) => d.usedBy.some((fn) => reach.has(fn))).map((d) => d.domain),
      );
      const rAi = aiBudgets.filter((b) => reach.has(b.fn));
      const rCaps = [...reach].flatMap((name) =>
        (fnMap.get(name)?.params ?? []).filter((p) => p.cap).map((p) => typeToString(p.type)),
      );
      const rAccess: string[] = [];
      for (const name of reach) {
        const fn = fnMap.get(name);
        if (!fn) continue;
        for (const op of instrOps(fn.body)) {
          if ((op.op === "db.query" || op.op === "db.query_batch") && op.args[0]?.kind === "name") {
            const q = queryMap.get(op.args[0].name);
            if (!q) continue;
            rAccess.push(q.table + ":" + (q.op === "select" ? "read" : "write"));
            for (const j of q.joins) rAccess.push(j.table + ":read");
          }
        }
      }
      return {
        name: r.name,
        method: r.method.toUpperCase(),
        path: r.path,
        handler: r.handler,
        effects: rEffects,
        tables: rTables,
        outboundDomains: rDomains,
        maxAiCostUsd: rAi.reduce((m, b) => Math.max(m, b.maxCostUsd), 0),
        maxAiTimeoutMs: rAi.reduce((m, b) => Math.max(m, b.timeoutMs), 0),
        capabilities: sortedUnique(rCaps),
        tableAccess: sortedUnique(rAccess),
        secrets: sortedUnique(secrets.filter((x) => reach.has(x.fn)).map((x) => x.fn)),
        logs: [...reach].some((name) => directLogs.has(name)),
      };
    })
    .sort((a, b) => `${a.method} ${a.path}`.localeCompare(`${b.method} ${b.path}`));

  const functions: FunctionSummaryView[] = fns
    .map((f) => ({
      name: f.name,
      intent: f.intent,
      fx: f.mode.fx,
      mem: f.mode.mem,
      conc: f.mode.conc,
      durable: f.durable,
      caps: f.params.filter((p) => p.cap).map((p) => typeToString(p.type)).sort(),
      contracts: f.contracts.map((c) => `@${c.kind} ${c.expr}`),
      fallible: isFallibleType(f.ret) || instrOps(f.body).some((o) => o.op === "try"),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));

  secrets.sort((a, b) => a.fn.localeCompare(b.fn));

  return {
    module: mod.name,
    intent: mod.intent,
    routes: routeViews,
    tables: tableViews,
    outboundDomains,
    aiBudgets,
    maxAiCostPerCallUsd,
    maxAiTimeoutMs,
    effects,
    capabilities,
    secrets,
    logs,
    functions,
  };
}

export function deriveApprovalViewFromSource(source: string): {
  view: ApprovalView | null;
  diagnostics: Diagnostic[];
} {
  const parsed = parse(source);
  if (!parsed.ast) return { view: null, diagnostics: parsed.diagnostics };
  return { view: deriveApprovalView(parsed.ast), diagnostics: [] };
}

export function diffApprovalViews(approved: ApprovalView, current: ApprovalView): ApprovalDiff {
  const widening: ApprovalDiffItem[] = [];
  const narrowing: ApprovalDiffItem[] = [];

  // 1. Tables
  const appTables = new Map(approved.tables.map((t) => [t.name, t]));
  const curTables = new Map(current.tables.map((t) => [t.name, t]));
  for (const [name, cur] of curTables) {
    const app = appTables.get(name);
    if (!app) {
      const opsStr = cur.operations.length ? cur.operations.join("+") : "access";
      const scopeStr = cur.tenantScoped ? "tenant-scoped" : "UNSCOPED";
      widening.push({
        kind: "widening",
        category: "table",
        message: `new table access: '${name}' (${opsStr}, ${scopeStr})`,
      });
      continue;
    }
    for (const op of cur.operations) {
      if (!app.operations.includes(op)) {
        widening.push({
          kind: "widening",
          category: "table",
          message: `this version can now also ${op} table '${name}'`,
        });
      }
    }
    for (const op of app.operations) {
      if (!cur.operations.includes(op)) {
        narrowing.push({
          kind: "narrowing",
          category: "table",
          message: `removed ${op} access to table '${name}'`,
        });
      }
    }
    if (app.tenantScoped && !cur.tenantScoped) {
      widening.push({
        kind: "widening",
        category: "table",
        message: `table '${name}' is no longer tenant-scoped`,
      });
    } else if (!app.tenantScoped && cur.tenantScoped) {
      narrowing.push({
        kind: "narrowing",
        category: "table",
        message: `table '${name}' is now tenant-scoped`,
      });
    }
  }
  for (const [name] of appTables) {
    if (!curTables.has(name)) {
      narrowing.push({
        kind: "narrowing",
        category: "table",
        message: `removed access to table '${name}'`,
      });
    }
  }

  // 2. Outbound network domains
  const appDomains = new Map(approved.outboundDomains.map((d) => [d.domain, d]));
  const curDomains = new Map(current.outboundDomains.map((d) => [d.domain, d]));
  for (const [domain, cur] of curDomains) {
    const app = appDomains.get(domain);
    if (!app) {
      widening.push({
        kind: "widening",
        category: "network",
        message: `new outbound host: '${domain}'${cur.allowSecrets ? " (allow_secrets=true)" : ""}`,
      });
      continue;
    }
    if (!app.allowSecrets && cur.allowSecrets) {
      widening.push({
        kind: "widening",
        category: "network",
        message: `outbound host '${domain}' can now receive secrets`,
      });
    } else if (app.allowSecrets && !cur.allowSecrets) {
      narrowing.push({
        kind: "narrowing",
        category: "network",
        message: `outbound host '${domain}' no longer allows secrets`,
      });
    }
  }
  for (const [domain] of appDomains) {
    if (!curDomains.has(domain)) {
      narrowing.push({
        kind: "narrowing",
        category: "network",
        message: `removed outbound host '${domain}'`,
      });
    }
  }

  // 3. AI Budgets
  const appAiByFn = new Map<string, { maxCost: number; maxTimeout: number }>();
  for (const b of approved.aiBudgets) {
    const prev = appAiByFn.get(b.fn) ?? { maxCost: 0, maxTimeout: 0 };
    appAiByFn.set(b.fn, {
      maxCost: Math.max(prev.maxCost, b.maxCostUsd),
      maxTimeout: Math.max(prev.maxTimeout, b.timeoutMs),
    });
  }
  const curAiByFn = new Map<string, { maxCost: number; maxTimeout: number }>();
  for (const b of current.aiBudgets) {
    const prev = curAiByFn.get(b.fn) ?? { maxCost: 0, maxTimeout: 0 };
    curAiByFn.set(b.fn, {
      maxCost: Math.max(prev.maxCost, b.maxCostUsd),
      maxTimeout: Math.max(prev.maxTimeout, b.timeoutMs),
    });
  }
  for (const [fn, cur] of curAiByFn) {
    const app = appAiByFn.get(fn);
    if (!app) {
      widening.push({
        kind: "widening",
        category: "ai_budget",
        fn,
        message: `new AI inference call in '${fn}' (max $${cur.maxCost.toFixed(4).replace(/0+$/, "").replace(/\.$/, ".0")}, ${cur.maxTimeout}ms)`,
      });
      continue;
    }
    if (cur.maxCost > app.maxCost) {
      widening.push({
        kind: "widening",
        category: "ai_budget",
        fn,
        message: `max AI cost in '${fn}' rose from $${app.maxCost} to $${cur.maxCost}`,
      });
    } else if (cur.maxCost < app.maxCost) {
      narrowing.push({
        kind: "narrowing",
        category: "ai_budget",
        fn,
        message: `max AI cost in '${fn}' lowered from $${app.maxCost} to $${cur.maxCost}`,
      });
    }
    if (cur.maxTimeout > app.maxTimeout) {
      widening.push({
        kind: "widening",
        category: "ai_budget",
        fn,
        message: `max AI timeout in '${fn}' rose from ${app.maxTimeout}ms to ${cur.maxTimeout}ms`,
      });
    } else if (cur.maxTimeout < app.maxTimeout) {
      narrowing.push({
        kind: "narrowing",
        category: "ai_budget",
        fn,
        message: `max AI timeout in '${fn}' lowered from ${app.maxTimeout}ms to ${cur.maxTimeout}ms`,
      });
    }
  }
  for (const [fn] of appAiByFn) {
    if (!curAiByFn.has(fn)) {
      narrowing.push({
        kind: "narrowing",
        category: "ai_budget",
        fn,
        message: `removed AI inference call in '${fn}'`,
      });
    }
  }

  // 4. Effects
  const appFx = new Set(approved.effects);
  const curFx = new Set(current.effects);
  for (const fx of curFx) {
    if (!appFx.has(fx)) {
      widening.push({ kind: "widening", category: "effect", message: `new effect mode: '${fx}'` });
    }
  }
  for (const fx of appFx) {
    if (!curFx.has(fx)) {
      narrowing.push({ kind: "narrowing", category: "effect", message: `removed effect mode: '${fx}'` });
    }
  }

  // 5. Capabilities per function
  const appCaps = new Map(approved.capabilities.map((c) => [c.fn, new Set(c.caps)]));
  const curCaps = new Map(current.capabilities.map((c) => [c.fn, new Set(c.caps)]));
  for (const [fn, caps] of curCaps) {
    const prev = appCaps.get(fn) ?? new Set<string>();
    for (const cap of caps) {
      if (!prev.has(cap)) {
        // Avoid duplicating LlmCap budget changes already reported above if same param name
        const capName = cap.split(":")[0]?.trim();
        const isLlmUpdate = cap.includes("LlmCap<") && [...prev].some((p) => p.startsWith(`${capName}: LlmCap<`));
        if (!isLlmUpdate) {
          widening.push({
            kind: "widening",
            category: "capability",
            fn,
            message: `function '${fn}' gained capability '${cap}'`,
          });
        }
      }
    }
  }
  for (const [fn, caps] of appCaps) {
    const cur = curCaps.get(fn) ?? new Set<string>();
    for (const cap of caps) {
      if (!cur.has(cap)) {
        const capName = cap.split(":")[0]?.trim();
        const isLlmUpdate = cap.includes("LlmCap<") && [...cur].some((p) => p.startsWith(`${capName}: LlmCap<`));
        if (!isLlmUpdate) {
          narrowing.push({
            kind: "narrowing",
            category: "capability",
            fn,
            message: `function '${fn}' dropped capability '${cap}'`,
          });
        }
      }
    }
  }

  // 6. Secrets
  const appSec = new Map(approved.secrets.map((s) => [s.fn, s]));
  const curSec = new Map(current.secrets.map((s) => [s.fn, s]));
  for (const [fn, cur] of curSec) {
    const app = appSec.get(fn);
    if (!app) {
      widening.push({
        kind: "widening",
        category: "secret",
        fn,
        message: `function '${fn}' now handles secret parameter(s): ${cur.params.join(", ")}`,
      });
      continue;
    }
    for (const p of cur.params) {
      if (!app.params.includes(p)) {
        widening.push({
          kind: "widening",
          category: "secret",
          fn,
          message: `function '${fn}' now handles secret parameter '${p}'`,
        });
      }
    }
    if (!app.canLeaveViaNetwork && cur.canLeaveViaNetwork) {
      widening.push({
        kind: "widening",
        category: "secret",
        fn,
        message: `secrets in '${fn}' can now leave via network`,
      });
    }
  }
  for (const [fn] of appSec) {
    if (!curSec.has(fn)) {
      narrowing.push({
        kind: "narrowing",
        category: "secret",
        fn,
        message: `function '${fn}' no longer handles secrets`,
      });
    }
  }

  // 7. Logs
  const appLogs = new Set(approved.logs);
  const curLogs = new Set(current.logs);
  for (const fn of curLogs) {
    if (!appLogs.has(fn)) {
      widening.push({ kind: "widening", category: "log", fn, message: `function '${fn}' now writes logs` });
    }
  }
  for (const fn of appLogs) {
    if (!curLogs.has(fn)) {
      narrowing.push({ kind: "narrowing", category: "log", fn, message: `function '${fn}' no longer writes logs` });
    }
  }

  // 8. Public routes: compare handlers and everything each route can reach.
  const appRoutes = new Map(approved.routes.map((r) => [`${r.method} ${r.path}`, r]));
  const curRoutes = new Map(current.routes.map((r) => [`${r.method} ${r.path}`, r]));
  const seenRoutes = new Set<string>();

  const llmCap = (c: string): { max: number; ms: number } | null => {
    const m = /^LlmCap<([^,>]+),\s*([^>]+)>$/.exec(c);
    return m ? { max: Number(m[1]), ms: Number(m[2]) } : null;
  };
  const routeCaps = (r: RouteView): string[] => {
    if (r.capabilities) return r.capabilities;
    // Legacy lockfiles only recorded capabilities per function.
    const direct = approved.capabilities?.find((c) => c.fn === r.handler)?.caps ?? [];
    return sortedUnique(direct.map((c) => c.slice(c.indexOf(":") + 1).trim()));
  };

  for (const cur of current.routes) {
    const key = `${cur.method} ${cur.path}`;
    const add = (message: string): void => {
      widening.push({ kind: "widening", category: "route", fn: cur.handler, message: `route ${key} ${message}` });
    };
    const remove = (message: string): void => {
      narrowing.push({ kind: "narrowing", category: "route", fn: cur.handler, message: `route ${key} ${message}` });
    };
    if (seenRoutes.has(key)) add(`is declared more than once (-> ${cur.handler})`);
    seenRoutes.add(key);

    const app = appRoutes.get(key);
    if (!app) {
      widening.push({
        kind: "widening",
        category: "route",
        fn: cur.handler,
        message: `new public route: ${key} -> ${cur.handler}`,
      });
      continue;
    }
    if (app.handler !== cur.handler) {
      add(`handler changed from '${app.handler}' to '${cur.handler}'`);
    }
    const compare = (label: string, before: string[], after: string[]): void => {
      for (const x of after) if (!before.includes(x)) add(`gained ${label} '${x}'`);
      for (const x of before) if (!after.includes(x)) remove(`dropped ${label} '${x}'`);
    };

    compare("effect", app.effects ?? [], cur.effects ?? []);
    compare("table", app.tables ?? [], cur.tables ?? []);
    if (app.tableAccess && cur.tableAccess) {
      // Report added access operations; also compare reads and writes so a read-only
      // route cannot start writing to a table it already reads.
      compare("table access", app.tableAccess, cur.tableAccess);
    }
    compare("outbound host", app.outboundDomains ?? [], cur.outboundDomains ?? []);

    const beforeCaps = routeCaps(app);
    const afterCaps = routeCaps(cur);
    const llmList = (caps: string[]) => caps.map(llmCap).filter((x): x is { max: number; ms: number } => x !== null);
    const beforeLlm = llmList(beforeCaps);
    const afterLlm = llmList(afterCaps);
    compare("capability", beforeCaps.filter((c) => !llmCap(c)), afterCaps.filter((c) => !llmCap(c)));
    for (const cap of afterCaps) {
      const llm = llmCap(cap);
      if (llm && !beforeLlm.some((b) => b.max >= llm.max && b.ms >= llm.ms)) add(`gained capability '${cap}'`);
    }
    for (const cap of beforeCaps) {
      const llm = llmCap(cap);
      if (llm && !afterLlm.some((a) => a.max >= llm.max && a.ms >= llm.ms)) remove(`dropped capability '${cap}'`);
    }

    if ((cur.maxAiCostUsd ?? 0) > (app.maxAiCostUsd ?? 0)) {
      add(`max AI cost rose from $${app.maxAiCostUsd ?? 0} to $${cur.maxAiCostUsd}`);
    } else if ((cur.maxAiCostUsd ?? 0) < (app.maxAiCostUsd ?? 0)) {
      remove(`max AI cost lowered from $${app.maxAiCostUsd} to $${cur.maxAiCostUsd}`);
    }
    if ((cur.maxAiTimeoutMs ?? 0) > (app.maxAiTimeoutMs ?? 0)) {
      add(`max AI timeout rose from ${app.maxAiTimeoutMs ?? 0}ms to ${cur.maxAiTimeoutMs}ms`);
    } else if ((cur.maxAiTimeoutMs ?? 0) < (app.maxAiTimeoutMs ?? 0)) {
      remove(`max AI timeout lowered from ${app.maxAiTimeoutMs}ms to ${cur.maxAiTimeoutMs}ms`);
    }
    if (app.secrets && cur.secrets) compare("secret handler", app.secrets, cur.secrets);
    if (app.logs === false && cur.logs === true) add("now writes logs");
    if (app.logs === true && cur.logs === false) remove("no longer writes logs");
  }
  for (const [key] of appRoutes) {
    if (!curRoutes.has(key)) {
      narrowing.push({
        kind: "narrowing",
        category: "route",
        message: `removed public route: ${key}`,
      });
    }
  }

  return {
    exceeds: widening.length > 0,
    widening,
    narrowing,
  };
}

export function checkAgainstApprovedView(
  mod: ModuleAst,
  approved: ApprovalView,
): { diff: ApprovalDiff; diagnostics: Diagnostic[] } {
  const current = deriveApprovalView(mod);
  const diff = diffApprovalViews(approved, current);
  if (!diff.exceeds) {
    return { diff, diagnostics: [] };
  }
  const bulletLines = diff.widening.map((w) => `  + [${w.category}] ${w.message}`).join("\n");
  const primaryFn = diff.widening.find((w) => w.fn)?.fn ?? null;
  const fnNode = primaryFn ? mod.decls.find((d): d is FnNode => d.kind === "fn" && d.name === primaryFn) : null;
  const line = fnNode?.line ?? 1;

  const d = diag({
    status: "error",
    fn: primaryFn,
    instr: null,
    code: "E900_EXCEEDS_APPROVED_VIEW",
    message: `Module '${mod.name}' exceeds its approved behavioral view (${diff.widening.length} unapproved expansion${diff.widening.length === 1 ? "" : "s"}):\n${bulletLines}`,
    fix_hint: "Revert the unapproved capability/effect expansion, or inspect and approve it with 'verlo review --approve <file|dir>'.",
    line,
    col: 1,
  });

  return { diff, diagnostics: [d] };
}

export function formatApprovalView(view: ApprovalView, diff?: ApprovalDiff | null): string {
  const lines: string[] = [];
  lines.push(`VERLO APPROVAL VIEW — module ${view.module}`);
  if (view.intent) lines.push(`Intent: ${view.intent}`);
  lines.push("=".repeat(60));

  // Public Routes
  lines.push("");
  lines.push("Public Routes:");
  if (view.routes.length === 0) {
    lines.push("  (none)");
  } else {
    for (const r of view.routes) {
      const extras: string[] = [];
      if (r.effects.length) extras.push(`fx=${r.effects.join(",")}`);
      if (r.tables.length) extras.push(`tables=${r.tables.join(",")}`);
      if (r.outboundDomains.length) extras.push(`net=${r.outboundDomains.join(",")}`);
      if (r.maxAiCostUsd > 0) extras.push(`ai<=$${r.maxAiCostUsd}/${r.maxAiTimeoutMs}ms`);
      lines.push(`  ${r.method.padEnd(6)} ${r.path}  -> ${r.handler}${extras.length ? `  [${extras.join(" | ")}]` : ""}`);
    }
  }

  // Data Access
  lines.push("");
  lines.push("Data Access (Tables & Ownership):");
  if (view.tables.length === 0) {
    lines.push("  (none)");
  } else {
    for (const t of view.tables) {
      const ops = t.operations.length ? t.operations.join(", ") : "cap-only";
      const scope = t.tenantScoped ? "tenant-scoped (ctx.tenant)" : "UNSCOPED / global";
      lines.push(`  - ${t.name}: ${ops} | ${scope} | by: ${t.accessedBy.join(", ")}`);
    }
  }

  // Outbound Network
  lines.push("");
  lines.push("Outbound Network:");
  if (view.outboundDomains.length === 0) {
    lines.push("  (none)");
  } else {
    for (const d of view.outboundDomains) {
      const sec = d.allowSecrets ? "SECRETS ALLOWED" : "no secrets";
      const by = d.usedBy.length ? ` | by: ${d.usedBy.join(", ")}` : " | declared connector (unused)";
      lines.push(`  - ${d.domain}${d.connector ? ` (connector ${d.connector})` : ""}: ${sec}${by}`);
    }
  }

  // AI Budgets
  lines.push("");
  lines.push("AI / LLM Budgets:");
  if (view.aiBudgets.length === 0) {
    lines.push("  (none)");
  } else {
    lines.push(`  Max per call: $${view.maxAiCostPerCallUsd} USD, ${view.maxAiTimeoutMs}ms timeout`);
    for (const b of view.aiBudgets) {
      lines.push(`  - ${b.fn}: ai.infer<${b.schema}> <= $${b.maxCostUsd} USD, ${b.timeoutMs}ms`);
    }
  }

  // Effects & Capabilities
  lines.push("");
  lines.push(`Effects: ${view.effects.length ? view.effects.join(", ") : "pure (no side effects)"}`);
  if (view.capabilities.length > 0) {
    lines.push("Capabilities:");
    for (const c of view.capabilities) {
      lines.push(`  - ${c.fn}: ${c.caps.join(", ")}`);
    }
  }

  // Secrets & Logs
  lines.push("");
  lines.push("Secrets & Logging:");
  if (view.secrets.length === 0) {
    lines.push("  Secrets: (none)");
  } else {
    for (const s of view.secrets) {
      const flags = [
        s.declassified ? "declassified" : "stays tainted",
        s.canLeaveViaNetwork ? "CAN LEAVE VIA NETWORK" : "never leaves network",
      ];
      lines.push(`  - secret in ${s.fn}(${s.params.join(", ")}): ${flags.join(", ")}`);
    }
  }
  lines.push(`  Logs: ${view.logs.length ? view.logs.join(", ") : "(none)"}`);

  // Contracts & Durability
  const withContracts = view.functions.filter((f) => f.contracts.length > 0 || f.durable || f.fallible);
  if (withContracts.length > 0) {
    lines.push("");
    lines.push("Guarantees & Failure Modes:");
    for (const f of withContracts) {
      const tags: string[] = [];
      if (f.durable) tags.push("@durable");
      if (f.fallible) tags.push("fallible(result)");
      if (f.contracts.length) tags.push(f.contracts.join("; "));
      lines.push(`  - ${f.name}: ${tags.join(" | ")}`);
    }
  }

  // Diff section if compared against verlo.approved
  if (diff) {
    lines.push("");
    lines.push("Diff vs. verlo.approved:");
    if (diff.widening.length === 0 && diff.narrowing.length === 0) {
      lines.push("  (no behavioral changes — matches approved view)");
    } else {
      for (const w of diff.widening) {
        lines.push(`  [+] EXCEEDS [${w.category}]: ${w.message}`);
      }
      for (const n of diff.narrowing) {
        lines.push(`  [-] narrowed [${n.category}]: ${n.message}`);
      }
    }
  }

  return lines.join("\n");
}
