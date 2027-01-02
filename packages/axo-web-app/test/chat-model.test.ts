import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { AxoRpcError, type AccountEvents, type ClientRecord, type ClientSession, type OpenRequest } from "@axo/app";
import { inlineSpans, parseMarkdown } from "../src/chat/markdown.ts";
import { assetFilesIn, attachmentsIn, canAnswerQuestionHere, ChatTranscript, toolInput, type ToolActivity } from "../src/chat/transcript.ts";
import { toolGroups, toolGroupTitle, toolPreview } from "../src/chat/tool-groups.ts";
import { toolLabel, toolSummary } from "../src/chat/tool-labels.ts";
import { hostFamily, hostIcon } from "../src/chat/host-model.ts";
import { ConversationFeed } from "../src/chat/feed.ts";
import { canLeaveEndOnTouch, canLeaveEndOnWheel, followsAfterScroll, isAtScrollEnd } from "../src/chat/scroll-follow.ts";
import { ElicitationNotifications } from "../src/chat/elicitation-notifications.ts";
import { insertSkill, matchingSkills, mentionsSkill, skillName, skillQuery } from "../src/chat/skills.ts";
import { conversationRows, levelsOf, matchingCommands, matchingModels, modelsByProvider, pendingLabel, runtimeLabel, slashQuery, withCommand } from "../src/chat/pi-controls.ts";
import type { UploadAsset } from "../src/chat/assets.ts";
import { safeFileName } from "../src/chat/assets.ts";
import { appendTranscript, VoicePrompt, voiceMessages, waveformHeight, type DictationEngine } from "../src/chat/voice.ts";
import { appsResults, changeQueue, clampWebviewHeight, QUEUE_CONFLICT, webviewDocument, webviewOpenUrl, type PiModel, type QueueRequest, type QueueSnapshot } from "@axo/protocol";
import { assistantPath, mcpfsOAuthStart, parseRoute, parseSettingsRoute, routePath, settingsPath, signInTarget, type SettingsRoute } from "../src/chat/route.ts";
import { parseAuthenticatedSession } from "../src/auth-session.ts";
import { ChatCache } from "../src/chat/cache.ts";
import { PROJECT_CONFLICT, PROJECT_SESSION_PENDING, type Project, type ProjectRequest, type ProjectSnapshot } from "@axo/protocol";
import { adjacentChat, adjacentItem, chatSections, shownChatSections, sidebarNavKey, sidebarNavTargets, defaultGrouping, groupOf, holdingSections, ordered, parseGrouping, sessionActivity, SessionPins, SessionSeen, compareChatTitles, workingFirst } from "../src/chat/sidebar.ts";
import { ChatWorkbench, MAX_HYDRATED_EARLIER_CHATS, initialPageSize, lastActivity, maxMessageBytes, projectArchiveFallback, recentChatList, sessionDuration, shortAge, type AccountLink, type ChatBackend, type Session } from "../src/chat/workbench.ts";

test("an agent page is sandboxed and cannot open a non-https URL", () => {
  const document = webviewDocument("<p>graph</p>", { scheme: "dark", reducedMotion: false, vars: { "--bg": "transparent" } });
  assert.match(document, /default-src 'none'/);
  assert.match(document, /cdn\.jsdelivr\.net/);
  assert.equal(document.includes("</script><script>"), false);
  assert.equal(webviewOpenUrl("https://example.com/a"), "https://example.com/a");
  assert.equal(webviewOpenUrl("javascript:alert(1)"), null);
  assert.equal(clampWebviewHeight(9_000, 320), 4_000);
  assert.equal(clampWebviewHeight("tall", 320), 320);
});

test("share records replay into one status at the original position, not an assistant turn", () => {
  const operationId = "12345678-1234-1234-1234-123456789abc";
  const shareId = "AbCdEfGhIjKlMnOpQrStUv", url = `https://axo.leostera.dev/s/${shareId}/stars`;
  const status = (cursor: number, stage: string, extra = {}) => ({ cursor, id: null, format: "pi/3",
    line: JSON.stringify({ type: "custom", customType: "axo_share_status", data: { operationId, stage, redacted: false, ...extra } }),
  });
  const preparing = status(1, "preparing"), approval = status(3, "awaitingApproval"), shared = status(4, "shared", { url, shareId });
  const transcript = new ChatTranscript();
  transcript.append([approval, shared]);
  transcript.prepend([preparing, said(2, "user", "Another message")]);
  transcript.append([approval, shared]);
  assert.deepEqual(transcript.messages.map(m => m.role), ["share","user"]);
  assert.equal(transcript.messages[0]?.share?.url, url);
  transcript.cut(3);
  assert.equal(transcript.messages[0]?.share?.url, null);
  assert.equal(transcript.messages[0]?.share?.label, "Waiting for publication approval");
  assert.equal(transcript.question, null, "status alone cannot create an approval");
  for (const stage of ["failed","cancelled","uncertain"]) {
    transcript.append([status(transcript.lastCursor + 1, stage, { url, shareId, error: "Could not reach host" })]);
    assert.equal(transcript.messages.length, 2);
    assert.equal(transcript.messages[0]?.share?.error, "Could not reach host");
    assert.equal(transcript.messages[0]?.share?.url, null);
  }
  for (const forged of [
    { url: url.replace("axo.leostera.dev", "example.test"), shareId },
    { url: url.replace("https://", "https://person@"), shareId },
    { url: url.replace(".dev/", ".dev:443/"), shareId },
    { url: url + "?query", shareId }, { url: url + "#fragment", shareId },
    { url: url + "/extra", shareId }, { url }, { url, shareId: "X".repeat(22) },
  ]) {
    transcript.append([status(transcript.lastCursor + 1, "shared", forged)]);
    assert.equal(transcript.messages[0]?.share?.url, null);
  }
});

test("terminal-only and untitled prompts never manufacture remote question cards", () => {
  for (const kind of ["select", "editor", "custom"] as const) {
    const transcript = new ChatTranscript();
    transcript.progress("question", { kind });
    assert.ok(transcript.question, "hiding the card does not answer or dismiss the pending prompt");
    assert.equal(canAnswerQuestionHere(transcript.question), false);
    assert.equal(canAnswerQuestionHere({ kind, title: "Choices are elsewhere" }), false);
  }
  for (const kind of ["confirm", "input"] as const) {
    assert.equal(canAnswerQuestionHere({ kind, title: "A real question?" }), true);
    assert.equal(canAnswerQuestionHere({ kind, title: null }), false);
    assert.equal(canAnswerQuestionHere({ kind, title: "  " }), false);
  }
});

const hostId = "1e1e7f91-3d8f-4f97-8f71-4fc7d53313c6";
const hostGeneration = "f9c5761c-3b2d-42a8-bb19-9a8c0b8cf230";
const hash = `sha256:${"0".repeat(64)}`;

/** A Pi session file line at `cursor`: a message entry. */
function said(cursor: number, role: string, content: unknown, extra: Record<string, unknown> = {}): ClientRecord {
  const id = `e${cursor}`;
  return { cursor, id, format: "pi/3", hash, line: JSON.stringify({ type: "message", id, parentId: cursor > 1 ? `e${cursor - 1}` : null, timestamp: "2026-10-16T12:00:00.000Z", message: { role, content, ...extra } }) };
}
/** The receipt the Session's Pi writes just before a client's prompt (RFD0024). */
function receipt(cursor: number, commandId: string): ClientRecord {
  return { cursor, id: `e${cursor}`, format: "pi/3", hash, line: JSON.stringify({ type: "custom", id: `e${cursor}`, parentId: null, timestamp: "2026-10-16T12:00:00.000Z", customType: "axo.command", data: { commandId } }) };
}
function cancelled(cursor: number, commandId: string): ClientRecord {
  return { ...other(cursor), line: JSON.stringify({ type: "custom", id: `e${cursor}`, customType: "axo.command.cancelled", data: { commandId } }) };
}
/** What the Session's Pi writes when it accepts a client's prompt it cannot take at once (RFD0033). */
function queued(cursor: number, commandId: string, text: string, delivery: "followUp" | "steer" | "interrupt" = "followUp", attachments: unknown[] = []): ClientRecord {
  return { cursor, id: `e${cursor}`, format: "pi/3", hash, line: JSON.stringify({ type: "custom", id: `e${cursor}`, parentId: null, timestamp: "2026-10-16T12:00:00.000Z", customType: "axo.command.queued", data: { commandId, delivery, text, attachments } }) };
}
function other(cursor: number): ClientRecord {
  return { cursor, id: `e${cursor}`, format: "pi/3", hash, line: JSON.stringify({ type: "model_change", id: `e${cursor}`, parentId: null, provider: "x", modelId: "y" }) };
}
function transcriptOf(records: ClientRecord[]): ChatTranscript {
  const transcript = new ChatTranscript();
  transcript.append(records);
  return transcript;
}

test("transcript notices survive reconstruction without exposing raw errors or summaries", () => {
  const records = [
    said(1, "user", "Keep my conversation"),
    { ...other(2), line: JSON.stringify({ type: "compaction", id: "e2", summary: "private summary" }) },
    said(3, "assistant", [], { stopReason: "error", errorMessage: "429 insufficient_quota: private provider detail" }),
    said(4, "assistant", "Partial reply", { stopReason: "error", errorMessage: "context_length_exceeded" }),
    said(5, "assistant", [], { stopReason: "error", errorMessage: "429 rate_limit_exceeded" }),
    said(6, "assistant", [], { stopReason: "aborted", errorMessage: "insufficient_quota" }),
  ];
  const transcript = transcriptOf(records);
  transcript.append(records);
  assert.deepEqual(transcript.messages.map(({ role, text }) => [role, text]), [
    ["user", "Keep my conversation"],
    ["notice", "Context compacted."],
    ["warning", "Provider quota exhausted. Switch models or check your provider account."],
    ["assistant", "Partial reply"],
    ["warning", "Context limit reached. Compact the conversation or start a new session."],
  ]);

  // Axo Cloud terminal failures (api: "axo-cloud") always render actionable warnings instead of disappearing silently.
  const cloudRecords = [
    said(1, "user", "Run cloud turn"),
    said(2, "assistant", [], { api: "axo-cloud", stopReason: "error", errorMessage: "Cloud provider routes exhausted. Tried cloudflare:acct:google-ai-studio/gemini-4-neon (provider HTTP 403)." }),
    said(3, "assistant", [], { api: "axo-cloud", stopReason: "error", errorMessage: "Cloud provider routes exhausted. Tried cloudflare:acct:anthropic/claude-sonnet-4-6 (provider HTTP 402)." }),
    said(4, "assistant", [], { api: "axo-cloud", stopReason: "error", errorMessage: "Cloud provider routes exhausted. Tried cloudflare:acct:workers-ai/@cf/zai-org/glm-5.2 (provider HTTP 410)." }),
    said(5, "assistant", [], { api: "axo-cloud", stopReason: "error", errorMessage: "Cloud provider routes exhausted. Tried openai:acct:gpt-5 (cooldown active)." }),
  ];
  const cloudTranscript = transcriptOf(cloudRecords);
  cloudTranscript.append(cloudRecords);
  assert.deepEqual(cloudTranscript.messages.map(({ role, text }) => [role, text]), [
    ["user", "Run cloud turn"],
    ["warning", "Provider authentication or permission failed (HTTP 401/403). Check your credentials, BYOK keys, or billing in Settings → Providers."],
    ["warning", "Provider quota exhausted. Switch models or check your provider account."],
    ["warning", "This model is unavailable or deprecated on the selected provider. Choose another model."],
    ["warning", "Provider rate limit or cooldown active. Try another model or clear cooldowns in Settings → Providers."],
  ]);
});

// MARK: - Markdown

test("markdown splits a reply where its look changes", () => {
  const blocks = parseMarkdown("# Title\n\nSome **bold** words.\n\n- one\n  - two\n1. first\n> quoted\n\n---\n| a | b |\n|---|:-:|\n| 1 | 2 |\n```ts\nconst x = 1;\n```");
  assert.deepEqual(blocks.map(block => block.kind), ["heading", "paragraph", "listItem", "listItem", "listItem", "quote", "rule", "table", "code"]);
  assert.deepEqual(blocks[3], { kind: "listItem", marker: { kind: "bullet" }, depth: 1, text: "two" });
  assert.deepEqual(blocks[4], { kind: "listItem", marker: { kind: "number", value: 1 }, depth: 0, text: "first" });
  assert.deepEqual(blocks[7], { kind: "table", header: ["a", "b"], rows: [["1", "2"]] });
  assert.deepEqual(blocks[8], { kind: "code", language: "ts", text: "const x = 1;" });
});

test("pipes in table math and code stay in their cells without shifting later columns", () => {
  const math = String.raw`\(a \mid |b|\)`;
  const table = ["$|x|$ | Notes", "--- | ---", "| " + math + " | result |", "`a|b` | code", "$|outside|$"];
  assert.deepEqual(parseMarkdown(table.join("\n")), [
    { kind: "table", header: ["$|x|$", "Notes"], rows: [[math, "result"], ["`a|b`", "code"]] },
    { kind: "paragraph", text: "$|outside|$" },
  ]);
});

test("an unclosed code fence runs to the end, so a reply still arriving keeps its code", () => {
  assert.deepEqual(parseMarkdown("Look:\n```\nline one\nline two"), [
    { kind: "paragraph", text: "Look:" },
    { kind: "code", language: null, text: "line one\nline two" },
  ]);
});

test("inline links are kept only for http and https; other targets leave the label", () => {
  assert.deepEqual(inlineSpans("see [docs](https://x.dev), [bad](javascript:alert) and [`a.ts`](src/a.ts)"), [
    { kind: "text", text: "see " },
    { kind: "link", children: [{ kind: "text", text: "docs" }], href: "https://x.dev" },
    { kind: "text", text: ", " },
    { kind: "text", text: "bad" },
    { kind: "text", text: " and " },
    { kind: "code", text: "a.ts" },
  ]);
});

test("plain web URLs become links without swallowing prose punctuation", () => {
  assert.deepEqual(inlineSpans("See https://example.com/docs?q=one&lang=en#here, then www.example.org."), [
    { kind: "text", text: "See " },
    { kind: "link", href: "https://example.com/docs?q=one&lang=en#here", children: [{ kind: "text", text: "https://example.com/docs?q=one&lang=en#here" }] },
    { kind: "text", text: ", then " },
    { kind: "link", href: "https://www.example.org", children: [{ kind: "text", text: "www.example.org" }] },
    { kind: "text", text: "." },
  ]);
  for (const url of ["https://en.wikipedia.org/wiki/Function_(mathematics)", "http://localhost:3000/a_b", "https://example.com/a*b*c", "https://[::1]:8080/a"]) {
    assert.deepEqual(inlineSpans("(" + url + ")."), [
      { kind: "text", text: "(" },
      { kind: "link", href: url, children: [{ kind: "text", text: url }] },
      { kind: "text", text: ")." },
    ], url);
  }
});

test("automatic links preserve formatting, code and math without nesting anchors", () => {
  assert.deepEqual(inlineSpans("**https://example.com/a_b**"), [
    { kind: "strong", children: [{ kind: "link", href: "https://example.com/a_b", children: [{ kind: "text", text: "https://example.com/a_b" }] }] },
  ]);
  assert.deepEqual(inlineSpans("[https://label.example](https://target.example)"), [
    { kind: "link", href: "https://target.example", children: [{ kind: "text", text: "https://label.example" }] },
  ]);
  assert.deepEqual(inlineSpans("`https://code.example` $https://math.example$"), [
    { kind: "code", text: "https://code.example" }, { kind: "text", text: " " },
    { kind: "math", text: "https://math.example", source: "$https://math.example$" },
  ]);
  for (const text of ["javascript:alert(1)", "javascript:https://example.com", "file:///tmp/example", "ftp://www.example.com", "name@www.example.com", "https://", "www."]) {
    assert.deepEqual(inlineSpans(text), [{ kind: "text", text }], text);
  }
});

test("bold and italics hold code and links, as replies write them", () => {
  assert.deepEqual(inlineSpans("**`agent` Worker** — *very* nice, snake_case_name stays"), [
    { kind: "strong", children: [{ kind: "code", text: "agent" }, { kind: "text", text: " Worker" }] },
    { kind: "text", text: " — " },
    { kind: "emphasis", children: [{ kind: "text", text: "very" }] },
    { kind: "text", text: " nice, snake_case_name stays" },
  ]);
});

test("inline math keeps its TeX and fallback source, including inside Markdown", () => {
  const dollar = "$a_b * c$";
  const parens = String.raw`\(\frac{1}{2}\)`;
  assert.deepEqual(inlineSpans("**" + dollar + "** and [" + parens + "](https://x.dev)"), [
    { kind: "strong", children: [{ kind: "math", text: "a_b * c", source: dollar }] },
    { kind: "text", text: " and " },
    { kind: "link", href: "https://x.dev", children: [{ kind: "math", text: String.raw`\frac{1}{2}`, source: parens }] },
  ]);
  assert.deepEqual(inlineSpans(String.raw`$x+\$y$ and \(a\\)b\)`), [
    { kind: "math", text: String.raw`x+\$y`, source: String.raw`$x+\$y$` },
    { kind: "text", text: " and " },
    { kind: "math", text: String.raw`a\\)b`, source: String.raw`\(a\\)b\)` },
  ]);
});

test("currency, escaped delimiters, and unfinished inline math stay as text", () => {
  for (const text of [
    "$5, $10.50, and $20",
    "$5–$10",
    "$ x$ and $x $",
    String.raw`\$x\$ and \\(x\\)`,
    "$x\n+y$",
    String.raw`The result is \(\frac{1}{`,
    "The result is $x +",
    "Not standalone $$x$$",
  ]) {
    assert.deepEqual(inlineSpans(text), [{ kind: "text", text }], text);
  }
  assert.deepEqual(inlineSpans("Costs $5, with $x$ remaining"), [
    { kind: "text", text: "Costs $5, with " },
    { kind: "math", text: "x", source: "$x$" },
    { kind: "text", text: " remaining" },
  ]);
});

test("math delimiters in code spans and fences remain literal", () => {
  const code = String.raw`$x$ \(y\)`;
  assert.deepEqual(inlineSpans("`" + code + "` and ``a`" + code + "``"), [
    { kind: "code", text: code },
    { kind: "text", text: " and " },
    { kind: "code", text: "a`" + code },
  ]);
  const fenced = "$$x$$\n\\[\ny\n\\]";
  assert.deepEqual(parseMarkdown("```tex\n" + fenced + "\n```"), [
    { kind: "code", language: "tex", text: fenced },
  ]);
  assert.deepEqual(parseMarkdown("$$\n```\n$$\n```"), [
    { kind: "paragraph", text: "$$" },
    { kind: "code", language: null, text: "$$" },
  ]);
});

test("standalone display math works on one or more lines, without needing blank lines", () => {
  const dollar = "$$\n  x &= y\n  z &= w\n$$";
  const brackets = String.raw`\[\frac{1}{2}\]`;
  assert.deepEqual(parseMarkdown("Before\n  " + dollar + "  \n" + brackets + "\nAfter"), [
    { kind: "paragraph", text: "Before" },
    { kind: "math", text: "x &= y\n  z &= w", source: dollar },
    { kind: "math", text: String.raw`\frac{1}{2}`, source: brackets },
    { kind: "paragraph", text: "After" },
  ]);
  assert.deepEqual(parseMarkdown("$$x$$\n\\[\ny\n\\]"), [
    { kind: "math", text: "x", source: "$$x$$" },
    { kind: "math", text: "y", source: "\\[\ny\n\\]" },
  ]);
});

test("unfinished and non-standalone display formulas do not consume Markdown", () => {
  for (const text of [
    "Text $$x$$",
    "$$x$$ and $$y$$",
    "$$\nx +",
    "\\[\nx +",
    String.raw`\\[x\\]`,
    String.raw`\$$x$$`,
    String.raw`\[x\\]`,
  ]) {
    assert.deepEqual(parseMarkdown(text), [{ kind: "paragraph", text }], text);
  }
  assert.deepEqual(parseMarkdown("$$\nx\n# Still a heading"), [
    { kind: "paragraph", text: "$$\nx" },
    { kind: "heading", level: 1, text: "Still a heading" },
  ]);
});

test("long runs of unmatched math delimiters stay literal", () => {
  const inline = "\\(x \\[x $5 ".repeat(20_000);
  const display = "\\[\nx\n".repeat(20_000).trimEnd();
  assert.deepEqual(inlineSpans(inline), [{ kind: "text", text: inline }]);
  assert.deepEqual(parseMarkdown(display), [{ kind: "paragraph", text: display }]);
});

// MARK: - Transcript

test("a tool's result fills in the tool that asked, and is not a message of its own", () => {
  const transcript = transcriptOf([
    said(1, "user", "list files"),
    said(2, "assistant", [
      { type: "text", text: "Looking." },
      { type: "toolCall", id: "call-1", name: "bash", arguments: { command: "ls" } },
    ]),
    other(3),
    said(4, "toolResult", [{ type: "text", text: "README.md" }], { toolCallId: "call-1" }),
  ]);
  assert.deepEqual(transcript.messages.map(message => message.role), ["user", "assistant", "tool"]);
  assert.deepEqual(transcript.messages.map(message => message.id), ["e1", "e2", "e2#1"]);
  const tool = transcript.messages[2]!.tool!;
  assert.equal(tool.command, "ls");
  assert.equal(tool.status, "completed");
  assert.equal(tool.output, "README.md");
});

test("a failed tool says so, and a result that came first is used when the call arrives", () => {
  const transcript = transcriptOf([
    said(1, "toolResult", "boom", { toolCallId: "call-9", isError: true }),
    said(2, "assistant", [{ type: "toolCall", id: "call-9", name: "read", arguments: { path: "a.txt" } }]),
  ]);
  assert.equal(transcript.messages[0]!.tool!.status, "failed");
  assert.equal(transcript.messages[0]!.tool!.subtitle, "a.txt");
});

test("records held are never repeated, and the reply being written goes once it is whole", () => {
  const transcript = new ChatTranscript();
  transcript.settle(true);
  transcript.progress("message", { message: { role: "assistant", content: [{ type: "text", text: "Hel" }] } });
  assert.equal(transcript.live[0]!.text, "Hel");
  transcript.append([said(1, "assistant", "Hello")]);
  transcript.append([said(1, "assistant", "Hello")]);
  assert.equal(transcript.live.length, 0);
  assert.equal(transcript.messages.length, 1);
  transcript.settle(false);
  assert.equal(transcript.working, false);
});

test("progress for a reply already recorded is not shown again, as when it arrives late or a chat reopens", () => {
  const transcript = new ChatTranscript();
  transcript.settle(true);
  transcript.append([said(1, "assistant", "Hello", { timestamp: 1000 })]);
  transcript.progress("message", { message: { role: "assistant", timestamp: 1000, content: [{ type: "text", text: "Hello" }] } });
  assert.equal(transcript.live.length, 0, "the recorded reply is not written out again");
  transcript.progress("message", { message: { role: "assistant", timestamp: 2000, content: [{ type: "text", text: "Next" }] } });
  assert.equal(transcript.live[0]!.text, "Next", "the next reply still shows as it is written");
});

test("a reply keeps its key from its first live words to its record, so the screen keeps it", () => {
  const transcript = new ChatTranscript();
  transcript.settle(true);
  transcript.progress("message", { message: { role: "assistant", timestamp: 3000, content: [{ type: "thinking", thinking: "Hmm" }, { type: "text", text: "Hel" }] } });
  const live = transcript.live.map(message => message.key);
  transcript.append([said(1, "assistant", [{ type: "thinking", thinking: "Hmm" }, { type: "text", text: "Hello" }], { timestamp: 3000 })]);
  assert.deepEqual(transcript.messages.map(message => message.key), live);
  assert.notEqual(transcript.messages[0]!.key, transcript.messages[1]!.key);
});

test("a running tool shows its output so far, until its result is recorded", () => {
  const transcript = transcriptOf([said(1, "assistant", [{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "make" } }])]);
  transcript.progress("call-1", { toolCallId: "call-1", partialResult: { content: [{ type: "text", text: "building" }] } });
  assert.equal(transcript.messages[0]!.tool!.output, "building");
  transcript.append([said(2, "toolResult", "built", { toolCallId: "call-1" })]);
  assert.deepEqual([transcript.messages[0]!.tool!.status, transcript.messages[0]!.tool!.output], ["completed", "built"]);
});

test("a question shows until its slot is cleared", () => {
  const transcript = new ChatTranscript();
  transcript.progress("question", { kind: "confirm", title: "Delete it?" });
  assert.deepEqual(transcript.question, { kind: "confirm", title: "Delete it?" });
  transcript.progress("question", null);
  assert.equal(transcript.question, null);
});

test("older pages go first, and a cut drops what came after it", () => {
  const transcript = transcriptOf([said(3, "user", "third"), said(4, "assistant", "fourth")]);
  transcript.prepend([said(1, "user", "first"), said(2, "assistant", "second"), said(3, "user", "third")]);
  assert.deepEqual(transcript.messages.map(message => message.text), ["first", "second", "third", "fourth"]);
  transcript.cut(2);
  assert.deepEqual(transcript.messages.map(message => message.text), ["first", "second"]);
  assert.equal(transcript.lastCursor, 2);
});

test("a picture without its data is named, and one with it is shown", () => {
  const transcript = transcriptOf([said(1, "user", [{ type: "text", text: "look" }, { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" }, { type: "image" }])]);
  const message = transcript.messages[0]!;
  assert.equal(message.text, "look\n[Image attachment]");
  assert.equal(message.images.length, 1);
  assert.match(message.images[0]!.src, /^data:image\/png;base64,/);
});

test("asset-referenced image blocks resolve to the account asset URL without fallback text", () => {
  const imgHex = "a1".repeat(32);
  const badHex = "b2".repeat(32);
  const transcript = transcriptOf([
    said(1, "user", [
      { type: "text", text: `check this\n[Attached image: board.png at axo://assets/${imgHex} axo-asset:sha256:${imgHex}]` },
      { type: "image", asset: `sha256:${imgHex}`, mimeType: "image/png", name: "board.png", size: 2048 },
    ]),
    said(2, "user", [
      { type: "text", text: `[Attached image: only.webp at axo://assets/${imgHex} axo-asset:sha256:${imgHex}]` },
      { type: "image", asset: `sha256:${imgHex}`, mimeType: "image/webp", name: "only.webp", size: 512 },
    ]),
    said(3, "user", [
      { type: "text", text: "rejected" },
      { type: "image", asset: `sha256:${badHex}`, mimeType: "image/svg+xml" },
      { type: "image", asset: "sha256:../escape", mimeType: "image/png" },
      { type: "image", asset: `sha256:${badHex}` },
    ]),
    said(4, "assistant", [
      { type: "text", text: "Here it is." },
      { type: "image", asset: `sha256:${imgHex}`, mimeType: "image/jpeg" },
    ]),
  ]);
  const [first, imageOnly, rejected, reply] = transcript.messages;
  assert.equal(first!.text, "check this");
  assert.deepEqual(first!.images, [{ src: `/api/v1/account/assets/${imgHex}` }]);
  assert.equal(first!.hasAttachments, true);
  assert.equal(imageOnly!.text, "");
  assert.deepEqual(imageOnly!.images, [{ src: `/api/v1/account/assets/${imgHex}` }]);
  assert.equal(rejected!.text, "rejected\n[Image attachment]\n[Image attachment]\n[Image attachment]");
  assert.deepEqual(rejected!.images, []);
  assert.equal(reply!.text, "Here it is.");
  assert.deepEqual(reply!.images, [{ src: `/api/v1/account/assets/${imgHex}` }]);
});

test("a line the format does not know, or a format it does not know, shows nothing", () => {
  const transcript = transcriptOf([
    { cursor: 1, id: null, format: "pi/3", hash, line: "not json" },
    { ...said(2, "user", "elsewhere"), format: "other/1" as never },
    said(3, "user", "here"),
  ]);
  assert.deepEqual(transcript.messages.map(message => message.text), ["here"]);
});

test("user messages use the same safe Markdown blocks as assistant messages", () => {
  const text = "**bold** and `code`\n\n- list item\n\n```ts\nconst n = 1;\n```";
  const message = transcriptOf([said(1, "user", text)]).messages[0]!;
  assert.deepEqual(message.blocks, parseMarkdown(text));
  assert.deepEqual(message.blocks.map(block => block.kind), ["paragraph", "listItem", "code"]);
});

// MARK: - Menu

/** A Session ID for fixture `n`; they sort like the numbers they come from. */
const sid = (n: number) => `${n.toString(16).padStart(8, "0")}-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
function session(n: number, folderName: string | null = "axo", extra: Partial<Session> = {}): Session {
  return {
    hostId, sessionId: sid(n), folderName, name: `Chat ${n}`, emoji: null,
    hasAgent: true, createdAt: null, lastMessageAt: null, archived: false, status: "ready", ...extra,
  };
}
function host(sessions: Session[], status: "online" | "offline" = "online") {
  return { hostId, hostGeneration, hostKind: "macos", label: "Studio", status, lastSeenAt: "2026-10-16T12:00:00.000Z", sessions };
}

const at = (iso: string) => Date.parse(iso) / 1000;

test("a chat's activity is its latest finished message, or its creation", () => {
  assert.equal(lastActivity(session(1, "Axo", { lastMessageAt: at("2026-10-27T09:00:00Z"), createdAt: at("2026-10-26T00:00:00Z") })),
    Date.parse("2026-10-27T09:00:00Z"));
  assert.equal(lastActivity(session(2, "Axo", { createdAt: at("2026-10-27T11:00:00Z") })),
    Date.parse("2026-10-27T11:00:00Z"), "a chat with no messages yet counts from its creation");
  assert.equal(lastActivity(session(3)), 0);
});

test("the recent list puts every chat on every Mac in one list, the most recently active first", () => {
  const laptop = { ...host([session(9, "Axo", { lastMessageAt: at("2026-10-27T10:30:00Z") })]), hostId: "11111111-2222-4333-8444-555555555555", label: "Laptop" };
  const list = recentChatList([host([
    session(1, "Axo", { lastMessageAt: at("2026-10-27T08:00:00Z") }),
    session(2, "Website", { lastMessageAt: at("2026-10-27T11:00:00Z") }),
    session(3, null, { hasAgent: false, lastMessageAt: at("2026-10-27T11:59:00Z") }),
    session(4, null, { createdAt: at("2026-10-27T10:00:00Z") }),
    session(5, null, { archived: true, lastMessageAt: at("2026-10-27T11:58:00Z") }),
  ]), laptop]);
  assert.deepEqual(list.map(entry => entry.session.sessionId), [2, 9, 4, 1].map(sid), "no bare terminals or archived chats; across folders and Macs");
});

// MARK: - Pins and groups

test("pins toggle, drop duplicates and anything that is not an id, and keep only the newest 256", () => {
  const pins = SessionPins.parse(["a", "b", "a", 7, null]);
  assert.deepEqual(pins.ids, ["a", "b"]);
  assert.deepEqual(pins.toggled("c").ids, ["a", "b", "c"]);
  assert.deepEqual(pins.toggled("a").ids, ["b"]);
  assert.deepEqual(SessionPins.parse("nope").ids, []);
  const many = new SessionPins(Array.from({ length: 300 }, (_, index) => `s${index}`));
  assert.equal(many.ids.length, 256);
  assert.equal(many.ids[0], "s44", "the oldest pins go first");
});

test("sidebar defaults and saved preferences keep Sessions bounded", () => {
  assert.deepEqual(parseGrouping(undefined), defaultGrouping);
  assert.deepEqual(defaultGrouping, {
    activeWindowMinutes: 3, regroupIntervalSeconds: 30, unseenMarker: "dotAndBold",
    pinnedOrder: "pinned", sessionsOrder: "activity", showsGroupTitles: true,
    sessionsCollapsed: false, sessionsLimit: 50,
  });
  const odd = parseGrouping({ activeWindowMinutes: 0, regroupIntervalSeconds: 99_999, sessionsOrder: "pinned", unseenMarker: "glow", sessionsLimit: -3, sessionsCollapsed: "yes" });
  assert.equal(odd.activeWindowMinutes, 1);
  assert.equal(odd.regroupIntervalSeconds, 3_600);
  assert.equal(odd.sessionsOrder, "activity", "Sessions cannot be in pinned order");
  assert.equal(odd.unseenMarker, "dotAndBold");
  assert.equal(odd.sessionsLimit, 50);
  assert.equal(parseGrouping({ sessionsLimit: null }).sessionsLimit, 50);
  assert.equal(parseGrouping({ sessionsLimit: 1000 }).sessionsLimit, 50);
  assert.equal(odd.sessionsCollapsed, false);
  assert.equal(parseGrouping({ sessionsLimit: 10 }).sessionsLimit, 10);
  assert.deepEqual(parseGrouping({ earlierLimit: 10, earlierOrder: "name", earlierCollapsed: true }),
    { ...defaultGrouping, sessionsLimit: 10, sessionsOrder: "name" }, "legacy history settings never hide all sessions");
  assert.deepEqual(parseGrouping({ unseenStayActive: true }), defaultGrouping, "obsolete stored preference cannot restore unread-as-active");
});

test("a pending request and a silent agent can both be active", () => {
  const busy = session(1, "Axo", { status: "working", lastMessageAt: null });
  const online = { host: host([busy]), session: busy };
  const asking = new Set([busy.sessionId]);
  assert.deepEqual(sessionActivity(online), { status: "working", working: true });
  assert.deepEqual(sessionActivity(online, asking), { status: "needsAttention", working: true });
  const ready = { ...online, session: { ...busy, status: "ready" as const } };
  assert.deepEqual(sessionActivity(ready, asking), { status: "needsAttention", working: false });
  assert.deepEqual(sessionActivity(ready), { status: "ready", working: false });
  assert.deepEqual(sessionActivity({ ...online, host: host([busy], "offline") }), { status: "offline", working: false });
});

test("sidebar keeps working rows before recent history after pins and the directory keeps activity filters", () => {
  const now = Date.parse("2026-10-27T12:00:00Z");
  const seconds = (minutesAgo: number) => Math.floor((now - minutesAgo * 60_000) / 1000);
  const mac = host([
    session(1, "Axo", { name: "Zeta", lastMessageAt: seconds(1) }),
    session(2, "Axo", { name: "Alpha", lastMessageAt: seconds(2) }),
    session(3, "Axo", { name: "Busy", lastMessageAt: seconds(90), status: "working" }),
    session(4, "Axo", { name: "Quiet", lastMessageAt: seconds(60) }),
    session(5, "Axo", { name: "Older", lastMessageAt: seconds(120) }),
    session(6, "Axo", { name: "Pinned old", lastMessageAt: seconds(600) }),
    session(7, "Axo", { name: "Asking", lastMessageAt: seconds(500) }),
  ]);
  const entries = recentChatList([mac]);
  const pins = new SessionPins([sid(6)]);
  // Everything before now was seen, so only the window, status and pins decide.
  const seen = new SessionSeen(now);
  const state = { pins, seen, now, settings: defaultGrouping, asking: new Set([sid(7)]) };
  const sections = chatSections(entries, state);
  assert.deepEqual(sections.map(section => [section.group, section.entries.map(entry => entry.session.name)]), [
    ["pinned", ["Pinned old"]],
    ["sessions", ["Busy", "Zeta", "Alpha", "Quiet", "Older", "Asking"]],
  ]);
  assert.deepEqual(entries.filter(entry => groupOf(entry, state) === "active").map(entry => entry.session.name),
    ["Zeta", "Alpha", "Busy", "Asking"]);
  // A longer window keeps the hour-old chat Active.
  assert.equal(groupOf(entries.find(entry => entry.session.name === "Quiet")!, { ...state, settings: { ...defaultGrouping, activeWindowMinutes: 61 } }), "active");
  // Unread markers survive in Earlier; reading cannot change group membership.
  const unseen = new SessionSeen(now - 200 * 60_000);
  const older = entries.find(entry => entry.session.name === "Older")!;
  assert.equal(unseen.isUnseen(older), true);
  assert.equal(groupOf(older, { ...state, seen: unseen }), "earlier");
  assert.equal(groupOf(older, { ...state, seen: unseen.marked(older, now) }), "earlier");
});

test("working title order ignores case, leading whitespace, accents and activity; equal titles use host/session identity", () => {
  const entries = recentChatList([host([
    session(1, "Axo", { name: "Zebra", status: "working", lastMessageAt: 500 }),
    session(2, "Axo", { name: "  build 10", status: "working", lastMessageAt: 400 }),
    session(3, "Axo", { name: "Build 2", status: "working", lastMessageAt: 300 }),
    session(4, "Axo", { name: "álpha", status: "working", lastMessageAt: 200 }),
    session(5, "Axo", { name: "ALPHA", status: "working", lastMessageAt: 100 }),
    session(6, "Axo", { name: null, status: "working", lastMessageAt: 50 }),
  ])]);
  const sameTitleOtherHost = { ...entries[4]!, host: { ...entries[4]!.host, hostId: sid(99) } };
  const input = [...entries, sameTitleOtherHost];
  const keys = (rows: typeof input) => rows.map(entry => `${entry.host.hostId}/${entry.session.sessionId}`);
  const expected = [sameTitleOtherHost, entries[3]!, entries[4]!, entries[2]!, entries[1]!, entries[5]!, entries[0]!];
  assert.deepEqual(keys([...input].sort(compareChatTitles)), keys(expected));
  const updated = [...input].reverse().map((entry, index) => ({
    ...entry, session: { ...entry.session, updatedAt: index + 1000, lastMessageAt: index + 1000, createdAt: index + 1000 },
  }));
  assert.deepEqual(keys(workingFirst(updated)), keys(expected));
  assert.deepEqual(keys(ordered(updated, "name", new SessionPins())), keys(expected));
  assert.deepEqual(keys(input), keys([...entries, sameTitleOtherHost]), "sorting never mutates the source");
});

test("working-first defaults include starting, local runs and working questions, preserve pins and recent idle history", () => {
  const entries = recentChatList([host([
    session(1, "Axo", { name: "Idle newest", lastMessageAt: 900 }),
    session(2, "Axo", { name: "Zulu", status: "working", lastMessageAt: 800 }),
    session(3, "Axo", { name: "beta", status: "starting", lastMessageAt: 700 }),
    session(4, "Axo", { name: "Alpha local", lastMessageAt: 600 }),
    session(5, "Axo", { name: "Idle older", lastMessageAt: 500 }),
    session(6, "Axo", { name: "Pinned", status: "working", lastMessageAt: 400 }),
  ])]);
  const state = { pins: new SessionPins([sid(6)]), settings: defaultGrouping, asking: new Set([sid(2)]), working: new Set([sid(4)]) };
  const names = (rows: readonly typeof entries[number][]) => rows.map(entry => entry.session.name);
  const sections = chatSections(entries, state);
  assert.deepEqual(sections.map(section => [section.group, names(section.entries)]), [
    ["pinned", ["Pinned"]], ["sessions", ["Alpha local", "beta", "Zulu", "Idle newest", "Idle older"]],
  ]);
  const updated = recentChatList([host(entries.map((entry, index) => ({ ...entry.session, lastMessageAt: 1000 + index })))]);
  const rows = chatSections(updated, state).find(section => section.group === "sessions")!.entries;
  assert.deepEqual(names(rows), ["Alpha local", "beta", "Zulu", "Idle older", "Idle newest"]);
  const offline = { ...entries[1]!, host: { ...entries[1]!.host, status: "offline" as const } };
  const unavailable = { ...entries[1]!, session: { ...entries[1]!.session, status: "unavailable" as const } };
  assert.deepEqual(workingFirst([offline, unavailable, entries[2]!]), [entries[2]!, offline, unavailable]);
});

test("the session sort preference applies across active and older sessions", () => {
  const entries = recentChatList([host([
    session(1, "Axo", { name: "Zeta", status: "working", lastMessageAt: 300 }),
    session(2, "Axo", { name: "Alpha", lastMessageAt: 1 }),
  ])]);
  const sections = chatSections(entries, { pins: new SessionPins(), settings: { ...defaultGrouping, sessionsOrder: "name" } });
  assert.deepEqual(sections.map(section => section.entries.map(entry => entry.session.name)), [["Alpha", "Zeta"]]);
});

test("keyboard neighbors use rendered sections, not recency, and skip folded or limited rows", () => {
  const entries = recentChatList([host([session(1), session(2), session(3), session(4)])]);
  const row = (n: number) => entries.find(entry => entry.session.sessionId === sid(n))!;
  const sections = [{ group: "pinned" as const, entries: [row(3)] },
    { group: "sessions" as const, entries: [row(1), row(4), row(2)] }];
  const shown = shownChatSections(sections, false, 2).flatMap(section => section.shown);
  assert.deepEqual(shown.map(entry => entry.session.sessionId), [3, 1, 4].map(sid));
  assert.equal(adjacentChat(shown, row(3), "next"), row(1));
  assert.equal(adjacentChat(shown, row(3), "previous"), row(3));
  assert.equal(adjacentChat(shown, row(4), "next"), row(4));
  assert.equal(adjacentChat(shown, null, "next"), row(3));
  assert.equal(adjacentChat(shown, null, "previous"), row(4));
  assert.equal(adjacentChat([], null, "next"), null);
  assert.deepEqual(shownChatSections(sections, true, 1).flatMap(section => section.shown).map(entry => entry.session.sessionId), [sid(3)]);
  assert.deepEqual(shownChatSections(sections, false, 50).flatMap(section => section.shown).map(entry => entry.session.sessionId), [3, 1, 4, 2].map(sid));
});

test("unified sidebar navigation orders pinned projects before pinned and shown sessions", () => {
  const entries = recentChatList([host([session(1), session(2), session(3), session(4)])]);
  const row = (n: number) => entries.find(entry => entry.session.sessionId === sid(n))!;
  const sections = shownChatSections([
    { group: "pinned", entries: [row(3)] },
    { group: "sessions", entries: [row(1), row(4), row(2)] },
  ], false, 2);
  const pinnedProjects = [{ id: "proj-a" }, { id: "proj-b" }];
  const targets = sidebarNavTargets(sections, pinnedProjects);
  assert.deepEqual(targets.map(sidebarNavKey), [
    "project:proj-a",
    "project:proj-b",
    `chat:${hostId}/${sid(3)}`,
    `chat:${hostId}/${sid(1)}`,
    `chat:${hostId}/${sid(4)}`,
  ]);
  assert.equal(sidebarNavKey(adjacentItem(targets, "project:proj-a", sidebarNavKey, "previous")!), "project:proj-a");
  assert.equal(sidebarNavKey(adjacentItem(targets, "project:proj-a", sidebarNavKey, "next")!), "project:proj-b");
  assert.equal(sidebarNavKey(adjacentItem(targets, "project:proj-b", sidebarNavKey, "next")!), `chat:${hostId}/${sid(3)}`);
  assert.equal(sidebarNavKey(adjacentItem(targets, `chat:${hostId}/${sid(3)}`, sidebarNavKey, "previous")!), "project:proj-b");
  assert.equal(sidebarNavKey(adjacentItem(targets, `chat:${hostId}/${sid(4)}`, sidebarNavKey, "next")!), `chat:${hostId}/${sid(4)}`);
  assert.equal(sidebarNavKey(adjacentItem(targets, null, sidebarNavKey, "next")!), "project:proj-a");
  assert.equal(sidebarNavKey(adjacentItem(targets, null, sidebarNavKey, "previous")!), `chat:${hostId}/${sid(4)}`);
  assert.equal(sidebarNavKey(adjacentItem(targets, "project:unpinned", sidebarNavKey, "next")!), "project:proj-a");
  assert.equal(adjacentItem([], null, sidebarNavKey, "next"), null);

  // Pinned projects lead even when there are no pinned sessions or Sessions is folded.
  const onlySessions = shownChatSections([{ group: "sessions", entries: [row(1)] }], false, 50);
  assert.deepEqual(sidebarNavTargets(onlySessions, pinnedProjects).map(sidebarNavKey), [
    "project:proj-a",
    "project:proj-b",
    `chat:${hostId}/${sid(1)}`,
  ]);
  const folded = shownChatSections([{ group: "sessions", entries: [row(1)] }], true, 50);
  assert.deepEqual(sidebarNavTargets(folded, pinnedProjects).map(sidebarNavKey), [
    "project:proj-a",
    "project:proj-b",
  ]);
});

test("unified sidebar navigation includes Ask Axo assistant before pinned projects and chats", () => {
  const entries = recentChatList([host([session(1), session(2)])]);
  const row = (n: number) => entries.find(entry => entry.session.sessionId === sid(n))!;
  const sections = shownChatSections([
    { group: "pinned", entries: [row(2)] },
    { group: "sessions", entries: [row(1)] },
  ], false, 50);
  const pinnedProjects = [{ id: "proj-a" }];
  const targets = sidebarNavTargets(sections, pinnedProjects, true);
  assert.deepEqual(targets.map(sidebarNavKey), [
    "assistant",
    "project:proj-a",
    `chat:${hostId}/${sid(2)}`,
    `chat:${hostId}/${sid(1)}`,
  ]);
  assert.equal(sidebarNavKey(adjacentItem(targets, "assistant", sidebarNavKey, "previous")!), "assistant");
  assert.equal(sidebarNavKey(adjacentItem(targets, "assistant", sidebarNavKey, "next")!), "project:proj-a");
  assert.equal(sidebarNavKey(adjacentItem(targets, "project:proj-a", sidebarNavKey, "previous")!), "assistant");
  assert.equal(sidebarNavKey(adjacentItem(targets, `chat:${hostId}/${sid(2)}`, sidebarNavKey, "previous")!), "project:proj-a");
  assert.equal(sidebarNavKey(adjacentItem(targets, `chat:${hostId}/${sid(1)}`, sidebarNavKey, "next")!), `chat:${hostId}/${sid(1)}`);
  // Without the assistant target, existing ordering is unchanged.
  assert.deepEqual(sidebarNavTargets(sections, pinnedProjects).map(sidebarNavKey), [
    "project:proj-a",
    `chat:${hostId}/${sid(2)}`,
    `chat:${hostId}/${sid(1)}`,
  ]);
  // Pinned projects still follow the assistant when sections have no pinned group.
  const sessionsOnly = shownChatSections([{ group: "sessions", entries: [row(1)] }], false, 50);
  assert.deepEqual(sidebarNavTargets(sessionsOnly, pinnedProjects, true).map(sidebarNavKey), [
    "assistant",
    "project:proj-a",
    `chat:${hostId}/${sid(1)}`,
  ]);
});

test("model search scales to a large catalog and preserves source order across name, ID and provider queries", () => {
  const models: PiModel[] = Array.from({ length: 300 }, (_, n) => ({
    provider: n < 150 ? "provider-a" : "provider-b", id: `model-${n}`, name: `Model ${n}`, thinkingLevels: ["off", "high"],
  }));
  assert.deepEqual(matchingModels(models, "  "), models);
  assert.deepEqual(matchingModels(models, "PROVIDER-B model-242").map(model => model.id), ["model-242"]);
  assert.equal(matchingModels(models, "provider-b").length, 150);
  assert.deepEqual(matchingModels(models, "unavailable"), []);
});

test("model search fuzzy-matches via fzf across abbreviations, multi-word queries and provider labels best-first", () => {
  const catalog: PiModel[] = [
    { provider: "cloudflare", providerLabel: "Cloudflare · Work", id: "acct/workers-ai/@cf/meta/llama-3.3-70b", name: "workers-ai/@cf/meta/llama-3.3-70b · Cloudflare Work", thinkingLevels: [] },
    { provider: "cloudflare", providerLabel: "Cloudflare · Work", id: "acct/anthropic/claude-sonnet-4-6", name: "anthropic/claude-sonnet-4-6 · Cloudflare Work", thinkingLevels: ["high"] },
    { provider: "cloudflare", providerLabel: "Cloudflare · Work", id: "acct/anthropic/claude-opus-4-6", name: "anthropic/claude-opus-4-6 · Cloudflare Work", thinkingLevels: ["high"] },
    { provider: "cloudflare", providerLabel: "Cloudflare · Work", id: "acct/anthropic/claude-opus-4.6", name: "anthropic/claude-opus-4.6 · Cloudflare Work", thinkingLevels: ["high"] },
    { provider: "cloudflare", providerLabel: "Cloudflare · Work", id: "acct/openai/gpt-5.4", name: "openai/gpt-5.4 · Cloudflare Work", thinkingLevels: ["high"] },
    { provider: "cloudflare", providerLabel: "Cloudflare · Work", id: "acct/google-ai-studio/gemini-3-pro", name: "google-ai-studio/gemini-3-pro · Cloudflare Work", thinkingLevels: ["high"] },
    { provider: "cloudflare", providerLabel: "Cloudflare · Work", id: "acct/deepseek/deepseek-v4.1-flash", name: "deepseek/deepseek-v4.1-flash · Cloudflare Work", thinkingLevels: ["high"] },
    { provider: "anthropic", providerLabel: "Anthropic · Personal", id: "p/claude-opus-4-6", name: "Claude Opus 4.6", thinkingLevels: ["high"] },
  ];

  assert.equal(matchingModels(catalog, "gemini")[0]?.id, "acct/google-ai-studio/gemini-3-pro");
  assert.equal(matchingModels(catalog, "deep seek")[0]?.id, "acct/deepseek/deepseek-v4.1-flash");
  assert.equal(matchingModels(catalog, "deepseek")[0]?.id, "acct/deepseek/deepseek-v4.1-flash");
  assert.equal(matchingModels(catalog, "cf opus 4.6")[0]?.id, "acct/anthropic/claude-opus-4.6");
  assert.ok(matchingModels(catalog, "op46").slice(0, 3).some(m => m.id === "acct/anthropic/claude-opus-4-6"));
  assert.equal(matchingModels(catalog, "gpt54")[0]?.id, "acct/openai/gpt-5.4");
  assert.equal(matchingModels(catalog, "llama70b")[0]?.id, "acct/workers-ai/@cf/meta/llama-3.3-70b");
});

test("rows hold still under the pointer: held chats keep their group and place, new ones lead, pins apply at once", () => {
  const now = Date.parse("2026-10-27T12:00:00Z");
  const seconds = (minutesAgo: number) => Math.floor((now - minutesAgo * 60_000) / 1000);
  const before = recentChatList([host([
    session(1, "Axo", { name: "A", lastMessageAt: seconds(1) }),
    session(2, "Axo", { name: "B", lastMessageAt: seconds(100) }),
    session(3, "Axo", { name: "C", lastMessageAt: seconds(200) }),
  ])]);
  const state = { pins: new SessionPins(), seen: new SessionSeen(now), now, settings: defaultGrouping };
  const held = chatSections(before, state);
  // Later: C got busy, D is new, and B was pinned under the pointer.
  const after = recentChatList([host([
    session(1, "Axo", { name: "A", lastMessageAt: seconds(1) }),
    session(2, "Axo", { name: "B", lastMessageAt: seconds(100) }),
    session(3, "Axo", { name: "C", lastMessageAt: seconds(0), status: "working" }),
    session(4, "Axo", { name: "D", lastMessageAt: seconds(1) }),
  ])]);
  const live = chatSections(after, { ...state, pins: new SessionPins([sid(2)]) });
  const names = (sections: ReturnType<typeof holdingSections>) => sections.map(section => [section.group, section.entries.map(entry => entry.session.name)]);
  assert.deepEqual(names(holdingSections(held, live)), [["pinned", ["B"]], ["sessions", ["D", "A", "C"]]]);
  assert.deepEqual(names(holdingSections(null, live)), [["pinned", ["B"]], ["sessions", ["C", "D", "A"]]]);
});

test("ages are short, as on the Mac", () => {
  const now = Date.parse("2026-10-27T12:00:00Z");
  assert.deepEqual([30, 300, 3 * 3_600, 2 * 86_400, 4 * 604_800].map(seconds => shortAge(now - seconds * 1000, now)), ["now", "5m", "3h", "2d", "4w"]);
});

// MARK: - Routes and voice

test("the assistant has a stable URL independent of its host and session", () => {
  assert.equal(assistantPath("/app"), "/app/assistant");
  for (const base of ["/app", "/__tests__/chat"]) {
    assert.deepEqual(parseRoute(base, assistantPath(base)), { kind: "assistant" });
    assert.equal(routePath(base, hostId, { kind: "new", assistant: true }), assistantPath(base));
    assert.deepEqual(parseRoute(base, assistantPath(base) + "/"), { kind: "assistant" });
    assert.deepEqual(parseRoute(base, assistantPath(base) + "/" + sid(1)), { kind: "chat", hostId: "assistant", sessionId: sid(1) });
    assert.deepEqual(parseRoute(base, assistantPath(base) + "-other"), { kind: "new" });
  }
});

test("chat URLs name the open chat on its Mac, and unknown URLs start a new chat", () => {
  assert.deepEqual(parseRoute("/app", `/app/${hostId}/${sid(12)}`), { kind: "chat", hostId, sessionId: sid(12) });
  assert.deepEqual(parseRoute("/app", `/app/${hostId}/${sid(12)}/`), { kind: "chat", hostId, sessionId: sid(12) });
  for (const path of ["/app", "/app/", `/app/${hostId}`, `/app/${hostId}/12`, `/app/${hostId}/${sid(12).toUpperCase()}`, `/app/${hostId}/x`, `/app/${hostId}/${sid(1)}/more`, `/elsewhere/${hostId}/${sid(1)}`]) {
    assert.deepEqual(parseRoute("/app", path), { kind: "new" }, path);
  }
  assert.equal(routePath("/app", hostId, { kind: "chat", sessionId: sid(12) }), `/app/${hostId}/${sid(12)}`);
  assert.equal(routePath("/app", hostId, { kind: "new" }), "/app");
  assert.equal(routePath("/app", null, null), "/app");
});

test("settings pages have their own URLs: Providers, Integrations, Activity, and backwards-compatible /settings/apps* redirects", () => {
  const canonical: Array<[string, SettingsRoute]> = [
    ["/app/settings/providers", { kind: "providers" }],
    ["/app/settings/integrations", { kind: "integrations" }],
    ["/app/settings/integrations/activity", { kind: "activity" }],
  ];
  for (const [path, route] of canonical) {
    assert.deepEqual(parseSettingsRoute("/app", path), route, path);
    assert.deepEqual(parseSettingsRoute("/app", `${path}/`), route, `${path}/`);
    assert.equal(settingsPath("/app", route), path);
    assert.deepEqual(parseRoute("/app", path), { kind: "new" }, "a settings page is not a chat");
  }
  assert.deepEqual(parseSettingsRoute("/app", "/app/settings/apps/activity"), { kind: "activity" });
  for (const legacy of ["/app/settings", "/app/settings/apps", "/app/apps", "/app/settings/apps/gmail", "/app/settings/apps/mcp", "/app/settings/apps/mcp/strava"]) {
    assert.deepEqual(parseSettingsRoute("/app", legacy), { kind: "integrations" }, legacy);
    assert.deepEqual(parseSettingsRoute("/app", `${legacy}/`), { kind: "integrations" }, `${legacy}/`);
  }
  for (const path of ["/app", `/app/${hostId}/${sid(1)}`, "/app/settings/apps/Gmail", "/app/settings/apps/gmail/more", "/elsewhere/settings/apps"]) {
    assert.equal(parseSettingsRoute("/app", path), null, path);
  }
});

test("Apps reads a listing from a Worker one release older, without the newest display fields", () => {
  const older = { apps: [{ kind: "app", name: "apps.gmail", title: "Gmail", state: "ready", accounts: [], tools: ["request"], lastError: null }] };
  const [app] = appsResults["axo.apps.list"].parse(older).apps;
  assert.deepEqual(app?.kind === "app" && [app.description, app.provider, app.category, app.permissions], ["", "", "", []]);
});

class FakeDictation implements DictationEngine {
  audioLevel = 0.5;
  allowed = true;
  cached = true;
  opened = false;
  interrupted: ((message: string) => void) | null = null;
  final: string | Promise<string> = "";
  async prepare(download: boolean) {
    this.cached ||= download;
    return this.cached ? "ready" as const : "needsDownload" as const;
  }
  async start(interrupted: (message: string) => void) {
    if (!this.allowed) throw new Error(voiceMessages.microphoneDenied);
    this.opened = true;
    this.interrupted = interrupted;
  }
  async finish() { return this.final; }
  cancel() { this.opened = false; }
}

test("voice: download is explicit, Stop returns a draft and Send marks it for sending", async () => {
  const engine = new FakeDictation();
  engine.cached = false;
  const voice = new VoicePrompt(engine);
  await voice.start();
  assert.equal(voice.state.kind, "needsDownload");
  assert.equal(engine.opened, false);
  await voice.start(true);
  assert.equal(voice.state.kind, "listening");
  engine.final = " look at the logs ";
  await voice.finish("draft");
  assert.equal(voice.state.kind, "idle");
  assert.deepEqual(voice.consume(), { text: "look at the logs", delivery: "draft" });
  assert.equal(voice.consume(), null);

  await voice.start();
  engine.final = "ship it";
  await voice.finish("send");
  assert.equal(voice.transcript?.delivery, "send");
});

test("voice: cancelling during inference drops the stale result; failures say why", async () => {
  const engine = new FakeDictation();
  const voice = new VoicePrompt(engine);
  await voice.start();
  const result = Promise.withResolvers<string>();
  engine.final = result.promise;
  const finishing = voice.finish("send");
  voice.cancel();
  result.resolve("too late");
  await finishing;
  assert.equal(voice.state.kind, "idle");
  assert.equal(voice.consume(), null);

  await voice.start();
  engine.final = "  ";
  await voice.finish("draft");
  assert.deepEqual(voice.state, { kind: "failed", message: voiceMessages.noSpeech });

  engine.allowed = false;
  await voice.start();
  assert.deepEqual(voice.state, { kind: "failed", message: voiceMessages.microphoneDenied });

  engine.allowed = true;
  await voice.start();
  engine.interrupted!("No microphone is available.");
  assert.deepEqual(voice.state, { kind: "failed", message: "No microphone is available." });
});

test("voice: dictated words go after what was typed, with one space", () => {
  assert.equal(appendTranscript("", "hello there"), "hello there");
  assert.equal(appendTranscript("Look at", "the logs"), "Look at the logs");
  assert.equal(appendTranscript("Look at\n", "the logs"), "Look at\nthe logs");
});

test("voice: the waveform shows quiet speech, stays flat in silence and tops out at -18 dB", () => {
  assert.equal(waveformHeight(0), 0);
  assert.equal(waveformHeight(Number.NaN), 0);
  assert.equal(waveformHeight(0.001), 0);
  assert.equal(waveformHeight(10 ** (-18 / 20)), 1);
  assert.ok(waveformHeight(0.01) > 0 && waveformHeight(0.01) < 1);
});

// MARK: - Workbench

function clientSession(n: number, extra: Partial<ClientSession> = {}): ClientSession {
  const { hostId: _host, sessionId, status, ...metadata } = session(n);
  return { hostId, sessionId, epoch: 1, head: 0, status, metadata, ...extra };
}

/** The account's socket, as the ClientDO would answer it. */
class FakeAccount implements AccountLink {
  projects?: (request: ProjectRequest) => Promise<ProjectSnapshot>;
  active = true;
  commands: Array<{ method: string; params: Record<string, unknown> }> = [];
  opens: OpenRequest[] = [];
  closed: string[] = [];
  failNext: Error | null = null;
  /** The commands' failures after `failNext`, in turn. */
  failAfter: Error[] = [];
  /** What a method answers, when not just `{accepted: true}`. */
  answers = new Map<string, unknown>();
  /** Each Session's records in the cloud. */
  records = new Map<string, ClientRecord[]>();
  events: AccountEvents = {};
  hello = { hosts: [{ hostId, hostGeneration, label: "Studio", hostKind: "macos", online: true, lastSeenAt: "2026-10-16T12:00:00.000Z" }], sessions: [clientSession(1)] };

  async refresh() { return this.hello; }

  queueRequests: QueueRequest[] = [];
  queueFailure: Error | null = null;
  private queues = new Map<string, QueueSnapshot>();
  /** Changes from another client share the server state without a call from this workbench. */
  applyQueue(request: QueueRequest): QueueSnapshot {
    const key = `${request.hostId}/${request.sessionId}`;
    const next = changeQueue(this.queues.get(key) ?? { revision: 0, items: [] }, request);
    if (!next) throw new AxoRpcError("Queue changed", QUEUE_CONFLICT);
    this.queues.set(key, next);
    return structuredClone(next);
  }
  async queue(request: QueueRequest): Promise<QueueSnapshot> {
    this.queueRequests.push(request);
    if (request.op !== "list" && this.queueFailure) throw this.queueFailure;
    return this.applyQueue(request);
  }

  renames: Array<{ hostId: string; name: string }> = [];
  async renameHost(hostId: string, name: string) {
    this.renames.push({ hostId, name });
    if (this.failNext) {
      const error = this.failNext;
      this.failNext = null;
      throw error;
    }
    return name.trim() || "Studio";
  }

  openGate: Promise<void> | null = null;
  openProgress = new Map<string, Array<{ slot: string; snapshot: unknown }>>();
  async open(request: OpenRequest) {
    this.opens.push(request);
    if (this.openGate) await this.openGate;
    const all = this.records.get(request.sessionId) ?? [];
    const records = request.have ? all.filter(record => record.cursor > request.have!.cursor) : all.slice(-(request.window?.last ?? 20));
    return {
      epoch: all.length ? 1 : null,
      records,
      cursor: records.at(-1)?.cursor ?? request.have?.cursor ?? 0,
      older: !request.have && records[0] && records[0].cursor > 1 ? records[0].cursor : null,
      progress: this.openProgress.get(request.sessionId) ?? [],
    };
  }

  async older(sessionId: string, before: number, limit: number) {
    const records = (this.records.get(sessionId) ?? []).filter(record => record.cursor < before).slice(-limit);
    return { epoch: 1, records, older: records[0] && records[0].cursor > 1 ? records[0].cursor : null };
  }

  closeSession(sessionId: string) { this.closed.push(sessionId); }

  resolves: Array<{ hostId: string; elicitationId: string; action: string; sealed?: { enc: string; ciphertext: string } }> = [];
  resolveFails: Error | null = null;
  resolveGate: Promise<void> | null = null;
  devices: Array<{ key: string; signature: string } | undefined> = [];
  async resolveElicitation(hostId: string, elicitationId: string, action: "accept" | "decline", device: { key: string; signature: string } | undefined, sealed?: { enc: string; ciphertext: string }) {
    this.devices.push(device);
    this.resolves.push(sealed ? { hostId, elicitationId, action, sealed } : { hostId, elicitationId, action });
    await this.resolveGate;
    if (this.resolveFails) throw this.resolveFails;
  }

  async command(method: string, params: Record<string, unknown>): Promise<never> {
    this.commands.push({ method, params });
    if (this.failNext) {
      const error = this.failNext;
      this.failNext = this.failAfter.shift() ?? null;
      throw error;
    }
    if (this.answers.has(method)) return this.answers.get(method) as never;
    if (method.endsWith("session.create")) return { session: { sessionId: sid(7), name: "Chat 7" } } as never;
    return { accepted: true } as never;
  }

  close() { this.active = false; }

  /** The ClientDO sends the next batch of an open Session. */
  push(sessionId: string, records: ClientRecord[]) {
    this.records.set(sessionId, [...(this.records.get(sessionId) ?? []), ...records]);
    this.events.records?.(sessionId, 1, records);
  }
}

const tick = () => new Promise(resolve => setTimeout(resolve, 0));

async function workbenchWith(account = new FakeAccount(), retryDelay = 60_000, uploadAsset?: UploadAsset, cache?: ChatCache) {
  let connects = 0;
  const backend: ChatBackend = {
    connect: async (_clientId, events) => {
      connects += 1;
      account.events = events;
      account.active = true;
      return account;
    },
  };
  let id = 0;
  const workbench = new ChatWorkbench(backend, { current: () => "client-test-1", renew: () => "client-test-2" }, [1], () => `pending-${++id}`, retryDelay, uploadAsset, cache);
  workbench.start();
  await tick();
  return { workbench, account, connects: () => connects };
}

test("Send captures and clears immediately, and serializes back-to-back submissions without consuming the next draft", async t => {
  const { workbench: wb, account } = await workbenchWith();
  t.after(() => wb.dispose());
  wb.selectChat(hostId, sid(1));
  await tick();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const command = account.command.bind(account);
  account.command = async (method, params) => {
    const result = await command(method, params);
    if (method.endsWith("session.prompt")) await gate;
    return result;
  };
  wb.setDraft("first");
  const first = wb.send("steer");
  assert.equal(wb.draft(), "", "clear before any asynchronous work");
  assert.deepEqual(wb.chat(sid(1)).pending.map(p => p.text), ["first"]);
  wb.setDraft("second");
  assert.equal(wb.canSubmit, true);
  const second = wb.send("steer");
  assert.equal(wb.draft(), "");
  wb.setDraft("third — not submitted");
  await tick();
  assert.deepEqual(account.commands.filter(c => c.method.endsWith("session.prompt")).map(c => c.params.text), ["first"]);
  release();
  assert.equal((await first).kind, "sent");
  assert.equal((await second).kind, "sent");
  assert.deepEqual(account.commands.filter(c => c.method.endsWith("session.prompt")).map(c => c.params.text), ["first", "second"]);
  assert.equal(wb.draft(), "third — not submitted");
  assert.equal(wb.isSending, false);
});

for (const next of ["", "new words", "attachment", "whitespace"]) {
  test(`a refused send restores its whole payload only into an empty composer (${next || "empty"})`, async t => {
    const upload: UploadAsset = async (file, name) => ({ asset: `sha256:${"ab".repeat(32)}`, name, mimeType: "text/plain", size: file.size });
    const { workbench: wb, account } = await workbenchWith(new FakeAccount(), undefined, upload);
    t.after(() => wb.dispose());
    wb.selectChat(hostId, sid(1));
    await tick();
    account.answers.set("axo.remote.session.commands", { commands: [{ name: "mcpfs", description: "", source: "skill" }] });
    wb.setDraft("  use $mcpfs  ");
    wb.chooseSkill("mcpfs");
    await wb.attach([{ file: new Blob(["first"]), name: "first.txt" }]);
    const original = wb.attachments()[0];
    let reject!: (error: Error) => void;
    const gate = new Promise<never>((_, fail) => { reject = fail; });
    const command = account.command.bind(account);
    account.command = async (method, params) => {
      const result = await command(method, params);
      if (method.endsWith("session.prompt")) return gate;
      return result;
    };
    const sent = wb.send("steer");
    assert.equal(wb.draft(), "");
    assert.equal(wb.draftSkill, null);
    assert.deepEqual(wb.attachments(), []);
    await tick();
    if (next === "new words") wb.setDraft(next);
    if (next === "whitespace") wb.setDraft("   ");
    if (next === "attachment") await wb.attach([{ file: new Blob(["next"]), name: "next.txt" }]);
    reject(new AxoRpcError("Refused", -32005));
    assert.equal((await sent).kind, "failed");
    const restores = !next || next === "whitespace";
    assert.equal(wb.draft(), restores ? "  use $mcpfs  " : next === "new words" ? next : "");
    assert.equal(wb.draftSkill, restores ? "mcpfs" : null);
    assert.deepEqual(wb.attachments().map(f => f.name), restores ? ["first.txt"] : next === "attachment" ? ["next.txt"] : []);
    if (restores) assert.equal(wb.attachments()[0], original);
    assert.deepEqual(wb.chat(sid(1)).pending.map(p => [p.text, p.state, p.attachments[0]?.name]),
      restores ? [] : [["use $mcpfs", "failed", "first.txt"]]);
    assert.match(wb.failure ?? "", /Not sent/);
  });
}

for (const fails of [false, true]) {
  test(`session creation owns the submitted payload, never the next draft (${fails ? "failure" : "success"})`, async t => {
    const { workbench: wb, account } = await workbenchWith();
    t.after(() => wb.dispose());
    wb.newChat(hostId);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const command = account.command.bind(account);
    account.command = async (method, params) => {
      if (method.endsWith("session.create")) {
        await gate;
        if (fails) throw new AxoRpcError("Cannot create", -32005);
      }
      return command(method, params);
    };
    wb.setDraft("start this chat");
    const sent = wb.send();
    assert.equal(wb.draft(), "");
    assert.deepEqual(wb.startingPrompts.map(p => p.text), ["start this chat"]);
    wb.setDraft("keep writing during creation");
    assert.equal(wb.canSubmit, false, "only Send waits for a destination");
    assert.equal((await wb.send()).kind, "failed");
    assert.equal(wb.draft(), "keep writing during creation");
    release();
    assert.equal((await sent).kind, fails ? "failed" : "sent");
    assert.equal(wb.draft(), "keep writing during creation");
    if (fails) assert.equal(wb.startingPrompts[0]?.state, "failed");
    else {
      assert.equal(wb.selection?.kind, "chat");
      assert.equal(account.commands.find(c => c.method.endsWith("session.prompt"))?.params.text, "start this chat");
    }
  });
}

test("a slow skill check uses the submitted text while the user selects the next skill", async t => {
  const { workbench: wb, account } = await newPiSkillDraft();
  t.after(() => wb.dispose());
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const command = account.command.bind(account);
  account.command = async (method, params) => {
    if (method.endsWith("session.commands")) await gate;
    return command(method, params);
  };
  const sent = wb.send();
  assert.equal(wb.draft(), "");
  wb.setDraft("the next $other skill");
  wb.chooseSkill("other");
  await tick();
  release();
  assert.equal((await sent).kind, "sent");
  assert.equal(account.commands.at(-1)?.params.text, "/skill:mcpfs use $mcpfs today");
  assert.equal(wb.draft(), "the next $other skill");
  assert.equal(wb.draftSkill, "other");
});

test("failed creation restores the untouched first draft and permits a manual retry", async t => {
  const { workbench: wb, account } = await workbenchWith();
  t.after(() => wb.dispose());
  wb.newChat(hostId);
  wb.setDraft("  keep my first message  ");
  account.failNext = new AxoRpcError("Creation refused", -32005);
  const first = wb.send();
  assert.equal(wb.draft(), "");
  assert.equal((await first).kind, "failed");
  assert.equal(wb.draft(), "  keep my first message  ");
  assert.deepEqual(wb.startingPrompts, []);
  assert.equal((await wb.send()).kind, "sent");
  assert.equal(account.commands.at(-1)?.params.text, "keep my first message");
  assert.equal(wb.draft(), "");
});

test("typing before the first host connects is adopted without losing text, skills or files", async t => {
  let release!: (account: AccountLink) => void;
  const waiting = new Promise<AccountLink>(resolve => { release = resolve; });
  const account = new FakeAccount();
  const wb = new ChatWorkbench({ connect: async () => waiting },
    { current: () => "client-test", renew: () => "client-next" }, [60_000], undefined, undefined,
    async (file, name) => ({ asset: `sha256:${"ab".repeat(32)}`, name, mimeType: "text/plain", size: file.size }));
  t.after(() => wb.dispose());
  wb.start();
  wb.setDraft("draft $mcpfs before connecting");
  wb.chooseSkill("mcpfs");
  await wb.attach([{ file: new Blob(["before connecting"]), name: "early.txt" }]);
  assert.equal(wb.canSendToSelection, false);
  release(account);
  await tick();
  assert.equal(wb.openHostId, hostId);
  assert.equal(wb.draft(), "draft $mcpfs before connecting");
  assert.equal(wb.draftSkill, "mcpfs");
  assert.equal(wb.attachments()[0]?.name, "early.txt");
});

test("offline destinations keep an editable draft and refuse only Send", async t => {
  const { workbench: wb, account } = await workbenchWith();
  t.after(() => wb.dispose());
  wb.selectChat(hostId, sid(1));
  await tick();
  const host = account.hello.hosts[0];
  assert.ok(host);
  account.events.hosts?.([{ ...host, online: false }]);
  wb.setDraft("write while offline");
  assert.equal((await wb.send()).kind, "failed");
  wb.setDraft(wb.draft() + " and keep writing");
  assert.equal(wb.draft(), "write while offline and keep writing");
  assert.equal(wb.canSendToSelection, false);
  assert.equal(account.commands.some(c => c.method.endsWith("session.prompt")), false);
});

test("slow queue acceptance clears immediately and leaves the next draft intact", async t => {
  const { workbench: wb, account } = await workbenchWith();
  t.after(() => wb.dispose());
  wb.selectChat(hostId, sid(1));
  await tick();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const queue = account.queue.bind(account);
  account.queue = async request => {
    if (request.op === "enqueue") await gate;
    return queue(request);
  };
  wb.setDraft("queue one");
  const first = wb.send("followUp");
  assert.equal(wb.draft(), "");
  wb.setDraft("queue two");
  const second = wb.send("followUp");
  assert.equal(wb.draft(), "");
  wb.setDraft("keep this");
  release();
  assert.equal((await first).kind, "sent");
  assert.equal((await second).kind, "sent");
  assert.deepEqual(wb.followUps.map(p => p.text), ["queue one", "queue two"]);
  assert.equal(wb.draft(), "keep this");
  assert.deepEqual(wb.chat(sid(1)).pending, []);
});

test("session purpose and status text survive listing, live replacement and the display cache", async t => {
  const account = new FakeAccount();
  const initial = clientSession(1);
  account.hello.sessions = [{ ...initial, metadata: { ...initial.metadata, purpose: "Ship the web UI", statusText: "Reviewing layouts" } }];
  const cache = new ChatCache("purpose-status", cacheStorage());
  const { workbench } = await workbenchWith(account, undefined, undefined, cache);
  t.after(() => workbench.dispose());
  workbench.selectChat(hostId, sid(1));
  await tick();

  const check = (purpose: string | undefined, statusText: string | undefined) => {
    for (const session of [workbench.selectedSession, workbench.recentChats[0]?.session, workbench.hosts[0]?.sessions[0]]) {
      assert.equal(session?.purpose, purpose);
      assert.equal(session?.statusText, statusText);
      assert.equal(session?.name, initial.metadata.name, "human context never replaces the name");
      assert.equal(session?.status, initial.status, "human context never replaces activity");
    }
    workbench.flushCache();
    const metadata = cache.read()?.listing.sessions[0]?.metadata;
    assert.equal(metadata?.purpose, purpose);
    assert.equal(metadata?.statusText, statusText);
  };
  check("Ship the web UI", "Reviewing layouts");
  account.events.sessions?.(hostId, [{ ...initial, metadata: { ...initial.metadata, purpose: "Ship the web UI", statusText: "Running tests" } }]);
  check("Ship the web UI", "Running tests");
  account.events.sessions?.(hostId, [{ ...initial, metadata: { ...initial.metadata, purpose: "Verify delivery" } }]);
  check("Verify delivery", undefined);
  account.events.sessions?.(hostId, [initial]);
  check(undefined, undefined);
});

const forkPlanMethod = "axo.remote.session.fork.plan";
const planFor = (decision: object) => ({ sourceAgent: "pi", historyFormat: "pi/3", decision });
const keepPi = planFor({ kind: "keep", agent: "pi" });
const forkCalls = (account: FakeAccount) => account.commands.filter(call => call.method === forkMethod);
const plans = (account: FakeAccount) => account.commands.filter(call => call.method === forkPlanMethod);
const forkMethod = "axo.remote.session.fork";
const forkTarget = { hostId: sid(31), hostGeneration: sid(32) };

async function forkWorkbench(agent: Session["agent"] = "pi") {
  const account = new FakeAccount();
  account.answers.set(forkPlanMethod, keepPi);
  const source = account.hello.sessions[0];
  source.metadata.agent = agent;
  source.head = 4;
  account.hello.hosts.push({ ...account.hello.hosts[0], ...forkTarget, label: "Laptop" });
  account.records.set(sid(1), [said(1, "user", "Parent history")]);
  const { workbench } = await workbenchWith(account);
  workbench.selectChat(hostId, sid(1));
  await tick();
  workbench.setDraft("Keep my draft");
  return { workbench, account };
}

test("fork: cancel a pending plan; keep omits agent and opens only the returned child", async () => {
  const { workbench, account } = await forkWorkbench();
  const selection = workbench.selection;
  const stale = Promise.withResolvers<unknown>();
  account.answers.set(forkPlanMethod, stale.promise);
  workbench.chooseHost(forkTarget.hostId);
  await workbench.confirmHostFork("");
  assert.equal(workbench.hostFork?.stage.kind, "planning");
  workbench.cancelHostFork();
  assert.equal(workbench.hostFork, null);
  assert.equal(workbench.selection, selection);
  assert.equal(workbench.draft(), "Keep my draft");
  assert.deepEqual(forkCalls(account), []);

  account.answers.set(forkPlanMethod, keepPi);
  workbench.chooseHost(forkTarget.hostId);
  await tick();
  stale.resolve(planFor({ kind: "unavailable" }));
  await tick();
  account.push(sid(1), [said(2, "assistant", "Parent continued while choosing")]);
  const child = Promise.withResolvers<unknown>();
  account.answers.set(forkMethod, child.promise);
  const confirming = workbench.confirmHostFork("");
  await workbench.confirmHostFork("");
  assert.equal(workbench.selection, selection);
  assert.equal(forkCalls(account).length, 1);
  const [{ params: { requestId, ...params } }] = forkCalls(account);
  assert.match(String(requestId), /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/);
  assert.deepEqual(params, { target: forkTarget, sourceHostId: hostId, sessionId: sid(1), epoch: 1, head: 1 });
  assert.deepEqual(plans(account).at(-1)?.params, params);
  child.resolve({ session: { sessionId: sid(7) } });
  await confirming;
  assert.equal(workbench.hostFork, null);
  assert.equal(workbench.openHostId, forkTarget.hostId);
  assert.equal(workbench.selectedSession?.sessionId, sid(7));
  assert.equal(workbench.selectedSession?.agent, "pi");
  assert.deepEqual(account.opens.at(-1)?.hostId, forkTarget.hostId);
  workbench.selectChat(hostId, sid(1));
  assert.equal(workbench.draft(), "Keep my draft");
  assert.deepEqual(rowsOf(workbench, sid(1)), ["user: Parent history", "assistant: Parent continued while choosing"]);
  workbench.stop();
});

test("fork: even a single alternative requires a choice; stale harness rejection re-plans and clears it", async () => {
  const { workbench, account } = await forkWorkbench();
  account.answers.set(forkPlanMethod, planFor({ kind: "choose", agents: ["codex"] }));
  workbench.chooseHost(forkTarget.hostId);
  await tick();
  workbench.chooseHostForkAgent("claude-code");
  await workbench.confirmHostFork("");
  assert.deepEqual(forkCalls(account), []);
  workbench.chooseHostForkAgent("codex");
  account.failNext = new AxoRpcError("Harness unavailable", -32000, { kind: "forkHarnessUnavailable", created: false });
  await workbench.confirmHostFork("");
  assert.equal(plans(account).length, 2, "refresh information, never retry creation automatically");
  assert.equal(forkCalls(account).length, 1);
  await workbench.confirmHostFork("");
  assert.equal(forkCalls(account).length, 1, "the previous choice was cleared");
  assert.equal(workbench.openHostId, hostId);
  assert.equal(workbench.draft(), "Keep my draft");
  workbench.chooseHostForkAgent("codex");
  account.answers.set(forkMethod, { session: { sessionId: sid(7) } });
  await workbench.confirmHostFork("");
  const [first, second] = forkCalls(account);
  assert.equal(first.params.agent, "codex");
  assert.equal(second.params.agent, "codex");
  assert.notEqual(first.params.requestId, second.params.requestId);
  assert.equal(workbench.selectedSession?.agent, "codex");
  workbench.stop();
});

test("fork: no compatible agent or an old host without planning never sends a create", async () => {
  const { workbench, account } = await forkWorkbench("codex");
  account.answers.set(forkPlanMethod, planFor({ kind: "unavailable" }));
  workbench.chooseHost(forkTarget.hostId);
  await tick();
  await workbench.confirmHostFork("");
  assert.equal(workbench.hostFork?.stage.kind, "ready");
  workbench.cancelHostFork();
  account.failNext = Object.assign(new Error("Method not found"), { code: -32601 });
  workbench.chooseHost(forkTarget.hostId);
  await tick();
  assert.equal(workbench.hostFork?.stage.kind, "planFailed");
  await workbench.confirmHostFork("");
  assert.deepEqual(forkCalls(account), []);
  assert.equal(workbench.draft(), "Keep my draft");
  workbench.stop();
});

test("fork: missing folder needs reconfirmation; an uncertain reply retains the exact agent, folder and request ID", async () => {
  const { workbench, account } = await forkWorkbench();
  account.answers.set(forkPlanMethod, planFor({ kind: "choose", agents: ["codex", "claude-code"] }));
  workbench.chooseHost(forkTarget.hostId);
  await tick();
  workbench.chooseHostForkAgent("codex");
  account.failNext = new AxoRpcError("Choose a destination folder", -32000);
  await workbench.confirmHostFork("");
  assert.equal(workbench.hostFork?.needsFolder, true);
  await workbench.confirmHostFork("relative/path");
  assert.match(workbench.hostFork?.error ?? "", /absolute path/);
  assert.equal(forkCalls(account).length, 1);

  // Misleading text and attached data cannot turn an unknown outcome into a definitive rejection.
  account.failNext = new AxoRpcError("Choose a destination folder", -32004, { kind: "forkHarnessUnavailable", created: false });
  await workbench.confirmHostFork("C:\\Projects\\Copy");
  assert.equal(workbench.hostFork?.stage.kind, "uncertain");
  assert.equal(workbench.draft(), "Keep my draft");
  workbench.cancelHostFork();
  workbench.chooseHost(forkTarget.hostId);
  workbench.chooseHostForkAgent("claude-code");
  account.answers.set(forkMethod, { session: { sessionId: sid(7) } });
  await workbench.confirmHostFork("/different/path");
  const [initial, unavailable, retried] = forkCalls(account);
  assert.equal(plans(account).length, 1, "do not re-plan an unresolved request");
  assert.notEqual(initial.params.requestId, unavailable.params.requestId);
  assert.deepEqual(unavailable, retried);
  assert.equal(retried.params.folder, "C:\\Projects\\Copy");
  assert.equal(retried.params.agent, "codex");
  assert.equal(workbench.selectedSession?.sessionId, sid(7));
  workbench.stop();
});

test("fork: a stale destination generation prevents confirmation", async () => {
  const { workbench, account } = await forkWorkbench();
  workbench.chooseHost(forkTarget.hostId);
  await tick();
  account.hello.hosts[1].hostGeneration = sid(33);
  account.events.hosts?.(account.hello.hosts);
  await workbench.confirmHostFork("");
  assert.match(workbench.hostFork?.error ?? "", /host has changed/);
  assert.deepEqual(forkCalls(account), []);
  assert.equal(workbench.draft(), "Keep my draft");
  workbench.stop();
});

test("fork: a late success does not override newer navigation", async () => {
  const { workbench, account } = await forkWorkbench();
  const reply = Promise.withResolvers<unknown>();
  account.answers.set(forkMethod, reply.promise);
  workbench.chooseHost(forkTarget.hostId);
  await tick();
  const confirming = workbench.confirmHostFork("");
  workbench.newChat();
  reply.resolve({ session: { sessionId: sid(7) } });
  await confirming;
  assert.equal(workbench.hostFork, null);
  assert.equal(workbench.openHostId, hostId);
  assert.deepEqual(workbench.selection, { kind: "new" });
  workbench.stop();
});

test("cache ownership comes from a parsed authenticated identity, never a malformed profile", () => {
  const session = { authenticated: true, accountId: hostId, profile: { name: null, email: "fixture@example.test" }, expiresAt: "2026-11-14T12:00:00Z" };
  assert.deepEqual(parseAuthenticatedSession(session), session);
  for (const bad of [null, [], { ...session, authenticated: false }, { ...session, accountId: {} },
    { ...session, accountId: "" }, { ...session, expiresAt: "yesterday" }, { ...session, profile: {} }]) {
    assert.throws(() => parseAuthenticatedSession(bad), /Invalid Axo sign-in response/);
  }
});

function cacheStorage() {
  const items = new Map<string, string>();
  return { items, getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => { items.set(key, value); },
    removeItem: (key: string) => { items.delete(key); } };
}

const projectFixture = (): Project => ({
  id: sid(51), name: "Spock", icon: "orbit", instructions: "Compare the replay seed.", pinned: true,
  archived: false, sessions: [{ hostId, sessionId: sid(1) }],
});

test("projects: coordinator instructions and the roster do not consume the message budget", async t => {
  const account = new FakeAccount();
  const project = projectFixture();
  project.instructions = "覚".repeat(5000);
  const coordinator = { hostId, sessionId: sid(7) };
  account.projects = async request => {
    if (request.op === "list") return { revision: 1, projects: [project] };
    assert.deepEqual(request, { op: "coordinate", id: project.id, revision: 1, sessions: [coordinator] });
    return { revision: 2, projects: [{ ...project, coordinator, sessions: [...project.sessions, coordinator] }] };
  };
  const { workbench } = await workbenchWith(account);
  t.after(() => workbench.dispose());
  workbench.newChat(null, project.id, true);
  const text = "a".repeat(maxMessageBytes);
  workbench.setDraft(text);
  assert.equal((await workbench.send()).kind, "sent");
  assert.equal(account.commands.at(-1)?.params.text, text);
});

test("instructions are tied to a receipt, never inferred from a pasted prompt", () => {
  const prompt = "Request\nCompare seeds.\n\nProject instructions (Spock)\nCheck both hosts.";
  const id = sid(51);
  const transcript = transcriptOf([receipt(1, id), said(2, "user", prompt), said(3, "user", prompt)]);
  assert.deepEqual(transcript.messages.map(m => [m.text, m.commandId]), [[prompt, id], [prompt, undefined]]);
});

test("projects: cached names are inert, then account hello replaces them before host indexes arrive", async t => {
  const storage = cacheStorage();
  const cache = new ChatCache("one", storage);
  const account = new FakeAccount();
  const project = { ...projectFixture(), symbol: "👩🏽‍💻" };
  const coordinator = project.sessions[0];
  cache.write({
    listing: { ...account.hello, sessions: [clientSession(1), clientSession(2)] },
    selected: { hostId, sessionId: sid(2) }, chats: [], drafts: [],
    projects: [{ ...project, coordinator, sessions: [...project.sessions, { hostId, sessionId: sid(9) }] }],
  });
  const body = [...storage.items.values()][0];
  assert.doesNotMatch(body, /instructions|revision|Compare the replay seed/);
  assert.equal(new ChatCache("other", storage).read(), null);
  let reads = 0;
  const directory = Promise.withResolvers<ProjectSnapshot>();
  const hosts = Promise.withResolvers<FakeAccount>();
  account.projects = async req => {
    reads++;
    assert.deepEqual(req, { op: "list" });
    return directory.promise;
  };
  const workbench = new ChatWorkbench({
    connect: async (_, events) => {
      account.events = events;
      events.projectsReady!(() => account.projects!({ op: "list" }));
      return hosts.promise;
    },
  }, { current: () => "test", renew: () => "test" }, undefined, undefined, undefined, undefined, new ChatCache("one", storage));
  t.after(() => workbench.dispose());
  assert.deepEqual(workbench.cachedProjects, [{ ...project, coordinator, instructions: "" }]);
  assert.deepEqual(workbench.filedSessions, new Set([hostId + "/" + sid(1)]));
  assert.equal(workbench.projectSnapshot, null);
  workbench.start();
  assert.equal(await workbench.updateProjects({ op: "update", id: project.id, revision: 0, pinned: false }), false);
  account.events.projectsChanged!(1);
  account.events.projectsChanged!(1);
  const alsoRefreshing = workbench.refreshProjects();
  directory.resolve({ revision: 1, projects: [{ ...project, name: "Live" }] });
  await alsoRefreshing;
  assert.equal(workbench.link, "connecting");
  assert.deepEqual(workbench.cachedProjects, []);
  assert.equal(workbench.projectSnapshot?.projects[0].name, "Live");
  hosts.resolve(account);
  await tick();
  assert.equal(workbench.link, "connected");
  assert.equal(reads, 1);
  workbench.flushCache();
  assert.deepEqual(cache.read()?.projects, [{ ...project, name: "Live", instructions: "" }]);
});

test("projects: corrupt cached projections are discarded without affecting the session list", () => {
  const storage = cacheStorage();
  const cache = new ChatCache("one", storage);
  const account = new FakeAccount();
  cache.write({ listing: account.hello, selected: null, chats: [], drafts: [], projects: [projectFixture()] });
  const [key, text] = [...storage.items][0];
  const saved = JSON.parse(text);
  for (const broken of [{ instructions: "unsafe" }, { icon: "unknown" }, { sessions: [4] }, { sessions: [0, 0] }, { coordinator: 3 }]) {
    storage.items.set(key, JSON.stringify({ ...saved, projects: [{ ...saved.projects[0], ...broken }] }));
    const restored = cache.read();
    assert.equal(restored?.projects, undefined);
    assert.equal(restored?.listing.sessions.length, 1);
  }
});

test("projects: a late response from a discarded direct socket cannot replace the fallback directory", async t => {
  const account = new FakeAccount();
  const direct = Promise.withResolvers<ProjectSnapshot>();
  const workbench = new ChatWorkbench({
    connect: async (_, events) => {
      events.projectsReady!(() => direct.promise);
      events.projectsReady!(async () => ({ revision: 1, projects: [projectFixture()] }));
      return account;
    },
  }, { current: () => "test", renew: () => "test" });
  t.after(() => workbench.dispose());
  workbench.start();
  await tick();
  direct.resolve({ revision: 3, projects: [] });
  await tick();
  assert.equal(workbench.projectSnapshot?.revision, 1);
});

test("projects: coalesce notices during a read and never apply a directory behind a known change", async t => {
  const account = new FakeAccount();
  const first = Promise.withResolvers<ProjectSnapshot>();
  let reads = 0;
  account.projects = async () => ++reads === 1 ? first.promise : { revision: 3, projects: [projectFixture()] };
  const { workbench } = await workbenchWith(account);
  t.after(() => workbench.dispose());
  account.events.projectsChanged!(2);
  account.events.projectsChanged!(4);
  account.events.projectsChanged!(3);
  first.resolve({ revision: 1, projects: [] });
  await workbench.refreshProjects();
  assert.equal(reads, 2);
  assert.equal(workbench.projectSnapshot, null);
  assert.match(workbench.projectError!, /refresh/i);
  account.projects = async () => ({ revision: 4, projects: [] });
  await workbench.refreshProjects();
  assert.equal(workbench.projectSnapshot?.revision, 4);
  assert.equal(workbench.projectError, null);
});

test("projects: revisions never go backwards, a conflict refreshes without replay, reconnect gets a new snapshot", async t => {
  const account = new FakeAccount();
  const first = Promise.withResolvers<ProjectSnapshot>();
  let revision = 0;
  let writes = 0;
  account.projects = async req => {
    if (req.op !== "list") {
      writes++;
      throw new AxoRpcError("Stale revision", PROJECT_CONFLICT);
    }
    return revision ? { revision, projects: [projectFixture()] } : first.promise;
  };
  const { workbench, connects } = await workbenchWith(account);
  t.after(() => workbench.dispose());
  assert.equal(workbench.projectSnapshot, null);
  revision = 2;
  account.events.projectsChanged!(revision);
  await tick();
  first.resolve({ revision: 1, projects: [] });
  await tick();
  assert.equal(workbench.projectSnapshot?.revision, 2);
  revision = 3;
  assert.equal(await workbench.updateProjects({ op: "update", id: sid(51), pinned: false, revision: 2 }), false);
  assert.equal(writes, 1);
  assert.equal(workbench.projectSnapshot?.revision, 3);
  assert.match(workbench.projectError!, /changed elsewhere/);
  assert.equal(workbench.projectPending, false);
  revision = 4;
  account.events.closed!(new Error("lost connection"));
  await tick();
  await tick();
  assert.equal(connects(), 2);
  assert.equal(workbench.projectSnapshot?.revision, 4);
  assert.equal(workbench.projectError, null);
});

test("projects: new drafts stay separate across projects and global new chats, reload, host and harness changes", async () => {
  const storage = cacheStorage();
  const account = new FakeAccount();
  account.hello.hosts.push({ ...account.hello.hosts[0], ...forkTarget, label: "Laptop" });
  const { workbench } = await workbenchWith(account, undefined, undefined, new ChatCache("one", storage));
  workbench.setDraft("Unscoped draft");
  workbench.newChat(null, sid(51));
  workbench.setDraft("First project");
  workbench.newChat(null, sid(52));
  assert.equal(workbench.draft(), "");
  workbench.setDraft("Second project");
  workbench.dispose();
  assert.equal(new ChatCache("another", storage).read(), null);
  const { workbench: restored } = await workbenchWith(account, undefined, undefined, new ChatCache("one", storage));
  assert.equal(restored.newProjectId, null);
  assert.equal(restored.draft(), "Unscoped draft");
  restored.newChat(null, sid(51));
  assert.equal(restored.draft(), "First project");
  restored.chooseHost(forkTarget.hostId);
  restored.chooseAgent("codex");
  assert.equal(restored.newProjectId, sid(51));
  assert.equal(restored.draft(), "First project");
  restored.newChat(hostId, sid(52));
  assert.equal(restored.draft(), "Second project");
  restored.newChat();
  assert.equal(restored.draft(), "Unscoped draft");
  restored.dispose();
});

test("projects: new sessions send only the selected skill and user text, after the host index catches up", async t => {
  const account = new FakeAccount();
  const project = projectFixture();
  let attempts = 0;
  account.projects = async request => {
    if (request.op === "list") return { revision: 2, projects: [project] };
    assert.deepEqual(request, { op: "move", id: project.id, revision: 2, sessions: [{ hostId, sessionId: sid(7) }] });
    assert.equal(account.commands.length, 1);
    if (++attempts === 1) throw new AxoRpcError("Not indexed", PROJECT_SESSION_PENDING);
    return { revision: 3, projects: [{ ...project, sessions: [...project.sessions, { hostId, sessionId: sid(7) }] }] };
  };
  account.answers.set("axo.remote.session.commands", { commands: [{ name: "mcpfs", description: "", source: "skill" }] });
  const { workbench } = await workbenchWith(account);
  t.after(() => workbench.dispose());
  workbench.newChat(null, project.id);
  workbench.setDraft("Use $mcpfs");
  workbench.chooseSkill("mcpfs");
  assert.equal((await workbench.send()).kind, "sent");
  assert.equal(attempts, 2);
  assert.equal(workbench.newProjectId, null);
  assert.equal(account.commands.at(-1)?.params.text, "/skill:mcpfs Use $mcpfs");
  workbench.selectChat(hostId, sid(1));
  await tick();
  workbench.setDraft("Carry on");
  assert.equal((await workbench.send()).kind, "sent");
  assert.equal(account.commands.at(-1)?.params.text, "Carry on");
});

test("projects: a stale move leaves the draft alone and only a manual retry sends, reusing the prepared session", async t => {
  const account = new FakeAccount();
  const project = projectFixture();
  let revision = 1;
  account.projects = async request => {
    if (request.op === "list") return { revision, projects: [project] };
    if (revision++ === 1) throw new AxoRpcError("Conflict", PROJECT_CONFLICT);
    return { revision, projects: [{ ...project, sessions: [{ hostId, sessionId: sid(7) }] }] };
  };
  const { workbench } = await workbenchWith(account);
  t.after(() => workbench.dispose());
  workbench.newChat(null, project.id);
  workbench.setDraft("Start");
  assert.equal((await workbench.send()).kind, "failed");
  assert.equal(workbench.draft(), "Start");
  assert.equal(workbench.newProjectId, project.id);
  assert.deepEqual(account.commands.map(call => call.method), ["axo.remote.session.create"]);
  assert.equal((await workbench.send()).kind, "sent");
  assert.deepEqual(account.commands.map(call => call.method), ["axo.remote.session.create", "axo.remote.session.prompt"]);
});

test("projects: slow filing cannot cross a navigation, and invalid projects cannot create a session", async t => {
  const account = new FakeAccount();
  const project = projectFixture();
  const moved = Promise.withResolvers<ProjectSnapshot>();
  account.projects = async request => request.op === "list"
    ? { revision: 1, projects: [project, { ...project, id: sid(52), archived: true }] }
    : moved.promise;
  const { workbench } = await workbenchWith(account);
  t.after(() => workbench.dispose());
  for (const id of [52, 54]) {
    workbench.newChat(null, sid(id));
    workbench.setDraft("Start");
    assert.equal((await workbench.send()).kind, "failed");
    assert.equal(workbench.draft(), "Start");
    assert.equal(account.commands.length, 0);
  }
  workbench.newChat(null, project.id);
  workbench.setDraft("Scope");
  const send = workbench.send();
  await tick();
  assert.equal(workbench.projectPending, true);
  workbench.newChat();
  workbench.setDraft("Global");
  moved.resolve({ revision: 2, projects: [{ ...project, sessions: [{ hostId, sessionId: sid(7) }] }] });
  assert.equal((await send).kind, "failed");
  assert.equal(workbench.draft(), "Global");
  workbench.newChat(null, project.id);
  assert.equal(workbench.draft(), "Scope");
  assert.deepEqual(account.commands.map(call => call.method), ["axo.remote.session.create"]);
});

test("projects: a rejected first prompt returns to its original host even if the user has switched hosts", async t => {
  const account = new FakeAccount();
  const project = projectFixture();
  const moved = { ...project, sessions: [{ hostId, sessionId: sid(7) }] };
  account.projects = async request => request.op === "list" ? { revision: 1, projects: [project] } : { revision: 2, projects: [moved] };
  account.hello.hosts.push({ ...account.hello.hosts[0], ...forkTarget, label: "Laptop" });
  const delivered = Promise.withResolvers<unknown>();
  account.answers.set("axo.remote.session.prompt", delivered.promise);
  const { workbench } = await workbenchWith(account);
  t.after(() => workbench.dispose());
  workbench.newChat(null, project.id);
  workbench.setDraft("Test seed");
  const send = workbench.send();
  await tick();
  assert.equal(workbench.selectedSession?.sessionId, sid(7));
  workbench.newChat(forkTarget.hostId);
  workbench.setDraft("Another draft");
  delivered.reject(new AxoRpcError("Host offline", -32005));
  assert.equal((await send).kind, "failed");
  assert.equal(workbench.draft(), "Another draft");
  workbench.selectChat(hostId, sid(7));
  assert.equal(workbench.draft(), "Test seed");
});

test("projects: cross-host forks inherit their source's project without a new prompt", async t => {
  const { workbench, account } = await forkWorkbench();
  t.after(() => workbench.dispose());
  const project = projectFixture();
  const copy = { hostId: forkTarget.hostId, sessionId: sid(7) };
  account.projects = async request => {
    if (request.op === "list") return { revision: 1, projects: [project] };
    assert.deepEqual(request, { op: "move", revision: 1, id: project.id, sessions: [copy] });
    return { revision: 2, projects: [{ ...project, sessions: [...project.sessions, copy] }] };
  };
  await workbench.refreshProjects();
  account.answers.set(forkMethod, { session: { sessionId: copy.sessionId } });
  workbench.chooseHost(forkTarget.hostId);
  await tick();
  await workbench.confirmHostFork("");
  assert.equal(workbench.selectedSession?.sessionId, copy.sessionId);
  assert.deepEqual(workbench.projectSnapshot?.projects[0].sessions, [...project.sessions, copy]);
  assert.equal(account.commands.some(call => call.method === "axo.remote.session.prompt"), false);
});

test("cached chats, selection and drafts render before connecting, but never resume a cached cursor", async () => {
  const storage = cacheStorage();
  const cache = new ChatCache("account-a", storage);
  const account = new FakeAccount();
  account.records.set(sid(1), [said(1, "user", "cached message")]);
  const { workbench } = await workbenchWith(account, undefined, undefined, cache);
  workbench.selectChat(hostId, sid(1));
  await tick();
  workbench.setDraft("unfinished draft");
  account.events.progress?.(sid(1), "in-flight", { message: { role: "assistant", content: [{ type: "text", text: "not durable" }] } });
  workbench.dispose(); // Includes a synchronous refresh/unmount flush.
  assert.ok(cache.read());
  const fresh = new FakeAccount();
  fresh.records.set(sid(1), [said(1, "user", "authoritative replacement")]);
  const restored = new ChatWorkbench({ connect: async (_id, events) => { fresh.events = events; return fresh; } },
    undefined, undefined, undefined, undefined, undefined, cache);
  assert.equal(restored.hostsPhase, "cached");
  assert.equal(restored.openHost?.status, "offline");
  assert.equal(restored.selectedSession?.sessionId, sid(1));
  assert.equal(restored.chat(sid(1)).transcript?.messages[0]?.text, "cached message");
  assert.equal(restored.chat(sid(1)).transcript?.live.length, 0);
  assert.equal(restored.draft(), "unfinished draft");
  assert.equal(restored.chat(sid(1)).cached, true);
  assert.equal(restored.chat(sid(1)).epoch, null);
  assert.equal((await restored.send()).kind, "failed");
  assert.equal(fresh.commands.length, 0);
  // Even an epoch learned from an intervening live reset cannot authenticate cached records.
  restored.chat(sid(1)).epoch = 99;
  restored.start();
  await tick();
  assert.deepEqual(fresh.opens[0], { hostId, sessionId: sid(1), window: { last: initialPageSize } });
  assert.equal(restored.chat(sid(1)).cached, false);
  assert.deepEqual(restored.chat(sid(1)).transcript?.messages.map(message => message.text), ["authoritative replacement"]);
  assert.equal(restored.draft(), "unfinished draft");
  restored.dispose();
});

test("fresh authenticated metadata permits a safe Send while cached history is still loading", async () => {
  const cache = new ChatCache("account-a", cacheStorage());
  const old = new FakeAccount();
  old.records.set(sid(1), [said(1, "user", "saved preview")]);
  const { workbench } = await workbenchWith(old, undefined, undefined, cache);
  workbench.selectChat(hostId, sid(1));
  await tick();
  workbench.setDraft("Typed during connection");
  workbench.dispose();
  const fresh = new FakeAccount();
  fresh.records.set(sid(1), [said(1, "user", "fresh history")]);
  const open = fresh.open.bind(fresh);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  fresh.open = async request => { const result = await open(request); await gate; return result; };
  const restored = new ChatWorkbench({ connect: async (_id, events) => { fresh.events = events; return fresh; } },
    undefined, undefined, undefined, undefined, undefined, cache);
  assert.equal(restored.canSendToSelection, false);
  restored.start();
  await tick();
  assert.equal(restored.canSendToSelection, true);
  assert.equal(restored.chat(sid(1)).cached, true);
  restored.chat(sid(1)).transcript!.settle(true);
  await restored.stop(sid(1));
  assert.equal(fresh.commands.length, 0, "stale cached entries cannot target Stop");
  assert.equal((await restored.send()).kind, "sent");
  assert.equal(fresh.commands.length, 0, "the cached view cannot interrupt a live turn");
  assert.deepEqual(restored.followUps.map(item => [item.sessionId, item.text]), [[sid(1), "Typed during connection"]]);
  release();
  await tick();
  assert.equal(restored.chat(sid(1)).cached, false);
  assert.equal(restored.chat(sid(1)).transcript?.messages[0]?.text, "fresh history");
  restored.dispose();
});

test("a cache is account-scoped and sign-out cannot be undone by late persistence", async () => {
  const storage = cacheStorage();
  const cache = new ChatCache("account-a", storage);
  const { workbench } = await workbenchWith(undefined, undefined, undefined, cache);
  workbench.flushCache();
  assert.ok(cache.read());
  assert.equal(new ChatCache("account-b", storage).read(), null);
  workbench.forgetCache();
  workbench.setDraft("late callback");
  workbench.flushCache();
  workbench.dispose();
  assert.equal(cache.read(), null);
});

test("cache parsing rejects unknown versions, corrupt records, stale data and foreign host references", async () => {
  const storage = cacheStorage();
  const cache = new ChatCache("account-a", storage);
  const { workbench } = await workbenchWith(undefined, undefined, undefined, cache);
  workbench.dispose();
  const key = [...storage.items.keys()][0]!;
  const good = JSON.parse(storage.items.get(key)!);
  for (const bad of [
    { ...good, version: 2 },
    { ...good, savedAt: Date.now() - 8 * 24 * 60 * 60 * 1000 },
    { ...good, savedAt: Date.now() + 120_000 },
    { ...good, chats: [{ hostId, sessionId: sid(1), records: [{ ...said(0, "user", "bad") }] }] },
    { ...good, selected: { hostId: sid(99), sessionId: sid(1) } },
    { ...good, listing: { ...good.listing, sessions: [{ ...good.listing.sessions[0], hostId: sid(99) }] } },
  ]) {
    storage.items.set(key, JSON.stringify(bad));
    assert.equal(cache.read(), null);
  }
  storage.items.set(key, "{not JSON");
  assert.equal(cache.read(), null);
  storage.items.set(key, " ".repeat(2 * 1024 * 1024 + 1));
  assert.equal(cache.read(), null);
});

test("cache bounds records and bytes without persisting live presence, approvals or resume state", async () => {
  const storage = cacheStorage();
  const cache = new ChatCache("account-a", storage);
  const { workbench } = await workbenchWith(undefined, undefined, undefined, cache);
  workbench.dispose();
  const saved = cache.read()!;
  cache.write({ ...saved, chats: [{ hostId, sessionId: sid(1), records: Array.from({ length: 1000 }, (_, index) => said(index + 1, "user", "x".repeat(4000))) }] });
  const kept = cache.read()!;
  assert.ok(kept.chats[0]!.records.length > 0 && kept.chats[0]!.records.length < 128);
  assert.equal(kept.chats[0]!.records.at(-1)?.cursor, 1000);
  assert.equal(kept.listing.hosts[0]!.online, false);
  assert.equal(kept.listing.sessions[0]!.status, null);
  assert.equal(kept.listing.sessions[0]!.epoch, null);
  assert.equal(kept.listing.sessions[0]!.head, 0);
  assert.ok(new TextEncoder().encode([...storage.items.values()][0]).length <= 2 * 1024 * 1024);
});

test("bounded metadata keeps the selected old chat and newest chats, and discards foreign drafts", () => {
  const storage = cacheStorage();
  const cache = new ChatCache("account-a", storage);
  const account = new FakeAccount();
  const sessions = Array.from({ length: 1200 }, (_, index) => {
    const session = clientSession(index + 1);
    return { ...session, metadata: { ...session.metadata, lastMessageAt: index + 1 } };
  });
  const key = `${hostId}/chat/${sid(1)}`;
  cache.write({ listing: { ...account.hello, sessions }, selected: { hostId, sessionId: sid(1) },
    chats: [], drafts: [[key, "keep"], [`${sid(99)}/new`, "foreign"]] });
  const kept = cache.read()!;
  assert.equal(kept.listing.sessions.length, 1000);
  assert.equal(kept.listing.sessions[0]?.sessionId, sid(1));
  assert.equal(kept.listing.sessions[1]?.sessionId, sid(1200));
  assert.equal(kept.selected?.sessionId, sid(1));
  assert.deepEqual(kept.drafts, [[key, "keep"]]);
});

test("live reconciliation removes a cached Mac and its conversations when no longer listed", async () => {
  const storage = cacheStorage();
  const cache = new ChatCache("account-a", storage);
  const { workbench } = await workbenchWith(undefined, undefined, undefined, cache);
  workbench.selectChat(hostId, sid(1));
  await tick();
  workbench.dispose();
  const empty = new FakeAccount();
  empty.hello.hosts = [];
  empty.hello.sessions = [];
  const { workbench: restored } = await workbenchWith(empty, undefined, undefined, cache);
  assert.equal(restored.openHost, null);
  assert.equal(restored.selectedSession, null);
  assert.equal(restored.selection, null);
  restored.dispose();
  assert.deepEqual(cache.read()?.chats, []);
});

test("denied storage and quota errors are harmless", async () => {
  const denied = { getItem() { throw new Error("denied"); }, setItem() { throw new Error("quota"); }, removeItem() { throw new Error("denied"); } };
  const cache = new ChatCache("account-a", denied);
  assert.equal(cache.read(), null);
  const { workbench } = await workbenchWith(undefined, undefined, undefined, cache);
  assert.doesNotThrow(() => { workbench.flushCache(); workbench.forgetCache(); workbench.dispose(); });
});

test("hello lists every Mac and chat, and opens a Mac", async () => {
  const { workbench } = await workbenchWith();
  assert.equal(workbench.link, "connected");
  assert.equal(workbench.hostsPhase, "loaded");
  assert.equal(workbench.openHostId, hostId);
  assert.deepEqual(workbench.hosts[0]!.sessions.map(session => session.sessionId), [sid(1)]);
  workbench.dispose();
});

test("a chat opens with its newest page, older pages come on request, and new records follow", async () => {
  const account = new FakeAccount();
  account.records.set(sid(1), Array.from({ length: 60 }, (_, index) => said(index + 1, index % 2 ? "assistant" : "user", `m${index + 1}`)));
  const { workbench } = await workbenchWith(account);
  workbench.selectChat(hostId, sid(1));
  await tick();
  const chat = workbench.chat(sid(1));
  assert.deepEqual(account.opens.at(-1), { hostId, sessionId: sid(1), window: { last: initialPageSize } });
  assert.deepEqual(chat.history, { kind: "loaded", records: initialPageSize, hasOlder: true });
  await workbench.loadOlderHistory(sid(1));
  assert.deepEqual(chat.history, { kind: "loaded", records: 60, hasOlder: false });
  assert.equal(chat.transcript!.messages[0]!.text, "m1");
  account.push(sid(1), [said(61, "user", "m61")]);
  assert.equal(chat.transcript!.messages.at(-1)!.text, "m61");
  workbench.dispose();
});

test("switching chats closes the one left, and coming back reads only what is new", async () => {
  const account = new FakeAccount();
  account.hello.sessions.push(clientSession(2));
  account.records.set(sid(1), [said(1, "user", "hi")]);
  const { workbench } = await workbenchWith(account);
  workbench.selectChat(hostId, sid(1));
  await tick();
  workbench.selectChat(hostId, sid(2));
  await tick();
  assert.deepEqual(account.closed, [sid(1)]);
  account.records.set(sid(1), [said(1, "user", "hi"), said(2, "assistant", "hello")]);
  workbench.selectChat(hostId, sid(1));
  await tick();
  assert.deepEqual(account.opens.at(-1)!.have, { epoch: 1, cursor: 1 });
  assert.deepEqual(workbench.chat(sid(1)).transcript!.messages.map(message => message.text), ["hi", "hello"]);
  workbench.dispose();
});

test("a reset drops the records after the cut", async () => {
  const account = new FakeAccount();
  account.records.set(sid(1), [said(1, "user", "a"), said(2, "assistant", "b"), said(3, "user", "c")]);
  const { workbench } = await workbenchWith(account);
  workbench.selectChat(hostId, sid(1));
  await tick();
  account.events.reset?.(sid(1), 2, 1);
  const chat = workbench.chat(sid(1));
  assert.deepEqual([chat.epoch, chat.transcript!.messages.map(message => message.text)], [2, ["a"]]);
  workbench.dispose();
});

test("status and progress from the socket show whether the agent works and what it writes", async () => {
  const { workbench, account } = await workbenchWith();
  workbench.selectChat(hostId, sid(1));
  await tick();
  account.events.sessions?.(hostId, [clientSession(1, { status: "working" })]);
  account.events.progress?.(sid(1), "message", { message: { role: "assistant", content: "Wor" } });
  const transcript = workbench.chat(sid(1)).transcript!;
  assert.equal(transcript.working, true);
  assert.equal(transcript.live[0]!.text, "Wor");
  account.events.sessions?.(hostId, [clientSession(1, { status: "ready" })]);
  assert.deepEqual([transcript.working, transcript.live.length], [false, 0]);
  workbench.dispose();
});

test("a new chat's first message starts it in the Mac's home folder and moves the words there", async () => {
  const { workbench, account } = await workbenchWith();
  workbench.setDraft("Fix the bug");
  assert.deepEqual(await workbench.send(), { kind: "sent" });
  assert.deepEqual(workbench.selection, { kind: "chat", sessionId: sid(7) });
  assert.equal(workbench.selectedSession?.name, "Chat 7", "listed at once, before the Mac's own listing");
  const created = account.commands.filter(call => call.method.endsWith("session.create"));
  assert.deepEqual(created.map(call => call.method), ["axo.remote.session.create"]);
  assert.deepEqual(created[0]?.params, { target: { hostId, hostGeneration } }, "no folder: the Mac's home");
  const prompt = account.commands.find(call => call.method === "axo.remote.session.prompt");
  assert.deepEqual([prompt?.params.text, prompt?.params.sessionId, prompt?.params.target], ["Fix the bug", sid(7), { hostId, hostGeneration }]);
  assert.equal(workbench.draft(), "");
  assert.equal(workbench.chat(sid(7)).pending[0]?.state, "sent");
  workbench.dispose();
});

test("a new chat starts with the agent picked for it, and Pi is left unsaid for older Macs", async () => {
  const { workbench, account } = await workbenchWith();
  assert.equal(workbench.newChatAgent, "pi");
  workbench.chooseAgent("codex");
  workbench.chooseAgent("gemini" as never);
  assert.equal(workbench.newChatAgent, "codex", "only an agent Axo knows");
  workbench.setDraft("Fix the bug");
  assert.deepEqual(await workbench.send(), { kind: "sent" });
  const created = account.commands.filter(call => call.method === "axo.remote.session.create");
  assert.deepEqual(created[0]?.params, { target: { hostId, hostGeneration }, agent: "codex" });
  workbench.dispose();
});

test("a draft catalog belongs to host and agent, and discovery never starts a chat", async () => {
  const { workbench, account } = await workbenchWith();
  const small = { provider: "openai", id: "small", name: "Small", thinkingLevels: ["low", "high"] } as const;
  account.answers.set("axo.remote.agents.models", { models: [small] });
  await workbench.loadDraftModels();
  assert.deepEqual(account.commands.map(({ method, params }) => [method, params]), [
    ["axo.remote.agents.models", { target: { hostId, hostGeneration }, agent: "pi" }],
  ]);
  assert.ok(workbench.draftModels?.kind === "loaded");
  const piScope = workbench.draftCatalogScope;
  const model = workbench.draftModels.items[0]!;
  assert.ok(workbench.chooseDraftModel(piScope, model, "high"));
  workbench.chooseAgent("codex");
  assert.equal(workbench.draftModels, null);
  assert.equal(workbench.draftModelChoice, undefined);
  assert.equal(workbench.chooseDraftModel(piScope, model), false);
  workbench.chooseAgent("pi");
  assert.equal(workbench.draftModelChoice?.model.id, "small");
  account.answers.set("axo.remote.session.models", { models: [] });
  workbench.setDraft("Retain this");
  assert.deepEqual(await workbench.send(), { kind: "failed" });
  assert.equal(workbench.draft(), "Retain this");
  assert.equal(account.commands.filter(call => call.method.endsWith("session.prompt")).length, 0);
  account.answers.set("axo.remote.session.models", { models: [small] });
  assert.deepEqual(await workbench.send(), { kind: "sent" });
  assert.equal(account.commands.filter(call => call.method.endsWith("session.create")).length, 1);
  const writes = account.commands.filter(call => /model\.set|session\.prompt/u.test(call.method));
  assert.deepEqual(writes.map(call => call.method), ["axo.remote.session.model.set", "axo.remote.session.prompt"]);
  assert.equal(writes[0]?.params.thinkingLevel, "high");
  assert.equal(writes[1]?.params.text, "Retain this");
  workbench.dispose();
});

test("skill completion follows the cursor and leaves literals alone", () => {
  for (const s of ["$42", "$USD", "$$", "cost$5", "\\$name", "`use $mc", "```sh\necho $mc", "${name}", "name$mc"]) {
    assert.equal(skillQuery(s, s.length, s.length), null, s);
  }
  assert.equal(skillQuery("$mc", 1, 3), null);
  const text = "👋\n($mcpold), continue";
  const cursor = text.indexOf("$mc") + 3;
  const token = skillQuery(text, cursor, cursor)!;
  assert.equal(token.query, "mc");
  assert.deepEqual(insertSkill(text, token, "mcpfs"), { text: "👋\n($mcpfs), continue", caret: 10 });
  assert.equal(mentionsSkill("use $mcpfs.", "mcpfs"), true);
  assert.equal(mentionsSkill("use $MCP", "MCP"), true, "an explicit pick can include an uppercase skill");
  assert.equal(mentionsSkill("use $mcpfs-other", "mcpfs"), false);
  assert.equal(mentionsSkill("use $mcpfs.tools", "mcpfs"), false);
});

test("skills match by name before description, deduplicate and reject extension command collisions", () => {
  const skill = (name: string, description = "") => ({ name, description, source: "skill" as const });
  const catalog = [skill("docs", "MCP tools"), skill("skill:my-composer"), skill("skill:mcpfs"), skill("mcpfs"),
    skill("skill:mcp"), skill("skill:mcp-shadow"), { name: "skill:mcp-shadow", description: "", source: "extension" as const }];
  assert.deepEqual(matchingSkills(catalog, "mcp").map(skillName), ["mcp", "mcpfs", "my-composer", "docs"]);
  assert.deepEqual(matchingSkills(catalog, "mf").map(skillName), ["mcpfs"]);
});

test("removing a picked skill or retyping it as plain text leaves the prompt literal", async () => {
  const { workbench, account } = await newPiSkillDraft();
  workbench.setDraft("use $mcpfs-other");
  assert.equal(workbench.draftSkill, null);
  workbench.setDraft("use $mcpfs today");
  assert.equal(workbench.draftSkill, null);
  await workbench.send();
  assert.equal(account.commands.at(-1)?.params.text, "use $mcpfs today");
  workbench.dispose();
});

test("Pi skill expansions retain both the short prompt and inspectable instructions", () => {
  const instructions = '<skill name="mcpfs" location="/tmp/mcpfs/SKILL.md">\nReferences are relative to /tmp/mcpfs.\n\nFind connected tools.\n</skill>';
  const prompt = "use $mcpfs today";
  const transcript = transcriptOf([said(1, "user", instructions + "\n\n" + prompt), said(2, "user", instructions + "\n\nplain text")]);
  assert.equal(transcript.messages[0]?.text, prompt);
  assert.deepEqual(transcript.messages[0]?.skill, { name: "mcpfs", instructions });
  assert.equal(transcript.messages[1]?.text, instructions + "\n\nplain text");
});

async function newPiSkillDraft() {
  const account = new FakeAccount();
  account.hello.sessions[0].metadata.agent = "pi";
  account.answers.set("axo.remote.session.commands", { commands: [{ name: "skill:mcpfs", description: "Discover tools", source: "skill" }] });
  const { workbench } = await workbenchWith(account);
  assert.equal(workbench.skillSourceId, sid(1));
  await workbench.loadCommands(sid(1));
  workbench.setDraft("use $mcpfs today");
  workbench.chooseSkill("mcpfs");
  assert.equal(workbench.draftSkill, "mcpfs");
  return { workbench, account };
}

test("a new Pi draft borrows skill suggestions but checks the created session before sending", async () => {
  const { workbench, account } = await newPiSkillDraft();
  assert.deepEqual(account.commands.map(call => call.method), ["axo.remote.session.commands"]);
  assert.deepEqual(await workbench.send(), { kind: "sent" });
  assert.deepEqual(account.commands.slice(1).map(({ method, params }) => [method, params.sessionId]), [
    ["axo.remote.session.create", undefined],
    ["axo.remote.session.commands", sid(7)],
    ["axo.remote.session.prompt", sid(7)],
  ]);
  assert.equal(account.commands.at(-1)?.params.text, "/skill:mcpfs use $mcpfs today");
  assert.equal(workbench.draftSkill, null);
  workbench.dispose();
});

test("an unavailable skill or refused prompt leaves the original words and skill ready for retry", async () => {
  const { workbench, account } = await newPiSkillDraft();
  account.answers.set("axo.remote.session.commands", { commands: [{ name: "skill:mcpfs", description: "", source: "extension" }] });
  assert.deepEqual(await workbench.send(), { kind: "failed" });
  assert.equal(account.commands.some(call => call.method.endsWith("session.prompt")), false);
  assert.equal(workbench.draft(), "use $mcpfs today");
  assert.equal(workbench.draftSkill, "mcpfs");

  account.answers.set("axo.remote.session.commands", { commands: [{ name: "mcpfs", description: "", source: "skill" }] });
  const command = account.command.bind(account);
  account.command = (method, params) => {
    if (method.endsWith("session.prompt")) account.failNext = new AxoRpcError("Host offline", -32005);
    return command(method, params);
  };
  assert.deepEqual(await workbench.send(), { kind: "failed" });
  assert.equal(account.commands.at(-1)?.params.text, "/skill:mcpfs use $mcpfs today");
  assert.equal(workbench.draft(), "use $mcpfs today");
  assert.equal(workbench.draftSkill, "mcpfs");
  workbench.dispose();
});

test("switching harnesses clears a Pi skill selection but keeps the text", async () => {
  const { workbench } = await newPiSkillDraft();
  workbench.chooseAgent("codex");
  assert.equal(workbench.skillSourceId, null);
  assert.equal(workbench.draftSkill, null);
  assert.equal(workbench.draft(), "use $mcpfs today");
  workbench.dispose();
});

test("a refused message comes back to the box; one whose delivery is uncertain stays, marked", async () => {
  const { workbench, account } = await workbenchWith();
  workbench.selectChat(hostId, sid(1));
  workbench.setDraft("first");
  account.failNext = Object.assign(new Error("Host offline; nothing queued"), { code: -32005 });
  assert.deepEqual(await workbench.send(), { kind: "failed" });
  assert.equal(workbench.draft(), "first");
  assert.equal(workbench.chat(sid(1)).pending.length, 0);

  account.failNext = Object.assign(new Error("Outcome unknown; reconcile commandId"), { code: -32004 });
  assert.deepEqual(await workbench.send(), { kind: "uncertain" });
  assert.equal(workbench.draft(), "");
  assert.equal(workbench.chat(sid(1)).pending[0]?.state, "uncertain");
  workbench.dispose();
});

test("an uncertain message is sent again with its commandId, and an offline answer then keeps it (RFD0024)", async () => {
  const { workbench, account } = await workbenchWith(new FakeAccount(), 0);
  workbench.selectChat(hostId, sid(1));
  await tick();
  workbench.setDraft("yes");
  account.failNext = Object.assign(new Error("Outcome unknown; reconcile commandId"), { code: -32004 });
  // The retry finds the Mac offline: the first try may still land, so the words stay pending.
  account.failAfter = [Object.assign(new Error("Host offline; nothing queued"), { code: -32005 })];
  assert.deepEqual(await workbench.send(), { kind: "uncertain" });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(workbench.draft(), "", "the words never come back to the box");
  assert.equal(workbench.chat(sid(1)).pending.length, 1);
  const prompts = account.commands.filter(call => call.method === "axo.remote.session.prompt");
  assert.ok(prompts.length >= 3);
  assert.deepEqual(new Set(prompts.map(call => call.params.commandId)), new Set(["pending-1"]), "every try is the same command");
  assert.equal(workbench.chat(sid(1)).pending[0]?.state, "sent");
  workbench.dispose();
});

test("a pending message is retired by its receipt, never by its words (RFD0024)", async () => {
  const { workbench, account } = await workbenchWith();
  workbench.selectChat(hostId, sid(1));
  await tick();
  workbench.setDraft("yes");
  await workbench.send();
  const commandId = account.commands.find(call => call.method === "axo.remote.session.prompt")!.params.commandId as string;
  assert.equal(commandId, "pending-1");
  // Someone types the same words on the Mac: that is not this message.
  account.push(sid(1), [said(1, "user", "yes")]);
  assert.equal(workbench.chat(sid(1)).pending.length, 1);
  // Its receipt alone does not show it yet; the user message after it does.
  account.push(sid(1), [receipt(2, commandId)]);
  assert.equal(workbench.chat(sid(1)).pending.length, 1);
  account.push(sid(1), [said(3, "user", "yes")]);
  assert.equal(workbench.chat(sid(1)).pending.length, 0);
  assert.deepEqual(workbench.chat(sid(1)).transcript?.messages.map(message => message.text), ["yes", "yes"]);
  workbench.dispose();
});

test("stop names the turn the chat shows running, once, only while the agent works (RFD0024)", async () => {
  const account = new FakeAccount();
  account.records.set(sid(1), [said(1, "user", "go"), said(2, "assistant", "on it")]);
  const { workbench } = await workbenchWith(account);
  workbench.selectChat(hostId, sid(1));
  await tick();
  await workbench.stop(sid(1));
  assert.equal(account.commands.filter(call => call.method === "axo.remote.session.stop").length, 0);
  account.events.sessions?.(hostId, [clientSession(1, { status: "working" })]);
  await Promise.all([workbench.stop(sid(1)), workbench.stop(sid(1))]);
  const stops = account.commands.filter(call => call.method === "axo.remote.session.stop");
  assert.deepEqual(stops.map(call => call.params.turnId), ["e1"]);
  assert.equal(account.commands.filter(call => call.method === "axo.remote.session.key").length, 0);
  workbench.dispose();
});

test("a lost connection is tried again, comes back connected, and reopens the chat from what is held", async () => {
  const account = new FakeAccount();
  account.records.set(sid(1), [said(1, "user", "hi")]);
  const { workbench, connects } = await workbenchWith(account);
  workbench.selectChat(hostId, sid(1));
  await tick();
  account.active = false;
  account.events.closed?.(new Error("WebSocket closed (1006)"));
  assert.equal(workbench.link, "reconnecting");
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(connects(), 2);
  assert.equal(workbench.link, "connected");
  assert.deepEqual(account.opens.at(-1)!.have, { epoch: 1, cursor: 1 });
  workbench.dispose();
});

test("a Mac is named by the person, and a name that could not be saved says so", async () => {
  const { workbench, account } = await workbenchWith();
  assert.equal(await workbench.renameHost(hostId, "Mac Studio"), true);
  assert.deepEqual(account.renames, [{ hostId, name: "Mac Studio" }]);
  assert.equal(workbench.hosts[0]!.label, "Mac Studio");
  account.failNext = new Error("offline");
  assert.equal(await workbench.renameHost(hostId, "Other"), false);
  assert.equal(workbench.hosts[0]!.label, "Mac Studio", "unchanged");
  assert.match(workbench.failure ?? "", /Could not rename the host/);
});

// MARK: - Attachments (RFD0030)

const photoHex = "ab".repeat(32);

test("a file attached in the box uploads at once; the message waits for it and carries it", async () => {
  let finish: (() => void) | null = null;
  const uploads: string[] = [];
  const upload: UploadAsset = (file, name) => {
    uploads.push(name);
    return new Promise(resolve => {
      finish = () => resolve({ asset: `sha256:${photoHex}`, name, mimeType: "image/png", size: file.size });
    });
  };
  const { workbench, account } = await workbenchWith(new FakeAccount(), 60_000, upload);
  workbench.selectChat(hostId, sid(1));
  workbench.attach([{ file: new Blob(["png"], { type: "image/png" }), name: "white/board.png" }]);
  assert.deepEqual(uploads, ["white_board.png"], "a name with a slash is made safe before it leaves");
  assert.equal(workbench.attachments()[0]!.state, "uploading");
  assert.equal(workbench.canSendDraft, false, "not while a file is on its way");
  assert.deepEqual(await workbench.send(), { kind: "failed" });
  finish!();
  await tick();
  assert.equal(workbench.canSendDraft, true, "files alone are a message");
  assert.deepEqual(await workbench.send(), { kind: "sent" });
  const prompt = account.commands.find(call => call.method === "axo.remote.session.prompt");
  assert.deepEqual(prompt?.params.attachments, [{ asset: `sha256:${photoHex}`, name: "white_board.png", mimeType: "image/png", size: 3 }]);
  assert.equal(prompt?.params.text, "");
  assert.deepEqual(workbench.attachments(), []);
  assert.equal(workbench.chat(sid(1)).pending[0]!.attachments.length, 1);
  workbench.dispose();
});

test("a failed upload holds the message until the file is taken out; a refused message gets its files back", async () => {
  const upload: UploadAsset = () => Promise.reject(new Error("The account's assets are full"));
  const account = new FakeAccount();
  const { workbench } = await workbenchWith(account, 60_000, upload);
  workbench.selectChat(hostId, sid(1));
  workbench.setDraft("see attached");
  workbench.attach([{ file: new Blob(["x"]), name: "a.bin" }]);
  await tick();
  const [failed] = workbench.attachments();
  assert.deepEqual([failed!.state, failed!.error], ["failed", "The account's assets are full"]);
  assert.equal(workbench.canSendDraft, false);
  workbench.detach(failed!.id);
  assert.equal(workbench.canSendDraft, true);
  workbench.dispose();

  const ok: UploadAsset = async (file, name) => ({ asset: `sha256:${photoHex}`, name, mimeType: "application/octet-stream", size: file.size });
  const refusing = new FakeAccount();
  const second = await workbenchWith(refusing, 60_000, ok);
  second.workbench.selectChat(hostId, sid(1));
  second.workbench.attach([{ file: new Blob(["x"]), name: "a.bin" }]);
  await tick();
  refusing.failNext = Object.assign(new Error("an attachment is no longer in the account"), { code: -32010 });
  assert.deepEqual(await second.workbench.send(), { kind: "failed" });
  assert.equal(second.workbench.attachments().length, 1, "the file comes back to the box");
  second.workbench.dispose();
});

test("at most eight files go in one message", async () => {
  const ok: UploadAsset = async (file, name) => ({ asset: `sha256:${photoHex}`, name, mimeType: "text/plain", size: file.size });
  const { workbench } = await workbenchWith(new FakeAccount(), 60_000, ok);
  workbench.selectChat(hostId, sid(1));
  workbench.attach(Array.from({ length: 10 }, (_, index) => ({ file: new Blob([String(index)]), name: `${index}.txt` })));
  assert.equal(workbench.attachments().length, 8);
  assert.match(workbench.failure ?? "", /at most 8 files/u);
  workbench.dispose();
});

test("pi-axo's attachment lines leave what the person said: an image's goes, a file's becomes a download", () => {
  const said = [
    "what is in these?",
    "",
    `[Attached image: board.png at /Users/leo/.axo/assets/${photoHex}/board.png axo-asset:sha256:${photoHex}]`,
    "",
    `[Attached file: invoice (final).pdf (application/pdf, 3.0 MB) at /Users/leo/.axo/assets/${photoHex}/invoice (final).pdf axo-asset:sha256:${photoHex}]`,
  ].join("\n");
  assert.deepEqual(attachmentsIn(said), {
    text: "what is in these?",
    files: [{ name: "invoice (final).pdf", mimeType: "application/pdf", size: "3.0 MB", hex: photoHex }],
  });
  const cloudSaid = [
    "summarize these",
    `[Attached image: shot.png at axo://assets/${photoHex} axo-asset:sha256:${photoHex}]`,
    `[Attached file: report (q4).pdf (application/pdf, 2.5 MB) at axo://assets/${photoHex} axo-asset:sha256:${photoHex}]`,
  ].join("\n");
  assert.deepEqual(attachmentsIn(cloudSaid), {
    text: "summarize these",
    files: [{ name: "report (q4).pdf", mimeType: "application/pdf", size: "2.5 MB", hex: photoHex }],
  });
  assert.deepEqual(attachmentsIn("[Attached file: not really]"), { text: "[Attached file: not really]", files: [] });
  assert.equal(safeFileName("../.."), ".._..");
  assert.equal(safeFileName(".."), "file");
});

test("what a Mac asks shows in its chat until the Mac says it is settled, and only one answer goes", async () => {
  const { workbench, account } = await workbenchWith();
  const elicitation = { id: "6c4e2f0a-1b2c-4d3e-8f9a-0b1c2d3e4f5a", sessionId: sid(1), kind: "confirm" as const, message: "Delete the branch?", createdAt: 1, expiresAt: 2 };
  account.events.elicitationRequested?.(hostId, elicitation);
  account.events.elicitationRequested?.(hostId, elicitation);
  assert.equal(workbench.questions().length, 1);
  assert.equal(workbench.questions(sid(1))[0]!.elicitation.message, "Delete the branch?");
  assert.equal(workbench.questions(sid(2)).length, 0);

  const answering = workbench.answerQuestion(elicitation.id, "accept");
  assert.equal(workbench.questions()[0]!.answering, "accept");
  await workbench.answerQuestion(elicitation.id, "decline");
  await answering;
  assert.deepEqual(account.resolves, [{ hostId, elicitationId: elicitation.id, action: "accept" }]);
  // The card goes when the Mac says so, wherever the answer came from.
  assert.equal(workbench.questions().length, 1);
  account.events.elicitationResolved?.(hostId, { id: elicitation.id, sessionId: sid(1), action: "accept" });
  assert.equal(workbench.questions().length, 0);
});

test("an answer that came too late removes the card; another failure lets the person try again", async () => {
  const { workbench, account } = await workbenchWith();
  const elicitation = { id: "6c4e2f0a-1b2c-4d3e-8f9a-0b1c2d3e4f5b", sessionId: sid(1), kind: "confirm" as const, message: "Go?", createdAt: 1, expiresAt: 2 };
  account.events.elicitationRequested?.(hostId, elicitation);
  account.resolveFails = Object.assign(new Error("Host offline"), { code: -32005 });
  await workbench.answerQuestion(elicitation.id, "accept");
  assert.equal(workbench.questions()[0]!.answering, null);
  assert.equal(workbench.failure, "Host offline");
  account.resolveFails = Object.assign(new Error("Already answered"), { code: -32011 });
  await workbench.answerQuestion(elicitation.id, "decline");
  assert.equal(workbench.questions().length, 0);
});

test("a signed-in browser sends encrypted form values without enrollment or key confirmation", async () => {
  const { workbench, account } = await workbenchWith();
  const vectors = JSON.parse(readFileSync(new URL("../../../crates/axo-seal/testdata/vectors.json", import.meta.url), "utf8"));
  const input = { app: "Safari", window: "Sign in", origin: "https://github.com", fields: [{ id: "f0", label: "Password", kind: "password" as const }], key: vectors.publicKey };
  const id = "6c4e2f0a-1b2c-4d3e-8f9a-0b1c2d3e4f60";
  account.events.elicitationRequested?.(hostId, { id, sessionId: sid(1), kind: "input", askedBy: "computerUse", message: "Fill Password in Safari.", input, createdAt: 1, expiresAt: 2 });
  await workbench.answerQuestion(id, "accept", { f0: "fixture-password" });
  const [sent] = account.resolves;
  assert.equal(sent!.action, "accept");
  assert.ok(sent!.sealed && !JSON.stringify(sent).includes("fixture-password"));
  assert.deepEqual(account.devices, [undefined]);
});

test("agent discovery filters the selected host and prevents unavailable choices", async () => {
  const { workbench, account } = await workbenchWith();
  workbench.newChat();
  account.answers.set("axo.remote.agents.list", { agents: ["codex"] });
  await workbench.refreshAvailableCodingAgents();
  assert.deepEqual(workbench.availableCodingAgents, ["codex"]);
  assert.equal(workbench.newChatAgent, "codex");
  workbench.chooseAgent("claude-code");
  assert.equal(workbench.newChatAgent, "codex");
  account.answers.set("axo.remote.agents.list", { agents: [] });
  await workbench.refreshAvailableCodingAgents();
  workbench.setDraft("hello");
  assert.equal(workbench.canSendDraft, false);
});

test("a signed-in browser answers without creating a device key", async () => {
  const { workbench, account } = await workbenchWith();
  const elicitation = { id: "6c4e2f0a-1b2c-4d3e-8f9a-0b1c2d3e4f70", sessionId: sid(1), kind: "confirm" as const, message: "Go?", createdAt: 1, expiresAt: 2 };
  account.events.elicitationRequested?.(hostId, elicitation);
  await workbench.answerQuestion(elicitation.id, "decline");
  assert.equal(account.resolves[0]!.action, "decline");
  assert.deepEqual(account.devices, [undefined]);
});

// MARK: - Session controls (RFD0033)

const opus = { provider: "anthropic", id: "claude-opus-4-1", name: "Opus 4.1" };
const models = [
  { ...opus, thinkingLevels: ["off", "low", "medium", "high"] as const },
  { provider: "anthropic", id: "claude-haiku", name: "Haiku", thinkingLevels: ["off"] as const },
  { provider: "openai", id: "gpt-5", name: "GPT-5", thinkingLevels: ["minimal", "low", "medium", "high"] as const },
].map(model => ({ ...model, thinkingLevels: [...model.thinkingLevels] }));
const commands = [
  { name: "review", description: "Review the diff", source: "prompt" as const },
  { name: "axo-share", description: "Share this conversation", source: "extension" as const },
  { name: "hivemind", description: "Search the team's memory", source: "skill" as const },
];

test("a prompt queued in the log waits, as a follow-up or a steer, until its receipt; a reload sees it from the log alone", () => {
  const transcript = transcriptOf([said(1, "user", "go"), queued(2, "c-1", "and tests", "followUp", [{ asset: hash, name: "a.png", mimeType: "image/png", size: 3 }]), queued(3, "c-2", "use bun", "steer")]);
  assert.deepEqual(transcript.queued.map(prompt => [prompt.commandId, prompt.delivery, prompt.text, prompt.files]),
    [["c-1", "followUp", "and tests", ["a.png"]], ["c-2", "steer", "use bun", []]]);
  assert.deepEqual(transcript.messages.map(message => message.text), ["go"], "a queued prompt is not a message yet");
  transcript.append([receipt(4, "c-2"), said(5, "user", "use bun")]);
  assert.deepEqual(transcript.queued.map(prompt => prompt.commandId), ["c-1"]);
  // Read again from the start, as after a reload: the same is still waiting.
  const reloaded = transcriptOf(transcript.records as ClientRecord[]);
  assert.deepEqual(reloaded.queued.map(prompt => prompt.commandId), ["c-1"]);
  assert.equal(pendingLabel({ state: "queued", delivery: "steer" }), "Steering · read at the agent's next step");
  assert.equal(pendingLabel({ state: "queued", delivery: "followUp" }), "Queued · answered after the current reply");
});

test("cancelling a queued prompt retires only that pending command, including after reload", async () => {
  const { workbench, account } = await workbenchWith();
  workbench.selectChat(hostId, sid(1));
  await tick();
  workbench.setDraft("mine");
  await workbench.send("steer");
  const chat = workbench.chat(sid(1));
  account.push(sid(1), [said(1, "user", "go"), queued(2, "pending-1", "mine", "steer"), queued(3, "phone-1", "keep this")]);
  assert.deepEqual(chat.waiting.map(prompt => prompt.id), ["pending-1", "phone-1"]);
  account.push(sid(1), [cancelled(4, "pending-1")]);
  assert.equal(chat.pending.length, 0);
  assert.deepEqual(chat.waiting.map(prompt => prompt.id), ["phone-1"]);
  const reloaded = transcriptOf(account.records.get(sid(1))!);
  reloaded.append([queued(5, "pending-1", "mine", "steer")]);
  for (const transcript of [chat.transcript!, reloaded]) {
    assert.equal(transcript.delivered.get("pending-1"), null);
    assert.deepEqual(transcript.queued.map(prompt => prompt.commandId), ["phone-1"]);
    assert.deepEqual(transcript.messages.map(message => message.text), ["go"]);
  }
  workbench.dispose();
});

test("a steer cancelled after its receipt cannot claim the next user message", () => {
  const transcript = transcriptOf([queued(1, "c-1", "mine", "steer"), receipt(2, "c-1"), cancelled(3, "c-1"), said(4, "user", "another prompt")]);
  assert.equal(transcript.delivered.get("c-1"), null);
  assert.equal(transcript.lastUserEntry, "e4");
});

test("the chat shows each waiting message once: sent from here, or queued in the log from anywhere", async () => {
  const { workbench, account } = await workbenchWith();
  workbench.selectChat(hostId, sid(1));
  await tick();
  workbench.setDraft("mine");
  await workbench.send("steer");
  const prompt = account.commands.find(call => call.method === "axo.remote.session.prompt")!;
  assert.equal(prompt.params.delivery, "steer");
  account.push(sid(1), [queued(1, "pending-1", "mine", "steer"), queued(2, "phone-1", "from the phone")]);
  const waiting = workbench.chat(sid(1)).waiting;
  assert.deepEqual(waiting.map(prompt => [prompt.id, prompt.state, prompt.delivery, prompt.mine]),
    [["pending-1", "queued", "steer", true], ["phone-1", "queued", "followUp", false]]);
  account.push(sid(1), [receipt(3, "phone-1"), said(4, "user", "from the phone")]);
  assert.deepEqual(workbench.chat(sid(1)).waiting.map(prompt => prompt.id), ["pending-1"]);
  workbench.dispose();
});

test("a legacy connection retries a waking agent with one command ID, but cannot enqueue a busy follow-up", async () => {
  const { workbench, account } = await workbenchWith(new FakeAccount(), 0);
  Object.defineProperty(account, "queue", { value: undefined });
  workbench.selectChat(hostId, sid(1));
  await tick();
  workbench.setDraft("hello");
  account.failNext = Object.assign(new Error("Pi is still starting"), { code: -32008 });
  assert.deepEqual(await workbench.send("followUp"), { kind: "sent" });
  assert.equal(workbench.draft(), "", "the words are not handed back");
  assert.equal(workbench.failure, null);
  assert.equal(workbench.chat(sid(1)).pending[0]?.state, "waking");
  await new Promise(resolve => setTimeout(resolve, 20));
  const prompts = account.commands.filter(call => call.method === "axo.remote.session.prompt");
  assert.deepEqual(prompts.map(call => [call.params.commandId, "delivery" in call.params]), [["pending-1", false], ["pending-1", false]]);
  assert.equal(workbench.chat(sid(1)).pending[0]?.state, "sent");
  account.events.sessions?.(hostId, [clientSession(1, { status: "working" })]);
  workbench.setDraft("later");
  assert.equal((await workbench.send("followUp")).kind, "failed");
  assert.equal(workbench.draft(), "later");
  assert.equal(account.commands.length, 2, "no direct fallback for an explicit queue request");
  workbench.dispose();
});

test("sidebar actions reject a changed host generation while confirmation was open", async () => {
  const { workbench, account } = await workbenchWith();
  const entry = workbench.recentChats[0]!;
  account.events.hosts?.([{ ...account.hello.hosts[0]!, hostGeneration: sid(33) }]);
  assert.equal(await workbench.restart(entry.session.sessionId, entry.host), false);
  assert.equal(await workbench.archive(entry), false);
  assert.ok(!account.commands.some(({ method }) => method.endsWith(".restart") || method.endsWith(".close")));
  workbench.dispose();
});

test("archive keeps the chat on failure and clears an open chat only after the host confirms", async () => {
  const { workbench, account } = await workbenchWith();
  const entry = workbench.recentChats[0]!;
  workbench.selectChat(hostId, sid(1));
  await tick();
  account.failNext = new Error("Host offline");
  assert.equal(await workbench.archive(entry), false);
  assert.equal(workbench.selectedSession?.sessionId, sid(1));
  assert.equal(workbench.recentChats.length, 1);
  account.answers.set("axo.remote.session.close", { closed: true, sessionId: sid(1) });
  assert.equal(await workbench.archive(entry), true);
  assert.deepEqual(workbench.selection, { kind: "new" });
  assert.equal(workbench.recentChats.length, 0);
  assert.ok(account.closed.includes(sid(1)));
  workbench.dispose();
});

test("restart asks the Mac once and says Restarting until the agent is ready again", async () => {
  const { workbench, account } = await workbenchWith();
  workbench.selectChat(hostId, sid(1));
  await tick();
  await Promise.all([workbench.restart(sid(1)), workbench.restart(sid(1))]);
  // A listing from before the restart took effect still says ready: that is not the restart done.
  account.events.sessions?.(hostId, [clientSession(1, { status: "ready" })]);
  assert.equal(workbench.chat(sid(1)).restarting, true, "ready from before the restart does not end it");
  assert.equal(account.commands.filter(call => call.method === "axo.remote.session.restart").length, 1);
  const chat = workbench.chat(sid(1));
  assert.equal(chat.restarting, true);
  account.events.sessions?.(hostId, [clientSession(1, { status: "starting" })]);
  assert.equal(chat.restarting, true, "starting is not ready");
  account.events.sessions?.(hostId, [clientSession(1, { status: "ready" })]);
  assert.equal(chat.restarting, false);

  account.failNext = Object.assign(new Error("Host offline"), { code: -32005 });
  await workbench.restart(sid(1));
  assert.equal(chat.restarting, false);
  assert.match(workbench.failure ?? "", /Could not restart/);
  workbench.dispose();
});

test("what Pi runs comes with the chat's listing; its models and commands are read when their menus open", async () => {
  const account = new FakeAccount();
  account.hello.sessions = [clientSession(1, { metadata: { ...clientSession(1).metadata, pi: { model: opus, thinkingLevel: "high" } } })];
  account.answers.set("axo.remote.session.models", { models });
  account.answers.set("axo.remote.session.commands", { commands });
  const { workbench } = await workbenchWith(account);
  workbench.selectChat(hostId, sid(1));
  const session = workbench.selectedSession!;
  assert.equal(runtimeLabel(session.pi), "Opus 4.1 · High");
  assert.equal(runtimeLabel({ model: opus, thinkingLevel: "off" }), "Opus 4.1");
  assert.equal(runtimeLabel(undefined), null, "nothing shows until Pi has said");

  await workbench.loadModels(sid(1));
  const read = workbench.chat(sid(1)).models;
  assert.equal(read?.kind, "loaded");
  const items = read?.kind === "loaded" ? read.items : [];
  assert.deepEqual(modelsByProvider(items).map(group => [group.provider, group.models.map(model => model.id)]),
    [["anthropic", ["claude-opus-4-1", "claude-haiku"]], ["openai", ["gpt-5"]]]);
  assert.deepEqual(levelsOf(items, session.pi), ["off", "low", "medium", "high"]);

  assert.equal(await workbench.setModel(sid(1), { model: { provider: "openai", id: "gpt-5" } }), true);
  assert.deepEqual(account.commands.at(-1), { method: "axo.remote.session.model.set", params: { target: { hostId, hostGeneration }, sessionId: sid(1), model: { provider: "openai", id: "gpt-5" } } });
  account.failNext = Object.assign(new Error("no credentials"), { code: -32007 });
  assert.equal(await workbench.setModel(sid(1), { thinkingLevel: "low" }), false);
  assert.match(workbench.failure ?? "", /not signed in/);

  await workbench.loadCommands(sid(1));
  assert.equal(workbench.chat(sid(1)).commands?.kind, "loaded");
  account.failNext = new Error("Pi is not running");
  await workbench.loadCommands(sid(1));
  assert.deepEqual(workbench.chat(sid(1)).commands, { kind: "failed", message: "Pi is not running" });
  workbench.dispose();
});

test("the / list opens only while a command is being named, and narrows as it is typed", () => {
  assert.equal(slashQuery("/"), "");
  assert.equal(slashQuery("/rev"), "rev");
  assert.equal(slashQuery("/review the diff"), null, "arguments close it");
  assert.equal(slashQuery("see /review"), null, "only at the start");
  assert.deepEqual(matchingCommands(commands, "").map(command => command.name), ["review", "axo-share", "hivemind"]);
  assert.deepEqual(matchingCommands(commands, "sh").map(command => command.name), ["axo-share"]);
  assert.deepEqual(matchingCommands(commands, "memory").map(command => command.name), ["hivemind"], "a description matches last");
  assert.deepEqual(matchingCommands(commands, "zzz"), []);
  const many = Array.from({ length: 60 }, (_, index) => ({ ...commands[0]!, name: `command-${index}` }));
  assert.equal(matchingCommands(many, "").length, 60, "the menu scrolls instead of silently discarding commands");
  assert.equal(withCommand(commands[0]!), "/review ");
});

test("a stop names what this tab saw of the run: its newest record however long the run, and its own messages before any record", async () => {
  const account = new FakeAccount();
  account.answers.set("axo.remote.session.stop", { stopped: true });
  // A long run: the newest page holds tool records only, no user message.
  account.records.set(sid(1), Array.from({ length: 60 }, (_, index) => said(index + 1, "assistant", `step ${index + 1}`)));
  const { workbench } = await workbenchWith(account);
  workbench.selectChat(hostId, sid(1));
  await tick();
  account.events.sessions?.(hostId, [clientSession(1, { status: "working" })]);
  assert.equal(workbench.chat(sid(1)).transcript?.lastUserEntry, null);
  await workbench.stop(sid(1));
  const stops = () => account.commands.filter(call => call.method === "axo.remote.session.stop").map(call => call.params);
  assert.deepEqual(stops().map(({ turnId, seen, commandIds }) => ({ turnId, seen, commandIds })), [{ turnId: undefined, seen: "e60", commandIds: undefined }]);
  assert.equal(workbench.chat(sid(1)).stopping, true, "stopping until Pi says it is idle");
  account.events.sessions?.(hostId, [clientSession(1, { status: "ready" })]);

  // A message from here, then at once the stop: none of the new run's records are here yet.
  workbench.setDraft("go");
  await workbench.send();
  account.events.sessions?.(hostId, [clientSession(1, { status: "working" })]);
  await workbench.stop(sid(1));
  assert.deepEqual(stops().at(-1)!.commandIds, ["pending-1"]);
  workbench.dispose();
});

test("a stop that stopped nothing ends at once, so the next tap tries again", async () => {
  const account = new FakeAccount();
  account.answers.set("axo.remote.session.stop", { stopped: false });
  account.records.set(sid(1), [said(1, "user", "go")]);
  const { workbench } = await workbenchWith(account);
  workbench.selectChat(hostId, sid(1));
  await tick();
  account.events.sessions?.(hostId, [clientSession(1, { status: "working" })]);
  await workbench.stop(sid(1));
  assert.equal(workbench.chat(sid(1)).stopping, false);
  await workbench.stop(sid(1));
  assert.equal(account.commands.filter(call => call.method === "axo.remote.session.stop").length, 2);

  // A Mac from before `seen` and commandIds refuses them: the stop goes again with the turn alone.
  account.failNext = Object.assign(new Error("Invalid params"), { code: -32602 });
  await workbench.stop(sid(1));
  const stops = account.commands.filter(call => call.method === "axo.remote.session.stop").map(call => call.params);
  assert.deepEqual(stops.slice(-2).map(params => Object.keys(params).sort()), [["seen", "sessionId", "target", "turnId"], ["sessionId", "target", "turnId"]]);
  assert.equal(workbench.failure, null);
  workbench.dispose();
});

// MARK: - Where the person's messages show

/** The conversation as the screen lists it: messages by their words, waiting ones marked. */
function rowsOf(workbench: ChatWorkbench, sessionId: string): string[] {
  const chat = workbench.chat(sessionId);
  return conversationRows(chat.transcript?.messages ?? [], chat.waiting)
    .map(row => row.kind === "message" ? `${row.message.role}: ${row.message.text}` : `waiting(${row.prompt.state}): ${row.prompt.text}`);
}

test("sent while idle: one copy, shown last until the log has it, then in its place before its reply", async () => {
  const account = new FakeAccount();
  account.records.set(sid(1), [said(1, "user", "hi"), said(2, "assistant", "hello")]);
  const { workbench } = await workbenchWith(account);
  workbench.selectChat(hostId, sid(1));
  await tick();
  workbench.setDraft("fix it");
  await workbench.send();
  assert.deepEqual(rowsOf(workbench, sid(1)), ["user: hi", "assistant: hello", "waiting(sent): fix it"]);
  account.push(sid(1), [receipt(3, "pending-1"), said(4, "user", "fix it"), said(5, "assistant", "on it")]);
  assert.deepEqual(rowsOf(workbench, sid(1)), ["user: hi", "assistant: hello", "user: fix it", "assistant: on it"]);
  workbench.dispose();
});

test("follow-ups belong to the open Session and only Axo drains them when it becomes ready", async () => {
  const { workbench: wb, account } = await workbenchWith();
  const scope = { hostId, sessionId: sid(1) };
  account.events.sessions?.(hostId, [clientSession(1, { status: "working" }), clientSession(2)]);
  wb.selectChat(hostId, sid(1));
  await tick();
  for (const message of ["one", "two", "three"]) {
    wb.setDraft(message);
    assert.equal((await wb.send("followUp")).kind, "sent");
  }
  assert.equal(wb.chat(sid(1)).pending.length, 0);
  assert.equal(wb.chat(sid(1)).feed.items.length, 0);
  await wb.changeFollowUp(wb.followUps[1]!, "delete");
  await wb.moveFollowUp(wb.followUps[1]!, wb.followUps[0]!.id);
  assert.deepEqual(wb.followUps.map(item => item.text), ["three", "one"]);
  assert.deepEqual(account.queueRequests.filter(r => r.op !== "list").map(r => r.op),
    ["enqueue", "enqueue", "enqueue", "delete", "move"]);
  account.events.sessions?.(hostId, [clientSession(1, { status: "ready" })]);
  await tick();
  assert.deepEqual(wb.followUps.map(item => item.text), ["three", "one"]);

  // Another device changes the first queue while the browser is looking at another chat.
  wb.selectChat(hostId, sid(2));
  await tick();
  wb.setDraft("keep this");
  const current = account.applyQueue({ ...scope, op: "list" });
  account.applyQueue({ ...scope, revision: current.revision, op: "delete", id: current.items[0]!.id });
  assert.equal(wb.followUps.length, 0);
  wb.selectChat(hostId, sid(1));
  await tick();
  assert.deepEqual(wb.followUps.map(item => item.text), ["one"], "reopening fetches the current server snapshot");
  wb.selectChat(hostId, sid(2));
  await tick();
  assert.deepEqual(account.commands, []);
  assert.equal(wb.draft(), "keep this");
  wb.dispose();
});

test("editing and steering a queued skill preserves uploads, one command ID and an unrelated draft", async () => {
  const file = { asset: hash, name: "trace.png", mimeType: "image/png" as const, size: 3 };
  const { workbench: wb, account } = await workbenchWith(new FakeAccount(), 60_000, async () => file);
  account.answers.set("axo.remote.session.commands", { commands: [{ name: "mcpfs", description: "", source: "skill" }] });
  wb.selectChat(hostId, sid(1));
  account.events.sessions?.(hostId, [clientSession(1, { status: "working" })]);
  wb.attach([{ file: new Blob(["png"], { type: "image/png" }), name: file.name }]);
  await tick();
  wb.setDraft("check $mcpfs");
  wb.chooseSkill("mcpfs");
  await wb.send("followUp");
  assert.deepEqual(wb.attachments(), []);
  wb.setDraft("in progress");
  await wb.changeFollowUp(wb.followUps[0]!, "edit");
  await wb.changeFollowUp(wb.followUps[0]!, "save", "🙂".repeat(4_001));
  assert.equal(wb.followUps[0]?.editing, true);
  await wb.changeFollowUp(wb.followUps[0]!, "save", "$mcpfs check trace");
  const queued = wb.followUps[0]!;
  assert.equal(queued.skill, "mcpfs");
  assert.equal(queued.text, "$mcpfs check trace");
  assert.deepEqual(queued.attachments, [file]);
  await wb.steerFollowUp(queued);
  assert.equal(wb.draft(), "in progress");
  const changes = account.queueRequests.filter(r => r.op !== "list");
  assert.equal(changes[0]!.op, "enqueue");
  assert.equal(changes.at(-1)!.op, "steer");
  assert.ok(changes.every(r => r.id === queued.id), "steering refers to the original queue item");
  assert.deepEqual(wb.followUps.map(r => [r.state, r.delivery]), [["sending", "steer"]]);
  assert.equal(account.commands.some(c => c.method === "axo.remote.session.prompt"), false);
  wb.dispose();
});

test("a stale queue action refreshes without replay, and a later notification pulls the next revision", async () => {
  const { workbench: wb, account } = await workbenchWith();
  const scope = { hostId, sessionId: sid(1) };
  wb.selectChat(hostId, sid(1));
  await tick();
  account.events.sessions?.(hostId, [clientSession(1, { status: "working" })]);
  wb.setDraft("check first");
  await wb.send("followUp");
  const stale = wb.followUps[0]!;
  wb.setDraft("unrelated draft");
  // The phone saved an edit before this tab received the notification.
  const { revision } = account.applyQueue({ ...scope, op: "list" });
  const editing = account.applyQueue({ ...scope, revision, id: stale.id, op: "edit" });
  const saved = account.applyQueue({ ...scope, revision: editing.revision, id: stale.id, op: "save", text: "from phone" });
  await wb.changeFollowUp(stale, "delete");
  await tick();
  assert.deepEqual(account.queueRequests.filter(r => r.op === "delete"), [{ ...scope, revision, op: "delete", id: stale.id }]);
  assert.deepEqual(wb.followUps.map(item => item.text), ["from phone"]);
  assert.ok(wb.failure);
  const removed = account.applyQueue({ ...scope, revision: saved.revision, id: stale.id, op: "delete" });
  account.events.queueChanged?.(hostId, sid(1), removed.revision);
  await tick();
  assert.equal(wb.followUps.length, 0);
  assert.equal(wb.draft(), "unrelated draft");
  assert.deepEqual(account.commands, []);
  wb.dispose();
});

test("an enqueue failure keeps the draft and never falls back to a direct prompt or automatic retry", async () => {
  const { workbench: wb, account } = await workbenchWith();
  wb.selectChat(hostId, sid(1));
  await tick();
  account.events.sessions?.(hostId, [clientSession(1, { status: "working" })]);
  account.queueFailure = new AxoRpcError("Host offline", -32005);
  wb.setDraft("hold this message");
  assert.equal((await wb.send("followUp")).kind, "failed");
  assert.ok(wb.failure);
  account.queueFailure = null;
  account.events.sessions?.(hostId, [clientSession(1, { status: "ready" })]);
  await tick();
  assert.equal(wb.draft(), "hold this message");
  assert.equal(wb.followUps.length, 0);
  assert.equal(account.queueRequests.filter(r => r.op === "enqueue").length, 1);
  assert.deepEqual(account.commands, []);
  wb.dispose();
});

test("a lost enqueue reply is reconciled by id without duplicating the draft", async () => {
  const { workbench: wb, account } = await workbenchWith();
  wb.selectChat(hostId, sid(1));
  await tick();
  const queue = account.queue.bind(account);
  account.queue = async request => {
    const snapshot = await queue(request);
    if (request.op === "enqueue") throw new AxoRpcError("Unknown outcome", -32004);
    return snapshot;
  };
  wb.setDraft("one");
  assert.equal((await wb.send("followUp")).kind, "sent");
  assert.equal(wb.draft(), "");
  assert.deepEqual(wb.followUps.map(item => item.text), ["one"]);
  assert.equal(account.queueRequests.filter(r => r.op === "enqueue").length, 1);
  assert.deepEqual(account.commands, []);
  wb.dispose();
});

test("a late enqueue reply cannot resurrect a removed message or clear the next draft", async () => {
  const { workbench: wb, account } = await workbenchWith();
  const scope = { hostId, sessionId: sid(1) };
  wb.selectChat(hostId, sid(1));
  await tick();
  const queue = account.queue.bind(account);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  account.queue = async request => {
    const snapshot = await queue(request);
    if (request.op === "enqueue") await gate;
    return snapshot;
  };
  wb.setDraft("one");
  const sent = wb.send("followUp");
  await tick();
  wb.setDraft("two");
  const accepted = account.applyQueue({ ...scope, op: "list" });
  const removed = account.applyQueue({ ...scope, op: "delete", id: accepted.items[0]!.id, revision: accepted.revision });
  account.events.queueChanged?.(hostId, sid(1), removed.revision);
  await tick();
  release();
  assert.equal((await sent).kind, "sent");
  assert.deepEqual(wb.followUps, []);
  assert.equal(wb.draft(), "two");
  assert.deepEqual(account.commands, []);
  wb.dispose();
});

test("while a run streams, the host queue preserves receipt order outside the transcript", async () => {
  const account = new FakeAccount();
  account.records.set(sid(1), [said(1, "user", "go")]);
  const { workbench } = await workbenchWith(account);
  workbench.selectChat(hostId, sid(1));
  await tick();
  account.events.sessions?.(hostId, [clientSession(1, { status: "working" })]);
  account.events.progress?.(sid(1), "message", { message: { role: "assistant", timestamp: 10, content: [{ type: "text", text: "step one" }] } });
  workbench.setDraft("use bun");
  await workbench.send("steer");
  // A follow-up from the phone precedes the local steer in the host log.
  account.push(sid(1), [queued(2, "phone-1", "and the tests"), queued(3, "pending-1", "use bun", "steer")]);
  assert.deepEqual(rowsOf(workbench, sid(1)), ["user: go", "waiting(queued): and the tests", "waiting(queued): use bun"]);
  // The reply they were sent under is recorded, and the run goes on: many more replies.
  account.push(sid(1), [said(4, "assistant", "step one", { timestamp: 10 }), said(5, "assistant", "step two"), said(6, "assistant", "step three")]);
  assert.deepEqual(rowsOf(workbench, sid(1)), [
    "user: go", "assistant: step one", "assistant: step two", "assistant: step three", "waiting(queued): and the tests", "waiting(queued): use bun",
  ], "unconsumed prompts stay at the end until their receipts");
  assert.equal(workbench.chat(sid(1)).feed.items.some(row => row.id.startsWith("pending:")), false);
  const labels = workbench.chat(sid(1)).waiting.map(prompt => pendingLabel(prompt));
  assert.deepEqual(labels, ["Queued · answered after the current reply", "Steering · read at the agent's next step"]);
  // The steer joins the run at a turn's end; the follow-up starts the next run. Each shows once, before its replies.
  account.push(sid(1), [receipt(7, "pending-1"), said(8, "user", "use bun"), said(9, "assistant", "using bun")]);
  account.push(sid(1), [receipt(10, "phone-1"), said(11, "user", "and the tests"), said(12, "assistant", "tests pass")]);
  assert.deepEqual(rowsOf(workbench, sid(1)), [
    "user: go", "assistant: step one", "assistant: step two", "assistant: step three",
    "user: use bun", "assistant: using bun", "user: and the tests", "assistant: tests pass",
  ]);
  workbench.dispose();
});

test("reloaded mid-run, a queued message shows once at the bottom from the log alone", async () => {
  const account = new FakeAccount();
  account.records.set(sid(1), [said(1, "user", "go"), queued(2, "c0ffee00-0000-4000-8000-000000000001", "and the tests"), said(3, "assistant", "step one"), said(4, "assistant", "step two")]);
  const { workbench } = await workbenchWith(account);
  workbench.selectChat(hostId, sid(1));
  await tick();
  assert.deepEqual(rowsOf(workbench, sid(1)), ["user: go", "assistant: step one", "assistant: step two", "waiting(queued): and the tests"]);
  workbench.dispose();
});

test("records that come twice, as after a reconnect, show the message once", async () => {
  const account = new FakeAccount();
  account.records.set(sid(1), [said(1, "user", "go")]);
  const { workbench } = await workbenchWith(account);
  workbench.selectChat(hostId, sid(1));
  await tick();
  workbench.setDraft("again");
  await workbench.send();
  const batch = [receipt(2, "pending-1"), said(3, "user", "again"), said(4, "assistant", "done")];
  account.push(sid(1), batch);
  account.events.records?.(sid(1), 1, batch);
  await workbench.openChat(sid(1));
  assert.deepEqual(rowsOf(workbench, sid(1)), ["user: go", "user: again", "assistant: done"]);
  workbench.dispose();
});

test("a command sent from here, which writes no user message, is not left waiting at the end", async () => {
  const account = new FakeAccount();
  account.records.set(sid(1), [said(1, "user", "go"), said(2, "assistant", "done")]);
  const { workbench } = await workbenchWith(account);
  workbench.selectChat(hostId, sid(1));
  await tick();
  workbench.setDraft("/axo-share");
  await workbench.send();
  account.push(sid(1), [receipt(3, "pending-1")]);
  account.push(sid(1), [said(4, "assistant", "Shared at https://axo.leostera.dev/s/abc")]);
  assert.deepEqual(rowsOf(workbench, sid(1)), ["user: go", "assistant: done", "assistant: Shared at https://axo.leostera.dev/s/abc"]);
  workbench.dispose();
});

test("Send interrupts by default, Steer reaches the host and Follow up uses Axo even when the last status is ready", async () => {
  const { workbench, account } = await workbenchWith();
  workbench.selectChat(hostId, sid(1));
  await tick();
  for (const [text, delivery] of [["now", undefined], ["at its next step", "steer"], ["after", "followUp"]] as const) {
    workbench.setDraft(text);
    await (delivery ? workbench.send(delivery) : workbench.send());
  }
  const prompts = account.commands.filter(call => call.method === "axo.remote.session.prompt");
  assert.deepEqual(prompts.map(call => [call.params.text, call.params.delivery]), [
    ["now", "interrupt"], ["at its next step", "steer"],
  ]);
  assert.deepEqual(workbench.followUps.map(item => item.text), ["after"]);
  workbench.toggleQueuing();
  await workbench.changeFollowUp(workbench.followUps[0]!, "edit");
  assert.equal(workbench.defaultDelivery, "followUp", "a held queue takes precedence over ready");
  // In the log while the reply stops: it says so.
  account.push(sid(1), [queued(1, "pending-1", "now", "interrupt")]);
  assert.equal(pendingLabel(workbench.chat(sid(1)).waiting[0]!), "Interrupting · answered next");
  workbench.dispose();
});

test("a Mac from before interrupts gets the message as a follow-up, at once, with the same commandId", async () => {
  const { workbench, account } = await workbenchWith();
  workbench.selectChat(hostId, sid(1));
  await tick();
  workbench.setDraft("now");
  account.failNext = Object.assign(new Error("Invalid params"), { code: -32602 });
  assert.deepEqual(await workbench.send(), { kind: "sent" });
  const prompts = account.commands.filter(call => call.method === "axo.remote.session.prompt");
  assert.deepEqual(prompts.map(call => [call.params.commandId, call.params.delivery]), [["pending-1", "interrupt"], ["pending-1", undefined]]);
  assert.equal(workbench.failure, null);
  workbench.dispose();
});

// MARK: - The conversation's rows (RFD0040)

/** A feed on screen, its clock stepped by hand. */
function feedOf(transcript: ChatTranscript): ConversationFeed {
  const feed = new ConversationFeed(false);
  feed.update(transcript, []);
  feed.opened();
  return feed;
}
const ids = (feed: ConversationFeed) => feed.items.map(item => item.row.kind === "message" ? item.row.message.text : item.id);
/** Steps the clock until every reply being let out is all out. */
function letOut(feed: ConversationFeed): void {
  for (let i = 0; i < 1000 && feed.items.some(item => item.row.kind === "message" && item.row.reveal); i++) feed.tick(32);
}

test("a feed keeps each row it made: new ones go on the end, an older page on top", () => {
  const transcript = transcriptOf([said(3, "user", "three"), said(4, "user", "four")]);
  const feed = feedOf(transcript);
  const [three, four] = feed.items;
  transcript.append([said(5, "user", "five")]);
  feed.update(transcript, []);
  transcript.prepend([said(1, "user", "one"), said(2, "user", "two")]);
  feed.update(transcript, []);
  assert.deepEqual(ids(feed), ["one", "two", "three", "four", "five"]);
  assert.equal(feed.items[2], three);
  assert.equal(feed.items[3], four);
});

test("a feed tells the list only when a row comes or goes, and a row only when it changes", () => {
  const transcript = transcriptOf([said(1, "user", "hi")]);
  const feed = feedOf(transcript);
  let list = 0;
  feed.subscribe(() => { list += 1; });
  const first = feed.items[0]!;
  let row = 0;
  first.subscribe(() => { row += 1; });
  // The transcript makes its messages again on every change; the same message keeps its row.
  transcript.progress("message", { message: { role: "assistant", timestamp: 9, content: [{ type: "text", text: "Hel" }] } });
  feed.update(transcript, []);
  assert.equal(list, 1);
  transcript.progress("message", { message: { role: "assistant", timestamp: 9, content: [{ type: "text", text: "Hello there" }] } });
  feed.update(transcript, []);
  assert.equal(list, 1, "a reply growing is not a row added");
  assert.equal(row, 0, "the row above it does not change");
});

test("a reply is let out by the feed's clock, with no view, and what follows it comes after", () => {
  const transcript = transcriptOf([said(1, "user", "hi")]);
  const feed = feedOf(transcript);
  transcript.append([said(2, "assistant", "One two three four five six seven eight nine ten", { timestamp: 7 }), said(3, "user", "next")]);
  feed.update(transcript, []);
  assert.deepEqual(ids(feed), ["hi", "One two three four five six seven eight nine ten"], "what follows waits for the reply");
  assert.ok((feed.items[1]!.revealed ?? 0) < 10);
  letOut(feed);
  assert.deepEqual(ids(feed), ["hi", "One two three four five six seven eight nine ten", "next"]);
  assert.equal(feed.items[1]!.revealed, null, "all out, it shows whole");
});

test("Jump fast-forwards 200 messages, queued prompts and later catch-up without one clock tick", () => {
  const transcript = transcriptOf([said(1, "user", "start")]);
  const feed = feedOf(transcript);
  const first = feed.items[0];
  const backlog = Array.from({ length: 200 }, (_, i) => said(i + 2, "assistant", `Reply ${i}: ${"a long reply ".repeat(80)}`, { timestamp: i + 2 }));
  transcript.append(backlog);
  const waiting: WaitingPrompt[] = [{ id: "waiting", text: "next task", files: [], delivery: "followUp", state: "queued", mine: true }];
  feed.update(transcript, waiting);
  assert.equal(feed.hasRevealBacklog, true);
  assert.ok(feed.items.length < 202);
  feed.fastForward();
  assert.equal(feed.items.length, 202);
  assert.equal(feed.items[0], first, "keep existing row identity");
  assert.equal(feed.items.at(-1)?.id, "pending:waiting");
  assert.equal(feed.hasRevealBacklog, false);
  const instant = () => assert.ok(feed.items.every(item => item.row.kind !== "message" || (!item.row.enter && !item.row.reveal && item.revealed === null)));
  instant();
  transcript.append([said(202, "assistant", "A later catch-up batch", { timestamp: 202 })]);
  feed.update(transcript, waiting);
  transcript.progress("message", { message: { role: "assistant", timestamp: 203, content: [{ type: "text", text: "Still streaming, already fully visible" }] } });
  feed.update(transcript, waiting);
  instant();
  assert.ok(ids(feed).includes("Still streaming, already fully visible"));
  feed.closed();
  feed.opened();
  transcript.append([said(204, "assistant", "A new visit uses the normal live presentation again", { timestamp: 204 })]);
  feed.update(transcript, []);
  assert.equal(feed.hasRevealBacklog, true);
  feed.dispose();
});

test("Jump fetches unseen records and an older open cannot overwrite its snapshot", async () => {
  const account = new FakeAccount();
  account.records.set(sid(1), [said(1, "user", "start")]);
  const { workbench } = await workbenchWith(account);
  workbench.selectChat(hostId, sid(1));
  await tick();
  const open = account.open.bind(account);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let held = false;
  let epoch = 1;
  account.open = async request => {
    const result = { ...await open(request), epoch };
    if (!held) { held = true; await gate; }
    return result;
  };
  const olderOpen = workbench.openChat(sid(1));
  await tick();
  epoch = 2;
  account.records.set(sid(1), [said(1, "user", "start"), said(2, "assistant", "Fetched newest reply", { timestamp: 2 })]);
  await workbench.jumpToLatest(sid(1));
  assert.ok(ids(workbench.chat(sid(1)).feed).includes("Fetched newest reply"));
  release();
  await olderOpen;
  assert.equal(workbench.chat(sid(1)).epoch, 2, "a late response cannot roll back the new epoch");
  assert.ok(ids(workbench.chat(sid(1)).feed).includes("Fetched newest reply"));
  assert.equal(workbench.chat(sid(1)).feed.hasRevealBacklog, false);
  assert.equal(account.commands.length, 0, "Jump is a read, never a prompt or Stop");
  workbench.dispose();
});

test("off screen nothing waits: a reveal under way shows whole, and what arrives just shows", () => {
  const transcript = transcriptOf([said(1, "user", "hi")]);
  const feed = feedOf(transcript);
  transcript.append([said(2, "assistant", "A reply with a good many words in it", { timestamp: 7 })]);
  feed.update(transcript, []);
  assert.ok(feed.items[1]!.row.kind === "message" && feed.items[1]!.row.reveal);
  feed.closed();
  assert.ok(feed.items[1]!.row.kind === "message" && !feed.items[1]!.row.reveal);
  transcript.append([said(3, "assistant", "Another reply", { timestamp: 8 }), said(4, "user", "next")]);
  feed.update(transcript, []);
  assert.deepEqual(ids(feed), ["hi", "A reply with a good many words in it", "Another reply", "next"]);
  // Back on screen, what it holds is history.
  feed.opened();
  assert.ok(feed.items.every(item => item.row.kind === "message" && !item.row.reveal && !item.row.enter));
});

test("history refresh and a single reconnect record appear whole, while the next incoming reply animates", () => {
  const transcript = transcriptOf([said(1, "user", "history")]);
  const feed = feedOf(transcript);
  transcript.append([said(2, "assistant", "One historical reply that must never be replayed", { timestamp: 7 }), said(3, "user", "already ahead")]);
  feed.restoreHistory(transcript, []);
  assert.deepEqual(ids(feed), ["history", "One historical reply that must never be replayed", "already ahead"]);
  assert.ok(feed.items.every(item => item.row.kind === "message" && !item.row.reveal && !item.row.enter && item.revealed === null));
  feed.update(transcript, []); // An unrelated render must not reclassify history as incoming.
  assert.ok(feed.items.every(item => item.row.kind === "message" && !item.row.reveal));
  transcript.append([said(4, "assistant", "A newly incoming reply with several words", { timestamp: 8 })]);
  feed.update(transcript, []);
  assert.ok(feed.items.at(-1)!.row.kind === "message" && feed.items.at(-1)!.row.reveal?.fade);
});

test("a live snapshot appears whole and subsequent growth never re-fades its historical prefix", () => {
  const transcript = transcriptOf([said(1, "user", "hi")]);
  const snapshot = (text: string) => ({ message: { role: "assistant", timestamp: 7, content: [{ type: "text", text }] } });
  const prefix = "Words already written before opening this chat";
  transcript.progress("message", snapshot(prefix));
  const feed = feedOf(transcript);
  assert.equal(feed.items.at(-1)!.row.kind === "message" && feed.items.at(-1)!.row.reveal, null);
  transcript.progress("message", snapshot(prefix + " and newly arriving words"));
  feed.update(transcript, []);
  const item = feed.items.at(-1)!;
  assert.equal(item.revealed, prefix.length);
  assert.ok(item.row.kind === "message" && item.row.reveal && !item.row.reveal.fade);
  feed.tick(32);
  assert.ok(item.revealed! > prefix.length);
});

test("entry animation expires so remounting a past tool cannot replay it", () => {
  const transcript = transcriptOf([said(1, "user", "hi")]);
  const feed = feedOf(transcript);
  transcript.append([said(2, "assistant", [{ type: "toolCall", id: "t", name: "read", arguments: { path: "x" } }])]);
  feed.update(transcript, []);
  const item = feed.items.at(-1)!;
  assert.ok(item.row.kind === "message" && item.row.enter);
  feed.tick(400);
  assert.ok(item.row.kind === "message" && !item.row.enter);
});

test("the workbench treats initial windows, single-record reconnect and pagination as history", async () => {
  const { workbench, account } = await workbenchWith();
  const records = Array.from({ length: 60 }, (_, i) => said(i + 1, i % 2 ? "assistant" : "user", `history ${i + 1}`, { timestamp: i + 1 }));
  account.records.set(sid(1), records);
  workbench.selectChat(hostId, sid(1));
  await tick();
  const feed = workbench.chat(sid(1)).feed;
  const staticHistory = () => assert.ok(feed.items.every(item => item.row.kind === "message" && !item.row.reveal && !item.row.enter && item.revealed === null));
  staticHistory();
  account.records.set(sid(1), [...records, said(61, "assistant", "single missed reply", { timestamp: 61 })]);
  await workbench.openChat(sid(1));
  assert.equal(ids(feed).at(-1), "single missed reply");
  staticHistory();
  await workbench.loadOlderHistory(sid(1));
  assert.equal(feed.items.length, 61);
  staticHistory();
  account.push(sid(1), [said(62, "assistant", "a real new incoming reply with several words", { timestamp: 62 })]);
  assert.ok(feed.items.at(-1)!.row.kind === "message" && feed.items.at(-1)!.row.reveal);
  workbench.dispose();
});

test("a cut starts the rows again", () => {
  const transcript = transcriptOf([said(1, "user", "one"), said(2, "user", "two")]);
  const feed = feedOf(transcript);
  const one = feed.items[0];
  transcript.cut(1);
  feed.update(transcript, []);
  assert.deepEqual(ids(feed), ["one"]);
  assert.notEqual(feed.items[0], one);
});

test("a waiting message is a row, and only a tool's row asks whether Pi works", () => {
  const transcript = transcriptOf([said(1, "user", "hi")]);
  const feed = feedOf(transcript);
  const prompt = { id: "c1", text: "later", files: [], delivery: "followUp" as const, state: "sending" as const, mine: true };
  feed.update(transcript, [prompt]);
  assert.deepEqual(ids(feed), ["hi", "pending:c1"]);
  const hi = feed.items[0]!;
  let changed = 0;
  hi.subscribe(() => { changed += 1; });
  transcript.working = true;
  feed.update(transcript, [prompt]);
  assert.equal(changed, 0);
});

test("the feed moves waiting rows behind new output without recreating historical or queue rows", () => {
  const transcript = transcriptOf([said(1, "user", "go")]);
  const feed = feedOf(transcript);
  const waiting = [
    { id: "c1", text: "first", files: [], delivery: "followUp" as const, state: "queued" as const, mine: true },
    { id: "c2", text: "second", files: [], delivery: "steer" as const, state: "queued" as const, mine: false },
  ];
  feed.update(transcript, waiting);
  const original = feed.items[0];
  const queue = feed.items.slice(-2);
  for (let step = 2; step <= 5; step++) {
    transcript.append([said(step, "assistant", "step " + step)]);
    feed.update(transcript, waiting);
    for (let tick = 0; tick < 20; tick++) {
      assert.equal(feed.items.at(-2), queue[0]);
      assert.equal(feed.items.at(-1), queue[1]);
      assert.equal(feed.items[0], original);
      assert.equal(new Set(feed.items.map(item => item.id)).size, feed.items.length);
      feed.tick(100);
    }
  }
  assert.deepEqual(ids(feed), ["go", "step 2", "step 3", "step 4", "step 5", "pending:c1", "pending:c2"]);
  transcript.append([receipt(6, "c1"), said(7, "user", "first"), said(8, "assistant", "answer")]);
  feed.update(transcript, waiting.slice(1));
  letOut(feed);
  assert.deepEqual(ids(feed), ["go", "step 2", "step 3", "step 4", "step 5", "first", "answer", "pending:c2"]);
  feed.restoreHistory(transcript, waiting.slice(1));
  assert.equal(ids(feed).at(-1), "pending:c2");
  feed.dispose();
});

test("a consumed queue bubble disappears when its user row shows, even with more reveal backlog", () => {
  const transcript = transcriptOf([said(1, "user", "go")]);
  const feed = feedOf(transcript);
  const prompt = { id: "c1", text: "next task", files: [], delivery: "followUp" as const, state: "queued" as const, mine: true };
  feed.update(transcript, [prompt]);
  transcript.append([
    said(2, "assistant", "Current reply " + "before ".repeat(100)),
    receipt(3, "c1"), said(4, "user", "next task"),
    said(5, "assistant", "The next task " + "after ".repeat(100)),
    said(6, "assistant", "Still more output"),
  ]);
  feed.update(transcript, []);
  assert.ok(ids(feed).includes("pending:c1"), "keep the placeholder while its real user row is held back");
  let sawUserWithBacklog = false;
  for (let tick = 0; tick < 1_000; tick++) {
    feed.tick(32);
    const rows = ids(feed);
    if (rows.includes("next task")) {
      assert.ok(!rows.includes("pending:c1"), "never show both a queued bubble and its actual user row");
      if (!rows.includes("Still more output")) sawUserWithBacklog = true;
    }
  }
  assert.ok(sawUserWithBacklog);
  assert.equal(transcript.delivered.get("c1"), "e4");
  feed.dispose();
});

test("a waiting question can return after the relay dismisses it during a disconnect", async () => {
  const account = new FakeAccount();
  const { workbench } = await workbenchWith(account);
  const question = { id: "6c4e2f0a-1b2c-4d3e-8f9a-0b1c2d3e4f71", sessionId: sid(1),
    kind: "confirm" as const, message: "Continue?", createdAt: Date.now(), expiresAt: 253_402_300_799_999 };
  account.events.elicitationRequested?.(hostId, question);
  account.events.elicitationResolved?.(hostId, { id: question.id, sessionId: sid(1), action: "cancel" });
  assert.equal(workbench.questions().length, 0);
  account.events.elicitationRequested?.(hostId, question);
  assert.equal(workbench.questions().length, 1);
  account.events.elicitationResolved?.(hostId, { id: question.id, sessionId: sid(1), action: "accept" });
  account.events.elicitationRequested?.(hostId, question);
  assert.equal(workbench.questions().length, 0);
  workbench.dispose();
});

test("Yes followed by Send waits for the answer and queues behind the approved run", async () => {
  const account = new FakeAccount();
  let release!: () => void;
  account.resolveGate = new Promise<void>(resolve => { release = resolve; });
  const { workbench } = await workbenchWith(account);
  workbench.selectChat(hostId, sid(1));
  await tick();
  const question = { id: "6c4e2f0a-1b2c-4d3e-8f9a-0b1c2d3e4f71", sessionId: sid(1),
    kind: "confirm" as const, message: "Approve?", createdAt: Date.now(), expiresAt: Date.now() + 300_000 };
  account.events.elicitationRequested?.(hostId, question);
  const answer = workbench.answerQuestion(question.id, "accept");
  await tick();
  workbench.setDraft("The recorded words");
  const send = workbench.send();
  await tick();
  assert.equal(account.commands.filter(call => call.method.endsWith("session.prompt")).length, 0);
  assert.equal(account.queueRequests.some(request => request.op === "enqueue"), false);
  account.events.elicitationResolved?.(hostId, { id: question.id, sessionId: sid(1), action: "accept" });
  release();
  await answer;
  assert.equal((await send).kind, "sent");
  assert.deepEqual(workbench.followUps.map(item => item.text), ["The recorded words"]);
  // Another Send while the approved run still works remains a follow-up.
  workbench.setDraft("And the next detail");
  await workbench.send();
  assert.deepEqual(workbench.followUps.map(item => item.text), ["The recorded words", "And the next detail"]);
  assert.equal(account.commands.some(call => call.method.endsWith("session.prompt")), false);
  workbench.dispose();
});

test("a failed Yes leaves Send unsent with its original draft", async () => {
  const account = new FakeAccount();
  let release!: () => void;
  account.resolveGate = new Promise<void>(resolve => { release = resolve; });
  account.resolveFails = new Error("Answer did not reach the Mac");
  const { workbench } = await workbenchWith(account);
  workbench.selectChat(hostId, sid(1));
  await tick();
  const question = { id: "6c4e2f0a-1b2c-4d3e-8f9a-0b1c2d3e4f72", sessionId: sid(1),
    kind: "confirm" as const, message: "Approve?", createdAt: Date.now(), expiresAt: Date.now() + 300_000 };
  account.events.elicitationRequested?.(hostId, question);
  const answer = workbench.answerQuestion(question.id, "accept");
  await tick();
  workbench.setDraft("Keep these words");
  const send = workbench.send();
  await tick();
  release();
  await answer;
  assert.equal((await send).kind, "failed");
  assert.equal(workbench.draft(), "Keep these words");
  assert.equal(account.commands.filter(call => call.method.endsWith("session.prompt")).length, 0);
  workbench.dispose();
});

test("desktop request notifications deduplicate reconnect replay, retract and expire without permission prompts", () => {
  const notices = new ElicitationNotifications();
  const request = { id: "request-a", expiresAt: 10_000 };
  let delivered = 0, closed = 0;
  const show = () => { delivered++; return { close: () => { closed++; } }; };
  notices.update([request], false, show, 1_000);
  assert.equal(delivered, 0);
  notices.update([request], true, show, 1_000);
  notices.update([request], true, show, 1_001);
  assert.equal(delivered, 1);
  notices.update([], true, show, 1_002);
  assert.equal(closed, 1);
  notices.update([request], true, show, 1_003);
  assert.equal(delivered, 1, "a reconnect does not ring the same request again");
  notices.update([request], true, show, 10_001);
  assert.equal(delivered, 1, "expired requests never notify");
  notices.dispose();
  let attempts = 0;
  notices.update([request], true, () => { attempts++; throw new Error("Unavailable"); }, 1_000);
  notices.update([request], true, () => { attempts++; throw new Error("Unavailable"); }, 1_001);
  assert.equal(attempts, 1, "constructor failure cannot create a render/retry storm");
  notices.dispose();
});

// MARK: - Tools (what they were given, and the blocks they make)

test("a tool shows what it was given: a command, a script, an edit's change, a file, or its arguments", () => {
  assert.deepEqual(toolInput("bash", "shell", { command: "ls -la" }), { kind: "command", text: "ls -la" });
  assert.deepEqual(toolInput("codemode", "generic", { code: "return 1;" }), { kind: "code", text: "return 1;" });
  assert.deepEqual(toolInput("edit", "edit", { path: "a.ts", edits: [{ oldText: "a\nb", newText: "c" }] }), { kind: "diff", text: "-a\n-b\n+c" });
  assert.deepEqual(toolInput("write", "edit", { path: "a.ts", content: "x" }), { kind: "text", text: "x" });
  assert.equal(toolInput("read", "file", { path: "a.ts" }), null, "a read says it all in its subtitle");
  assert.deepEqual(toolInput("mcp", "generic", { server: "linear", search: "" }), { kind: "args", text: '{\n  "server": "linear"\n}' });
  const transcript = transcriptOf([said(1, "assistant", [{ type: "toolCall", id: "r", name: "read", arguments: { path: "a.ts", offset: 5, limit: 10 } }])]);
  assert.equal(transcript.messages[0]!.tool!.subtitle, "a.ts · lines 5–14");
});

test("tool labels hide wire names while preserving useful acronyms and MCP server context", () => {
  const labels = {
    hosts_list: "List hosts", projects_list: "List projects", projects_get: "Get project",
    agents_list: "List agents", agents_get: "Check agent", agents_create: "Start agent",
    agents_prompt: "Message agent", agents_history: "Read agent history", agents_update: "Update agent",
    agents_supervise: "Supervise agent", agents_sessions: "List agent sessions",
    sessions_read: "Read session", sessions_search: "Search sessions", elicitation_create: "Ask user",
    apps_tools_search: "Search app tools", apps_tools_call: "Run app tool",
    app_assets_list: "List files", app_assets_get: "Get file",
    app_assets_read: "Read file", app_assets_save: "Save file",
    mcp__axo__app_assets_save: "Save file", "functions.app_assets_read": "Read file",
    mcp__github__list_prs: "GitHub · List PRs", mcp__axo__hosts_list: "List hosts",
    custom_snake_case: "Custom snake case", "functions.agents_get": "Check agent",
    mcp__my_server__get_api_url: "My server · Get API URL",
    constructor: "Constructor", toString: "To string",
  };
  for (const [name, label] of Object.entries(labels)) assert.equal(toolLabel(name), label, name);
  assert.equal(toolSummary("hosts_list", "completed"), "Listed hosts");
  assert.equal(toolSummary("hosts_list", "running"), "Listing hosts…");
  assert.equal(toolSummary("projects_get", "completed"), "Checked project");
  assert.equal(toolSummary("agents_prompt", "completed"), "Messaged agent");
  assert.equal(toolSummary("hosts_list", "failed"), "Failed · List hosts");
  assert.equal(toolSummary("app_assets_save", "completed"), "Saved file");
  assert.equal(toolSummary("app_assets_save", "running"), "Saving file…");
  assert.equal(toolSummary("app_assets_save", "failed"), "Failed · Save file");
  assert.equal(toolSummary("app_assets_list", "completed"), "Listed files");
  assert.equal(toolSummary("app_assets_get", "completed"), "Checked file");
  assert.equal(toolSummary("app_assets_read", "completed"), "Read file");
});

test("fleet tool summaries share verbs, cap large groups, and never leak raw identifiers", () => {
  const tool = (name: string, status: ToolActivity["status"] = "completed"): ToolActivity => ({
    callId: name, name, kind: "generic", subtitle: null, command: null, status, output: "", outputTruncated: false,
  });
  assert.equal(toolGroupTitle(["hosts_list", "projects_list", "agents_list"].map(name => tool(name))),
    "Listed hosts, projects, and agents");
  assert.equal(toolGroupTitle([tool("hosts_list", "running")]), "Listing hosts");
  assert.equal(toolGroupTitle([tool("agents_get", "failed")]), "Failed · Check agent");
  assert.equal(toolGroupTitle([tool("hosts_list"), tool("hosts_list")]), "Listed hosts 2 times");
  const many = Array.from({ length: 30 }, (_, n) => tool(`mcp__github__list_prs_${n}_${"long_name_".repeat(30)}`));
  const title = toolGroupTitle(many);
  assert.ok(title.length < 200, title);
  assert.ok(title.endsWith(" · +27 more"), title);
  assert.ok(!title.includes("_") && !title.includes("used"), title);
  assert.equal(many[0]!.name.startsWith("mcp__github__"), true, "display copy never changes wire names");
  assert.equal(toolGroupTitle([]), "");
});

test("tools used one after another are a block, headed by what they did", () => {
  const tool = (name: string, subtitle: string | null = null): ToolActivity => ({
    callId: name, name, kind: "generic", subtitle, command: null, status: "completed", output: "", outputTruncated: false,
  });
  assert.equal(toolGroupTitle([tool("read", "a.ts"), tool("read", "b.ts"), tool("bash")]), "Read 2 files, ran a command");
  assert.equal(toolGroupTitle([tool("edit", "a.ts"), tool("edit", "a.ts"), tool("codemode"), tool("codemode")]), "Edited a file, ran 2 scripts");
  assert.equal(toolGroupTitle([tool("mcp"), tool("mcp"), tool("mcp")]), "Ran MCP 3 times");

  const transcript = transcriptOf([
    said(1, "user", "go"),
    said(2, "assistant", [{ type: "text", text: "Looking." }, { type: "toolCall", id: "a", name: "read", arguments: { path: "a.ts" } }, { type: "toolCall", id: "b", name: "bash", arguments: { command: "ls" } }]),
    said(3, "assistant", [{ type: "text", text: "Now one more." }, { type: "toolCall", id: "c", name: "bash", arguments: { command: "pwd" } }]),
  ]);
  const feed = feedOf(transcript);
  const places = feed.items.map(item => item.row.kind === "message" && item.row.group
    ? {
      first: item.row.group.first,
      last: item.row.group.last,
      count: item.row.group.count,
      title: item.row.group.title,
      status: item.row.group.status,
      expanded: item.row.group.expanded,
    }
    : null);
  assert.deepEqual(places, [
    null, null,
    { first: true, last: false, count: 2, title: "Read a file, ran a command", status: "completed", expanded: false },
    { first: false, last: true, count: 2, title: null, status: "completed", expanded: false },
    null,
    { first: true, last: true, count: 1, title: null, status: "completed", expanded: true },
  ]);

  // Toggling a multi-tool block updates only that block's rows, keeping unrelated rows untouched.
  let unrelatedRenders = 0;
  let firstRenders = 0;
  let secondRenders = 0;
  feed.items[0]!.subscribe(() => { unrelatedRenders += 1; });
  feed.items[2]!.subscribe(() => { firstRenders += 1; });
  feed.items[3]!.subscribe(() => { secondRenders += 1; });
  const groupId = feed.items[2]!.row.kind === "message" ? feed.items[2]!.row.group!.id : "";
  feed.toggleToolGroup(groupId);
  assert.equal(unrelatedRenders, 0);
  assert.equal(firstRenders, 1);
  assert.equal(secondRenders, 1);
  assert.equal(feed.items[2]!.row.kind === "message" && feed.items[2]!.row.group?.expanded, true);
  assert.equal(feed.items[3]!.row.kind === "message" && feed.items[3]!.row.group?.expanded, true);

  // Running or failed multi-tool blocks stay expanded by default so active/failed work is visible.
  const activeTranscript = transcriptOf([
    said(1, "assistant", [
      { type: "toolCall", id: "r1", name: "projects_list", arguments: {} },
      { type: "toolCall", id: "r2", name: "agents_create", arguments: { title: "Polish UI" } },
    ]),
    said(2, "toolResult", [{ type: "text", text: "ok" }], { toolCallId: "r1" }),
  ]);
  activeTranscript.settle(true);
  const activeFeed = feedOf(activeTranscript);
  assert.equal(activeFeed.items[0]!.row.kind === "message" && activeFeed.items[0]!.row.group?.status, "running");
  assert.equal(activeFeed.items[0]!.row.kind === "message" && activeFeed.items[0]!.row.group?.expanded, true);
  // Once settled without user override, completed groups fold back down.
  activeTranscript.append([
    said(3, "toolResult", [{ type: "text", text: "started" }], { toolCallId: "r2" }),
  ]);
  activeTranscript.settle(false);
  activeFeed.update(activeTranscript, []);
  assert.equal(activeFeed.items[0]!.row.kind === "message" && activeFeed.items[0]!.row.group?.status, "completed");
  assert.equal(activeFeed.items[0]!.row.kind === "message" && activeFeed.items[0]!.row.group?.expanded, false);

  // Failed multi-tool blocks also stay expanded by default.
  const failedTranscript = transcriptOf([
    said(1, "assistant", [
      { type: "toolCall", id: "f1", name: "projects_list", arguments: {} },
      { type: "toolCall", id: "f2", name: "agents_create", arguments: { title: "Broken" } },
    ]),
    said(2, "toolResult", [{ type: "text", text: "ok" }], { toolCallId: "f1" }),
    said(3, "toolResult", [{ type: "text", text: "boom" }], { toolCallId: "f2", isError: true }),
  ]);
  const failedFeed = feedOf(failedTranscript);
  assert.equal(failedFeed.items[0]!.row.kind === "message" && failedFeed.items[0]!.row.group?.status, "failed");
  assert.equal(failedFeed.items[0]!.row.kind === "message" && failedFeed.items[0]!.row.group?.expanded, true);

  // toolPreview extracts concise human previews from JSON arguments while skipping bare UUIDs.
  const withArgs = (name: string, args: Record<string, unknown>): ToolActivity => ({
    callId: name, name, kind: "generic", subtitle: null, command: null, status: "completed", output: "", outputTruncated: false,
    input: { kind: "args", text: JSON.stringify(args) },
  });
  assert.equal(toolPreview(withArgs("agents_create", { title: "Polish Web Tool Groups", host: "macbook" })), "Polish Web Tool Groups");
  assert.equal(toolPreview(withArgs("apps_tools_call", { app: "github", tool: "list_prs" })), "github · list_prs");
  assert.equal(toolPreview(withArgs("projects_get", { projectId: "217f86a4-b000-4a95-98f1-17cea59c6d29" })), "");
  assert.equal(toolPreview(withArgs("agents_prompt", { agent: "cloudflare_macbook_pro:9de4ba07-c886-45d8-b515-2daae7f5a293", message: "Check screenshots" })), "Check screenshots");
});

test("mark all read: every chat is seen, and one active after now stays marked at its activity", () => {
  const now = Date.parse("2026-10-16T12:00:00.000Z");
  const seconds = (minutesAgo: number) => Math.floor((now - minutesAgo * 60_000) / 1000);
  const entries = recentChatList([host([
    session(1, "Axo", { name: "Seen long ago", lastMessageAt: seconds(30) }),
    session(2, "Axo", { name: "Never seen", lastMessageAt: seconds(5) }),
    // Its Mac's clock runs ahead.
    session(3, "Axo", { name: "Ahead", lastMessageAt: seconds(-10) }),
  ])]);
  // Seen 40 minutes ago, before its last message.
  const seen = new SessionSeen(now - 60 * 60_000, new Map([[sid(1), now - 40 * 60_000]]));
  assert.equal(entries.filter(entry => seen.isUnseen(entry)).length, 3);
  const all = seen.allMarked(entries, now);
  assert.equal(entries.filter(entry => all.isUnseen(entry)).length, 0);
  assert.equal(all.baseline, now, "the baseline moves on, so chats not listed now are seen too");
  assert.deepEqual([...all.seenAt.keys()], [sid(3)], "only marks after the baseline are kept");
  assert.equal(all.allMarked(entries, now), all, "the same marks when nothing changes");
});

test("a sign-in goes only to Axo's own pages, and to mcpfs OAuth only through its start", () => {
  const here = "http://localhost:5173/app/settings/integrations";
  assert.equal(signInTarget("/app/settings/integrations?mcpfs=connected", here)?.href, "http://localhost:5173/app/settings/integrations?mcpfs=connected");
  assert.equal(signInTarget("https://axo.leostera.dev/api/v1/account/mcpfs/oauth/start?flow=f", here)?.pathname, "/api/v1/account/mcpfs/oauth/start");
  for (const elsewhere of ["javascript:alert(1)//api/v1/account/mcpfs/oauth/start", "https://evil.example/api/v1/account/mcpfs/oauth/start", "//evil.example/x", "data:text/html,hi", "http://[::1"]) {
    assert.equal(signInTarget(elsewhere, here), null, elsewhere);
  }
  assert.ok(mcpfsOAuthStart("https://axo.leostera.dev/api/v1/account/mcpfs/oauth/start?flow=f", here));
  assert.equal(mcpfsOAuthStart("https://axo.leostera.dev/app/settings/integrations", here), null);
  assert.equal(mcpfsOAuthStart("https://evil.example/api/v1/account/mcpfs/oauth/start", here), null);
});

test("a tool's pictures: its result's own, and the image assets its output names", () => {
  const pixel = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
  const hex = "ab".repeat(32);
  const transcript = transcriptOf([
    said(1, "assistant", [
      { type: "toolCall", id: "r", name: "read", arguments: { path: "/tmp/a.png" } },
      { type: "toolCall", id: "c", name: "codemode", arguments: { code: "1" } },
    ]),
    said(2, "toolResult", [{ type: "text", text: "Read image file [image/png]" }, { type: "image", data: pixel, mimeType: "image/png" }], { toolCallId: "r" }),
    said(3, "toolResult", [{ type: "text", text: `[{"attachment":{"asset":"sha256:${hex}","mimeType":"image/png","name":"a.png"},"type":"image"},{"asset":"sha256:${hex}","mimeType":"image/png"},{"asset":"sha256:${"cd".repeat(32)}","mimeType":"application/pdf"}]` }], { toolCallId: "c" }),
  ]);
  const [read, code] = transcript.messages.map(message => message.tool!);
  assert.deepEqual(read!.images, [{ src: `data:image/png;base64,${pixel}` }]);
  assert.deepEqual(code!.images, [{ src: `/api/v1/account/assets/${hex}` }], "each image asset once; not a PDF");
});

test("tool SavedFile results extract non-image files into tool.files and surface on collapsed tool groups", () => {
  const pdfHex = "11".repeat(32);
  const csvHex = "22".repeat(32);
  const pngHex = "33".repeat(32);
  const savedPdf = {
    type: "file",
    attachment: { asset: `sha256:${pdfHex}`, name: "report {q4}.pdf", mimeType: "application/pdf", size: 12_288 },
    url: `https://axo.leostera.dev/api/v1/account/assets/${pdfHex}`,
  };
  const savedCsv = {
    type: "file",
    attachment: { asset: `sha256:${csvHex}`, name: "metrics.csv", mimeType: "text/csv", size: 512 },
    url: `https://axo.leostera.dev/api/v1/account/assets/${csvHex}`,
  };
  const savedPng = {
    type: "file",
    attachment: { asset: `sha256:${pngHex}`, name: "chart.png", mimeType: "image/png", size: 2048 },
    url: `https://axo.leostera.dev/api/v1/account/assets/${pngHex}`,
  };
  const assetListOutput = JSON.stringify({
    assets: [{ asset: `sha256:${pdfHex}`, name: "report.pdf", mimeType: "application/pdf", size: 12_288, createdAt: "2026-10-16T12:00:00Z", version: 1 }],
    next: null,
    usage: { bytes: 12_288, assets: 1 },
  });

  // Direct JSON, embedded log-prefixed JSON, deduplication, and exclusion of images and asset listings.
  assert.deepEqual(assetFilesIn(JSON.stringify(savedPdf)), [
    { name: "report {q4}.pdf", mimeType: "application/pdf", size: "12 KB", hex: pdfHex },
  ]);
  assert.deepEqual(assetFilesIn(`Output:\n${JSON.stringify([savedPdf, savedCsv, savedPdf, savedPng])}`), [
    { name: "report {q4}.pdf", mimeType: "application/pdf", size: "12 KB", hex: pdfHex },
    { name: "metrics.csv", mimeType: "text/csv", size: "512 B", hex: csvHex },
  ]);
  assert.deepEqual(assetFilesIn(assetListOutput), []);

  const transcript = transcriptOf([
    said(1, "assistant", [
      { type: "toolCall", id: "list", name: "app_assets_list", arguments: {} },
      { type: "toolCall", id: "save-pdf", name: "app_assets_save", arguments: { name: "report {q4}.pdf", text: "..." } },
      { type: "toolCall", id: "save-png", name: "app_assets_save", arguments: { name: "chart.png", base64: "..." } },
    ]),
    said(2, "toolResult", [{ type: "text", text: assetListOutput }], { toolCallId: "list" }),
    said(3, "toolResult", [{ type: "text", text: JSON.stringify(savedPdf) }], { toolCallId: "save-pdf" }),
    said(4, "toolResult", [{ type: "text", text: JSON.stringify(savedPng) }], { toolCallId: "save-png" }),
  ]);
  const [listTool, pdfTool, pngTool] = transcript.messages.map(message => message.tool!);
  assert.equal(listTool!.files, undefined);
  assert.deepEqual(pdfTool!.files, [{ name: "report {q4}.pdf", mimeType: "application/pdf", size: "12 KB", hex: pdfHex }]);
  assert.deepEqual(pdfTool!.images, []);
  assert.equal(pngTool!.files, undefined);
  assert.deepEqual(pngTool!.images, [{ src: `/api/v1/account/assets/${pngHex}` }]);

  const places = toolGroups(transcript.messages.map(row => ({ id: row.id, row, tool: row.tool })));
  assert.equal(places[0]!.expanded, false);
  assert.deepEqual(places[0]!.files?.map(tool => tool.callId), ["save-pdf"]);
  assert.deepEqual(places[0]!.images?.map(tool => tool.callId), ["save-png"]);

  // ConversationFeed propagates a late-arriving SavedFile into group.files even when status/title stay unchanged.
  const lateTranscript = transcriptOf([
    said(1, "assistant", [
      { type: "toolCall", id: "fail-1", name: "bash", arguments: { command: "false" } },
      { type: "toolCall", id: "code-2", name: "codemode", arguments: { code: "return save()" } },
    ]),
    said(2, "toolResult", [{ type: "text", text: "failed" }], { toolCallId: "fail-1", isError: true }),
  ]);
  const feed = feedOf(lateTranscript);
  const firstRow = () => feed.items[0]!.row;
  assert.equal(firstRow().kind, "message");
  const groupId = firstRow().kind === "message" ? firstRow().group?.id : undefined;
  assert.ok(groupId);
  assert.equal(firstRow().kind === "message" ? firstRow().group?.files : undefined, undefined);

  lateTranscript.append([said(3, "toolResult", [{ type: "text", text: JSON.stringify(savedCsv) }], { toolCallId: "code-2" })]);
  feed.update(lateTranscript, []);
  const updated = firstRow();
  assert.equal(updated.kind, "message");
  assert.deepEqual(updated.kind === "message" ? updated.group?.files?.map(tool => tool.callId) : [], ["code-2"]);

  feed.setToolGroupExpanded(groupId, false);
  const collapsed = firstRow();
  assert.equal(collapsed.kind, "message");
  assert.equal(collapsed.kind === "message" ? collapsed.group?.expanded : undefined, false);
  assert.deepEqual(collapsed.kind === "message" ? collapsed.group?.files?.map(tool => tool.callId) : [], ["code-2"]);
});

test("a Mac is shown by the shape its model's name says, or else its identifier; as on the phone", () => {
  assert.equal(hostFamily({ identifier: "Mac16,8", name: "MacBook Pro (14-inch, Nov 2024)" }), "laptop");
  assert.equal(hostFamily({ identifier: "Mac13,2", name: "Mac Studio" }), "studio");
  assert.equal(hostFamily({ identifier: "Mac16,10", name: "Mac mini (2024)" }), "mini");
  assert.equal(hostFamily({ identifier: "Mac16,2", name: "iMac (24-inch, 2024)" }), "desktop");
  assert.equal(hostFamily({ identifier: "Mac14,8", name: "Mac Pro (2023)" }), "tower");
  // An Intel Mac has no name in its device tree; its identifier says it.
  assert.equal(hostFamily({ identifier: "MacBookPro16,1" }), "laptop");
  assert.equal(hostFamily({ identifier: "Macmini8,1" }), "mini");
  assert.equal(hostFamily({ identifier: "iMac20,1" }), "desktop");
  assert.equal(hostFamily({ identifier: "MacPro7,1" }), "tower");
  // An Apple silicon identifier alone, or no model at all, does not establish a hardware family.
  assert.equal(hostFamily({ identifier: "Mac13,2" }), null);
  assert.equal(hostFamily(undefined), null);
  assert.equal(hostIcon({ hostKind: "macos", model: { identifier: "Mac13,2", name: "Mac Studio" } }), "macStudio");
  assert.equal(hostIcon({ hostKind: "macos" }), "desktop");
  assert.equal(hostIcon({ hostKind: "linux" }), "linux");
  assert.equal(hostIcon({ hostKind: "windows" }), "windows");
  assert.equal(hostIcon({ hostKind: "cloud" }), "cloud");
  assert.equal(hostIcon({ hostKind: "linux", model: { identifier: "Cloud host" } }), "linux", "never infer cloud placement from a name");
  assert.equal(hostIcon({ hostKind: "unknown" }), "desktop");
  assert.equal(hostIcon({ hostKind: "linux", model: { identifier: "MacBookPro18,3" } }), "linux", "platform takes precedence over model");
  assert.equal(hostIcon({ hostKind: "macos", model: { identifier: "MacBookPro18,3" } }), "laptop");
});

test("the workbench keeps the model each Mac said it is", async () => {
  const studio = { identifier: "Mac13,2", name: "Mac Studio" };
  const account = new FakeAccount();
  account.hello = { ...account.hello, hosts: [{ ...account.hello.hosts[0]!, model: studio }] };
  const { workbench } = await workbenchWith(account);
  assert.deepEqual(workbench.hosts[0]?.model, studio);
  // A Mac that has not said is listed without one.
  const { workbench: older } = await workbenchWith();
  assert.equal(older.hosts[0]?.model, undefined);
});

test("memory: keeps opened Active sessions warm and bounds opened Earlier sessions via LRU while clearing inactive feeds", async () => {
  const account = new FakeAccount();
  const oldTs = Math.floor((Date.now() - 2 * 60 * 60_000) / 1000);
  const recentTs = Math.floor(Date.now() / 1000);
  // Sessions 1..4 are Active (working or recently active); sessions 5..18 are Earlier (2h old, ready).
  account.hello.sessions = [
    clientSession(1, { status: "working", metadata: { ...clientSession(1).metadata, createdAt: oldTs, lastMessageAt: oldTs } }),
    clientSession(2, { status: "needsAttention", metadata: { ...clientSession(2).metadata, createdAt: oldTs, lastMessageAt: oldTs } }),
    clientSession(3, { status: "ready", metadata: { ...clientSession(3).metadata, createdAt: recentTs, lastMessageAt: recentTs } }),
    clientSession(4, { status: "ready", metadata: { ...clientSession(4).metadata, createdAt: recentTs, lastMessageAt: recentTs } }),
    ...Array.from({ length: 14 }, (_, index) => {
      const n = index + 5;
      return clientSession(n, { status: "ready", metadata: { ...clientSession(n).metadata, createdAt: oldTs, lastMessageAt: oldTs } });
    }),
  ];
  for (let i = 1; i <= 18; i++) {
    account.records.set(sid(i), [said(1, "user", `prompt ${i}`), said(2, "assistant", `reply ${i}`)]);
  }
  const { workbench } = await workbenchWith(account);

  // Open all 4 Active sessions, then browse all 14 Earlier sessions.
  for (let i = 1; i <= 18; i++) {
    workbench.selectChat(hostId, sid(i));
    await tick();
  }

  // All 4 Active sessions stay hydrated AND the 10 most recently opened Earlier sessions (9..18) stay hydrated!
  assert.equal(workbench.hydratedChatCount, 4 + MAX_HYDRATED_EARLIER_CHATS);
  for (let i = 1; i <= 4; i++) {
    assert.ok(workbench.peekChat(sid(i))?.transcript, `Active session ${i} remains hydrated in memory`);
  }
  for (let i = 5; i <= 8; i++) {
    assert.equal(workbench.peekChat(sid(i)), null, `older Earlier session ${i} was evicted from memory`);
  }
  for (let i = 9; i <= 18; i++) {
    assert.ok(workbench.peekChat(sid(i))?.transcript, `recently opened Earlier session ${i} remains warm`);
  }

  // Only the active on-screen chat's feed holds FeedItem rows; all warm background chats keep empty feeds.
  assert.equal(workbench.peekChat(sid(18))!.feed.items.length, 2);
  assert.equal(workbench.peekChat(sid(1))!.feed.items.length, 0);
  assert.equal(workbench.peekChat(sid(17))!.feed.items.length, 0);

  // Switching back to a warm Active or Earlier session resumes incrementally with have; an evicted Earlier session fetches a fresh window.
  workbench.selectChat(hostId, sid(1));
  await tick();
  assert.deepEqual(account.opens.at(-1), { hostId, sessionId: sid(1), have: { epoch: 1, cursor: 2 } });
  assert.equal(workbench.peekChat(sid(18))!.feed.items.length, 0);
  assert.equal(workbench.peekChat(sid(1))!.feed.items.length, 2);

  workbench.selectChat(hostId, sid(5));
  await tick();
  assert.deepEqual(account.opens.at(-1), { hostId, sessionId: sid(5), window: { last: initialPageSize } });
  assert.equal(workbench.hydratedChatCount, 4 + MAX_HYDRATED_EARLIER_CHATS);
  assert.equal(workbench.peekChat(sid(9)), null, "least-recently-used Earlier chat was evicted");
  workbench.dispose();
});

test("memory: evicting an Earlier chat with pending retries drops heavy transcript/feed while keeping retry state", async () => {
  const account = new FakeAccount();
  const oldTs = Math.floor((Date.now() - 2 * 60 * 60_000) / 1000);
  const total = MAX_HYDRATED_EARLIER_CHATS + 2;
  account.hello.sessions = Array.from({ length: total }, (_, index) => {
    const n = index + 1;
    return clientSession(n, { status: "ready", metadata: { ...clientSession(n).metadata, createdAt: oldTs, lastMessageAt: oldTs } });
  });
  for (let i = 1; i <= total; i++) account.records.set(sid(i), [said(1, "user", `msg ${i}`)]);
  account.failNext = new Error("timed out");
  const { workbench } = await workbenchWith(account, 60_000);
  workbench.selectChat(hostId, sid(1));
  await tick();
  workbench.setDraft("still trying");
  assert.equal((await workbench.send()).kind, "uncertain");
  assert.equal(workbench.peekChat(sid(1))!.pending.length, 1);

  for (let i = 2; i <= total; i++) {
    workbench.selectChat(hostId, sid(i));
    await tick();
  }
  // Session 1's transcript/feed were evicted, but its pending prompt shell survived.
  const evicted = workbench.peekChat(sid(1));
  assert.ok(evicted);
  assert.equal(evicted.transcript, null);
  assert.equal(evicted.feed.items.length, 0);
  assert.equal(evicted.pending.length, 1);
  assert.equal(workbench.hydratedChatCount, MAX_HYDRATED_EARLIER_CHATS);
  workbench.dispose();
});

test("memory: cache restore hydrates only the selected chat and lazily loads evicted previews offline", async () => {
  const storage = cacheStorage();
  const cache = new ChatCache("account-mem", storage);
  const account = new FakeAccount();
  const oldTs = Math.floor((Date.now() - 2 * 60 * 60_000) / 1000);
  account.hello.sessions = Array.from({ length: 6 }, (_, index) => {
    const n = index + 1;
    return clientSession(n, { status: "ready", metadata: { ...clientSession(n).metadata, createdAt: oldTs, lastMessageAt: oldTs } });
  });
  for (let i = 1; i <= 6; i++) account.records.set(sid(i), [said(1, "user", `cached ${i}`)]);
  // Use a small Earlier LRU cap (3) to verify evicted previews still persist to ChatCache.
  const backend: ChatBackend = { connect: async (_id, events) => { account.events = events; return account; } };
  const workbench = new ChatWorkbench(backend, { current: () => "client-mem-1", renew: () => "client-mem-2" }, [1], () => "pending-mem", 60_000, undefined, cache, 3);
  workbench.start();
  await tick();

  // Visit all 6 Earlier sessions so sessions 1..3 are evicted from JS heap while persisted in ChatCache.
  for (let i = 1; i <= 6; i++) {
    workbench.selectChat(hostId, sid(i));
    await tick();
  }
  assert.equal(workbench.hydratedChatCount, 3);
  workbench.dispose();

  // Disk cache retains previews for all 6 visited sessions even though JS heap held at most 3.
  const saved = cache.read()!;
  assert.equal(saved.chats.length, 6);

  // Restoring from cache before connecting hydrates ONLY the selected chat (6), not all 6!
  const restored = new ChatWorkbench({ connect: () => new Promise(() => {}) },
    undefined, undefined, undefined, undefined, undefined, cache);
  assert.equal(restored.hostsPhase, "cached");
  assert.equal(restored.selectedSession?.sessionId, sid(6));
  assert.equal(restored.hydratedChatCount, 1);
  assert.equal(restored.peekChat(sid(6))?.transcript?.messages[0]?.text, "cached 6");
  assert.equal(restored.peekChat(sid(1)), null);

  // Navigating to an unhydrated cached chat while offline loads its preview lazily on demand.
  restored.selectChat(hostId, sid(1));
  assert.equal(restored.peekChat(sid(1))?.transcript?.messages[0]?.text, "cached 1");
  assert.equal(restored.peekChat(sid(1))?.cached, true);
  assert.equal(restored.hydratedChatCount, 2);
  restored.dispose();
});

test("memory & streaming: background progress/elicitations do not accumulate state or re-render the app", async () => {
  const account = new FakeAccount();
  account.hello.sessions.push(clientSession(2), clientSession(3));
  account.records.set(sid(1), [said(1, "user", "hi")]);
  account.records.set(sid(2), [said(1, "user", "other")]);
  const { workbench } = await workbenchWith(account);

  workbench.selectChat(hostId, sid(1));
  await tick();
  workbench.selectChat(hostId, sid(2));
  await tick();

  // Stray progress for closed warm chat 1 is ignored and never bumps workbench.version.
  const versionBefore = workbench.version;
  const recentBefore = workbench.recentChats;
  account.events.progress?.(sid(1), "message", { message: { role: "assistant", content: "ignored" } });
  assert.equal(workbench.version, versionBefore);
  assert.equal(workbench.peekChat(sid(1))!.transcript!.live.length, 0);

  // Reset for closed warm chat 1 drops its stale transcript instead of mutating it in memory.
  account.events.reset?.(sid(1), 2, 0);
  assert.equal(workbench.peekChat(sid(1)), null);

  // Background elicitation for untouched session 3 does not allocate a Chat object.
  account.events.elicitationRequested?.(hostId, {
    id: "elic-bg", sessionId: sid(3), kind: "confirm", message: "Proceed?",
    createdAt: Date.now(), expiresAt: Date.now() + 60_000,
  });
  assert.equal(workbench.peekChat(sid(3)), null);

  // Streaming progress chunks for the active chat update the feed without bumping workbench.version
  // after the initial live transition, and keep recentChats referentially identical.
  account.events.sessions?.(hostId, [clientSession(2, { status: "working" })]);
  account.events.progress?.(sid(2), "message", { message: { role: "assistant", timestamp: 500, content: [{ type: "text", text: "first" }] } });
  const versionAfterStart = workbench.version;
  const recentAfterStart = workbench.recentChats;
  for (let i = 2; i <= 10; i++) {
    account.events.progress?.(sid(2), "message", { message: { role: "assistant", timestamp: 500, content: [{ type: "text", text: `chunk ${i}` }] } });
  }
  assert.equal(workbench.version, versionAfterStart, "mid-stream chunks do not trigger full ChatApp/sidebar re-renders");
  assert.equal(workbench.recentChats, recentAfterStart, "recentChats array stays stable during streaming");
  assert.equal(workbench.peekChat(sid(2))!.transcript!.live[0]!.text, "chunk 10");

  // Typing a draft also keeps recentChats referentially identical.
  workbench.setDraft("hello");
  assert.equal(workbench.recentChats, recentAfterStart);
  assert.notEqual(recentBefore, recentAfterStart);
  workbench.dispose();
});

test("memory: ChatTranscript does not duplicate matched tool outputs and lazily parses live Markdown blocks", () => {
  const transcript = new ChatTranscript();
  transcript.append([
    said(1, "assistant", [{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "echo hi" } }]),
    said(2, "toolResult", [{ type: "text", text: "huge output".repeat(100) }], { toolCallId: "call-1" }),
  ]);
  assert.equal(transcript.messages[0]!.tool?.output, "huge output".repeat(100));
  // Internal results map should only retain unmatched results, never duplicate matched ones.
  assert.equal((transcript as unknown as { results: Map<string, unknown> }).results.size, 0);

  // Live streaming chunks do not eagerly materialize Markdown blocks until accessed.
  transcript.progress("message", { message: { role: "assistant", timestamp: 99, content: [{ type: "text", text: "**bold** text" }] } });
  const live = transcript.live[0]!;
  const descriptorBefore = Object.getOwnPropertyDescriptor(live, "blocks");
  assert.equal(typeof descriptorBefore?.get, "function", "blocks starts as a lazy getter");
  assert.deepEqual(live.blocks, parseMarkdown("**bold** text"));
  const descriptorAfter = Object.getOwnPropertyDescriptor(live, "blocks");
  assert.ok(Array.isArray(descriptorAfter?.value), "blocks memoizes as a plain array after first read");
});

test("instant switch: returning to a warm session far behind server head jumps straight to the tail instead of replaying", async () => {
  const account = new FakeAccount();
  account.hello.sessions = [
    clientSession(1, { epoch: 1, head: 5 }),
    clientSession(2, { epoch: 1, head: 1 }),
  ];
  account.records.set(sid(1), Array.from({ length: 5 }, (_, i) => said(i + 1, "user", `m${i + 1}`)));
  account.records.set(sid(2), [said(1, "user", "other")]);
  const { workbench } = await workbenchWith(account);

  workbench.selectChat(hostId, sid(1));
  await tick();
  assert.equal(workbench.chat(sid(1)).transcript!.lastCursor, 5);

  // Switch away to session 2; meanwhile session 1 advances by 500 records!
  workbench.selectChat(hostId, sid(2));
  await tick();
  account.records.set(sid(1), Array.from({ length: 505 }, (_, i) => said(i + 1, "user", `m${i + 1}`)));
  account.events.sessions?.(hostId, [clientSession(1, { epoch: 1, head: 505 })]);

  // Returning to session 1 must NOT send have: { epoch: 1, cursor: 5 } (which would replay 500 records);
  // it jumps straight to the tail with a single window request.
  workbench.selectChat(hostId, sid(1));
  await tick();
  assert.deepEqual(account.opens.at(-1), { hostId, sessionId: sid(1), window: { last: initialPageSize } });
  assert.equal(workbench.chat(sid(1)).transcript!.records.length, initialPageSize);
  assert.equal(workbench.chat(sid(1)).transcript!.lastCursor, 505);
  assert.equal(workbench.chat(sid(1)).older, 505 - initialPageSize + 1);
  workbench.dispose();
});

test("projects: the saved listing keeps membership after sorting, without project instructions", () => {
  const storage = cacheStorage();
  const cache = new ChatCache("one", storage);
  const account = new FakeAccount();
  const filed = new Set([`${hostId}/${sid(1)}`, `${hostId}/${sid(3)}`]);
  cache.write({
    listing: { ...account.hello, sessions: [clientSession(1), clientSession(2)] },
    selected: { hostId, sessionId: sid(2) }, chats: [], drafts: [], filed,
  });
  const saved = new ChatCache("one", storage).read()!;
  assert.equal(saved.listing.sessions[0].sessionId, sid(2));
  assert.deepEqual(saved.filed, new Set([`${hostId}/${sid(1)}`]));
  assert.equal(new ChatCache("another", storage).read(), null);
});

test("storage: ChatCache strips volatile workspaceState, skips identical writes, and bounds payload size", () => {
  let setCalls = 0;
  const items = new Map<string, string>();
  const storage = {
    getItem(key: string) { return items.get(key) ?? null; },
    setItem(key: string, value: string) { setCalls += 1; items.set(key, value); },
    removeItem(key: string) { items.delete(key); },
  };
  const cache = new ChatCache("account-wal", storage);
  const account = new FakeAccount();
  const withWorkspace = clientSession(1, {
    metadata: {
      ...clientSession(1).metadata,
      workspaceState: {
        path: "/Users/leostera/repo", repoRoot: "/Users/leostera/repo", remote: null,
        branch: "main", head: null, upstreamHead: null, dirty: ["a.ts", "b.ts"], dirtyMore: 0, at: 1_700_000_000,
      },
    },
  });
  const snapshot = {
    listing: { ...account.hello, sessions: [withWorkspace] },
    selected: { hostId, sessionId: sid(1) },
    chats: [{ hostId, sessionId: sid(1), records: [said(1, "user", "hello")] }],
    drafts: [] as [string, string][],
  };

  cache.write(snapshot);
  assert.equal(setCalls, 1);
  // Persisted session strips volatile workspaceState so git ticks don't bloat or churn storage.
  assert.equal(cache.read()?.listing.sessions[0]?.metadata.workspaceState, undefined);
  assert.ok(new TextEncoder().encode([...items.values()][0]).length <= 512 * 1024);

  // Writing again with only workspaceState.at or host online status changed must skip setItem() entirely!
  cache.write({
    ...snapshot,
    listing: {
      hosts: [{ ...account.hello.hosts[0]!, online: false }],
      sessions: [{
        ...withWorkspace,
        metadata: { ...withWorkspace.metadata, workspaceState: { ...withWorkspace.metadata.workspaceState!, at: 1_700_000_999 } },
      }],
    },
  });
  assert.equal(setCalls, 1, "identical persisted payload must not write to localStorage again");
});

test("storage: steady-state live updates throttle background localStorage writes while pagehide/dispose flushes immediately", async () => {
  let setCalls = 0;
  const items = new Map<string, string>();
  const storage = {
    getItem(key: string) { return items.get(key) ?? null; },
    setItem(key: string, value: string) { setCalls += 1; items.set(key, value); },
    removeItem(key: string) { items.delete(key); },
  };
  const cache = new ChatCache("account-throttle", storage);
  const account = new FakeAccount();
  account.hello.sessions = [clientSession(1), clientSession(2)];
  account.records.set(sid(1), [said(1, "user", "first")]);
  const { workbench } = await workbenchWith(account, undefined, undefined, cache);

  // Flush initial snapshot once, then fire rapid live updates across sessions and drafts.
  workbench.flushCache();
  const afterInitial = setCalls;
  assert.equal(afterInitial, 1);

  account.events.hosts?.([{ ...account.hello.hosts[0]!, lastSeenAt: "2026-10-16T12:05:00.000Z" }]);
  account.events.sessions?.(hostId, [clientSession(2, { metadata: { ...clientSession(2).metadata, lastMessageAt: 999999 } })]);
  workbench.setDraft("typing fast");
  await new Promise(resolve => setTimeout(resolve, 400));
  // Background writes are throttled to 30s so Safari's SQLite WAL can checkpoint between writes.
  assert.equal(setCalls, afterInitial, "no background localStorage spam within the 30s throttle window");

  // Synchronous dispose/pagehide flush persists the latest draft immediately.
  workbench.dispose();
  assert.equal(setCalls, afterInitial + 1);
  assert.equal(cache.read()?.drafts[0]?.[1], "typing fast");
});

test("incremental open after a cut preserves kept records cut by reset instead of blanking the chat", async () => {
  const sessionId = "4e4e7f91-3d8f-4f97-8f71-4fc7d53313c6";
  let events!: AccountEvents;
  let epoch = 1;
  let serverRecords = Array.from({ length: 60 }, (_, i) => said(i + 1, i % 2 === 0 ? "user" : "assistant", `msg ${i + 1}`));
  const listing = () => ({
    hosts: [{ hostId, hostGeneration, label: "Mac", hostKind: "mac" as const, online: true, lastSeenAt: "2026-10-16T12:00:00Z" }],
    sessions: [{
      hostId, sessionId, status: "idle" as const, epoch: 1, head: 60,
      metadata: { name: "Chat", emoji: null, folderName: "repo", hasAgent: true, agent: "pi" as const, createdAt: 1, lastMessageAt: 2, archived: false },
    }],
  });
  const link: AccountLink = {
    active: true,
    hello: listing(),
    refresh: async () => listing(),
    renameHost: async () => ({ label: "Mac" }),
    open: async (req) => {
      if ("have" in req && req.have) {
        if (req.have.epoch !== epoch) {
          // Matches HostClients.open / AxoClientDO.openSession: emits reset(epoch=2, keep=55),
          // then returns records after keep (none) and older: null.
          events.reset?.(sessionId, epoch, serverRecords.length);
          return { epoch, records: [], cursor: serverRecords.length, older: null, progress: [] };
        }
        return { epoch, records: [], cursor: req.have.cursor, older: null, progress: [] };
      }
      const last = req.window?.last ?? initialPageSize;
      const start = Math.max(1, serverRecords.length - last + 1);
      return { epoch, records: serverRecords.slice(start - 1), cursor: serverRecords.length, older: start > 1 ? start : null, progress: [] };
    },
    older: async () => ({ epoch, records: [], older: null }),
    closeSession: () => {},
    command: async () => ({}),
    resolveElicitation: async () => ({}),
    close: () => {},
  };
  const wb = new ChatWorkbench({ connect: async (_id, ev) => { events = ev; return link; } }, { current: () => "c1", reset: () => "c1" });
  wb.start();
  await Promise.resolve();
  wb.selectChat(hostId, sessionId);
  await new Promise(r => setTimeout(r, 0));
  assert.equal(wb.chat(sessionId).transcript?.records.length, initialPageSize);

  // Server silently cuts to epoch 2, keep = 55; client triggers incremental open({ have: { epoch: 1, cursor: 60 } }).
  epoch = 2;
  serverRecords = serverRecords.slice(0, 55);
  await wb.openChat(sessionId);

  const recs = wb.chat(sessionId).transcript?.records ?? [];
  assert.ok(recs.length > 0, "kept records 21..55 must remain visible after reset + incremental open");
  assert.equal(recs.at(-1)?.cursor, 55);
  assert.equal(wb.chat(sessionId).history.kind, "loaded");
  if (wb.chat(sessionId).history.kind === "loaded") {
    assert.equal(wb.chat(sessionId).history.hasOlder, recs[0]!.cursor > 1, "older pointer must be preserved for records before firstCursor");
  }
});

test("stale loadOlderHistory response completing after jumpToLatest does not create a transcript gap or drop older pointer", async () => {
  const sessionId = "5e5e7f91-3d8f-4f97-8f71-4fc7d53313c6";
  const serverRecords = Array.from({ length: 80 }, (_, i) => said(i + 1, i % 2 === 0 ? "user" : "assistant", `msg ${i + 1}`));
  let resolveOlder!: (page: { epoch: number; records: ClientRecord[]; older: number | null }) => void;
  let openCalls = 0;
  const listing = () => ({
    hosts: [{ hostId, hostGeneration, label: "Mac", hostKind: "mac" as const, online: true, lastSeenAt: "2026-10-16T12:00:00Z" }],
    sessions: [{
      hostId, sessionId, status: "idle" as const, epoch: 1, head: 80,
      metadata: { name: "Chat", emoji: null, folderName: "repo", hasAgent: true, agent: "pi" as const, createdAt: 1, lastMessageAt: 2, archived: false },
    }],
  });
  const link: AccountLink = {
    active: true,
    hello: listing(),
    refresh: async () => listing(),
    renameHost: async () => ({ label: "Mac" }),
    open: async () => {
      openCalls += 1;
      // First open holds cursors 21..40 (older=21); second open (jumpToLatest) jumps to tail 41..80 (older=41).
      if (openCalls === 1) return { epoch: 1, records: serverRecords.slice(20, 40), cursor: 40, older: 21, progress: [] };
      return { epoch: 1, records: serverRecords.slice(40, 80), cursor: 80, older: 41, progress: [] };
    },
    older: () => new Promise(resolve => { resolveOlder = resolve; }),
    closeSession: () => {},
    command: async () => ({}),
    resolveElicitation: async () => ({}),
    close: () => {},
  };
  const wb = new ChatWorkbench({ connect: async () => link }, { current: () => "c1", reset: () => "c1" });
  wb.start();
  await Promise.resolve();
  wb.selectChat(hostId, sessionId);
  await new Promise(r => setTimeout(r, 0));

  // Start loading older page before cursor 21; while in flight, jumpToLatest opens fresh window 41..80.
  const olderPromise = wb.loadOlderHistory(sessionId);
  await wb.jumpToLatest(sessionId);

  // Now the stale older(before=21) response arrives with cursors 1..20 and older=null.
  resolveOlder({ epoch: 1, records: serverRecords.slice(0, 20), older: null });
  await olderPromise;

  const recs = wb.chat(sessionId).transcript?.records ?? [];
  for (let i = 1; i < recs.length; i++) {
    assert.equal(recs[i]!.cursor, recs[i - 1]!.cursor + 1, `transcript must remain contiguous without gaps (saw ${recs[i - 1]!.cursor} -> ${recs[i]!.cursor})`);
  }
  assert.equal(recs[0]?.cursor, 41);
  assert.equal(wb.chat(sessionId).history.kind === "loaded" && wb.chat(sessionId).history.hasOlder, true, "older pointer for cursors 1..40 must not be clobbered");
});

test("retrying an uncertain prompt uses the host's latest hostGeneration and checks that host rather than the selected host", async () => {
  const sessionId = "6e6e7f91-3d8f-4f97-8f71-4fc7d53313c6";
  const otherHostId = "7e7e7f91-3d8f-4f97-8f71-4fc7d53313c6";
  const newGeneration = "aaaaaaaa-3b2d-42a8-bb19-9a8c0b8cf231";
  let events!: AccountEvents;
  const sentGenerations: string[] = [];
  const listing = (gen = hostGeneration) => ({
    hosts: [
      { hostId, hostGeneration: gen, label: "Mac 1", hostKind: "mac" as const, online: true, lastSeenAt: "2026-10-16T12:00:00Z" },
      { hostId: otherHostId, hostGeneration: "bbbbbbbb-3b2d-42a8-bb19-9a8c0b8cf230", label: "Mac 2", hostKind: "mac" as const, online: false, lastSeenAt: "2026-10-16T12:00:00Z" },
    ],
    sessions: [{
      hostId, sessionId, status: "idle" as const, epoch: 1, head: 1,
      metadata: { name: "Chat", emoji: null, folderName: "repo", hasAgent: true, agent: "pi" as const, createdAt: 1, lastMessageAt: 2, archived: false },
    }],
  });
  const link: AccountLink = {
    active: true,
    hello: listing(),
    refresh: async () => listing(),
    renameHost: async () => ({ label: "Mac 1" }),
    open: async () => ({ epoch: 1, records: [said(1, "user", "hi")], cursor: 1, older: null, progress: [] }),
    older: async () => ({ epoch: 1, records: [], older: null }),
    closeSession: () => {},
    command: async (method, params) => {
      if (method === "axo.remote.session.prompt") {
        const gen = (params as { target: { hostGeneration: string } }).target.hostGeneration;
        sentGenerations.push(gen);
        if (sentGenerations.length === 1) throw new AxoRpcError("Outcome unknown", -32004);
        return { accepted: true };
      }
      return {};
    },
    resolveElicitation: async () => ({}),
    close: () => {},
  };
  const wb = new ChatWorkbench(
    { connect: async (_id, ev) => { events = ev; return link; } },
    { current: () => "c1", reset: () => "c1" },
    [10],
    () => "cmd-retry-1",
    20,
  );
  wb.start();
  await Promise.resolve();
  wb.selectChat(hostId, sessionId);
  await new Promise(r => setTimeout(r, 0));

  // Send prompt on Mac 1 -> uncertain (-32004), schedules retry.
  wb.setDraft("retry me");
  await wb.send("followUp");
  assert.deepEqual(sentGenerations, [hostGeneration]);

  // Mac 1 restarts with a new hostGeneration AND user switches UI to offline Mac 2.
  events.hosts?.(listing(newGeneration).hosts);
  wb.openMac(otherHostId);

  // Wait for retry timer to fire.
  await new Promise(r => setTimeout(r, 60));
  wb.dispose();

  assert.deepEqual(sentGenerations, [hostGeneration, newGeneration], "retry must send to Mac 1's latest hostGeneration even when another host is selected");
  assert.notEqual(wb.failure, "Mac 2 is offline.", "background retry for Mac 1 must not report Mac 2 offline as an error");
});

test("stale openChat response from an older epoch completing after receiveReset does not rewind epoch or create a transcript gap", async () => {
  const sessionId = "8e8e7f91-3d8f-4f97-8f71-4fc7d53313c6";
  let events!: AccountEvents;
  const serverRecords = Array.from({ length: 60 }, (_, i) => said(i + 1, i % 2 === 0 ? "user" : "assistant", `msg ${i + 1}`));
  let resolveSecondOpen!: (res: { epoch: number; records: ClientRecord[]; cursor: number; older: number | null; progress: [] }) => void;
  let openCalls = 0;
  const listing = () => ({
    hosts: [{ hostId, hostGeneration, label: "Mac", hostKind: "mac" as const, online: true, lastSeenAt: "2026-10-16T12:00:00Z" }],
    sessions: [{
      hostId, sessionId, status: "idle" as const, epoch: 2, head: 55,
      metadata: { name: "Chat", emoji: null, folderName: "repo", hasAgent: true, agent: "pi" as const, createdAt: 1, lastMessageAt: 2, archived: false },
    }],
  });
  const link: AccountLink = {
    active: true,
    hello: listing(),
    refresh: async () => listing(),
    renameHost: async () => ({ label: "Mac" }),
    open: () => {
      openCalls += 1;
      if (openCalls === 1) return Promise.resolve({ epoch: 2, records: serverRecords.slice(35, 55), cursor: 55, older: 36, progress: [] });
      if (openCalls === 2) return new Promise(resolve => { resolveSecondOpen = resolve; });
      return Promise.resolve({ epoch: 3, records: [], cursor: 52, older: null, progress: [] });
    },
    older: async () => ({ epoch: 3, records: [], older: null }),
    closeSession: () => {},
    command: async () => ({}),
    resolveElicitation: async () => ({}),
    close: () => {},
  };
  const wb = new ChatWorkbench({ connect: async (_id, ev) => { events = ev; return link; } }, { current: () => "c1", reset: () => "c1" });
  wb.start();
  await Promise.resolve();
  wb.selectChat(hostId, sessionId);
  await new Promise(r => setTimeout(r, 0));

  // Start incremental open in epoch 2 from cursor 55 (captures held = { epoch: 2, cursor: 55 }).
  const secondOpen = wb.openChat(sessionId);
  // Before it resolves, server pushes reset(epoch=3, keep=52) cutting transcript to 36..52.
  events.reset?.(sessionId, 3, 52);
  // Now the stale epoch-2 open resolves with dead epoch-2 records [56, 57].
  resolveSecondOpen({ epoch: 2, records: serverRecords.slice(55, 57), cursor: 57, older: null, progress: [] });
  await secondOpen;

  const chat = wb.chat(sessionId);
  assert.equal(chat.epoch, 3, "stale epoch-2 open must not rewind chat.epoch from 3 back to 2");
  const recs = chat.transcript?.records ?? [];
  assert.equal(recs.at(-1)?.cursor, 52, "dead epoch-2 records 56..57 must not be appended after cut to 52");
  for (let i = 1; i < recs.length; i++) {
    assert.equal(recs[i]!.cursor, recs[i - 1]!.cursor + 1, "transcript must stay contiguous");
  }
});

function cloudAssistantAccount() {
  const account = new FakeAccount();
  account.hello.hosts[0] = { ...account.hello.hosts[0]!, hostKind: "cloud", label: "Axo Cloud" };
  return account;
}

test("Ask Axo reserves before creating, recovers a delayed bind and keeps ordinary drafts separate", async () => {
  const account = cloudAssistantAccount();
  const calls: string[] = [];
  let indexed = false;
  const ref = { hostId, sessionId: sid(7) };
  const server = Object.assign(account, {
    assistant: async (request: Parameters<NonNullable<AccountLink["assistant"]>>[0]) => {
      calls.push(request.op);
      if (request.op === "bind" && !indexed) throw new Error("host lost");
      return { session: request.op === "bind" ? ref : null, claimed: request.op === "claim" };
    },
  });
  const { workbench } = await workbenchWith(server);
  try {
    workbench.setDraft("my regular draft");
    workbench.openAssistant();
    await tick();
    assert.equal(workbench.draft(), "");
    workbench.setDraft("where is Spock blocked?");
    assert.equal((await workbench.send()).kind, "failed");
    assert.deepEqual(calls.slice(0, 5), ["get", "get", "claim", "bind", "release"]);
    assert.equal(workbench.draft(), "where is Spock blocked?");
    assert.deepEqual(server.commands.map(c => c.method), ["axo.remote.session.create"]);
    indexed = true;
    assert.equal((await workbench.send()).kind, "sent");
    assert.equal(workbench.isAssistant, true);
    assert.deepEqual(workbench.assistantSession, ref);
    assert.equal(server.commands.at(-1)?.params.text, "where is Spock blocked?");
    assert.deepEqual(server.commands.map(c => c.method), ["axo.remote.session.create", "axo.remote.session.prompt"]);
    assert.equal(workbench.recentChats.some(entry => entry.session.sessionId === ref.sessionId), false);
    workbench.newChat();
    assert.equal(workbench.draft(), "my regular draft");
  } finally {
    workbench.dispose();
  }
});

test("an assistant claim that resolves to an existing chat never auto-sends the losing draft", async () => {
  const account = Object.assign(cloudAssistantAccount(), {
    assistant: async ({ op }: { op: string }) => ({
      session: op === "claim" ? { hostId, sessionId: sid(1) } : null, claimed: false,
    }),
  });
  const { workbench } = await workbenchWith(account);
  try {
    workbench.openAssistant();
    await tick();
    workbench.setDraft("my unsent question");
    assert.equal((await workbench.send()).kind, "failed");
    assert.deepEqual(workbench.selection, { kind: "chat", sessionId: sid(1) });
    assert.equal(workbench.draft(), "my unsent question");
    assert.deepEqual(account.commands, []);
  } finally {
    workbench.dispose();
  }
});

test("an assistant lookup that finishes after navigation never hijacks another chat", async () => {
  let release!: () => void;
  const paused = new Promise<void>(resolve => { release = resolve; });
  const account = Object.assign(cloudAssistantAccount(), {
    assistant: async () => {
      await paused;
      return { session: { hostId, sessionId: sid(1) }, claimed: false };
    },
  });
  const { workbench } = await workbenchWith(account);
  try {
    workbench.openAssistant();
    workbench.newChat();
    workbench.setDraft("unrelated draft");
    release();
    await tick();
    assert.deepEqual(workbench.selection, { kind: "new" });
    assert.equal(workbench.isAssistant, false);
    assert.equal(workbench.draft(), "unrelated draft");
    assert.deepEqual(account.commands, []);
  } finally {
    workbench.dispose();
  }
});

test("Ask Axo starts in Cloud with no physical hosts and never follows an editable Cloud label", async () => {
  const cloudId = sid(99);
  for (const physical of [false, true]) {
    const account = cloudAssistantAccount();
    const cloud = { ...account.hello.hosts[0]!, hostId: cloudId };
    account.hello.hosts = physical
      ? [{ ...cloud, hostId, hostKind: "macos", label: "Axo Cloud" }, cloud]
      : [cloud];
    account.hello.sessions = [];
    const ref = { hostId: cloudId, sessionId: sid(7) };
    Object.assign(account, { assistant: async ({ op }: { op: string }) => ({ session: op === "bind" ? ref : null, claimed: op === "claim" }) });
    const { workbench } = await workbenchWith(account);
    try {
      const ordinaryHost = workbench.openHostId;
      workbench.setDraft("My ordinary draft");
      workbench.openAssistant();
      await tick();
      workbench.chooseAgent("codex");
      workbench.chooseHost(hostId);
      assert.equal(workbench.openHost?.hostId, cloudId);
      assert.equal(workbench.newChatAgent, "pi");
      workbench.setDraft("Check on my projects");
      assert.equal(workbench.canSendToSelection, true);
      assert.equal((await workbench.send()).kind, "sent");
      assert.deepEqual(account.commands.map(call => call.method), ["axo.remote.session.create", "axo.remote.session.prompt"]);
      assert.ok(account.commands.every(call => (call.params.target as { hostId: string }).hostId === cloudId));
      assert.equal(workbench.isAssistant, true);
      workbench.newChat();
      assert.equal(workbench.openHostId, ordinaryHost);
      assert.equal(workbench.draft(), "My ordinary draft");
    } finally { workbench.dispose(); }
  }
});

test("Ask Axo fails closed without a Cloud host instead of creating on an online Mac", async () => {
  const account = Object.assign(new FakeAccount(), { assistant: async () => ({ session: null }) });
  const { workbench } = await workbenchWith(account);
  try {
    workbench.openAssistant();
    await tick();
    assert.equal(workbench.openHost, null);
    assert.equal(workbench.assistantReady, false);
    assert.match(workbench.assistantError!, /Axo Cloud is unavailable/);
    workbench.setDraft("Keep my question");
    assert.equal((await workbench.send()).kind, "failed");
    assert.equal(workbench.draft(), "Keep my question");
    assert.deepEqual(account.commands, []);
  } finally { workbench.dispose(); }
});

test("server-side assistant migration leaves the old physical chat and history available", async () => {
  const cloudId = sid(99);
  const account = new FakeAccount();
  account.records.set(sid(1), [said(1, "user", "Earlier on my Mac")]);
  account.hello.hosts.push({ ...account.hello.hosts[0]!, hostId: cloudId, hostKind: "cloud", label: "Axo Cloud" });
  let ref: { hostId: string; sessionId: string } | null = { hostId, sessionId: sid(1) };
  Object.assign(account, { assistant: async () => ({ session: ref }) });
  const { workbench } = await workbenchWith(account);
  try {
    workbench.openAssistant();
    await tick();
    assert.equal(workbench.selectedSession?.sessionId, sid(1));
    ref = null; // The account migrates its binding, not the old session or records.
    account.events.assistantChanged?.();
    await tick();
    assert.equal(workbench.isAssistant, true);
    assert.equal(workbench.openHost?.hostId, cloudId);
    assert.deepEqual(workbench.selection, { kind: "new", assistant: true });
    assert.equal(workbench.recentChats.some(entry => entry.session.sessionId === sid(1)), true);
    workbench.selectChat(hostId, sid(1));
    await tick();
    assert.equal(workbench.chat(sid(1)).transcript?.messages[0]?.text, "Earlier on my Mac");
    assert.equal(workbench.isAssistant, false);
    assert.deepEqual(account.commands, []);
  } finally { workbench.dispose(); }
});

test("Cloud catalogs and model switching use the existing remote protocol and provider failures keep the draft", async () => {
  const account = Object.assign(cloudAssistantAccount(), { assistant: async ({ op }: { op: string }) => ({ session: null, claimed: op === "claim" }) });
  const { workbench } = await workbenchWith(account);
  const models: PiModel[] = [{ provider: "openai", id: "gpt-5", name: "GPT-5", thinkingLevels: ["off", "high"] }];
  try {
    workbench.openAssistant();
    await tick();
    account.answers.set("axo.remote.agents.models", { models: [] });
    await workbench.loadDraftModels();
    assert.equal(workbench.assistantNeedsProvider, true);
    workbench.setDraft("My question");
    account.failNext = new AxoRpcError("provider missing", -32010);
    assert.equal((await workbench.send()).kind, "failed");
    assert.equal(workbench.draft(), "My question");
    assert.match(workbench.failure!, /Connect a cloud provider in Settings → Providers/);
    account.answers.set("axo.remote.agents.models", { models });
    await workbench.loadDraftModels();
    assert.equal(workbench.assistantNeedsProvider, false);
    assert.equal(workbench.chooseDraftModel(workbench.draftCatalogScope, models[0], "high"), true);
    workbench.selectChat(hostId, sid(1));
    account.answers.set("axo.remote.session.models", { models });
    await workbench.loadModels(sid(1));
    assert.deepEqual(workbench.chat(sid(1)).models, { kind: "loaded", items: models });
    assert.equal(await workbench.setModel(sid(1), { model: { provider: "openai", id: "gpt-5" } }), true);
    assert.deepEqual(account.commands.at(-1), { method: "axo.remote.session.model.set", params: {
      target: { hostId, hostGeneration }, sessionId: sid(1), model: { provider: "openai", id: "gpt-5" },
    } });
    account.failNext = new AxoRpcError("provider disconnected", -32010);
    assert.equal(await workbench.setModel(sid(1), { model: { provider: "openai", id: "gpt-5" } }), false);
    assert.match(workbench.failure!, /Connect a cloud provider in Settings → Providers/);
    assert.doesNotMatch(workbench.failure!, /your Mac/);
  } finally { workbench.dispose(); }
});

test("a minute of voice audio round trips in the Mac bridge format, malformed recordings fail closed", async () => {
  const { encodeVoiceRecording, decodeVoiceRecording, voiceRecordingLimit } = await import("../src/chat/voice-recording.ts");
  const pcm = new Float32Array(60 * 16_000);
  pcm.set([-2, -0.5, 0, 0.5, 2]);
  const wav = encodeVoiceRecording(pcm);
  assert.equal(wav.size, voiceRecordingLimit);
  const bytes = Buffer.from(await wav.arrayBuffer());
  const decoded = decodeVoiceRecording(bytes.toString("base64"));
  assert.equal(decoded?.type, "audio/wav");
  assert.deepEqual(Buffer.from(await decoded!.arrayBuffer()), bytes);
  assert.equal(bytes.readInt16LE(44), -32768);
  assert.equal(bytes.readInt16LE(52), 32767);
  bytes.writeUInt32LE(48000, 24);
  assert.equal(decodeVoiceRecording(bytes.toString("base64")), null);
  assert.equal(decodeVoiceRecording("!!invalid!!"), null);
  assert.equal(decodeVoiceRecording("a".repeat(3_000_000)), null);
});

test("project defaults select the right harness, provider and thinking before the first prompt only", async t => {
  for (const coordinator of [false, true]) {
    const account = new FakeAccount();
    const project = projectFixture();
    project.coordinatorModel = { agent: "codex", model: { provider: "primary", id: "model" }, thinkingLevel: "high" };
    project.sessionModel = { agent: "opencode", model: { provider: "local", id: "model" }, thinkingLevel: "low" };
    const other = { ...projectFixture(), id: sid(52), name: "Other", sessions: [] };
    const expected = coordinator ? project.coordinatorModel : project.sessionModel;
    const ref = { hostId, sessionId: sid(7) };
    account.projects = async request => {
      if (request.op === "list") return { revision: 1, projects: [project, other] };
      assert.equal(request.op, coordinator ? "coordinate" : "move");
      const filed = { ...project, sessions: [...project.sessions, ref], coordinator: coordinator ? ref : undefined };
      return { revision: 2, projects: [filed, other] };
    };
    account.answers.set("axo.remote.session.models", { models: [
      { provider: "primary", id: "model", name: "Reasoner", thinkingLevels: ["high"] },
      { provider: "local", id: "model", name: "Worker", thinkingLevels: ["low"] },
    ] });
    const { workbench } = await workbenchWith(account);
    t.after(() => workbench.dispose());
    workbench.newChat(null, project.id, coordinator);
    assert.equal(workbench.newChatAgent, expected.agent);
    assert.equal(workbench.draftModelChoice?.model.provider, expected.model?.provider);
    workbench.newChat(null, other.id);
    assert.equal(workbench.newChatAgent, "pi");
    assert.equal(workbench.draftModelChoice, undefined);
    workbench.newChat();
    assert.equal(workbench.newChatAgent, "pi");
    assert.equal(workbench.draftModelChoice, undefined);
    workbench.newChat(null, project.id, coordinator);
    workbench.setDraft("Start");
    assert.equal((await workbench.send()).kind, "sent");
    assert.deepEqual(account.commands.map(call => call.method), [
      "axo.remote.session.create", "axo.remote.session.models", "axo.remote.session.model.set", "axo.remote.session.prompt",
    ]);
    assert.equal(account.commands[0]?.params.agent, expected.agent);
    assert.deepEqual(account.commands[2]?.params, { target: { hostId, hostGeneration }, sessionId: sid(7),
      model: expected.model, thinkingLevel: expected.thinkingLevel });
    workbench.setDraft("Continue");
    assert.equal((await workbench.send()).kind, "sent");
    assert.equal(account.commands.filter(call => call.method.endsWith("model.set")).length, 1);
  }
});

test("missing project harness or unsupported thinking never falls back or sends a prompt", async t => {
  const account = new FakeAccount();
  const project = projectFixture();
  project.sessionModel = { agent: "codex", model: { provider: "primary", id: "model" }, thinkingLevel: "high" };
  account.projects = async request => request.op === "list"
    ? { revision: 1, projects: [project] }
    : { revision: 2, projects: [{ ...project, sessions: [...project.sessions, { hostId, sessionId: sid(7) }] }] };
  const { workbench } = await workbenchWith(account);
  t.after(() => workbench.dispose());
  workbench.newChat(null, project.id);
  workbench.setDraft("Keep this");
  account.answers.set("axo.remote.agents.list", { agents: ["pi"] });
  await workbench.refreshAvailableCodingAgents();
  assert.equal(workbench.newChatAgent, "codex");
  assert.equal(workbench.canSendDraft, false);
  assert.equal((await workbench.send()).kind, "failed");
  assert.equal(account.commands.some(call => call.method.endsWith("session.create")), false);
  account.answers.set("axo.remote.agents.list", { agents: ["pi", "codex"] });
  await workbench.refreshAvailableCodingAgents();
  account.answers.set("axo.remote.session.models", { models: [
    { provider: "primary", id: "model", name: "Worker", thinkingLevels: ["low"] },
  ] });
  assert.equal((await workbench.send()).kind, "failed");
  assert.equal(workbench.draft(), "Keep this");
  assert.equal(account.commands.some(call => call.method.endsWith("session.prompt")), false);
  assert.match(workbench.failure ?? "", /thinking level is unavailable/);
});

test("project roles keep the draft on its chosen machine and never leak into another role", async t => {
  const account = new FakeAccount();
  account.hello.hosts.push({ ...account.hello.hosts[0], ...forkTarget, label: "Laptop" });
  const project = projectFixture();
  project.coordinatorModel = { agent: "codex", model: { provider: "primary", id: "model" } };
  account.projects = async request => {
    if (request.op === "list") return { revision: 1, projects: [project] };
    const coordinator = { hostId: forkTarget.hostId, sessionId: sid(7) };
    assert.deepEqual(request, { op: "coordinate", revision: 1, id: project.id, sessions: [coordinator] });
    return { revision: 2, projects: [{ ...project, coordinator, sessions: [...project.sessions, coordinator] }] };
  };
  const { workbench } = await workbenchWith(account);
  t.after(() => workbench.dispose());
  workbench.newChat(null, project.id, true);
  workbench.setDraft("Coordinate");
  workbench.chooseHost(forkTarget.hostId);
  account.answers.set("axo.remote.agents.list", { agents: ["codex", "opencode"] });
  await workbench.refreshAvailableCodingAgents();
  const configuredScope = workbench.draftCatalogScope;
  workbench.newChat(forkTarget.hostId, project.id);
  assert.equal(workbench.draft(), "");
  assert.equal(workbench.newChatAgent, "codex", "unconfigured role falls back to a locally available harness");
  assert.equal(workbench.draftModelChoice, undefined);
  assert.notEqual(workbench.draftCatalogScope, configuredScope);
  workbench.newChat(null, project.id, true);
  assert.equal(workbench.draft(), "Coordinate");
  account.answers.set("axo.remote.session.models", { models: [
    { provider: "primary", id: "model", name: "Reasoner", thinkingLevels: [] },
  ] });
  assert.equal((await workbench.send()).kind, "sent");
  for (const command of account.commands) assert.deepEqual(command.params.target, forkTarget);
  workbench.newChat(hostId);
  assert.equal(workbench.newChatAgent, "pi");
  assert.equal(workbench.draftModelChoice, undefined);
});

test("draft project selection preserves identity, text and existing workspace drafts", async t => {
  const account = new FakeAccount(), project = projectFixture();
  account.projects = async () => ({ revision: 1, projects: [project, { ...project, id: sid(52), archived: true }] });
  const { workbench } = await workbenchWith(account);
  t.after(() => workbench.dispose());
  workbench.newChat(null, project.id);
  assert.equal(workbench.newProjectId, project.id, "workspace preselects its project");
  workbench.setDraft("Workspace draft");
  workbench.newChat();
  assert.equal(workbench.newProjectId, null, "global New chat is unfiled");
  workbench.setDraft("Global draft");
  const key = workbench.selectedDraftKey;
  workbench.chooseDraftProject(project.id);
  assert.equal(workbench.newProjectId, project.id);
  assert.equal(workbench.draft(), "Global draft");
  assert.equal(workbench.selectedDraftKey, key, "uploads and dictation retain their destination");
  workbench.chooseDraftProject(sid(52));
  assert.equal(workbench.newProjectId, project.id, "archived projects cannot be selected");
  workbench.chooseDraftProject(null);
  assert.equal(workbench.newProjectId, null);
  assert.equal(workbench.draft(), "Global draft");
  workbench.newChat(null, project.id);
  assert.equal(workbench.draft(), "Workspace draft", "another scoped draft is never overwritten");
  workbench.chooseDraftProject(null);
  assert.equal(workbench.draft(), "Workspace draft");
});

test("global drafts prefer the last online host and reject an offline destination", async t => {
  const account = new FakeAccount();
  account.hello.hosts.push({ ...account.hello.hosts[0], ...forkTarget, label: "Laptop", online: false });
  const { workbench } = await workbenchWith(account);
  t.after(() => workbench.dispose());
  workbench.newChat();
  workbench.setDraft("Keep this");
  workbench.chooseHost(forkTarget.hostId);
  assert.equal(workbench.openHostId, hostId);
  assert.equal(workbench.draft(), "Keep this");
  workbench.newChat(forkTarget.hostId);
  workbench.newChat();
  assert.equal(workbench.openHostId, hostId, "a global draft falls back to an online host");
  assert.equal(workbench.newProjectId, null);
});

test("New Project callback selects the created project only in its original draft", async t => {
  const account = new FakeAccount(), project = projectFixture();
  account.projects = async () => ({ revision: 1, projects: [project] });
  const { workbench } = await workbenchWith(account);
  t.after(() => workbench.dispose());
  workbench.newChat();
  workbench.setDraft("Keep these words");
  const created = workbench.onDraftProjectCreated();
  created(project.id);
  assert.equal(workbench.newProjectId, project.id);
  assert.equal(workbench.draft(), "Keep these words");
  const abandoned = workbench.onDraftProjectCreated();
  workbench.newChat();
  abandoned(project.id);
  assert.equal(workbench.newProjectId, null);
  workbench.openAssistant();
  workbench.chooseDraftProject(project.id);
  assert.equal(workbench.newProjectId, null, "Ask Axo never gets project filing");
});

test("project defaults follow selection unless this draft has a manual model", async t => {
  const account = new FakeAccount(), project = projectFixture();
  project.sessionModel = { agent: "opencode", model: { provider: "local", id: "project" } };
  account.projects = async () => ({ revision: 1, projects: [project] });
  const manual = { provider: "openai", id: "manual", name: "My model", thinkingLevels: [] };
  account.answers.set("axo.remote.agents.models", { models: [manual] });
  const { workbench } = await workbenchWith(account);
  t.after(() => workbench.dispose());
  workbench.newChat();
  workbench.chooseDraftProject(project.id);
  assert.equal(workbench.newChatAgent, "opencode");
  assert.equal(workbench.draftModelChoice?.model.id, "project");
  workbench.chooseDraftProject(null);
  await workbench.loadDraftModels();
  assert.equal(workbench.chooseDraftModel(workbench.draftCatalogScope, manual), true);
  workbench.chooseDraftProject(project.id);
  assert.equal(workbench.newChatAgent, "pi");
  assert.equal(workbench.draftModelChoice?.model.id, "manual");
  workbench.chooseDraftProject(null);
  assert.equal(workbench.draftModelChoice?.model.id, "manual");
});

test("draft host and project choice files on the selected host before prompting", async t => {
  const account = new FakeAccount(), project = projectFixture();
  account.hello.hosts.push({ ...account.hello.hosts[0], ...forkTarget, label: "Laptop" });
  const ref = { hostId: forkTarget.hostId, sessionId: sid(7) };
  let filed = false;
  account.projects = async request => {
    if (request.op === "list") return { revision: 1, projects: [project] };
    assert.deepEqual(request, { op: "move", id: project.id, revision: 1, sessions: [ref] });
    assert.equal(account.commands.some(call => call.method.endsWith("session.prompt")), false);
    filed = true;
    return { revision: 2, projects: [{ ...project, sessions: [...project.sessions, ref] }] };
  };
  const { workbench } = await workbenchWith(account);
  t.after(() => workbench.dispose());
  workbench.newChat();
  workbench.setDraft("Start on the laptop");
  workbench.chooseDraftProject(project.id);
  workbench.chooseHost(forkTarget.hostId);
  assert.equal(workbench.draft(), "Start on the laptop");
  assert.equal(workbench.newProjectId, project.id);
  assert.equal((await workbench.send()).kind, "sent");
  assert.ok(filed);
  assert.equal(workbench.projectOf(ref)?.id, project.id);
  assert.equal(account.commands.find(call => call.method.endsWith("session.create"))?.params.target.hostId, forkTarget.hostId);
});

// MARK: - Premature idle/ready regressions

test("openChat uses live session status after open() resolves and keeps active progress", async t => {
  const account = new FakeAccount();
  account.records.set(sid(1), [said(1, "user", "Run the tests")]);
  account.openProgress.set(sid(1), [{
    slot: "message",
    snapshot: { message: { role: "assistant", timestamp: 5000, content: [{ type: "text", text: "Running now..." }] } },
  }]);
  let releaseOpen!: () => void;
  account.openGate = new Promise<void>(resolve => { releaseOpen = resolve; });
  const { workbench } = await workbenchWith(account);
  t.after(() => workbench.dispose());

  // Session starts ready when selectChat begins open().
  const opening = workbench.openChat(sid(1));
  // While open() is in flight, the host transitions the session to working.
  account.events.sessions?.(hostId, [{ ...account.hello.sessions[0]!, status: "working" }]);
  releaseOpen();
  await opening;

  const chat = workbench.chat(sid(1));
  assert.equal(chat.transcript?.working, true, "stale pre-open ready status must not overwrite live working status");
  assert.equal(chat.transcript?.live.length, 1, "active live progress returned by open() must not be wiped");
  assert.equal(workbench.isSessionWorking(sid(1)), true);
});

const msgRecord = (cursor: number, payload: Record<string, unknown>): ClientRecord => ({
  cursor,
  id: typeof payload.id === "string" ? payload.id : `e-${cursor}`,
  format: "pi/3",
  line: JSON.stringify(payload),
});

test("openChat keeps working when open() returns active live progress despite stale ready status", async t => {
  const account = new FakeAccount();
  account.records.set(sid(1), [
    said(1, "user", "Run build"),
    msgRecord(2, {
      type: "message",
      id: "e-2",
      message: {
        role: "assistant",
        stopReason: "toolUse",
        content: [{ type: "toolCall", id: "tc-1", name: "bash", arguments: { command: "pnpm build" } }],
      },
    }),
  ]);
  account.openProgress.set(sid(1), [{
    slot: "tc-1",
    snapshot: { toolCallId: "tc-1", partialResult: { content: [{ type: "text", text: "compiling..." }] } },
  }]);
  const { workbench } = await workbenchWith(account);
  t.after(() => workbench.dispose());

  workbench.selectChat(hostId, sid(1));
  await tick();

  const chat = workbench.chat(sid(1));
  assert.equal(chat.transcript?.working, true);
  assert.equal(chat.transcript?.hasRunningTools, true);
  assert.equal(chat.transcript?.hasLiveProgress, true);
  assert.equal(workbench.isSessionWorking(sid(1)), true);
  const entry = workbench.recentChats.find(e => e.session.sessionId === sid(1))!;
  assert.deepEqual(
    sessionActivity(entry, new Set(), new Set(workbench.workingSessionIds)),
    { status: "working", working: true },
  );
});

test("live tool-call turn stays working through duplicate ready notices until terminal reply or working->ready", async t => {
  const account = new FakeAccount();
  account.records.set(sid(1), [said(1, "user", "Earlier"), said(2, "assistant", "Earlier done")]);
  const { workbench } = await workbenchWith(account);
  t.after(() => workbench.dispose());

  workbench.selectChat(hostId, sid(1));
  await tick();
  const chat = workbench.chat(sid(1));
  assert.equal(chat.transcript?.working, false);

  // User prompt + assistant toolCall land via durable append while ephemeral status("working") lagged/dropped.
  account.push(sid(1), [
    said(3, "user", "Run tests"),
    msgRecord(4, {
      type: "message",
      id: "e-4",
      message: {
        role: "assistant",
        stopReason: "toolUse",
        content: [{ type: "toolCall", id: "tc-run", name: "bash", arguments: { command: "sleep 5" } }],
      },
    }),
  ]);
  assert.equal(chat.transcript?.working, true);
  assert.equal(chat.transcript?.hasRunningTools, true);
  assert.equal(workbench.isSessionWorking(sid(1)), true);

  // A duplicate ready notice (e.g. head/metadata update before status("working") arrived) must not flip to idle.
  account.events.sessions?.(hostId, [{ ...account.hello.sessions[0]!, head: 4, status: "ready" }]);
  assert.equal(chat.transcript?.working, true, "duplicate ready notice must not clear inferred running tools");
  assert.equal(workbench.isSessionWorking(sid(1)), true);

  // Tool finishes; turn is now awaiting follow-up assistant reply — still working.
  account.push(sid(1), [
    msgRecord(5, {
      type: "message",
      id: "e-5",
      message: {
        role: "toolResult",
        toolCallId: "tc-run",
        content: [{ type: "text", text: "all green" }],
      },
    }),
  ]);
  assert.equal(chat.transcript?.hasRunningTools, false);
  assert.equal(chat.transcript?.hasUnsettledTurn, true);
  assert.equal(chat.transcript?.working, true);
  account.events.sessions?.(hostId, [{ ...account.hello.sessions[0]!, head: 5, status: "ready" }]);
  assert.equal(chat.transcript?.working, true, "still awaiting final assistant reply after toolResult");

  // Terminal assistant reply settles the inferred working state cleanly.
  account.push(sid(1), [
    msgRecord(6, {
      type: "message",
      id: "e-6",
      message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "All tests passed." }] },
    }),
  ]);
  assert.equal(chat.transcript?.hasUnsettledTurn, false);
  assert.equal(chat.transcript?.working, false);
  assert.equal(workbench.isSessionWorking(sid(1)), false);
});

test("authoritative working->ready and unavailable transitions always settle working state", async t => {
  const account = new FakeAccount();
  account.records.set(sid(1), [said(1, "user", "Start")]);
  const { workbench } = await workbenchWith(account);
  t.after(() => workbench.dispose());

  workbench.selectChat(hostId, sid(1));
  await tick();
  const chat = workbench.chat(sid(1));

  account.events.sessions?.(hostId, [{ ...account.hello.sessions[0]!, status: "working" }]);
  account.push(sid(1), [
    msgRecord(2, {
      type: "message",
      id: "e-2",
      message: {
        role: "assistant",
        stopReason: "toolUse",
        content: [{ type: "toolCall", id: "tc-abort", name: "bash", arguments: { command: "long" } }],
      },
    }),
  ]);
  assert.equal(chat.transcript?.working, true);

  // Authoritative working -> ready clears working (e.g. after Stop/abort).
  account.events.sessions?.(hostId, [{ ...account.hello.sessions[0]!, status: "ready" }]);
  assert.equal(chat.transcript?.working, false);
  assert.equal(workbench.isSessionWorking(sid(1)), false);

  // Inferred working from live progress is also cleared by unavailable.
  account.events.progress?.(sid(1), "message", { message: { role: "assistant", timestamp: 9000, content: [{ type: "text", text: "Hi" }] } });
  assert.equal(chat.transcript?.working, true);
  account.events.sessions?.(hostId, [{ ...account.hello.sessions[0]!, status: "unavailable" }]);
  assert.equal(chat.transcript?.working, false);
  assert.equal(workbench.isSessionWorking(sid(1)), false);
});

test("sessionActivity and groupOf treat starting and local working sessions as working/active", () => {
  const host = { hostId, hostGeneration: "gen-1", label: "Studio", status: "online" as const, lastSeenAt: "", sessions: [] };
  const offlineHost = { ...host, status: "offline" as const };
  const baseSession = {
    sessionId: sid(1), name: "Build", emoji: null, folderName: "axo", hasAgent: true, agent: "pi" as const,
    createdAt: 1, lastMessageAt: 1, updatedAt: 1, head: 1, archived: false, status: "ready" as const,
  };
  const pins = new SessionPins([]);
  const seen = new SessionSeen(0, {});
  const state = { pins, seen, now: 1_000_000_000, settings: defaultGrouping };

  assert.deepEqual(sessionActivity({ host, session: { ...baseSession, status: "starting" } }), { status: "starting", working: true });
  assert.equal(groupOf({ host, session: { ...baseSession, status: "starting" } }, state), "active");

  const running = new Set([sid(1)]);
  assert.deepEqual(sessionActivity({ host, session: baseSession }, undefined, running), { status: "working", working: true });
  assert.equal(groupOf({ host, session: baseSession }, { ...state, working: running }), "active");

  assert.deepEqual(sessionActivity({ host, session: baseSession }, new Set([sid(1)]), running), { status: "needsAttention", working: true });
  assert.deepEqual(sessionActivity({ host: offlineHost, session: baseSession }, undefined, running), { status: "offline", working: false });
  assert.deepEqual(sessionActivity({ host, session: { ...baseSession, status: "unavailable" } }, undefined, running), { status: "unavailable", working: false });
});

test("scroll-follow preserves following across zoom drift, clamped shrinks, and non-scrolling gestures", () => {
  assert.equal(isAtScrollEnd(1.1), true);
  assert.equal(followsAfterScroll({ wasFollowing: true, previousTop: 1850.9, top: 1810.9, fromEnd: 1.091 }), true);
  assert.equal(followsAfterScroll({ wasFollowing: true, previousTop: 1200, top: 1160, fromEnd: 90, clampedShrink: true }), true);
  assert.equal(followsAfterScroll({ wasFollowing: true, previousTop: 1200, top: 1120, fromEnd: 80 }), false);
  assert.equal(followsAfterScroll({ wasFollowing: false, previousTop: 400, top: 400, fromEnd: 600 }), false);

  const wheel = { deltaX: 0, deltaY: -25, ctrlKey: false, defaultPrevented: false, scrollTop: 300, scrollHeight: 1200, clientHeight: 700, nestedCanScrollUp: false };
  assert.equal(canLeaveEndOnWheel(wheel), true);
  assert.equal(canLeaveEndOnWheel({ ...wheel, scrollTop: 0, scrollHeight: 700 }), false);
  assert.equal(canLeaveEndOnWheel({ ...wheel, ctrlKey: true }), false);
  assert.equal(canLeaveEndOnWheel({ ...wheel, deltaX: 30, deltaY: -2 }), false);
  assert.equal(canLeaveEndOnWheel({ ...wheel, nestedCanScrollUp: true }), false);

  const touch = { dx: 0, dy: 14, scrollTop: 300, scrollHeight: 1200, clientHeight: 700, nestedCanScrollUp: false };
  assert.equal(canLeaveEndOnTouch(touch), true);
  assert.equal(canLeaveEndOnTouch({ ...touch, scrollTop: 0, scrollHeight: 700 }), false);
  assert.equal(canLeaveEndOnTouch({ ...touch, dx: 24, dy: 8 }), false);
  assert.equal(canLeaveEndOnTouch({ ...touch, nestedCanScrollUp: true }), false);
});

test("live streaming thinking does not raise hasQueuedBacklog while multi-message floods do", () => {
  const transcript = transcriptOf([said(1, "user", "Explain this")]);
  const feed = feedOf(transcript);
  transcript.progress("message", {
    message: { role: "assistant", timestamp: 500, content: [{ type: "thinking", thinking: "Step 1: analyzing the layout carefully" }] },
  });
  feed.update(transcript, []);
  assert.equal(feed.hasRevealBacklog, true);
  assert.equal(feed.hasQueuedBacklog, false, "a single streaming thinking block is live, not a queued backlog");

  // Transitioning from thinking to the reply text in the same turn holds at most 1 row briefly.
  transcript.progress("message", {
    message: {
      role: "assistant", timestamp: 500,
      content: [{ type: "thinking", thinking: "Step 1: analyzing the layout carefully" }, { type: "text", text: "Here is the answer." }],
    },
  });
  feed.update(transcript, []);
  assert.equal(feed.hasQueuedBacklog, false);

  // A multi-message burst holds >= 2 rows behind the reveal and surfaces Jump.
  transcript.append([
    said(2, "assistant", "First queued reply", { timestamp: 501 }),
    said(3, "assistant", "Second queued reply", { timestamp: 502 }),
    said(4, "assistant", "Third queued reply", { timestamp: 503 }),
  ]);
  feed.update(transcript, []);
  assert.equal(feed.hasQueuedBacklog, true);
  feed.fastForward();
  assert.equal(feed.hasQueuedBacklog, false);
  assert.equal(feed.hasRevealBacklog, false);
  feed.dispose();
});

test("superseded thinking blocks finish immediately without blocking 20 thinking turns or the final reply", () => {
  const transcript = transcriptOf([said(1, "user", "Analyze 20 steps")]);
  const feed = feedOf(transcript);
  let cursor = 2;
  for (let i = 1; i <= 20; i++) {
    transcript.append([
      said(cursor++, "assistant", [
        { type: "thinking", thinking: `Thought ${i}: inspecting module ${i}` },
        { type: "toolCall", id: `tc-${i}`, name: "read", arguments: { path: `src/m${i}.ts` } },
      ], { timestamp: 1000 + i }),
    ]);
  }
  transcript.append([said(cursor++, "assistant", "Final summary after 20 steps.", { timestamp: 2000 })]);
  feed.update(transcript, []);
  assert.equal(feed.hasQueuedBacklog, false, "superseded thinking blocks must not build a Jump backlog");
  // All 20 thinking blocks + 20 tool calls + the final assistant reply are immediately present.
  assert.equal(feed.items.length, 1 + 40 + 1);
  assert.equal(feed.items.at(-1)?.row.kind === "message" ? feed.items.at(-1)!.row.message.text : null, "Final summary after 20 steps.");
  // Superseded thinking rows show whole (revealed === null); only the final assistant reply reveals.
  const thinkingRows = feed.items.filter(item => item.row.kind === "message" && item.row.message.role === "thinking");
  assert.equal(thinkingRows.length, 20);
  assert.ok(thinkingRows.every(item => item.revealed === null), "all superseded thinking blocks render whole immediately");
  assert.ok(feed.items.at(-1)?.revealed !== null, "the final assistant reply still reveals smoothly");
  feed.dispose();
});

test("projectArchiveFallback prefers coordinator, then workspace order, then project new chat", () => {
  const secondHostId = sid(90);
  const mkHost = (id: string, sessions: Session[]) => ({
    hostId: id, hostGeneration, label: id === hostId ? "Desk Mac" : "Starbase", status: "online" as const, lastSeenAt: 0, sessions,
  });
  const mkSession = (h: string, id: string, name: string, extra: Partial<Session> = {}): Session => ({
    hostId: h, sessionId: id, name, emoji: null, folderName: null, hasAgent: true,
    createdAt: 100, lastMessageAt: 100, archived: false, status: "ready", ...extra,
  });
  const coord = mkSession(secondHostId, sid(1), "Coordinator", { lastMessageAt: 100 });
  const sub = mkSession(hostId, sid(2), "Subagent", { lastMessageAt: 500 });
  const workingZulu = mkSession(hostId, sid(3), "Zulu worker", { status: "working", lastMessageAt: 200 });
  const workingAlpha = mkSession(hostId, sid(4), "Alpha worker", { status: "working", lastMessageAt: 150 });
  const idleNew = mkSession(hostId, sid(5), "Idle recent", { lastMessageAt: 400 });
  const idleOld = mkSession(hostId, sid(6), "Idle old", { lastMessageAt: 50 });
  const hosts = [mkHost(hostId, [sub, workingZulu, workingAlpha, idleNew, idleOld]), mkHost(secondHostId, [coord])];
  const entries = recentChatList(hosts);
  const project: Project = {
    id: sid(70), name: "Axo", icon: "bolt", instructions: "", pinned: true, archived: false,
    coordinator: { hostId: secondHostId, sessionId: sid(1) },
    sessions: [
      { hostId: secondHostId, sessionId: sid(1) },
      { hostId, sessionId: sid(2) },
      { hostId, sessionId: sid(3) },
      { hostId, sessionId: sid(4) },
      { hostId, sessionId: sid(5) },
      { hostId, sessionId: sid(6) },
    ],
  };

  assert.deepEqual(
    projectArchiveFallback(project, entries, { hostId, sessionId: sid(2) }),
    { kind: "chat", hostId: secondHostId, sessionId: sid(1) },
    "prefers active coordinator even across hosts and ahead of working subagents",
  );
  assert.deepEqual(
    projectArchiveFallback({ ...project, coordinator: undefined }, entries, { hostId, sessionId: sid(2) }),
    { kind: "chat", hostId, sessionId: sid(4) },
    "without coordinator, picks Working alphabetically before Idle",
  );
  assert.deepEqual(
    projectArchiveFallback(project, entries, { hostId: secondHostId, sessionId: sid(1) }, new Set([sid(6)])),
    { kind: "chat", hostId, sessionId: sid(6) },
    "when coordinator itself is archived, Needs you leads Working and Idle",
  );
  assert.deepEqual(
    projectArchiveFallback(
      { ...project, coordinator: undefined, sessions: [{ hostId, sessionId: sid(2) }, { hostId, sessionId: sid(5) }, { hostId, sessionId: sid(6) }] },
      entries,
      { hostId, sessionId: sid(2) },
    ),
    { kind: "chat", hostId, sessionId: sid(5) },
    "among Idle sessions, picks most recently active",
  );
  assert.deepEqual(
    projectArchiveFallback(
      { ...project, coordinator: { hostId: secondHostId, sessionId: sid(99) }, sessions: [{ hostId, sessionId: sid(2) }] },
      entries,
      { hostId, sessionId: sid(2) },
    ),
    { kind: "new", projectId: project.id },
    "when coordinator is absent/archived and no active members remain, stays in project new chat",
  );
  assert.equal(projectArchiveFallback({ ...project, archived: true }, entries, { hostId, sessionId: sid(2) }), null);
  assert.equal(projectArchiveFallback(undefined, entries, { hostId, sessionId: sid(2) }), null);
});

test("archive inside a project navigates to coordinator, next active session, or project new chat, and never disrupts non-open archives", async () => {
  const starbaseId = sid(88);
  const starbaseGen = sid(89);
  const account = new FakeAccount();
  account.hello.hosts = [
    { hostId, hostGeneration, label: "Desk Mac", online: true, lastSeenAt: 0 },
    { hostId: starbaseId, hostGeneration: starbaseGen, label: "Starbase", online: true, lastSeenAt: 0 },
  ];
  const sCoord = clientSession(1, { hostId: starbaseId, metadata: { ...clientSession(1).metadata, name: "Coordinator", lastMessageAt: 100 } });
  const sSubOpen = clientSession(2, { metadata: { ...clientSession(2).metadata, name: "Open subagent", lastMessageAt: 500 } });
  const sSubOther = clientSession(3, { metadata: { ...clientSession(3).metadata, name: "Other subagent", lastMessageAt: 450 } });
  const sWorking = clientSession(4, { status: "working", metadata: { ...clientSession(4).metadata, name: "Alpha working", lastMessageAt: 200 } });
  const sIdle = clientSession(5, { metadata: { ...clientSession(5).metadata, name: "Idle member", lastMessageAt: 300 } });
  const sArchivedProj = clientSession(6, { metadata: { ...clientSession(6).metadata, name: "Old project chat", lastMessageAt: 250 } });
  account.hello.sessions = [sCoord, sSubOpen, sSubOther, sWorking, sIdle, sArchivedProj];

  const activeProject: Project = {
    id: sid(71), name: "Axo", icon: "bolt", instructions: "", pinned: true, archived: false,
    coordinator: { hostId: starbaseId, sessionId: sid(1) },
    sessions: [
      { hostId: starbaseId, sessionId: sid(1) },
      { hostId, sessionId: sid(2) },
      { hostId, sessionId: sid(3) },
    ],
  };
  const noCoordProject: Project = {
    id: sid(72), name: "NoCoord", icon: "cube", instructions: "", pinned: false, archived: false,
    sessions: [{ hostId, sessionId: sid(4) }, { hostId, sessionId: sid(5) }],
  };
  const archivedProject: Project = {
    id: sid(73), name: "ArchivedProj", icon: "folder", instructions: "", pinned: false, archived: true,
    sessions: [{ hostId, sessionId: sid(6) }],
  };
  account.projects = async () => ({ revision: 1, projects: [activeProject, noCoordProject, archivedProject] });

  const { workbench } = await workbenchWith(account);
  await tick();

  const findEntry = (id: string) => {
    const entry = workbench.recentChats.find(candidate => candidate.session.sessionId === id);
    assert.ok(entry, `expected session ${id} in recentChats`);
    return entry;
  };

  // 1. Archiving a *non-open* subagent does not change the active selection.
  workbench.selectChat(hostId, sid(2));
  await tick();
  account.answers.set("axo.remote.session.close", { closed: true, sessionId: sid(3) });
  assert.equal(await workbench.archive(findEntry(sid(3))), true);
  assert.equal(workbench.openHostId, hostId);
  assert.deepEqual(workbench.selection, { kind: "chat", sessionId: sid(2) });

  // 2. Archiving the *open* subagent navigates to the project's coordinator (even on another host).
  account.answers.set("axo.remote.session.close", { closed: true, sessionId: sid(2) });
  assert.equal(await workbench.archive(findEntry(sid(2))), true);
  assert.equal(workbench.openHostId, starbaseId);
  assert.deepEqual(workbench.selection, { kind: "chat", sessionId: sid(1) });

  // 3. In a project without a coordinator, archiving the open Idle session lands on the Working session.
  workbench.selectChat(hostId, sid(5));
  await tick();
  account.answers.set("axo.remote.session.close", { closed: true, sessionId: sid(5) });
  assert.equal(await workbench.archive(findEntry(sid(5))), true);
  assert.equal(workbench.openHostId, hostId);
  assert.deepEqual(workbench.selection, { kind: "chat", sessionId: sid(4) });

  // 4. Archiving the last remaining session in that project stays in the project's New Chat.
  account.answers.set("axo.remote.session.close", { closed: true, sessionId: sid(4) });
  assert.equal(await workbench.archive(findEntry(sid(4))), true);
  assert.deepEqual(workbench.selection, { kind: "new", projectId: noCoordProject.id });
  assert.equal(workbench.newProjectId, noCoordProject.id);

  // 5. Archiving an open session in an archived project falls back to global New Chat.
  workbench.selectChat(hostId, sid(6));
  await tick();
  account.answers.set("axo.remote.session.close", { closed: true, sessionId: sid(6) });
  assert.equal(await workbench.archive(findEntry(sid(6))), true);
  assert.deepEqual(workbench.selection, { kind: "new" });
  assert.equal(workbench.newProjectId, null);

  workbench.dispose();
});

test("sessionDuration measures working time when working, idle time when idle, and falls back for pre-migration rows", () => {
  const now = Date.parse("2026-10-27T12:00:00Z");
  const twelveMinAgoIso = "2026-10-27T11:48:00.000Z";
  const threeHoursAgoIso = "2026-10-27T09:00:00.000Z";
  const freshMessageSec = Math.floor((now - 5_000) / 1000);

  // Working session with a fresh lastMessageAt (5s ago) still reports elapsed working time from statusChangedAt (12m ago).
  const working = sessionDuration(
    session(1, "Cinex", { status: "working", statusChangedAt: twelveMinAgoIso, lastMessageAt: freshMessageSec }),
    { status: "working", working: true },
    now,
  );
  assert.equal(working.kind, "working");
  assert.equal(working.label, "12m");
  assert.equal(working.title, "Working for 12m");
  assert.equal(working.since, Date.parse(twelveMinAgoIso));

  // Working < 1m shows compact "now" with crisp "<1m" tooltip.
  const justStarted = sessionDuration(
    session(2, "Quick", { status: "working", statusChangedAt: "2026-10-27T11:59:45.000Z" }),
    { status: "working", working: true },
    now,
  );
  assert.equal(justStarted.label, "now");
  assert.equal(justStarted.title, "Working for <1m");

  // Idle session reports elapsed idle time from statusChangedAt (3h ago), independent of createdAt/lastMessageAt.
  const idle = sessionDuration(
    session(3, "Settled", { status: "ready", statusChangedAt: threeHoursAgoIso, lastMessageAt: freshMessageSec }),
    { status: "ready", working: false },
    now,
  );
  assert.equal(idle.kind, "idle");
  assert.equal(idle.label, "3h");
  assert.equal(idle.title, "Idle for 3h");

  // Pre-migration session without statusChangedAt gracefully falls back to lastActivity(session).
  const preMigration = sessionDuration(
    session(4, "Legacy", { status: "ready", lastMessageAt: Math.floor((now - 2 * 3_600_000) / 1000) }),
    { status: "ready", working: false },
    now,
  );
  assert.equal(preMigration.kind, "idle");
  assert.equal(preMigration.label, "2h");
  assert.equal(preMigration.title, "Idle for 2h");

  // Purely optimistic local working state (before server status/statusChangedAt arrives) anchors at now rather than stale idle time.
  const optimistic = sessionDuration(
    session(5, "Optimistic", { status: "ready", statusChangedAt: threeHoursAgoIso }),
    { status: "working", working: true },
    now,
  );
  assert.equal(optimistic.kind, "working");
  assert.equal(optimistic.label, "now");
  assert.equal(optimistic.title, "Working for <1m");
  assert.equal(optimistic.since, now);
});

test("statusChangedAt survives workbench listing, live updates, and display cache persistence", async () => {
  const storage = cacheStorage();
  const workingSince = "2026-10-27T11:48:00.000Z";
  const idleSince = "2026-10-27T12:05:00.000Z";
  const account = new FakeAccount();
  account.hello.sessions = [
    clientSession(1, { status: "working", statusChangedAt: workingSince }),
  ];
  const { workbench } = await workbenchWith(account, undefined, undefined, new ChatCache("acct-duration", storage));
  assert.equal(workbench.hosts[0]?.sessions[0]?.statusChangedAt, workingSince);

  account.events.sessions?.(hostId, [
    clientSession(1, { status: "ready", statusChangedAt: idleSince }),
  ]);
  assert.equal(workbench.hosts[0]?.sessions[0]?.statusChangedAt, idleSince);

  workbench.flushCache();
  const cached = new ChatCache("acct-duration", storage).read();
  assert.equal(cached?.listing.sessions[0]?.statusChangedAt, idleSince);
  workbench.dispose();
});

test("workbench inherits global project defaults when project has none and lets project override global", async t => {
  const account = new FakeAccount();
  const inheritedProject = { ...projectFixture(), id: sid(91), name: "Inherited", sessions: [] };
  const overrideProject = {
    ...projectFixture(),
    id: sid(92),
    name: "Explicit",
    sessions: [],
    coordinatorModel: { agent: "opencode" as const, model: { provider: "local", id: "lead" }, thinkingLevel: "low" as const },
    sessionModel: { agent: "pi" as const, model: { provider: "primary", id: "fast" } },
  };
  account.projects = async () => ({ revision: 1, projects: [inheritedProject, overrideProject] });
  const { workbench } = await workbenchWith(account);
  t.after(() => workbench.dispose());

  workbench.setProjectDefaults({
    maximizeParallelism: true,
    instructions: "Always run tests.",
    coordinatorModel: { agent: "codex", model: { provider: "openai", id: "o3" }, thinkingLevel: "high" },
    sessionModel: { agent: "codex", model: { provider: "openai", id: "mini" }, thinkingLevel: "medium" },
  });

  // Inherited project uses Global Project Defaults for both coordinator and sessions
  workbench.newChat(null, inheritedProject.id, true);
  assert.deepEqual(workbench.projectModel, { agent: "codex", model: { provider: "openai", id: "o3" }, thinkingLevel: "high" });
  assert.equal(workbench.newChatAgent, "codex");

  workbench.newChat(null, inheritedProject.id, false);
  assert.deepEqual(workbench.projectModel, { agent: "codex", model: { provider: "openai", id: "mini" }, thinkingLevel: "medium" });
  assert.equal(workbench.newChatAgent, "codex");

  // Project with explicit models overrides Global Project Defaults
  workbench.newChat(null, overrideProject.id, true);
  assert.deepEqual(workbench.projectModel, overrideProject.coordinatorModel);
  assert.equal(workbench.newChatAgent, "opencode");

  workbench.newChat(null, overrideProject.id, false);
  assert.deepEqual(workbench.projectModel, overrideProject.sessionModel);
  assert.equal(workbench.newChatAgent, "pi");

  // Non-project draft does not inherit project defaults
  workbench.newChat();
  assert.equal(workbench.projectModel, undefined);
  assert.equal(workbench.newChatAgent, "pi");
});


