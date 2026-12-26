import type { FnNode, Instr, Operand } from "./ast.js";
import { diag, type Diagnostic } from "./diagnostics.js";

export interface BasicBlock {
  id: number;
  label: string | null;
  startIdx: number;
  endIdx: number;
  instrs: Instr[];
  preds: number[];
  succs: number[];
}

export interface Cfg {
  blocks: BasicBlock[];
  labelToBlock: Map<string, number>;
  instrToBlock: number[];
}

export interface DominatorInfo {
  reachable: Set<number>;
  doms: Map<number, Set<number>>;
  idom: Map<number, number>;
}

export interface LoopInfo {
  header: number;
  latches: number[];
  blocks: Set<number>;
}

function isTerminator(ins: Instr): boolean {
  return ins.kind === "br" || ins.kind === "br_if" || ins.kind === "ret";
}

function addEdge(from: BasicBlock, to: BasicBlock): void {
  if (!from.succs.includes(to.id)) from.succs.push(to.id);
  if (!to.preds.includes(from.id)) to.preds.push(from.id);
}

/** Build a basic-block control-flow graph for a Verlo function. */
export function buildCfg(fn: FnNode): Cfg {
  const blocks: BasicBlock[] = [];
  const labelToBlock = new Map<string, number>();
  const instrToBlock: number[] = new Array(fn.body.length).fill(0);

  if (fn.body.length === 0) {
    blocks.push({
      id: 0,
      label: null,
      startIdx: 0,
      endIdx: -1,
      instrs: [],
      preds: [],
      succs: [],
    });
    return { blocks, labelToBlock, instrToBlock };
  }

  let cur: BasicBlock | null = null;
  const openBlock = (startIdx: number, label: string | null): BasicBlock => {
    const b: BasicBlock = {
      id: blocks.length,
      label,
      startIdx,
      endIdx: startIdx - 1,
      instrs: [],
      preds: [],
      succs: [],
    };
    blocks.push(b);
    if (label !== null && !labelToBlock.has(label)) {
      labelToBlock.set(label, b.id);
    }
    return b;
  };

  // Ensure entry block 0 never has incoming back-edges if the function starts with a label.
  if (fn.body[0]!.kind === "label") {
    openBlock(0, "__entry");
  }

  for (let i = 0; i < fn.body.length; i++) {
    const ins = fn.body[i]!;
    if (ins.kind === "label") {
      cur = openBlock(i, ins.name);
      cur.instrs.push(ins);
      cur.endIdx = i;
      instrToBlock[i] = cur.id;
      continue;
    }
    if (!cur) {
      cur = openBlock(i, null);
    }
    cur.instrs.push(ins);
    cur.endIdx = i;
    instrToBlock[i] = cur.id;
    if (isTerminator(ins)) {
      cur = null;
    }
  }

  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i]!;
    const last = b.instrs[b.instrs.length - 1];
    if (!last) {
      if (i + 1 < blocks.length) addEdge(b, blocks[i + 1]!);
      continue;
    }
    if (last.kind === "ret") {
      continue;
    }
    if (last.kind === "br") {
      const targetId = labelToBlock.get(last.target);
      if (targetId !== undefined) addEdge(b, blocks[targetId]!);
      continue;
    }
    if (last.kind === "br_if") {
      const targetId = labelToBlock.get(last.target);
      if (targetId !== undefined) addEdge(b, blocks[targetId]!);
      if (i + 1 < blocks.length) addEdge(b, blocks[i + 1]!);
      continue;
    }
    if (i + 1 < blocks.length) {
      addEdge(b, blocks[i + 1]!);
    }
  }

  return { blocks, labelToBlock, instrToBlock };
}

/** Compute reachable blocks, dominator sets, and immediate dominators from entry block 0. */
export function computeDominators(cfg: Cfg): DominatorInfo {
  const reachable = new Set<number>();
  const stack = cfg.blocks.length > 0 ? [0] : [];
  while (stack.length > 0) {
    const id = stack.pop()!;
    if (reachable.has(id)) continue;
    reachable.add(id);
    const b = cfg.blocks[id]!;
    for (const s of b.succs) {
      if (!reachable.has(s)) stack.push(s);
    }
  }

  const doms = new Map<number, Set<number>>();
  for (const id of reachable) {
    doms.set(id, id === 0 ? new Set([0]) : new Set(reachable));
  }

  let changed = true;
  while (changed) {
    changed = false;
    for (const id of reachable) {
      if (id === 0) continue;
      const b = cfg.blocks[id]!;
      const preds = b.preds.filter((p) => reachable.has(p));
      if (preds.length === 0) continue;
      const next = new Set<number>(doms.get(preds[0]!)!);
      for (let i = 1; i < preds.length; i++) {
        const pdom = doms.get(preds[i]!)!;
        for (const d of [...next]) {
          if (!pdom.has(d)) next.delete(d);
        }
      }
      next.add(id);
      const prev = doms.get(id)!;
      if (prev.size !== next.size || [...next].some((x) => !prev.has(x))) {
        doms.set(id, next);
        changed = true;
      }
    }
  }

  const idom = new Map<number, number>();
  for (const id of reachable) {
    if (id === 0) continue;
    const strict = [...doms.get(id)!].filter((d) => d !== id);
    if (strict.length === 0) continue;
    // The immediate dominator is the unique strict dominator dominated by all other strict dominators.
    let best = strict[0]!;
    for (let i = 1; i < strict.length; i++) {
      const cand = strict[i]!;
      if (doms.get(cand)?.has(best)) best = cand;
    }
    idom.set(id, best);
  }

  return { reachable, doms, idom };
}

export function dominates(domInfo: DominatorInfo, domBlock: number, useBlock: number): boolean {
  return domInfo.doms.get(useBlock)?.has(domBlock) ?? false;
}

/** Identify natural loops using dominance back-edges (u -> h where h dominates u). */
export function findLoops(cfg: Cfg, domInfo: DominatorInfo): LoopInfo[] {
  const byHeader = new Map<number, LoopInfo>();
  for (const id of domInfo.reachable) {
    const b = cfg.blocks[id]!;
    for (const s of b.succs) {
      if (!domInfo.reachable.has(s)) continue;
      if (!dominates(domInfo, s, id)) continue;
      let info = byHeader.get(s);
      if (!info) {
        info = { header: s, latches: [], blocks: new Set([s]) };
        byHeader.set(s, info);
      }
      if (!info.latches.includes(id)) info.latches.push(id);
      const work = [id];
      while (work.length > 0) {
        const cur = work.pop()!;
        if (info.blocks.has(cur)) continue;
        info.blocks.add(cur);
        for (const p of cfg.blocks[cur]!.preds) {
          if (domInfo.reachable.has(p) && !info.blocks.has(p)) work.push(p);
        }
      }
    }
  }
  return [...byHeader.values()];
}

export function loopHeaderBlocks(cfg: Cfg, domInfo: DominatorInfo): Set<number> {
  const headers = new Set<number>();
  for (const loop of findLoops(cfg, domInfo)) headers.add(loop.header);
  return headers;
}

function instrOperands(ins: Instr): Operand[] {
  if (ins.kind === "assign") return ins.args;
  if (ins.kind === "side") return ins.args;
  if (ins.kind === "br_if") return [ins.cond];
  if (ins.kind === "ret") return ins.value ? [ins.value] : [];
  return [];
}

function pushUniqueDiag(out: Diagnostic[], d: Diagnostic): void {
  if (out.some((x) => x.code === d.code && x.fn === d.fn && x.line === d.line && x.message === d.message)) return;
  out.push(d);
}

/**
 * Verify SSA dominance and phi predecessor invariants over the reachable CFG.
 * Returns the set of unreachable block ids for inspection/tooling.
 */
export function verifyCfgAndSsa(
  fn: FnNode,
  cfg: Cfg,
  domInfo: DominatorInfo,
  out: Diagnostic[],
): { unreachableBlocks: number[]; loops: LoopInfo[] } {
  const loops = findLoops(cfg, domInfo);
  const unreachableBlocks = cfg.blocks
    .filter((b) => !domInfo.reachable.has(b.id) && b.instrs.length > 0)
    .map((b) => b.id);

  // Record the first defining location for every SSA index.
  const defs = new Map<number, { blockId: number; offset: number; line: number }>();
  for (const block of cfg.blocks) {
    for (let offset = 0; offset < block.instrs.length; offset++) {
      const ins = block.instrs[offset]!;
      if (ins.kind === "assign" && !defs.has(ins.dest)) {
        defs.set(ins.dest, { blockId: block.id, offset, line: ins.line });
      }
    }
  }

  for (const block of cfg.blocks) {
    if (!domInfo.reachable.has(block.id)) continue;
    const reachablePreds = block.preds.filter((p) => domInfo.reachable.has(p));
    // Match Verlo's convention: entry/forward predecessors precede back-edge predecessors.
    const backPreds = reachablePreds.filter((p) => dominates(domInfo, block.id, p));
    const fwdPreds = reachablePreds.filter((p) => !dominates(domInfo, block.id, p));
    const orderedPreds = [...fwdPreds, ...backPreds];

    for (let offset = 0; offset < block.instrs.length; offset++) {
      const ins = block.instrs[offset]!;
      const dest = ins.kind === "assign" ? ins.dest : null;

      if (ins.kind === "assign" && ins.op === "phi") {
        // Real CFG merge / loop header blocks require 1 operand per reachable predecessor.
        if (orderedPreds.length >= 2) {
          if (ins.args.length !== orderedPreds.length) {
            pushUniqueDiag(out, diag({
              fn: fn.name,
              instr: dest,
              code: "E213_PHI_PREDS",
              message: `phi in block '${block.label ?? block.id}' has ${ins.args.length} operand(s) for ${orderedPreds.length} reachable predecessor(s)`,
              fix_hint: `Provide exactly ${orderedPreds.length} incoming operand(s) matching the reachable predecessors.`,
              line: ins.line,
            }));
          }
          const n = Math.min(ins.args.length, orderedPreds.length);
          for (let i = 0; i < n; i++) {
            const arg = ins.args[i]!;
            if (arg.kind !== "ssa") continue;
            const predId = orderedPreds[i]!;
            const def = defs.get(arg.index);
            if (!def) continue; // already reported by linear E211_USE_BEFORE_DEF
            if (!dominates(domInfo, def.blockId, predId)) {
              pushUniqueDiag(out, diag({
                fn: fn.name,
                instr: dest,
                code: "E211_USE_BEFORE_DEF",
                message: `phi operand %${arg.index} does not dominate predecessor block ${cfg.blocks[predId]?.label ?? predId}`,
                fix_hint: `Define %${arg.index} in a block that dominates predecessor ${cfg.blocks[predId]?.label ?? predId}.`,
                line: ins.line,
              }));
            }
          }
        } else {
          // Straight-line synthetic phi (single block / <2 reachable preds): each SSA operand must be defined earlier in a dominating position.
          for (const arg of ins.args) {
            if (arg.kind !== "ssa") continue;
            const def = defs.get(arg.index);
            if (!def) continue;
            const domOk = def.blockId === block.id
              ? def.offset < offset
              : dominates(domInfo, def.blockId, block.id);
            if (!domOk) {
              pushUniqueDiag(out, diag({
                fn: fn.name,
                instr: dest,
                code: "E211_USE_BEFORE_DEF",
                message: `%${arg.index} used before definition in phi (no back-edge dominates this block)`,
                fix_hint: `Define %${arg.index} before this phi or place the phi at a loop header.`,
                line: ins.line,
              }));
            }
          }
        }
        continue;
      }

      for (const arg of instrOperands(ins)) {
        if (arg.kind !== "ssa") continue;
        const def = defs.get(arg.index);
        if (!def) continue; // undefined SSA index is handled by linear resolver
        const domOk = def.blockId === block.id
          ? def.offset < offset
          : dominates(domInfo, def.blockId, block.id);
        if (!domOk) {
          pushUniqueDiag(out, diag({
            fn: fn.name,
            instr: dest,
            code: "E211_USE_BEFORE_DEF",
            message: `%${arg.index} used in block '${block.label ?? block.id}' is not dominated by its definition`,
            fix_hint: `Move the definition of %${arg.index} to a block dominating '${block.label ?? block.id}', or join values with phi.`,
            line: ins.line,
          }));
        }
      }
    }
  }

  return { unreachableBlocks, loops };
}
