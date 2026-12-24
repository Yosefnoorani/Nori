import type { FnNode, ModuleAst, SimNode } from "./ast.js";

export interface SimReport {
  name: string;
  target: string;
  runs: number;
  seed: number;
  durable: boolean;
  faults: { timeout: number; crash: number; deadlock: number };
  charges: number;
  doubleCharges: number;
  recovered: number;
  timeouts: number;
  crashes: number;
  deadlocks: number;
  elapsedMs: number;
  ok: boolean;
  summary: string;
}

/** Mulberry32 seeded PRNG — deterministic across Node and browsers. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Journal {
  started: boolean;
  charged: boolean;
  completed: boolean;
}

function clampRate(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

function simulateOnce(
  durable: boolean,
  faults: SimNode["faults"],
  rng: () => number,
  journal: Journal,
): { chargedNow: boolean; recovered: boolean; timeout: boolean; crash: boolean; deadlock: boolean } {
  const timeout = rng() < faults.timeout;
  const crash = rng() < faults.crash;
  const deadlock = rng() < faults.deadlock;

  if (durable) {
    if (journal.completed) {
      return { chargedNow: false, recovered: false, timeout, crash, deadlock };
    }
    if (journal.charged) {
      // Recovery path: the charge is already in the journal, so never charge again.
      journal.completed = true;
      return { chargedNow: false, recovered: true, timeout, crash, deadlock };
    }
    if (timeout || deadlock) {
      journal.started = true;
      return { chargedNow: false, recovered: false, timeout, crash, deadlock };
    }
    journal.started = true;
    journal.charged = true;
    if (crash) {
      // Crash after the durable charge write: retry will recover without a second charge.
      return { chargedNow: true, recovered: false, timeout, crash, deadlock };
    }
    journal.completed = true;
    return { chargedNow: true, recovered: false, timeout, crash, deadlock };
  }

  // Non-durable: a crash after charging but before ack makes the retry charge again.
  if (journal.charged && crash) {
    return { chargedNow: true, recovered: false, timeout, crash, deadlock };
  }
  if (timeout || deadlock) {
    return { chargedNow: false, recovered: false, timeout, crash, deadlock };
  }
  journal.charged = true;
  if (crash) {
    return { chargedNow: true, recovered: false, timeout, crash, deadlock };
  }
  journal.completed = true;
  return { chargedNow: true, recovered: false, timeout, crash, deadlock };
}

export function runSim(mod: ModuleAst, simName?: string): SimReport {
  const sims = mod.decls.filter((d): d is SimNode => d.kind === "sim");
  const sim = (simName ? sims.find((s) => s.name === simName) : sims[0]) ?? null;
  if (!sim) {
    return {
      name: simName ?? "",
      target: "",
      runs: 0,
      seed: 0,
      durable: false,
      faults: { timeout: 0, crash: 0, deadlock: 0 },
      charges: 0,
      doubleCharges: 0,
      recovered: 0,
      timeouts: 0,
      crashes: 0,
      deadlocks: 0,
      elapsedMs: 0,
      ok: false,
      summary: "no sim declaration found",
    };
  }
  const target = mod.decls.find((d): d is FnNode => d.kind === "fn" && d.name === sim.target);
  const durable = sim.durable && (target?.durable ?? sim.durable);
  const runs = Number.isFinite(sim.runs) ? Math.max(0, Math.floor(sim.runs)) : 0;
  const seed = Number.isFinite(sim.seed) ? sim.seed >>> 0 : 0;
  const faults = {
    timeout: clampRate(sim.faults.timeout),
    crash: clampRate(sim.faults.crash),
    deadlock: clampRate(sim.faults.deadlock),
  };
  const rng = mulberry32(seed);
  const t0 = nowMs();
  let charges = 0;
  let doubleCharges = 0;
  let recovered = 0;
  let timeouts = 0;
  let crashes = 0;
  let deadlocks = 0;

  // Each logical payment is retried until completed or attempts exhausted.
  for (let i = 0; i < runs; i++) {
    const journal: Journal = { started: false, charged: false, completed: false };
    let chargedThisPayment = 0;
    const maxAttempts = 4;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const step = simulateOnce(durable, faults, rng, journal);
      if (step.timeout) timeouts++;
      if (step.crash) crashes++;
      if (step.deadlock) deadlocks++;
      if (step.recovered) recovered++;
      if (step.chargedNow) {
        chargedThisPayment++;
        charges++;
      }
      if (durable && journal.completed) break;
      if (!durable && step.chargedNow && !step.crash) break;
      if (!durable && !step.crash && !step.timeout && !step.deadlock) break;
    }
    if (chargedThisPayment > 1) doubleCharges++;
  }

  const elapsedMs = nowMs() - t0;
  const ok = durable ? doubleCharges === 0 : true;
  const summary = durable
    ? `durable ${sim.target}: ${runs} runs, ${charges} charges, ${doubleCharges} double-charges, ${recovered} recoveries in ${elapsedMs.toFixed(2)}ms`
    : `non-durable ${sim.target}: ${runs} runs, ${charges} charges, ${doubleCharges} double-charges in ${elapsedMs.toFixed(2)}ms`;
  return {
    name: sim.name,
    target: sim.target,
    runs,
    seed,
    durable,
    faults,
    charges,
    doubleCharges,
    recovered,
    timeouts,
    crashes,
    deadlocks,
    elapsedMs,
    ok,
    summary,
  };
}

function nowMs(): number {
  if (typeof performance !== "undefined" && typeof performance.now === "function") return performance.now();
  return Date.now();
}
