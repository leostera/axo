import {
  ELICITATION_LIMITS, elicitationAnswerSchema, elicitationContentSchema, elicitationSchema,
  elicitationTitleSchema, elicitationUrlSchema, mcpRequestedSchema, sessionIdSchema,
  type Elicitation, type ElicitationContent, type ElicitationOutcome, type McpRequestedSchema,
  type SessionStatus,
} from "@axo/protocol";
import { Validator, type Schema } from "@cfworker/json-schema";
import { z } from "zod";

export type CloudElicitationResult = { id: string; action: ElicitationOutcome; content?: ElicitationContent };
export type CloudElicitationAnswer = CloudElicitationResult & { sessionId: string };
export type CloudElicitationDeps = {
  /** The host owns pending cards, history, notices and notification/OTP delivery. */
  publish(question: Elicitation): boolean;
  settle(answer: CloudElicitationAnswer): void;
  status(sessionId: string, status: SessionStatus): void;
  active(sessionId: string): boolean;
};

type Pending = {
  question: Elicitation;
  validator?: Validator;
  cleanup(): void;
  resolve(result: CloudElicitationResult): void;
  reject(error: unknown): void;
};

// Match fleet MCP arguments, but never accept text that cannot fit the shared wire schema.
// In particular, do not truncate an approval's message or allow agent-supplied input/askedBy.
const createArgs = z.object({
  host: z.string().optional(),
  sessionId: sessionIdSchema.optional(),
  message: elicitationSchema.shape.message.refine(value => value.trim().length > 0, "message must not be blank"),
  title: elicitationTitleSchema.optional(),
  mode: z.enum(["form", "url"]).optional(),
  requestedSchema: mcpRequestedSchema.optional(),
  url: elicitationUrlSchema.optional(),
  timeoutMs: z.union([z.literal(0), z.number().int().min(1_000).max(ELICITATION_LIMITS.timeoutMs)])
    .default(ELICITATION_LIMITS.timeoutMs),
}).strict().superRefine((args, ctx) => {
  if (args.mode === "url" && args.url === undefined)
    ctx.addIssue({ code: "custom", message: "mode=url requires url" });
  if (args.mode === "form" && args.url !== undefined)
    ctx.addIssue({ code: "custom", message: "mode=form cannot specify url" });
  if (args.url !== undefined && args.requestedSchema !== undefined)
    ctx.addIssue({ code: "custom", message: "url and requestedSchema are mutually exclusive" });
});

const personAnswer = z.object({
  elicitationId: z.uuid(),
  action: elicitationAnswerSchema,
  content: elicitationContentSchema.optional(),
}).strict();

function formValidator(schema: McpRequestedSchema): Validator {
  // Additional fields must never be silently accepted. MCP multi-selects are sets, not lists
  // of repeatable approvals; the shared content schema supplies the global size limits.
  const properties: Record<string, Schema> = Object.create(null);
  for (const [name, field] of Object.entries(schema.properties)) {
    properties[name] = field.type === "array" ? { ...field, uniqueItems: true } : field;
  }
  return new Validator({ type: "object", properties, required: schema.required, additionalProperties: false });
}

/** In-worker waiters, not another UI or durable approval store.
 * Only HostDO.resolveElicitation's authenticated person path may call resolve(). Never expose
 * it as an agent tool. A restart starts empty: the host must cancel its persisted cloud cards,
 * not restore/replay these waiters or reuse their approvals for a new turn.
 */
export class CloudElicitations {
  private readonly pending = new Map<string, Pending>();

  constructor(private readonly deps: CloudElicitationDeps) {}

  async create(args: Record<string, unknown>, sessionId: string, signal?: AbortSignal): Promise<CloudElicitationResult> {
    const scopedId = sessionIdSchema.parse(sessionId);
    const input = createArgs.parse(args);
    if (input.sessionId !== undefined && input.sessionId !== scopedId)
      throw new Error("Elicitation sessionId does not match the calling session");
    if (this.pending.size >= ELICITATION_LIMITS.pendingPerHost)
      throw new Error("Too many pending cloud elicitations");
    const createdAt = Date.now();
    const question = elicitationSchema.parse({
      id: crypto.randomUUID(), sessionId: scopedId, askedBy: "agent",
      kind: input.url !== undefined ? "url" : input.requestedSchema !== undefined ? "form" : "confirm",
      message: input.message, ...(input.title !== undefined && { title: input.title }),
      ...(input.url !== undefined && { url: { url: input.url } }),
      ...(input.requestedSchema !== undefined && { form: { requestedSchema: input.requestedSchema } }),
      createdAt, expiresAt: input.timeoutMs === 0 ? Number.MAX_SAFE_INTEGER : createdAt + input.timeoutMs,
    });
    if (signal?.aborted) return { id: question.id, action: "cancel" };
    const validator = question.form ? formValidator(question.form.requestedSchema) : undefined;

    return new Promise<CloudElicitationResult>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const cancel = () => { this.finish(question.id, "cancel"); };
      const pending: Pending = {
        question, validator, resolve, reject,
        cleanup: () => {
          if (timer !== undefined) clearTimeout(timer);
          signal?.removeEventListener("abort", cancel);
        },
      };
      this.pending.set(question.id, pending);
      signal?.addEventListener("abort", cancel, { once: true });
      if (input.timeoutMs !== 0) timer = setTimeout(cancel, input.timeoutMs);
      try {
        // Keep the private validation scope independent of mutations by a publishing callback.
        if (!this.deps.publish(structuredClone(question))) throw new Error("Host refused cloud elicitation");
        if (this.pending.has(question.id)) this.deps.status(scopedId, "needsAttention");
      } catch (error) {
        if (this.pending.delete(question.id)) pending.cleanup();
        reject(error);
      }
    });
  }

  resolve(input: { elicitationId: string; action: "accept" | "decline"; content?: ElicitationContent }): boolean {
    const parsed = personAnswer.safeParse(input);
    if (!parsed.success) return false;
    const { elicitationId, action, content } = parsed.data;
    const pending = this.pending.get(elicitationId);
    if (!pending) return false;
    if (pending.question.expiresAt <= Date.now()) {
      this.finish(elicitationId, "cancel");
      return false;
    }
    // An abort cannot be transformed into an approval, and values belong only to accepted forms.
    if (content !== undefined && (action !== "accept" || !pending.validator)) return false;
    if (action === "accept" && pending.validator && (content === undefined || !pending.validator.validate(content).valid))
      return false;
    return this.finish(elicitationId, action, content);
  }

  /** Stop/close cancels just this session's questions, never another turn's approvals. */
  cancelSession(sessionId: string): void {
    for (const [id, pending] of this.pending) {
      if (pending.question.sessionId === sessionId) this.finish(id, "cancel");
    }
  }

  /** Graceful shutdown only; after eviction the host cancels persisted cards during recovery. */
  cancelAll(): void {
    for (const id of this.pending.keys()) this.finish(id, "cancel");
  }

  private finish(id: string, action: ElicitationOutcome, content?: ElicitationContent): boolean {
    const pending = this.pending.get(id);
    if (!pending) return false;
    this.pending.delete(id);
    pending.cleanup();
    const { sessionId } = pending.question;
    const result: CloudElicitationResult = { id, action, ...(content !== undefined && { content }) };
    try {
      // Delete before callbacks: duplicate/reentrant replies can never win twice.
      this.deps.settle({ ...structuredClone(result), sessionId });
      const waiting = [...this.pending.values()].some(value => value.question.sessionId === sessionId);
      this.deps.status(sessionId, waiting ? "needsAttention" : this.deps.active(sessionId) ? "working" : "ready");
      pending.resolve(result);
    } catch (error) {
      pending.reject(error);
    }
    return true;
  }
}
