import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const dir = dirname(fileURLToPath(import.meta.url));

const catalog = {
  taxed: { langs: ["C", "Python", "Rust"], prompt: "Compute a taxed total from price and rate, like a C or Python arithmetic helper." },
  clamp: { langs: ["Rust", "C"], prompt: "Clamp a value into [lo, hi], as in Rust clamp or a C min/max pair." },
  lerp: { langs: ["C", "Python"], prompt: "Linearly interpolate between a and b by t." },
  min2: { langs: ["C", "Python", "Rust"], prompt: "Return the minimum of two floats." },
  max2: { langs: ["C", "Python", "Rust"], prompt: "Return the maximum of two floats." },
  gcd: { langs: ["C", "Python", "Rust"], prompt: "Compute the greatest common divisor with Euclid's algorithm." },
  factorial: { langs: ["C", "Python", "Rust"], prompt: "Compute n factorial with a counted loop." },
  fibonacci: { langs: ["C", "Python", "Rust"], prompt: "Return the nth Fibonacci number." },
  power: { langs: ["C", "Python"], prompt: "Raise an integer base to a non-negative integer exponent." },
  moving_average: { langs: ["Python", "R"], prompt: "Compute a moving average over a numeric slice." },
  dot: { langs: ["C", "Assembly", "Rust"], prompt: "Compute a SIMD-style vector dot product." },
  checksum: { langs: ["C", "Rust"], prompt: "Fold-add a slice of f64 values into a checksum." },
  double: { langs: ["Python", "JavaScript"], prompt: "Double one number, as a map callback." },
  positive: { langs: ["Python", "JavaScript"], prompt: "Return whether a number is positive, as a filter predicate." },
  add2: { langs: ["Python", "JavaScript", "Rust"], prompt: "Add an accumulator and a value, as a reduce callback." },
  key_of: { langs: ["Python", "JavaScript"], prompt: "Return a grouping key for a number's sign." },
  wrap: { langs: ["JavaScript", "Rust"], prompt: "Wrap one number in a one-element slice for flat_map." },
  map_double: { langs: ["Python", "JavaScript", "Rust"], prompt: "Map a slice by doubling each element." },
  filter_positive: { langs: ["Python", "JavaScript", "Rust"], prompt: "Filter a slice to positive numbers." },
  reduce_sum: { langs: ["Python", "JavaScript", "Rust"], prompt: "Reduce a slice to its sum." },
  zip2: { langs: ["Python", "Rust"], prompt: "Zip two numeric slices into pairs." },
  flat_wrap: { langs: ["JavaScript", "Rust"], prompt: "Flat-map each number into a wrapped slice and flatten." },
  group_sign: { langs: ["Python", "JavaScript"], prompt: "Group numbers by sign." },
  sort_xs: { langs: ["Python", "JavaScript", "Rust"], prompt: "Sort a numeric slice ascending." },
  dedup_xs: { langs: ["Python", "Rust"], prompt: "Deduplicate a numeric slice while preserving order." },
  chunk_xs: { langs: ["Python", "JavaScript"], prompt: "Chunk a slice into windows of size 2." },
  any_positive: { langs: ["Python", "JavaScript", "Rust"], prompt: "Return true if any element is positive." },
  all_positive: { langs: ["Python", "JavaScript", "Rust"], prompt: "Return true if every element is positive." },
  fold_sum: { langs: ["Rust", "Python"], prompt: "Fold-add a slice, the Verlo equivalent of sum/reduce." },
  split_csv: { langs: ["JavaScript", "Python"], prompt: "Split a string on commas." },
  join_csv: { langs: ["JavaScript", "Python"], prompt: "Join string parts with commas." },
  trim_s: { langs: ["JavaScript", "Python"], prompt: "Trim whitespace from both ends of a string." },
  replace_s: { langs: ["JavaScript", "Python"], prompt: "Replace every foo with bar in a string." },
  regex_match: { langs: ["JavaScript", "Python"], prompt: "Return whether a string matches a lowercase regex." },
  json_parse: { langs: ["JavaScript", "TypeScript", "Python"], prompt: "Parse JSON text into a canonical JSON string." },
  json_stringify: { langs: ["JavaScript", "TypeScript", "Python"], prompt: "Stringify a value as JSON." },
  url_parse: { langs: ["JavaScript", "Python"], prompt: "Parse a URL into protocol, host, and path JSON." },
  url_encode: { langs: ["JavaScript", "Python"], prompt: "Percent-encode a URL component." },
  b64_encode: { langs: ["JavaScript", "Python"], prompt: "Base64-encode a string." },
  b64_decode: { langs: ["JavaScript", "Python"], prompt: "Base64-decode a string." },
  safe_div: { langs: ["Rust", "Go", "TypeScript"], prompt: "Divide two floats and return result<f64, str> on divide-by-zero." },
  div_or_default: { langs: ["Rust", "Go"], prompt: "Divide and fall back to 0.0 when the result is an error." },
  div_try: { langs: ["Rust", "TypeScript"], prompt: "Propagate a division error with try." },
  is_ok_div: { langs: ["Rust", "Go"], prompt: "Return whether a division result is ok." },
  guarded_tax: { langs: ["Rust", "TypeScript"], prompt: "Compute a tax with @pre and @post contracts." },
  square: { langs: ["Go", "JavaScript", "Rust"], prompt: "Square a number, as a worker for async fan-out." },
  spawn_square: { langs: ["JavaScript", "Rust"], prompt: "Spawn a square worker and await its result." },
  fanout_squares: { langs: ["Go", "JavaScript"], prompt: "Fan out square over three inputs in parallel." },
  fanin_sum: { langs: ["Go", "Erlang"], prompt: "Fan out work and fan in the numeric results with a fold." },
  allow_request: { langs: ["Go", "JavaScript"], prompt: "Admit a request when usage is within a rate-limit budget." },
  actor_roundtrip: { langs: ["Erlang", "Go"], prompt: "Send a message to an actor and receive the reply." },
  retry_square: { langs: ["Go", "Rust"], prompt: "Retry a worker under an exponential @policy with a circuit breaker." },
  post_with_breaker: { langs: ["Go", "JavaScript"], prompt: "POST through a connector under timeout, retry, and circuit-breaker policy." },
  list_charges: { langs: ["SQL", "Python"], prompt: "SELECT tenant-scoped charges." },
  filter_customer: { langs: ["SQL"], prompt: "SELECT charges WHERE customer equals a parameter." },
  joined_charges: { langs: ["SQL"], prompt: "JOIN charges to customers on customer id." },
  grouped_charges: { langs: ["SQL"], prompt: "GROUP BY customer over tenant-scoped charges." },
  ordered_charges: { langs: ["SQL"], prompt: "ORDER BY amount descending." },
  paginated_charges: { langs: ["SQL", "Python"], prompt: "Paginate charges with ORDER BY, LIMIT, and OFFSET." },
  save_charge: { langs: ["SQL", "Python"], prompt: "Upsert a tenant-scoped charge." },
  tenant_reads: { langs: ["SQL", "Prisma"], prompt: "Read one charge through a tenant-isolated DbRead capability." },
  batch_charges: { langs: ["SQL", "Prisma"], prompt: "Load many charges in one batched query with no N+1 loop." },
  filter_sales: { langs: ["R", "Python"], prompt: "Filter a DataFrame to rows whose amount is at least 5." },
  select_amount: { langs: ["R", "Python"], prompt: "Select the amount column from a DataFrame." },
  mutate_amount: { langs: ["R", "Python"], prompt: "Mutate a DataFrame amount column by a scale factor." },
  summarize_amount: { langs: ["R", "Python"], prompt: "Summarize a DataFrame amount column with a mean." },
  mean_xs: { langs: ["R", "Python"], prompt: "Compute the mean of a numeric slice." },
  median_xs: { langs: ["R", "Python"], prompt: "Compute the median of a numeric slice." },
  stddev_xs: { langs: ["R", "Python"], prompt: "Compute the sample standard deviation of a numeric slice." },
  percentile_xs: { langs: ["R", "Python"], prompt: "Compute the 90th percentile of a numeric slice." },
  fill_missing: { langs: ["R", "Python"], prompt: "Fill NA missing values in a numeric slice." },
  is_missing: { langs: ["R", "Python"], prompt: "Return whether a value is NA." },
  correlate: { langs: ["R", "Python"], prompt: "Compute Pearson correlation between two slices." },
  linear_fit: { langs: ["R", "Python"], prompt: "Fit a linear regression and return slope and intercept JSON." },
  rolling_mean: { langs: ["R", "Python"], prompt: "Compute a rolling mean with window 3." },
  handle_charge: { langs: ["Python", "JavaScript"], prompt: "Handle an HTTP charge route body amount." },
  call_billing: { langs: ["Python", "JavaScript"], prompt: "Call a billing API through an object-capability connector." },
  sign_webhook: { langs: ["JavaScript", "Python"], prompt: "Sign a webhook body with HMAC-SHA256 using a secret key." },
  verify_webhook: { langs: ["JavaScript", "Python"], prompt: "Verify an HMAC-SHA256 webhook signature." },
  redact_secret: { langs: ["Rust", "TypeScript"], prompt: "Accept a secret without returning or logging it." },
  charge_once: { langs: ["Go", "Python"], prompt: "Run an idempotent durable charge workflow." },
  answer: { langs: ["Python", "JavaScript"], prompt: "Call ai.infer<Answer> under an LlmCap budget." },
  nearest_docs: { langs: ["Python"], prompt: "Retrieve the nearest RAG documents for a query vector." },
  similar: { langs: ["Python", "Rust"], prompt: "Compute cosine similarity between two vectors." },
};

function categoryOf(file) {
  return file.replace(/\.verlo$/, "");
}

function extractFns(source) {
  const lines = source.split(/\n/);
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const m = /^fn ([A-Za-z0-9_]+)/.exec(lines[i]);
    if (!m) continue;
    let from = i;
    while (from > 0 && lines[from - 1].trim().startsWith("@")) from--;
    let to = i;
    while (to < lines.length && lines[to] !== "}") to++;
    out.push({ name: m[1], code: lines.slice(from, to + 1).join("\n") });
  }
  return out;
}

const rows = [];
for (const file of readdirSync(dir).filter((f) => f.endsWith(".verlo")).sort()) {
  const source = readFileSync(resolve(dir, file), "utf8");
  for (const fn of extractFns(source)) {
    const meta = catalog[fn.name];
    if (!meta) throw new Error(`missing catalog entry for ${fn.name}`);
    rows.push({
      id: `${categoryOf(file)}.${fn.name}`,
      category: categoryOf(file),
      function_name: fn.name,
      source_languages: meta.langs,
      prompt: meta.prompt,
      verlo_code: fn.code,
    });
  }
}

writeFileSync(resolve(dir, "dataset.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
console.log(`wrote ${rows.length} dataset rows`);
