import type { ToolActivity, ToolStatus } from "./transcript.ts";
import { toolSummary } from "./tool-labels.ts";

/**
 * Where a tool's row sits among the tools the agent used one after another, with nothing said in
 * between: they show as one block, headed by what they did together.
 */
export interface ToolGroupPlace {
  readonly id: string;
  readonly first: boolean;
  readonly last: boolean;
  /** Number of tools in this contiguous block. */
  readonly count: number;
  /** On the first row of a block of two or more: what the block did, as "Read 3 files, ran a command". */
  readonly title: string | null;
  /** Aggregate status across the block: failed > running > completed. */
  readonly status: ToolStatus;
  /** Whether a multi-tool block is currently expanded (always true for single-tool blocks). */
  readonly expanded: boolean;
  /** On the first row of a multi-tool block: tools carrying returned images, shown even while collapsed. */
  readonly images?: readonly ToolActivity[];
  /** On the first row of a multi-tool block: tools carrying saved file downloads, shown even while collapsed. */
  readonly files?: readonly ToolActivity[];
  /** Toggles a multi-tool block open or closed. */
  readonly toggle?: () => void;
  /** Pins a multi-tool block open (for example when the reader opens an inner tool row). */
  readonly pinOpen?: () => void;
}

/** One tool's row, in the order the transcript lists them, and whether it is a tool's. */
export interface Grouped<T> {
  readonly id?: string;
  readonly row: T;
  readonly tool: ToolActivity | null;
}

export interface ToolGroupOptions {
  readonly working?: boolean;
  readonly overrides?: ReadonlyMap<string, boolean>;
  readonly toggle?: (id: string) => void;
  readonly pinOpen?: (id: string) => void;
}

/** Each tool row's place in its block; null for every row that is not a tool's. */
export function toolGroups<T>(rows: readonly Grouped<T>[], options: ToolGroupOptions = {}): (ToolGroupPlace | null)[] {
  const places: (ToolGroupPlace | null)[] = rows.map(() => null);
  let start = 0;
  while (start < rows.length) {
    const startRow = rows[start];
    if (!startRow?.tool) {
      start += 1;
      continue;
    }
    let end = start;
    while (end + 1 < rows.length && rows[end + 1]?.tool) end += 1;
    const id = startRow.id ?? String(start);
    const tools: ToolActivity[] = [];
    for (let index = start; index <= end; index++) {
      const tool = rows[index]?.tool;
      if (tool) tools.push(tool);
    }
    const count = tools.length;
    const hasFailed = tools.some(tool => tool.status === "failed");
    const hasRunning = Boolean(options.working) && tools.some(tool => tool.status === "running");
    const status: ToolStatus = hasFailed ? "failed" : hasRunning ? "running" : "completed";
    const defaultExpanded = count <= 1 || hasFailed || hasRunning;
    const expanded = count <= 1 ? true : (options.overrides?.get(id) ?? defaultExpanded);
    const title = count > 1 ? toolGroupTitle(tools) : null;
    const groupImages = count > 1 ? tools.filter(tool => tool.images?.length) : [];
    const groupFiles = count > 1 ? tools.filter(tool => tool.files?.length) : [];
    const onToggle = options.toggle;
    const onPinOpen = options.pinOpen;
    const toggle = count > 1 && onToggle ? () => onToggle(id) : undefined;
    const pinOpen = count > 1 && onPinOpen ? () => onPinOpen(id) : undefined;
    for (let index = start; index <= end; index++) {
      places[index] = {
        id,
        first: index === start,
        last: index === end,
        count,
        title: index === start ? title : null,
        status,
        expanded,
        ...(index === start && groupImages.length ? { images: groupImages } : {}),
        ...(index === start && groupFiles.length ? { files: groupFiles } : {}),
        ...(toggle ? { toggle } : {}),
        ...(pinOpen ? { pinOpen } : {}),
      };
    }
    start = end + 1;
  }
  return places;
}

/** What a block of tools did, in the order it first did each thing: "Read 3 files, edited 2 files, ran 4 commands". */
export function toolGroupTitle(tools: readonly ToolActivity[]): string {
  const actions = new Map<string, { verb: string; one: string; many: string; things: Set<string>; count: number }>();
  for (const tool of tools) {
    const [verb, one, many] = action(tool);
    const key = `${verb} ${one} ${many}`;
    const entry = actions.get(key) ?? { verb, one, many, things: new Set<string>(), count: 0 };
    entry.count += 1;
    // A file edited twice is one file edited.
    if (tool.subtitle && many === "files") entry.things.add(tool.subtitle.split(" · ")[0]!);
    actions.set(key, entry);
  }
  // Bound the copy as well as its layout: no transcript can turn this into a wall of text.
  const entries = [...actions.values()];
  const visible = entries.slice(0, 3);
  const phrases: { verb: string; objects: string[]; named: boolean }[] = [];
  for (const { verb, one, many, things, count } of visible) {
    const n = things.size || count;
    const short = one.length > 48 ? `${one.slice(0, 47)}…` : one;
    const object = n === 1 ? short : many === "" ? `${short} ${n} times` : `${n} ${many}`;
    const previous = phrases.at(-1);
    if (many === "" && previous?.named && previous.verb === verb) previous.objects.push(object);
    else phrases.push({ verb, objects: [object], named: many === "" });
  }
  const sentence = phrases.map(({ verb, objects }) => `${verb} ${englishList(objects)}`).join(", ");
  const hidden = entries.slice(3).reduce((count, entry) => count + entry.count, 0);
  return sentence.charAt(0).toUpperCase() + sentence.slice(1) + (hidden ? ` · +${hidden} more` : "");
}

/** How a tool's work reads: its verb, and what it acts on, one and many. */
function action(tool: ToolActivity): [string, string, string] {
  switch (tool.name) {
    case "bash": return ["ran", "a command", "commands"];
    case "edit": return ["edited", "a file", "files"];
    case "write": return ["wrote", "a file", "files"];
    case "read": return ["read", "a file", "files"];
    case "codemode": case "mcpScript": return ["ran", "a script", "scripts"];
    case "grep": case "find": case "ls": case "search": return ["searched", "once", "times"];
    default: {
      const summary = toolSummary(tool.name, tool.status).replace(/…$/, "");
      const space = summary.indexOf(" ");
      const verb = summary.slice(0, space).toLowerCase();
      return [verb, summary.slice(space + 1), ""];
    }
  }
}

function englishList(items: readonly string[]): string {
  if (items.length < 2) return items[0] ?? "";
  if (items.length === 2) return items.join(" and ");
  return `${items.slice(0, -1).join(", ")}, and ${items.at(-1)}`;
}

const UUID_LIKE = /^(?:[a-z0-9_.-]+:)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ARG_PREVIEW_KEYS = [
  "title", "name", "app", "tool", "query", "q", "subject", "to", "label", "url",
  "host", "hostId", "agent", "agentId", "project", "projectId", "session", "sessionId",
  "command", "message", "prompt",
] as const;

function firstLinePreview(value: string): string {
  const line = value.split("\n").map(part => part.trim()).find(Boolean) ?? "";
  return line.length > 80 ? `${line.slice(0, 79)}…` : line;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function argsPreview(text: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return "";
  }
  if (!isRecord(parsed)) return "";
  const app = typeof parsed.app === "string" ? parsed.app.trim() : "";
  const tool = typeof parsed.tool === "string" ? parsed.tool.trim() : "";
  if (app && tool && !UUID_LIKE.test(app) && !UUID_LIKE.test(tool)) return firstLinePreview(`${app} · ${tool}`);
  for (const key of ARG_PREVIEW_KEYS) {
    const raw = parsed[key];
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed || UUID_LIKE.test(trimmed)) continue;
    return firstLinePreview(trimmed);
  }
  return "";
}

/** The tool's input in a line, for its row: the path it works on, or the first line it was given. */
export function toolPreview(tool: ToolActivity): string {
  if (tool.subtitle) return tool.subtitle;
  if (tool.command) return tool.command.split("\n").map(line => line.trim()).find(line => line && !line.startsWith("//")) ?? "";
  if (tool.input?.kind === "args") return argsPreview(tool.input.text);
  const text = tool.input?.text ?? "";
  return text.split("\n").map(line => line.trim()).find(line => line && !line.startsWith("//")) ?? "";
}
