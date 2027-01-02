import {
  createCloudTools as createRegistry,
  withCloudToolDeadline,
  CLOUD_TOOL_DISCOVERY_TIMEOUT_MS,
  CLOUD_TOOL_TIMEOUT_MS,
  type CloudToolsOptions,
} from "../cloud-agent/cloud-tools";
import type { CloudToolDefinition } from "../cloud-agent/providers";
import { callAccountTool, fleetToolDefinitions } from "./account-tools";
import { elicitationDeadlineMs } from "./protocols-fleet";

/** Account composition keeps the cloud-agent registry independent of HTTP and Durable Object implementations. */
export async function createCloudTools(options: CloudToolsOptions) {
  return createRegistry({
    ...options,
    fleet: {
      definitions: fleetToolDefinitions() as CloudToolDefinition[],
      timeoutMs(name, args) {
        if (name === "elicitation_create") return elicitationDeadlineMs(args);
        if (["computer_act", "computer_run_steps", "computer_request_input"].includes(name)) return 145_000;
        if (name === "agents_submission") return 45_000;
        return CLOUD_TOOL_TIMEOUT_MS;
      },
      async call(name, args, signal) {
        const ownQuestion = name === "elicitation_create" && targetsOwnConversation(options, args);
        if (ownQuestion && options.elicitation) {
          // Routing accepts fleet IDs; the native question schema receives its local session ID.
          const localArgs = args.sessionId === undefined ? args : { ...args, sessionId: options.sessionId };
          return options.elicitation(localArgs, signal);
        }
        // Without a native callback, own questions still use the shared fleet path.
        // Explicit targets on another host/session must retain their original routing.
        const effectiveArgs = ownQuestion && args.sessionId === undefined
          ? { ...args, sessionId: `${options.hostId}:${options.sessionId}` } : args;
        const scoped = scopedExports(options, signal);
        const ctx = {
          exports: scoped,
          waitUntil(promise: Promise<unknown>) { void promise.catch(() => undefined); },
        } as unknown as ExecutionContext;
        return callAccountTool({
          accountId: options.accountId, clientId: `cloud_${options.sessionId}`,
          sessionDigest: `cloud_${options.sessionId}`, name, args: effectiveArgs,
          env: options.env, exports: scoped, ctx,
          callerAgent: { hostId: options.hostId, sessionId: options.sessionId },
        });
      },
    },
  });
}

function targetsOwnConversation(options: CloudToolsOptions, args: Record<string, unknown>): boolean {
  // Slugs can collide with a physical host label. Only immutable UUIDs identify this host here.
  const ownHost = args.host === undefined || args.host === options.hostId;
  const ownSession = args.sessionId === undefined || args.sessionId === options.sessionId
    || args.sessionId === `${options.hostId}:${options.sessionId}`;
  return ownHost && ownSession;
}

/** Guard every RPC dispatch, including continuations after timeout. Never mutate shared stubs. */
function scopedExports(options: CloudToolsOptions, signal: AbortSignal): any {
  return new Proxy(options.exports, {
    get(target, key) {
      // ctx.exports uses the registered class name; authenticated route helpers use this alias.
      const namespace = key === "AxoAccountManager"
        ? target.AxoAccountManager ?? target.AxoAccountDirectory : Reflect.get(target, key);
      if (!namespace || typeof namespace.getByName !== "function") return namespace;
      return {
        getByName(name: string) {
          signal.throwIfAborted();
          const stub = namespace.getByName(name);
          return new Proxy(stub, {
            get(remote, method) {
              if (key === "AxoAccountManager" && (method === "projectRequest" || method === "projectUsage")) {
                return (request: unknown) => {
                  signal.throwIfAborted();
                  const internal = method === "projectRequest" ? remote.cloudProjectRequest : remote.cloudProjectUsage;
                  return Reflect.apply(internal, remote, [request, { hostId: options.hostId, sessionId: options.sessionId }]);
                };
              }
              const fn = Reflect.get(remote, method);
              if (typeof fn !== "function") return fn;
              return (...args: unknown[]) => {
                signal.throwIfAborted();
                if (key === "AxoHostDO" && method === "presence") {
                  return withCloudToolDeadline(signal, CLOUD_TOOL_DISCOVERY_TIMEOUT_MS, async () => Reflect.apply(fn, remote, args));
                }
                if (key === "AxoHostDO" && method === "mcpCall") {
                  const deadline = (args[0] as { deadlineMs: number }).deadlineMs;
                  return withCloudToolDeadline(signal, deadline, async () => Reflect.apply(fn, remote, args));
                }
                return Reflect.apply(fn, remote, args);
              };
            },
          });
        },
      };
    },
  });
}
