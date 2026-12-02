import { expect, test } from "vitest";
import { createTrace, type TraceBuilder } from "vitest-spock";

const spec = "specs/relay/planned-restart.spock";
const model = "planned_restart";

function online(generation: number, build: number, seq: number) {
  return { status: "Online", generation, build, seq, reason: null, target: null };
}

function connected() {
  return createTrace({ generation: 1 }).step("open_tab").step("subscribe")
    .step("connect").step("register").step("registered")
    .step("client_presence", { client: online(1, 249, 1) })
    .step("tab_presence", { shown: online(1, 249, 1) });
}

function beginUpgrade(trace: TraceBuilder) {
  return trace.step("install_upgrade").step("upgrade_daemon").step("prepare_restart")
    .step("kickstart").step("terminate").step("receive_close", { "host.status": "Restarting" });
}

function newDaemon(trace: TraceBuilder, build = 250) {
  return trace.step("exited").step("launch").step("connect").step("register").step("registered")
    .step("client_presence", { client: online(2, build, 3) })
    .step("tab_presence", { shown: online(2, build, 3) });
}

test("an upgrade shows the target build before the replacement comes online", async () => {
  const upgrading = { status: "Restarting", generation: 1, build: 249, reason: "Upgrade", target: 250, seq: 2 };
  const trace = beginUpgrade(connected()).step("client_presence", { client: upgrading })
    .step("tab_presence", { shown: upgrading });
  await expect(newDaemon(trace)).toConformTo(spec, { model });
});

test("an in-flight prompt is interrupted; another prompt is told to wait", async () => {
  const trace = beginUpgrade(connected().step("prompt").step("client_command").step("forward"))
    .step("client_reply").step("tab_reply", { prompt: { Answered: "Interrupted" } })
    .step("prompt").step("client_command").step("forward")
    .step("client_reply").step("tab_reply", { prompt: { Answered: "WaitForRestart" } });
  await expect(newDaemon(trace)).toConformTo(spec, { model });
});

test("a crash shows offline before axod returns in a new generation", async () => {
  const offline = { ...online(1, 249, 2), status: "Offline" };
  const trace = connected().step("crash").step("receive_close")
    .step("client_presence", { client: offline }).step("tab_presence", { shown: offline });
  await expect(newDaemon(trace, 249)).toConformTo(spec, { model: "unplanned_crash" });
});

test("when the replacement fails to launch, grace expiry shows offline", async () => {
  const expired = { ...online(1, 249, 3), status: "Offline", reason: "Upgrade", target: 250 };
  const trace = beginUpgrade(connected()).step("launch_fails").step("grace")
    .step("client_presence", { client: expired }).step("tab_presence", { shown: expired });
  await expect(trace).toConformTo(spec, { model });
});

test("logout reports a deliberate stop rather than a dropped socket", async () => {
  const stopped = { ...online(1, 249, 2), status: "Offline", reason: "Stop" };
  const trace = connected().step("logout").step("terminate")
    .step("receive_close", { "ends[1]": "Stopped" }).step("exited")
    .step("client_presence", { client: stopped }).step("tab_presence", { shown: stopped });
  await expect(trace).toConformTo(spec, { model });
});
