/**
 * The parts of a reply drawn differently: prose, headings, lists, quotes, tables, rules and code.
 * A port of the phone's `MarkdownBlocks`. Not a Markdown engine: it splits a reply where the look
 * changes and leaves inline formatting to `inlineSpans`. An unclosed fence runs to the end, so a
 * reply that is still arriving never loses its code.
 */
import { displayMath, maskInline, type MathSpan } from "./markdown-math.ts";

export type ListMarker = { kind: "bullet" } | { kind: "number"; value: number };

export type MarkdownBlock =
  | MathSpan
  | { kind: "paragraph"; text: string }
  | { kind: "heading"; level: 1 | 2 | 3; text: string }
  | { kind: "listItem"; marker: ListMarker; depth: number; text: string }
  | { kind: "quote"; text: string }
  | { kind: "table"; header: string[]; rows: string[][] }
  | { kind: "rule" }
  | { kind: "code"; language: string | null; text: string };

export function parseMarkdown(text: string): MarkdownBlock[] {
  const lines = text.split("\n");
  const displays = displayMath(lines);
  const blocks: MarkdownBlock[] = [];
  let paragraph: string[] = [];
  let quote: string[] = [];

  const flushParagraph = () => {
    const joined = paragraph.join("\n").trim();
    if (joined) blocks.push({ kind: "paragraph", text: joined });
    paragraph = [];
  };
  const flushQuote = () => {
    const joined = quote.join("\n").trim();
    if (joined) blocks.push({ kind: "quote", text: joined });
    quote = [];
  };
  const flush = () => {
    flushParagraph();
    flushQuote();
  };

  let index = 0;
  while (index < lines.length) {
    const line = lines[index]!;
    const trimmed = line.trim();
    const math = displays.get(index);
    let header: string[] | null;
    index += 1;

    if (math) {
      flush();
      blocks.push(math.span);
      index = math.end;
    } else if (trimmed.startsWith("```")) {
      flush();
      const language = trimmed.slice(3).trim();
      const code: string[] = [];
      while (index < lines.length && !lines[index]!.trim().startsWith("```")) {
        code.push(lines[index]!);
        index += 1;
      }
      index += 1; // the closing fence, if there is one
      blocks.push({ kind: "code", language: language || null, text: code.join("\n") });
    } else if (trimmed.startsWith(">")) {
      flushParagraph();
      const rest = trimmed.slice(1);
      quote.push(rest.startsWith(" ") ? rest.slice(1) : rest);
    } else if (!trimmed) {
      flush();
    } else if (isRule(trimmed)) {
      flush();
      blocks.push({ kind: "rule" });
    } else if (heading(trimmed)) {
      flush();
      blocks.push(heading(trimmed)!);
    } else if (listItem(line)) {
      flush();
      blocks.push(listItem(line)!);
    } else if (index < lines.length && (header = cells(trimmed)) && isTableSeparator(lines[index]!.trim(), header.length)) {
      flush();
      index += 1;
      const rows: string[][] = [];
      while (index < lines.length && !displays.has(index)) {
        const row = cells(lines[index]!.trim(), 1);
        if (!row) break;
        rows.push(fit(row, header.length));
        index += 1;
      }
      blocks.push({ kind: "table", header, rows });
    } else {
      flushQuote();
      paragraph.push(line);
    }
  }
  flush();
  return blocks;
}

function heading(line: string): MarkdownBlock | null {
  const hashes = /^#*/.exec(line)![0].length;
  if (hashes < 1 || hashes > 3 || line[hashes] !== " ") return null;
  const text = line.slice(hashes).trim();
  return text ? { kind: "heading", level: hashes as 1 | 2 | 3, text } : null;
}

/** A list item, its depth from the indentation: two spaces (or a tab) a level. */
function listItem(line: string): MarkdownBlock | null {
  const indent = /^[ \t]*/.exec(line)![0];
  const width = [...indent].reduce((sum, character) => sum + (character === "\t" ? 4 : 1), 0);
  const depth = Math.min(Math.floor(width / 2), 6);
  const rest = line.slice(indent.length);
  for (const marker of ["- ", "* ", "+ ", "• "]) {
    if (rest.startsWith(marker)) {
      const text = rest.slice(marker.length).trim();
      return text ? { kind: "listItem", marker: { kind: "bullet" }, depth, text } : null;
    }
  }
  const numbered = /^(\d{1,9})[.)] (.*)$/.exec(rest);
  if (numbered) {
    const text = numbered[2]!.trim();
    return text ? { kind: "listItem", marker: { kind: "number", value: Number(numbered[1]) }, depth, text } : null;
  }
  return null;
}

/** `---`, `***` or `___`, three or more, spaces allowed between. */
function isRule(line: string): boolean {
  const marks = line.replaceAll(" ", "");
  return marks.length >= 3 && "-*_".includes(marks[0]!) && [...marks].every(mark => mark === marks[0]);
}

/** Split at structural pipes, keeping the original math and code source in each cell. */
function cells(line: string, minimum = 2): string[] | null {
  if (!line.includes("|")) return null;
  const mask = /[`$\\]/.test(line) ? maskInline(line).mask : line;
  if (!mask.includes("|")) return null;
  const start = mask.startsWith("|") ? 1 : 0;
  const end = mask.endsWith("|") ? mask.length - 1 : mask.length;
  const found: string[] = [];
  let from = start;
  for (let at = start; at < end; at += 1) {
    if (mask[at] !== "|") continue;
    found.push(line.slice(from, at).trim());
    from = at + 1;
  }
  found.push(line.slice(from, end).trim());
  return found.length >= minimum ? found : null;
}

function isTableSeparator(line: string, columns: number): boolean {
  const found = cells(line);
  return found !== null && found.length === columns && found.every(cell => /^:?-+:?$/.test(cell));
}

function fit(row: string[], columns: number): string[] {
  return row.length >= columns ? row.slice(0, columns) : [...row, ...Array<string>(columns - row.length).fill("")];
}

/**
 * A run of a line with one look: plain, code, math, or bold, italic and links holding runs of their
 * own (`**`x`**`, `[`file`](url)`). Links are kept for http and https only; any other target
 * (a relative path, `javascript:`) leaves just the label. Plain web URLs are linked too.
 */
export type InlineSpan =
  | MathSpan
  | { kind: "text"; text: string }
  | { kind: "code"; text: string }
  | { kind: "strong"; children: InlineSpan[] }
  | { kind: "emphasis"; children: InlineSpan[] }
  | { kind: "link"; children: InlineSpan[]; href: string };

const inlinePattern = /\*\*(.+?)\*\*|__(.+?)__|\*([^*\s](?:[^*]*[^*\s])?)\*|(?<![\w])_([^_\s](?:[^_]*[^_\s])?)_(?![\w])|(?<!\\)\[([^\]]+)\]\(([^)\s]+)\)|(?<![\p{L}\p{N}_@:/\\])((?:https?:\/\/|www\.)[^\s<>"'`\uFFFC\u0000-\u0020\u007f]+)/dgiu;

/** Keep sentence punctuation outside links, but retain balanced URL/IPv6 delimiters. */
function webLink(source: string): { text: string; href: string } | undefined {
  const closing = new Map([["(", ")"], ["[", "]"], ["{", "}"]]);
  const surplus = new Map([[")", 0], ["]", 0], ["}", 0]]);
  for (const character of source) {
    const close = closing.get(character);
    if (close) surplus.set(close, (surplus.get(close) ?? 0) - 1);
    else if (surplus.has(character)) surplus.set(character, (surplus.get(character) ?? 0) + 1);
  }
  let end = source.length;
  while (end > 0) {
    const last = source.charAt(end - 1);
    if (/[.,;:!?]/.test(last)) end -= 1;
    else if ((surplus.get(last) ?? 0) > 0) {
      surplus.set(last, (surplus.get(last) ?? 0) - 1);
      end -= 1;
    } else break;
  }
  const text = source.slice(0, end);
  const href = /^www\./i.test(text) ? `https://${text}` : text;
  try {
    const url = new URL(href);
    if (!["http:", "https:"].includes(url.protocol) || !url.hostname) return;
  } catch { return; }
  return { href, text };
}

export function inlineSpans(text: string): InlineSpan[] {
  const { mask, atoms } = maskInline(text);
  const entries = atoms.entries();
  let atom = entries.next();

  // All recursive ranges and plain runs are visited in source order.
  function appendPlain(spans: InlineSpan[], start: number, end: number) {
    while (!atom.done && atom.value[0] < end) {
      const [at, { span, end: after }] = atom.value;
      atom = entries.next();
      if (at < start) continue;
      if (at > start) spans.push({ kind: "text", text: text.slice(start, at) });
      spans.push(span);
      start = after;
    }
    if (start < end) spans.push({ kind: "text", text: text.slice(start, end) });
  }

  function parse(start: number, end: number, allowLinks = true): InlineSpan[] {
    const spans: InlineSpan[] = [];
    let last = start;
    for (const match of mask.slice(start, end).matchAll(inlinePattern)) {
      const [whole, strong, strongAlt, emphasis, emphasisAlt, label, , automatic] = match.indices!;
      const at = start + whole![0];
      const after = start + whole![1];
      if (automatic) {
        const link = allowLinks && webLink(text.slice(at, after));
        if (link) {
          appendPlain(spans, last, at);
          spans.push({ kind: "link", href: link.href, children: [{ kind: "text", text: link.text }] });
          last = at + link.text.length;
        }
        continue;
      }
      const href = label && text.slice(start + match.indices![6]![0], start + match.indices![6]![1]);
      // The mask is for labels and prose, not link destinations.
      if (href && /[)\s]/.test(href)) continue;
      appendPlain(spans, last, at);
      const child = strong ?? strongAlt ?? emphasis ?? emphasisAlt ?? label!;
      const children = parse(start + child[0], start + child[1], allowLinks && !label);
      if (strong || strongAlt) spans.push({ kind: "strong", children });
      else if (emphasis || emphasisAlt) spans.push({ kind: "emphasis", children });
      else if (allowLinks && href && /^https?:\/\//i.test(href)) spans.push({ kind: "link", children, href });
      else spans.push(...children);
      last = after;
    }
    appendPlain(spans, last, end);
    return spans;
  }

  return parse(0, text.length);
}
