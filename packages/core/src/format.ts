interface Piece {
  kind: "tok" | "comment";
  text: string;
}

const TYPE_HEADS = new Set([
  "slice", "secret", "result", "Table", "DbRead", "LlmCap", "ai.infer",
]);

const CMP = new Set([">=", "<=", "==", "!=", ">", "<", "->"]);

function isWord(text: string): boolean {
  return /^[%$@A-Za-z0-9_.]/.test(text) || /^"/.test(text) || /^-?[0-9]/.test(text);
}

function tokenizeLine(line: string): Piece[] {
  const pieces: Piece[] = [];
  let i = 0;
  while (i < line.length) {
    const ch = line[i]!;
    if (ch === " " || ch === "\t") {
      i++;
      continue;
    }
    if ((ch === "/" && line[i + 1] === "/") || ch === "#") {
      pieces.push({ kind: "comment", text: line.slice(i).trimEnd() });
      break;
    }
    if (ch === '"') {
      let j = i + 1;
      let s = '"';
      while (j < line.length) {
        const c = line[j]!;
        s += c;
        if (c === "\\" && j + 1 < line.length) {
          s += line[j + 1]!;
          j += 2;
          continue;
        }
        j++;
        if (c === '"') break;
      }
      pieces.push({ kind: "tok", text: s });
      i = j;
      continue;
    }
    const two = line.slice(i, i + 2);
    if (two === ">=" || two === "<=" || two === "==" || two === "!=" || two === "->") {
      pieces.push({ kind: "tok", text: two });
      i += 2;
      continue;
    }
    if ("{}()[]<>,:=$@%".includes(ch) || ch === ">" || ch === ".") {
      pieces.push({ kind: "tok", text: ch });
      i++;
      continue;
    }
    if (ch === "-" && /[0-9]/.test(line[i + 1] ?? "")) {
      let j = i + 1;
      while (/[0-9]/.test(line[j] ?? "")) j++;
      if (line[j] === "." && /[0-9]/.test(line[j + 1] ?? "")) {
        j++;
        while (/[0-9]/.test(line[j] ?? "")) j++;
      }
      pieces.push({ kind: "tok", text: line.slice(i, j) });
      i = j;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      let j = i;
      while (/[0-9]/.test(line[j] ?? "")) j++;
      if (line[j] === "." && /[0-9]/.test(line[j + 1] ?? "")) {
        j++;
        while (/[0-9]/.test(line[j] ?? "")) j++;
      }
      pieces.push({ kind: "tok", text: line.slice(i, j) });
      i = j;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let j = i;
      while (/[A-Za-z0-9_.]/.test(line[j] ?? "")) j++;
      pieces.push({ kind: "tok", text: line.slice(i, j) });
      i = j;
      continue;
    }
    pieces.push({ kind: "tok", text: ch });
    i++;
  }
  return pieces;
}

function formatPieces(pieces: Piece[]): string {
  const tokens = pieces.filter((p) => p.kind === "tok").map((p) => p.text);
  const comment = pieces.find((p) => p.kind === "comment")?.text ?? "";
  if (tokens.length === 0) return comment;

  let out = "";
  let paren = 0;
  let typeDepth = 0;
  let attrArgs = false;
  let prev = "";

  const tightEq = () => attrArgs || typeDepth > 0;

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    const next = tokens[i + 1] ?? "";
    if (tok === "(") {
      if (prev.startsWith("@") || prev === "mode" || prev === "policy" || prev === "runs" || prev === "seed" || prev === "faults" || prev === "compat") {
        attrArgs = true;
      }
      paren++;
    }

    let space = false;
    if (prev) {
      if (tok === "," || tok === ")" || tok === "}" || tok === "]" || tok === ":") space = false;
      else if (prev === "(" || prev === "[" || prev === "$" || prev === "@" || prev === "%" || prev === ".") space = false;
      else if (tok === ".") space = false;
      else if (tok === "(" && (isWord(prev) || prev === ")")) space = false;
      else if (tok === "<" && (TYPE_HEADS.has(prev) || prev.endsWith(".infer"))) space = false;
      else if (prev === "<" && typeDepth > 0) space = false;
      else if (tok === ">" && typeDepth > 0) space = false;
      else if ((prev === "=" || tok === "=") && tightEq()) space = false;
      else if (CMP.has(prev) || CMP.has(tok) || prev === "=" || tok === "=") space = true;
      else if (prev === ",") space = true;
      else if (prev === ":") space = true;
      else if (prev === ")" || prev === "]" || prev === "}") space = tok !== "," && tok !== ")" && tok !== ">" ;
      else if (isWord(prev) && (isWord(tok) || tok === "{" || tok === "@" || tok.startsWith("@"))) space = true;
      else space = true;
      if (tok === "{") space = true;
      if (prev === "{") space = true;
    }

    if (tok === "<" && (TYPE_HEADS.has(prev) || prev.endsWith(".infer") || typeDepth > 0)) typeDepth++;
    if (tok === ">" && typeDepth > 0) typeDepth--;

    if (space) out += " ";
    out += tok;
    prev = tok;

    if (tok === ")") {
      paren = Math.max(0, paren - 1);
      if (paren === 0) attrArgs = false;
    }
    void next;
  }

  if (comment) out += (out ? "  " : "") + comment;
  return out;
}

function braceDelta(line: string): number {
  let delta = 0;
  let i = 0;
  while (i < line.length) {
    const ch = line[i]!;
    if (ch === '"') {
      i++;
      while (i < line.length) {
        if (line[i] === "\\") {
          i += 2;
          continue;
        }
        if (line[i] === '"') {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if ((ch === "/" && line[i + 1] === "/") || ch === "#") break;
    if (ch === "{") delta++;
    if (ch === "}") delta--;
    i++;
  }
  return delta;
}

function startsWithClose(line: string): boolean {
  return line.trimStart().startsWith("}");
}

function isContractAttr(line: string): boolean {
  return /^@(pre|post)\b/.test(line.trim());
}

function isFnAttr(line: string): boolean {
  return /^@(mode|policy|durable|intent|pre|post)\b/.test(line.trim());
}

function isTopLevelStart(line: string): boolean {
  const t = line.trim();
  return /^(mod|schema|table|query|frame|route|connector|fn|sim|cap)\b/.test(t)
    || /^@(intent|compat|mode|policy|durable)\b/.test(t);
}

function expandBraces(line: string): string[] {
  const pieces = tokenizeLine(line);
  const tokens = pieces.filter((p) => p.kind === "tok");
  if (tokens.length <= 1) return [line];
  const hasOpen = tokens.some((t) => t.text === "{");
  const hasClose = tokens.some((t) => t.text === "}");
  if (!hasOpen && !hasClose) return [line];
  if (tokens.length === 1) return [line];
  if (tokens[0]?.text === "{" && tokens.length === 1) return [line];
  if (tokens[tokens.length - 1]?.text === "{" && tokens.filter((t) => t.text === "{").length === 1 && !hasClose) {
    return [line];
  }
  if (tokens[0]?.text === "}" && tokens.length === 1) return [line];

  const comment = pieces.find((p) => p.kind === "comment");
  const lines: string[] = [];
  let current: Piece[] = [];
  for (const p of pieces) {
    if (p.kind === "comment") {
      current.push(p);
      continue;
    }
    if (p.text === "{") {
      if (current.length) lines.push(formatPieces(current));
      lines.push("{");
      current = [];
      continue;
    }
    if (p.text === "}") {
      if (current.length) lines.push(formatPieces(current));
      lines.push("}");
      current = [];
      continue;
    }
    current.push(p);
  }
  if (current.length) lines.push(formatPieces(current));
  if (comment && lines.length) {
    const last = lines[lines.length - 1]!;
    if (!last.includes("//") && !last.includes("#")) lines[lines.length - 1] = `${last}  ${comment.text}`;
  }
  return lines.length ? lines : [line];
}

function indentFor(line: string, depth: number): number {
  if (isContractAttr(line) && depth === 0) return 1;
  if (startsWithClose(line)) return Math.max(depth - 1, 0);
  return Math.max(depth, 0);
}

export function formatSource(source: string): string {
  try {
    return formatSourceInner(source);
  } catch {
    return source.endsWith("\n") || source.length === 0 ? source : `${source}\n`;
  }
}

function formatSourceInner(source: string): string {
  const rawLines = source.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  if (rawLines.length && rawLines[rawLines.length - 1] === "") rawLines.pop();

  const logical: string[] = [];
  for (const raw of rawLines) {
    const trimmed = raw.trim();
    if (!trimmed) {
      logical.push("");
      continue;
    }
    if (trimmed.startsWith("//") || trimmed.startsWith("#")) {
      logical.push(trimmed);
      continue;
    }
    const expanded = expandBraces(raw);
    for (const part of expanded) logical.push(part);
  }

  const formatted: string[] = [];
  let depth = 0;
  for (const line of logical) {
    if (line === "") {
      formatted.push("");
      continue;
    }
    const pretty = line.startsWith("//") || line.startsWith("#") ? line : formatPieces(tokenizeLine(line));
    const indent = indentFor(pretty, depth);
    formatted.push(`${"  ".repeat(indent)}${pretty}`.trimEnd());
    depth += braceDelta(pretty);
    if (depth < 0) depth = 0;
  }

  const collapsed: string[] = [];
  for (const line of formatted) {
    if (line === "" && (collapsed.length === 0 || collapsed[collapsed.length - 1] === "")) continue;
    collapsed.push(line);
  }
  while (collapsed.length && collapsed[collapsed.length - 1] === "") collapsed.pop();

  const grouped: string[] = [];
  let depth2 = 0;
  for (let i = 0; i < collapsed.length; i++) {
    const line = collapsed[i]!;
    if (line === "") continue;
    const atTop = depth2 === 0 && !startsWithClose(line);
    if (atTop && grouped.length > 0 && isTopLevelStart(line)) {
      const prev = grouped[grouped.length - 1]!;
      const fnContinues = /^fn\b/.test(line.trim()) && isFnAttr(prev);
      const attrContinues = isFnAttr(line) && (isFnAttr(prev) || /^fn\b/.test(prev.trim()));
      const moduleIntent = /^@intent\b/.test(prev.trim()) && !isFnAttr(grouped[grouped.length - 2] ?? "");
      if ((!fnContinues && !attrContinues) || moduleIntent) {
        if (grouped[grouped.length - 1] !== "") grouped.push("");
      }
    }
    grouped.push(line);
    depth2 += braceDelta(line);
    if (depth2 < 0) depth2 = 0;
  }

  return grouped.join("\n") + "\n";
}
