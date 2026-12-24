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

const SINGLE: Record<number, TokenKind> = {
  123: "lbrace",
  125: "rbrace",
  40: "lparen",
  41: "rparen",
  60: "langle",
  62: "rangle",
  44: "comma",
  58: "colon",
  61: "eq",
  46: "dot",
  36: "dollar",
};

export class LexError extends Error {
  constructor(message: string, readonly line: number, readonly col: number) {
    super(message);
  }
}

function isDigit(c: number): boolean {
  return c >= 48 && c <= 57;
}

function isIdentStart(c: number): boolean {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
}

function isIdentCont(c: number): boolean {
  return isIdentStart(c) || isDigit(c) || c === 46;
}

function isAttrCont(c: number): boolean {
  return isIdentStart(c) || isDigit(c);
}

export function lex(source: string): Token[] {
  const tokens: Token[] = [];
  const n = source.length;
  let i = 0;
  let line = 1;
  let col = 1;

  const peekCode = (off = 0) => (i + off < n ? source.charCodeAt(i + off) : -1);

  const advance = () => {
    const c = source.charCodeAt(i);
    i++;
    if (c === 10) {
      line++;
      col = 1;
    } else {
      col++;
    }
    return c;
  };

  while (i < n) {
    const ch = peekCode();
    if (ch === 32 || ch === 9 || ch === 13 || ch === 10) {
      advance();
      continue;
    }
    if (ch === 47 && peekCode(1) === 47) {
      while (i < n && peekCode() !== 10) advance();
      continue;
    }
    if (ch === 35) {
      while (i < n && peekCode() !== 10) advance();
      continue;
    }

    const startLine = line;
    const startCol = col;

    if (ch === 34) {
      advance();
      let s = "";
      let chunk = i;
      while (i < n && peekCode() !== 34) {
        const c = peekCode();
        if (c === 10) throw new LexError("unterminated string", startLine, startCol);
        if (c === 92) {
          s += source.slice(chunk, i);
          advance();
          const esc = advance();
          s += esc === 110 ? "\n" : esc === 116 ? "\t" : String.fromCharCode(esc);
          chunk = i;
        } else {
          advance();
        }
      }
      if (peekCode() !== 34) throw new LexError("unterminated string", startLine, startCol);
      s += source.slice(chunk, i);
      advance();
      tokens.push({ kind: "string", value: s, line: startLine, col: startCol });
      continue;
    }

    if (ch === 37) {
      advance();
      const start = i;
      while (isDigit(peekCode())) advance();
      if (i === start) throw new LexError("expected SSA index after %", startLine, startCol);
      tokens.push({ kind: "ssa", value: source.slice(start, i), line: startLine, col: startCol });
      continue;
    }

    if (ch === 64) {
      advance();
      const start = i;
      while (isAttrCont(peekCode())) advance();
      const name = source.slice(start, i);
      if (!ATTRS.has(name)) throw new LexError(`unknown attribute @${name}`, startLine, startCol);
      tokens.push({ kind: "attr", value: name, line: startLine, col: startCol });
      continue;
    }

    if (ch === 45 && peekCode(1) === 62) {
      advance();
      advance();
      tokens.push({ kind: "arrow", value: "->", line: startLine, col: startCol });
      continue;
    }

    if (ch === 62 && peekCode(1) === 61) {
      advance(); advance();
      tokens.push({ kind: "cmp", value: ">=", line: startLine, col: startCol });
      continue;
    }
    if (ch === 60 && peekCode(1) === 61) {
      advance(); advance();
      tokens.push({ kind: "cmp", value: "<=", line: startLine, col: startCol });
      continue;
    }
    if (ch === 61 && peekCode(1) === 61) {
      advance(); advance();
      tokens.push({ kind: "cmp", value: "==", line: startLine, col: startCol });
      continue;
    }
    if (ch === 33 && peekCode(1) === 61) {
      advance(); advance();
      tokens.push({ kind: "cmp", value: "!=", line: startLine, col: startCol });
      continue;
    }
    if (ch === 61) {
      advance();
      tokens.push({ kind: "eq", value: "=", line: startLine, col: startCol });
      continue;
    }

    if ((ch === 45 && isDigit(peekCode(1))) || isDigit(ch)) {
      const start = i;
      if (ch === 45) advance();
      while (isDigit(peekCode())) advance();
      if (peekCode() === 46 && isDigit(peekCode(1))) {
        advance();
        while (isDigit(peekCode())) advance();
      }
      tokens.push({ kind: "number", value: source.slice(start, i), line: startLine, col: startCol });
      continue;
    }

    if (isIdentStart(ch)) {
      const start = i;
      advance();
      while (isIdentCont(peekCode())) advance();
      tokens.push({ kind: "ident", value: source.slice(start, i), line: startLine, col: startCol });
      continue;
    }

    const kind = SINGLE[ch];
    if (kind) {
      advance();
      tokens.push({ kind, value: source[i - 1]!, line: startLine, col: startCol });
      continue;
    }

    throw new LexError(`unexpected character '${source[i]}'`, startLine, startCol);
  }

  tokens.push({ kind: "eof", value: "", line, col });
  return tokens;
}
