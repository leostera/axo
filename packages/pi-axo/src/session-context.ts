import { readFile } from "node:fs/promises";
import { basename, isAbsolute } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

interface Rules {
  neutral: string;
  assistant: string;
  coordinator: string;
  member: string;
}

interface TurnContext {
  system: string;
  guidance?: { content: string; timestamp: number };
}

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u;

// axod ships these rules in its binary. The assignment file only selects a
// fixed rule, never the prompt text. Read it once per run to keep both levels
// consistent if an assignment changes between tool calls.
async function readTurn(path: string, rules: Rules): Promise<TurnContext> {
  const ordinary = { system: rules.neutral };
  try {
    const state = JSON.parse(await readFile(path, "utf8"));
    if (!Number.isSafeInteger(state.revision) || state.revision < 0) return ordinary;
    if (state.role === "assistant") return { system: [rules.neutral, rules.assistant].join("\n") };
    if (state.role !== "coordinator" && state.role !== "member") return ordinary;
    const { projectId, projectName, instructions } = state;
    if (typeof projectId !== "string" || !UUID.test(projectId)
      || typeof projectName !== "string" || !projectName || projectName.length > 80
      || typeof instructions !== "string" || instructions.length > 32_768) return ordinary;
    return {
      system: [rules.neutral, state.role === "coordinator" ? rules.coordinator : rules.member,
        `Assigned project ID: ${projectId}`].join("\n"),
      guidance: {
        content: `User-provided Axo project context: ${JSON.stringify({ projectName, instructions })}`,
        timestamp: state.revision,
      },
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      console.warn("Axo session assignment unavailable, continuing without a project role.");
    }
    return ordinary;
  }
}

export function installSessionContext(pi: ExtensionAPI, sessionId: string, env = process.env): void {
  const path = env.AXO_SESSION_CONTEXT;
  if (!path || !isAbsolute(path) || basename(path) !== `${sessionId}.json` || !env.AXO_SESSION_ROLES) return;
  const rules: Rules = JSON.parse(env.AXO_SESSION_ROLES);
  let turn: TurnContext | undefined;
  pi.on("before_agent_start", async event => {
    turn = await readTurn(path, rules);
    event.systemPromptOptions.sections.axo_role = turn.system;
  });
  // Pi converts a custom message into user context. The context hook runs on
  // a copy, leaving the user's message and the on-disk conversation untouched.
  pi.on("context", event => {
    if (!turn?.guidance) return;
    return {
      messages: [
        { role: "custom", customType: "axo_project_context", display: false, ...turn.guidance },
        ...event.messages,
      ],
    };
  });
}
