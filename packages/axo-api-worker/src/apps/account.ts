import { z } from "zod";
import { serviceName } from "./service-name";
export { serviceName } from "./service-name";
import { notifyInputSchema } from "../push/content";
import {
  DEFAULT_APPS_RUN_LIMITS,
  AI_NAMESPACE,
  AI_METHOD,
  AI_MAX_TIMEOUT_MS,
  aiInputs,
  aiRequest,
  aiResults,
  aiToolSchema,
  type AiTool,
  BASH_METHOD,
  ASSETS_NAMESPACE,
  BASH_NAMESPACE,
  COMPUTER_METHOD,
  COMPUTER_NAMESPACE,
  COMPUTER_STATUS_METHOD,
  HOSTS_NAMESPACE,
  RESERVED_NAMES,
  computerResultSchema,
  computerStatusSchema,
  type ComputerResult,
  type ComputerStatus,
  APPS_ERRORS,
  APPS_LIMITS,
  APPS_CANCEL_METHOD,
  APPS_METHODS,
  bashResultSchema,
  appsParams,
  isAppsMethod,
  type BashResult,
  type AccountApp,
  type AppsMethod,
  type AppsParams,
  type AppsResult,
  type ToolDefinition,
} from "@axo/protocol";
import { recordApiEvent } from "../observability";
import { CallLog } from "../audit/call-log";
import { assetToolDefinitions, callAssetTool, isAssetTool } from "../assets/tools";
import type { AccountAssets } from "../assets/store";
import { LimitError, runScript, type Loader, type ScriptOutcome, type ToolCaller } from "./runner";
import { RunScope } from "./run-scope";

/**
 * Native account & host primitives reached by `axo.apps.*` relay calls from paired Macs
 * (`hosts.list`, `bash.run`, `computer.run`, `ai.*`, `assets.*`, `notify.send`) and by Axo Cloud's
 * native account tools (`notify` and `assets`).
 *
 * Legacy built-in external apps and per-server third-party MCP connections were retired in
 * RFD0104 Phase 3 in favor of first-class `mcpfs`.
 */

/** What a HostDO forwards: the calling Mac, the boot it called from, and its request. */
export type AppsCall = { hostId: string; hostGeneration: string; method: string; params: unknown };
export type CallOutcome = { result: unknown } | { error: { code: number; message: string } };

export type HostLink = { hostId: string; hostGeneration: string; label: string; linkedAt: number };

export type AppsDeps = {
  accountId: string;
  loader: Loader;
  /** The hosts the account owns now, oldest pairing first. */
  hosts(): HostLink[];
  presence(hostId: string): Promise<{ online: boolean; hostGeneration: string | null }>;
  callHost(hostId: string, request: { method: string; params: unknown; deadlineMs: number }): Promise<CallOutcome>;
  waitUntil(promise: Promise<unknown>): void;
  /** The account's assets (RFD0030): `codemode.assets` and native Cloud asset tools. */
  assets?: AccountAssets;
  notify?: (from: { hostId: string; sessionId: string }, input: z.infer<typeof notifyInputSchema>) => Promise<{ id: string; queued: true }>;
  /** Shared tamper-evident call log so AccountApps and McpfsConnection serialize onto one hash chain. */
  log: CallLog;
};

/** Extra time a `bash` call waits beyond the command's own timeout, for the round trip. */
const BASH_GRACE_MS = 15_000;

/** How long `hosts.list` waits for each online Mac to say whether it can do computer use. */
const STATUS_DEADLINE_MS = 3_000;
/** The longest a computer call waits on the Mac: the person may be asked, for up to 5 minutes. */
const COMPUTER_MAX_MS = 5 * 60_000 + 30_000;
/** Below this much script time left, a computer call is not started. */
const COMPUTER_MIN_MS = 5_000;

const RETIRED_APPS_GUIDANCE = "Axo Apps was replaced by mcpfs. Manage external MCP servers in mcpfs (Settings → Integrations).";

/** `"self"` names the Mac the script was started from. */
const hostField = z.string().min(1).max(64).describe('A Mac\'s name from codemode.hosts.list(), or "self" for the Mac this script was started from.');

const bashInputSchema = z.object({
  host: hostField,
  command: z.string().min(1).max(APPS_LIMITS.scriptBytes),
  cwd: z.string().regex(/^\//, "cwd must be an absolute path").max(4096).optional(),
  timeoutMs: z.number().int().min(1).max(APPS_LIMITS.bashMaxTimeoutMs).optional(),
}).strict();

const computerInputSchema = z.object({
  host: hostField,
  tool: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/).describe("A computer-use tool, as the local `computer` tool takes it: get_window_state, click, type_text, run_steps, ..."),
  args: z.record(z.string(), z.unknown()).optional().describe("The tool's input."),
  confirm: z.boolean().optional().describe("true asks the person before this call runs, whatever the Mac's check says. It never approves: the call runs only if they allow it."),
}).strict();

/** What `hosts.list` answers for each Mac. */
export type HostEntry = {
  name: string;
  label: string;
  online: boolean;
  kind: "macos";
  self: boolean;
  computerUse: ComputerStatus | null;
};

type Caller = { hostId: string; sessionId: string };

export class AccountApps {
  private readonly log: CallLog;

  constructor(private readonly deps: AppsDeps) {
    this.log = deps.log;
  }

  async call(call: AppsCall): Promise<CallOutcome> {
    const host = this.deps.hosts().find((h) => h.hostId === call.hostId);
    if (!host || host.hostGeneration !== call.hostGeneration) return failure(-32002, "Stale host");
    if (!isAppsMethod(call.method)) return failure(-32601, "Method not found");
    const parsed = appsParams[call.method].safeParse(call.params);
    if (!parsed.success) return failure(-32602, `Invalid params: ${z.prettifyError(parsed.error)}`.slice(0, 512));
    const caller = { hostId: call.hostId, sessionId: (parsed.data as { sessionId: string }).sessionId };
    const started = Date.now();
    let outcome: CallOutcome;
    try {
      outcome = await this.dispatch(call.method, parsed.data, caller);
    } catch (error) {
      outcome = failure(-32603, error instanceof Error ? error.message.slice(0, 512) : "Internal error");
    }
    recordApiEvent({
      event: "apps_call",
      method: call.method,
      outcome: "result" in outcome ? "result" : String(outcome.error.code),
      durationMs: Date.now() - started,
    });
    return outcome;
  }

  private async dispatch(method: AppsMethod, params: unknown, caller: Caller): Promise<CallOutcome> {
    switch (method) {
      case APPS_METHODS.list:
        return { result: await this.list() };
      case APPS_METHODS.search: {
        const { code } = params as AppsParams<typeof APPS_METHODS.search>;
        return scriptOutcome(await runScript(this.deps.loader, code, this.tools(), null), (o) => ({ result: o.result }));
      }
      case APPS_METHODS.execute: {
        const { code, limits } = params as AppsParams<typeof APPS_METHODS.execute>;
        const outcome = await runScript(this.deps.loader, code, this.tools(), this.caller(caller), limits);
        return scriptOutcome(outcome, (o) => ({ result: o.result, logs: o.logs }));
      }
      case APPS_METHODS.log: {
        const { limit, before, service } = params as AppsParams<typeof APPS_METHODS.log>;
        const result: AppsResult<typeof APPS_METHODS.log> = { records: await this.log.read(limit, before, service) };
        return { result };
      }
      case APPS_METHODS.add:
      case APPS_METHODS.remove:
        return failure(-32020, RETIRED_APPS_GUIDANCE);
    }
  }

  readLog(limit?: number, before?: string, service?: string) {
    return this.log.read(limit, before, service);
  }

  /** Replays the call log's hash chain, and checks the log against it. */
  verifyLog() {
    return this.log.verify();
  }

  async list(): Promise<AppsResult<typeof APPS_METHODS.list>> {
    const named = this.named();
    const apps = await Promise.all(named.map(async ({ name, host }): Promise<AccountApp> => {
      const presence = await this.deps.presence(host.hostId).catch(() => null);
      const online = Boolean(presence?.online && presence.hostGeneration === host.hostGeneration);
      return { kind: "host", name, hostId: host.hostId, state: online ? "online" : "offline" };
    }));
    return { apps };
  }

  /** Native account & host tools reachable from scripts (`codemode.tools()`). */
  tools(): ToolDefinition[] {
    return [
      ...(this.deps.notify ? [{
        service: "notify",
        name: "send",
        title: "Notify the person",
        call: "codemode.notify",
        description: "Send a concise, bottom-line-first update to this account. Title: the result or decision. Message: one short sentence with the next action, at most 140 characters. No preamble, audit narrative, or repeated context. Opens the originating conversation when tapped. Never approval or an answer. Do not include secrets. Rich lock-screen text depends on the person’s preview preference. Returns queued, not delivery. Use a stable UUID idempotencyKey to reconcile uncertain calls; never retry blindly. At most six new updates per minute and 1,000 retained for seven days.",
        inputSchema: {
          type: "object",
          properties: {
            title: { type: "string", minLength: 1, maxLength: 48 },
            message: { type: "string", minLength: 1, maxLength: 140 },
            idempotencyKey: { type: "string", format: "uuid" },
          },
          required: ["title", "message"],
          additionalProperties: false,
        },
      }] : []),
      ...this.hostTools(),
      ...this.aiTools(),
      ...(this.deps.assets ? assetToolDefinitions() : []),
    ];
  }

  /** Worker-internal cloud surface: native account primitives only (`notify` and `assets`). */
  cloudTools(): ToolDefinition[] {
    return this.tools().filter(tool => tool.service === "notify" || tool.service === ASSETS_NAMESPACE);
  }

  private readonly cloudCalls = new Map<string, RunScope>();

  /** Dispatches native cloud account tools (`notify`, `assets`) with cancellation and tamper-evident logging. */
  async callCloudTool(from: Caller, callId: string, service: string, tool: string, input: unknown, timeoutMs: number, authorize?: () => Promise<boolean>): Promise<unknown> {
    if (!this.deps.hosts().some(host => host.hostId === from.hostId)) throw new Error("Cloud tool source is no longer paired");
    if (!this.cloudTools().some(definition => definition.service === service && definition.name === tool))
      throw new Error("Unknown cloud app tool");
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 330_000) throw new Error("Invalid cloud tool timeout");
    if (this.cloudCalls.has(callId)) throw new Error("Cloud tool call is already running");
    const run = new RunScope({ ...DEFAULT_APPS_RUN_LIMITS, timeoutMs });
    this.cloudCalls.set(callId, run);
    let rejectAbort!: () => void;
    const aborted = new Promise<never>((_, reject) => {
      rejectAbort = () => reject(run.signal.reason ?? new Error("Cloud tool cancelled; outcome may be unknown"));
      run.signal.addEventListener("abort", rejectAbort, { once: true });
    });
    const timer = setTimeout(() => run.abort(new Error("Cloud tool timed out; outcome may be unknown")), timeoutMs);
    try {
      const dispatch = async () => {
        if (authorize && !await authorize()) throw new Error("Invalid cloud tool source");
        run.check();
        return this.caller(from)(service, tool, input, run);
      };
      return await Promise.race([dispatch(), aborted]);
    } finally {
      clearTimeout(timer);
      run.signal.removeEventListener("abort", rejectAbort);
      this.cloudCalls.delete(callId);
      this.deps.waitUntil(run.close());
    }
  }

  cancelCloudTool(callId: string): void {
    this.cloudCalls.get(callId)?.abort(new Error("Cloud tool cancelled; outcome may be unknown"));
  }

  /** The Macs' namespaces: one definition each, the Mac an argument (RFD0028). */
  private hostTools(): ToolDefinition[] {
    const macs = this.named().map((entry) => `${entry.name} ("${entry.host.label}")`).join(", ") || "none yet";
    return [
      {
        service: HOSTS_NAMESPACE,
        name: "list",
        title: "List the account's Macs",
        description:
          `The account's Macs (${macs}): [{ name, label, online, kind, self, computerUse }]. name is what bash.run and computer.run take; ` +
          "self is the Mac this script was started from; computerUse, for an online Mac, says whether it can be driven now " +
          "({ available, accessibility, screenRecording, locked }), or is null if the Mac did not say. " +
          "A locked Mac refuses computer calls until the person unlocks it; bash.run still works there.",
        inputSchema: z.toJSONSchema(z.object({}).strict()) as Record<string, unknown>,
        call: `codemode.${HOSTS_NAMESPACE}.list`,
      },
      {
        service: BASH_NAMESPACE,
        name: "run",
        title: "Run a command on a Mac",
        description:
          "Runs one non-interactive command on one of the account's Macs as the user axod runs as, with its login shell, " +
          "and returns { exitCode, signal, stdout, stderr, stdoutTruncated, stderrTruncated, timedOut, durationMs }. " +
          `Each output stream keeps ${APPS_LIMITS.bashOutputBytes} bytes, then is marked truncated. ` +
          `timeoutMs defaults to ${APPS_LIMITS.bashDefaultTimeoutMs} and may be at most ${APPS_LIMITS.bashMaxTimeoutMs}.`,
        inputSchema: z.toJSONSchema(bashInputSchema) as Record<string, unknown>,
        call: `codemode.${BASH_NAMESPACE}.run`,
      },
      {
        service: COMPUTER_NAMESPACE,
        name: "run",
        title: "Drive a Mac's apps",
        description:
          "Runs one computer-use tool on one of the account's Macs, as the local `computer` tool does: read a window with get_window_state, " +
          "take a screenshot, act with click, type_text, run_steps, ... Returns the tool's { content, structuredContent, isError }; images " +
          "(screenshots) come as { type: \"image\", attachment } in the account's assets, and the agent sees them when the script returns them. " +
          "An action that may be destructive or hard to undo is checked on that Mac and, if flagged, the person is asked first (up to 5 minutes); " +
          "it runs only if they allow it. For a password, login or one-time code use request_input ({ pid, window_id, fields: [{ kind, label? }], " +
          "submit? }): the person types it on their own device, it goes to that Mac encrypted, and you get only a receipt.",
        inputSchema: z.toJSONSchema(computerInputSchema) as Record<string, unknown>,
        call: `codemode.${COMPUTER_NAMESPACE}.run`,
      },
    ];
  }

  private aiTools(): ToolDefinition[] {
    const descriptions: Record<AiTool, string> = {
      capabilities: "Describe this Mac's actual pinned inference backend, recognized GGUF architectures (generated from its runtime source), supported tasks/modalities and memory/download/input limits. Not a model-name allowlist. Use this first, then the account's Hugging Face connection to search for compatible model artifacts. Recognition is not a guarantee that every tensor layout, quantization, projector or task head will load. Reports llama.cpp, native MLX on Apple Silicon, and system Core ML on updated Macs, with actual available compute devices. Each backend has its own architecture/task limits; arbitrary repository code is never executed.",
      list: "List this Mac's managed/cached model selections, pinned provenance, installed state and loaded/sleeping/stopped status. This is an inventory, not the list of models allowed to run. Use ai.capabilities for runtime support, the HF app for discovery and ai.info to inspect a candidate.",
      info: "Inspect an arbitrary hf:owner/repo[:quant][@revision] candidate using HF metadata, without downloading weights or loading a model. Reports formats, architecture, task hints, candidate artifact paths and compatibility: candidate, unsupported or ambiguous, with reasons. Resolves GGUF, compatible MLX or data-only Core ML source bundles to immutable revisions and artifact integrity. Core ML exposes named-feature predict, not chat. backend disambiguates runtimes; file selects the first shard, projector is GGUF-only. Native MLX currently supports dense Qwen2/Qwen3 text generation, not every safetensors architecture or custom head.",
      install: "Resolve and prefetch a compatible HF GGUF, MLX or Core ML source selection onto a Mac without loading it. Resumes partial downloads, verifies pinned artifact integrity, records SHA-256s and pins the revision. Optional: run/load install automatically. Public ungated repositories only; no repository code execution. Use file/projector when info reports ambiguous artifacts.",
      load: "Resolve, install if absent and prewarm a compatible HF selection for generate, classify, embed or predict. Core ML requires task predict and returns description.inputs/outputs with native names, types and shapes. run does this automatically. Task adapters are provided by Axo; the runtime makes the final compatibility check. A different selection/task retires the script-managed process; the safety judge is separate. After ten idle minutes llama.cpp sleeps; native workers exit and reload on demand. Native MLX currently implements text generation only.",
      unload: "Stop this selection's script-managed runtime and release RAM; keep downloaded files. Never touches the computer-use judge. Refused while another AI operation is running.",
      run: "Run a compatible HF GGUF, MLX or Core ML source model on a paired Mac: resolve/pin artifacts, install if absent, load and execute. task=generate takes input text or {text,images?}; task=classify takes input {state,questions,images?} with typed noul/choice/score questions for native decision models; task=embed takes input text or {text}. Core ML task=predict takes input {features:{name:typedValue},outputs?:[selectedNames]}; call ai.load with task predict to inspect names/dtypes/shapes first. Feature values are {type:int|float|string,value}, {type:tensor,dtype:float32|int32,shape,data}, or {type:image,image:attachmentOrDataURL}. Predictions return complete named outputs, never silently truncated; select output names to fit the 64 KiB relay budget. Core ML/predict needs Axo 0.57 / inference API 4; no generation, mutable state or custom classes/layers/operators. Images are account attachments (preferred) or small base64 data URLs, not local paths or arbitrary URLs. Returns task-specific text/answers/embedding/named outputs and exact source provenance. prompt remains a generate-only spelling for 0.54 scripts. Backend selection is automatic unless backend is specified. Native MLX supports dense Qwen2/Qwen3 text generation with supported affine quantization, not vision/embeddings/decision heads. No model-name allowlist, Python, automatic remote-code execution, tool execution, cloud fallback or implicit retries. Inputs/results traverse the cloud script/relay, but are not stored in the AI call log. Inspect capabilities/info before choosing a model; unsupported architectures and specialized heads fail explicitly.",
    };
    return aiToolSchema.options.map((name) => ({
      service: AI_NAMESPACE, name, title: `Local AI: ${name}`,
      description: descriptions[name],
      inputSchema: z.toJSONSchema(aiInputs[name], { io: "input" }) as Record<string, unknown>,
      call: `codemode.ai.${name}`,
    }));
  }

  /** One model operation, logged without its prompt/output. Every target is resolved anew. */
  private async runAi(from: Caller, name: string, input: unknown, run: RunScope): Promise<unknown> {
    const tool = aiToolSchema.parse(name);
    const { host, request } = aiRequest(tool, input);
    const target = await this.resolveHost(host, from);
    const remaining = run.remainingMs();
    if (remaining < 1_000) throw new LimitError("timeoutMs", "limits.timeoutMs leaves no time for an ai operation");
    const timeoutMs = Math.min(AI_MAX_TIMEOUT_MS, remaining);
    const callId = crypto.randomUUID();
    await this.log.start({
      callId, sessionId: from.sessionId, hostId: from.hostId, service: AI_NAMESPACE, tool,
      targetHostId: target.host.hostId,
      input: { host: target.name, ...Object.fromEntries(["model", "backend", "file", "projector", "task"].filter(key => key in request).map(key => [key, request[key]])) },
    });
    let outcome: CallOutcome;
    try {
      outcome = await this.callOwnedHost(run, target.host.hostId, {
        method: AI_METHOD,
        params: { accountId: this.deps.accountId, callId, request, timeoutMs },
        deadlineMs: timeoutMs + BASH_GRACE_MS,
      });
    } catch {
      outcome = failure(APPS_ERRORS.outcomeUnknown, "did not answer; the AI operation may have run");
    }
    if ("error" in outcome) {
      const unknown = outcome.error.code === APPS_ERRORS.outcomeUnknown || run.closed;
      await this.log.finish(callId, unknown ? "unknown" : "error", unknown ? "AI operation cancelled or unanswered; may have run" : "the Mac refused the AI operation");
      const old = outcome.error.code === -32601 || (outcome.error.code === -32602 && /invalid ai request fields|unknown ai request field|unknown field.*backend|unknown variant.*(?:coreml|predict)|task must be generate, classify or embed|unsupported model; call ai.list/.test(outcome.error.message));
      const requirement = request.task === "predict" || request.backend === "coreml" ? "native Core ML/predict requires inference API version 4" : "native MLX/backend selection requires inference API version 3";
      const message = old ? `update Axo on that Mac: ${requirement}; inspect ai.capabilities on the target Mac` : outcome.error.message;
      throw new Error(`ai.${tool} on ${target.name}: ${message}`);
    }
    const result = aiResults[tool].safeParse(outcome.result);
    const repo = typeof request.model === "string" ? request.model.slice(3).split(/[:@]/, 1)[0] : undefined;
    if (!result.success || ("model" in result.data && result.data.model !== request.model)
      || ("task" in result.data && result.data.task !== request.task)
      || ("source" in result.data && result.data.source.repo !== repo)
      || ("source" in result.data && request.backend !== undefined && (result.data.source.backend ?? "llama.cpp") !== request.backend)
      || ("info" in result.data && result.data.info.resolved !== null && request.backend !== undefined && (result.data.info.resolved.backend ?? "llama.cpp") !== request.backend)
      || ("info" in result.data && result.data.info.model !== request.model)) {
      await this.log.finish(callId, "unknown", "the Mac returned an invalid AI result");
      throw new Error(`ai.${tool} on ${target.name}: invalid AI result; the operation may have run`);
    }
    await this.log.finish(callId, "ok", null);
    return result.data;
  }

  /**
   * The Macs by name: each takes its label as a JavaScript-safe name, unique among the account's
   * Macs. Reserved names get a suffix, so `self` and the namespaces never name a Mac.
   */
  private named(): Array<{ name: string; host: HostLink }> {
    const taken = new Set<string>([...RESERVED_NAMES, "self"]);
    return this.deps.hosts().map((host) => {
      const base = serviceName(host.label);
      let name = base;
      for (let n = 2; taken.has(name); n++) name = `${base}_${n}`;
      taken.add(name);
      return { name, host };
    });
  }

  /**
   * Dispatches a script's tool calls. The target is looked up again for every call, so a Mac
   * unpaired mid-script runs nothing after it. Each call is logged before it is sent and never
   * retried: a call that got no answer may have run.
   */
  private caller(from: Caller): ToolCaller {
    return async (service, tool, input, run) => {
      run.check();
      if (service === "notify") return this.sendNotification(from, tool, input, run);
      if (service === HOSTS_NAMESPACE) {
        if (tool !== "list") throw new Error(`hosts has no tool named ${tool}; it has list`);
        return this.hostsList(from, run);
      }
      if (service === AI_NAMESPACE) return this.runAi(from, tool, input, run);
      if (service === COMPUTER_NAMESPACE) {
        if (tool !== "run") throw new Error(`computer has no tool named ${tool}; call computer.run({ host, tool, args })`);
        return this.runComputer(from, input, run);
      }
      if (service === ASSETS_NAMESPACE) return this.callAssets(from, tool, input, run);
      if (service !== BASH_NAMESPACE) {
        if (this.named().some((entry) => entry.name === service))
          throw new Error(`${service} is a Mac: call codemode.bash.run({ host: "${service}", command }) or codemode.computer.run({ host: "${service}", tool, args })`);
        throw new Error(`no service named ${service}; external integrations now live in mcpfs (Settings → Integrations)`);
      }
      if (tool !== "run") throw new Error(`bash has no tool named ${tool}; call bash.run({ host, command })`);
      const parsed = bashInputSchema.safeParse(input);
      if (!parsed.success) throw new Error(`bash.run: ${z.prettifyError(parsed.error)}`);
      const target = await this.resolveHost(parsed.data.host, from);
      const remaining = run.remainingMs();
      const timeoutMs = Math.min(parsed.data.timeoutMs ?? APPS_LIMITS.bashDefaultTimeoutMs, remaining);
      const callId = crypto.randomUUID();
      await this.log.start({
        callId,
        sessionId: from.sessionId,
        hostId: from.hostId,
        service,
        tool,
        targetHostId: target.host.hostId,
        input: { host: target.name, command: parsed.data.command, cwd: parsed.data.cwd ?? null, timeoutMs },
      });
      const outcome = await this.sendBash(target.host, target.name, callId, parsed.data.command, parsed.data.cwd, timeoutMs, run);
      if ("error" in outcome) {
        const unknown = outcome.error.code === APPS_ERRORS.outcomeUnknown || run.closed;
        await this.log.finish(callId, unknown ? "unknown" : "error", outcome.error.message);
        throw new Error(`bash.run on ${target.name}: ${outcome.error.message}`);
      }
      const result = bashResultSchema.safeParse(outcome.result);
      if (!result.success) {
        await this.log.finish(callId, "unknown", "the Mac's reply was not a bash result");
        throw new Error(`bash.run on ${target.name}: the Mac's reply was not a bash result; the command may have run`);
      }
      await this.log.finish(callId, "ok", null);
      return result.data satisfies BashResult;
    };
  }

  private async sendNotification(from: Caller, tool: string, input: unknown, run: RunScope): Promise<unknown> {
    if (tool !== "send" || !this.deps.notify) throw new Error("Notify is unavailable");
    const parsed = notifyInputSchema.safeParse(input);
    if (!parsed.success) throw new Error("notify needs a bottom-line title (48 characters) and one short sentence (140 characters); no secrets or actions");
    if (!this.deps.hosts().some(host => host.hostId === from.hostId)) throw new Error("Notification source is no longer paired");
    const command = { ...parsed.data, idempotencyKey: parsed.data.idempotencyKey ?? crypto.randomUUID() };
    const callId = crypto.randomUUID();
    await this.log.start({ callId, sessionId: from.sessionId, hostId: from.hostId, service: "notify", tool: "send",
      targetHostId: null, input: { idempotencyKey: command.idempotencyKey } });
    run.check();
    try {
      const result = await this.deps.notify(from, command);
      await this.log.finish(callId, "ok", null);
      return result;
    } catch {
      await this.log.finish(callId, "unknown", "Notification was not acknowledged; reconcile before retrying");
      throw new Error("Notification was not acknowledged; reconcile with the same idempotencyKey before retrying");
    }
  }

  /**
   * A Mac by the name `hosts.list` gives it, or `self`. Unknown fails listing the Macs; offline
   * fails naming the online ones, before anything is logged or sent.
   */
  private async resolveHost(name: string, from: Caller): Promise<{ name: string; host: HostLink }> {
    const named = this.named();
    const target = name === "self" ? named.find((entry) => entry.host.hostId === from.hostId) : named.find((entry) => entry.name === name);
    if (!target) throw new Error(`no Mac named ${name}; the account's Macs: ${named.map((entry) => entry.name).join(", ") || "none"}`);
    if (!(await this.isOnline(target.host))) {
      const online = (await Promise.all(named.map(async (entry) => ((await this.isOnline(entry.host)) ? entry.name : null)))).filter(Boolean);
      throw new Error(`${target.name} is offline; online now: ${online.join(", ") || "none"}`);
    }
    return target;
  }

  private async isOnline(host: HostLink): Promise<boolean> {
    const presence = await this.deps.presence(host.hostId).catch(() => null);
    return Boolean(presence?.online && presence.hostGeneration === host.hostGeneration);
  }

  /** Every Mac with whether it is online and, if it is, whether it can do computer use now. */
  private async hostsList(from: Caller, run: RunScope): Promise<HostEntry[]> {
    return Promise.all(this.named().map(async ({ name, host }): Promise<HostEntry> => {
      const online = await this.isOnline(host);
      run.check();
      return { name, label: host.label, online, kind: "macos", self: host.hostId === from.hostId, computerUse: online ? await this.computerStatus(host, run) : null };
    }));
  }

  /** A Mac's computer-use grants; null when it did not say (an older Axo, or no answer in time). */
  private async computerStatus(host: HostLink, run: RunScope): Promise<ComputerStatus | null> {
    try {
      const outcome = await this.deps.callHost(host.hostId, {
        method: COMPUTER_STATUS_METHOD,
        params: { accountId: this.deps.accountId },
        deadlineMs: Math.min(STATUS_DEADLINE_MS, run.remainingMs()),
      });
      if ("error" in outcome) return null;
      const status = computerStatusSchema.safeParse(outcome.result);
      return status.success ? status.data : null;
    } catch {
      return null;
    }
  }

  /**
   * One computer-use tool on a Mac. The Mac's gate decides whether to ask the person, and asks in
   * the calling Session; logged before it is sent and never retried: it may have run.
   */
  private async runComputer(from: Caller, input: unknown, run: RunScope): Promise<ComputerResult> {
    const parsed = computerInputSchema.safeParse(input);
    if (!parsed.success) throw new Error(`computer.run: ${z.prettifyError(parsed.error)}`);
    const target = await this.resolveHost(parsed.data.host, from);
    const remaining = run.remainingMs();
    if (remaining < COMPUTER_MIN_MS) throw new LimitError("timeoutMs", "limits.timeoutMs leaves no time for a computer call");
    const timeoutMs = Math.min(COMPUTER_MAX_MS, remaining);
    const callId = crypto.randomUUID();
    const { tool, args = {}, confirm = false } = parsed.data;
    await this.log.start({
      callId, sessionId: from.sessionId, hostId: from.hostId, service: COMPUTER_NAMESPACE, tool,
      targetHostId: target.host.hostId, input: { host: target.name, tool, args, confirm },
    });
    const caller = this.deps.hosts().find((host) => host.hostId === from.hostId);
    let outcome: CallOutcome;
    try {
      outcome = await this.callOwnedHost(run, target.host.hostId, {
        method: COMPUTER_METHOD,
        params: { accountId: this.deps.accountId, callId, tool, args, confirm, sessionId: from.sessionId, from: caller?.label ?? "another Mac", timeoutMs },
        deadlineMs: timeoutMs + BASH_GRACE_MS,
      });
    } catch {
      outcome = failure(APPS_ERRORS.outcomeUnknown, "did not answer; the action may have run");
    }
    if ("error" in outcome) {
      const old = outcome.error.code === -32601;
      const unknown = outcome.error.code === APPS_ERRORS.outcomeUnknown || run.closed;
      const message = old ? "runs an Axo too old for computer use from other Macs; update Axo there" : outcome.error.message;
      await this.log.finish(callId, unknown ? "unknown" : "error", message);
      throw new Error(`computer.run on ${target.name}: ${message}`);
    }
    const result = computerResultSchema.safeParse(outcome.result);
    if (!result.success) {
      await this.log.finish(callId, "unknown", "the Mac's reply was not a computer result");
      throw new Error(`computer.run on ${target.name}: the Mac's reply was not a computer result; the action may have run`);
    }
    await this.log.finish(callId, result.data.isError ? "error" : "ok", result.data.isError ? "the tool answered an error" : null);
    return result.data;
  }

  /** A run owns only the call IDs it allocated; cleanup never cancels another script. */
  private async callOwnedHost(run: RunScope, hostId: string, request: {
    method: string; params: { accountId: string; callId: string; timeoutMs: number; [key: string]: unknown }; deadlineMs: number;
  }): Promise<CallOutcome> {
    run.check();
    const release = run.onCancel(async () => this.deps.callHost(hostId, {
      method: APPS_CANCEL_METHOD,
      params: { accountId: this.deps.accountId, callId: request.params.callId },
      deadlineMs: 8_000,
    }));
    try {
      const remaining = run.remainingMs();
      return await this.deps.callHost(hostId, { ...request,
        params: { ...request.params, timeoutMs: Math.min(request.params.timeoutMs, remaining) },
        deadlineMs: Math.min(request.deadlineMs, remaining + BASH_GRACE_MS),
      });
    } finally { release(); }
  }

  /** Sends one command down a Mac's socket and waits for its answer. Never retried: it may have run. */
  private async sendBash(host: HostLink, service: string, callId: string, command: string, cwd: string | undefined, timeoutMs: number, run?: RunScope): Promise<CallOutcome> {
    try {
      const request = {
        method: BASH_METHOD,
        params: { accountId: this.deps.accountId, callId, command, ...(cwd ? { cwd } : {}), timeoutMs },
        deadlineMs: timeoutMs + BASH_GRACE_MS,
      };
      return await (run ? this.callOwnedHost(run, host.hostId, request) : this.deps.callHost(host.hostId, request));
    } catch {
      return failure(APPS_ERRORS.outcomeUnknown, `${service} did not answer; the command may have run`);
    }
  }

  /** A `codemode.assets` call, logged as the others are. Saves are made as the calling Mac. */
  private async callAssets(from: Caller, tool: string, input: unknown, run: RunScope): Promise<unknown> {
    const assets = this.deps.assets;
    if (!assets) throw new Error("this Axo deployment keeps no assets");
    if (!isAssetTool(tool)) throw new Error(`assets has no tool named ${tool}; it has list, get, read and save`);
    const callId = crypto.randomUUID();
    await this.log.start({ callId, sessionId: from.sessionId, hostId: from.hostId, service: ASSETS_NAMESPACE, tool, targetHostId: null, input });
    try {
      run.check();
      const output = await callAssetTool(assets, tool, input, `host:${from.hostId}`);
      await this.log.finish(callId, "ok", null);
      return output;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await this.log.finish(callId, "error", message);
      throw error;
    }
  }
}

function failure(code: number, message: string): CallOutcome {
  return { error: { code, message } };
}

function scriptOutcome(outcome: ScriptOutcome, result: (ok: Extract<ScriptOutcome, { ok: true }>) => unknown): CallOutcome {
  if (outcome.ok) return { result: result(outcome) };
  const logs = outcome.logs.length ? `\n\nconsole output:\n${outcome.logs.join("\n")}` : "";
  const code = outcome.limit ? APPS_ERRORS.limitExceeded : outcome.uncertain ? APPS_ERRORS.outcomeUnknown : APPS_ERRORS.scriptFailed;
  return failure(code, `${outcome.error}${logs}`.slice(0, 16_384));
}
