export interface Preset {
  id: string;
  title: string;
  blurb: string;
  source: string;
}

export const PRESETS: Preset[] = [
  {
    id: "numeric",
    title: "Numeric Wasm",
    blurb: "Tax, fold, and branch — compiled to real Wasm.",
    source: `mod numeric

@intent "Compute a taxed total and a fold checksum with real Wasm"

@mode(mem=own, fx=pure, conc=simd)
fn taxed(price: f64, rate: f64) -> f64
  @pre price >= 0.0
  @post result >= 0.0
{
  %0 = mul.f64 price rate
  %1 = add.f64 price %0
  ret %1
}

@mode(mem=arena, fx=alloc, conc=simd)
fn checksum(xs: slice<f64>) -> f64
  @post result >= 0.0
{
  %0 = fold.add.f64 xs
  ret %0
}

@mode(mem=own, fx=pure, conc=async)
fn classify(n: f64) -> f64
{
  %0 = gt.f64 n 0.0
  br_if %0 pos
  %1 = mul.f64 n 0.0
  ret %1
  label pos
  ret n
}
`,
  },
  {
    id: "billing",
    title: "Durable billing",
    blurb: "Tenant charge + 10,000-run crash simulator.",
    source: `mod billing

@intent "Charge a tenant-scoped customer once, even if the process crashes"

schema ChargeRes {
  id: str
  amount: f64
}

schema ChargeRes_v1 {
  id: str
  amount: f64
}

schema ChargeRes_v2 {
  id: str
  amount: f64
}

@compat(ChargeRes_v1 -> ChargeRes_v2)

table charges {
  id: str pk
  tenant: str tenant
  customer: str
  amount: f64
}

query get_charge(id: str) -> charges {
  select id, tenant, customer, amount from charges where id = $id and tenant = ctx.tenant
}

query insert_charge(id: str, customer: str, amount: f64) -> charges {
  insert into charges (id, tenant, customer, amount) values ($id, ctx.tenant, $customer, $amount)
}

@mode(mem=own, fx=db_write, conc=async)
@policy(timeout=5000, retry=2, circuit_breaker=5)
@durable
@intent "Idempotent tenant charge"
fn charge(cap charges: Table<charges>, id: str, customer: str, amount: f64) -> f64
  @pre amount > 0.0
  @post result >= 0.0
{
  %0 = db.query get_charge id
  %1 = db.query insert_charge id customer amount
  log customer
  ret amount
}

sim charge_crash {
  @runs(10000)
  @seed(42)
  @faults(timeout=0.05, crash=0.02, deadlock=0.03)
  target charge
  durable true
}
`,
  },
  {
    id: "tenant",
    title: "Tenant read",
    blurb: "Capability-checked tenant query.",
    source: `mod tenant

@intent "Read a charge only inside the caller tenant"

table charges {
  id: str pk
  tenant: str tenant
  customer: str
  amount: f64
}

query get_charge(id: str) -> charges {
  select id, tenant, customer, amount from charges where id = $id and tenant = ctx.tenant
}

@mode(mem=own, fx=db_read, conc=async)
fn load_charge(cap charges: Table<charges>, id: str) -> str
{
  %0 = db.query get_charge id
  ret id
}
`,
  },
  {
    id: "ai",
    title: "AI budget",
    blurb: "ai.infer requires LlmCap.",
    source: `mod infer

@intent "Call a model only when an LlmCap budget is present"

schema Answer {
  text: str
}

@mode(mem=own, fx=net, conc=async)
fn ask(cap llm: LlmCap<0.02, 3000>, prompt: str) -> str
{
  %0 = ai.infer<Answer> llm prompt
  ret prompt
}
`,
  },
  {
    id: "secret",
    title: "Break: secret leak",
    blurb: "Verifier catches E420 and offers a fix.",
    source: `mod secrets

@intent "Demonstrate secret taint tracking catching a log leak"

@mode(mem=own, fx=io, conc=async)
fn leak(api_key: secret<str>, user: str) -> str
{
  log api_key
  ret user
}
`,
  },
  {
    id: "tenant-break",
    title: "Break: tenant / N+1",
    blurb: "Missing cap, tenant filter, and loop query.",
    source: `mod broken

@intent "Demonstrate tenant isolation, capability, and N+1 diagnostics"

table charges {
  id: str pk
  tenant: str tenant
  customer: str
  amount: f64
}

query leak_charge(id: str) -> charges {
  select id, tenant, customer, amount from charges where id = $id
}

@mode(mem=own, fx=db_read, conc=async)
fn scan(id: str) -> str
{
  label loop
  %0 = db.query leak_charge id
  %1 = eq.i64 1 0
  br_if %1 loop
  ret id
}
`,
  },
];
