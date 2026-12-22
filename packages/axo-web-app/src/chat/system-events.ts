import type { IconName } from "./icons.tsx";

export type SystemEventKind = "mcpfs" | "supervision" | "timer" | "localProgram";
export type SystemEventTone = "neutral" | "success" | "warning" | "error";

export interface SystemEventMetaItem {
  readonly label: string;
  readonly value: string;
  readonly mono?: boolean;
}

export interface McpfsEventFields {
  readonly eventName: string;
  readonly server: string | null;
  readonly eventType: string | null;
  readonly eventId: string | null;
  readonly subscriptionId: string | null;
  readonly cursor: string | null;
  readonly label: string | null;
  readonly resourceUri: string | null;
  readonly timestamp: string | null;
  readonly payloadSummary: string | null;
}

export interface SupervisionEventFields {
  readonly status: string;
  readonly workerName: string;
  readonly workerId: string | null;
  readonly supervisionId: string | null;
}

export interface TimerEventFields {
  readonly label: string | null;
}

export interface SystemEvent {
  readonly kind: SystemEventKind;
  readonly icon: IconName;
  readonly tone: SystemEventTone;
  /** Primary 1-line label shown in the collapsed pill (e.g. "clankmail · mail.received"). */
  readonly title: string;
  /** Concise secondary 1-line summary without raw JSON braces, or null when nothing extra applies. */
  readonly detail: string | null;
  /** True when the event arrived wrapped inside an outer `[From a local program]` prefix. */
  readonly wrappedByLocalProgram: boolean;
  /** Structured key/value metadata shown when the pill is expanded. */
  readonly metadata: readonly SystemEventMetaItem[];
  /** Formatted JSON payload (if present), rendered with syntax highlighting when expanded. */
  readonly jsonText: string | null;
  /** Clean Markdown/prose body shown when expanded (when not a JSON-only payload). */
  readonly bodyText: string;
  /** Full original message text preserved verbatim for copying or inspection. */
  readonly rawText: string;
  readonly mcpfs?: McpfsEventFields;
  readonly supervision?: SupervisionEventFields;
  readonly timer?: TimerEventFields;
}

export interface ParseSystemEventOptions {
  readonly origin?: string | null;
}

const LOCAL_PROGRAM_PREFIX = /^\[From a local program\](?:[ \t]*\r?\n\s*|[ \t]+|$)/;
const MCPFS_HEADER = /^\[mcpfs event:\s*([^\]]+)\]/;
const SUPERVISION_HEADER = /^\[Supervision:\s*([a-zA-Z0-9_-]+)\][ \t]*(.*)$/;
const TIMER_HEADER = /^\[Timer:\s*([^\]]*)\]([\s\S]*)$/;
const FENCED_JSON = /```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```/;

const SKIP_PAYLOAD_KEYS = new Set([
  "server", "serverName", "eventType", "type", "deliveryId", "eventId", "id",
  "timestamp", "cursor", "sub", "subscriptionId",
]);

const MACHINE_ORIGINS = new Set([
  "mcpfs", "supervision", "timer", "local_program", "localProgram",
]);

/**
 * Classifies and parses machine-originated user turns so the UI can render them as quiet
 * collapsible disclosure pills while the LLM continues receiving the full structured message.
 *
 * Returns `null` for ordinary human messages.
 */
export function parseSystemEventMessage(
  text: string,
  options?: ParseSystemEventOptions,
): SystemEvent | null {
  const trimmed = text.trim();
  const origin = typeof options?.origin === "string" ? options.origin.trim() : "";

  if (!trimmed) {
    if (origin && MACHINE_ORIGINS.has(origin)) {
      return fallbackOriginEvent(origin, text);
    }
    return null;
  }

  let body = trimmed;
  let wrappedByLocalProgram = false;

  const localMatch = LOCAL_PROGRAM_PREFIX.exec(body);
  if (localMatch) {
    wrappedByLocalProgram = true;
    body = body.slice(localMatch[0].length).trim();
  }

  if (body.startsWith("[mcpfs event:")) {
    const parsed = parseMcpfsEvent(body, text, wrappedByLocalProgram);
    if (parsed) return parsed;
  }
  if (body.startsWith("[Supervision:")) {
    const parsed = parseSupervisionEvent(body, text, wrappedByLocalProgram);
    if (parsed) return parsed;
  }
  if (body.startsWith("[Timer:")) {
    const parsed = parseTimerEvent(body, text, wrappedByLocalProgram);
    if (parsed) return parsed;
  }

  if (wrappedByLocalProgram) {
    return buildLocalProgramEvent(body, text, true);
  }

  if (origin && MACHINE_ORIGINS.has(origin)) {
    return fallbackOriginEvent(origin, text);
  }

  return null;
}

function parseMcpfsEvent(
  body: string,
  rawText: string,
  wrappedByLocalProgram: boolean,
): SystemEvent | null {
  const lines = body.split(/\r?\n/);
  const firstLine = lines[0]?.trim() ?? "";
  const headerMatch = MCPFS_HEADER.exec(firstLine);
  if (!headerMatch) return null;

  const headerInner = (headerMatch[1] ?? "").trim();
  const parenMatch = /^(.+?)\s*\(([^()]+)\)\s*$/.exec(headerInner);
  const eventName = (parenMatch?.[1] ?? headerInner).trim();
  const headerServer = parenMatch?.[2]?.trim() ?? null;

  let bodyStartLine = 1;
  const metaMap = new Map<string, string>();
  const secondLine = lines[1]?.trim() ?? "";
  if (secondLine && !secondLine.startsWith("```") && !secondLine.startsWith("{") && /^[A-Za-z][A-Za-z0-9_.-]*=/.test(secondLine)) {
    bodyStartLine = 2;
    for (const segment of secondLine.split(/\s+\|\s+|\s*\|\s*/)) {
      const eq = segment.indexOf("=");
      if (eq <= 0) continue;
      const key = segment.slice(0, eq).trim();
      const value = segment.slice(eq + 1).trim();
      if (key && value) metaMap.set(key, value);
    }
  }

  const rest = lines.slice(bodyStartLine).join("\n").trim();
  let jsonText: string | null = null;
  let proseBody = "";

  const fenceMatch = FENCED_JSON.exec(rest);
  if (fenceMatch) {
    jsonText = (fenceMatch[1] ?? "").trim();
    const before = rest.slice(0, fenceMatch.index).trim();
    const after = rest.slice(fenceMatch.index + fenceMatch[0].length).trim();
    proseBody = [before, after].filter(Boolean).join("\n\n");
  } else if (rest.startsWith("{") || rest.startsWith("[")) {
    jsonText = rest;
  } else {
    proseBody = rest;
  }

  const parsedJson = jsonText ? safeParseJsonObject(jsonText) : null;
  const nestedEvent = parsedJson && isRecord(parsedJson.event) ? parsedJson.event : null;
  const nestedPayload = parsedJson && isRecord(parsedJson.payload)
    ? parsedJson.payload
    : nestedEvent && isRecord(nestedEvent.payload)
      ? nestedEvent.payload
      : null;

  const server =
    headerServer
    ?? metaMap.get("server")
    ?? asNonEmptyString(parsedJson?.server)
    ?? asNonEmptyString(parsedJson?.serverName)
    ?? (eventName === "server.changed" ? asNonEmptyString(parsedJson?.name) : null)
    ?? asNonEmptyString(nestedEvent?.server)
    ?? null;

  const extractedEventType =
    metaMap.get("eventType")
    ?? asNonEmptyString(parsedJson?.eventType)
    ?? asNonEmptyString(parsedJson?.type)
    ?? asNonEmptyString(nestedEvent?.eventType)
    ?? asNonEmptyString(nestedEvent?.type)
    ?? asNonEmptyString(nestedPayload?.eventType)
    ?? null;

  const displayEventType =
    extractedEventType && extractedEventType !== eventName
      ? extractedEventType
      : eventName;

  const eventId = metaMap.get("id") ?? asNonEmptyString(parsedJson?.eventId) ?? asNonEmptyString(parsedJson?.deliveryId) ?? null;
  const subscriptionId = metaMap.get("sub") ?? null;
  const cursor = metaMap.get("cursor") ?? null;
  const label = metaMap.get("label") ?? null;
  const resourceUri =
    metaMap.get("uri")
    ?? asNonEmptyString(parsedJson?.resourceUri)
    ?? asNonEmptyString(parsedJson?.uri)
    ?? asNonEmptyString(nestedPayload?.uri)
    ?? null;
  const timestamp = metaMap.get("timestamp") ?? null;

  const payloadSummary = summarizeMcpfsPayload(nestedPayload, parsedJson, nestedEvent, server)
    ?? (resourceUri ? truncateInline(resourceUri, 90) : null)
    ?? (label ? truncateInline(label, 90) : null)
    ?? (proseBody ? previewLine(proseBody, 90) : null);

  const icon = mcpfsEventIcon(server, displayEventType, eventName);
  const title = server ? `${server} · ${displayEventType}` : displayEventType;

  const metadata: SystemEventMetaItem[] = [];
  if (server) metadata.push({ label: "Server", value: server });
  if (displayEventType) metadata.push({ label: "Event", value: displayEventType, mono: true });
  if (eventName && eventName !== displayEventType) metadata.push({ label: "Topic", value: eventName, mono: true });
  if (label) metadata.push({ label: "Label", value: label });
  if (eventId) metadata.push({ label: "Event ID", value: eventId, mono: true });
  if (cursor) metadata.push({ label: "Cursor", value: cursor, mono: true });
  if (subscriptionId) metadata.push({ label: "Subscription", value: subscriptionId, mono: true });
  if (resourceUri) metadata.push({ label: "URI", value: resourceUri, mono: true });
  if (timestamp) metadata.push({ label: "Timestamp", value: timestamp, mono: true });

  return {
    kind: "mcpfs",
    icon,
    tone: "neutral",
    title,
    detail: payloadSummary,
    wrappedByLocalProgram,
    metadata,
    jsonText,
    bodyText: proseBody,
    rawText,
    mcpfs: {
      eventName,
      server,
      eventType: extractedEventType ?? eventName,
      eventId,
      subscriptionId,
      cursor,
      label,
      resourceUri,
      timestamp,
      payloadSummary,
    },
  };
}

function mcpfsEventIcon(server: string | null, eventType: string, eventName: string): IconName {
  const s = (server ?? "").toLowerCase();
  const t = eventType.toLowerCase();
  const n = eventName.toLowerCase();
  if (
    s.includes("clankmail")
    || /(?:^|[^a-z])e?mail(?:$|[^a-z])/.test(s)
    || t.startsWith("mail.")
    || t.includes(".mail.")
    || t.includes("email")
    || (s.includes("mail") && t.startsWith("message."))
  ) {
    return "mail";
  }
  if (n === "server.changed" || n === "resource.changed" || n === "workspace.changed" || t === "server.changed") {
    return "apps";
  }
  return "bolt";
}

function summarizeMcpfsPayload(
  payload: Record<string, unknown> | null,
  data: Record<string, unknown> | null,
  nestedEvent: Record<string, unknown> | null,
  server: string | null,
): string | null {
  const candidates = [payload, nestedEvent, data].filter((obj): obj is Record<string, unknown> => obj !== null);
  for (const obj of candidates) {
    const address = asNonEmptyString(obj.address);
    const count = typeof obj.count === "number" && Number.isFinite(obj.count) ? obj.count : null;
    if (address && count !== null) {
      return count > 0 ? `${address} · ${count} new` : address;
    }

    const from = asNonEmptyString(obj.from);
    const subject = asNonEmptyString(obj.subject);
    if (from && subject) {
      return truncateInline(`${from} · ${subject}`, 110);
    }

    const effect = asNonEmptyString(obj.effect);
    if (effect) {
      return truncateInline(effect, 80);
    }

    const headline =
      asNonEmptyString(obj.subject)
      ?? asNonEmptyString(obj.title)
      ?? asNonEmptyString(obj.summary)
      ?? asNonEmptyString(obj.message);
    if (headline) {
      return truncateInline(headline, 110);
    }
  }

  for (const obj of candidates) {
    const pairs: string[] = [];
    for (const [key, value] of Object.entries(obj)) {
      if (SKIP_PAYLOAD_KEYS.has(key)) continue;
      if (key === "name" && typeof value === "string" && server && value.trim().toLowerCase() === server.toLowerCase()) {
        continue;
      }
      if (typeof value === "string") {
        const clean = collapseInline(value);
        if (!clean) continue;
        pairs.push(`${key}=${truncateInline(clean, 48)}`);
      } else if (typeof value === "number" && Number.isFinite(value)) {
        pairs.push(`${key}=${value}`);
      } else if (typeof value === "boolean") {
        pairs.push(`${key}=${value}`);
      }
      if (pairs.length >= 3) break;
    }
    if (pairs.length > 0) return truncateInline(pairs.join(" · "), 110);
  }

  return null;
}

function parseSupervisionEvent(
  body: string,
  rawText: string,
  wrappedByLocalProgram: boolean,
): SystemEvent | null {
  const lines = body.split(/\r?\n/);
  const firstLine = lines[0]?.trim() ?? "";
  const match = SUPERVISION_HEADER.exec(firstLine);
  if (!match) return null;

  const status = (match[1] ?? "").trim().toLowerCase();
  let remainder = (match[2] ?? "").trim();
  let supervisionId: string | null = null;
  let workerId: string | null = null;

  const supMatch = /\s+[—–-]\s+supervision\s+(\S+)\s*$/.exec(remainder);
  if (supMatch) {
    supervisionId = (supMatch[1] ?? "").trim() || null;
    remainder = remainder.slice(0, supMatch.index).trim();
  }

  const workerIdMatch = /\s*\(([^()]+)\)\s*$/.exec(remainder);
  if (workerIdMatch) {
    workerId = (workerIdMatch[1] ?? "").trim() || null;
    remainder = remainder.slice(0, workerIdMatch.index).trim();
  }

  const workerName = remainder || workerId || "Worker";
  const restLines = lines.slice(1).map(line => line.trim()).filter(Boolean);
  const bodyText = restLines.join("\n\n");

  // Extract a crisp 1-line summary from the first substantive detail line (skipping tool-hint boilerplate).
  const firstDetailLine = restLines.find(line => !line.startsWith("Use agents_")) ?? null;
  const detail = firstDetailLine
    ? truncateInline(
      firstDetailLine
        .replace(/^(?:Final message|Reason|Last output):\s*/i, "")
        .replace(/\s*\[elicitation\s+[^\]]+\]\s*$/, ""),
      110,
    )
    : null;

  const tone: SystemEventTone =
    status === "completed" ? "success"
      : status === "blocked" ? "warning"
        : status === "failed" ? "error"
          : "neutral";

  const metadata: SystemEventMetaItem[] = [
    { label: "Status", value: status },
    { label: "Worker", value: workerName },
  ];
  if (workerId) metadata.push({ label: "Agent ID", value: workerId, mono: true });
  if (supervisionId) metadata.push({ label: "Supervision", value: supervisionId, mono: true });

  return {
    kind: "supervision",
    icon: "eye",
    tone,
    title: `${workerName} · ${status}`,
    detail,
    wrappedByLocalProgram,
    metadata,
    jsonText: null,
    bodyText: bodyText || firstLine,
    rawText,
    supervision: {
      status,
      workerName,
      workerId,
      supervisionId,
    },
  };
}

function parseTimerEvent(
  body: string,
  rawText: string,
  wrappedByLocalProgram: boolean,
): SystemEvent | null {
  const match = TIMER_HEADER.exec(body);
  if (!match) return null;

  const label = collapseInline(match[1] ?? "") || null;
  const rest = (match[2] ?? "").trim();
  const preview = rest ? previewLine(rest, 110) : null;

  const title = label ? `Timer · ${label}` : preview ? `Timer · ${preview}` : "Timer";
  const detail = label && preview && preview !== label ? preview : null;

  const metadata: SystemEventMetaItem[] = [{ label: "Source", value: "Timer" }];
  if (label) metadata.push({ label: "Label", value: label });

  return {
    kind: "timer",
    icon: "history",
    tone: "neutral",
    title,
    detail,
    wrappedByLocalProgram,
    metadata,
    jsonText: null,
    bodyText: rest || (label ?? ""),
    rawText,
    timer: { label },
  };
}

function buildLocalProgramEvent(
  body: string,
  rawText: string,
  wrappedByLocalProgram: boolean,
): SystemEvent {
  const preview = body ? previewLine(body, 110) : null;
  return {
    kind: "localProgram",
    icon: "sessions",
    tone: "neutral",
    title: "Agent message",
    detail: preview,
    wrappedByLocalProgram,
    metadata: [{ label: "Source", value: "Local program" }],
    jsonText: null,
    bodyText: body,
    rawText,
  };
}

function fallbackOriginEvent(origin: string, rawText: string): SystemEvent {
  const trimmed = rawText.trim();
  const preview = trimmed ? previewLine(trimmed, 110) : null;
  switch (origin) {
    case "mcpfs":
      return {
        kind: "mcpfs",
        icon: "bolt",
        tone: "neutral",
        title: "mcpfs event",
        detail: preview,
        wrappedByLocalProgram: false,
        metadata: [{ label: "Source", value: "mcpfs" }],
        jsonText: null,
        bodyText: trimmed,
        rawText,
      };
    case "supervision":
      return {
        kind: "supervision",
        icon: "eye",
        tone: "neutral",
        title: "Supervision",
        detail: preview,
        wrappedByLocalProgram: false,
        metadata: [{ label: "Source", value: "Supervision" }],
        jsonText: null,
        bodyText: trimmed,
        rawText,
      };
    case "timer":
      return {
        kind: "timer",
        icon: "history",
        tone: "neutral",
        title: "Timer",
        detail: preview,
        wrappedByLocalProgram: false,
        metadata: [{ label: "Source", value: "Timer" }],
        jsonText: null,
        bodyText: trimmed,
        rawText,
      };
    default:
      return buildLocalProgramEvent(trimmed, rawText, false);
  }
}

function safeParseJsonObject(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : null;
  } catch {
    // Truncated or non-JSON excerpts fall back gracefully to metadata/raw text display.
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function collapseInline(text: string): string {
  return text.replace(/[\r\n\t]+/g, " ").replace(/\s{2,}/g, " ").trim();
}

function truncateInline(text: string, maxChars: number): string {
  const clean = collapseInline(text);
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function previewLine(text: string, maxChars: number): string | null {
  const first = text.split(/\r?\n/).map(line => line.trim()).find(Boolean) ?? "";
  if (!first) return null;
  // Strip lightweight markdown emphasis/heading markers so collapsed previews read cleanly.
  const plain = first
    .replace(/^#{1,6}\s+/, "")
    .replace(/^[-*+]\s+/, "")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/`([^`]+)`/g, "$1");
  return truncateInline(plain, maxChars);
}
