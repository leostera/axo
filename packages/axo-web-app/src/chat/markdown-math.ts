export type MathSpan = { kind: "math"; text: string; source: string };

function isEscaped(text: string, index: number): boolean {
  let start = index;
  while (start > 0 && text[start - 1] === "\\") start -= 1;
  return (index - start) % 2 === 1;
}

/** Pair display delimiters in one pass. Unmatched openers leave ordinary Markdown untouched. */
export function displayMath(lines: string[]): Map<number, { end: number; span: MathSpan }> {
  const blocks = new Map<number, { end: number; span: MathSpan }>();
  let opener: { line: number; offset: number; close: "$$" | "\\]" } | undefined;
  let inFence = false;
  for (const [line, raw] of lines.entries()) {
    const trimmed = raw.trim();
    if (trimmed.startsWith("```")) {
      inFence = !inFence;
      opener = undefined;
      continue;
    }
    if (inFence) continue;

    const close = /^\$\$(?!\$)/.test(trimmed) ? "$$" : trimmed.startsWith("\\[") ? "\\]" : undefined;
    // A new opener starts fresh, except a bare $$ can close the previous block.
    if (close && !(trimmed === "$$" && opener?.close === "$$")) {
      opener = { line, offset: raw.length - raw.trimStart().length, close };
    }
    if (!opener) continue;

    const from = opener.line === line ? opener.offset + 2 : 0;
    const marker = displayCloser(raw, from, opener.close);
    if (marker === -1) continue;
    if (!raw.slice(marker + 2).trim()) {
      const source = opener.line === line
        ? raw.slice(opener.offset, marker + 2)
        : [lines[opener.line]!.slice(opener.offset), ...lines.slice(opener.line + 1, line), raw.slice(0, marker + 2)].join("\n");
      const text = source.slice(2, -2).trim();
      if (text) blocks.set(opener.line, { end: line + 1, span: { kind: "math", text, source } });
    }
    opener = undefined;
  }
  return blocks;
}

function displayCloser(line: string, from: number, close: "$$" | "\\]"): number {
  const pattern = close === "$$" ? /\$+/g : /\\\]/g;
  pattern.lastIndex = from;
  for (let match = pattern.exec(line); match; match = pattern.exec(line)) {
    if (match[0].length === 2 && !isEscaped(line, match.index)) return match.index;
  }
  return -1;
}

type DelimitedSpan = MathSpan | { kind: "code"; text: string };
type Token = { 0: string; index: number };

/** Math and code are opaque to emphasis and links. Keep original string offsets in the mask. */
export function maskInline(text: string): { mask: string; atoms: Map<number, { end: number; span: DelimitedSpan }> } {
  const tokens = [...text.matchAll(/`+|\$+|\\[()]|[\r\n]/g)];
  const codeEnds = indexCodeEnds(tokens);
  const pairs = new Map<number, { end: number; width: number; kind: DelimitedSpan["kind"] }>();
  let codeEnd = 0;
  let dollar: number | undefined;
  let paren: number | undefined;
  for (const { 0: token, index } of tokens) {
    if (index < codeEnd) continue;
    if (token === "\r" || token === "\n") {
      dollar = paren = undefined;
      continue;
    }
    if (isEscaped(text, index)) continue;
    if (token.startsWith("`")) {
      const end = codeEnds.get(index);
      if (end !== undefined) {
        codeEnd = end;
        pairs.set(index, { end, width: token.length, kind: "code" });
        // A code span can cross a line, but inline math cannot.
        if (/[\r\n]/.test(text.slice(index, end))) dollar = paren = undefined;
      }
    } else if (token === "\\(") {
      paren = index;
    } else if (token === "\\)") {
      if (paren !== undefined && /\S/.test(text.slice(paren + 2, index))) {
        pairs.set(paren, { end: index + 2, width: 2, kind: "math" });
      }
      paren = undefined;
    } else {
      // No whitespace against the inside edge; a digit after a closer usually starts a price.
      if (token === "$" && dollar !== undefined && index > dollar + 1
        && /\S/.test(text[index - 1]!) && !/[0-9]/.test(text[index + 1] ?? "")) {
        pairs.set(dollar, { end: index + 1, width: 1, kind: "math" });
        dollar = undefined;
      } else {
        dollar = token === "$" && /\S/.test(text[index + 1] ?? "") ? index : undefined;
      }
    }
  }

  const atoms = new Map<number, { end: number; span: DelimitedSpan }>();
  const parts: string[] = [];
  let last = 0;
  for (const { index } of tokens) {
    if (index < last) continue;
    const pair = pairs.get(index);
    if (!pair) continue;
    const { end, width, kind } = pair;
    const inner = text.slice(index + width, end - width);
    atoms.set(index, { end, span: kind === "math"
      ? { kind, text: inner, source: text.slice(index, end) }
      : { kind, text: inner } });
    parts.push(text.slice(last, index), "\uFFFC".repeat(end - index));
    last = end;
  }
  parts.push(text.slice(last));
  return { mask: parts.join(""), atoms };
}

function indexCodeEnds(tokens: Token[]): Map<number, number> {
  const backticks = new Map<number, number>();
  const ends = new Map<number, number>();
  // Each run can only close at the next backtick run of the same length.
  for (let i = tokens.length - 1; i >= 0; i -= 1) {
    const { 0: token, index } = tokens[i]!;
    if (!token.startsWith("`")) continue;
    const end = backticks.get(token.length);
    if (end !== undefined) ends.set(index, end);
    backticks.set(token.length, index + token.length);
  }
  return ends;
}
