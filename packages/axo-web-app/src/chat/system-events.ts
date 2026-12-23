import type { MessageOrigin } from "@axo/protocol";
import type { IconName } from "./icons.tsx";

export type SystemEventKind = "mcpfs" | "supervision" | "timer" | "localProgram";
export type SystemEventCategory = "mail" | "agent" | "supervision" | "timer" | "mcp";
export type SystemEventTone = "neutral" | "info" | "success" | "warning" | "error";
export type McpfsEventDisplayTone = "neutral" | "info" | "success" | "warning" | "danger";

export interface McpfsEventDisplayFields {
  readonly title: string;
  readonly detail: string | null;
  readonly tone: McpfsEventDisplayTone;
  readonly icon: string | null;
  readonly url: string | null;
}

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
  readonly display?: McpfsEventDisplayFields | null;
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

export interface AgentEventFields {
  readonly senderName: string | null;
  readonly senderEmoji: string | null;
  readonly senderId: string | null;
}

export interface SystemEvent {
  readonly kind: SystemEventKind;
  readonly category: SystemEventCategory;
  readonly icon: IconName;
  /** Optional sanitized emoji icon supplied by `_meta["io.modelcontextprotocol/display"].icon`. */
  readonly iconEmoji?: string | null;
  readonly tone: SystemEventTone;
  /** Primary 1-line human label shown in the collapsed badge (e.g. "Clankmail: You got mail!"). */
  readonly title: string;
  /** Concise secondary 1-line meta/preview without raw JSON braces, or null when nothing extra applies. */
  readonly detail: string | null;
  /** Optional safe https:// deep link supplied by server display metadata. */
  readonly url?: string | null;
  /** True when the event arrived wrapped inside an outer `[From a local program]` prefix. */
  readonly wrappedByLocalProgram: boolean;
  /** Structured key/value metadata shown when the badge is expanded. */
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
  readonly agent?: AgentEventFields;
}

export interface ParseSystemEventOptions {
  readonly origin?: string | null;
  readonly structuredOrigin?: MessageOrigin | null;
}

const LOCAL_PROGRAM_PREFIX = /^\[From a local program\](?:[ \t]*\r?\n\s*|[ \t]+|$)/;
const AXO_SESSION_PREFIX = /^\[From Axo Session\s+([^\s\]]+)\s+"((?:[^"\\]|\\.)*)"\](?:[ \t]*\r?\n\s*|[ \t]+|$)/;
const AGENT_HEADER_PREFIX = /^\[From agent:\s*([^\]]+)\](?:[ \t]*\r?\n\s*|[ \t]+|$)/i;
const BARE_AGENT_PREFIX = /^\[From agent\](?:[ \t]*\r?\n\s*|[ \t]+|$)/i;
const LEGACY_LINE_FROM_PREFIX = /^\[From[ \t]+([^\]\n]{2,120})\][ \t]*\r?\n/;
const LEGACY_FROM_HUMAN_PREFIX = /^(?:my|our|your|his|her|their|this|that|these|those|the|a|an|here|there)\b/i;
const INNER_FROM_PREFIX = /^\[From\s+([^\]]+)\](?:[ \t]*\r?\n\s*|[ \t]+|$)/;
const MCPFS_HEADER = /^\[mcpfs event:\s*([^\]]+)\]/;
const SUPERVISION_HEADER = /^\[Supervision:\s*([a-zA-Z0-9_-]+)\][ \t]*(.*)$/;
const TIMER_HEADER = /^\[Timer:\s*([^\]]*)\]([\s\S]*)$/;
const FENCED_JSON = /```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```/;

const SKIP_PAYLOAD_KEYS = new Set([
  "server", "serverName", "eventType", "type", "deliveryId", "eventId", "id",
  "timestamp", "cursor", "sub", "subscriptionId",
]);

const DISPLAY_SEMANTIC_ICON_MAP: Readonly<Record<string, IconName>> = {
  mail: "mail",
  bell: "bell",
  check: "check",
  warning: "warning",
  clock: "clock",
  bolt: "bolt",
  doc: "doc",
  folder: "folder",
  message: "chat",
};

const MACHINE_ORIGINS = new Set([
  "mcpfs", "supervision", "timer", "local_program", "localProgram",
]);

const KNOWN_SERVER_NAMES: Record<string, string> = {
  axo: "Axo",
  clankmail: "Clankmail",
  figma: "Figma",
  github: "GitHub",
  gitlab: "GitLab",
  gmail: "Gmail",
  linear: "Linear",
  mcpfs: "mcpfs",
  notion: "Notion",
  sentry: "Sentry",
  slack: "Slack",
};

const INTRO_STOPWORDS = new Set([
  "all", "also", "anyone", "back", "check", "click", "come", "down", "drop",
  "everyone", "everything", "find", "from", "get", "give", "go", "hello", "here",
  "hey", "hi", "how", "it", "just", "keep", "let", "look", "make", "no", "not",
  "nothing", "now", "only", "out", "over", "please", "put", "read", "right", "run",
  "see", "send", "show", "someone", "something", "start", "stay", "still", "stop",
  "take", "tell", "thank", "thanks", "that", "then", "there", "these", "they", "this",
  "those", "try", "up", "use", "wait", "we", "what", "when", "where", "who", "why",
  "yes", "you",
]);

/**
 * Classifies and parses machine-originated user turns so the UI can render them as expressive
 * collapsible event badges while the LLM continues receiving the full structured message.
 *
 * Returns `null` for ordinary human messages.
 */
export function parseSystemEventMessage(
  text: string,
  options?: ParseSystemEventOptions,
): SystemEvent | null {
  // Prefer first-class structured origin metadata (`axoOrigin` on `pi/3` records) — zero regex parsing.
  if (options?.structuredOrigin) {
    return buildStructuredOriginEvent(options.structuredOrigin, text);
  }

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
  let wrappedByBareAgent = false;
  let explicitSender: { name: string; emoji: string | null; id: string | null } | null = null;

  const localMatch = LOCAL_PROGRAM_PREFIX.exec(body);
  if (localMatch) {
    wrappedByLocalProgram = true;
    body = body.slice(localMatch[0].length).trim();
  }

  const sessionMatch = AXO_SESSION_PREFIX.exec(body);
  if (sessionMatch) {
    const senderId = (sessionMatch[1] ?? "").trim() || null;
    const rawName = (sessionMatch[2] ?? "").replace(/\\(["\\])/g, "$1").trim();
    if (rawName) {
      explicitSender = { name: rawName, emoji: null, id: senderId };
    }
    body = body.slice(sessionMatch[0].length).trim();
  } else {
    const agentHeaderMatch = AGENT_HEADER_PREFIX.exec(body);
    if (agentHeaderMatch) {
      const parsed = parseAgentSenderHeader(agentHeaderMatch[1] ?? "");
      if (parsed.name || parsed.id) {
        explicitSender = {
          name: parsed.name ?? parsed.id ?? "",
          emoji: parsed.emoji,
          id: parsed.id,
        };
      }
      body = body.slice(agentHeaderMatch[0].length).trim();
    } else {
      const bareAgentMatch = BARE_AGENT_PREFIX.exec(body);
      if (bareAgentMatch) {
        wrappedByBareAgent = true;
        body = body.slice(bareAgentMatch[0].length).trim();
      }
    }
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

  if (explicitSender) {
    return buildAgentMessageEvent(
      body,
      text,
      wrappedByLocalProgram,
      explicitSender.name,
      explicitSender.id,
      explicitSender.emoji,
    );
  }

  if (wrappedByLocalProgram || wrappedByBareAgent) {
    return buildLocalProgramEvent(body, text, wrappedByLocalProgram);
  }

  // Legacy pre-structured transcripts where an external coordinator wrote `[From <SenderName>]\n...` on line 1.
  const legacyFromMatch = LEGACY_LINE_FROM_PREFIX.exec(body);
  if (legacyFromMatch) {
    const inside = (legacyFromMatch[1] ?? "").trim();
    if (inside && !LEGACY_FROM_HUMAN_PREFIX.test(inside)) {
      const parsed = parseAgentSenderHeader(inside);
      if (parsed.name || parsed.id) {
        return buildAgentMessageEvent(
          body.slice(legacyFromMatch[0].length).trim(),
          text,
          false,
          parsed.name ?? parsed.id,
          parsed.id,
          parsed.emoji,
        );
      }
    }
  }

  if (origin && MACHINE_ORIGINS.has(origin)) {
    return fallbackOriginEvent(origin, text);
  }

  return null;
}

function buildStructuredOriginEvent(origin: MessageOrigin, rawText: string): SystemEvent {
  switch (origin.kind) {
    case "mcpfs_event":
      return buildStructuredMcpfsEvent(origin, rawText);
    case "agent": {
      const trimmed = rawText.trim();
      const sender = origin.sender;
      const senderName = sender?.name ? collapseInline(sender.name) : null;
      const senderEmoji = sender?.emoji ? collapseInline(sender.emoji) : null;
      const senderId = sender?.id ? collapseInline(sender.id) : null;
      if (senderName || senderId) {
        return buildAgentMessageEvent(trimmed, rawText, false, senderName, senderId, senderEmoji);
      }
      return buildLocalProgramEvent(trimmed, rawText, false);
    }
    case "supervision":
      return buildStructuredSupervisionEvent(origin, rawText);
    case "timer":
      return buildStructuredTimerEvent(origin, rawText);
  }
}

function buildStructuredMcpfsEvent(
  origin: Extract<MessageOrigin, { kind: "mcpfs_event" }>,
  rawText: string,
): SystemEvent {
  const trimmed = rawText.trim();
  const eventName = collapseInline(origin.eventName) || "event";
  const display: McpfsEventDisplayFields | null = origin.display
    ? (() => {
        const title = sanitizeDisplayString(origin.display.title, 120);
        if (!title) return null;
        return {
          title,
          detail: sanitizeDisplayString(origin.display.detail, 80),
          tone: parseDisplayTone(origin.display.tone),
          icon: sanitizeDisplayIconToken(origin.display.icon),
          url: sanitizeSafeHttpsUrl(origin.display.url),
        };
      })()
    : null;

  let jsonText: string | null = null;
  let proseBody = "";
  if (origin.payload !== undefined) {
    try {
      jsonText = JSON.stringify(origin.payload, null, 2) ?? null;
    } catch {
      jsonText = null;
    }
  }
  if (!jsonText && trimmed) {
    const fenceMatch = FENCED_JSON.exec(trimmed);
    if (fenceMatch) {
      jsonText = (fenceMatch[1] ?? "").trim() || null;
    }
  }
  if (trimmed && !trimmed.startsWith("[mcpfs event:")) {
    proseBody = trimmed;
  }

  const parsedJson = isRecord(origin.payload)
    ? origin.payload
    : (jsonText ? safeParseJsonObject(jsonText) : null);
  const nestedEvent = parsedJson && isRecord(parsedJson.event) ? parsedJson.event : null;
  const nestedPayload = parsedJson && isRecord(parsedJson.payload)
    ? parsedJson.payload
    : nestedEvent && isRecord(nestedEvent.payload)
      ? nestedEvent.payload
      : null;

  const server =
    asNonEmptyString(origin.server)
    ?? asNonEmptyString(parsedJson?.server)
    ?? asNonEmptyString(parsedJson?.serverName)
    ?? (eventName === "server.changed" ? asNonEmptyString(parsedJson?.name) : null)
    ?? asNonEmptyString(nestedEvent?.server)
    ?? null;

  const extractedEventType =
    asNonEmptyString(origin.eventType)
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

  const eventId = asNonEmptyString(origin.eventId) ?? asNonEmptyString(parsedJson?.eventId) ?? asNonEmptyString(parsedJson?.deliveryId) ?? null;
  const subscriptionId = asNonEmptyString(origin.subscriptionId) ?? null;
  const cursor = asNonEmptyString(origin.cursor) ?? null;
  const label = asNonEmptyString(origin.label) ?? null;
  const resourceUri =
    asNonEmptyString(origin.resourceUri)
    ?? asNonEmptyString(parsedJson?.resourceUri)
    ?? asNonEmptyString(parsedJson?.uri)
    ?? asNonEmptyString(nestedPayload?.uri)
    ?? null;
  const timestamp = asNonEmptyString(origin.timestamp) ?? null;

  const payloadObjects = [nestedPayload, nestedEvent, parsedJson].filter(
    (obj): obj is Record<string, unknown> => obj !== null,
  );
  const payloadSummary = summarizeMcpfsPayload(payloadObjects, server);
  const presentation = display
    ? presentServerDisplayEvent({ server, eventName, displayEventType, display })
    : presentMcpfsEvent({
        server,
        eventName,
        displayEventType,
        payloadObjects,
        payloadSummary,
        resourceUri,
        label,
        proseBody,
      });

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
    category: presentation.category,
    icon: presentation.icon,
    iconEmoji: presentation.iconEmoji ?? null,
    tone: presentation.tone,
    title: presentation.title,
    detail: presentation.detail,
    url: presentation.url ?? null,
    wrappedByLocalProgram: false,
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
      payloadSummary: presentation.detail,
      display,
    },
  };
}

function buildStructuredSupervisionEvent(
  origin: Extract<MessageOrigin, { kind: "supervision" }>,
  rawText: string,
): SystemEvent {
  const status = origin.event;
  const baseName = asNonEmptyString(origin.workerName) ?? asNonEmptyString(origin.workerId) ?? "Worker";
  const emoji = asNonEmptyString(origin.workerEmoji);
  const workerName = emoji && !baseName.startsWith(emoji) ? `${emoji} ${baseName}` : baseName;
  const workerId = asNonEmptyString(origin.workerId);
  const supervisionId = asNonEmptyString(origin.supervisionId);

  const lines = rawText.trim().split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const restLines = lines[0]?.startsWith("[Supervision:") ? lines.slice(1) : lines;
  const bodyText = restLines.join("\n\n") || asNonEmptyString(origin.reason) || rawText.trim();
  const detailSource = asNonEmptyString(origin.reason)
    ?? restLines.find(line => !line.startsWith("Use agents_"))
    ?? null;
  const detail = detailSource
    ? truncateInline(
        detailSource
          .replace(/^(?:Final message|Reason|Last output):\s*/i, "")
          .replace(/\s*\[elicitation\s+[^\]]+\]\s*$/, ""),
        110,
      )
    : null;

  let icon: IconName = "eye";
  let tone: SystemEventTone = "neutral";
  let title = `${workerName} ${humanizeEventType(status).toLowerCase()}`;
  if (status === "completed") {
    icon = "check";
    tone = "success";
    title = `${workerName} finished`;
  } else if (status === "blocked") {
    icon = "warning";
    tone = "warning";
    title = `${workerName} needs input`;
  } else if (status === "failed") {
    icon = "close";
    tone = "error";
    title = `${workerName} failed`;
  }

  const metadata: SystemEventMetaItem[] = [
    { label: "Status", value: status },
    { label: "Worker", value: workerName },
  ];
  if (workerId) metadata.push({ label: "Agent ID", value: workerId, mono: true });
  if (supervisionId) metadata.push({ label: "Supervision", value: supervisionId, mono: true });

  return {
    kind: "supervision",
    category: "supervision",
    icon,
    tone,
    title,
    detail,
    wrappedByLocalProgram: false,
    metadata,
    jsonText: null,
    bodyText,
    rawText,
    supervision: {
      status,
      workerName,
      workerId,
      supervisionId,
    },
  };
}

function buildStructuredTimerEvent(
  origin: Extract<MessageOrigin, { kind: "timer" }>,
  rawText: string,
): SystemEvent {
  const label = origin.label ? collapseInline(origin.label) : null;
  const timerId = asNonEmptyString(origin.timerId);
  const trimmed = rawText.trim();
  const preview = trimmed ? previewLine(trimmed, 110) : null;
  const title = label ? `Timer: ${label}` : preview ? `Timer: ${preview}` : "Timer";
  const detail = label && preview && preview !== label ? preview : null;

  const metadata: SystemEventMetaItem[] = [{ label: "Source", value: "Timer" }];
  if (label) metadata.push({ label: "Label", value: label });
  if (timerId) metadata.push({ label: "Timer ID", value: timerId, mono: true });

  return {
    kind: "timer",
    category: "timer",
    icon: "clock",
    tone: "neutral",
    title,
    detail,
    wrappedByLocalProgram: false,
    metadata,
    jsonText: null,
    bodyText: trimmed || (label ?? ""),
    rawText,
    timer: { label },
  };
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
      const value = decodeHeaderMetaValue(segment.slice(eq + 1).trim());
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

  const payloadObjects = [nestedPayload, nestedEvent, parsedJson].filter(
    (obj): obj is Record<string, unknown> => obj !== null,
  );
  const display = extractServerDisplayMetadata(metaMap);
  const payloadSummary = summarizeMcpfsPayload(payloadObjects, server);
  const presentation = display
    ? presentServerDisplayEvent({ server, eventName, displayEventType, display })
    : presentMcpfsEvent({
        server,
        eventName,
        displayEventType,
        payloadObjects,
        payloadSummary,
        resourceUri,
        label,
        proseBody,
      });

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
    category: presentation.category,
    icon: presentation.icon,
    iconEmoji: presentation.iconEmoji ?? null,
    tone: presentation.tone,
    title: presentation.title,
    detail: presentation.detail,
    url: presentation.url ?? null,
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
      payloadSummary: presentation.detail,
      display,
    },
  };
}

interface McpfsPresentation {
  readonly category: SystemEventCategory;
  readonly icon: IconName;
  readonly iconEmoji?: string | null;
  readonly tone: SystemEventTone;
  readonly title: string;
  readonly detail: string | null;
  readonly url?: string | null;
}

function parseDisplayTone(raw: string | undefined): McpfsEventDisplayTone {
  switch ((raw ?? "").trim().toLowerCase()) {
    case "info": return "info";
    case "success": return "success";
    case "warning": return "warning";
    case "danger": return "danger";
    default: return "neutral";
  }
}

function extractServerDisplayMetadata(metaMap: ReadonlyMap<string, string>): McpfsEventDisplayFields | null {
  const title = sanitizeDisplayString(metaMap.get("displayTitle"), 120);
  if (!title) return null;

  const detail = sanitizeDisplayString(metaMap.get("displayDetail"), 80);
  const tone = parseDisplayTone(metaMap.get("displayTone"));
  const icon = sanitizeDisplayIconToken(metaMap.get("displayIcon"));
  const url = sanitizeSafeHttpsUrl(metaMap.get("displayUrl"));

  return { title, detail, tone, icon, url };
}

function presentServerDisplayEvent(input: {
  server: string | null;
  eventName: string;
  displayEventType: string;
  display: McpfsEventDisplayFields;
}): McpfsPresentation {
  const { server, eventName, displayEventType, display } = input;
  const serverLabel = server ? formatServerName(server) : null;
  const title = serverLabel && !titleStartsWithServer(display.title, serverLabel, server)
    ? `${serverLabel}: ${display.title}`
    : display.title;

  let icon: IconName = isMailEvent(server, displayEventType, eventName) ? "mail" : "bolt";
  let iconEmoji: string | null = null;
  if (display.icon) {
    const mapped = DISPLAY_SEMANTIC_ICON_MAP[display.icon];
    if (mapped) {
      icon = mapped;
    } else {
      iconEmoji = display.icon;
    }
  }

  const tone: SystemEventTone =
    display.tone === "danger" ? "error"
      : display.tone === "info" ? "info"
        : display.tone === "success" ? "success"
          : display.tone === "warning" ? "warning"
            : "neutral";

  const category: SystemEventCategory =
    display.icon === "mail" || isMailEvent(server, displayEventType, eventName)
      ? "mail"
      : "mcp";

  return {
    category,
    icon,
    iconEmoji,
    tone,
    title,
    detail: display.detail,
    url: display.url,
  };
}

function titleStartsWithServer(title: string, serverLabel: string, rawServer: string | null): boolean {
  const lowerTitle = title.toLowerCase();
  const candidates = [serverLabel.toLowerCase()];
  if (rawServer) {
    const lowerRaw = rawServer.trim().toLowerCase();
    if (lowerRaw && !candidates.includes(lowerRaw)) candidates.push(lowerRaw);
  }
  for (const prefix of candidates) {
    if (!lowerTitle.startsWith(prefix)) continue;
    const next = lowerTitle.slice(prefix.length, prefix.length + 1);
    if (!next || /^[:\s—–-]$/.test(next)) return true;
  }
  return false;
}

function decodeHeaderMetaValue(value: string): string {
  return value.replace(/%(7C|25)/gi, (_match, hex: string) =>
    hex.toUpperCase() === "7C" ? "|" : "%",
  );
}

function sanitizeDisplayString(value: string | undefined, maxChars: number): string | null {
  if (!value) return null;
  const cleaned = collapseInline(value);
  if (!cleaned) return null;
  if (cleaned.length <= maxChars) return cleaned;
  let end = maxChars;
  const last = cleaned.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end--;
  const sliced = cleaned.slice(0, Math.max(0, end)).trimEnd();
  return sliced || null;
}

function sanitizeDisplayIconToken(value: string | undefined): string | null {
  if (!value) return null;
  const cleaned = collapseInline(value);
  if (!cleaned) return null;
  const lower = cleaned.toLowerCase();
  if (Object.hasOwn(DISPLAY_SEMANTIC_ICON_MAP, lower)) return lower;
  if (
    cleaned.length <= 8
    && !/\s/.test(cleaned)
    && !/[A-Za-z0-9<>"'`\\|=[\]]/.test(cleaned)
    && /\p{Extended_Pictographic}/u.test(cleaned)
  ) {
    return cleaned;
  }
  return null;
}

function sanitizeSafeHttpsUrl(value: string | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 512) return null;
  if (/[\u0000-\u0020\u007f-\u009f\u2028\u2029]/.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" || !parsed.hostname) return null;
    const normalized = parsed.toString();
    return normalized.length <= 512 ? normalized : null;
  } catch {
    return null;
  }
}

function presentMcpfsEvent(input: {
  server: string | null;
  eventName: string;
  displayEventType: string;
  payloadObjects: readonly Record<string, unknown>[];
  payloadSummary: string | null;
  resourceUri: string | null;
  label: string | null;
  proseBody: string;
}): McpfsPresentation {
  const { server, eventName, displayEventType, payloadObjects, payloadSummary, resourceUri, label, proseBody } = input;
  const serverLabel = server ? formatServerName(server) : null;
  const lowerEvent = eventName.toLowerCase();
  const lowerType = displayEventType.toLowerCase();

  if (isMailEvent(server, displayEventType, eventName)) {
    const mailServer = serverLabel ?? "Mail";
    const address = firstStringField(payloadObjects, "address");
    const count = firstNumberField(payloadObjects, "count");
    const from = firstStringField(payloadObjects, "from");
    const subject = firstStringField(payloadObjects, "subject");

    const mailDetail =
      from && subject ? truncateInline(`${from} · ${subject}`, 90)
        : address && subject ? truncateInline(`${address} · ${subject}`, 90)
          : address
            ?? from
            ?? (subject ? truncateInline(subject, 90) : null)
            ?? (resourceUri ? truncateInline(resourceUri, 90) : null);

    if (lowerType === "mail.held" || lowerType.endsWith(".held")) {
      return {
        category: "mail",
        icon: "mail",
        tone: "warning",
        title: `${mailServer}: Mail waiting for approval`,
        detail: mailDetail ?? payloadSummary,
      };
    }

    if (
      lowerType === "mail.received"
      || lowerType === "message.received"
      || lowerType === "email.received"
      || lowerType.endsWith(".received")
    ) {
      const headline = count !== null && count > 1
        ? `${mailServer}: You got ${count} new emails!`
        : `${mailServer}: You got mail!`;
      return {
        category: "mail",
        icon: "mail",
        tone: "neutral",
        title: headline,
        detail: mailDetail,
      };
    }

    return {
      category: "mail",
      icon: "mail",
      tone: "neutral",
      title: `${mailServer}: ${humanizeEventType(displayEventType)}`,
      detail: mailDetail ?? payloadSummary,
    };
  }

  if (lowerEvent === "server.changed" || lowerType === "server.changed") {
    const effect = firstStringField(payloadObjects, "effect");
    if (effect && effect.toLowerCase() === "synced") {
      return {
        category: "mcp",
        icon: "apps",
        tone: "neutral",
        title: "mcpfs: Tools synced",
        detail: serverLabel,
      };
    }
    const detail = serverLabel && effect
      ? truncateInline(`${serverLabel} · ${effect}`, 90)
      : serverLabel ?? (effect ? truncateInline(effect, 80) : null);
    return {
      category: "mcp",
      icon: "apps",
      tone: "neutral",
      title: "mcpfs: Servers updated",
      detail,
    };
  }

  if (lowerEvent === "resource.changed" || lowerType === "resource.changed") {
    return {
      category: "mcp",
      icon: "apps",
      tone: "neutral",
      title: `${serverLabel ?? "mcpfs"}: Resource updated`,
      detail:
        (resourceUri ? truncateInline(resourceUri, 90) : null)
        ?? payloadSummary
        ?? (label ? truncateInline(label, 90) : null),
    };
  }

  if (lowerEvent === "workspace.changed" || lowerType === "workspace.changed") {
    return {
      category: "mcp",
      icon: "apps",
      tone: "neutral",
      title: "mcpfs: Workspace updated",
      detail:
        payloadSummary
        ?? (resourceUri ? truncateInline(resourceUri, 90) : null)
        ?? (label ? truncateInline(label, 90) : null),
    };
  }

  if (lowerEvent === "elicitation.requested" || lowerType === "elicitation.requested") {
    return {
      category: "mcp",
      icon: "question",
      tone: "warning",
      title: `${serverLabel ?? "mcpfs"}: Approval requested`,
      detail: payloadSummary ?? (label ? truncateInline(label, 90) : null),
    };
  }

  if (lowerEvent === "elicitation.resolved" || lowerType === "elicitation.resolved") {
    return {
      category: "mcp",
      icon: "check",
      tone: "success",
      title: `${serverLabel ?? "mcpfs"}: Approval resolved`,
      detail: payloadSummary ?? (label ? truncateInline(label, 90) : null),
    };
  }

  const genericTitle = serverLabel
    ? `${serverLabel}: ${humanizeEventType(displayEventType)}`
    : humanizeEventType(displayEventType);

  const genericDetail =
    payloadSummary
    ?? (resourceUri ? truncateInline(resourceUri, 90) : null)
    ?? (label ? truncateInline(label, 90) : null)
    ?? (proseBody ? previewLine(proseBody, 90) : null);

  return {
    category: "mcp",
    icon: "bolt",
    tone: "neutral",
    title: genericTitle,
    detail: genericDetail,
  };
}

function isMailEvent(server: string | null, eventType: string, eventName: string): boolean {
  const s = (server ?? "").toLowerCase();
  const t = eventType.toLowerCase();
  const n = eventName.toLowerCase();
  if (n === "server.changed" || n === "resource.changed" || n === "workspace.changed") {
    return false;
  }
  return (
    s.includes("clankmail")
    || /(?:^|[^a-z])e?mail(?:$|[^a-z])/.test(s)
    || t.startsWith("mail.")
    || t.includes(".mail.")
    || t.includes("email")
    || (s.includes("mail") && t.startsWith("message."))
  );
}

function formatServerName(server: string): string {
  const trimmed = server.trim();
  if (!trimmed) return "mcpfs";
  const known = KNOWN_SERVER_NAMES[trimmed.toLowerCase()];
  if (known) return known;
  // Preserve explicit camel/PascalCase identifiers like "CloudflareWorkers".
  if (/[a-z][A-Z]/.test(trimmed)) return trimmed;
  return trimmed
    .split(/[-_]+/)
    .filter(Boolean)
    .map(part => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function humanizeEventType(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/[._:/-]+/g, " ")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
  if (!cleaned) return "Event";
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
}

function firstStringField(objects: readonly Record<string, unknown>[], key: string): string | null {
  for (const obj of objects) {
    const value = asNonEmptyString(obj[key]);
    if (value) return value;
  }
  return null;
}

function firstNumberField(objects: readonly Record<string, unknown>[], key: string): number | null {
  for (const obj of objects) {
    const value = obj[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return null;
}

function summarizeMcpfsPayload(
  candidates: readonly Record<string, unknown>[],
  server: string | null,
): string | null {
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

  let icon: IconName = "eye";
  let tone: SystemEventTone = "neutral";
  let title = `${workerName} ${humanizeEventType(status).toLowerCase()}`;

  if (status === "completed") {
    icon = "check";
    tone = "success";
    title = `${workerName} finished`;
  } else if (status === "blocked") {
    icon = "warning";
    tone = "warning";
    title = `${workerName} needs input`;
  } else if (status === "failed") {
    icon = "close";
    tone = "error";
    title = `${workerName} failed`;
  }

  const metadata: SystemEventMetaItem[] = [
    { label: "Status", value: status },
    { label: "Worker", value: workerName },
  ];
  if (workerId) metadata.push({ label: "Agent ID", value: workerId, mono: true });
  if (supervisionId) metadata.push({ label: "Supervision", value: supervisionId, mono: true });

  return {
    kind: "supervision",
    category: "supervision",
    icon,
    tone,
    title,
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

  const title = label ? `Timer: ${label}` : preview ? `Timer: ${preview}` : "Timer";
  const detail = label && preview && preview !== label ? preview : null;

  const metadata: SystemEventMetaItem[] = [{ label: "Source", value: "Timer" }];
  if (label) metadata.push({ label: "Label", value: label });

  return {
    kind: "timer",
    category: "timer",
    icon: "clock",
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
  const extracted = extractSenderFromAgentBody(body);
  return buildAgentMessageEvent(
    extracted.cleanBody,
    rawText,
    wrappedByLocalProgram,
    extracted.senderName,
    extracted.senderId,
    extracted.senderEmoji,
  );
}

function buildAgentMessageEvent(
  body: string,
  rawText: string,
  wrappedByLocalProgram: boolean,
  senderName: string | null,
  senderId: string | null,
  senderEmoji: string | null = null,
): SystemEvent {
  const preview = body ? previewLine(body, 90) : null;
  const displaySender = senderName
    ? (senderEmoji ? `${senderEmoji} ${senderName}` : senderName)
    : senderId
      ? (senderEmoji ? `${senderEmoji} ${senderId}` : senderId)
      : null;
  const title = displaySender ? `Message from ${displaySender}` : "Message from another agent";

  const metadata: SystemEventMetaItem[] = [];
  if (displaySender) {
    metadata.push({ label: "From", value: displaySender });
  } else {
    metadata.push({ label: "Source", value: "Agent message" });
  }
  if (senderId) {
    metadata.push({ label: "Agent ID", value: senderId, mono: true });
  }

  return {
    kind: "localProgram",
    category: "agent",
    icon: "arrowLeft",
    tone: "neutral",
    title,
    detail: preview,
    wrappedByLocalProgram,
    metadata,
    jsonText: null,
    bodyText: body,
    rawText,
    agent: {
      senderName,
      senderEmoji,
      senderId,
    },
  };
}

function extractSenderFromAgentBody(body: string): {
  senderName: string | null;
  senderEmoji: string | null;
  senderId: string | null;
  cleanBody: string;
} {
  // 1. Bracketed `[From <Name>]` or `[From <Name> (<id>)]` header inside `[From a local program]`.
  const innerFrom = INNER_FROM_PREFIX.exec(body);
  if (innerFrom) {
    const inside = (innerFrom[1] ?? "").trim();
    if (inside && inside.toLowerCase() !== "a local program") {
      const parsed = parseAgentSenderHeader(inside);
      if (parsed.name || parsed.id) {
        return {
          senderName: parsed.name ?? parsed.id,
          senderEmoji: parsed.emoji,
          senderId: parsed.id,
          cleanBody: body.slice(innerFrom[0].length).trim(),
        };
      }
    }
  }

  // 2. Leading `From: <Name>` or `Sender: <Name>` metadata line.
  const fromLine = /^(?:From|Sender):[ \t]+([^\n]{2,120}?)(?:\r?\n|$)/i.exec(body);
  if (fromLine) {
    const parsed = parseAgentSenderHeader(fromLine[1] ?? "");
    const resolvedName = parsed.name ?? parsed.id;
    if (resolvedName && !/[.!?]$/.test(resolvedName)) {
      return {
        senderName: resolvedName,
        senderEmoji: parsed.emoji,
        senderId: parsed.id,
        cleanBody: body.slice(fromLine[0].length).trim(),
      };
    }
  }

  // 3. Conversational self-introduction on the first line (e.g. "Hey team! Clankmail Coordinator (958775a4) here — ...").
  const firstLine = body.split(/\r?\n/, 1)[0]?.trim() ?? "";
  if (firstLine) {
    const head = firstLine.slice(0, 200);
    const intro = extractConversationalSender(head);
    if (intro) {
      const split = splitLeadingEmoji(intro.name);
      return {
        senderName: split.name,
        senderEmoji: split.emoji,
        senderId: intro.id,
        cleanBody: body,
      };
    }
  }

  return { senderName: null, senderEmoji: null, senderId: null, cleanBody: body };
}

function extractConversationalSender(firstLine: string): { name: string; id: string | null } | null {
  // Match "<Greeting>! <Name> (<id>) here..." or "<Name> (<id>) here..."
  const afterGreeting = /^(?:(?:Hey|Hi|Hello)\b[^.!?\n,]{0,40}[.!?,]\s+)?([^\n,.!?;:()]{2,56}?)(?:\s*\(([^()]{2,64})\))?\s+here(?=$|[\s,!.—–:-])/i.exec(firstLine);
  if (!afterGreeting) return null;

  const rawName = collapseInline(afterGreeting[1] ?? "").replace(/^(?:it'?s|this is)\s+/i, "").trim();
  const id = collapseInline(afterGreeting[2] ?? "") || null;
  if (!rawName || rawName.length > 48) return null;

  const words = rawName.split(/\s+/).filter(Boolean);
  if (words.length === 0 || words.length > 5) return null;

  const firstWord = (words[0] ?? "").replace(/^[^\p{L}\p{N}]+/u, "").toLowerCase();
  if (!firstWord || INTRO_STOPWORDS.has(firstWord)) return null;
  if (firstWord === "ask" && words.length === 1) return null;

  // Without a parenthetical ID, require name-like capitalization (or known brand prefix like mcpfs/axo).
  if (!id) {
    const looksLikeProperName = words.every(word => {
      const clean = word.replace(/^[^\p{L}\p{N}]+/u, "");
      if (!clean) return true;
      const lower = clean.toLowerCase();
      if (lower === "mcpfs" || lower === "axo" || lower === "ci" || lower === "ai") return true;
      return /^[A-Z]/.test(clean);
    });
    if (!looksLikeProperName) return null;
  }

  return { name: rawName, id };
}

function splitNameAndId(raw: string): { name: string; id: string | null } {
  const trimmed = collapseInline(raw);
  const paren = /^(.+?)\s*\(([^()]{1,128})\)(?:\s+[—–-]\s+.+)?\s*$/.exec(trimmed);
  if (paren) {
    const name = (paren[1] ?? "").trim();
    const id = (paren[2] ?? "").trim();
    if (name && id && /^[A-Za-z0-9_.:-]+$/.test(id)) {
      return { name, id };
    }
  }
  return { name: trimmed, id: null };
}

function splitLeadingEmoji(raw: string): { emoji: string | null; name: string } {
  const trimmed = collapseInline(raw);
  const space = trimmed.indexOf(" ");
  if (space > 0) {
    const head = trimmed.slice(0, space);
    const tail = trimmed.slice(space + 1).trim();
    if (
      tail.length > 0
      && head.length <= 16
      && !/[A-Za-z0-9]/.test(head)
      && /\p{Extended_Pictographic}/u.test(head)
    ) {
      return { emoji: head, name: tail };
    }
  }
  return { emoji: null, name: trimmed };
}

function parseAgentSenderHeader(raw: string): {
  emoji: string | null;
  name: string | null;
  id: string | null;
} {
  const { name: rawName, id: parenId } = splitNameAndId(raw);
  const { emoji, name } = splitLeadingEmoji(rawName);
  if (!parenId && name && /^[A-Za-z0-9_.-]+:[A-Za-z0-9_.:-]+$/.test(name)) {
    return { emoji, name, id: name };
  }
  return { emoji, name: name || null, id: parenId };
}

function fallbackOriginEvent(origin: string, rawText: string): SystemEvent {
  const trimmed = rawText.trim();
  const preview = trimmed ? previewLine(trimmed, 110) : null;
  switch (origin) {
    case "mcpfs":
      return {
        kind: "mcpfs",
        category: "mcp",
        icon: "bolt",
        tone: "neutral",
        title: "mcpfs: Event",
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
        category: "supervision",
        icon: "eye",
        tone: "neutral",
        title: "Supervision update",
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
        category: "timer",
        icon: "clock",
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
  return text
    .replace(/[\r\n\t\u2028\u2029]+/g, " ")
    .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, "")
    .replace(/\s{2,}/g, " ")
    .trim();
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
