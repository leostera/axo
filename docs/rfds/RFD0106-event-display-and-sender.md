# RFD0106 - Event Display Metadata (`_meta["io.modelcontextprotocol/display"]`) & Protocol-Native `sender` on `agents_prompt`

- Feature Name: `event-display-and-sender`
- Status: Implemented
- Author: leostera
- Start Date: 2026-12-23
- Document Type: Design
- Related: [RFD0101](RFD0101-managed-agents-over-mcp.md), [RFD0105](RFD0105-mcpfs-events.md)

## Summary

Replace brittle server-specific UI heuristics and ad-hoc agent self-introductions with two small, protocol-native contracts:

1. **Event Display Metadata (`EventOccurrence._meta["io.modelcontextprotocol/display"]`)**: lets any SEP-3415 MCP event server supply a concise, sanitized presentation hint (`title`, optional `detail`, `tone`, `icon`, and `https://` `url`) so clients render rich collapsed badges for arbitrary servers without hardcoding per-server parsers, while keeping the full raw event payload intact for the LLM.
2. **Protocol-Native `sender` on `agents_prompt`**: adds an optional `sender: { id?, name?, emoji? }` object to `agents_prompt` in the `dev.leostera.mcp/managed-agents` draft specification so agent-to-agent messages carry explicit attribution across Cloud and fleet hosts without requiring daemon upgrades.

---

## 1. Event Display Metadata (`_meta["io.modelcontextprotocol/display"]`)

### Schema

Any SEP-3415 `EventOccurrence` (delivered via webhook or `events/poll`) MAY include `_meta["io.modelcontextprotocol/display"]`:

```ts
interface EventDisplayMeta {
  /** Single-line plain-text headline shown in the collapsed badge (1..120 chars). */
  title: string;
  /** Optional single-line secondary context/chip (1..80 chars). */
  detail?: string;
  /** Semantic severity/accent tone (default: "neutral"). */
  tone?: "neutral" | "info" | "success" | "warning" | "danger";
  /** One of 9 semantic icon tokens or a short emoji (<= 8 chars). */
  icon?:
    | "mail"
    | "bell"
    | "check"
    | "warning"
    | "clock"
    | "bolt"
    | "doc"
    | "folder"
    | "message"
    | string; // emoji <= 8 chars
  /** Optional safe https:// deep link rendered inside the expanded inspection card (<= 512 chars). */
  url?: string;
}
```

### Sanitization & Security

Untrusted upstream MCP servers produce `_meta["io.modelcontextprotocol/display"]`, so both Worker and Web enforce strict sanitization:

- **Control characters & length bounds**: strip C0/C1 control characters, Unicode line/paragraph separators, and bidi overrides; collapse inline whitespace; enforce `title <= 120`, `detail <= 80`, `emoji <= 8`, `url <= 512`. Missing or empty `title` invalidates the display object and triggers graceful fallback.
- **Enum & emoji validation**: unknown `tone` values are ignored (defaulting to `"neutral"`). `icon` must match one of the 9 semantic tokens or be a single emoji token (`<= 8` chars, containing `\p{Extended_Pictographic}`, with no whitespace or ASCII alphanumerics/HTML delimiters).
- **HTTPS-only URLs**: `url` must parse with `new URL(...)`, have `protocol === "https:"`, a non-empty hostname, no whitespace/control characters, and length `<= 512`. Schemes such as `javascript:`, `data:`, `file:`, and `http:` are rejected.
- **Header-spoofing prevention**: when formatting `[mcpfs event: ...]` prompts in `packages/axo-api-worker/src/mcpfs/events.ts`, metadata header values encode `%` (`%25`) and `|` (`%7C`) so no untrusted field (`id`, `uri`, `label`, `displayTitle`, `displayDetail`, etc.) can inject synthetic ` | key=value` segments or break out of the header line. The full `data` JSON block remains untouched for the LLM.

### Rendering Precedence

In Axo Web (`packages/axo-web-app/src/chat/system-events.ts` and `system-event-pill.tsx`):

1. If sanitized server-provided `display` metadata is present, render it **first**:
   - Title: `<Server>: <display.title>`, omitting the `<Server>: ` prefix when `display.title` already starts with the server name.
   - Detail: `display.detail` (rendered as a compact tag chip when short/token-like, or separated by `·`).
   - Tone: `neutral`, `info`, `success`, `warning`, or `danger` (mapped to danger/error styling).
   - Icon: semantic icon token (`message` maps to the speech-bubble icon) or rendered emoji glyph.
   - URL: rendered inside the expanded inspection card footer as an external `Open ↗` link (`target="_blank" rel="noopener noreferrer"`).
2. If no valid `display` metadata is present, fall back seamlessly to the existing per-event heuristics.

---

## 2. Protocol-Native `sender` on `agents_prompt`

### Draft Spec Extension (`dev.leostera.mcp/managed-agents`)

`agents_prompt` in `mcp/managed-agents/schema/draft/schema.ts` and `specification/draft/managed-agents.md` adds an optional `sender` input field (frozen `2026-12-10` snapshots are untouched):

```ts
interface PromptSender {
  /** Stable sender agent ID (`^[A-Za-z0-9_.:-]+$`, 1..128 chars). */
  id?: string;
  /** Single-line plain-text display name (1..120 chars, no control chars). */
  name?: string;
  /** Optional single-line emoji prefix (1..16 chars, no control chars or whitespace). */
  emoji?: string;
}
```

At least one of `id` or `name` is required when `sender` is supplied; unknown keys are rejected.

### Worker Forwarding & Cloud Auto-Population

- **Validation (`packages/axo-api-worker/src/mcp/account-tools.ts`)**: `agents_prompt` accepts `sender` on both `/mcp` and per-host `/api/v1/account/hosts/:host/mcp` endpoints, rejecting malformed `sender` objects with `unsupported`.
- **Zero-upgrade daemon compatibility**: before forwarding to any host/daemon or queueing in the KeystoneDB offline inbox, the Worker strips `sender` from the forwarded daemon arguments and prepends a canonical single-line header to `text`:
  - `[From agent: <emoji> <name> (<id>)]`
  - `[From agent: <name> (<id>)]`
  - `[From agent: <emoji> <name>]`
  - `[From agent: <name>]`
  - `[From agent: <emoji> <id>]` or `[From agent: <id>]` (when `name` is omitted)
  Control characters and `[` / `]` are stripped from header components so callers cannot spoof bracketed headers. Because the header is folded into `text` prior to idempotency hashing and forwarding, existing `axod` daemons work immediately with no upgrade.
- **Axo Cloud auto-population (`packages/axo-api-worker/src/cloud-agent/cloud-tools.ts`)**: when a Cloud agent invokes `agents_prompt` without explicitly providing `sender`, Cloud automatically resolves and attaches `{ id, name, emoji }` from the caller session's metadata. Explicit caller-supplied `sender` values are preserved as passed.

### Web Rendering

Axo Web parses `[From agent: <emoji> <name> (<id>)]` cleanly in `system-events.ts`, preserving `senderName`, `senderEmoji`, and `senderId` in `event.agent` and the expanded inspection card metadata (`From`, `Agent ID`), and rendering the collapsed pill natively as:

```text
[ ← Message from 🦊 Ask Axo ]
```
