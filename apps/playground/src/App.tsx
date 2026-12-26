import { useMemo, useState } from "react";
import {
  applyFixes,
  checkSource,
  compileSource,
  formatSource,
  formatValue,
  hexDump,
  humanView,
  isFixable,
  parse,
  runModule,
  runSim,
  type CheckResult,
  type Diagnostic,
  type RuntimeValue,
} from "@verlo/core";
import { PRESETS } from "./presets";

type Tab = "verifier" | "vrb" | "wasm" | "human" | "sim";

export function App() {
  const [theme, setTheme] = useState<"dark" | "light">("dark");
  const [presetId, setPresetId] = useState(PRESETS[0]!.id);
  const [source, setSource] = useState(PRESETS[0]!.source);
  const [tab, setTab] = useState<Tab>("verifier");
  const [fnName, setFnName] = useState("taxed");
  const [runOut, setRunOut] = useState<string>("");
  const [busy, setBusy] = useState(false);

  const dark = theme === "dark";
  const check: CheckResult = useMemo(() => checkSource(source), [source]);
  const compiled = useMemo(() => compileSource(source), [source]);
  const parsed = useMemo(() => parse(source), [source]);
  const view = parsed.ast ? humanView(parsed.ast) : null;

  const shell = dark ? "bg-[#0c1117] text-[#e8eef7]" : "bg-[#f4f0e6] text-[#1b1a16]";
  const panel = dark ? "bg-[#141b24] border-[#243041]" : "bg-white border-[#ddd4c4]";
  const muted = dark ? "text-[#93a4bb]" : "text-[#5c564c]";
  const accent = "bg-[#d6ff4b] text-[#14200a]";

  function loadPreset(id: string) {
    const p = PRESETS.find((x) => x.id === id);
    if (!p) return;
    setPresetId(id);
    setSource(p.source);
    setRunOut("");
    const firstFn = p.source.match(/fn\s+([A-Za-z0-9_]+)/);
    if (firstFn) setFnName(firstFn[1]!);
  }

  function applyFix(d: Diagnostic, index: number) {
    const fixed = applyFixes(source, check.diagnostics, { index });
    setSource(fixed.source);
  }

  function formatEditor() {
    setSource(formatSource(source));
  }

  function defaultArgs(): RuntimeValue[] | undefined {
    if (fnName === "taxed") return [{ t: "f64", v: 10 }, { t: "f64", v: 0.2 }];
    if (fnName === "checksum") return [{ t: "slice_f64", v: [1, 2, 3, 4] }];
    if (fnName === "classify") return [{ t: "f64", v: 5 }];
    if (fnName === "charge") return [{ t: "str", v: "ch_1" }, { t: "str", v: "cust_9" }, { t: "f64", v: 42 }];
    if (fnName === "load_charge" || fnName === "scan") return [{ t: "str", v: "ch_1" }];
    if (fnName === "ask") return [{ t: "str", v: "hello" }];
    if (fnName === "leak") return [{ t: "secret", v: { t: "str", v: "s3cr3t" } }, { t: "str", v: "ada" }];
    return undefined;
  }

  async function execute() {
    if (!parsed.ast) return;
    setBusy(true);
    try {
      const args = defaultArgs();
      const result = await runModule(parsed.ast, args ? { fn: fnName, args } : { fn: fnName });
      setRunOut(
        result.ok
          ? `${formatValue(result.value)}${result.usedWasm ? `  ·  wasm ${result.wasmMs?.toFixed(3)} ms` : "  ·  interpreter"}`
          : `error: ${result.error}`,
      );
    } finally {
      setBusy(false);
    }
  }

  const sim = tab === "sim" && parsed.ast ? runSim(parsed.ast) : null;

  return (
    <div className={`min-h-screen ${shell}`}>
      <header className="flex flex-wrap items-center justify-between gap-3 px-5 py-4 border-b border-black/10">
        <div>
          <div className="text-xs tracking-[0.25em] uppercase opacity-70">Verlo v0.1</div>
          <h1 className="text-2xl font-semibold">Playground</h1>
          <p className={`text-sm ${muted}`}>Verify, hash, compile Wasm, and simulate — in the browser.</p>
        </div>
        <div className="flex gap-2">
          <a className={`px-3 py-1.5 rounded-full text-sm border ${panel}`} href="./VERLO-SPEC.md">Spec</a>
          <a className={`px-3 py-1.5 rounded-full text-sm border ${panel}`} href="./llms.txt">llms.txt</a>
          <button className={`px-3 py-1.5 rounded-full text-sm border ${panel}`} onClick={() => setTheme(dark ? "light" : "dark")}>
            {dark ? "Light" : "Dark"}
          </button>
        </div>
      </header>

      <div className="px-5 py-3 flex flex-wrap gap-2">
        {PRESETS.map((p) => (
          <button
            key={p.id}
            onClick={() => loadPreset(p.id)}
            className={`px-3 py-1.5 rounded-full text-sm border ${presetId === p.id ? accent : panel}`}
            title={p.blurb}
          >
            {p.title}
          </button>
        ))}
      </div>

      <main className="grid lg:grid-cols-2 gap-4 px-5 pb-8">
        <section className={`rounded-2xl border ${panel} overflow-hidden`}>
          <div className="px-4 py-2 text-sm flex justify-between items-center gap-2">
            <span>Editor · .verlo</span>
            <div className="flex items-center gap-2">
              <button className={`px-3 py-1 rounded-full text-xs border ${panel}`} onClick={formatEditor}>
                Format
              </button>
              <span className={check.status === "ok" ? "text-emerald-400" : "text-rose-400"}>{check.status}</span>
            </div>
          </div>
          <textarea
            value={source}
            onChange={(e) => setSource(e.target.value)}
            spellCheck={false}
            className={`w-full min-h-[70vh] p-4 outline-none resize-y ${dark ? "bg-[#0e141c]" : "bg-[#fffdf8]"}`}
          />
        </section>

        <section className={`rounded-2xl border ${panel} overflow-hidden flex flex-col min-h-[70vh]`}>
          <div className="flex flex-wrap gap-1 p-2 border-b border-black/10">
            {([
              ["verifier", "Verifier"],
              ["vrb", ".vrb"],
              ["wasm", "Wasm"],
              ["human", "Human view"],
              ["sim", "Simulator"],
            ] as Array<[Tab, string]>).map(([id, label]) => (
              <button
                key={id}
                onClick={() => setTab(id)}
                className={`px-3 py-1.5 rounded-full text-sm ${tab === id ? accent : ""}`}
              >
                {label}
              </button>
            ))}
          </div>

          <div className="p-4 overflow-auto flex-1 text-sm">
            {tab === "verifier" && (
              <div className="space-y-3">
                {check.diagnostics.map((d, i) => (
                  <div key={i} className={`rounded-xl border p-3 ${panel}`}>
                    <div className="flex justify-between gap-2">
                      <strong>{d.code}</strong>
                      <span className={muted}>line {d.line}</span>
                    </div>
                    <p className="mt-1">{d.message}</p>
                    {d.fix_hint && <p className={`mt-1 ${muted}`}>{d.fix_hint}</p>}
                    {d.status === "error" && isFixable(d) && (
                      <button className={`mt-2 px-3 py-1 rounded-full text-xs ${accent}`} onClick={() => applyFix(d, i)}>
                        Fix
                      </button>
                    )}
                    <pre className="mt-2 text-xs overflow-auto">{JSON.stringify(d, null, 2)}</pre>
                  </div>
                ))}
              </div>
            )}

            {tab === "vrb" && (
              <div>
                <p className={muted}>Magic `\0verlo` · {compiled.vrb?.length ?? 0} bytes</p>
                <ul className="my-2">
                  {compiled.hashes.map((h) => (
                    <li key={h.name}><code>{h.name}</code> sha256:{h.hash}</li>
                  ))}
                </ul>
                <pre className="text-xs whitespace-pre-wrap">{compiled.vrb ? hexDump(compiled.vrb) : "compile failed"}</pre>
              </div>
            )}

            {tab === "wasm" && (
              <div className="space-y-3">
                <p className={muted}>
                  {compiled.wasm ? `${compiled.wasm.bytes.length} bytes · magic 00 61 73 6d` : "no wasm"}
                </p>
                <div className="flex gap-2">
                  <input
                    value={fnName}
                    onChange={(e) => setFnName(e.target.value)}
                    className={`px-3 py-1.5 rounded-lg border ${panel} bg-transparent`}
                  />
                  <button className={`px-3 py-1.5 rounded-full ${accent}`} onClick={() => void execute()} disabled={busy}>
                    {busy ? "Running…" : "Compile & run"}
                  </button>
                </div>
                {runOut && <pre className="text-base">{runOut}</pre>}
                <pre className="text-xs whitespace-pre-wrap">{compiled.wasm ? hexDump(compiled.wasm.bytes) : ""}</pre>
              </div>
            )}

            {tab === "human" && view && (
              <div className="space-y-4">
                <pre className="whitespace-pre-wrap">{view.pseudocode}</pre>
                <pre className="whitespace-pre-wrap">{view.auditText}</pre>
              </div>
            )}

            {tab === "sim" && (
              <div>
                {sim && sim.runs > 0 ? (
                  <pre className="whitespace-pre-wrap">{JSON.stringify(sim, null, 2)}</pre>
                ) : (
                  <p className={muted}>This module has no `sim` block. Load Durable billing.</p>
                )}
              </div>
            )}
          </div>
        </section>
      </main>
    </div>
  );
}
