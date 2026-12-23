/** Standard opcodes accepted by the parser, verifier, and runtime. */
export const CORE_OPS = [
  "add.f64", "sub.f64", "mul.f64", "div.f64",
  "add.i64", "sub.i64", "mul.i64",
  "lt.f64", "gt.f64", "eq.i64",
  "fold.add.f64",
  "call", "try",
  "log", "net.post", "db.query", "ai.infer",
] as const;

export const STDLIB_OPS = [
  "min.f64", "max.f64", "abs.f64", "clamp.f64", "lerp.f64",
  "lt.i64", "gt.i64", "div.i64", "rem.i64",
  "phi",
  "vec.dot", "vec.cosine",
  "slice.f64", "slice.map", "slice.filter", "slice.reduce", "slice.zip",
  "slice.flat_map", "slice.group_by", "slice.sort", "slice.dedup", "slice.chunk",
  "slice.any", "slice.all", "slice.len", "slice.get",
  "str.split", "str.join", "str.trim", "str.replace", "str.regex_match",
  "str.base64_encode", "str.base64_decode", "url.parse", "url.encode",
  "json.parse", "json.stringify",
  "result.ok", "result.err", "result.unwrap_or", "result.is_ok",
  "async.spawn", "async.await", "async.fanout",
  "rate.limit", "actor.send", "actor.recv", "policy.retry",
  "db.query_batch",
  "stats.mean", "stats.median", "stats.stddev", "stats.percentile",
  "stats.corr", "stats.linreg", "stats.rolling_mean",
  "na.fill", "na.is",
  "frame.filter", "frame.select", "frame.mutate", "frame.summarize",
  "hmac.sha256", "webhook.verify",
  "rag.retrieve",
] as const;

export const ALL_OPS = new Set<string>([...CORE_OPS, ...STDLIB_OPS]);

export const SYMBOL_FIRST_ARG = new Set([
  "call", "db.query", "db.query_batch", "net.post", "ai.infer",
  "slice.map", "slice.filter", "slice.flat_map", "slice.group_by",
  "slice.any", "slice.all", "slice.reduce",
  "async.spawn", "async.fanout", "policy.retry",
]);

export function isStdlibOp(op: string): boolean {
  return (STDLIB_OPS as readonly string[]).includes(op);
}
