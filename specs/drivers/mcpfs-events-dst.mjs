import { register } from "tsx/esm/api";
register();
const events = await import("../../packages/axo-api-worker/src/mcpfs/events.ts");
const { sqlStorage } = await import("../../packages/axo-api-worker/tests/sql-storage.ts");

const ALLOWED_KEYS = new Set([
  "id", "sub", "cursor", "label", "eventType", "uri",
  "displayTitle", "displayDetail", "displayTone", "displayIcon", "displayUrl",
  "timestamp",
]);

export async function run(ctx) {
  const store = new events.McpfsEventDedupStore(sqlStorage());
  let seen0 = false;
  let seen1 = false;
  let newClaims = 0;
  let dupClaims = 0;
  let lastClaim = true;
  let headerSafe = true;
  let displaySafe = true;
  let excerptSafe = true;
  let requestIdStable = true;
  let now = 1000;

  ctx.init({
    seen0, seen1, newClaims, dupClaims, lastClaim,
    headerSafe, displaySafe, excerptSafe, requestIdStable,
  });

  const actions = ["claim0", "claim1", "frame", "request_id"];
  for (let i = 0; i < ctx.steps; i++) {
    const pick = actions[i % actions.length];
    let action;
    let args = [];
    if ((pick === "claim0" || pick === "claim1") && dupClaims >= 2) {
      action = "request_id";
      args = [false];
      const a = await events.mcpfsEventRequestId("sub-1", "evt-1");
      const b = await events.mcpfsEventRequestId("sub-1", "evt-1");
      requestIdStable = a === b && a.length <= 128;
    } else if (pick === "claim0" || pick === "claim1") {
      const e = pick === "claim0" ? 0 : 1;
      action = "claim";
      args = [e];
      now += 1;
      const result = store.claim(`evt-${e}`, now);
      lastClaim = result;
      if (result) {
        newClaims += 1;
        if (e === 0) seen0 = true; else seen1 = true;
      } else {
        dupClaims += 1;
      }
    } else if (pick === "frame") {
      action = "frame";
      const hostile = (i % 8) < 4;
      const unsafeDisplay = (i % 12) < 6;
      const big = (i % 4) < 2;
      args = [hostile, unsafeDisplay, big];
      const displayMeta = unsafeDisplay
        ? { title: "Title|%", detail: "Detail|%", tone: "evil", icon: "<script>", url: "http://evil.example/" }
        : { title: "Title", detail: "Detail", tone: "info", icon: "bell", url: "https://example.com/ok" };
      const occurrence = {
        eventId: hostile ? "evt|%2" : "evt-2",
        name: hostile ? "upstream.event|%" : "upstream.event",
        timestamp: "2026-01-01T00:00:00Z",
        cursor: hostile ? "cur|%x" : "cur-1",
        data: big ? { text: "🖖".repeat(4000) } : { server: "linear", eventType: "issue" },
        _meta: { "io.modelcontextprotocol/display": displayMeta },
      };
      const subscription = { id: hostile ? "sub|%1" : "sub-1", label: hostile ? "label|%" : "label" };
      const prompt = events.formatMcpfsEventPrompt(occurrence, subscription);
      const headerLine = prompt.split("\n")[1] ?? "";
      const parts = headerLine.split(" | ");
      headerSafe = headerLine.trim().length > 0 && parts.every((part) => {
        const eq = part.indexOf("=");
        return eq > 0 && ALLOWED_KEYS.has(part.slice(0, eq));
      }) && !headerLine.includes("|%");
      const display = events.parseMcpEventDisplayMetadata(occurrence._meta);
      displaySafe = display !== null
        && display.title.length > 0
        && (unsafeDisplay
          ? display.tone === undefined && display.icon === undefined && display.url === undefined
          : display.tone === "info" && display.icon === "bell" && display.url === "https://example.com/ok")
        && !headerLine.includes("evil")
        && !headerLine.includes("<script>");
      const excerpt = events.boundedJsonExcerpt(occurrence.data);
      const bytes = new TextEncoder().encode(excerpt);
      const decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      excerptSafe = decoded === excerpt
        && bytes.byteLength <= events.MCPFS_EVENT_PAYLOAD_EXCERPT_BYTES
        && (!big || excerpt.includes("... [truncated]"));
    } else {
      action = "request_id";
      const long = (i % 6) === 0;
      args = [long];
      const subId = long ? "sub:" + "x".repeat(200) : "sub-1";
      const eventId = long ? "evt/" + "y".repeat(300) : "evt-1";
      const a = await events.mcpfsEventRequestId(subId, eventId);
      const b = await events.mcpfsEventRequestId(subId, eventId);
      requestIdStable = a === b && a.length <= 128;
    }

    ctx.step(action, {
      seen0, seen1, newClaims, dupClaims, lastClaim,
      headerSafe, displaySafe, excerptSafe, requestIdStable,
    }, args);
  }
}
