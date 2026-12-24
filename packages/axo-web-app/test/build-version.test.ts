import assert from "node:assert/strict";
import test from "node:test";
import {
  BuildUpdateMonitor,
  isBuildMismatch,
  parseHealthBuild,
} from "../src/build-version.ts";

const SHA_A = "faa3f87d1234567890abcdef1234567890abcdef";
const SHA_B = "0cbb71bd9876543210fedcba9876543210fedcba";
const SHA_C = "35bce9fe11111111111111111111111111111111";

test("isBuildMismatch compares exact, short-vs-full SHA, dirty, and dev builds accurately", () => {
  assert.equal(isBuildMismatch(SHA_A, SHA_A), false);
  assert.equal(isBuildMismatch(SHA_A, SHA_B), true);
  assert.equal(isBuildMismatch("faa3f87d", SHA_A), false, "short web build matches full server commit");
  assert.equal(isBuildMismatch("FAA3F87D", SHA_A), false, "hex prefix match is case-insensitive");
  assert.equal(isBuildMismatch(SHA_A, "faa3f87d"), false);
  assert.equal(isBuildMismatch("faa3f87d", SHA_B), true, "short web build mismatches newer server commit");
  assert.equal(isBuildMismatch("faa3f87d+", `${SHA_A}+`), false, "matching dirty commit matches");
  assert.equal(isBuildMismatch("faa3f87d+", SHA_A), true, "dirty client mismatches clean server");
  assert.equal(isBuildMismatch("faa3f87d", `${SHA_A}+`), true, "clean client mismatches dirty server");
  assert.equal(isBuildMismatch("abc123", "abc1234567890abcdef1234567890abcdef12345"), true, "prefix under 7 hex chars does not match");
  assert.equal(isBuildMismatch("test", "test"), false);
  assert.equal(isBuildMismatch("test", "build-2"), true);
  assert.equal(isBuildMismatch("dev", SHA_B), false, "dev client never nags");
  assert.equal(isBuildMismatch(SHA_A, "dev"), false, "dev server never nags");
  assert.equal(isBuildMismatch("", SHA_B), false);
  assert.equal(isBuildMismatch(SHA_A, "   "), false);
});

test("parseHealthBuild accepts only ok: true with a non-empty string build", () => {
  assert.equal(parseHealthBuild({ ok: true, build: SHA_A }), SHA_A);
  assert.equal(parseHealthBuild({ ok: true, build: `  ${SHA_A}  ` }), SHA_A);
  assert.equal(parseHealthBuild({ ok: false, build: SHA_A }), null);
  assert.equal(parseHealthBuild({ ok: true }), null);
  assert.equal(parseHealthBuild({ ok: true, build: "" }), null);
  assert.equal(parseHealthBuild({ ok: true, build: 42 }), null);
  assert.equal(parseHealthBuild(null), null);
  assert.equal(parseHealthBuild("ok"), null);
});

function createHarness(overrides: Partial<{
  clientBuild: string;
  serverBuild: string;
  visible: boolean;
  online: boolean;
  minCheckIntervalMs: number;
  minReconnectIntervalMs: number;
  periodicIntervalMs: number;
  fetchTimeoutMs: number;
  fetchImpl: typeof globalThis.fetch;
}> = {}) {
  let clock = 1_000_000;
  let serverBuild = overrides.serverBuild ?? SHA_A;
  let visible = overrides.visible ?? true;
  let online = overrides.online ?? true;
  let calls = 0;
  let intervalCallback: (() => void) | null = null;
  const timeouts = new Map<number, () => void>();
  let nextTimeoutId = 1;

  const defaultFetch: typeof globalThis.fetch = async () => {
    calls += 1;
    return Response.json({ ok: true, build: serverBuild });
  };

  const monitor = new BuildUpdateMonitor({
    clientBuild: overrides.clientBuild ?? SHA_A,
    healthUrl: "/api/health",
    fetch: overrides.fetchImpl ?? defaultFetch,
    now: () => clock,
    isVisible: () => visible,
    isOnline: () => online,
    minCheckIntervalMs: overrides.minCheckIntervalMs ?? 30_000,
    minReconnectIntervalMs: overrides.minReconnectIntervalMs ?? 5_000,
    periodicIntervalMs: overrides.periodicIntervalMs ?? 300_000,
    fetchTimeoutMs: overrides.fetchTimeoutMs ?? 10_000,
    setInterval: ((fn: () => void) => {
      intervalCallback = fn;
      return 1 as unknown as ReturnType<typeof setInterval>;
    }) as typeof setInterval,
    clearInterval: (() => {
      intervalCallback = null;
    }) as typeof clearInterval,
    setTimeout: ((fn: () => void) => {
      const id = nextTimeoutId++;
      timeouts.set(id, fn);
      return id as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout,
    clearTimeout: ((id: ReturnType<typeof setTimeout>) => {
      timeouts.delete(id as unknown as number);
    }) as typeof clearTimeout,
  });

  return {
    monitor,
    get calls() { return calls; },
    setServerBuild(next: string) { serverBuild = next; },
    setVisible(next: boolean) { visible = next; },
    setOnline(next: boolean) { online = next; },
    advance(ms: number) { clock += ms; },
    firePeriodic() { intervalCallback?.(); },
    fireAllTimeouts() {
      for (const [id, fn] of [...timeouts]) {
        timeouts.delete(id);
        fn();
      }
    },
  };
}

test("BuildUpdateMonitor detects mismatch, respects dismissal per build, and clears on rollback", async () => {
  const h = createHarness({ clientBuild: "faa3f87d", serverBuild: SHA_A });
  let notifications = 0;
  const unsub = h.monitor.subscribe(() => { notifications += 1; });

  await h.monitor.check("startup");
  assert.equal(h.monitor.getSnapshot().promptVisible, false);
  assert.equal(h.monitor.getSnapshot().availableBuild, null);
  assert.equal(notifications, 0);

  // Deploy SHA_B
  h.setServerBuild(SHA_B);
  h.advance(30_000);
  await h.monitor.check("visibility");
  assert.equal(h.monitor.getSnapshot().promptVisible, true);
  assert.equal(h.monitor.getSnapshot().availableBuild, SHA_B);
  assert.equal(notifications, 1);

  // Dismiss SHA_B: stays hidden on subsequent checks for SHA_B
  h.monitor.dismiss();
  assert.equal(h.monitor.getSnapshot().promptVisible, false);
  assert.equal(h.monitor.getSnapshot().dismissedBuild, SHA_B);
  assert.equal(h.monitor.getSnapshot().availableBuild, SHA_B);
  assert.equal(notifications, 2);

  h.advance(30_000);
  await h.monitor.check("focus");
  assert.equal(h.monitor.getSnapshot().promptVisible, false);
  assert.equal(notifications, 2, "no spurious re-render when build is still dismissed");

  // Newer deploy SHA_C supersedes dismissal and prompts again
  h.setServerBuild(SHA_C);
  h.advance(30_000);
  await h.monitor.check("visibility");
  assert.equal(h.monitor.getSnapshot().promptVisible, true);
  assert.equal(h.monitor.getSnapshot().availableBuild, SHA_C);
  assert.equal(h.monitor.getSnapshot().dismissedBuild, null);

  // Rollback back to SHA_A clears prompt and availableBuild, while keeping dismissal across flapping.
  h.setServerBuild(SHA_A);
  h.advance(30_000);
  await h.monitor.check("visibility");
  assert.equal(h.monitor.getSnapshot().promptVisible, false);
  assert.equal(h.monitor.getSnapshot().availableBuild, null);

  // Dismissing SHA_C and briefly seeing SHA_A (flapping edge) must not re-prompt for SHA_C.
  h.setServerBuild(SHA_C);
  h.advance(30_000);
  await h.monitor.check("visibility");
  assert.equal(h.monitor.getSnapshot().promptVisible, true);
  h.monitor.dismiss();
  assert.equal(h.monitor.getSnapshot().promptVisible, false);

  h.setServerBuild(SHA_A);
  h.advance(30_000);
  await h.monitor.check("visibility");
  assert.equal(h.monitor.getSnapshot().promptVisible, false);

  h.setServerBuild(SHA_C);
  h.advance(30_000);
  await h.monitor.check("visibility");
  assert.equal(h.monitor.getSnapshot().promptVisible, false, "flapping rollout does not re-prompt dismissed build");

  unsub();
});

test("BuildUpdateMonitor queues a trailing reconnect check during in-flight requests and reconnect storms", async () => {
  let calls = 0;
  let resolveFirst: ((res: Response) => void) | null = null;
  let serverBuild = SHA_A;
  const h = createHarness({
    clientBuild: SHA_A,
    fetchImpl: () => {
      calls += 1;
      if (calls === 1) {
        return new Promise<Response>((resolve) => { resolveFirst = resolve; });
      }
      return Promise.resolve(Response.json({ ok: true, build: serverBuild }));
    },
  });

  const stop = h.monitor.start();
  assert.equal(calls, 1);

  // Deploy happens while the startup health check is still in flight; WS reconnects right away.
  serverBuild = SHA_B;
  h.advance(500);
  await h.monitor.check("reconnect");
  assert.equal(calls, 1, "does not overlap in-flight request");

  // When the pre-deploy check finishes with SHA_A, the queued reconnect check runs immediately.
  const notified = new Promise<void>((resolve) => {
    const unsub = h.monitor.subscribe(() => { unsub(); resolve(); });
  });
  resolveFirst!(Response.json({ ok: true, build: SHA_A }));
  await notified;
  assert.equal(calls, 2);
  assert.equal(h.monitor.getSnapshot().promptVisible, true);
  assert.equal(h.monitor.getSnapshot().availableBuild, SHA_B);

  // Reconnect storm within 5s schedules a single trailing check instead of dropping or spamming.
  serverBuild = SHA_C;
  h.advance(1_000);
  await h.monitor.check("reconnect");
  h.advance(1_000);
  await h.monitor.check("reconnect");
  assert.equal(calls, 2, "cooldown prevents storm requests");

  h.advance(3_000);
  const notifiedC = new Promise<void>((resolve) => {
    const unsub = h.monitor.subscribe(() => { unsub(); resolve(); });
  });
  h.fireAllTimeouts();
  await notifiedC;
  assert.equal(calls, 3, "exactly one trailing check fires after cooldown");
  assert.equal(h.monitor.getSnapshot().availableBuild, SHA_C);

  // stop() cancels any pending reconnect/online retry timer so no late fetches fire after unmount.
  serverBuild = SHA_B;
  h.advance(1_000);
  await h.monitor.check("online"); // inside cooldown -> schedules retry timer
  stop();
  h.advance(10_000);
  h.fireAllTimeouts();
  assert.equal(calls, 3, "stop() cancels pending reconnect/online retry timers");
});

test("BuildUpdateMonitor queues online recovery arriving while a health check is in flight", async () => {
  let calls = 0;
  let resolveFirst: ((res: Response) => void) | null = null;
  const h = createHarness({
    clientBuild: SHA_A,
    fetchImpl: () => {
      calls += 1;
      if (calls === 1) {
        return new Promise<Response>((resolve) => { resolveFirst = resolve; });
      }
      return Promise.resolve(Response.json({ ok: true, build: SHA_B }));
    },
  });

  const stop = h.monitor.start();
  assert.equal(calls, 1);
  h.advance(500);
  await h.monitor.check("online");
  assert.equal(calls, 1, "does not overlap in-flight request");

  const notified = new Promise<void>((resolve) => {
    const unsub = h.monitor.subscribe(() => { unsub(); resolve(); });
  });
  resolveFirst!(Response.json({ ok: true, build: SHA_A }));
  await notified;
  assert.equal(calls, 2, "queued online recovery triggers follow-up check");
  assert.equal(h.monitor.getSnapshot().availableBuild, SHA_B);
  stop();
});

test("BuildUpdateMonitor throttles focus/visibility bursts, allows prompt reconnect check, and limits reconnect storms", async () => {
  const h = createHarness({ clientBuild: SHA_A, serverBuild: SHA_A });

  // Startup check runs immediately.
  await h.monitor.check("startup");
  assert.equal(h.calls, 1);

  // Immediate visibility + focus burst within 30s is coalesced / throttled.
  h.advance(10);
  await h.monitor.check("visibility");
  await h.monitor.check("focus");
  assert.equal(h.calls, 1);

  // Deploy happens 2s after startup and drops WS -> reconnect check bypasses 30s regular cooldown.
  h.setServerBuild(SHA_B);
  h.advance(2_000);
  await h.monitor.check("reconnect");
  assert.equal(h.calls, 2);
  assert.equal(h.monitor.getSnapshot().promptVisible, true);

  // Reconnect storm within 5s does not spam /api/health.
  h.advance(1_000);
  await h.monitor.check("reconnect");
  h.advance(1_000);
  await h.monitor.check("reconnect");
  assert.equal(h.calls, 2);

  // After 5s reconnect cooldown, reconnect can check again.
  h.advance(3_000);
  await h.monitor.check("reconnect");
  assert.equal(h.calls, 3);
});

test("BuildUpdateMonitor deduplicates concurrent in-flight requests and skips hidden periodic or offline checks", async () => {
  let resolveFetch: ((res: Response) => void) | null = null;
  let calls = 0;
  const h = createHarness({
    clientBuild: SHA_A,
    fetchImpl: () => {
      calls += 1;
      return new Promise<Response>((resolve) => { resolveFetch = resolve; });
    },
  });

  // Two concurrent manual checks trigger only one fetch.
  const first = h.monitor.check("manual");
  const second = h.monitor.check("manual");
  assert.equal(calls, 1);
  resolveFetch!(Response.json({ ok: true, build: SHA_A }));
  await Promise.all([first, second]);

  // Periodic check while hidden does nothing.
  h.setVisible(false);
  h.advance(300_000);
  await h.monitor.check("periodic");
  assert.equal(calls, 1);

  // Offline skips check silently.
  h.setVisible(true);
  h.setOnline(false);
  await h.monitor.check("visibility");
  assert.equal(calls, 1);

  // Back online runs check.
  h.setOnline(true);
  const third = h.monitor.check("online");
  assert.equal(calls, 2);
  resolveFetch!(Response.json({ ok: true, build: SHA_B }));
  await third;
  assert.equal(h.monitor.getSnapshot().promptVisible, true);
});

test("BuildUpdateMonitor handles HTTP errors, invalid JSON, network failures, and timeouts silently", async () => {
  const responses: Array<() => Promise<Response>> = [
    async () => new Response("Service Unavailable", { status: 503 }),
    async () => new Response("<html>offline</html>", { status: 200, headers: { "Content-Type": "text/html" } }),
    async () => { throw new TypeError("Failed to fetch"); },
    async () => Response.json({ ok: true, build: SHA_B }),
    async () => new Response("Bad Gateway", { status: 502 }),
  ];
  let index = 0;
  const h = createHarness({
    clientBuild: SHA_A,
    fetchImpl: async () => responses[index++]!(),
  });

  await h.monitor.check("manual"); // 503
  assert.equal(h.monitor.getSnapshot().promptVisible, false);

  await h.monitor.check("manual"); // invalid JSON
  assert.equal(h.monitor.getSnapshot().promptVisible, false);

  await h.monitor.check("manual"); // network throw
  assert.equal(h.monitor.getSnapshot().promptVisible, false);

  await h.monitor.check("manual"); // valid mismatch
  assert.equal(h.monitor.getSnapshot().promptVisible, true);
  assert.equal(h.monitor.getSnapshot().availableBuild, SHA_B);

  await h.monitor.check("manual"); // later 502 must not clear known update
  assert.equal(h.monitor.getSnapshot().promptVisible, true);
  assert.equal(h.monitor.getSnapshot().availableBuild, SHA_B);

  // Timeout aborts fetch cleanly and releases inFlight lock.
  let aborted = false;
  const timeoutHarness = createHarness({
    clientBuild: SHA_A,
    fetchImpl: (_input, init) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        aborted = true;
        reject(new DOMException("Aborted", "AbortError"));
      });
    }),
  });
  const pending = timeoutHarness.monitor.check("manual");
  timeoutHarness.fireAllTimeouts();
  await pending;
  assert.equal(aborted, true);
  assert.equal(timeoutHarness.monitor.getSnapshot().promptVisible, false);
});

test("BuildUpdateMonitor handles StrictMode start/stop/start without dropping the startup check", async () => {
  let calls = 0;
  const pending: Array<{ resolve: (r: Response) => void; signal?: AbortSignal | null }> = [];
  const h = createHarness({
    clientBuild: SHA_A,
    fetchImpl: (_input, init) => {
      calls += 1;
      return new Promise<Response>((resolve, reject) => {
        pending.push({ resolve, signal: init?.signal });
        init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
      });
    },
  });

  // Simulate React StrictMode mount -> unmount -> remount synchronously at the same timestamp.
  const stop1 = h.monitor.start();
  assert.equal(calls, 1);
  stop1();
  assert.equal(pending[0]!.signal?.aborted, true);

  const stop2 = h.monitor.start();
  assert.equal(calls, 2, "second start runs startup check instead of being throttled by aborted mount");
  const notified = new Promise<void>((resolve) => {
    const unsub = h.monitor.subscribe(() => { unsub(); resolve(); });
  });
  pending[1]!.resolve(Response.json({ ok: true, build: SHA_B }));
  await notified;
  assert.equal(h.monitor.getSnapshot().promptVisible, true);
  stop2();
});

test("BuildUpdateMonitor is inert for dev builds", async () => {
  const h = createHarness({ clientBuild: "dev", serverBuild: SHA_B });
  const stop = h.monitor.start();
  await h.monitor.check("manual");
  h.firePeriodic();
  assert.equal(h.calls, 0);
  assert.equal(h.monitor.getSnapshot().promptVisible, false);
  stop();
});
