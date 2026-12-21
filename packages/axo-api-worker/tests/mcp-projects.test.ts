import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { test } from "node:test";
import {
  appendResultSchema,
  hostSyncResultSchema,
  PROJECTS_CHANGED,
  PROJECTS_METHOD,
  projectSnapshotSchema,
} from "@axo/protocol";
import {
  ErrorResultSchema,
  PROTOCOL_ID as PROJECTS_PROTOCOL_ID,
  ProtocolCapabilitiesSchema,
  TOOLS as PROJECT_TOOLS,
} from "../../../mcp/projects/schema/draft/schema.ts";
import { harness, Peer, signIn, signInNative, type Harness } from "./harness";
import { FakeTranscript, connectHost, pairHost, userMessage } from "./account-support";

type RpcReply = {
  jsonrpc: "2.0";
  id: number | string | null;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
};

async function mcpRpc(
  h: Harness,
  headers: Record<string, string>,
  method: string,
  params: Record<string, unknown> = {},
  path = "/mcp",
): Promise<RpcReply> {
  const res = await fetch(new URL(path, h.url), {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  assert.equal(res.status, 200, `${method} on ${path}: HTTP ${res.status}`);
  return (await res.json()) as RpcReply;
}

async function callTool(
  h: Harness,
  headers: Record<string, string>,
  name: string,
  args: Record<string, unknown> = {},
  path = "/mcp",
): Promise<{ isError: boolean; data: Record<string, unknown> }> {
  const reply = await mcpRpc(h, headers, "tools/call", { name, arguments: args }, path);
  assert.ok(reply.result, `${name} RPC error: ${JSON.stringify(reply.error)}`);
  return {
    isError: reply.result.isError === true,
    data: reply.result.structuredContent as Record<string, unknown>,
  };
}

async function issueScopedOAuthToken(
  h: Harness,
  webCookie: string,
  scope: string,
): Promise<Record<string, string>> {
  const redirectUri = "http://127.0.0.1:43123/callback";
  const reg = await fetch(new URL("/oauth/register", h.url), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "Scoped Test Client",
      redirect_uris: [redirectUri],
    }),
  });
  assert.equal(reg.status, 201);
  const { client_id: clientId } = (await reg.json()) as { client_id: string };

  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const authUrl = new URL("/oauth/authorize", h.url);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("client_id", clientId);
  authUrl.searchParams.set("redirect_uri", redirectUri);
  authUrl.searchParams.set("code_challenge", challenge);
  authUrl.searchParams.set("code_challenge_method", "S256");
  authUrl.searchParams.set("scope", scope);
  authUrl.searchParams.set("state", "st1");

  const authGet = await fetch(authUrl, { headers: { Cookie: webCookie }, redirect: "manual" });
  assert.equal(authGet.status, 200);
  const html = await authGet.text();
  const consentMatch = /name="consent"\s+value="([^"]+)"/.exec(html);
  assert.ok(consentMatch?.[1]);
  const csrfCookie = (authGet.headers.get("set-cookie") ?? "").split(";")[0]!;

  const approveRes = await fetch(new URL("/oauth/authorize", h.url), {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Cookie: `${webCookie}; ${csrfCookie}`,
    },
    body: new URLSearchParams({ consent: consentMatch[1]!, decision: "approve" }).toString(),
    redirect: "manual",
  });
  assert.equal(approveRes.status, 302);
  const oauthCode = new URL(approveRes.headers.get("location")!).searchParams.get("code")!;

  const tokenRes = await fetch(new URL("/oauth/token", h.url), {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: oauthCode,
      client_id: clientId,
      redirect_uri: redirectUri,
      code_verifier: verifier,
    }),
  });
  assert.equal(tokenRes.status, 200);
  const { access_token: token } = (await tokenRes.json()) as { access_token: string };
  return { Authorization: `Bearer ${token}` };
}

async function syncTranscript(daemon: Peer, host: { hostId: string; hostGeneration: string }, transcript: FakeTranscript, round: number) {
  const synced = await daemon.call("axo.host.sync", {
    hostId: host.hostId,
    hostGeneration: host.hostGeneration,
    round,
    sessions: [transcript.manifestRow()],
  });
  assert.ok("result" in synced);
  hostSyncResultSchema.parse(synced.result);
  const appended = await daemon.call("axo.host.session.append", {
    sessionId: transcript.sessionId,
    epoch: 1,
    from: 1,
    header: transcript.transcript.header,
    records: transcript.records(1),
  });
  assert.ok("result" in appended);
  appendResultSchema.parse(appended.result);
}

test("dev.leostera.mcp/projects works end-to-end on /mcp and /mcp/projects, broadcasts changes, and enforces agents:own isolation", async (t) => {
  const h = await harness();
  t.after(() => h.close());

  const subject = crypto.randomUUID();
  const webSession = await signIn(h, subject);
  const owner = await signInNative(h, subject);
  const ownOnlyHeaders = await issueScopedOAuthToken(h, webSession.headers.Cookie!, "agents:own");

  const host = await pairHost(h, owner, "Mac Studio");
  const daemon = await connectHost(h, owner, host);
  t.after(() => daemon.close());
  daemon.answer("axo.remote.mcp", (rawParams) => {
    const frame = (rawParams as { frame: { id?: unknown } }).frame;
    return { response: { jsonrpc: "2.0", id: frame.id ?? 1, result: { capabilities: { extensions: {} } } } };
  });

  const first = await FakeTranscript.create();
  await first.write(
    userMessage("Run tests"),
    {
      type: "message",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "All green." }],
        usage: { input: 120, output: 30, cacheRead: 10, cacheWrite: 5, totalTokens: 165, cost: { total: 0.002 } },
      },
    },
  );
  const second = await FakeTranscript.create();
  await second.write(userMessage("Check benchmarks"));

  await syncTranscript(daemon, host, first, 1);
  await syncTranscript(daemon, host, second, 2);

  // Connect a live Protocol 3 client to verify `axo.client.projects.changed` fan-out.
  const tabId = `tab-${crypto.randomUUID()}`;
  const webClient = await Peer.connectClient(h.url, tabId, owner.headers);
  t.after(() => webClient.close());
  const hello = await webClient.call("axo.client.hello", { protocolVersion: 3, clientId: tabId });
  assert.ok("result" in hello, JSON.stringify(hello));
  const initialClientList = await webClient.call(PROJECTS_METHOD, { op: "list" });
  assert.ok("result" in initialClientList);
  assert.equal(projectSnapshotSchema.parse(initialClientList.result).revision, 0);

  // 1. Discovery & capabilities on /mcp and focused /mcp/projects profile.
  const initAll = await mcpRpc(h, owner.headers, "initialize", { protocolVersion: "2026-07-28" }, "/mcp");
  const exts = (initAll.result?.capabilities as Record<string, Record<string, unknown>>).extensions!;
  ProtocolCapabilitiesSchema.parse(exts[PROJECTS_PROTOCOL_ID]);

  const initProfile = await mcpRpc(h, owner.headers, "initialize", { protocolVersion: "2026-07-28" }, "/mcp/projects");
  const profileExts = (initProfile.result?.capabilities as Record<string, Record<string, unknown>>).extensions!;
  assert.deepEqual(Object.keys(profileExts), [PROJECTS_PROTOCOL_ID]);
  ProtocolCapabilitiesSchema.parse(profileExts[PROJECTS_PROTOCOL_ID]);

  const profileTools = ((await mcpRpc(h, owner.headers, "tools/list", {}, "/mcp/projects")).result?.tools as Array<{ name: string }>).map(
    (tool) => tool.name,
  );
  assert.deepEqual(profileTools, [
    "hosts_list",
    "projects_list",
    "projects_get",
    "projects_create",
    "projects_update",
    "projects_move",
    "projects_coordinate",
    "projects_usage",
  ]);
  const blockedOnProfile = await mcpRpc(h, owner.headers, "tools/call", { name: "agents_list", arguments: {} }, "/mcp/projects");
  assert.equal(blockedOnProfile.error?.code, -32602);

  const allTools = (await mcpRpc(h, owner.headers, "tools/list", {}, "/mcp")).result?.tools as Array<{
    name: string;
    inputSchema?: { properties?: Record<string, unknown> };
  }>;
  const agentsCreateDef = allTools.find((tool) => tool.name === "agents_create");
  assert.ok(agentsCreateDef?.inputSchema?.properties?.projectId, "agents_create should advertise optional projectId");

  // 2. Narrow agents:own token is forbidden from project operations.
  const forbidden = await callTool(h, ownOnlyHeaders, "projects_list", {});
  assert.equal(forbidden.isError, true);
  assert.equal(ErrorResultSchema.parse(forbidden.data).error.code, "forbidden");

  // 3. Create project with one initial session using <host>:<sessionId> handle.
  const created = await callTool(h, owner.headers, "projects_create", {
    name: "Axo",
    icon: "orbit",
    instructions: "Keep builds green.",
    pinned: true,
    sessions: [`mac_studio:${first.sessionId}`],
  });
  assert.equal(created.isError, false);
  const createdOut = PROJECT_TOOLS.projects_create.output.parse(created.data);
  assert.equal(createdOut.revision, 1);
  assert.equal(createdOut.project.name, "Axo");
  assert.equal(createdOut.project.sessions.length, 1);
  assert.equal(createdOut.project.sessions[0]?.id, `mac_studio:${first.sessionId}`);
  const projectId = createdOut.project.id;

  // Live web client should have received projects.changed(revision: 1).
  let sawChanged = false;
  for (let i = 0; i < 6; i++) {
    const msg = (await webClient.next()) as { method?: string; params?: { revision?: number } };
    if (msg.method === PROJECTS_CHANGED && msg.params?.revision === 1) {
      sawChanged = true;
      break;
    }
  }
  assert.equal(sawChanged, true, "Web client should receive live axo.client.projects.changed notification");

  // 4. projects_get by name (case-insensitive) & projects_list.
  const fetched = await callTool(h, owner.headers, "projects_get", { name: "axo" });
  assert.equal(fetched.isError, false);
  assert.equal(PROJECT_TOOLS.projects_get.output.parse(fetched.data).project.id, projectId);

  const listed = await callTool(h, owner.headers, "projects_list", {});
  assert.equal(listed.isError, false);
  assert.equal(PROJECT_TOOLS.projects_list.output.parse(listed.data).projects.length, 1);

  // 5. projects_move using <hostId>/<sessionId> selector, and conflict check on stale explicit revision.
  const staleMove = await callTool(h, owner.headers, "projects_move", {
    projectId,
    sessions: [`${host.hostId}/${second.sessionId}`],
    revision: 0,
  });
  assert.equal(staleMove.isError, true);
  assert.equal(ErrorResultSchema.parse(staleMove.data).error.code, "conflict");

  const moved = await callTool(h, owner.headers, "projects_move", {
    projectId,
    sessions: [`${host.hostId}/${second.sessionId}`],
  });
  assert.equal(moved.isError, false);
  const movedOut = PROJECT_TOOLS.projects_move.output.parse(moved.data);
  assert.equal(movedOut.revision, 2);
  assert.equal(movedOut.project?.sessions.length, 2);
  assert.equal(movedOut.moved[0]?.id, `mac_studio:${second.sessionId}`);

  // 6. projects_coordinate: first assigns initial coordinator, second hands off (promotes) without removing the first.
  const elected = await callTool(h, owner.headers, "projects_coordinate", {
    projectId,
    session: `mac_studio:${first.sessionId}`,
  });
  assert.equal(elected.isError, false);
  const electedOut = PROJECT_TOOLS.projects_coordinate.output.parse(elected.data);
  assert.equal(electedOut.project.coordinator?.id, `mac_studio:${first.sessionId}`);

  const promoted = await callTool(h, owner.headers, "projects_coordinate", {
    projectId,
    session: `mac_studio:${second.sessionId}`,
  });
  assert.equal(promoted.isError, false);
  const promotedOut = PROJECT_TOOLS.projects_coordinate.output.parse(promoted.data);
  assert.equal(promotedOut.project.coordinator?.id, `mac_studio:${second.sessionId}`);
  assert.equal(promotedOut.project.sessions.length, 2);

  // 7. projects_usage aggregates deduplicated usage across project members.
  const usage = await callTool(h, owner.headers, "projects_usage", { projectId });
  assert.equal(usage.isError, false);
  const usageOut = PROJECT_TOOLS.projects_usage.output.parse(usage.data);
  assert.equal(usageOut.projectId, projectId);
  assert.equal(usageOut.rows.length, 2);
  assert.equal(usageOut.totals.totalTokens, 165);
  assert.equal(usageOut.totals.meteredMessages, 1);

  // 8. projects_update archives, projects_list(includeArchived: false) hides it, then restore.
  const archived = await callTool(h, owner.headers, "projects_update", { projectId, archived: true });
  assert.equal(archived.isError, false);
  assert.equal(PROJECT_TOOLS.projects_update.output.parse(archived.data).project.archived, true);

  const activeOnly = await callTool(h, owner.headers, "projects_list", { includeArchived: false });
  assert.equal(PROJECT_TOOLS.projects_list.output.parse(activeOnly.data).projects.length, 0);

  const restored = await callTool(h, owner.headers, "projects_update", { projectId, archived: false });
  assert.equal(PROJECT_TOOLS.projects_update.output.parse(restored.data).project.archived, false);

  // 9. Unfile a session via projectId: null.
  const unfiled = await callTool(h, owner.headers, "projects_move", {
    projectId: null,
    sessions: [`mac_studio:${second.sessionId}`],
  });
  assert.equal(unfiled.isError, false);
  const unfiledOut = PROJECT_TOOLS.projects_move.output.parse(unfiled.data);
  assert.equal(unfiledOut.project, null);
  assert.equal(unfiledOut.moved[0]?.id, `mac_studio:${second.sessionId}`);
});

test("agents_create({ projectId }) validates project before creation, strips projectId for axod, remembers creation in HostDO, and files immediately", async (t) => {
  const h = await harness();
  t.after(() => h.close());

  const subject = crypto.randomUUID();
  const webSession = await signIn(h, subject);
  const owner = await signInNative(h, subject);
  const ownOnlyHeaders = await issueScopedOAuthToken(h, webSession.headers.Cookie!, "agents:own");

  const host = await pairHost(h, owner, "Mac Studio");
  const daemon = await connectHost(h, owner, host);
  t.after(() => daemon.close());

  const created = await callTool(h, owner.headers, "projects_create", {
    name: "Spock",
    instructions: "DST all the things.",
  });
  assert.equal(created.isError, false);
  const projectId = PROJECT_TOOLS.projects_create.output.parse(created.data).project.id;

  const archived = await callTool(h, owner.headers, "projects_create", { name: "Old" });
  const archivedId = PROJECT_TOOLS.projects_create.output.parse(archived.data).project.id;
  await callTool(h, owner.headers, "projects_update", { projectId: archivedId, archived: true });

  // Track every `axo.remote.mcp` frame reaching the fake daemon.
  const receivedFrames: Array<Record<string, unknown>> = [];
  let newSessionId = crypto.randomUUID();
  let isNew = true;
  daemon.answer("axo.remote.mcp", (rawParams) => {
    const params = rawParams as { frame: Record<string, unknown> };
    const frame = params.frame;
    receivedFrames.push(frame);
    if (frame.method === "tools/list") return { response: { jsonrpc: "2.0", id: frame.id, result: {
      tools: [{ name: "agents_create", inputSchema: { type: "object", properties: { sessionId: { type: "string" } } } }],
    } } };
    const toolParams = frame.params as { name?: string; arguments?: Record<string, unknown> } | undefined;
    if (frame.method === "tools/call" && toolParams?.name === "agents_create") {
      const agent = {
        id: newSessionId,
        sessionId: newSessionId,
        name: String(toolParams.arguments?.name ?? "Worker"),
        harness: String(toolParams.arguments?.harness ?? "pi"),
        status: "starting",
        workspace: String(toolParams.arguments?.workspace ?? "/tmp"),
      };
      return {
        response: {
          jsonrpc: "2.0",
          id: frame.id,
          result: {
            content: [{ type: "text", text: JSON.stringify({ agent, created: true }) }],
            structuredContent: { agent, created: isNew },
          },
        },
      };
    }
    return { response: { jsonrpc: "2.0", id: frame.id, result: {} } };
  });

  // 1. Archived project and narrow agents:own token fail BEFORE calling the daemon.
  const badArchived = await callTool(h, owner.headers, "agents_create", {
    idempotencyKey: "proj-create-archived-1",
    harness: "pi",
    workspace: "file://mac_studio/tmp",
    projectId: archivedId,
  });
  assert.equal(badArchived.isError, true);
  assert.equal(receivedFrames.length, 0, "Archived project must be rejected before creating an agent on the host");

  const badScope = await callTool(h, ownOnlyHeaders, "agents_create", {
    idempotencyKey: "proj-create-scope-1",
    harness: "pi",
    workspace: "file://mac_studio/tmp",
    projectId,
  });
  assert.equal(badScope.isError, true);
  assert.equal(receivedFrames.length, 0, "agents:own token must not file into projects");

  const writes: unknown[] = [];
  let modelAccepted = true;
  daemon.answer("axo.remote.session.model.set", params => {
    writes.push(params);
    return { saved: modelAccepted };
  });

  // Before any defaults are set, existing clients keep selecting the harness.
  const unconfigured = { idempotencyKey: "no-default", workspace: "file://mac_studio/tmp", projectId };
  const missing = await callTool(h, owner.headers, "agents_create", unconfigured);
  assert.equal(missing.isError, true);
  assert.equal(receivedFrames.length, 0);
  const legacy = await callTool(h, owner.headers, "agents_create", { ...unconfigured, harness: "pi" });
  assert.equal(legacy.isError, false);
  assert.equal(legacy.data.projectFiled, true);
  assert.equal(writes.length, 0);
  assert.deepEqual((receivedFrames[0]!.params as { arguments: unknown }).arguments,
    { idempotencyKey: "no-default", harness: "pi", workspace: "/tmp" });
  const oldSessionId = newSessionId;
  newSessionId = crypto.randomUUID();
  receivedFrames.length = 0;

  const webId = "tab-" + crypto.randomUUID();
  const web = await Peer.connectClient(h.url, webId, webSession.headers);
  t.after(() => web.close());
  await web.call("axo.client.hello", { protocolVersion: 3, clientId: webId });
  const snapshot = await web.call(PROJECTS_METHOD, { op: "list" });
  assert.ok("result" in snapshot);
  const model = { provider: "local", id: "fast" };
  const write = await web.call(PROJECTS_METHOD, {
    op: "update", id: projectId, revision: projectSnapshotSchema.parse(snapshot.result).revision,
    coordinatorModel: { agent: "pi" }, sessionModel: { agent: "codex", model, thinkingLevel: "high" },
  });
  assert.ok("result" in write, JSON.stringify(write));

  // 2. Valid projectId creates the agent (without forwarding projectId to axod) and files it immediately
  //    even though the daemon has NOT sent an `axo.host.sync` manifest for `newSessionId` yet!
  const agentCreated = await callTool(h, owner.headers, "agents_create", {
    idempotencyKey: "proj-create-ok-1",
    name: "Spock DST",
    workspace: "file://mac_studio/tmp",
    projectId,
  });
  assert.equal(agentCreated.isError, false, JSON.stringify(agentCreated.data));
  assert.equal(agentCreated.data.projectId, projectId);
  assert.equal(agentCreated.data.projectFiled, true);
  assert.equal(receivedFrames.length, 1);
  const forwardedArgs = (receivedFrames[0]!.params as { arguments: Record<string, unknown> }).arguments;
  assert.equal("projectId" in forwardedArgs, false, "projectId must be stripped before forwarding to axod");

  assert.equal(forwardedArgs.harness, "codex");
  assert.deepEqual(writes, [{ target: { hostId: host.hostId, hostGeneration: host.hostGeneration },
    sessionId: newSessionId, model, thinkingLevel: "high" }]);
  isNew = false;
  const retried = await callTool(h, owner.headers, "agents_create", {
    idempotencyKey: "proj-create-ok-1", name: "Spock DST", workspace: "file://mac_studio/tmp", projectId,
  });
  assert.equal(retried.isError, false);
  assert.equal(writes.length, 1, "a replay must leave the current model untouched");
  isNew = true;
  const attached = await callTool(h, owner.headers, "agents_create", {
    idempotencyKey: "proj-attach", harness: "codex", sessionId: `mac_studio:${newSessionId}`, projectId,
  });
  assert.equal(attached.isError, false);
  assert.equal(writes.length, 1, "attaching to an existing log must leave its settings alone");
  const explicit = await callTool(h, owner.headers, "agents_create", {
    idempotencyKey: "proj-explicit", harness: "pi", workspace: "file://mac_studio/tmp", projectId,
  });
  assert.equal(explicit.isError, false);
  assert.equal(writes.length, 1, "an explicit different harness must not receive another harness’s model");

  // Confirm the session is now stored in the project.
  const fetched = await callTool(h, owner.headers, "projects_get", { projectId });
  const proj = PROJECT_TOOLS.projects_get.output.parse(fetched.data).project;
  assert.deepEqual(proj.sessions.map((s) => s.id), [`mac_studio:${oldSessionId}`, `mac_studio:${newSessionId}`]);
  modelAccepted = false;
  newSessionId = crypto.randomUUID();
  const failed = await callTool(h, owner.headers, "agents_create", {
    idempotencyKey: "model-failure", harness: "codex", workspace: "file://mac_studio/tmp", projectId,
  });
  assert.equal(failed.isError, true);
  assert.match(JSON.stringify(failed.data), /could not set the project model/);
  assert.equal(writes.length, 2);
});
