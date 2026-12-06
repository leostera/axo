import { mkdir, rename, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { AxodCallError, callAxod } from "./axod-client.js";
import { ShareMediaError } from "./share-media.js";
import { approved, publishThroughAxod } from "./share-publication.js";
import { reconcile, reporter, resumeShareStatus } from "./share-status.js";
import { sessionEmoji } from "./title.js";
import {
  prepareSharedMessages,
  prepareShareMedia,
  lastReplyModel,
  parseFindings,
  redactSnapshot,
  REDACTOR_SYSTEM_PROMPT,
  redactorRequest,
  MAX_TITLE_CHARS,
  SNAPSHOT_VERSION,
  TRIAGE_INSTRUCTIONS,
  splitThinking,
  type RedactionModels,
  type RedactionReport,
  type SharedSnapshot,
} from "./share.js";

/** `{ [key]: value }`, or nothing when there is no value: the snapshot leaves out what it lacks. */
const optional = <K extends string, V>(key: K, value: V | undefined) => (value === undefined ? {} : { [key]: value }) as Partial<Record<K, V>>;
/** The relay carries messages up to 2 MiB; leave room for the envelope. */
const MAX_SNAPSHOT_BYTES = 1_900_000;

type Registry = ExtensionCommandContext["modelRegistry"];
type ChatModel = NonNullable<ExtensionCommandContext["model"]>;
type ClassifierModel = Parameters<Registry["classify"]>[0];

/** "provider/model-id"; model IDs may themselves contain slashes. */
function splitModelRef(value: string | undefined): { provider: string; id: string } | null {
  if (!value) return null;
  const slash = value.indexOf("/");
  return slash > 0 && slash < value.length - 1 ? { provider: value.slice(0, slash), id: value.slice(slash + 1) } : null;
}

/** The cheapest Clef with working credentials: Clef Flash before Clef, never Omni. */
export async function pickClassifier(registry: Registry): Promise<ClassifierModel | null> {
  const override = splitModelRef(process.env.AXO_SHARE_CLASSIFIER);
  if (override) return registry.getModelOfType("classifier", override.provider, override.id) ?? null;
  const available = await registry.getAvailableOfType("classifier");
  return available.find(model => /clef-flash/i.test(model.id))
    ?? available.find(model => /clef(?!-omni)/i.test(model.id))
    ?? null;
}

/** A Haiku with working credentials, preferring the current model's provider and the newest version. */
export async function pickRedactor(registry: Registry, current: ChatModel | undefined): Promise<ChatModel | null> {
  const override = splitModelRef(process.env.AXO_SHARE_REDACTOR);
  if (override) return registry.find(override.provider, override.id) ?? null;
  const haikus = [...await registry.getAvailableOfType("chat")]
    .filter(model => /haiku/i.test(model.id) && !/batch/i.test(model.id))
    .sort((a, b) => {
      const sameProvider = Number(b.provider === current?.provider) - Number(a.provider === current?.provider);
      return sameProvider || b.id.localeCompare(a.id, undefined, { numeric: true });
    });
  return haikus[0] ?? null;
}

export function redactionModels(registry: Registry, classifier: ClassifierModel | null, redactor: ChatModel, signal: AbortSignal): RedactionModels {
  return {
    async triage(text) {
      if (!classifier) return null;
      const result = await registry.classify(classifier, {
        state: { text },
        questions: {
          sensitive: {
            type: "bool",
            instructions: TRIAGE_INSTRUCTIONS,
            criteria: { true: "Publishing it would expose sensitive information", false: "Safe to publish as is" },
          },
        },
      }, { signal });
      const answer = result.answers.sensitive;
      if (result.stopReason !== "stop" || answer?.type !== "bool") {
        throw new Error(`The classifier failed: ${result.errorMessage ?? result.stopReason}`);
      }
      return answer.probability;
    },
    async findSensitive(text) {
      const ask = async () => {
        const response = await registry.complete(redactor, {
          systemPrompt: REDACTOR_SYSTEM_PROMPT,
          messages: [{ role: "user", content: [{ type: "text", text: redactorRequest(text, randomUUID()) }], timestamp: Date.now() }],
        }, { signal, cacheRetention: "none" });
        if (response.stopReason !== "stop") {
          throw new Error(`The redaction model failed: ${response.errorMessage ?? response.stopReason}`);
        }
        return parseFindings(response.content.flatMap(block => block.type === "text" ? [block.text] : []).join(""));
      };
      // A small model occasionally answers in prose; one more try, then the share fails.
      return ask().catch(ask);
    },
  };
}

function redactionSummary(report: RedactionReport): string {
  const total = Object.values(report.categories).reduce((sum, count) => sum + count, 0);
  return `Redaction checked ${report.fieldsChecked} text fields and made ${total} replacements. It can miss sensitive details. Widgets are omitted.`;
}

/** A diagnosed refusal before cloud storage, not a timeout or a lost acknowledgement. */
function knownRefusal(error: unknown): string | null {
  if (!(error instanceof AxodCallError)) return null;
  if (error.code === -32601 || error.code === -32602) return "Axo rejected the publication request. Check for updates before retrying.";
  if (error.code !== -32603) return null;
  if (error.message === "Axo's cloud refused the conversation") {
    return "Axo rejected this share. Check the share limits and that the referenced widgets, images and videos are still available.";
  }
  if (error.message === "the conversation is too large to share") return "This conversation is too large to share.";
  if (error.message === "this Mac cannot reach its Axo account"
    || error.message === "this Mac is not connected to its Axo account; link it under Settings > Remote Access, or check that it is online") {
    return "This Mac is not connected to its Axo account. Check Settings > Remote Access.";
  }
  return null;
}

async function redactForPublication(context: ExtensionCommandContext, snapshot: SharedSnapshot, redactor: ChatModel, signal: AbortSignal): Promise<string> {
  const classifier = await pickClassifier(context.modelRegistry);
  const abort = new AbortController();
  try {
    const models = redactionModels(context.modelRegistry, classifier, redactor, AbortSignal.any([signal, abort.signal]));
    return redactionSummary(await redactSnapshot(snapshot, models));
  } finally {
    abort.abort();
  }
}

interface ShareConfig { axodSocketPath: string; axoSessionId: string }

export function registerShareCommand(pi: ExtensionAPI, { axodSocketPath: socket, axoSessionId }: ShareConfig,
  directory = join(homedir(), ".axo", "shares")): void {
  const lifetime = new AbortController();
  const { signal } = lifetime;
  pi.on("session_shutdown", () => lifetime.abort());
  pi.on("session_start", (_event, ctx) => {
    // A disconnected host must not hold up session startup.
    void resumeShareStatus(pi, ctx, socket, signal).catch(() => {
      if (!signal.aborted && ctx.hasUI) ctx.ui.notify("Could not restore share status.", "warning");
    });
  });
  pi.registerCommand("axo-share", {
    description: "Share a public, read-only copy of this conversation [--no-redact] [--dry-run]",
    handler: async (args, context) => {
      const flags = args.split(/\s+/).filter(Boolean);
      const dryRun = flags.includes("--dry-run");
      const redacted = !flags.includes("--no-redact");
      const operationId = randomUUID();
      const operation = { operationId, redacted };
      const report = reporter(pi, context, operation, signal);
      let attempted = false;
      let failure = "Could not prepare the conversation. Nothing was published.";
      try {
        report({ stage: "preparing" });
        if (flags.some(flag => !["--no-redact", "--dry-run"].includes(flag)) || new Set(flags).size !== flags.length) {
          report({ stage: "failed", error: "Usage: /axo-share [--no-redact] [--dry-run]" });
          return;
        }
        await context.waitForIdle();
        signal.throwIfAborted();
        const branch = context.sessionManager.getBranch();
        failure = "Could not read the recorded images and videos for this share. Nothing was published.";
        const plan = prepareSharedMessages(branch);
        const { messages, materialize } = await prepareShareMedia(plan, !redacted, async images => {
          try {
            return await callAxod(socket, "axo.session.share.images.store", { sessionId: axoSessionId, images }, 120_000, signal);
          } catch (error) {
            if (error instanceof AxodCallError && error.code === -32602 && error.message === "Image batch exceeds 32 MiB") {
              throw new ShareMediaError("The images and videos exceed the 32 MiB share limit. Nothing was published.");
            }
            throw error;
          }
        });
        failure = "Could not prepare the conversation. Nothing was published.";
        if (!messages.length) {
          report({ stage: "failed", error: "There is nothing to share yet." });
          return;
        }
        const snapshot: SharedSnapshot = {
          version: SNAPSHOT_VERSION, publicationId: operationId, redaction: redacted ? "redacted" : "none",
          title: pi.getSessionName()?.trim().slice(0, MAX_TITLE_CHARS) || "Shared Axo session",
          ...optional("emoji", sessionEmoji(branch)),
          ...optional("model", lastReplyModel(branch, (provider, id) => redacted ? context.modelRegistry.find(provider, id)?.name : undefined)),
          publishedAt: new Date().toISOString(), messages,
        };
        let scope = "No text will be redacted or checked for secrets. Widget pages are included unchanged.";
        if (redacted) {
          report({ stage: "redacting" });
          failure = "Redaction failed. Check your model credentials and try again. Nothing was published.";
          const redactor = await pickRedactor(context.modelRegistry, context.model);
          if (!redactor) {
            report({ stage: "failed", error: "Redaction needs a Haiku model with working credentials. Nothing was published." });
            return;
          }
          scope = await redactForPublication(context, snapshot, redactor, signal);
        } else {
          snapshot.messages = splitThinking(snapshot.messages);
        }

        signal.throwIfAborted();
        failure = "Could not save the private preview on this Mac. Nothing was published.";
        const file = `${operationId}.json`;
        const path = join(directory, file);
        await mkdir(directory, { recursive: true, mode: 0o700 });
        await writeFile(path, JSON.stringify(snapshot, null, 2) + "\n", { flag: "wx", mode: 0o600 });
        const localPreview = `Review the private preview on this Mac: ${path}`;
        if (Buffer.byteLength(JSON.stringify(snapshot)) > MAX_SNAPSHOT_BYTES || snapshot.messages.length > 5000) {
          report({ stage: "failed", error: "This conversation is too large to share. Nothing was published." });
          return;
        }
        if (dryRun) {
          const result = `Dry run complete. Nothing was published. ${redacted ? "Widgets omitted." : "No redaction applied."}`;
          report({ stage: "cancelled", error: result }, context.mode === "tui" ? `${result} ${localPreview}` : undefined);
          return;
        }
        report({ stage: "awaitingApproval" }, context.mode === "tui" ? `Waiting for approval in Axo. ${localPreview}` : undefined);
        failure = "Could not obtain approval in Axo. Nothing was published.";
        const imageCount = messages.reduce((count, row) => count + row.images.length, 0);
        const videoCount = messages.reduce((count, row) => count + (row.videos?.length ?? 0), 0);
        const message = `Publish this snapshot of ${snapshot.messages.length} messages? Anyone with the link will be able to read it. Text and tool output are capped. Recorded reasoning is included. Image attachments: ${imageCount}. Image pixels and embedded metadata are not redacted. Video attachments: ${videoCount}. Video frames, audio and embedded metadata are unchanged. ${scope} You can review the private preview on the Mac first.`;
        if (!await approved(socket, axoSessionId, message, signal)) {
          report({ stage: "cancelled", error: "Publication was not approved. Nothing was published." });
          return;
        }
        signal.throwIfAborted();
        failure = "Could not stage the approved inline images. Nothing was published.";
        await materialize();
        report({ stage: "publishing" }); // Record intent before the one and only publish attempt.
        let published;
        attempted = true;
        try {
          published = await publishThroughAxod(socket, snapshot, signal);
        } catch (error) {
          if (signal.aborted) return;
          const reason = knownRefusal(error);
          if (reason) {
            report({ stage: "failed", error: reason });
          } else {
            await reconcile(socket, operation, signal, report);
          }
          return;
        }
        report({ stage: "shared", ...published });
        await rename(path, join(directory, `${published.shareId}.json`)).catch(() => undefined);
      } catch (error) {
        // Model failures, file paths and RPC error bodies can contain private session data.
        if (signal.aborted) return;
        if (attempted) await reconcile(socket, operation, signal, report);
        else report({ stage: "failed", error: error instanceof ShareMediaError ? error.message : failure });
      }
    },
  });
}
