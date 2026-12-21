import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import type { ToolDefinition } from "@axo/protocol";
import { CLOUD_TOOL_DISCOVERY_TIMEOUT_MS, CLOUD_TOOL_OUTPUT_BYTES, CLOUD_TOOL_TIMEOUT_MS } from "../src/cloud-agent/cloud-tools";
import { createCloudTools } from "../src/mcp/cloud-tools-bridge";
import { fleetToolDefinitions } from "../src/http/managed-agents-mcp";
import { Keyring } from "../src/auth/keys";
import { cloudHostId } from "../src/cloud-host";
import type { AccountAssets } from "../src/assets/store";
import { FakeMcp } from "./fake-mcp";
import { sqlStorage } from "./sql-storage";

// Only the unused Dynamic Worker runner needs this platform base class in these unit tests.
const hook = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "cloudflare:workers") return { url: "data:text/javascript,export class RpcTarget {}; export class DurableObject {}; export class WorkerEntrypoint {}", shortCircuit: true };
    return next(specifier, context);
  },
});
const { AccountApps } = await import("../src/apps/account");
const { AxoAccountManager } = await import("../src/auth/account-manager");
hook.deregister();

const ACCOUNT = "cdd8b0b9-f50a-42d2-8a9a-1eb58870042e";
const HOST = "2b6fd6d0-393e-4fa8-bc1a-0dc4294ac468";
const SESSION = "a74b2d64-2480-437f-b1c8-ec0da2e54ea2";
const GENERATION = "3ce68fda-2545-4497-9dd6-5a3301aa4171";
const schema = { type: "object", properties: { query: { type: "string" } }, additionalProperties: false };
const appTool = (service: string, name: string): ToolDefinition => ({ service, name, description: `${service}.${name}`, title: name, inputSchema: schema, call: `codemode.${service}.${name}` });

function fixture(appTools: ToolDefinition[] = []) {
  const calls: Array<{ name: string; args: Record<string, unknown>; access: string }> = [];
  const appCalls: any[] = [];
  const projectCalls: any[] = [];
  const cancellations: string[] = [];
  const controller = new AbortController();
  const manager = {
    clientHosts: async () => [{ hostId: HOST, hostGeneration: GENERATION, label: "Studio", hostKind: "macos" }],
    listCloudAppTools: async () => appTools,
    callCloudAppTool: async (input: any): Promise<unknown> => { appCalls.push(input); return { service: input.service, tool: input.tool, args: input.args }; },
    cancelCloudAppTool: async (callId: string) => { cancellations.push(callId); },
    projectRequest: async () => { throw new Error("Never pass a synthetic sign-in to the public project RPC"); },
    cloudProjectRequest: async (request: unknown, source: unknown) => { projectCalls.push({ request, source }); return { result: { revision: 1, projects: [] } }; },
    supervisionsUpsert: async () => ({}),
    supervisionsRemove: async () => ({ removed: false }),
    supervisionsList: async () => [],
    coordinatorProject: async () => null,
  };
  const host = {
    presence: async () => ({ online: true, hostGeneration: GENERATION }),
    mcpCall: async (input: any): Promise<unknown> => {
      const { name, arguments: args } = input.frame.params;
      calls.push({ name, args, access: input.access });
      const data = name === "agents_list" ? { agents: [{ id: SESSION, sessionId: SESSION }] }
        : name === "sessions_list" ? { sessions: [{ id: SESSION, sessionId: SESSION }] }
        : name === "timers_list" ? { timers: [{ id: "timer1", target: SESSION }] }
        : name === "terminals_list" ? { terminals: [{ id: "shell1", scope: SESSION }] }
        : name.startsWith("agents_") ? { agent: { id: SESSION, sessionId: SESSION } }
        : { reached: name };
      return { result: { response: { jsonrpc: "2.0", id: input.frame.id, result: { content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data } } } };
    },
  };
  const exports = {
    AxoAccountDirectory: { getByName(name: string) { assert.equal(name, ACCOUNT); return manager; } },
    AxoHostDO: { getByName(name: string) { assert.equal(name, `${ACCOUNT}:${HOST}`); return host; } },
    AxoAssetsDO: { getByName() { return { list: async () => ({ assets: [], next: null, usage: { bytes: 0, count: 0 } }), head: async () => null }; } },
  };
  const options = { accountId: ACCOUNT, hostId: HOST, sessionId: SESSION, env: {} as Env, exports, signal: controller.signal };
  return { manager, host, options, calls, appCalls, projectCalls, cancellations, controller };
}

async function settle() { for (let i = 0; i < 50; i++) await Promise.resolve(); }

function data(text: string): any {
  const result = JSON.parse(text);
  assert.notEqual(result.isError, true, text);
  return result.structuredContent ?? result;
}

test("all account MCP definitions are reused, including every fleet category; no local bash/fs adapters", async () => {
  const f = fixture();
  const tools = await createCloudTools(f.options);
  assert.deepEqual(tools.definitions, fleetToolDefinitions().map(raw => ({
    name: `${raw.name}`, description: raw.description, inputSchema: raw.inputSchema,
  })));
  for (const prefix of ["hosts_", "agents_", "sessions_", "projects_", "timers_", "terminals_", "computer_", "elicitation_", "files_"])
    assert.ok(tools.definitions.some(def => def.name.startsWith(`${prefix}`)), prefix);
  assert.ok(tools.definitions.some(def => def.name === "agents_supervise"));
  assert.ok(tools.definitions.every(def => !/bash|filesystem|^fs_/.test(def.name)));
  assert.deepEqual(data(await tools.call("hosts_list", {})).hosts.map((h: any) => h.name), ["studio"]);
  assert.equal(data(await tools.call("agents_list", {})).agents[0].id, `studio:${SESSION}`);
  assert.equal(data(await tools.call("sessions_list", {})).sessions[0].id, `studio:${SESSION}`);
  assert.equal(data(await tools.call("timers_list", {})).timers[0].id, "studio:timer1");
  assert.equal(data(await tools.call("terminals_list", {})).terminals[0].scope, `studio:${SESSION}`);
  assert.equal(data(await tools.call("computer_capabilities", { host: "studio" })).reached, "computer_capabilities");
  assert.equal(data(await tools.call("elicitation_create", { sessionId: `studio:${SESSION}`, message: "Continue?" })).reached, "elicitation_create");
  assert.equal(data(await tools.call("elicitation_create", { message: "Cloud question" })).reached, "elicitation_create");
  assert.equal(f.calls.at(-1)?.args.sessionId, SESSION, "missing sessionId is bound to the current cloud conversation");
  assert.deepEqual(data(await tools.call("projects_list", {})).projects, []);
  assert.deepEqual(f.projectCalls, [{ request: { op: "list" }, source: { hostId: HOST, sessionId: SESSION } }]);
  assert.deepEqual(data(await tools.call("agents_supervisions", {})).supervisions, []);
  assert.deepEqual(data(await tools.call("files_list", {})).files, []);
  assert.ok(f.calls.every(call => call.access === "all"));
  assert.equal(f.calls.find(call => call.name === "elicitation_create")?.args.sessionId, SESSION);
});

test("native elicitation handles only this cloud conversation; explicit other targets retain fleet routing", async () => {
  const f = fixture();
  const native: Array<{ args: Record<string, unknown>; signal: AbortSignal }> = [];
  const tools = await createCloudTools({ ...f.options,
    elicitation: async (args, signal) => { native.push({ args, signal }); return { action: "accept" }; },
  });
  for (const target of [
    {}, { host: HOST }, { sessionId: SESSION },
    { sessionId: `${HOST}:${SESSION}` }, { host: HOST, sessionId: `${HOST}:${SESSION}` },
  ]) {
    assert.equal(data(await tools.call("elicitation_create", { message: "Continue?", ...target })).action, "accept");
    const received = native.at(-1)!;
    assert.equal(received.args.sessionId, target.sessionId === undefined ? undefined : SESSION);
    assert.ok(received.signal instanceof AbortSignal);
    assert.notEqual(received.signal, f.controller.signal, "native wait is bound to this tool's derived abort signal");
  }
  assert.equal(native.length, 5);
  assert.equal(f.calls.length, 0, "own native questions never serialize an AbortSignal into RPC");
  const physicalSession = crypto.randomUUID();
  await tools.call("elicitation_create", { sessionId: `studio:${physicalSession}`, message: "Physical question" });
  assert.equal(f.calls.at(-1)?.args.sessionId, physicalSession);
  await tools.call("elicitation_create", { host: "studio", message: "Physical default" });
  assert.equal(f.calls.at(-1)?.args.sessionId, undefined, "explicit physical host does not get the cloud session injected");
  await tools.call("elicitation_create", { host: HOST, sessionId: physicalSession, message: "Other conversation" });
  assert.equal(f.calls.at(-1)?.args.sessionId, physicalSession);
  assert.match(await tools.call("elicitation_create", { host: "unknown_machine", message: "Unknown host" }), /Unknown host/);
  assert.equal(native.length, 5);
});

test("an axo_cloud slug collision resolves through the fleet, never the native callback", async () => {
  const f = fixture();
  const physicalHost = crypto.randomUUID();
  f.manager.clientHosts = async () => [
    { hostId: physicalHost, hostGeneration: GENERATION, label: "Axo Cloud", hostKind: "macos" },
    { hostId: HOST, hostGeneration: GENERATION, label: "Axo Cloud", hostKind: "cloud" },
  ];
  const routed: string[] = [];
  f.options.exports.AxoHostDO.getByName = name => ({ ...f.host,
    mcpCall: input => { routed.push(name); return f.host.mcpCall(input); },
  });
  let nativeCalls = 0;
  const tools = await createCloudTools({ ...f.options,
    elicitation: async () => { nativeCalls++; return { action: "accept" }; },
  });
  for (const target of [{ host: "axo_cloud", sessionId: SESSION }, { sessionId: `axo_cloud:${SESSION}` }])
    await tools.call("elicitation_create", { message: "Question for the actual slug owner", ...target });
  assert.equal(nativeCalls, 0);
  assert.deepEqual(routed, [`${ACCOUNT}:${physicalHost}`, `${ACCOUNT}:${physicalHost}`]);
});

test("native elicitation receives parent cancellation without an RPC hop", async () => {
  const f = fixture();
  let nativeSignal!: AbortSignal;
  const tools = await createCloudTools({ ...f.options,
    elicitation: (_args, signal) => {
      nativeSignal = signal;
      return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    },
  });
  const pending = tools.call("elicitation_create", { message: "Continue?", timeoutMs: 0 });
  await settle();
  assert.equal(nativeSignal.aborted, false);
  f.controller.abort(new Error("native question cancelled"));
  assert.match(await pending, /native question cancelled/);
  assert.equal(nativeSignal.aborted, true);
  assert.equal(f.calls.length, 0);
});

test("project usage routes through the same internal source identity, never synthetic sign-in credentials", async () => {
  const f = fixture();
  const id = crypto.randomUUID();
  f.manager.cloudProjectRequest = async () => ({ result: { revision: 1, projects: [{ id, sessions: [{ hostId: HOST, sessionId: SESSION }] }] } }) as any;
  const usageCalls: unknown[] = [];
  Object.assign(f.manager, {
    cloudProjectUsage: async (request: unknown, source: unknown) => {
      usageCalls.push({ request, source }); return { result: { revision: 1, rows: [] } };
    },
  });
  const tools = await createCloudTools(f.options);
  assert.deepEqual(data(await tools.call("projects_usage", { projectId: id })).rows, []);
  assert.deepEqual(usageCalls, [{ request: { id, revision: 1, sessions: [{ hostId: HOST, sessionId: SESSION }] }, source: { hostId: HOST, sessionId: SESSION } }]);
});

test("targeted calls, validation, offline errors and coordinator delete guards stay in existing fleet handlers", async () => {
  const f = fixture();
  const tools = await createCloudTools(f.options);
  await tools.call("agents_get", { agentId: `studio:${SESSION}` });
  assert.deepEqual(f.calls.at(-1), { name: "agents_get", args: { agentId: SESSION }, access: "all" });
  const prior = f.calls.length;
  assert.match(await tools.call("agents_get", { agentId: `studio:${SESSION}`, accountId: "other" }), /Unknown argument/);
  assert.match(await tools.call("agents_get", { agentId: `other:${SESSION}` }), /Unknown agent/);
  assert.match(await tools.call("agents_get", [] as any), /must be an object/);
  assert.match(await tools.call("bash_run", {}), /Unknown cloud tool/);
  assert.equal(f.calls.length, prior);
  f.manager.coordinatorProject = async () => ({ projectId: crypto.randomUUID(), projectName: "Axo" }) as any;
  assert.match(await tools.call("agents_delete", { agentId: `studio:${SESSION}`, mode: "erase" }), /coordinator/);
  assert.equal(f.calls.length, prior);
  f.host.presence = async () => ({ online: false, hostGeneration: GENERATION });
  assert.match(await tools.call("computer_capabilities", { host: "studio" }), /offline/);
});

test("app names are provider-safe, max64, collision-safe, deterministic and dispatch original identities", async () => {
  const originals = [appTool("docs", "a-b"), appTool("docs", "a_b"), appTool("docs", "a.b"), appTool("apps.gmail", "search_messages"),
    appTool("one".repeat(40), "long".repeat(40)), appTool("one".repeat(40), "long".repeat(40) + "2"), appTool("assets", "list")];
  const f = fixture(originals);
  const tools = await createCloudTools(f.options);
  const named = tools.definitions.filter(def => def.name.startsWith("app_"));
  assert.equal(named.length, originals.length);
  assert.equal(new Set(tools.definitions.map(def => def.name)).size, tools.definitions.length);
  assert.ok(tools.definitions.every(def => /^[a-z][a-z0-9_]{0,63}$/.test(def.name)));
  for (const definition of named) {
    const original = originals.find(tool => tool.description === definition.description)!;
    assert.equal(definition.inputSchema, original.inputSchema);
    assert.deepEqual(data(await tools.call(definition.name, { query: "hello" })), { service: original.service, tool: original.name, args: { query: "hello" } });
    assert.equal(f.appCalls.at(-1).hostId, HOST);
    assert.equal(f.appCalls.at(-1).sessionId, SESSION);
  }
  const reverse = await createCloudTools(fixture([...originals].reverse()).options);
  assert.deepEqual(reverse.definitions, tools.definitions);
});

test("large app catalogs advertise bounded discovery while every original app route remains executable", async () => {
  const originals = Array.from({ length: 220 }, (_, index) => appTool("docs", `tool_${String(index).padStart(3, "0")}`));
  originals.push(appTool("apps.gmail", "search_messages"), appTool("docs", "a-b"), appTool("docs", "a_b"));
  const f = fixture(originals);
  const tools = await createCloudTools(f.options);
  assert.ok(tools.definitions.length <= 128);
  assert.deepEqual(tools.definitions.filter(def => !def.name.startsWith("apps_tools_")), fleetToolDefinitions().map(raw => ({
    name: raw.name, description: raw.description, inputSchema: raw.inputSchema,
  })));
  assert.deepEqual(tools.definitions.slice(-2).map(def => def.name), ["apps_tools_search", "apps_tools_call"]);
  const searchSchema = tools.definitions.find(def => def.name === "apps_tools_search")!.inputSchema as any;
  assert.equal(searchSchema.properties.limit.maximum, 5);
  const listed = data(await tools.call("apps_tools_search", { query: "docs", limit: 5 }));
  assert.equal(listed.tools.length, 5);
  assert.equal(listed.total, 222);
  // Search and execute every app, including sanitized-name collisions, without changing its schema or identity.
  for (const original of originals) {
    const found = data(await tools.call("apps_tools_search", { query: original.description, limit: 5 })).tools
      .find((definition: any) => definition.description === original.description);
    assert.ok(found, original.description);
    assert.deepEqual(found.inputSchema, original.inputSchema);
    assert.deepEqual(data(await tools.call("apps_tools_call", { name: found.name, argumentsJson: '{"query":"hello"}' })), {
      service: original.service, tool: original.name, args: { query: "hello" },
    });
    assert.equal(f.appCalls.at(-1).sessionId, SESSION);
    assert.equal(f.appCalls.at(-1).hostId, HOST);
  }
  assert.equal(f.appCalls.length, originals.length);
  assert.deepEqual(data(await tools.call("hosts_list", {})).hosts.map((host: any) => host.name), ["studio"]);
});

test("app discovery pages every deterministic catalog entry with empty queries or identical descriptions", async () => {
  const originals = Array.from({ length: 220 }, (_, index) => ({
    ...appTool("docs", `tool_${String(index).padStart(3, "0")}`), description: "Identical catalog description",
  }));
  const f = fixture(originals);
  const tools = await createCloudTools(f.options);
  const collect = async (query: string) => {
    const names: string[] = [];
    let offset = 0;
    for (;;) {
      const page = data(await tools.call("apps_tools_search", { query, limit: 5, offset }));
      assert.equal(page.total, originals.length);
      assert.ok(page.tools.length <= 5);
      names.push(...page.tools.map((definition: any) => definition.name));
      if (page.nextOffset === undefined) break;
      assert.equal(page.nextOffset, offset + page.tools.length);
      offset = page.nextOffset;
    }
    return names;
  };
  const all = await collect("");
  assert.equal(all.length, originals.length);
  assert.equal(new Set(all).size, originals.length);
  assert.deepEqual(all, [...all].sort());
  assert.deepEqual(await collect("Identical catalog description"), all);
  assert.deepEqual(data(await tools.call("apps_tools_call", { name: all.at(-1), argumentsJson: "{}" })), {
    service: "docs", tool: "tool_219", args: {},
  });
  assert.deepEqual(data(await tools.call("apps_tools_search", { query: "", offset: 220 })), { tools: [], total: 220 });
  for (const offset of [-1, 0.5, "5", null, Number.MAX_SAFE_INTEGER + 1])
    assert.match(await tools.call("apps_tools_search", { query: "", offset }), /nonnegative safe integer/);
});

test("discovery activates only above 120 definitions; smaller direct surfaces stay unchanged", async () => {
  const count = 120 - fleetToolDefinitions().length;
  assert.ok(count > 0);
  const apps = Array.from({ length: count }, (_, index) => appTool("docs", `tool_${index}`));
  const direct = await createCloudTools(fixture(apps).options);
  assert.equal(direct.definitions.length, 120);
  assert.ok(!direct.definitions.some(definition => definition.name === "apps_tools_call"));
  assert.equal(direct.definitions.filter(definition => definition.name.startsWith("app_")).length, apps.length);
  assert.match(await direct.call("apps_tools_search", { query: "docs" }), /Unknown cloud tool/);
  const discovered = await createCloudTools(fixture([...apps, appTool("docs", "overflow")]).options);
  assert.equal(discovered.definitions.length, fleetToolDefinitions().length + 2);
});

test("app router rejects malformed JSON, nonobjects, fleet tools and recursion before external dispatch", async () => {
  const f = fixture(Array.from({ length: 220 }, (_, index) => appTool("docs", `tool_${index}`)));
  const tools = await createCloudTools(f.options);
  for (const argumentsJson of ["{", "null", "[]", "1", "true", '"text"', {}])
    assert.ok(JSON.parse(await tools.call("apps_tools_call", { name: "app_docs_tool_0", argumentsJson })).error);
  for (const name of ["hosts_list", "agents_prompt", "apps_tools_call", "apps_tools_search", "nonexistent"])
    assert.match(await tools.call("apps_tools_call", { name, argumentsJson: "{}" }), /requires an app tool name/);
  for (const limit of [0, 6, 1.5, "5", null])
    assert.match(await tools.call("apps_tools_search", { query: "docs", limit }), /integer from 1 to 5/);
  assert.equal(data(await tools.call("apps_tools_search", { query: "definitely_no_match" })).tools.length, 0);
  assert.equal(f.appCalls.length, 0);
  assert.equal(f.calls.length, 0);
});

test("app router uses the same timeout and per-invocation cancellation as a direct call", async t => {
  const f = fixture(Array.from({ length: 220 }, (_, index) => appTool("docs", `tool_${index}`)));
  f.manager.callCloudAppTool = async input => { f.appCalls.push(input); return new Promise(() => undefined); };
  const tools = await createCloudTools(f.options);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pending = tools.call("apps_tools_call", { name: "app_docs_tool_0", argumentsJson: "{}" });
  await settle();
  t.mock.timers.tick(CLOUD_TOOL_TIMEOUT_MS);
  assert.match(await pending, /timed out/);
  await settle();
  assert.deepEqual(f.cancellations, [f.appCalls[0].callId]);
  assert.equal(f.appCalls[0].tool, "tool_0");
  assert.ok(data(await tools.call("hosts_list", {})).hosts.length);
});

test("failed or timed-out app discovery leaves fleet tools usable", async t => {
  const f = fixture();
  f.manager.listCloudAppTools = async () => { throw new Error("offline"); };
  const tools = await createCloudTools(f.options);
  assert.ok(data(await tools.call("hosts_list", {})).hosts.length);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  f.manager.listCloudAppTools = () => new Promise(() => undefined);
  const pending = createCloudTools(f.options);
  await settle();
  t.mock.timers.tick(CLOUD_TOOL_DISCOVERY_TIMEOUT_MS);
  const timed = await pending;
  assert.ok(data(await timed.call("hosts_list", {})).hosts.length);
});

test("per-call timeout cancels only that app invocation, observes late failures, and keeps other tools usable", async t => {
  const f = fixture([appTool("docs", "slow"), appTool("docs", "fast")]);
  let rejectLate!: (error: Error) => void;
  f.manager.callCloudAppTool = async input => {
    f.appCalls.push(input);
    if (input.tool === "slow") return new Promise((_, reject) => { rejectLate = reject; });
    return { ok: true };
  };
  const tools = await createCloudTools(f.options);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const slow = tools.call("app_docs_slow", {});
  await settle();
  assert.equal(data(await tools.call("app_docs_fast", {})).ok, true);
  t.mock.timers.tick(CLOUD_TOOL_TIMEOUT_MS);
  assert.match(await slow, /timed out/);
  await settle();
  assert.deepEqual(f.cancellations, [f.appCalls.find(call => call.tool === "slow").callId]);
  rejectLate(new Error("late rejection"));
  await settle();
  assert.ok(data(await tools.call("hosts_list", {})).hosts.length);
});

test("abort prevents late fleet discovery from dispatching, while a different turn is unaffected", async () => {
  const f = fixture();
  const tools = await createCloudTools(f.options);
  let release!: (value: any[]) => void;
  f.manager.clientHosts = () => new Promise(resolve => { release = resolve; });
  const pending = tools.call("agents_get", { agentId: `studio:${SESSION}` });
  await settle();
  f.controller.abort(new Error("turn cancelled"));
  assert.match(await pending, /turn cancelled/);
  release([{ hostId: HOST, hostGeneration: GENERATION, label: "Studio" }]);
  await settle();
  assert.equal(f.calls.length, 0);
  const other = await createCloudTools(fixture().options);
  assert.ok(data(await other.call("hosts_list", {})).hosts.length);
  await assert.rejects(createCloudTools(f.options), /turn cancelled/);
});

test("unresponsive host presence is isolated from the account directory", async t => {
  const f = fixture();
  const tools = await createCloudTools(f.options);
  f.host.presence = () => new Promise(() => undefined);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pending = tools.call("hosts_list", {});
  await settle();
  t.mock.timers.tick(CLOUD_TOOL_DISCOVERY_TIMEOUT_MS);
  assert.equal(data(await pending).hosts[0].online, false);
});

test("one hung fleet host does not discard another host's results", async t => {
  const f = fixture();
  const second = crypto.randomUUID();
  f.manager.clientHosts = async () => [
    { hostId: HOST, hostGeneration: GENERATION, label: "Studio", hostKind: "macos" },
    { hostId: second, hostGeneration: GENERATION, label: "Laptop", hostKind: "macos" },
  ];
  const healthy = f.host;
  f.options.exports.AxoHostDO.getByName = name => name === `${ACCOUNT}:${HOST}` ? healthy
    : { ...healthy, mcpCall: () => new Promise(() => undefined) };
  const tools = await createCloudTools(f.options);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pending = tools.call("agents_list", {});
  await settle();
  t.mock.timers.tick(8000);
  const result = data(await pending);
  assert.equal(result.agents.length, 1);
  assert.equal(result.agents[0].id, `studio:${SESSION}`);
});

test("unbounded human questions wait for the parent signal, never a zero-ms tool timer", async t => {
  const f = fixture();
  f.host.mcpCall = () => new Promise(() => undefined);
  const tools = await createCloudTools(f.options);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let finished = false;
  const pending = tools.call("elicitation_create", { sessionId: `studio:${SESSION}`, message: "Continue?", timeoutMs: 0 })
    .then(result => { finished = true; return result; });
  await settle();
  t.mock.timers.tick(60_000);
  await settle();
  assert.equal(finished, false);
  f.controller.abort(new Error("question cancelled"));
  assert.match(await pending, /question cancelled/);
});

test("output is UTF-8 byte bounded with a visible truncation marker; upstream tool errors survive", async () => {
  const f = fixture([appTool("docs", "read")]);
  f.manager.callCloudAppTool = async () => "🙂".repeat(CLOUD_TOOL_OUTPUT_BYTES);
  const tools = await createCloudTools(f.options);
  const text = await tools.call("app_docs_read", {});
  assert.ok(new TextEncoder().encode(text).byteLength <= CLOUD_TOOL_OUTPUT_BYTES);
  assert.match(text, /\[Tool output truncated\]$/);
  assert.ok(!text.includes("�"));
  f.manager.callCloudAppTool = async () => ({ isError: true, content: [{ type: "text", text: "Sign in again" }] });
  assert.equal(JSON.parse(await tools.call("app_docs_read", {})).isError, true);
});

test("internal project RPCs require an indexed session on this account's deterministic cloud host", async () => {
  const cloud = await cloudHostId(ACCOUNT);
  let kind = "cloud";
  let indexed = true;
  const sharedCalls: unknown[] = [];
  const manager = Object.assign(Object.create(AxoAccountManager.prototype), {
    accountId: () => ACCOUNT,
    activeHost: () => ({ host_kind: kind }),
    hostDO: () => ({ hasProjectSessions: async (ids: string[]) => indexed && ids[0] === SESSION }),
    projectRequestAuthorized: async (request: unknown, authorized: () => boolean) => {
      assert.equal(authorized(), true); sharedCalls.push(request); return { result: { revision: 1, projects: [] } };
    },
    projectUsageAuthorized: async (request: unknown, authorized: () => boolean) => {
      assert.equal(authorized(), true); sharedCalls.push(request); return { result: { revision: 1, rows: [] } };
    },
  });
  const source = { hostId: cloud, sessionId: SESSION };
  assert.ok("result" in await manager.cloudProjectRequest({ op: "list" }, source));
  const request = { id: crypto.randomUUID(), revision: 1, sessions: [] };
  assert.ok("result" in await manager.cloudProjectUsage(request, source));
  assert.equal(sharedCalls.length, 2);
  assert.ok("error" in await manager.cloudProjectRequest({ op: "list" }, { ...source, hostId: HOST }));
  indexed = false;
  assert.ok("error" in await manager.cloudProjectRequest({ op: "list" }, source));
  indexed = true; kind = "macos";
  assert.ok("error" in await manager.cloudProjectUsage(request, source));
  assert.equal(sharedCalls.length, 2, "invalid source never reaches the shared mutation/usage core");
});

test("AccountApps exposes every builtin, third-party and asset tool, reusing logging and dispatch but refusing local adapters", async () => {
  const remote = new FakeMcp();
  remote.requireAuth = false;
  const sql = sqlStorage();
  const background: Promise<unknown>[] = [];
  const assets = { list: async () => ({ assets: [], next: null, usage: { bytes: 0, count: 0 } }) } as unknown as AccountAssets;
  const apps = new AccountApps({
    sql, keys: Keyring.legacy("cloud-tools-test-secret-at-least-thirty-two-bytes"), accountId: ACCOUNT,
    loader: {} as any, hosts: () => [{ hostId: HOST, hostGeneration: GENERATION, label: "Studio", linkedAt: 1 }],
    presence: async () => ({ online: true, hostGeneration: GENERATION }),
    callHost: async () => { throw new Error("No local execution in this test"); },
    google: { clientId: "test-client", clientSecret: "test-secret" },
    fetcher: (async (input, init) => {
      const response = await remote.handle(new Request(input, init));
      return response ?? new Response("not found", { status: 404 });
    }) as typeof fetch,
    waitUntil: promise => { background.push(promise); }, assets,
    notify: async () => ({ id: "test-notification", queued: true }),
  });
  await apps.thirdParty.add("docs", remote.url);
  const exposed = apps.cloudTools();
  for (const tool of [...apps.apps.tools(), ...apps.thirdParty.tools()])
    assert.ok(exposed.some(def => def.service === tool.service && def.name === tool.name), `${tool.service}.${tool.name}`);
  assert.deepEqual(exposed.filter(tool => tool.service === "assets").map(tool => tool.name), ["list", "get", "read", "save"]);
  assert.ok(exposed.every(tool => !["bash", "hosts", "computer", "ai", "fs"].includes(tool.service)));
  const source = { hostId: HOST, sessionId: SESSION };
  assert.ok(exposed.some(tool => tool.service === "notify"));
  assert.deepEqual(await apps.callCloudTool(source, crypto.randomUUID(), "notify", "send", { title: "Done", message: "Your task is ready." }, 1000), { id: "test-notification", queued: true });
  assert.deepEqual(await apps.callCloudTool(source, crypto.randomUUID(), "assets", "list", {}, 1000), await assets.list(null, 50));
  await apps.callCloudTool(source, crypto.randomUUID(), "docs", "list_issues", { team: "Axo" }, 1000);
  assert.equal(remote.calls.at(-1)?.tool, "list-issues");
  assert.deepEqual(remote.calls.at(-1)?.args, { team: "Axo" });
  const logs = await apps.readLog();
  assert.ok(logs.some(log => log.service === "docs" && log.tool === "list_issues"));
  await assert.rejects(apps.callCloudTool(source, crypto.randomUUID(), "apps.gmail", "get_profile", { account: "ada@example.test" }, 1000), /sign in|sign-in/i);
  await assert.rejects(apps.callCloudTool(source, crypto.randomUUID(), "bash", "run", { command: "id" }, 1000), /Unknown cloud app tool/);
  await assert.rejects(apps.callCloudTool({ ...source, hostId: crypto.randomUUID() }, crypto.randomUUID(), "assets", "list", {}, 1000), /no longer paired/);
  // Authorization is inside the same cancellation scope: late ownership checks must not execute a timed-out tool.
  let release!: (allowed: boolean) => void;
  const callId = crypto.randomUUID();
  const late = apps.callCloudTool(source, callId, "docs", "list_issues", {}, 1000,
    () => new Promise(resolve => { release = resolve; }));
  const before = remote.calls.length;
  apps.cancelCloudTool(callId);
  await assert.rejects(late, /cancelled/);
  release(true);
  await settle();
  assert.equal(remote.calls.length, before);
  await Promise.allSettled(background);
});
