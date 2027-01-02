import { register } from "tsx/esm/api";
register();
import { createInterface } from "node:readline";
const { McpfsEventSubscriptionStore } = await import("../../packages/axo-api-worker/src/mcpfs/events.ts");
const { sqlStorage } = await import("../../packages/axo-api-worker/tests/sql-storage.ts");

const HOST = "2b6fd6d0-393e-4fa8-bc1a-0dc4294ac468";
const SESSION = "a74b2d64-2480-437f-b1c8-ec0da2e54ea2";

let store;
let now;
let triggers;

function observe() {
  const rows = store.list();
  return {
    subs: rows.length,
    oneShot: rows.filter((row) => row.oneShot).length,
    triggers,
  };
}

function reset() {
  store = new McpfsEventSubscriptionStore(sqlStorage());
  now = 1000;
  triggers = 0;
}

function step(action, args) {
  if (action === "subscribe") {
    const oneShot = Boolean(args[0]);
    store.create({
      agentId: `${HOST}:${SESSION}`,
      hostId: HOST,
      sessionId: SESSION,
      events: ["upstream.event"],
      oneShot,
      now: now++,
    });
    return { state: observe() };
  }
  if (action === "trigger") {
    const oneShot = Boolean(args[0]);
    const row = store.list().find((item) => item.oneShot === oneShot);
    if (!row) return { outcome: "refused", state: observe() };
    const triggered = store.recordTrigger(row.id, now++);
    if (triggered) triggers += 1;
    return { state: observe() };
  }
  if (action === "unsubscribe") {
    const oneShot = Boolean(args[0]);
    const row = store.list().find((item) => item.oneShot === oneShot);
    if (!row) return { outcome: "refused", state: observe() };
    store.removeById(row.id);
    return { state: observe() };
  }
  if (action === "remove_host") {
    if (store.list().length === 0) return { outcome: "refused", state: observe() };
    store.removeForHost(HOST);
    return { state: observe() };
  }
  return { error: `unknown action ${action}` };
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line);
  if (msg.op === "reset") {
    reset();
    process.stdout.write(JSON.stringify({ state: observe() }) + "\n");
  } else if (msg.op === "step") {
    const name = String(msg.action).includes("::") ? String(msg.action).split("::").pop() : msg.action;
    process.stdout.write(JSON.stringify(step(name, msg.args ?? [])) + "\n");
  } else if (msg.op === "quit") {
    break;
  }
}
