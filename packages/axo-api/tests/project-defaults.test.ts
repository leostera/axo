import assert from "node:assert/strict";
import test from "node:test";
import {
  composeProjectInstructions,
  DEFAULT_PROJECT_DEFAULTS,
  MAX_COMPOSED_PROJECT_INSTRUCTIONS,
  MAXIMIZE_PARALLELISM_DIRECTIVE,
  PROJECT_DEFAULTS_MAX_INSTRUCTIONS,
  projectDefaultsPatchSchema,
  projectDefaultsRequestSchema,
  projectDefaultsSchema,
  resolveProjectModel,
  type ProjectModel,
} from "../src/index.ts";

test("projectDefaultsSchema validates defaults and rejects invalid models or oversized instructions", () => {
  assert.deepEqual(projectDefaultsSchema.parse(DEFAULT_PROJECT_DEFAULTS), {
    maximizeParallelism: false,
    instructions: "",
    coordinatorModel: null,
    sessionModel: null,
  });

  const valid = projectDefaultsSchema.parse({
    maximizeParallelism: true,
    instructions: "Always run tests before reporting.",
    coordinatorModel: { agent: "codex", model: { provider: "openai", id: "o3" }, thinkingLevel: "high" },
    sessionModel: { agent: "pi", model: { provider: "anthropic", id: "claude-sonnet" } },
  });
  assert.equal(valid.maximizeParallelism, true);
  assert.equal(valid.coordinatorModel?.agent, "codex");

  assert.equal(projectDefaultsSchema.safeParse({
    ...DEFAULT_PROJECT_DEFAULTS,
    coordinatorModel: { agent: "claude-code", model: { provider: "anthropic", id: "sonnet" } },
  }).success, false);

  assert.equal(projectDefaultsSchema.safeParse({
    ...DEFAULT_PROJECT_DEFAULTS,
    sessionModel: { agent: "pi", thinkingLevel: "high" },
  }).success, false);

  assert.equal(projectDefaultsSchema.safeParse({
    ...DEFAULT_PROJECT_DEFAULTS,
    instructions: "x".repeat(PROJECT_DEFAULTS_MAX_INSTRUCTIONS + 1),
  }).success, false);

  assert.equal(projectDefaultsPatchSchema.safeParse({ maximizeParallelism: true }).success, true);
  assert.equal(projectDefaultsPatchSchema.safeParse({ unknown: 1 }).success, false);
  assert.equal(projectDefaultsRequestSchema.safeParse({ op: "get" }).success, true);
  assert.equal(projectDefaultsRequestSchema.safeParse({ op: "update", coordinatorModel: null }).success, true);
});

test("resolveProjectModel follows Project explicit -> Global Project Default -> System default", () => {
  const projectChoice: ProjectModel = { agent: "codex", model: { provider: "openai", id: "o3" }, thinkingLevel: "high" };
  const globalChoice: ProjectModel = { agent: "pi", model: { provider: "anthropic", id: "sonnet" } };

  assert.deepEqual(resolveProjectModel(projectChoice, globalChoice), projectChoice);
  assert.deepEqual(resolveProjectModel(undefined, globalChoice), globalChoice);
  assert.deepEqual(resolveProjectModel(null, globalChoice), globalChoice);
  assert.equal(resolveProjectModel(undefined, null), undefined);
  assert.equal(resolveProjectModel(null, undefined), undefined);
});

test("composeProjectInstructions preserves verbatim project instructions when defaults are empty/off", () => {
  assert.equal(
    composeProjectInstructions({
      role: "coordinator",
      projectInstructions: "Run tests.",
      defaults: DEFAULT_PROJECT_DEFAULTS,
    }),
    "Run tests.",
  );
  assert.equal(
    composeProjectInstructions({
      role: "member",
      projectInstructions: "",
      defaults: DEFAULT_PROJECT_DEFAULTS,
    }),
    "",
  );
});

test("composeProjectInstructions applies maximizeParallelism only to coordinators and prepends global instructions to all roles", () => {
  const defaults = {
    maximizeParallelism: true,
    instructions: "Use TypeScript strict mode.",
  };

  const coordinatorText = composeProjectInstructions({
    role: "coordinator",
    projectInstructions: "Focus on packages/axo-web-app.",
    defaults,
  });
  assert.equal(
    coordinatorText,
    `${MAXIMIZE_PARALLELISM_DIRECTIVE}\n\nUse TypeScript strict mode.\n\nFocus on packages/axo-web-app.`,
  );

  const memberText = composeProjectInstructions({
    role: "member",
    projectInstructions: "Focus on packages/axo-web-app.",
    defaults,
  });
  assert.equal(memberText, "Use TypeScript strict mode.\n\nFocus on packages/axo-web-app.");
  assert.ok(!memberText.includes(MAXIMIZE_PARALLELISM_DIRECTIVE));
});

test("composeProjectInstructions caps composed output at 32,768 UTF-16 code units without splitting surrogates", () => {
  const composed = composeProjectInstructions({
    role: "coordinator",
    projectInstructions: "a".repeat(32_000) + "🚀".repeat(500),
    defaults: {
      maximizeParallelism: true,
      instructions: "b".repeat(2_000),
    },
  });
  assert.ok(composed.length <= MAX_COMPOSED_PROJECT_INSTRUCTIONS);
  const last = composed.charCodeAt(composed.length - 1);
  assert.ok(last < 0xd800 || last > 0xdbff, "must not end with an unpaired high surrogate");
});
