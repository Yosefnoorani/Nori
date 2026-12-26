import {
  applyFixes,
  checkSource,
  explainDiagnostic,
  formatSource,
  parse,
  type Diagnostic,
} from "@verlo/core";

interface JsonRpcMessage {
  jsonrpc: "2.0";
  id?: number | string | null;
  method?: string;
  params?: Record<string, unknown>;
}

interface LspPosition { line: number; character: number; }
interface LspRange { start: LspPosition; end: LspPosition; }
interface LspDiagnostic { range: LspRange; severity: number; code: string; source: string; message: string; }
interface OpenDoc { uri: string; text: string; version: number; diagnostics: Diagnostic[]; }

function toRange(d: Diagnostic): LspRange {
  const sLine = Math.max(0, (d.span?.startLine ?? d.line) - 1);
  const sCol = Math.max(0, (d.span?.startCol ?? d.col) - 1);
  const eLine = Math.max(sLine, (d.span?.endLine ?? d.line) - 1);
  const eCol = Math.max(sCol + 1, (d.span?.endCol ?? d.col + 1) - 1);
  return { start: { line: sLine, character: sCol }, end: { line: eLine, character: eCol } };
}

function toLspDiagnostics(diags: Diagnostic[]): LspDiagnostic[] {
  return diags
    .filter((d) => d.code !== "OK" && (d.status === "error" || d.status === "warning"))
    .map((d) => ({
      range: toRange(d),
      severity: d.status === "error" ? 1 : 2,
      code: d.code,
      source: "verlo",
      message: d.fix_hint ? d.message + " (" + d.fix_hint + ")" : d.message,
    }));
}

function splitLines(text: string): string[] { return text.split(/\r?\n/); }

function fullDocRange(text: string): LspRange {
  const lines = splitLines(text);
  const lastLine = Math.max(0, lines.length - 1);
  return { start: { line: 0, character: 0 }, end: { line: lastLine, character: (lines[lastLine] ?? "").length } };
}

function wordAt(text: string, pos: LspPosition): string {
  const line = splitLines(text)[pos.line] ?? "";
  if (!line) return "";
  let s = Math.min(pos.character, line.length);
  let e = s;
  const isWord = (ch: string) => /[A-Za-z0-9_.]/.test(ch);
  while (s > 0 && isWord(line[s - 1]!)) s--;
  while (e < line.length && isWord(line[e]!)) e++;
  return line.slice(s, e);
}

function patchToTextEdit(text: string, startLine: number, endLine: number, replacement: string) {
  const lines = splitLines(text);
  const s = Math.max(0, startLine - 1);
  const e = Math.min(lines.length - 1, endLine - 1);
  return {
    range: { start: { line: s, character: 0 }, end: { line: e, character: (lines[e] ?? "").length } },
    newText: replacement,
  };
}

function rangesOverlap(a: LspRange, b: LspRange): boolean {
  if (a.end.line < b.start.line || b.end.line < a.start.line) return false;
  if (a.end.line === b.start.line && a.end.character < b.start.character) return false;
  if (b.end.line === a.start.line && b.end.character < a.start.character) return false;
  return true;
}

export function startLspServer(
  input: NodeJS.ReadableStream = process.stdin,
  output: NodeJS.WritableStream = process.stdout,
): { stop: () => void } {
  const docs = new Map<string, OpenDoc>();
  let stopped = false;
  let buffer = Buffer.alloc(0);

  const send = (payload: Record<string, unknown>): void => {
    const json = JSON.stringify({ jsonrpc: "2.0", ...payload });
    output.write("Content-Length: " + Buffer.byteLength(json, "utf8") + "\r\n\r\n" + json);
  };

  const reply = (id: number | string | null | undefined, result: unknown): void => {
    send({ id: id ?? null, result });
  };

  const publish = (doc: OpenDoc): void => {
    const res = checkSource(doc.text);
    doc.diagnostics = res.diagnostics;
    send({
      method: "textDocument/publishDiagnostics",
      params: { uri: doc.uri, version: doc.version, diagnostics: toLspDiagnostics(res.diagnostics) },
    });
  };

  const handleHover = (doc: OpenDoc, pos: LspPosition): { contents: { kind: "markdown"; value: string } } | null => {
    const word = wordAt(doc.text, pos);
    const diagInfo = explainDiagnostic(word);
    if (diagInfo) {
      return {
        contents: {
          kind: "markdown",
          value: "**" + diagInfo.code + "** — " + diagInfo.title + "\n\n" + diagInfo.summary + "\n\n**Fix:** " + diagInfo.fix,
        },
      };
    }
    const lineDiag = doc.diagnostics.find((d) => d.code !== "OK" && d.line === pos.line + 1);
    if (lineDiag) {
      const info = explainDiagnostic(lineDiag.code);
      if (info) {
        return {
          contents: {
            kind: "markdown",
            value: "**" + info.code + "**: " + lineDiag.message + "\n\n" + info.summary + "\n\n**Fix:** " + info.fix,
          },
        };
      }
    }
    if (word) {
      const parsed = parse(doc.text);
      if (parsed.ast) {
        const fn = parsed.ast.decls.find((d) => d.kind === "fn" && d.name === word);
        if (fn && fn.kind === "fn") {
          const params = fn.params.map((p) => (p.cap ? "cap " : "") + p.name).join(", ");
          const mode = "@mode(mem=" + fn.mode.mem + ", fx=" + fn.mode.fx + ", conc=" + fn.mode.conc + ")";
          const intent = fn.intent ? "\n\n" + fn.intent : "";
          const contracts = fn.contracts.length
            ? "\n\n" + fn.contracts.map((c) => "@" + c.kind + " " + c.expr).join("\n")
            : "";
          return {
            contents: {
              kind: "markdown",
              value: "```verlo\n" + mode + "\nfn " + fn.name + "(" + params + ")\n```" + intent + contracts,
            },
          };
        }
      }
    }
    return null;
  };

  const handleMessage = (msg: JsonRpcMessage): void => {
    const method = msg.method;
    const params = msg.params ?? {};

    if (method === "initialize") {
      reply(msg.id, {
        capabilities: {
          textDocumentSync: 1,
          codeActionProvider: { codeActionKinds: ["quickfix", "source.fixAll.verlo"] },
          documentFormattingProvider: true,
          hoverProvider: true,
        },
        serverInfo: { name: "verlo-lsp", version: "0.1.0" },
      });
      return;
    }
    if (method === "initialized") return;
    if (method === "shutdown") { reply(msg.id, null); return; }
    if (method === "exit") { stopped = true; process.exitCode = 0; return; }

    if (method === "textDocument/didOpen") {
      const td = params.textDocument as { uri: string; text: string; version?: number } | undefined;
      if (!td) return;
      const doc: OpenDoc = { uri: td.uri, text: td.text, version: td.version ?? 1, diagnostics: [] };
      docs.set(td.uri, doc);
      publish(doc);
      return;
    }
    if (method === "textDocument/didChange") {
      const td = params.textDocument as { uri: string; version?: number } | undefined;
      const changes = params.contentChanges as Array<{ text: string }> | undefined;
      if (!td || !changes?.length) return;
      const doc = docs.get(td.uri);
      if (!doc) return;
      doc.text = changes[changes.length - 1]!.text;
      doc.version = td.version ?? doc.version + 1;
      publish(doc);
      return;
    }
    if (method === "textDocument/didClose") {
      const td = params.textDocument as { uri: string } | undefined;
      if (!td) return;
      docs.delete(td.uri);
      send({ method: "textDocument/publishDiagnostics", params: { uri: td.uri, diagnostics: [] } });
      return;
    }
    if (method === "textDocument/codeAction") {
      const td = params.textDocument as { uri: string } | undefined;
      const range = params.range as LspRange | undefined;
      const doc = td ? docs.get(td.uri) : undefined;
      if (!doc || !td) { reply(msg.id, []); return; }
      const actions: Array<Record<string, unknown>> = [];
      for (const d of doc.diagnostics) {
        if (!d.fix || d.code === "OK") continue;
        if (range && !rangesOverlap(toRange(d), range)) continue;
        actions.push({
          title: "Fix " + d.code + ": " + (d.fix_hint || d.message),
          kind: "quickfix",
          diagnostics: toLspDiagnostics([d]),
          edit: { changes: { [td.uri]: [patchToTextEdit(doc.text, d.fix.startLine, d.fix.endLine, d.fix.replacement)] } },
        });
      }
      const fixed = applyFixes(doc.text);
      if (fixed.applied > 0 && fixed.source !== doc.text) {
        actions.push({
          title: "Fix all Verlo issues (" + fixed.applied + ")",
          kind: "source.fixAll.verlo",
          edit: { changes: { [td.uri]: [{ range: fullDocRange(doc.text), newText: fixed.source }] } },
        });
      }
      reply(msg.id, actions);
      return;
    }
    if (method === "textDocument/formatting") {
      const td = params.textDocument as { uri: string } | undefined;
      const doc = td ? docs.get(td.uri) : undefined;
      if (!doc) { reply(msg.id, []); return; }
      const formatted = formatSource(doc.text);
      reply(msg.id, formatted === doc.text ? [] : [{ range: fullDocRange(doc.text), newText: formatted }]);
      return;
    }
    if (method === "textDocument/hover") {
      const td = params.textDocument as { uri: string } | undefined;
      const pos = params.position as LspPosition | undefined;
      const doc = td ? docs.get(td.uri) : undefined;
      if (!doc || !pos) { reply(msg.id, null); return; }
      reply(msg.id, handleHover(doc, pos));
      return;
    }
    if (msg.id !== undefined) {
      send({ id: msg.id, error: { code: -32601, message: "Method not found: " + (method ?? "") } });
    }
  };

  const onData = (chunk: Buffer | string): void => {
    if (stopped) return;
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    buffer = Buffer.concat([buffer, buf]);
    while (!stopped) {
      const sep = buffer.indexOf("\r\n\r\n");
      if (sep < 0) break;
      const header = buffer.subarray(0, sep).toString("ascii");
      const m = /Content-Length:\s*(\d+)/i.exec(header);
      if (!m) { buffer = buffer.subarray(sep + 4); continue; }
      const len = Number(m[1]);
      const end = sep + 4 + len;
      if (buffer.length < end) break;
      const body = buffer.subarray(sep + 4, end).toString("utf8");
      buffer = buffer.subarray(end);
      try { handleMessage(JSON.parse(body) as JsonRpcMessage); }
      catch (err) { send({ id: null, error: { code: -32700, message: err instanceof Error ? err.message : String(err) } }); }
    }
  };

  input.on("data", onData);
  return { stop: () => { stopped = true; input.off("data", onData); } };
}
