import { build } from "esbuild";
import { builtinModules } from "node:module";
import { Miniflare, Response as MiniflareResponse, convertV4MiniflareOptions } from "miniflare";
import { createHash, randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { whatsappEsbuild } from "@axo/apps/bundling";
export { Peer } from "../testing/client";

export const root = fileURLToPath(new URL("../../../", import.meta.url));
export const testSessionSecret = "isolated-axo-test-session-secret-at-least-32-bytes";

export const APP_ORIGIN = "https://axo.leostera.dev";

export type AccountSession = {
  accountId: string;
  /** What a browser signed in through the Worker sends: the session cookie and the app's Origin. */
  headers: Record<string, string>;
};

export type NativeSession = {
  accountId: string;
  token: string;
  /** What the phone app sends: the bearer token, no cookie and no Origin. */
  headers: Record<string, string>;
};

const sha256 = (text: string) => createHash("sha256").update(text).digest("base64url");

/** A request source of its own, as Cloudflare's edge would report; limits count per source. */
export const newSource = (): Record<string, string> => ({
  "CF-Connecting-IP": `test-source-${randomBytes(8).toString("hex")}`,
});

export type StartedLogin = {
  /** Where the Worker sent the person: Cloudflare's authorization page. */
  location: URL;
  state: string;
  /** The PKCE challenge the Worker gave Cloudflare. */
  challenge: string;
  /** The Worker's flow cookie, which the browser returns on the callback. */
  loginCookie: string;
};

/** Begins sign-in like a browser or the app's web-auth sheet does. */
export async function startLogin(h: { url: string }, query = ""): Promise<StartedLogin> {
  const response = await fetch(new URL(`api/auth/cloudflare/start${query}`, h.url), { redirect: "manual", headers: newSource() });
  if (response.status !== 302) throw new Error(`sign-in did not start: HTTP ${response.status}`);
  const location = new URL(response.headers.get("location")!);
  return {
    location,
    state: location.searchParams.get("state")!,
    challenge: location.searchParams.get("code_challenge")!,
    loginCookie: cookiePair(response, "__Host-axo_login")!,
  };
}

/** The person approves at Cloudflare, which sends them back to the Worker with a code. */
export async function finishLogin(
  h: { url: string; provider: Provider },
  started: StartedLogin,
  identity: { sub: string; email?: string; name?: string },
  overrides: { state?: string; cookie?: string | null; code?: string } = {},
): Promise<Response> {
  const code = overrides.code ?? h.provider.approve(identity, started.challenge);
  const cookie = overrides.cookie === undefined ? started.loginCookie : overrides.cookie;
  return fetch(
    new URL(`api/auth/cloudflare/callback?code=${code}&state=${encodeURIComponent(overrides.state ?? started.state)}`, h.url),
    { redirect: "manual", headers: { ...newSource(), ...(cookie ? { Cookie: cookie } : {}) } },
  );
}

/** `name=value` of the Set-Cookie named `name`, or null. */
export function cookiePair(response: Response, name: string): string | null {
  for (const header of response.headers.getSetCookie()) {
    if (header.startsWith(`${name}=`)) {
      const pair = header.split(";")[0]!;
      return pair.slice(name.length + 1) === "" ? null : pair;
    }
  }
  return null;
}

/** Signs a person in on the web through the (simulated) Cloudflare OAuth provider. */
export async function signIn(
  h: { url: string; provider: Provider },
  subject: string = crypto.randomUUID(),
): Promise<AccountSession> {
  const started = await startLogin(h);
  const response = await finishLogin(h, started, { sub: subject, email: `${subject}@example.test`, name: "Test Person" });
  const cookie = cookiePair(response, "__Host-axo_session");
  if (response.status !== 302 || !cookie) throw new Error(`sign-in failed with HTTP ${response.status}`);
  const headers = { Cookie: cookie, Origin: APP_ORIGIN };
  const me = await fetch(new URL("api/auth/me", h.url), { headers });
  if (me.status !== 200) throw new Error(`sign-in did not take: HTTP ${me.status}`);
  return { accountId: ((await me.json()) as { accountId: string }).accountId, headers };
}

/** Signs a person in the way the phone app does: PKCE through the system browser, then a token. */
export async function signInNative(
  h: { url: string; provider: Provider },
  subject: string = crypto.randomUUID(),
): Promise<NativeSession> {
  const verifier = randomBytes(32).toString("base64url");
  const started = await startLogin(h, `?client=native&challenge=${sha256(verifier)}`);
  const callback = await finishLogin(h, started, { sub: subject, email: `${subject}@example.test` });
  const code = new URL(callback.headers.get("location")!).searchParams.get("code");
  if (callback.status !== 302 || !code) throw new Error(`native sign-in failed with HTTP ${callback.status}`);
  const response = await fetch(new URL("api/auth/token", h.url), {
    method: "POST",
    headers: newSource(),
    body: JSON.stringify({ code, verifier }),
  });
  if (response.status !== 200) throw new Error(`token exchange failed with HTTP ${response.status}`);
  const { token, accountId } = (await response.json()) as { token: string; accountId: string };
  return { accountId, token, headers: { Authorization: `Bearer ${token}` } };
}

/** The simulated Cloudflare OAuth provider the Worker talks to. */
export class Provider {
  private readonly grants = new Map<string, { identity: Record<string, unknown>; challenge: string; used: boolean }>();
  private readonly accessTokens = new Map<string, Record<string, unknown>>();
  private failure: "token" | "profile" | null = null;
  /** Every token request the Worker made, for assertions. */
  readonly tokenRequests: Array<{ authorization: string | null; form: URLSearchParams }> = [];

  /** Cloudflare would hand out a code for this person after they approve; with PKCE challenge `challenge`. */
  approve(identity: { sub: string; email?: string; name?: string }, challenge: string): string {
    const code = randomBytes(16).toString("hex");
    this.grants.set(code, { identity, challenge, used: false });
    return code;
  }

  failNext(stage: "token" | "profile"): void {
    this.failure = stage;
  }

  async handle(request: { url: string; method: string; headers: { get(name: string): string | null }; text(): Promise<string> }) {
    const json = (body: unknown, status = 200) =>
      new MiniflareResponse(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
    if (request.url === "https://dash.cloudflare.com/oauth2/token" && request.method === "POST") {
      const form = new URLSearchParams(await request.text());
      this.tokenRequests.push({ authorization: request.headers.get("authorization"), form });
      if (this.failure === "token") {
        this.failure = null;
        return json({ error: "server_error" }, 500);
      }
      const expected = `Basic ${Buffer.from("test-client:test-secret").toString("base64")}`;
      const grant = this.grants.get(form.get("code") ?? "");
      const verifier = form.get("code_verifier") ?? "";
      if (request.headers.get("authorization") !== expected || !grant || grant.used
        || form.get("grant_type") !== "authorization_code"
        || form.get("redirect_uri") !== "https://axo.leostera.dev/api/auth/cloudflare/callback"
        || sha256(verifier) !== grant.challenge) return json({ error: "invalid_grant" }, 400);
      grant.used = true;
      const accessToken = randomBytes(16).toString("hex");
      this.accessTokens.set(accessToken, grant.identity);
      return json({ access_token: accessToken, token_type: "bearer" });
    }
    if (request.url === "https://dash.cloudflare.com/oauth2/userinfo") {
      if (this.failure === "profile") {
        this.failure = null;
        return json({ error: "server_error" }, 500);
      }
      const identity = this.accessTokens.get(request.headers.get("authorization")?.replace("Bearer ", "") ?? "");
      return identity ? json(identity) : json({ error: "invalid_token" }, 401);
    }
    return new MiniflareResponse("unexpected outbound request", { status: 502 });
  }
}

export type Harness = Awaited<ReturnType<typeof harness>>;

/** Answers the Worker's outbound requests to hosts other than the identity provider; undefined passes them on. */
export type Outbound = (request: Request) => Promise<Response | undefined> | Response | undefined;

/**
 * The Worker, bundled once per test process and entry: every harness runs the same code, and
 * bundling it took seconds of each one.
 */
const bundles = new Map<string, Promise<string>>();
function bundleOf(entry: string): Promise<string> {
  let bundled = bundles.get(entry);
  if (!bundled) {
    bundled = (async () => {
      const directory = await mkdtemp(join(tmpdir(), "axo-api-bundle-"));
      process.once("exit", () => rmSync(directory, { recursive: true, force: true }));
      await build({
        entryPoints: [entry],
        outfile: join(directory, "worker.mjs"),
        bundle: true,
        format: "esm",
        platform: "neutral",
        // As Workers' build resolves packages: their workerd or browser builds.
        conditions: ["workerd", "worker", "browser"],
        mainFields: ["module", "main"],
        // Node's modules (GramJS's sockets, Telegram's) are workerd's own under nodejs_compat, as in production.
        external: ["cloudflare:workers", "node:*", ...builtinModules],
        // CommonJS packages require them; production's build turns those into imports, esbuild needs a `require`.
        banner: { js: 'import { createRequire as __axoRequire } from "node:module"; const require = __axoRequire("/");' },
        // WhatsApp's Baileys, as the site's build bundles it: its WebAssembly beside the bundle.
        plugins: [whatsappEsbuild({ wasmDir: directory })],
      });
      return directory;
    })();
    bundles.set(entry, bundled);
  }
  return bundled;
}

let keystoneBundle: Promise<string> | undefined;
function bundleKeystone(): Promise<string> {
  if (!keystoneBundle) {
    keystoneBundle = (async () => {
      const directory = await mkdtemp(join(tmpdir(), "axo-keystone-bundle-"));
      process.once("exit", () => rmSync(directory, { recursive: true, force: true }));
      await build({
        stdin: {
          contents: [
            'export { Keystone, KeystoneOutboxDrainerDO, KeystoneRouterDO, KeystoneShardDO } from "keystonedb/server";',
            'export { Keystone as default } from "keystonedb/server";',
          ].join("\n"),
          resolveDir: resolve(root, "packages/axo-api-worker"),
          loader: "ts",
        },
        outfile: join(directory, "keystone.mjs"),
        bundle: true,
        format: "esm",
        platform: "neutral",
        conditions: ["workerd", "worker", "browser"],
        mainFields: ["module", "main"],
        external: ["cloudflare:workers", "node:*", ...builtinModules],
      });
      return directory;
    })();
  }
  return keystoneBundle;
}

/**
 * `entry` replaces the Worker's entry module, for a test that runs another release's code (a
 * fixture under `tests/fixtures/`). `r2` binds more buckets than production has, for a test of a
 * binding no deployment has yet (`SESSIONS`, RFD0044). `keystone` attaches a real local
 * KeystoneDB 0.4.0 worker over Workers RPC (`env.KEYSTONE`).
 */
export async function harness(configuration: {
  bindings?: Record<string, string>;
  outbound?: Outbound;
  entry?: string;
  r2?: string[];
  keystone?: boolean;
} = {}) {
  const directory = await mkdtemp(join(tmpdir(), "axo-api-"));
  const modules = await bundleOf(configuration.entry ?? resolve(root, "packages/axo-api-worker/src/index.ts"));
  const bundle = join(modules, "worker.mjs");
  const keystoneDir = configuration.keystone ? await bundleKeystone() : null;
  const provider = new Provider();
  let bindings: Record<string, string> = {
    OAUTH_CLIENT_ID: "test-client",
    OAUTH_CLIENT_SECRET: "test-secret",
    SESSION_SECRET: testSessionSecret,
    ...configuration.bindings,
  };
  const optionsWith = (bindings: Record<string, string>) => {
    const mainWorker = {
      name: "api-test",
      bindings,
      // The Worker's outbound requests go to the identity provider, or to what a test adds.
      outboundService: async (request: Request) => (await configuration.outbound?.(request)) ?? provider.handle(request),
      modulesRoot: modules,
      modules: [
        { type: "ESModule" as const, path: bundle },
        { type: "CompiledWasm" as const, path: join(modules, "whatsapp-bridge.wasm") },
      ],
      compatibilityDate: "2026-10-09",
      compatibilityFlags: ["nodejs_compat", "enable_ctx_exports"],
      exports: {
        AxoIdentityIndex: { type: "durable-object" as const, storage: "sqlite" as const },
        AxoAccountDirectory: { type: "durable-object" as const, storage: "sqlite" as const },
        AxoPairingIndex: { type: "durable-object" as const, storage: "sqlite" as const },
        AxoPairingRateLimit: { type: "durable-object" as const, storage: "sqlite" as const },
        AxoPushRegistry: { type: "durable-object" as const, storage: "sqlite" as const },
        AxoSessionDO: { type: "durable-object" as const, storage: "sqlite" as const },
        AxoHostDO: { type: "durable-object" as const, storage: "sqlite" as const },
        AxoClientDO: { type: "durable-object" as const, storage: "sqlite" as const },
        AxoAssetsDO: { type: "durable-object" as const, storage: "sqlite" as const },
        AxoWhatsAppDO: { type: "durable-object" as const, storage: "sqlite" as const },
      },
      durableObjects: {
        TEST_IDENTITIES: { className: "AxoIdentityIndex", useSQLite: true },
        TEST_ACCOUNTS: { className: "AxoAccountDirectory", useSQLite: true },
        TEST_PAIRINGS: { className: "AxoPairingIndex", useSQLite: true },
        TEST_PAIRING_LIMITS: { className: "AxoPairingRateLimit", useSQLite: true },
        TEST_PUSH: { className: "AxoPushRegistry", useSQLite: true },
        TEST_SESSION_HISTORY: { className: "AxoSessionDO", useSQLite: true },
        TEST_HOST_DO: { className: "AxoHostDO", useSQLite: true },
        TEST_CLIENT_DO: { className: "AxoClientDO", useSQLite: true },
        TEST_ASSETS: { className: "AxoAssetsDO", useSQLite: true },
        TEST_WHATSAPP: { className: "AxoWhatsAppDO", useSQLite: true },
      },
      r2Buckets: ["PUBLIC_SESSIONS", "AXO_ASSETS", ...(configuration.r2 ?? [])],
      workerLoaders: { LOADER: {} },
      ...(keystoneDir ? { serviceBindings: { KEYSTONE: { name: "axo-keystone", entrypoint: "Keystone" } } } : {}),
    };
    if (!keystoneDir) {
      return convertV4MiniflareOptions({
        ...mainWorker,
        resourcePersistencePath: join(directory, "storage"),
        unsafeInspectDurableObjects: true,
      });
    }
    return convertV4MiniflareOptions({
      workers: [
        mainWorker,
        {
          name: "axo-keystone",
          modulesRoot: keystoneDir,
          modules: [{ type: "ESModule" as const, path: join(keystoneDir, "keystone.mjs") }],
          compatibilityDate: "2026-10-09",
          compatibilityFlags: ["nodejs_compat"],
          durableObjects: {
            KEYSTONE_SHARD: { className: "KeystoneShardDO", useSQLite: true },
            KEYSTONE_ROUTER: { className: "KeystoneRouterDO", useSQLite: true },
            KEYSTONE_OUTBOX_DRAINER: { className: "KeystoneOutboxDrainerDO", useSQLite: true },
          },
        },
      ],
      resourcePersistencePath: join(directory, "storage"),
      unsafeInspectDurableObjects: true,
    });
  };
  let mf = new Miniflare(optionsWith(bindings));
  let url: string;
  try {
    url = String(await mf.ready);
  } catch (error) {
    await mf.dispose();
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
  return {
    provider,
    get mf() {
      return mf;
    },
    get url() {
      return url;
    },
    /** Where Durable Objects keep their SQLite files, for tests that edit storage while stopped. */
    storagePath: join(directory, "storage"),
    /** Stops the runtime, runs `whileStopped`, and starts it again, with `changed` bindings if given (a new release's). */
    async restart(whileStopped?: () => Promise<void> | void, changed?: Record<string, string>) {
      await mf.dispose();
      await whileStopped?.();
      if (changed) bindings = { ...bindings, ...changed };
      mf = new Miniflare(optionsWith(bindings));
      url = String(await mf.ready);
    },
    async close() {
      await mf.dispose();
      await rm(directory, { recursive: true, force: true });
    },
  };
}
