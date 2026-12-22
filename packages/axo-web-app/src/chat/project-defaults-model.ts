import {
  DEFAULT_PROJECT_DEFAULTS,
  projectDefaultsPatchSchema,
  projectDefaultsSchema,
  type ProjectDefaults,
  type ProjectDefaultsPatch,
  type ProjectModel,
} from "@axo/protocol";
import { agentLabel } from "./workbench.ts";

export class ProjectDefaultsError extends Error {
  readonly status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.name = "ProjectDefaultsError";
    this.status = status;
  }
}

export class ProjectDefaultsClient {
  private readonly url: string;
  private readonly fetcher: typeof fetch;

  constructor(url: string, fetcher: typeof fetch = (input, init) => fetch(input, init)) {
    this.url = url;
    this.fetcher = fetcher;
  }

  async get(signal?: AbortSignal): Promise<ProjectDefaults> {
    const request = this.fetcher;
    const response = await request(this.url, {
      method: "GET",
      credentials: "include",
      cache: "no-store",
      headers: { Accept: "application/json" },
      signal,
    });
    return parseResponse(response);
  }

  async update(patch: ProjectDefaultsPatch, signal?: AbortSignal): Promise<ProjectDefaults> {
    const validated = projectDefaultsPatchSchema.parse(patch);
    const request = this.fetcher;
    const response = await request(this.url, {
      method: "PUT",
      credentials: "include",
      cache: "no-store",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify(validated),
      signal,
    });
    return parseResponse(response);
  }
}

async function parseResponse(response: Response): Promise<ProjectDefaults> {
  let payload: unknown = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  if (!response.ok) {
    const message = payload && typeof payload === "object" && "error" in payload && typeof payload.error === "string"
      ? payload.error
      : `Could not update project defaults (${response.status}).`;
    throw new ProjectDefaultsError(message, response.status);
  }
  const parsed = projectDefaultsSchema.safeParse(payload);
  if (!parsed.success) {
    throw new ProjectDefaultsError("Received unexpected project defaults from the server.");
  }
  return parsed.data;
}

export function projectDefaultsError(error: unknown): string {
  if (error instanceof ProjectDefaultsError) return error.message;
  if (error instanceof Error && error.message.trim()) return error.message;
  return "Could not load project defaults. Check your connection and try again.";
}

export function formatProjectModelSummary(model: ProjectModel): string {
  const parts = [agentLabel(model.agent)];
  if (model.model) parts.push(`${model.model.provider}/${model.model.id}`);
  if (model.thinkingLevel) parts.push(model.thinkingLevel);
  return parts.join(" · ");
}

/** Clear hint shown on per-project settings when a role is set to "Inherit". */
export function formatInheritedModelHint(globalDefault: ProjectModel | null | undefined): string {
  if (!globalDefault) return "Global Project Defaults (Host default)";
  return `Global Project Defaults · ${formatProjectModelSummary(globalDefault)}`;
}

export function normalizeProjectDefaults(value: ProjectDefaults | null | undefined): ProjectDefaults {
  return value ?? DEFAULT_PROJECT_DEFAULTS;
}
