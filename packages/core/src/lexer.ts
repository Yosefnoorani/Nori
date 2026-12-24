export type TokenKind =
  | "ident"
  | "ssa"
  | "number"
  | "string"
  | "attr"
  | "lbrace"
  | "rbrace"
  | "lparen"
  | "rparen"
  | "langle"
  | "rangle"
  | "comma"
  | "colon"
  | "arrow"
  | "eq"
  | "cmp"
  | "dot"
  | "dollar"
  | "eof";

export interface Token {
  kind: TokenKind;
  value: string;
  line: number;
  col: number;
}

const ATTRS = new Set([
  "intent", "mode", "pre", "post", "compat", "policy", "durable",
  "runs", "seed", "faults",
]);

export class LexError extends Error {
  constructor(message: string, readonly line: number, readonly col: number) {
    super(message);
  }
}

export function lex(source: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  let line = 1;
  let col = 1;

  const peek = (n = 0) => source[i + n] ?? "";
  const advance = () => {
    const ch = source[i] ?? "";
    i++;
    if (ch === "\n") {
      line++;
      col = 1;
    } else {
      col++;
    }
    return ch;
  };

  while (i < source.length) {
    const ch = peek();
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      advance();
      continue;
    }
    if (ch === "/" && peek(1) === "/") {
      while (i < source.length && peek() !== "\n") advance();
      continue;
    }
    if (ch === "#") {
      while (i < source.length && peek() !== "\n") advance();
      continue;
    }

    const startLine = line;
    const startCol = col;

    if (ch === '"') {
      advance();
      let s = "";
      while (i < source.length && peek() !== '"') {
        if (peek() === "\n") throw new LexError("unterminated string", startLine, startCol);
        if (peek() === "\\") {
          advance();
          const esc = advance();
          s += esc === "n" ? "\n" : esc === "t" ? "\t" : esc;
        } else {
          s += advance();
        }
      }
      if (peek() !== '"') throw new LexError("unterminated string", startLine, startCol);
      advance();
      tokens.push({ kind: "string", value: s, line: startLine, col: startCol });
      continue;
    }

    if (ch === "%") {
      advance();
      let digits = "";
      while (/[0-9]/.test(peek())) digits += advance();
      if (!digits) throw new LexError("expected SSA index after %", startLine, startCol);
      tokens.push({ kind: "ssa", value: digits, line: startLine, col: startCol });
      continue;
    }

    if (ch === "@") {
      advance();
      let name = "";
      while (/[A-Za-z0-9_]/.test(peek())) name += advance();
      if (!ATTRS.has(name)) throw new LexError(`unknown attribute @${name}`, startLine, startCol);
      tokens.push({ kind: "attr", value: name, line: startLine, col: startCol });
      continue;
    }

    if (ch === "-" && peek(1) === ">") {
      advance();
      advance();
      tokens.push({ kind: "arrow", value: "->", line: startLine, col: startCol });
      continue;
    }

    if (ch === ">" && peek(1) === "=") {
      advance(); advance();
      tokens.push({ kind: "cmp", value: ">=", line: startLine, col: startCol });
      continue;
    }
    if (ch === "<" && peek(1) === "=") {
      advance(); advance();
      tokens.push({ kind: "cmp", value: "<=", line: startLine, col: startCol });
      continue;
    }
    if (ch === "=" && peek(1) === "=") {
      advance(); advance();
      tokens.push({ kind: "cmp", value: "==", line: startLine, col: startCol });
      continue;
    }
    if (ch === "!" && peek(1) === "=") {
      advance(); advance();
      tokens.push({ kind: "cmp", value: "!=", line: startLine, col: startCol });
      continue;
    }
    if (ch === "=") {
      advance();
      tokens.push({ kind: "eq", value: "=", line: startLine, col: startCol });
      continue;
    }

    if ((ch === "-" && /[0-9]/.test(peek(1))) || /[0-9]/.test(ch)) {
      let num = "";
      if (ch === "-") num += advance();
      while (/[0-9]/.test(peek())) num += advance();
      if (peek() === "." && /[0-9]/.test(peek(1))) {
        num += advance();
        while (/[0-9]/.test(peek())) num += advance();
      }
      tokens.push({ kind: "number", value: num, line: startLine, col: startCol });
      continue;
    }

    if (/[A-Za-z_]/.test(ch)) {
      let id = "";
      while (/[A-Za-z0-9_.]/.test(peek())) id += advance();
      tokens.push({ kind: "ident", value: id, line: startLine, col: startCol });
      continue;
    }

    const single: Record<string, TokenKind> = {
      "{": "lbrace",
      "}": "rbrace",
      "(": "lparen",
      ")": "rparen",
      "<": "langle",
      ">": "rangle",
      ",": "comma",
      ":": "colon",
      "=": "eq",
      ".": "dot",
      "$": "dollar",
    };
    const kind = single[ch];
    if (kind) {
      advance();
      tokens.push({ kind, value: ch, line: startLine, col: startCol });
      continue;
    }

    throw new LexError(`unexpected character '${ch}'`, startLine, startCol);
  }

  tokens.push({ kind: "eof", value: "", line, col });
  return tokens;
}
