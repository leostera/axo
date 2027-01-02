import { register } from "tsx/esm/api";
register();
import { createInterface } from "node:readline";
const { ProjectStore } = await import("../../packages/axo-api-worker/src/project-store.ts");
const { sqlStorage } = await import("../../packages/axo-api-worker/tests/sql-storage.ts");

const IDS = [
  "11111111-1111-4111-8111-111111111111",
  "22222222-2222-4222-8222-222222222222",
  "33333333-3333-4333-8333-333333333333",
];
const NAMES = ["Alpha", "Beta", "Gamma"];

let store;

function observe() {
  const snapshot = store.list();
  const defaults = store.defaults();
  const fields = {
    live0: false, live1: false, live2: false,
    name0: 0, name1: 0, name2: 0,
    revision: snapshot.revision,
    maxParallelism: defaults.maximizeParallelism,
  };
  for (const project of snapshot.projects) {
    const p = IDS.indexOf(project.id);
    if (p < 0) continue;
    fields[`live${p}`] = true;
    const n = NAMES.indexOf(project.name);
    if (n >= 0) fields[`name${p}`] = n;
  }
  return fields;
}

function reset() {
  const sql = sqlStorage();
  const storage = { sql, transactionSync: (fn) => fn() };
  store = new ProjectStore(storage);
}

function step(action, args) {
  if (action === "create") {
    const [p, n] = args;
    const outcome = store.change({
      op: "create",
      revision: store.revision(),
      id: IDS[p],
      name: NAMES[n],
      icon: "folder",
      instructions: "",
      pinned: false,
      sessions: [],
    });
    if ("error" in outcome) return { outcome: "refused", state: observe() };
    return { state: observe() };
  }
  if (action === "rename") {
    const [p, n] = args;
    const outcome = store.change({
      op: "update",
      revision: store.revision(),
      id: IDS[p],
      name: NAMES[n],
    });
    if ("error" in outcome) return { outcome: "refused", state: observe() };
    return { state: observe() };
  }
  if (action === "defaults") {
    const on = Boolean(args[0]);
    if (store.defaults().maximizeParallelism === on) return { outcome: "refused", state: observe() };
    store.updateDefaults({ maximizeParallelism: on });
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
    const response = step(name, msg.args ?? []);
    process.stdout.write(JSON.stringify(response) + "\n");
  } else if (msg.op === "quit") {
    break;
  }
}
