import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { test } from "node:test";
import {
  appendResultSchema,
  CLIENT_METHODS,
  hostSyncResultSchema,
} from "@axo/protocol";
import { ErrorResultSchema as ManagedAgentsErrorSchema } from "../../../mcp/managed-agents/schema/draft/schema.ts";
import { ErrorResultSchema as ProjectsErrorSchema, TOOLS as PROJECT_TOOLS } from "../../../mcp/projects/schema/draft/schema.ts";
import { ErrorResultSchema as SessionsErrorSchema } from "../../../mcp/sessions/schema/draft/schema.ts";
import { harness, Peer, signIn, signInNative, type Harness } from "./harness";
import { FakeTranscript, connectHost, pairHost, userMessage, type PairedHost } from "./account-support";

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
  const redirectUri = "http://127.0.0.1:43124/callback";
  const reg = await fetch(new URL("/oauth/register", h.url), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_name: "Safety Test Client", redirect_uris: [redirectUri] }),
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
  authUrl.searchParams.set("state", "st-guard");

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

async function syncTranscripts(
  daemon: Peer,
  host: PairedHost,
  transcripts: FakeTranscript[],
  round: number,
) {
  const synced = await daemon.call("axo.host.sync", {
    hostId: host.hostId,
    hostGeneration: host.hostGeneration,
    round,
    sessions: transcripts.map((t) => t.manifestRow()),
  });
  assert.ok("result" in synced);
  hostSyncResultSchema.parse(synced.result);
  for (const transcript of transcripts) {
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
}

test("project coordinators cannot be archived or erased via MCP or WebSocket until coordinator is changed or cleared", async (t) => {
  const h = await harness();
  t.after(() => h.close());

  const subject = crypto.randomUUID();
  const owner = await signInNative(h, subject);
  const host = await pairHost(h, owner, "Mac Studio");
  const daemon = await connectHost(h, owner, host);
  t.after(() => daemon.close());

  const coord = await FakeTranscript.create();
  await coord.write(userMessage("Coordinate project"));
  const worker = await FakeTranscript.create();
  await worker.write(userMessage("Run task"));
  await syncTranscripts(daemon, host, [coord, worker], 1);

  const receivedMcpCalls: Array<{ name: string; args: Record<string, unknown>; access?: string }> = [];
  const receivedCloseCalls: string[] = [];

  daemon.answer("axo.remote.mcp", (rawParams) => {
    const p = rawParams as {
      access?: string;
      frame: { id?: unknown; method: string; params?: { name?: string; arguments?: Record<string, unknown> } };
    };
    const frame = p.frame;
    if (frame.method === "tools/call" && frame.params?.name) {
      receivedMcpCalls.push({
        name: frame.params.name,
        args: { ...(frame.params.arguments ?? {}) },
        access: p.access,
      });
      if (frame.params.name === "agents_delete") {
        return {
          response: {
            jsonrpc: "2.0",
            id: frame.id,
            result: {
              content: [{ type: "text", text: "{}" }],
              structuredContent: {},
            },
          },
        };
      }
      if (frame.params.name === "sessions_delete") {
        return {
          response: {
            jsonrpc: "2.0",
            id: frame.id,
            result: {
              content: [{ type: "text", text: "{}" }],
              structuredContent: {},
            },
          },
        };
      }
    }
    return { response: { jsonrpc: "2.0", id: frame.id ?? 1, result: {} } };
  });

  daemon.answer("axo.remote.session.close", (rawParams) => {
    const p = rawParams as { sessionId: string };
    receivedCloseCalls.push(p.sessionId);
    return { closed: true, sessionId: p.sessionId };
  });

  // Create project with coord + worker and assign coord as coordinator.
  const created = await callTool(h, owner.headers, "projects_create", {
    name: "GuardProject",
    sessions: [`mac_studio:${coord.sessionId}`, `mac_studio:${worker.sessionId}`],
  });
  assert.equal(created.isError, false);
  const projectId = PROJECT_TOOLS.projects_create.output.parse(created.data).project.id;

  const coordinated = await callTool(h, owner.headers, "projects_coordinate", {
    projectId,
    session: `mac_studio:${coord.sessionId}`,
  });
  assert.equal(coordinated.isError, false);

  // 1. Fleet MCP `agents_delete` (archive & erase) MUST reject coordinator without forwarding to daemon.
  const archiveCoord = await callTool(h, owner.headers, "agents_delete", {
    agentId: `mac_studio:${coord.sessionId}`,
    mode: "archive",
  });
  assert.equal(archiveCoord.isError, true);
  const archiveErr = ManagedAgentsErrorSchema.parse(archiveCoord.data).error;
  assert.equal(archiveErr.code, "forbidden");
  assert.equal(archiveErr.retry, "never");
  assert.match(archiveErr.message, /Choose another coordinator in Projects before archiving this session/);

  const eraseCoord = await callTool(h, owner.headers, "agents_delete", {
    agentId: `mac_studio:${coord.sessionId}`,
    mode: "erase",
  });
  assert.equal(eraseCoord.isError, true);
  const eraseErr = ManagedAgentsErrorSchema.parse(eraseCoord.data).error;
  assert.equal(eraseErr.code, "forbidden");
  assert.equal(eraseErr.retry, "never");
  assert.match(eraseErr.message, /Choose another coordinator in Projects before deleting this session/);

  // 2. Per-host MCP endpoint `agents_delete` (archive & erase) MUST also reject coordinator.
  const perHostPath = `/api/v1/account/hosts/mac_studio/mcp`;
  const perHostArchive = await callTool(
    h,
    owner.headers,
    "agents_delete",
    { agentId: coord.sessionId, mode: "archive" },
    perHostPath,
  );
  assert.equal(perHostArchive.isError, true);
  assert.equal(ManagedAgentsErrorSchema.parse(perHostArchive.data).error.code, "forbidden");
  assert.match(
    ManagedAgentsErrorSchema.parse(perHostArchive.data).error.message,
    /Choose another coordinator in Projects before archiving this session/,
  );

  const perHostErase = await callTool(
    h,
    owner.headers,
    "agents_delete",
    { agentId: coord.sessionId, mode: "erase" },
    perHostPath,
  );
  assert.equal(perHostErase.isError, true);
  assert.equal(ManagedAgentsErrorSchema.parse(perHostErase.data).error.code, "forbidden");

  // 3. Fleet MCP `sessions_delete` (archive & erase) MUST also reject coordinator.
  const sessArchive = await callTool(h, owner.headers, "sessions_delete", {
    sessionId: `mac_studio:${coord.sessionId}`,
    mode: "archive",
  });
  assert.equal(sessArchive.isError, true);
  const sessErr = SessionsErrorSchema.parse(sessArchive.data).error;
  assert.equal(sessErr.code, "unsupported");
  assert.equal(sessErr.retry, "never");
  assert.match(sessErr.message, /Choose another coordinator in Projects before archiving this session/);

  const sessErase = await callTool(h, owner.headers, "sessions_delete", {
    sessionId: `mac_studio:${coord.sessionId}`,
    mode: "erase",
  });
  assert.equal(sessErase.isError, true);
  assert.equal(SessionsErrorSchema.parse(sessErase.data).error.retry, "never");

  assert.equal(receivedMcpCalls.length, 0, "no delete MCP call should reach the daemon for a coordinator");

  // 4. Protocol 3 direct HostDO WebSocket `axo.remote.session.close` MUST reject coordinator.
  const p3ClientId = `p3-${crypto.randomUUID()}`;
  const p3HostSocket = await Peer.connectHostClient(h.url, host.hostId, p3ClientId, owner.headers);
  t.after(() => p3HostSocket.close());
  const p3Hello = await p3HostSocket.call(CLIENT_METHODS.hello, { protocolVersion: 3, clientId: p3ClientId, connection: 1 });
  assert.ok("result" in p3Hello, JSON.stringify(p3Hello));

  const p3CloseCoord = await p3HostSocket.call(CLIENT_METHODS.command, {
    hostId: host.hostId,
    method: "axo.remote.session.close",
    params: {
      target: { hostId: host.hostId, hostGeneration: host.hostGeneration },
      sessionId: coord.sessionId,
    },
  });
  assert.ok("error" in p3CloseCoord, "Protocol 3 close of coordinator must fail");
  assert.equal(p3CloseCoord.error.code, -32602);
  assert.match(p3CloseCoord.error.message, /Choose another coordinator in Projects before archiving this session/);

  // 5. Protocol 2 ClientDO WebSocket `axo.remote.session.close` MUST also reject coordinator.
  const p2ClientId = `p2-${crypto.randomUUID()}`;
  const p2Socket = await Peer.connectClient(h.url, p2ClientId, owner.headers);
  t.after(() => p2Socket.close());
  const p2Hello = await p2Socket.call(CLIENT_METHODS.hello, { protocolVersion: 2, clientId: p2ClientId });
  assert.ok("result" in p2Hello, JSON.stringify(p2Hello));

  const p2CloseCoord = await p2Socket.call(CLIENT_METHODS.command, {
    hostId: host.hostId,
    method: "axo.remote.session.close",
    params: {
      target: { hostId: host.hostId, hostGeneration: host.hostGeneration },
      sessionId: coord.sessionId,
    },
  });
  assert.ok("error" in p2CloseCoord, "Protocol 2 close of coordinator must fail");
  assert.equal(p2CloseCoord.error.code, -32602);
  assert.match(p2CloseCoord.error.message, /Choose another coordinator in Projects before archiving this session/);
  assert.equal(receivedCloseCalls.length, 0, "no close command should reach the daemon for a coordinator");

  // 6. Promote worker to coordinator -> former coordinator CAN now be archived/erased & closed, while worker is protected.
  const promoted = await callTool(h, owner.headers, "projects_coordinate", {
    projectId,
    session: `mac_studio:${worker.sessionId}`,
  });
  assert.equal(promoted.isError, false);

  const workerBlocked = await callTool(h, owner.headers, "agents_delete", {
    agentId: `mac_studio:${worker.sessionId}`,
    mode: "archive",
  });
  assert.equal(workerBlocked.isError, true);
  assert.equal(ManagedAgentsErrorSchema.parse(workerBlocked.data).error.code, "forbidden");

  const formerCoordArchive = await callTool(h, owner.headers, "agents_delete", {
    agentId: `mac_studio:${coord.sessionId}`,
    mode: "archive",
  });
  assert.equal(formerCoordArchive.isError, false);

  const formerCoordErase = await callTool(h, owner.headers, "agents_delete", {
    agentId: `mac_studio:${coord.sessionId}`,
    mode: "erase",
  });
  assert.equal(formerCoordErase.isError, false);

  const formerCoordClose = await p3HostSocket.call(CLIENT_METHODS.command, {
    hostId: host.hostId,
    method: "axo.remote.session.close",
    params: {
      target: { hostId: host.hostId, hostGeneration: host.hostGeneration },
      sessionId: coord.sessionId,
    },
  });
  assert.ok("result" in formerCoordClose, JSON.stringify(formerCoordClose));
  assert.deepEqual(receivedCloseCalls, [coord.sessionId]);

  // 7. Clear coordinator by unfiling worker -> worker can now be deleted too.
  const unfiled = await callTool(h, owner.headers, "projects_move", {
    projectId: null,
    sessions: [`mac_studio:${worker.sessionId}`],
  });
  assert.equal(unfiled.isError, false);

  const workerDeleted = await callTool(h, owner.headers, "agents_delete", {
    agentId: `mac_studio:${worker.sessionId}`,
    mode: "archive",
  });
  assert.equal(workerDeleted.isError, false);
});

test("agents_list({ projectId }) strictly filters to project members across hosts, paginates cleanly, and rejects invalid/unknown projectId", async (t) => {
  const h = await harness();
  t.after(() => h.close());

  const subject = crypto.randomUUID();
  const webSession = await signIn(h, subject);
  const owner = await signInNative(h, subject);
  const ownOnlyHeaders = await issueScopedOAuthToken(h, webSession.headers.Cookie!, "agents:own");

  const hostA = await pairHost(h, owner, "Mac Studio");
  const hostB = await pairHost(h, owner, "Mac Mini");
  const daemonA = await connectHost(h, owner, hostA);
  const daemonB = await connectHost(h, owner, hostB);
  t.after(() => daemonA.close());
  t.after(() => daemonB.close());

  const aInProj1 = await FakeTranscript.create();
  await aInProj1.write(userMessage("A1"));
  const aInProj2 = await FakeTranscript.create();
  await aInProj2.write(userMessage("A2"));
  const aStandalone = await FakeTranscript.create();
  await aStandalone.write(userMessage("A-standalone"));
  const bInProj1 = await FakeTranscript.create();
  await bInProj1.write(userMessage("B1"));
  const bStandalone = await FakeTranscript.create();
  await bStandalone.write(userMessage("B-standalone"));

  await syncTranscripts(daemonA, hostA, [aInProj1, aInProj2, aStandalone], 1);
  await syncTranscripts(daemonB, hostB, [bInProj1, bStandalone], 1);

  let hostAListCalls = 0;
  let hostBListCalls = 0;

  // Host A simulates multi-page results: page 1 has standalone + proj2, page 2 has proj1!
  const hostAPage1 = [
    {
      id: aStandalone.sessionId,
      sessionId: aStandalone.sessionId,
      name: "Standalone A",
      harness: "pi",
      status: "idle",
      workspace: "/tmp/a",
      lastActivityAt: "2026-12-20T12:05:00.000Z",
    },
    {
      id: aInProj2.sessionId,
      sessionId: aInProj2.sessionId,
      name: "Proj2 A",
      harness: "pi",
      status: "idle",
      workspace: "/tmp/a",
      lastActivityAt: "2026-12-20T12:04:00.000Z",
    },
  ];
  const hostAPage2 = [
    {
      id: aInProj1.sessionId,
      sessionId: aInProj1.sessionId,
      name: "Proj1 A",
      harness: "pi",
      status: "working",
      workspace: "/tmp/a",
      lastActivityAt: "2026-12-20T12:01:00.000Z",
    },
  ];

  daemonA.answer("axo.remote.mcp", (rawParams) => {
    const frame = (rawParams as { frame: { id?: unknown; method: string; params?: { name?: string; arguments?: Record<string, unknown> } } }).frame;
    if (frame.method === "tools/call" && frame.params?.name === "agents_list") {
      hostAListCalls += 1;
      const cursor = frame.params.arguments?.cursor;
      const status = frame.params.arguments?.status as string[] | undefined;
      const pageAgents = cursor === "l1:1797768240:page2" ? hostAPage2 : hostAPage1;
      const filtered = status ? pageAgents.filter((a) => status.includes(a.status)) : pageAgents;
      const nextCursor = cursor === "l1:1797768240:page2" ? undefined : "l1:1797768240:page2";
      const data = { agents: filtered, ...(nextCursor ? { nextCursor } : {}) };
      return {
        response: {
          jsonrpc: "2.0",
          id: frame.id,
          result: { content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data },
        },
      };
    }
    return { response: { jsonrpc: "2.0", id: frame.id ?? 1, result: {} } };
  });

  const hostBAgents = [
    {
      id: bInProj1.sessionId,
      sessionId: bInProj1.sessionId,
      name: "Proj1 B",
      harness: "pi",
      status: "idle",
      workspace: "/tmp/b",
      lastActivityAt: "2026-12-20T12:03:00.000Z",
    },
    {
      id: bStandalone.sessionId,
      sessionId: bStandalone.sessionId,
      name: "Standalone B",
      harness: "pi",
      status: "idle",
      workspace: "/tmp/b",
      lastActivityAt: "2026-12-20T12:02:00.000Z",
    },
  ];
  daemonB.answer("axo.remote.mcp", (rawParams) => {
    const frame = (rawParams as { frame: { id?: unknown; method: string; params?: { name?: string; arguments?: Record<string, unknown> } } }).frame;
    if (frame.method === "tools/call" && frame.params?.name === "agents_list") {
      hostBListCalls += 1;
      const status = frame.params.arguments?.status as string[] | undefined;
      const filtered = status ? hostBAgents.filter((a) => status.includes(a.status)) : hostBAgents;
      const data = { agents: filtered };
      return {
        response: {
          jsonrpc: "2.0",
          id: frame.id,
          result: { content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data },
        },
      };
    }
    return { response: { jsonrpc: "2.0", id: frame.id ?? 1, result: {} } };
  });

  const proj1Res = await callTool(h, owner.headers, "projects_create", {
    name: "Alpha",
    sessions: [`mac_studio:${aInProj1.sessionId}`, `mac_mini:${bInProj1.sessionId}`],
  });
  assert.equal(proj1Res.isError, false);
  const proj1Id = PROJECT_TOOLS.projects_create.output.parse(proj1Res.data).project.id;

  const proj2Res = await callTool(h, owner.headers, "projects_create", {
    name: "Beta",
    sessions: [`mac_studio:${aInProj2.sessionId}`],
  });
  assert.equal(proj2Res.isError, false);
  const proj2Id = PROJECT_TOOLS.projects_create.output.parse(proj2Res.data).project.id;

  const emptyProjRes = await callTool(h, owner.headers, "projects_create", { name: "Empty" });
  assert.equal(emptyProjRes.isError, false);
  const emptyProjId = PROJECT_TOOLS.projects_create.output.parse(emptyProjRes.data).project.id;

  // Verify `agents_list` advertises `projectId` on `/mcp`, and NOT on `/mcp/managed-agents`.
  const allTools = (await mcpRpc(h, owner.headers, "tools/list", {}, "/mcp")).result?.tools as Array<{
    name: string;
    inputSchema?: { properties?: Record<string, unknown> };
  }>;
  assert.ok(allTools.find((tool) => tool.name === "agents_list")?.inputSchema?.properties?.projectId);
  assert.ok(allTools.find((tool) => tool.name === "agents_delete")?.inputSchema?.properties?.projectId);

  const managedTools = (await mcpRpc(h, owner.headers, "tools/list", {}, "/mcp/managed-agents")).result?.tools as Array<{
    name: string;
    inputSchema?: { properties?: Record<string, unknown> };
  }>;
  assert.equal(managedTools.find((tool) => tool.name === "agents_list")?.inputSchema?.properties?.projectId, undefined);
  assert.equal(managedTools.find((tool) => tool.name === "agents_delete")?.inputSchema?.properties?.projectId, undefined);

  // 1. Unknown / invalid projectId MUST error and NEVER return unfiltered sessions or touch hosts.
  hostAListCalls = 0;
  hostBListCalls = 0;
  const unknownProj = await callTool(h, owner.headers, "agents_list", { projectId: crypto.randomUUID() });
  assert.equal(unknownProj.isError, true);
  assert.equal(ManagedAgentsErrorSchema.parse(unknownProj.data).error.code, "unsupported");
  assert.equal(hostAListCalls, 0);
  assert.equal(hostBListCalls, 0);

  const badUuid = await callTool(h, owner.headers, "agents_list", { projectId: "not-a-uuid" });
  assert.equal(badUuid.isError, true);
  assert.equal(ManagedAgentsErrorSchema.parse(badUuid.data).error.code, "unsupported");
  assert.equal(hostAListCalls, 0);
  assert.equal(hostBListCalls, 0);

  // 2. Narrow agents:own token is forbidden from projectId filter.
  const ownFiltered = await callTool(h, ownOnlyHeaders, "agents_list", { projectId: proj1Id });
  assert.equal(ownFiltered.isError, true);
  assert.equal(ManagedAgentsErrorSchema.parse(ownFiltered.data).error.code, "forbidden");
  assert.equal(hostAListCalls, 0);
  assert.equal(hostBListCalls, 0);

  // 3. /mcp/managed-agents rejects projectId cleanly.
  const onManagedProfile = await callTool(h, owner.headers, "agents_list", { projectId: proj1Id }, "/mcp/managed-agents");
  assert.equal(onManagedProfile.isError, true);
  assert.equal(ManagedAgentsErrorSchema.parse(onManagedProfile.data).error.code, "unsupported");
  assert.equal(hostAListCalls, 0);
  assert.equal(hostBListCalls, 0);

  // 4. Empty project returns [] without querying any host.
  const emptyList = await callTool(h, owner.headers, "agents_list", { projectId: emptyProjId });
  assert.equal(emptyList.isError, false);
  assert.deepEqual(emptyList.data.agents, []);
  assert.equal(hostAListCalls, 0);
  assert.equal(hostBListCalls, 0);

  // 5. Project Alpha returns ONLY Alpha's 2 members across both hosts (even though Host A's member is on page 2!).
  const alphaList = await callTool(h, owner.headers, "agents_list", { projectId: proj1Id });
  assert.equal(alphaList.isError, false);
  const alphaIds = (alphaList.data.agents as Array<{ id: string }>).map((a) => a.id);
  assert.deepEqual(alphaIds, [`mac_mini:${bInProj1.sessionId}`, `mac_studio:${aInProj1.sessionId}`]);

  // 6. Pagination with projectId works across pages without leaking non-members.
  const page1 = await callTool(h, owner.headers, "agents_list", { projectId: proj1Id, limit: 1 });
  assert.equal(page1.isError, false);
  assert.deepEqual(
    (page1.data.agents as Array<{ id: string }>).map((a) => a.id),
    [`mac_mini:${bInProj1.sessionId}`],
  );
  assert.equal(typeof page1.data.nextCursor, "string");

  const page2 = await callTool(h, owner.headers, "agents_list", {
    projectId: proj1Id,
    limit: 1,
    cursor: page1.data.nextCursor as string,
  });
  assert.equal(page2.isError, false);
  assert.deepEqual(
    (page2.data.agents as Array<{ id: string }>).map((a) => a.id),
    [`mac_studio:${aInProj1.sessionId}`],
  );
  assert.equal(page2.data.nextCursor, undefined);

  // 7. Project Beta only queries Host A (never Host B, which has 0 Beta members).
  hostAListCalls = 0;
  hostBListCalls = 0;
  const betaList = await callTool(h, owner.headers, "agents_list", { projectId: proj2Id });
  assert.equal(betaList.isError, false);
  assert.deepEqual(
    (betaList.data.agents as Array<{ id: string }>).map((a) => a.id),
    [`mac_studio:${aInProj2.sessionId}`],
  );
  assert.equal(hostBListCalls, 0, "hosts with no members in projectId should not be queried");

  // 8. Invalid status or cursor fails loudly instead of silently returning empty/unfiltered results.
  const badStatus = await callTool(h, owner.headers, "agents_list", { status: ["running"] });
  assert.equal(badStatus.isError, true);
  assert.equal(ManagedAgentsErrorSchema.parse(badStatus.data).error.code, "unsupported");

  const badCursor = await callTool(h, owner.headers, "agents_list", { cursor: 123 as unknown as string });
  assert.equal(badCursor.isError, true);
  assert.equal(ManagedAgentsErrorSchema.parse(badCursor.data).error.code, "unsupported");
});

test("unknown tool arguments are strictly rejected across all fleet MCP tools and per-host MCP endpoint", async (t) => {
  const h = await harness();
  t.after(() => h.close());

  const subject = crypto.randomUUID();
  const owner = await signInNative(h, subject);
  const host = await pairHost(h, owner, "Mac Studio");
  const daemon = await connectHost(h, owner, host);
  t.after(() => daemon.close());

  let daemonMcpCalls = 0;
  daemon.answer("axo.remote.mcp", (rawParams) => {
    daemonMcpCalls += 1;
    const frame = (rawParams as { frame: { id?: unknown } }).frame;
    return { response: { jsonrpc: "2.0", id: frame.id ?? 1, result: {} } };
  });

  const dummyId = `mac_studio:${crypto.randomUUID()}`;
  const dummyProjectId = crypto.randomUUID();

  // 1. Non-object `arguments` rejected with JSON-RPC -32602.
  const badArgsType = await mcpRpc(h, owner.headers, "tools/call", {
    name: "agents_list",
    arguments: ["not-an-object"],
  });
  assert.equal(badArgsType.error?.code, -32602);

  // 2. Managed-agents, supervision, hosts, and sessions tools reject unknown keys with `unsupported`.
  const managedCases: Array<[string, Record<string, unknown>]> = [
    ["hosts_list", { unknownKey: true }],
    ["agents_list", { unknownFilter: "foo" }],
    ["agents_list", { project: dummyProjectId }],
    ["agents_list", { project_id: dummyProjectId }],
    ["agents_list", { state: "idle" }],
    ["agents_get", { agentId: dummyId, bogus: 1 }],
    ["agents_create", { idempotencyKey: "k-12345678", harness: "pi", project: dummyProjectId }],
    ["agents_prompt", { agentId: dummyId, requestId: "r-12345678", text: "hi", extra: "nope" }],
    ["agents_delete", { agentId: dummyId, mode: "archive", force: true }],
    ["agents_update", { agentId: dummyId, name: "New", unknownFlag: true }],
    ["agents_supervise", { supervisor: dummyId, worker: dummyId, bogus: true }],
    ["agents_unsupervise", { supervisionId: "sup_1", bogus: true }],
    ["agents_supervisions", { bogus: true }],
    ["sessions_list", { projectId: dummyProjectId }],
    ["sessions_delete", { sessionId: dummyId, mode: "archive", force: true }],
  ];

  for (const [toolName, args] of managedCases) {
    const res = await callTool(h, owner.headers, toolName, args);
    assert.equal(res.isError, true, `${toolName} with unknown args must return isError`);
    const err = res.data.error as { code: string; message: string; retry: string };
    assert.equal(err.code, "unsupported", `${toolName}: unexpected code ${err.code}`);
    assert.equal(err.retry, "never", `${toolName}: unexpected retry ${err.retry}`);
    assert.match(err.message, /Unknown argument/, `${toolName}: missing helpful message`);
  }

  // 3. Per-host MCP endpoint also rejects unknown keys on managed-agents tools.
  const perHostUnknown = await callTool(
    h,
    owner.headers,
    "agents_list",
    { project_id: dummyProjectId },
    "/api/v1/account/hosts/mac_studio/mcp",
  );
  assert.equal(perHostUnknown.isError, true);
  assert.equal(ManagedAgentsErrorSchema.parse(perHostUnknown.data).error.code, "unsupported");

  // 4. All 7 projects_* tools reject unknown keys with `invalid_argument`.
  const projectCases: Array<[string, Record<string, unknown>]> = [
    ["projects_list", { bogus: true }],
    ["projects_get", { projectId: dummyProjectId, bogus: true }],
    ["projects_create", { name: "Test", bogus: true }],
    ["projects_update", { projectId: dummyProjectId, name: "Test", bogus: true }],
    ["projects_move", { projectId: dummyProjectId, sessions: [dummyId], bogus: true }],
    ["projects_coordinate", { projectId: dummyProjectId, session: dummyId, bogus: true }],
    ["projects_usage", { projectId: dummyProjectId, bogus: true }],
  ];

  for (const [toolName, args] of projectCases) {
    const res = await callTool(h, owner.headers, toolName, args);
    assert.equal(res.isError, true, `${toolName} with unknown args must return isError`);
    const err = ProjectsErrorSchema.parse(res.data).error;
    assert.equal(err.code, "invalid_argument");
    assert.equal(err.retry, "never");
    assert.match(err.message, /Unknown argument/);
  }

  assert.equal(daemonMcpCalls, 0, "unknown-argument calls must never be forwarded to a host daemon");
});

test("agents_delete enforces optional projectId cross-project precondition and forwards agents:own access scope", async (t) => {
  const h = await harness();
  t.after(() => h.close());

  const subject = crypto.randomUUID();
  const webSession = await signIn(h, subject);
  const owner = await signInNative(h, subject);
  const ownOnlyHeaders = await issueScopedOAuthToken(h, webSession.headers.Cookie!, "agents:own");

  const host = await pairHost(h, owner, "Mac Studio");
  const daemon = await connectHost(h, owner, host);
  t.after(() => daemon.close());

  const sA = await FakeTranscript.create();
  await sA.write(userMessage("Member of A"));
  const sB = await FakeTranscript.create();
  await sB.write(userMessage("Member of B"));
  await syncTranscripts(daemon, host, [sA, sB], 1);

  const capturedDeletes: Array<{ access?: string; args: Record<string, unknown> }> = [];
  daemon.answer("axo.remote.mcp", (rawParams) => {
    const p = rawParams as {
      access?: string;
      frame: { id?: unknown; method: string; params?: { name?: string; arguments?: Record<string, unknown> } };
    };
    const frame = p.frame;
    if (frame.method === "tools/call" && frame.params?.name === "agents_delete") {
      capturedDeletes.push({ access: p.access, args: { ...(frame.params.arguments ?? {}) } });
      if (p.access === "owned") {
        // Simulate axod Principal::Remote rejecting delete of an agent it does not own.
        const envelope = { error: { code: "unknownAgent", message: "No such agent.", retry: "never" } };
        return {
          response: {
            jsonrpc: "2.0",
            id: frame.id,
            result: {
              isError: true,
              content: [{ type: "text", text: JSON.stringify(envelope) }],
              structuredContent: envelope,
            },
          },
        };
      }
      return {
        response: {
          jsonrpc: "2.0",
          id: frame.id,
          result: { content: [{ type: "text", text: "{}" }], structuredContent: {} },
        },
      };
    }
    return { response: { jsonrpc: "2.0", id: frame.id ?? 1, result: {} } };
  });

  const projARes = await callTool(h, owner.headers, "projects_create", {
    name: "Project A",
    sessions: [`mac_studio:${sA.sessionId}`],
  });
  const projAId = PROJECT_TOOLS.projects_create.output.parse(projARes.data).project.id;

  const projBRes = await callTool(h, owner.headers, "projects_create", {
    name: "Project B",
    sessions: [`mac_studio:${sB.sessionId}`],
  });
  assert.equal(projBRes.isError, false);

  // 1. Cross-project delete with projectId precondition is rejected before reaching daemon.
  const crossProject = await callTool(h, owner.headers, "agents_delete", {
    agentId: `mac_studio:${sB.sessionId}`,
    mode: "archive",
    projectId: projAId,
  });
  assert.equal(crossProject.isError, true);
  assert.equal(ManagedAgentsErrorSchema.parse(crossProject.data).error.code, "forbidden");
  assert.match(ManagedAgentsErrorSchema.parse(crossProject.data).error.message, /not a member of project/);
  assert.equal(capturedDeletes.length, 0);

  // 2. agents:own cannot use projectId precondition.
  const ownWithProject = await callTool(h, ownOnlyHeaders, "agents_delete", {
    agentId: `mac_studio:${sA.sessionId}`,
    mode: "archive",
    projectId: projAId,
  });
  assert.equal(ownWithProject.isError, true);
  assert.equal(ManagedAgentsErrorSchema.parse(ownWithProject.data).error.code, "forbidden");
  assert.equal(capturedDeletes.length, 0);

  // 3. agents:own calling agents_delete without projectId forwards access: "owned" (enforcing Principal::Remote isolation).
  const ownDelete = await callTool(h, ownOnlyHeaders, "agents_delete", {
    agentId: `mac_studio:${sA.sessionId}`,
    mode: "archive",
  });
  assert.equal(ownDelete.isError, true);
  assert.equal(ManagedAgentsErrorSchema.parse(ownDelete.data).error.code, "unknownAgent");
  assert.equal(capturedDeletes.length, 1);
  assert.equal(capturedDeletes[0]?.access, "owned");

  // 4. Same-project delete with projectId precondition succeeds and strips projectId before axod.
  const sameProject = await callTool(h, owner.headers, "agents_delete", {
    agentId: `mac_studio:${sA.sessionId}`,
    mode: "archive",
    projectId: projAId,
  });
  assert.equal(sameProject.isError, false);
  assert.equal(capturedDeletes.length, 2);
  assert.equal(capturedDeletes[1]?.access, "all");
  assert.deepEqual(capturedDeletes[1]?.args, { agentId: sA.sessionId, mode: "archive" });
});
