import { expect, test } from "vitest";
import { createTrace, type Trace } from "vitest-spock";

const spec = "specs/apps/apps.spock";

function start(script: string) {
  const trace = createTrace({}).step("execute", ["Laptop", script]);
  for (let hop = 0; hop < 4; hop++) trace.step("route_run", [0]);
  return trace;
}

function startCommand(trace: Trace, index = 0) {
  const call = [0, index];
  return trace.step("dispatch", [0]).step("call_host", [call]).step("start_bash", [call]);
}

function finishCommand(trace: Trace, index = 0) {
  const call = [0, index];
  return trace.step("finish_bash", [call]).step("bash_done", [call])
    .step("deliver_tool_reply", [call]).step("worker_reply", [0]);
}

function linear(trace: Trace) {
  return trace.step("dispatch", [0]).step("call_mcp", [[0, 0]])
    .step("deliver_tool_reply", [[0, 0]]).step("worker_reply", [0]);
}

function answer(trace: Trace) {
  for (let hop = 0; hop < 4; hop++) trace.step("route_run", [0]);
  return trace;
}

function result(script: string, calls: number, outputs: unknown[], outcome: unknown) {
  return { runs: [[0, {
    origin: "Laptop", script, stage: "Finished", calls, results: outputs,
    active: false, pending: false, answer: { Some: outcome },
  }]] };
}

const issues = { Issues: "Alice" };
const uptime = { OutputOf: ["Studio", "Uptime"] };

test("Linear runs in the cloud with the Session account's grant", async () => {
  const trace = answer(linear(start("Linear"))).saw(result("Linear", 1, [issues], { Ok: [issues] }));
  await expect(trace).toConformTo(spec, { model: "apps" });
});

test("the laptop can use the Studio connection", async () => {
  const trace = answer(finishCommand(startCommand(start("StudioBash"))))
    .saw(result("StudioBash", 1, [uptime], { Ok: [uptime] }));
  await expect(trace).toConformTo(spec, { model: "apps" });
});

test("one script can call Linear then a host connection", async () => {
  const outputs = [issues, { OutputOf: ["Studio", "OpenIssues"] }];
  const trace = answer(finishCommand(startCommand(linear(start("LinearThenStudio")), 1), 1))
    .saw(result("LinearThenStudio", 2, outputs, { Ok: outputs }));
  await expect(trace).toConformTo(spec, { model: "apps" });
});

test("Bob's Workbench is not one of Alice's app connections", async () => {
  const trace = answer(start("WorkbenchBash").step("dispatch", [0]).step("worker_reply", [0]))
    .saw({ commands: [], ...result("WorkbenchBash", 1, [], { Err: "UnknownConnection" }) });
  await expect(trace).toConformTo(spec, { model: "apps" });
});

test("Studio disconnect after launch fails the client without running the command again", async () => {
  const trace = startCommand(start("StudioBash")).step("drop_relay", ["Studio"])
    .step("socket_event", ["Studio", { Disconnected: 1 }]).step("finish_bash", [[0, 0]])
    .step("deliver_tool_reply", [[0, 0]]).step("worker_reply", [0]);
  answer(trace).saw({ jobs: [], ...result("StudioBash", 1, [], { Err: "MayHaveRun" }) });
  await expect(trace).toConformTo(spec, { model: "studio_relay" });
});

test("the third call is rejected after the first two finish", async () => {
  const trace = finishCommand(startCommand(finishCommand(startCommand(start("ThreeBash"))), 1), 1)
    .step("dispatch", [0]).step("worker_reply", [0]);
  const outputs = [{ OutputOf: ["Studio", "Date"] }, { OutputOf: ["Studio", "Whoami"] }];
  answer(trace).saw(result("ThreeBash", 2, outputs, { Err: "OverLimit" }));
  await expect(trace).toConformTo(spec, { model: "apps" });
});

test("unpairing Studio closes its socket and fails a running command", async () => {
  const trace = startCommand(start("StudioBash")).step("unpair")
    .step("socket_event", ["Studio", "Unpair"]).step("socket_event", ["Studio", { Revoked: 1 }])
    .step("finish_bash", [[0, 0]]).step("worker_reply", [0]);
  answer(trace).saw({ unpaired: ["Studio"], ...result("StudioBash", 1, [], { Err: "MayHaveRun" }) });
  await expect(trace).toConformTo(spec, { model: "studio_relay" });
});

test("wall time aborts the script; late command output does not change its answer", async () => {
  const trace = startCommand(start("StudioBash")).step("wall_time", [0]);
  for (let hop = 0; hop < 3; hop++) trace.step("route_run", [0]);
  trace.step("finish_bash", [[0, 0]]).step("bash_done", [[0, 0]]).step("deliver_tool_reply", [[0, 0]])
    .saw(result("StudioBash", 1, [], { Err: "WallTimeout" }));
  await expect(trace).toConformTo(spec, { model: "apps" });
});

test("a laptop with no relay refuses a script locally", async () => {
  const trace = createTrace({}).step("drop_relay", ["Laptop"]).step("execute", ["Laptop", "Linear"])
    .step("route_run", [0]).step("route_run", [0])
    .saw({ log: [], ...result("Linear", 0, [], { Err: "RelayDown" }) });
  await expect(trace).toConformTo(spec, { model: "laptop_relay" });
});
