// A cloud with one Mac, and the app served by Vite against it, for the browser tests that drive
// what the Mac sends: the conversation's rendering (RFD0040) and its tools.
import { createServer as createHttpServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { realpathSync } from "node:fs";
import { once } from "node:events";
import { resolve } from "node:path";
import { ELICITATION_HISTORY_METHOD, elicitationHistoryRequestSchema, elicitationHistorySchema } from "@axo/protocol";
import { SESSION_CONTEXT_METHOD, sessionContextRequestSchema, sessionContextSnapshotSchema } from "@axo/protocol";
import { PROJECT_USAGE_METHOD, projectUsageRequestSchema, projectUsageResultSchema } from "@axo/protocol";
import {
  DEFAULT_PROJECT_DEFAULTS,
  PROJECT_DEFAULTS_CHANGED,
  PROJECT_DEFAULTS_METHOD,
  PROJECTS_METHOD,
  PROJECTS_CHANGED,
  PROJECT_CONFLICT,
  projectDefaultsPatchSchema,
  projectDefaultsRequestSchema,
  projectRequestSchema,
  BRANCH_METHOD,
  branchRequestSchema,
  QUEUE_CHANGED,
  QUEUE_CONFLICT,
  QUEUE_METHOD,
  changeQueue,
  queuePromptText,
  queueRequestSchema,
} from "@axo/protocol";
import { ASSISTANT_METHOD, ASSISTANT_CHANGED, ASSISTANT_CONFLICT, assistantRequestSchema } from "@axo/protocol";
import { fakeAssetUploads } from "./fake-asset-uploads.mjs";
import react from "@vitejs/plugin-react";
import { chromium } from "playwright-core";
import { WebSocketServer } from "ws";
import { createServer as createViteServer } from "vite";

export const hostId = "1e1e7f91-3d8f-4f97-8f71-4fc7d53313c6";
export const now = "2026-10-16T12:00:00.000Z";
const siteRoot = resolve(import.meta.dirname, "../../../sites/axo.leostera.dev");
export const chromePath = process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
export const sid = (n) => `${n.toString(16).padStart(8, "0")}-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
export const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
/** A one-pixel PNG, base64. */
export const PIXEL = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

/** Pi's line at `cursor`: a message entry. */
export function record(cursor, message, extra = undefined) {
  const entry = { type: "message", id: `entry-${cursor}`, parentId: cursor > 1 ? `entry-${cursor - 1}` : null, timestamp: now, ...(extra ?? {}), message };
  return { cursor, id: entry.id, format: "pi/3", hash: `sha256:${cursor.toString(16).padStart(64, "0")}`, line: JSON.stringify(entry) };
}

export function listed(sessionId, name, head) {
  return {
    hostId, sessionId, epoch: 1, head, status: "ready",
    metadata: { name, emoji: null, folderName: null, hasAgent: true, createdAt: null, lastMessageAt: Math.floor(Date.now() / 1000) - 60, archived: false },
  };
}

export async function freePort() {
  const server = createNetServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  await new Promise((done) => server.close(done));
  return port;
}

/**
 * A cloud with one Mac, whose socket the test drives: `transcripts` holds each chat's records, by
 * Session id, and `sessions` what the sidebar lists (see `listed`).
 */
export async function startCloud(transcripts, sessions, { models = [], commands = [], hosts, branches, projects = [], projectDefaults, sessionContext, projectUsage, build = "test" } = {}) {
  const projectState = { revision: 0, projects };
  const defaultsState = { ...DEFAULT_PROJECT_DEFAULTS, ...(projectDefaults ?? {}) };
  const assistant = { session: null, lease: null };
  const listedHosts = hosts ?? [{ hostId, hostGeneration: "f9c5761c-3b2d-42a8-bb19-9a8c0b8cf230", label: "Mac", hostKind: "macos", online: true, lastSeenAt: now }];
  const uploads = fakeAssetUploads();
  const modelSets = [];
  const prompts = [];
  const olderCalls = [];
  let healthBuild = build;
  let healthStatus = 200;
  let healthRequests = 0;
  let skipPromptReply = false;
  let missingProviderOnPrompt = false;
  let rejectNextModel = false;
  const sockets = new Set();
  let paused = false;
  let historyPaused = false;
  const pendingHistory = [];
  const pending = [];
  const heldReplies = new Map();
  const http = createHttpServer((request, response) => {
    response.setHeader("Content-Type", "application/json");
    if (request.url === "/api/health") {
      healthRequests += 1;
      response.setHeader("Cache-Control", "no-store");
      if (healthStatus !== 200) {
        response.statusCode = healthStatus;
        return response.end(JSON.stringify({ ok: false }));
      }
      return response.end(JSON.stringify({ ok: true, build: healthBuild }));
    }
    if (request.url?.startsWith("/api/v1/account/activity/integrity")) return response.end(JSON.stringify({ verified: true, events: 0, head: null, brokenAt: null, reason: null }));
    if (request.url?.startsWith("/api/v1/account/activity")) return response.end(JSON.stringify({ records: [] }));
    if (request.url?.startsWith("/api/v1/account/project-defaults")) {
      if (request.method === "GET") {
        return response.end(JSON.stringify(defaultsState));
      }
      if (request.method === "PUT") {
        const chunks = [];
        request.on("data", chunk => chunks.push(chunk));
        request.on("end", () => {
          try {
            const parsed = projectDefaultsPatchSchema.parse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
            if (parsed.maximizeParallelism !== undefined) defaultsState.maximizeParallelism = parsed.maximizeParallelism;
            if (parsed.instructions !== undefined) defaultsState.instructions = parsed.instructions;
            if (parsed.coordinatorModel !== undefined) defaultsState.coordinatorModel = parsed.coordinatorModel;
            if (parsed.sessionModel !== undefined) defaultsState.sessionModel = parsed.sessionModel;
            send(PROJECT_DEFAULTS_CHANGED, defaultsState);
            response.end(JSON.stringify(defaultsState));
          } catch {
            response.statusCode = 400;
            response.end(JSON.stringify({ error: "Invalid project defaults" }));
          }
        });
        return;
      }
      response.statusCode = 405;
      return response.end(JSON.stringify({ error: "Method not allowed" }));
    }
    const assetRoute = /^\/api\/v1\/account\/assets\/([a-f0-9]{64})(?:\/(uploads(?:\/.*)?))?$/.exec(request.url);
    if (assetRoute && (request.method !== "GET" || assetRoute[2])) {
      return uploads.handle(request, response, assetRoute[1], assetRoute[2] ?? "").catch(error => response.destroy(error));
    }
    // Downloads in the rendering fixtures return a one-pixel picture.
    if (request.url?.startsWith("/api/v1/account/assets/")) {
      response.setHeader("Content-Type", "image/png");
      return response.end(Buffer.from(PIXEL, "base64"));
    }
    response.statusCode = 404;
    response.end(JSON.stringify({ error: "not here" }));
  });
  const requests = new Map();
  const history = new Map();
  const answers = [];
  let holdAnswers = false;
  const answerReplies = [];
  const send = (method, params) => { for (const socket of sockets) socket.send(JSON.stringify({ jsonrpc: "2.0", method, params })); };
  function ask(elicitation) {
    const { id, sessionId, kind, askedBy, title, message, form, createdAt } = elicitation;
    if (!history.has(id) && (kind === "confirm" || kind === "form")) {
      history.set(id, { question: { id, sessionId, kind, askedBy, title, message, form, createdAt },
        epoch: 1, cursor: transcripts.get(sessionId)?.length ?? 0 });
    }
    requests.set(id, elicitation);
    send("axo.elicitation.requested", { hostId, elicitation });
  }
  function settle(id, action = "cancel") {
    const question = requests.get(id);
    if (!question) return;
    requests.delete(id);
    const entry = history.get(id);
    if (entry) Object.assign(entry, { action, answeredAt: Date.now() });
    send("axo.elicitation.resolved", { hostId, id, sessionId: question.sessionId, action });
  }
  // The queue belongs to the host, even when the last browser disconnects.
  const queues = new Map();
  const queueOf = sessionId => queues.get(sessionId) ?? { revision: 0, items: [] };
  function saveQueue(session, snapshot) {
    queues.set(session.sessionId, snapshot);
    send(QUEUE_CHANGED, { hostId: session.hostId, sessionId: session.sessionId, revision: snapshot.revision });
  }
  function dispatchOne(session) {
    const { sessionId, hostId } = session;
    const { revision, items } = queueOf(sessionId);
    const steer = items.find(item => item.state === "sending" && item.delivery === "steer");
    const item = steer ?? items[0];
    if (!item || item.editing || (!steer && (session.status !== "ready" || item.state !== "queued"))) return;
    prompts.push({
      target: { hostId, hostGeneration: listedHosts.find(host => host.hostId === hostId).hostGeneration },
      sessionId, commandId: item.id, text: queuePromptText(item),
      ...(item.attachments.length ? { attachments: item.attachments } : {}),
      ...(steer ? { delivery: "steer" } : {}),
    });
    saveQueue(session, { revision: revision + 1, items: items.filter(row => row.id !== item.id) });
  }
  const wss = new WebSocketServer({ noServer: true });
  http.on("upgrade", (request, socket, head) => wss.handleUpgrade(request, socket, head, (ws) => wss.emit("connection", ws)));
  wss.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("message", (raw) => {
      const call = JSON.parse(raw.toString());
      if (!call.method || call.id === undefined) return;
      const reply = (result) => {
        const send = error => { if (socket.readyState === 1) socket.send(JSON.stringify({ jsonrpc: "2.0", id: call.id,
          ...(error ? { error } : { result }) })); };
        if (heldReplies.has(call.method)) heldReplies.get(call.method).push(send);
        else if (paused) pending.push(send);
        else if (historyPaused && call.method === "axo.client.session.open") pendingHistory.push(send);
        else send();
      };
      if (call.method === "axo.client.hello" && call.params.protocolVersion !== 2) {
        return socket.send(JSON.stringify({ jsonrpc: "2.0", id: call.id, error: { code: -32602, message: "Invalid params" } }));
      }
      if (call.method === "axo.client.hello" || call.method === "axo.client.refresh") {
        reply({ hosts: listedHosts, sessions });
        for (const elicitation of requests.values()) socket.send(JSON.stringify({ jsonrpc: "2.0", method: "axo.elicitation.requested", params: { hostId, elicitation } }));
        return;
      }
      if (call.method === ASSISTANT_METHOD) {
        const request = assistantRequestSchema.parse(call.params);
        const conflict = () => socket.send(JSON.stringify({ jsonrpc: "2.0", id: call.id,
          error: { code: ASSISTANT_CONFLICT, message: "Already claimed" } }));
        if (request.op === "claim" && !assistant.session) {
          if (assistant.lease && request.token !== assistant.lease) return conflict();
          assistant.lease = request.token;
        }
        if (request.op === "release" && assistant.lease === request.token) assistant.lease = null;
        if (request.op === "bind") {
          if (request.token !== assistant.lease) return conflict();
          assistant.session = { hostId: request.hostId, sessionId: request.sessionId };
          assistant.lease = null;
          send(ASSISTANT_CHANGED, {});
        }
        return reply({ session: assistant.session, claimed: request.op === "claim" && assistant.lease === request.token });
      }
      if (call.method === ELICITATION_HISTORY_METHOD) {
        const request = elicitationHistoryRequestSchema.parse(call.params);
        const entries = [...history.values()].filter(entry => entry.action && entry.question.sessionId === request.sessionId && request.hostId === hostId);
        return reply(elicitationHistorySchema.parse({ entries }));
      }
      if (call.method === SESSION_CONTEXT_METHOD) {
        const request = sessionContextRequestSchema.parse(call.params);
        const snapshot = sessionContext?.(request) ?? { current: { role: "none", revision: 0 }, supplied: null };
        return reply(sessionContextSnapshotSchema.parse(snapshot));
      }
      if (call.method === PROJECT_USAGE_METHOD) {
        const request = projectUsageRequestSchema.parse(call.params);
        const result = projectUsage?.(request) ?? {
          revision: projectState.revision, rows: request.sessions.map(ref => ({ ...ref, inherited: 0, usage: null })),
        };
        if (result.error) return socket.send(JSON.stringify({ jsonrpc: "2.0", id: call.id, error: result.error }));
        return reply(projectUsageResultSchema.parse(result));
      }
      if (call.method === PROJECT_DEFAULTS_METHOD) {
        const request = projectDefaultsRequestSchema.parse(call.params);
        if (request.op === "get") return reply(defaultsState);
        if (request.maximizeParallelism !== undefined) defaultsState.maximizeParallelism = request.maximizeParallelism;
        if (request.instructions !== undefined) defaultsState.instructions = request.instructions;
        if (request.coordinatorModel !== undefined) defaultsState.coordinatorModel = request.coordinatorModel;
        if (request.sessionModel !== undefined) defaultsState.sessionModel = request.sessionModel;
        reply(defaultsState);
        send(PROJECT_DEFAULTS_CHANGED, defaultsState);
        return;
      }
      if (call.method === PROJECTS_METHOD) {
        const { op, revision, ...params } = projectRequestSchema.parse(call.params);
        if (op === "list") return reply(projectState);
        if (revision !== projectState.revision) return socket.send(JSON.stringify({
          jsonrpc: "2.0", id: call.id, error: { code: PROJECT_CONFLICT, message: "Stale snapshot" },
        }));
        if (op === "coordinate") projects.find(p => p.id === params.id).coordinator = params.sessions[0];
        if (op === "promote") projects.find(p => p.id === params.id).coordinator = params.sessions[0];
        else if (op === "update") {
          const current = projects.find(p => p.id === params.id);
          Object.assign(current, params);
          if (params.symbol === null) delete current.symbol;
          if (params.coordinatorModel === null) delete current.coordinatorModel;
          if (params.sessionModel === null) delete current.sessionModel;
        }
        else {
          for (const project of projects) project.sessions = project.sessions.filter(s =>
            !params.sessions.some(ref => ref.hostId === s.hostId && ref.sessionId === s.sessionId));
          if (op === "create") projects.push({ ...params, archived: false });
          else if (params.id) projects.find(p => p.id === params.id).sessions.push(...params.sessions);
        }
        projectState.revision++;
        reply(projectState);
        send(PROJECTS_CHANGED, { revision: projectState.revision });
        return;
      }
      if (call.method === BRANCH_METHOD) {
        const request = branchRequestSchema.parse(call.params);
        const result = branches?.(request, send) ?? { revision: 0, entries: [] };
        if (result.error) return socket.send(JSON.stringify({ jsonrpc: "2.0", id: call.id, error: result.error }));
        return reply(result);
      }
      if (call.method === "axo.client.session.older") {
        olderCalls.push(call.params);
        http.emit("session-older", call.params);
        const { sessionId, before, limit } = call.params;
        const records = (transcripts.get(sessionId) ?? []).filter(line => line.cursor < before).slice(-limit);
        return reply({ epoch: 1, records, older: records[0]?.cursor > 1 ? records[0].cursor : null });
      }
      if (call.method === QUEUE_METHOD) {
        const request = queueRequestSchema.parse(call.params);
        const session = sessions.find(s => s.hostId === request.hostId && s.sessionId === request.sessionId);
        if (!session) return socket.send(JSON.stringify({ jsonrpc: "2.0", id: call.id, error: { code: -32602, message: "Invalid session" } }));
        const current = queueOf(session.sessionId);
        if (request.op === "list") return reply(current);
        const next = changeQueue(current, request);
        if (!next) return socket.send(JSON.stringify({ jsonrpc: "2.0", id: call.id, error: { code: QUEUE_CONFLICT, message: "Queue changed" } }));
        saveQueue(session, next);
        dispatchOne(session);
        if (request.op === "steer" && skipPromptReply) { skipPromptReply = false; return; }
        return reply(queueOf(session.sessionId));
      }
      if (call.method === "axo.client.command") {
        const { method, params } = call.params;
        call.method = method;
        call.params = params;
      }
      if (call.method === "axo.elicitation.resolve") {
        answers.push(call.params);
        const question = requests.get(call.params.elicitationId);
        if (!question) return socket.send(JSON.stringify({ jsonrpc: "2.0", id: call.id, error: { code: -32011, message: "Already answered" } }));
        const { action, content } = call.params;
        settle(question.id, action);
        const done = () => {
          // Host resolution may arrive before the winning form submission is acknowledged.
          if (question.kind === "form" && action === "accept" && content) {
            history.get(question.id).content = content;
            send("axo.elicitation.resolved", { hostId, id: question.id, sessionId: question.sessionId, action });
          }
          reply({ resolved: true });
        };
        if (holdAnswers) answerReplies.push(done); else done();
        return;
      }
      if (call.method === "axo.remote.agents.list") return reply({ agents: ["pi", "codex"] });
      if (call.method === "axo.remote.session.commands") return reply({ commands });
      if (call.method === "axo.remote.agents.models" || call.method === "axo.remote.session.models") return reply({ models });
      if (call.method === "axo.remote.session.model.set") {
        modelSets.push(call.params);
        if (rejectNextModel) {
          rejectNextModel = false;
          const cloud = listedHosts.find(host => host.hostId === call.params.target.hostId)?.hostKind === "cloud";
          return socket.send(JSON.stringify({ jsonrpc: "2.0", id: call.id, error: { code: cloud ? -32010 : -32007, message: "provider needs sign-in" } }));
        }
        const index = sessions.findIndex(session => session.sessionId === call.params.sessionId);
        const pi = sessions[index].metadata.pi ?? { thinkingLevel: "off" };
        const selected = call.params.model ? models.find(model => model.provider === call.params.model.provider && model.id === call.params.model.id) : null;
        const model = selected ? { provider: selected.provider, id: selected.id, name: selected.name } : pi.model;
        const levels = selected?.thinkingLevels ?? models.find(item => item.provider === model.provider && item.id === model.id)?.thinkingLevels ?? [];
        const thinkingLevel = call.params.thinkingLevel ?? (levels.includes(pi.thinkingLevel) ? pi.thinkingLevel : levels[0] ?? "off");
        sessions[index] = { ...sessions[index], metadata: { ...sessions[index].metadata, pi: { model, thinkingLevel } } };
        reply({ saved: true });
        send("axo.client.sessions", { hostId: sessions[index].hostId, sessions: [sessions[index]] });
        return;
      }
      if (call.method === "axo.remote.session.create") {
        const sessionId = crypto.randomUUID();
        const row = { ...listed(sessionId, "New session", 0), hostId: call.params.target.hostId };
        const model = models[0];
        if (model) row.metadata.pi = { model: { provider: model.provider, id: model.id, name: model.name }, thinkingLevel: model.thinkingLevels[0] ?? "off" };
        else if (listedHosts.find(host => host.hostId === row.hostId)?.hostKind === "cloud") row.metadata.pi = { model: null, thinkingLevel: "off" };
        row.metadata.agent = call.params.agent ?? "pi";
        sessions.push(row);
        transcripts.set(sessionId, []);
        reply({ session: { hostId: row.hostId, sessionId, shells: [], layout: null, updatedAt: now } });
        send("axo.client.sessions", { hostId: row.hostId, sessions: [row] });
        return;
      }
      if (call.method === "axo.remote.session.close") {
        const index = sessions.findIndex(session => session.hostId === call.params.target.hostId && session.sessionId === call.params.sessionId);
        if (index >= 0) {
          sessions[index] = { ...sessions[index], metadata: { ...sessions[index].metadata, archived: true } };
        }
        return reply({ closed: true, sessionId: call.params.sessionId });
      }
      if (call.method === "axo.remote.session.prompt") {
        prompts.push(call.params);
        if (missingProviderOnPrompt) {
          missingProviderOnPrompt = false;
          return socket.send(JSON.stringify({ jsonrpc: "2.0", id: call.id, error: { code: -32010, message: "Connect a cloud provider" } }));
        }
        if (skipPromptReply) { skipPromptReply = false; return; }
        return reply({ accepted: true });
      }
      if (call.method === "axo.client.session.open") {
        http.emit("session-open", call.params);
        const lines = transcripts.get(call.params.sessionId) ?? [];
        const records = call.params.have ? lines.filter((line) => line.cursor > call.params.have.cursor) : lines.slice(-call.params.window.last);
        return reply({ epoch: 1, records, cursor: lines.length, older: null, progress: [] });
      }
      socket.send(JSON.stringify({ jsonrpc: "2.0", id: call.id, error: { code: -32601, message: "unknown method" } }));
    });
  });
  return {
    http, wss, modelSets, prompts, olderCalls, answers, uploads, projectState, projectDefaults: defaultsState, assistant,
    get healthRequests() { return healthRequests; },
    setBuild(next) { healthBuild = next; },
    setHealthStatus(status) { healthStatus = status; },
    dropSockets() { for (const socket of [...sockets]) socket.close(1012, "Service Restart"); },
    holdReplies(method) { heldReplies.set(method, []); },
    repliesHeld(method) { return heldReplies.get(method)?.length ?? 0; },
    releaseReplies(method, error) {
      const replies = heldReplies.get(method) ?? [];
      heldReplies.delete(method);
      for (const reply of replies) reply(error);
    },
    hostOnline(online) {
      listedHosts[0].online = online;
      send("axo.client.hosts", { hosts: listedHosts });
    },
    skipNextPromptReply() { skipPromptReply = true; },
    requireProviderOnNextPrompt() { missingProviderOnPrompt = true; },
    holdAnswers() { holdAnswers = true; },
    releaseAnswers() { holdAnswers = false; for (const reply of answerReplies.splice(0)) reply(); },
    ask, settle,
    rejectNextModelChange() { rejectNextModel = true; },
    activity(sessionId, lastMessageAt) {
      const index = sessions.findIndex(session => session.sessionId === sessionId);
      sessions[index] = { ...sessions[index], metadata: { ...sessions[index].metadata, lastMessageAt } };
      send("axo.client.sessions", { hostId: sessions[index].hostId, sessions: [sessions[index]] });
    },
    metadata(sessionId, metadata) {
      const index = sessions.findIndex(session => session.sessionId === sessionId);
      sessions[index] = { ...sessions[index], metadata: { ...sessions[index].metadata, ...metadata } };
      send("axo.client.sessions", { hostId: sessions[index].hostId, sessions: [sessions[index]] });
    },
    holdHistory() { historyPaused = true; },
    releaseHistory() { historyPaused = false; for (const reply of pendingHistory.splice(0)) reply(); },
    pause() { paused = true; },
    resume() { paused = false; for (const reply of pending.splice(0)) reply(); },
    /** Writes a line of `sessionId`, as Pi would. */
    write(sessionId, message) {
      const lines = transcripts.get(sessionId);
      const next = record(lines.length + 1, message);
      lines.push(next);
      send("axo.client.session.records", { sessionId, epoch: 1, records: [next], cursor: next.cursor });
    },
    /** Queue/receipt records from another client, without sending a prompt from this browser. */
    custom(sessionId, customType, data) {
      const lines = transcripts.get(sessionId);
      const next = record(lines.length + 1, null);
      const { message: _, ...entry } = JSON.parse(next.line);
      next.line = JSON.stringify({ ...entry, type: "custom", customType, data });
      lines.push(next);
      send("axo.client.session.records", { sessionId, epoch: 1, records: [next], cursor: next.cursor });
    },
    /** Enqueues a held follow-up directly into the host's account-side queue (including optional structured origin). */
    enqueueFollowUp(sessionId, { id = crypto.randomUUID(), text, attachments = [], origin }) {
      const session = sessions.find(s => s.sessionId === sessionId);
      const current = queueOf(sessionId);
      const next = changeQueue(current, {
        op: "enqueue",
        hostId: session.hostId,
        sessionId,
        revision: current.revision,
        id,
        text,
        attachments,
        ...(origin ? { origin } : {}),
      });
      if (!next) throw new Error("Failed to enqueue fixture follow-up");
      saveQueue(session, next);
      return next;
    },
    progress(sessionId, snapshot) { send("axo.client.session.progress", { sessionId, slot: "message", snapshot }); },
    /** A running tool's output so far, as Pi sends it: by its call id. */
    toolProgress(sessionId, callId, snapshot) { send("axo.client.session.progress", { sessionId, slot: callId, snapshot }); },
    status(sessionId, status, statusChangedAt) {
      const index = sessions.findIndex((session) => session.sessionId === sessionId);
      sessions[index] = {
        ...sessions[index],
        status,
        ...(statusChangedAt !== undefined ? { statusChangedAt } : {}),
      };
      send("axo.client.sessions", { hostId: sessions[index].hostId, sessions: [sessions[index]] });
      if (status === "ready") dispatchOne(sessions[index]);
    },
  };
}

/** The app, served by Vite from the site, its API the cloud's; and Chrome. */
export async function startApp(cloud, launchBrowser = () => chromium.launch({
  executablePath: chromePath, headless: true, args: ["--no-sandbox", "--disable-dev-shm-usage"],
})) {
  cloud.http.listen(0, "127.0.0.1");
  await once(cloud.http, "listening");
  const apiPort = cloud.http.address().port;
    const appPort = await freePort();
  const appUrl = `http://127.0.0.1:${appPort}`;
  const vite = await createViteServer({
    configFile: false,
    root: siteRoot,
    define: { "import.meta.env.VITE_AXO_API_BASE_URL": JSON.stringify(appUrl), __AXO_WEB_BUILD__: JSON.stringify("test") },
    plugins: [react()],
    optimizeDeps: {
      force: true, // Workspace packages can change without changing the lockfile.
      include: [
        "@axo/web-app > @noble/hashes/sha2.js",
        "@axo/web-app > @noble/hashes/utils.js",
        "@axo/web-app > onnxruntime-web",
        "@axo/web-app > parakeet.js/parakeet",
      ],
    },
    resolve: { dedupe: ["react", "react-dom"], alias: { "@axo/web-app": resolve(import.meta.dirname, "../src/main.tsx") } },
    server: {
      host: "127.0.0.1", port: appPort, strictPort: true,
      // Report browser errors without an overlay covering the app under test.
      hmr: { overlay: false },
      // Vite resolves a module Worker's URL to the real source, outside Bazel's runfiles symlinks.
      fs: { allow: [resolve(siteRoot, "../.."), resolve(realpathSync(resolve(siteRoot, "index.html")), "../../.."),
        ...(process.env.JS_BINARY__EXECROOT && process.env.JS_BINARY__BINDIR ? [resolve(process.env.JS_BINARY__EXECROOT, process.env.JS_BINARY__BINDIR, "packages/axo-web-app/src")] : [])] },
      proxy: { "/api": { target: `http://127.0.0.1:${apiPort}`, changeOrigin: true, ws: true } },
    },
    logLevel: "error",
  });
  await vite.listen();
  const browser = await launchBrowser();
  return {
    appUrl, browser,
    async close() {
      await browser.close();
      await vite.close();
      cloud.wss.close();
      cloud.http.close();
      await cloud.uploads.close();
    },
  };
}
