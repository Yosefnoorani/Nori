import { sha256Bytes, sha256Hex } from "./sha256.js";
import type { RuntimeValue } from "./runtime.js";

function hmacSha256Hex(key: string, message: string): string {
  const enc = new TextEncoder();
  let keyBytes: Uint8Array = enc.encode(key);
  if (keyBytes.length > 64) keyBytes = sha256Bytes(keyBytes);
  const block = new Uint8Array(64);
  block.set(keyBytes);
  const ipad = new Uint8Array(64);
  const opad = new Uint8Array(64);
  for (let i = 0; i < 64; i++) {
    ipad[i] = block[i]! ^ 0x36;
    opad[i] = block[i]! ^ 0x5c;
  }
  const msg = enc.encode(message);
  const inner = new Uint8Array(64 + msg.length);
  inner.set(ipad);
  inner.set(msg, 64);
  const innerHash = sha256Bytes(inner);
  const outer = new Uint8Array(96);
  outer.set(opad);
  outer.set(innerHash, 64);
  return sha256Hex(outer);
}

export function asList(v: RuntimeValue): RuntimeValue[] {
  if (v.t === "slice") return v.v;
  if (v.t === "slice_f64") return v.v.map((n) => ({ t: "f64" as const, v: n }));
  return [];
}

export function asNums(v: RuntimeValue): number[] {
  return asList(v).filter((x) => x.t !== "na").map((x) => (x.t === "f64" ? x.v : x.t === "i64" ? Number(x.v) : 0));
}

function num(v: RuntimeValue): number {
  if (v.t === "f64") return v.v;
  if (v.t === "i64") return Number(v.v);
  if (v.t === "bool") return v.v ? 1 : 0;
  return 0;
}

function str(v: RuntimeValue): string {
  if (v.t === "str") return v.v;
  if (v.t === "secret") return str(v.v);
  if (v.t === "f64" || v.t === "bool") return String(v.v);
  if (v.t === "i64") return v.v.toString();
  return "";
}

function median(xs: number[]): number {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

function stddev(xs: number[]): number {
  if (xs.length < 2) return 0;
  const mean = xs.reduce((a, b) => a + b, 0) / xs.length;
  const v = xs.reduce((a, b) => a + (b - mean) ** 2, 0) / (xs.length - 1);
  return Math.sqrt(v);
}

export interface StdlibCtx {
  callFn: (name: string, args: RuntimeValue[]) => RuntimeValue | Promise<RuntimeValue>;
  queryBatch: (name: string, keys: RuntimeValue[]) => RuntimeValue;
}

export async function evalStdlib(op: string, args: RuntimeValue[], rawNames: string[], ctx: StdlibCtx): Promise<RuntimeValue | null> {
  switch (op) {
    case "min.f64": return { t: "f64", v: Math.min(num(args[0]!), num(args[1]!)) };
    case "max.f64": return { t: "f64", v: Math.max(num(args[0]!), num(args[1]!)) };
    case "abs.f64": return { t: "f64", v: Math.abs(num(args[0]!)) };
    case "clamp.f64": {
      const x = num(args[0]!); const lo = num(args[1]!); const hi = num(args[2]!);
      return { t: "f64", v: Math.min(hi, Math.max(lo, x)) };
    }
    case "lerp.f64": {
      const a = num(args[0]!); const b = num(args[1]!); const t = num(args[2]!);
      return { t: "f64", v: a + (b - a) * t };
    }
    case "vec.dot": {
      const a = asNums(args[0]!); const b = asNums(args[1]!);
      return { t: "f64", v: a.reduce((s, x, i) => s + x * (b[i] ?? 0), 0) };
    }
    case "vec.cosine": {
      const a = asNums(args[0]!); const b = asNums(args[1]!);
      const dot = a.reduce((s, x, i) => s + x * (b[i] ?? 0), 0);
      const na = Math.sqrt(a.reduce((s, x) => s + x * x, 0));
      const nb = Math.sqrt(b.reduce((s, x) => s + x * x, 0));
      return { t: "f64", v: na && nb ? dot / (na * nb) : 0 };
    }
    case "slice.f64": return { t: "slice_f64", v: args.map(num) };
    case "slice.len": return { t: "i64", v: BigInt(asList(args[0]!).length) };
    case "slice.get": {
      const xs = asList(args[0]!);
      const idx = Math.trunc(num(args[1]!));
      if (!Number.isFinite(idx) || idx < 0 || idx >= xs.length) {
        throw new Error("slice.get index out of bounds");
      }
      return xs[idx] ?? { t: "null" };
    }
    case "slice.map": {
      const out: RuntimeValue[] = [];
      for (const x of asList(args[0]!)) out.push(await ctx.callFn(rawNames[1]!, [x]));
      return { t: "slice", v: out };
    }
    case "slice.filter": {
      const kept: RuntimeValue[] = [];
      for (const x of asList(args[0]!)) {
        const r = await ctx.callFn(rawNames[1]!, [x]);
        if (r.t === "bool" ? r.v : num(r) !== 0) kept.push(x);
      }
      return { t: "slice", v: kept };
    }
    case "slice.reduce": {
      let acc = args[2] ?? { t: "f64", v: 0 };
      for (const x of asList(args[0]!)) acc = await ctx.callFn(rawNames[1]!, [acc, x]);
      return acc;
    }
    case "slice.zip": {
      const a = asList(args[0]!); const b = asList(args[1]!);
      const n = Math.min(a.length, b.length);
      const out: RuntimeValue[] = [];
      for (let i = 0; i < n; i++) out.push({ t: "slice", v: [a[i]!, b[i]!] });
      return { t: "slice", v: out };
    }
    case "slice.flat_map": {
      const out: RuntimeValue[] = [];
      for (const x of asList(args[0]!)) out.push(...asList(await ctx.callFn(rawNames[1]!, [x])));
      return { t: "slice", v: out };
    }
    case "slice.group_by": {
      const groups = new Map<string, RuntimeValue[]>();
      for (const x of asList(args[0]!)) {
        const k = str(await ctx.callFn(rawNames[1]!, [x]));
        const g = groups.get(k) ?? [];
        g.push(x);
        groups.set(k, g);
      }
      return { t: "slice", v: [...groups.entries()].map(([k, v]) => ({ t: "record", v: { key: { t: "str", v: k }, items: { t: "slice", v } } })) };
    }
    case "slice.sort": {
      const xs = [...asList(args[0]!)].sort((a, b) => num(a) - num(b) || str(a).localeCompare(str(b)));
      return { t: "slice", v: xs };
    }
    case "slice.dedup": {
      const seen = new Set<string>();
      const out: RuntimeValue[] = [];
      for (const x of asList(args[0]!)) {
        const k = str(x) + ":" + num(x);
        if (!seen.has(k)) { seen.add(k); out.push(x); }
      }
      return { t: "slice", v: out };
    }
    case "slice.chunk": {
      const xs = asList(args[0]!); const n = Math.max(1, Number(num(args[1]!)));
      const out: RuntimeValue[] = [];
      for (let i = 0; i < xs.length; i += n) out.push({ t: "slice", v: xs.slice(i, i + n) });
      return { t: "slice", v: out };
    }
    case "slice.any": {
      for (const x of asList(args[0]!)) {
        const r = await ctx.callFn(rawNames[1]!, [x]);
        if (r.t === "bool" ? r.v : num(r) !== 0) return { t: "bool", v: true };
      }
      return { t: "bool", v: false };
    }
    case "slice.all": {
      for (const x of asList(args[0]!)) {
        const r = await ctx.callFn(rawNames[1]!, [x]);
        if (!(r.t === "bool" ? r.v : num(r) !== 0)) return { t: "bool", v: false };
      }
      return { t: "bool", v: true };
    }
    case "str.split": return { t: "slice", v: str(args[0]!).split(str(args[1]!)).map((s) => ({ t: "str" as const, v: s })) };
    case "str.join": return { t: "str", v: asList(args[0]!).map(str).join(str(args[1]!)) };
    case "str.trim": return { t: "str", v: str(args[0]!).trim() };
    case "str.replace": return { t: "str", v: str(args[0]!).split(str(args[1]!)).join(str(args[2]!)) };
    case "str.regex_match": {
      try { return { t: "bool", v: new RegExp(str(args[1]!)).test(str(args[0]!)) }; }
      catch { return { t: "bool", v: false }; }
    }
    case "str.base64_encode": {
      const bytes = new TextEncoder().encode(str(args[0]!));
      let bin = "";
      for (const b of bytes) bin += String.fromCharCode(b);
      return { t: "str", v: btoa(bin) };
    }
    case "str.base64_decode": {
      try {
        const bin = atob(str(args[0]!));
        const bytes = Uint8Array.from(bin, (ch) => ch.charCodeAt(0));
        return { t: "result_ok", v: { t: "str", v: new TextDecoder().decode(bytes) } };
      } catch {
        return { t: "result_err", v: { t: "str", v: "invalid_base64" } };
      }
    }
    case "url.parse": {
      try {
        const u = new URL(str(args[0]!));
        return { t: "str", v: JSON.stringify({ protocol: u.protocol, host: u.host, path: u.pathname }) };
      } catch { return { t: "str", v: "{}" }; }
    }
    case "url.encode": return { t: "str", v: encodeURIComponent(str(args[0]!)) };
    case "json.parse": {
      try { return { t: "result_ok", v: { t: "str", v: JSON.stringify(JSON.parse(str(args[0]!))) } }; }
      catch { return { t: "result_err", v: { t: "str", v: "invalid_json" } }; }
    }
    case "json.stringify": return { t: "str", v: args[0]?.t === "str" ? args[0].v : JSON.stringify(args[0] ?? null) };
    case "result.ok": return { t: "result_ok", v: args[0] ?? { t: "null" } };
    case "result.err": return { t: "result_err", v: args[0] ?? { t: "str", v: "error" } };
    case "result.unwrap_or": return args[0]?.t === "result_ok" ? args[0].v : (args[1] ?? { t: "null" });
    case "result.is_ok": return { t: "bool", v: args[0]?.t === "result_ok" };
    case "async.spawn": return await ctx.callFn(rawNames[0]!, args.slice(1));
    case "async.await": return args[0] ?? { t: "null" };
    case "async.fanout": {
      const out: RuntimeValue[] = [];
      for (const a of args.slice(1)) out.push(await ctx.callFn(rawNames[0]!, [a]));
      return { t: "slice", v: out };
    }
    case "rate.limit": return { t: "bool", v: num(args[0]!) <= num(args[1]!) };
    case "actor.send": return { t: "str", v: `sent:${str(args[0]!)}` };
    case "actor.recv": return args[0] ?? { t: "null" };
    case "policy.retry": {
      let last: unknown = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        try { return await ctx.callFn(rawNames[0]!, args.slice(1)); }
        catch (err) { last = err; }
      }
      throw last instanceof Error ? last : new Error("retry exhausted");
    }
    case "db.query_batch": return ctx.queryBatch(rawNames[0]!, asList(args[1]!));
    case "stats.mean": {
      const xs = asNums(args[0]!);
      return { t: "f64", v: xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0 };
    }
    case "stats.median": return { t: "f64", v: median(asNums(args[0]!)) };
    case "stats.stddev": return { t: "f64", v: stddev(asNums(args[0]!)) };
    case "stats.percentile": {
      const xs = [...asNums(args[0]!)].sort((a, b) => a - b);
      if (!xs.length) return { t: "f64", v: 0 };
      const p = Math.min(1, Math.max(0, num(args[1]!) / 100));
      return { t: "f64", v: xs[Math.min(xs.length - 1, Math.floor(p * (xs.length - 1)))]! };
    }
    case "stats.corr": {
      const a = asNums(args[0]!); const b = asNums(args[1]!);
      const n = Math.min(a.length, b.length);
      if (n < 2) return { t: "f64", v: 0 };
      const ma = a.slice(0, n).reduce((s, x) => s + x, 0) / n;
      const mb = b.slice(0, n).reduce((s, x) => s + x, 0) / n;
      let nume = 0, da = 0, db = 0;
      for (let i = 0; i < n; i++) {
        const xa = a[i]! - ma; const xb = b[i]! - mb;
        nume += xa * xb; da += xa * xa; db += xb * xb;
      }
      return { t: "f64", v: da && db ? nume / Math.sqrt(da * db) : 0 };
    }
    case "stats.linreg": {
      const a = asNums(args[0]!); const b = asNums(args[1]!);
      const n = Math.min(a.length, b.length);
      const mx = a.slice(0, n).reduce((s, x) => s + x, 0) / (n || 1);
      const my = b.slice(0, n).reduce((s, x) => s + x, 0) / (n || 1);
      let nume = 0, den = 0;
      for (let i = 0; i < n; i++) { nume += (a[i]! - mx) * (b[i]! - my); den += (a[i]! - mx) ** 2; }
      const slope = den ? nume / den : 0;
      return { t: "str", v: JSON.stringify({ slope, intercept: my - slope * mx }) };
    }
    case "stats.rolling_mean": {
      const xs = asNums(args[0]!); const w = Math.max(1, Number(num(args[1]!)));
      const out: RuntimeValue[] = [];
      for (let i = 0; i < xs.length; i++) {
        const slice = xs.slice(Math.max(0, i - w + 1), i + 1);
        out.push({ t: "f64", v: slice.reduce((a, b) => a + b, 0) / slice.length });
      }
      return { t: "slice", v: out };
    }
    case "na.fill": return { t: "slice", v: asList(args[0]!).map((x) => x.t === "na" ? { t: "f64", v: num(args[1]!) } : x) };
    case "na.is": return { t: "bool", v: args[0]?.t === "na" };
    case "frame.filter": {
      const rows = asList(args[0]!);
      const col = str(args[1]!); const min = num(args[2]!);
      return { t: "slice", v: rows.filter((r) => r.t === "record" && num(r.v[col] ?? { t: "f64", v: 0 }) >= min) };
    }
    case "frame.select": {
      const col = str(args[1]!);
      return { t: "slice", v: asList(args[0]!).map((r) => r.t === "record" ? (r.v[col] ?? { t: "null" }) : r) };
    }
    case "frame.mutate": {
      const col = str(args[1]!); const scale = num(args[2]!);
      return { t: "slice", v: asList(args[0]!).map((r) => {
        if (r.t !== "record") return r;
        return { t: "record", v: { ...r.v, [col]: { t: "f64", v: num(r.v[col] ?? { t: "f64", v: 0 }) * scale } } };
      }) };
    }
    case "frame.summarize": {
      const col = str(args[1]!);
      const xs = asList(args[0]!).map((r) => r.t === "record" ? num(r.v[col] ?? { t: "f64", v: 0 }) : 0);
      return { t: "f64", v: xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0 };
    }
    case "hmac.sha256": return { t: "str", v: hmacSha256Hex(str(args[0]!), str(args[1]!)) };
    case "webhook.verify": {
      const digest = hmacSha256Hex(str(args[0]!), str(args[1]!));
      return { t: "bool", v: digest === str(args[2]!) };
    }
    case "rag.retrieve": {
      const q = asNums(args[0]!);
      const docs = asList(args[1]!);
      const scored = docs.map((d, i) => {
        const vec = d.t === "slice" || d.t === "slice_f64" ? asNums(d) : [num(d)];
        const dot = q.reduce((s, x, j) => s + x * (vec[j] ?? 0), 0);
        return { i, dot };
      }).sort((a, b) => b.dot - a.dot);
      return { t: "slice", v: scored.slice(0, 3).map((s) => ({ t: "str", v: `doc_${s.i}` })) };
    }
    default: return null;
  }
}
