import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { McpExtensionError } from "../../shared/extension.ts";
import {
  ProjectsError,
  createProjectsClient,
  projectsClientExtension,
  projectsExtension,
  type ProjectsBackend,
} from "../extension.ts";

function stubProjectsBackend(): ProjectsBackend {
  let revision = 1;
  const project = {
    id: "11111111-1111-4111-8111-111111111111",
    name: "Axo",
    icon: "orbit",
    instructions: "Ship safely.",
    pinned: true,
    archived: false,
    sessions: [
      {
        id: "mac_studio:22222222-2222-4222-8222-222222222222",
        host: "mac_studio",
        hostId: "33333333-3333-4333-8333-333333333333",
        sessionId: "22222222-2222-4222-8222-222222222222",
      },
    ],
  };

  return {
    projects_list: () => ({ revision, projects: [project] }),
    projects_get: ({ projectId, name }) => {
      if (projectId === project.id || name?.toLowerCase() === project.name.toLowerCase()) {
        return { revision, project };
      }
      throw new ProjectsError({
        code: "not_found",
        message: "Project not found.",
        retry: "never",
      });
    },
    projects_create: ({ name, icon, instructions, pinned }) => {
      revision += 1;
      return {
        revision,
        project: {
          id: "44444444-4444-4444-8444-444444444444",
          name,
          icon: icon ?? "folder",
          instructions: instructions ?? "",
          pinned: pinned ?? false,
          archived: false,
          sessions: [],
        },
      };
    },
    projects_update: ({ projectId, ...patch }) => {
      if (projectId !== project.id) {
        throw new ProjectsError({ code: "not_found", message: "Project not found.", retry: "never" });
      }
      revision += 1;
      Object.assign(project, patch);
      return { revision, project };
    },
    projects_move: ({ projectId, sessions }) => {
      revision += 1;
      const moved = sessions.map((s) =>
        typeof s === "string"
          ? { id: s }
          : { id: `${s.hostId}:${s.sessionId}`, hostId: s.hostId, sessionId: s.sessionId },
      );
      return {
        revision,
        project: projectId === project.id ? project : null,
        moved,
      };
    },
    projects_coordinate: ({ projectId, session }) => {
      if (projectId !== project.id) {
        throw new ProjectsError({ code: "not_found", message: "Project not found.", retry: "never" });
      }
      revision += 1;
      const ref =
        typeof session === "string"
          ? { id: session }
          : { id: `${session.hostId}:${session.sessionId}`, hostId: session.hostId, sessionId: session.sessionId };
      return { revision, project: { ...project, coordinator: ref } };
    },
    projects_usage: ({ projectId }) => ({
      revision,
      projectId,
      rows: [
        {
          ...project.sessions[0]!,
          inherited: 0,
          usage: {
            head: 10,
            through: 10,
            messages: 10,
            toolCalls: 3,
            assistantMessages: 5,
            meteredMessages: 5,
            pricedMessages: 5,
            input: 1000,
            output: 250,
            cacheRead: 400,
            cacheWrite: 100,
            totalTokens: 1750,
            costUSD: 0.012,
          },
        },
      ],
      totals: {
        sessions: 1,
        meteredSessions: 1,
        messages: 10,
        toolCalls: 3,
        assistantMessages: 5,
        meteredMessages: 5,
        pricedMessages: 5,
        input: 1000,
        output: 250,
        cacheRead: 400,
        cacheWrite: 100,
        totalTokens: 1750,
        costUSD: 0.012,
      },
    }),
  };
}

test("projectsExtension works with McpServer + Client and surfaces ProjectsError", async () => {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = new McpServer(
    { name: "projects-srv", version: "1.0.0" },
    {
      extensions: [
        projectsExtension({
          capabilities: {
            version: "2026-12-17",
            icons: ["folder", "orbit", "bolt", "cube", "layers", "cloud"],
            supportsCoordinator: true,
            supportsUsage: true,
            usageBatchSize: 8,
          },
          backend: stubProjectsBackend(),
        }),
      ],
    },
  );
  const client = new Client(
    { name: "projects-cli", version: "1.0.0" },
    { extensions: [projectsClientExtension()] },
  );

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const api = createProjectsClient(client);
    assert.equal(api.isSupported(), true);
    assert.equal(api.serverCapabilities()?.supportsCoordinator, true);

    const listed = await api.list();
    assert.equal(listed.projects.length, 1);
    assert.equal(listed.projects[0]?.name, "Axo");

    const moved = await api.move({
      projectId: listed.projects[0]!.id,
      sessions: ["mac_studio:22222222-2222-4222-8222-222222222222"],
    });
    assert.equal(moved.moved.length, 1);

    const usage = await api.usage({ projectId: listed.projects[0]!.id });
    assert.equal(usage.totals.totalTokens, 1750);

    await assert.rejects(
      () => api.get({ name: "Missing" }),
      (err: unknown) => err instanceof McpExtensionError && err.code === "not_found",
    );
  } finally {
    await Promise.all([client.close(), server.close()]);
  }
});
