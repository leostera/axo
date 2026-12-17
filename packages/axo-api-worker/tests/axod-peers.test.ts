import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { SYNC, appendResultSchema } from "@axo/protocol";
import type { Peer } from "../testing/client";
import { harness, signIn } from "./harness";
import { agentsDirectory, listHosts, localCall, terminate, TestAccountClient, waitFor } from "./axod-support";
import { FakeTranscript, assistantMessage, connectClient, connectHost, pairHost, userMessage } from "./account-support";

async function append(daemon: Peer, transcript: FakeTranscript, from: number, header = false) {
  const reply = await daemon.call("axo.host.session.append", {
    sessionId: transcript.sessionId, epoch: 1, from,
    ...(header ? { header: transcript.transcript.header } : {}),
    records: transcript.records(from),
  });
  assert.ok("result" in reply, JSON.stringify(reply));
  assert.equal(appendResultSchema.parse(reply.result).outcome, "committed");
}

/** The file Pi wrote on the other Mac: its header, then every line. */
function piFile(transcript: FakeTranscript): string {
  return [transcript.transcript.header, ...transcript.records(1).map((record) => record.line)].map((line) => `${line}\n`).join("");
}

/** A real axod on a scratch home, against the Worker; stopped when the test ends. */
async function startAxod(t: TestContext, configuration: { entry?: string; piExecutable?: string } = {}) {
  const agents = await agentsDirectory();
  const binary = process.env.AXOD_BINARY;
  assert.ok(binary, "set AXOD_BINARY to the compiled axod binary");
  const api = await harness(configuration);
  // Resolved, as macOS names it: paths axod compares are canonical.
  const root = await realpath(await mkdtemp(join(tmpdir(), "axo-axod-peers-")));
  const serverDirectory = join(root, "server");
  const socketPath = join(root, "axod.sock");
  await mkdir(serverDirectory, { recursive: true, mode: 0o700 });
  let daemon: ChildProcess | undefined;
  let studio: Peer | undefined;
  t.after(async () => {
    studio?.close();
    if (daemon) await terminate(daemon);
    await api.close();
    await rm(root, { recursive: true, force: true });
    await agents.remove();
  });

  daemon = spawn(resolve(process.cwd(), binary), [
    "--server-dir", serverDirectory, "--socket", socketPath, "--relay-url", api.url, "--host-credentials", "files",
  ], {
    stdio: "ignore",
    env: {
      ...process.env,
      HOME: root,
      RUST_LOG: "info", // The follower's readiness events are part of the fixture.
      AXO_PI_EXTENSION_PATH: fileURLToPath(new URL("../../../crates/axo-server/testdata/pi-extension.js", import.meta.url)),
      AXO_PI_EXECUTABLE: configuration.piExecutable ?? fileURLToPath(new URL("../../../crates/axod/testdata/pi-fixture.sh", import.meta.url)),
      AXO_FAKE_PI_AGENTS: agents.path,
    },
  });
  await waitFor("the axod socket", 15_000, async () => (existsSync(socketPath) ? true : undefined), daemon);
  return { api, root, serverDirectory, socketPath, daemon, agents, log: () => readFile(join(serverDirectory, "stderr.log"), "utf8").catch(() => ""), setStudio: (peer: Peer) => { studio = peer; } };
}

/** Pairs the axod with the account: pairing is all it takes (RFD0022). */
async function link(api: Awaited<ReturnType<typeof harness>>, account: Awaited<ReturnType<typeof signIn>>, socketPath: string) {
  const pairing = await fetch(new URL("api/v1/account/host-pairings", api.url), { method: "POST", headers: account.headers });
  const { code } = (await pairing.json()) as { code: string };
  assert.equal(((await localCall(socketPath, "axo.relay.link", { code })) as { linked: boolean }).linked, true);
}

test("a client forks, backtracks, edits and restores a Pi conversation on the same Mac", async (t) => {
  const binary = process.env.AXO_TEST_FAKE_PI;
  assert.ok(binary, "set AXO_TEST_FAKE_PI to the compiled fake_pi fixture");
  const { api, socketPath, daemon, log } = await startAxod(t, { piExecutable: resolve(binary) });
  const account = await signIn(api);
  await link(api, account, socketPath);
  const host = await waitFor("the paired Mac", 20_000, async () =>
    (await listHosts(api.url, account)).find(row => row.status === "online"), daemon);
  await waitFor("the paired account follower", 20_000, async () =>
    (await log()).includes("event=peers.direct_ready") ? true : undefined, daemon);
  const target = { hostId: host.hostId, hostGeneration: host.hostGeneration };
  const client = await TestAccountClient.connect(api.url, account);
  t.after(() => client.close());
  const { connection } = client;

  // Read each copy through the same cloud path as a second client. Pi writes command receipts
  // and the importer adds provenance, so a message's ordinal is not its transcript cursor.
  const read = async (sessionId: string, expected: string[]) => {
    await waitFor("the new session", 15_000, async () => client.sessions.get(sessionId), daemon);
    await client.open(target.hostId, sessionId);
    const messages = await waitFor("the conversation and an idle Pi", 20_000, async () => {
      const records = client.records.get(sessionId)!.filter(record => JSON.parse(record.line).type === "message");
      return records.length >= expected.length && client.sessions.get(sessionId)?.status === "ready" ? records : undefined;
    }, daemon);
    assert.deepEqual(messages.map(record => JSON.parse(record.line).message.content[0].text), expected);
    const { epoch, cursor } = await client.open(target.hostId, sessionId);
    assert.ok(epoch);
    const { hash, cursor: first } = messages[0]!;
    return { sessionId, hostId: target.hostId, epoch, head: cursor, at: { cursor: first, hash } };
  };

  const { session } = await connection.command("axo.remote.session.create", { target, agent: "pi", name: "Baseline" });
  const prompt = "Compare the timer order";
  await connection.command("axo.remote.session.prompt", { target, sessionId: session.sessionId, commandId: crypto.randomUUID(), text: prompt });
  const original = await read(session.sessionId, [prompt, `Done: ${prompt}`]);
  const fork = await connection.branches({ ...original, op: "fork", requestId: crypto.randomUUID(), revision: 0, name: "Alternative" });
  assert.ok(fork.opened);
  assert.deepEqual(fork.entries[1]?.parent, { hostId: target.hostId, sessionId: session.sessionId, cursor: original.at.cursor });
  await read(fork.opened.sessionId, [prompt]);

  const backtrack = await connection.branches({ ...original, op: "backtrack", requestId: crypto.randomUUID(), revision: fork.revision });
  assert.ok(backtrack.opened);
  assert.equal(backtrack.entries[0]?.version, "backtrack");
  const shortened = await read(backtrack.opened.sessionId, [prompt]);

  const replacement = "Compare with seed 42";
  const edit = { ...shortened, op: "edit" as const, requestId: crypto.randomUUID(), revision: backtrack.revision, text: replacement };
  const edited = await connection.branches(edit);
  assert.ok(edited.opened);
  assert.equal(edited.warning, undefined);
  assert.deepEqual(await connection.branches(edit), edited, "retrying the edit returns the same child");
  const active = edited.opened;
  await read(active.sessionId, [replacement, `Done: ${replacement}`]);
  await waitFor("the edit queue to drain", 10_000, async () =>
    (await connection.queue({ ...active, op: "list" })).items.length === 0 ? true : undefined, daemon);

  const restored = await connection.branches({ op: "restore", requestId: crypto.randomUUID(), revision: edited.revision,
    hostId: original.hostId, sessionId: original.sessionId, epoch: original.epoch, head: original.head });
  assert.ok(restored.opened);
  await read(restored.opened.sessionId, [prompt, `Done: ${prompt}`]);
  const later = await TestAccountClient.connect(api.url, account);
  t.after(() => later.close());
  assert.equal(later.sessions.get(original.sessionId)?.metadata.archived, true);
  assert.equal(later.sessions.get(fork.opened.sessionId)?.metadata.archived, false);
  const family = await later.connection.branches({ ...fork.opened, op: "list" });
  assert.deepEqual(family.entries, restored.entries);
  assert.equal(family.revision, 4);
});

test("a paired Mac keeps a copy of another Mac's Session, as Pi wrote it, while it is written (RFD0022)", async (t) => {
  const { api, root, serverDirectory, socketPath, daemon, log, setStudio } = await startAxod(t);

  // The account has another Mac, the Studio, with a chat going.
  const account = await signIn(api);
  const studioHost = await pairHost(api, account, "Mac Studio");
  const studio = await connectHost(api, account, studioHost);
  setStudio(studio);
  const transcript = await FakeTranscript.create();
  await transcript.write(userMessage("Fix the relay backoff"), userMessage("and test it"));
  const synced = await studio.call("axo.host.sync", { hostId: studioHost.hostId, hostGeneration: studioHost.hostGeneration, round: 1, sessions: [transcript.manifestRow()] });
  assert.ok("result" in synced, JSON.stringify(synced));
  await append(studio, transcript, 1, true);

  // This Mac pairs; pairing is all it takes to follow the account.
  await link(api, account, socketPath);
  const laptop = await waitFor("axod online", 20_000, async () =>
    (await listHosts(api.url, account)).find((host) => host.hostId !== studioHost.hostId && host.status === "online"), daemon);

  // Every Mac's transcripts are kept by host beside server/, the same way on every Mac.
  const sessions = join(root, "sessions");
  const copy = join(sessions, studioHost.hostId, `${transcript.sessionId}.jsonl`);
  const read = async () => (existsSync(copy) ? await readFile(copy, "utf8") : undefined);
  await waitFor("the copy of the Studio's chat", 20_000, async () => ((await read()) === piFile(transcript) ? true : undefined), daemon);

  // It follows the Studio on the Studio's HostDO, not through the account (RFD0032, protocol 3).
  await waitFor("axod on protocol 3", 20_000, async () => ((await log()).includes("event=peers.direct_ready hosts=1") ? true : undefined), daemon);
  assert.ok(!(await log()).includes("event=peers.protocol_fallback"), await log());

  // What the Studio writes next reaches the copy without asking.
  await transcript.write(userMessage("one more thing"));
  await append(studio, transcript, 3);
  await waitFor("the copy to follow", 20_000, async () => ((await read()) === piFile(transcript) ? true : undefined), daemon);

  // The index lists the other Mac and its chat, never this Mac's own.
  const index = JSON.parse(await readFile(join(serverDirectory, "peers.json"), "utf8")) as {
    hosts: Array<{ hostId: string }>; sessions: Array<{ hostId: string; sessionId: string }>;
  };
  assert.deepEqual(index.hosts.map((host) => host.hostId), [studioHost.hostId]);
  assert.ok(index.sessions.every((session) => session.hostId !== laptop.hostId));
  assert.ok(index.sessions.some((session) => session.sessionId === transcript.sessionId));
  // Each host's folder says which Mac it is: the Studio's copies, and this Mac's own.
  const described = async (hostId: string) => JSON.parse(await readFile(join(sessions, hostId, "host.json"), "utf8")) as { hostId: string; label: string };
  assert.deepEqual(await described(studioHost.hostId), { hostId: studioHost.hostId, label: "Mac Studio" });
  assert.equal((await described(laptop.hostId)).hostId, laptop.hostId);

  // Archived, the chat stays in the cloud: the copy goes.
  const archived = await studio.call("axo.host.sync", {
    hostId: studioHost.hostId, hostGeneration: studioHost.hostGeneration, round: 2,
    sessions: [transcript.manifestRow(2, { archived: true })],
  });
  assert.ok("result" in archived, JSON.stringify(archived));
  await waitFor("the archived chat's copy to go", 20_000, async () => (existsSync(copy) ? undefined : true), daemon);

  // A pane on it fetches it again, and closing the pane lets it go.
  await localCall(socketPath, "axo.peer.session.open", { hostId: studioHost.hostId, sessionId: transcript.sessionId });
  await waitFor("the copy fetched for the pane", 20_000, async () => ((await read()) === piFile(transcript) ? true : undefined), daemon);
  await localCall(socketPath, "axo.peer.session.close", { hostId: studioHost.hostId, sessionId: transcript.sessionId });
  await waitFor("the copy to go with the pane", 20_000, async () => (existsSync(copy) ? undefined : true), daemon);
});

test("this Mac retains an acknowledged archive before reopen and resumes uploading afterwards", async (t) => {
  const { api, socketPath, daemon } = await startAxod(t);
  const account = await signIn(api);
  await link(api, account, socketPath);

  // A Session with a conversation longer than one batch, uploaded as Pi writes it.
  const created = (await localCall(socketPath, "axo.session.create")) as { id: string; piSessionFile: string };
  const file = created.piSessionFile;
  const transcript = await FakeTranscript.create(created.id);
  for (let turn = 0; turn < 50; turn += 1) await transcript.write(userMessage(`Fix the relay backoff, take ${turn}`), assistantMessage("Done, and tested."));
  const records = transcript.transcript.count;
  assert.ok(records > SYNC.clientRecords);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, piFile(transcript));
  const original = piFile(transcript);
  const cloudCount = async () => {
    const { client, hello } = await connectClient(api, account);
    client.close();
    return hello.sessions.find((session) => session.sessionId === created.id)?.head;
  };
  await waitFor("the upload", 20_000, async () => ((await cloudCount()) === records ? true : undefined), daemon);

  // Wait for the cloud to observe the close, not just the local close RPC.
  await localCall(socketPath, "axo.session.close", { sessionId: created.id });
  await waitFor("cloud acknowledgement of the archived session", 20_000, async () => {
    const { client, hello } = await connectClient(api, account);
    client.close();
    const row = hello.sessions.find((session) => session.sessionId === created.id);
    return row?.metadata?.archived && row.head === records ? true : undefined;
  }, daemon);
  assert.equal(await readFile(file, "utf8"), original, "retained before any reopen can restore it");
  assert.equal(await cloudCount(), records, "the cloud keeps it all");

  // Reopening preserves the transcript.
  const reopened = (await localCall(socketPath, "axo.session.reopen")) as { id: string };
  assert.equal(reopened.id, created.id);
  assert.equal(await readFile(file, "utf8"), original);

  // Open again, it is read and uploaded as before: a new line reaches the cloud.
  await transcript.write(userMessage("one more thing"));
  await writeFile(file, piFile(transcript));
  await waitFor("the next line", 20_000, async () => ((await cloudCount()) === records + 1 ? true : undefined), daemon);
});

test("a Mac follows over protocol 2 while the cloud can't serve it a Mac's HostDO (RFD0032)", async (t) => {
  const entry = fileURLToPath(new URL("./fixtures/without-peer-route.ts", import.meta.url));
  const { api, root, socketPath, daemon, log, setStudio } = await startAxod(t, { entry });
  const account = await signIn(api);
  const studioHost = await pairHost(api, account, "Mac Studio");
  const studio = await connectHost(api, account, studioHost);
  setStudio(studio);
  const transcript = await FakeTranscript.create();
  await transcript.write(userMessage("Fix the relay backoff"));
  const synced = await studio.call("axo.host.sync", { hostId: studioHost.hostId, hostGeneration: studioHost.hostGeneration, round: 1, sessions: [transcript.manifestRow()] });
  assert.ok("result" in synced, JSON.stringify(synced));
  await append(studio, transcript, 1, true);

  await link(api, account, socketPath);
  const copy = join(root, "sessions", studioHost.hostId, `${transcript.sessionId}.jsonl`);
  const read = async () => (existsSync(copy) ? await readFile(copy, "utf8") : undefined);
  // The Studio's HostDO refuses it, so it says so and keeps the copy through the account.
  await waitFor("the fallback to protocol 2", 20_000, async () => ((await log()).includes("event=peers.protocol_fallback") ? true : undefined), daemon);
  await waitFor("the copy over protocol 2", 20_000, async () => ((await read()) === piFile(transcript) ? true : undefined), daemon);
  await transcript.write(userMessage("one more thing"));
  await append(studio, transcript, 2);
  await waitFor("the copy to follow", 20_000, async () => ((await read()) === piFile(transcript) ? true : undefined), daemon);
  assert.ok(!(await log()).includes("event=peers.direct_ready"));
});

test("a Mac's command reaches the Mac it names through that Mac's HostDO, and the answer comes back (RFD0024, RFD0032)", async (t) => {
  const piExecutable = fileURLToPath(new URL("./fake-pi.mjs", import.meta.url));
  const { api, socketPath, daemon, agents, log, setStudio } = await startAxod(t, { piExecutable });
  const account = await signIn(api);
  const studioHost = await pairHost(api, account, "Mac Studio");
  const studio = await connectHost(api, account, studioHost);
  setStudio(studio);
  const transcript = await FakeTranscript.create();
  await transcript.write(userMessage("Fix the relay backoff"));
  const synced = await studio.call("axo.host.sync", { hostId: studioHost.hostId, hostGeneration: studioHost.hostGeneration, round: 1, sessions: [transcript.manifestRow()] });
  assert.ok("result" in synced, JSON.stringify(synced));
  await append(studio, transcript, 1, true);
  await link(api, account, socketPath);
  await waitFor("axod on protocol 3", 20_000, async () => ((await log()).includes("event=peers.direct_ready hosts=1") ? true : undefined), daemon);

  const params = { sessionId: transcript.sessionId, text: "and test it" };
  const command = { hostId: studioHost.hostId, method: "axo.remote.session.prompt", params };
  // What a person at the Studio could type is sent only by the person here (Axo.app) or by the
  // pane showing that Session (RFD0073): not by any other local process, as this test is.
  await assert.rejects(localCall(socketPath, "axo.peer.command", command), /a Session acts only as itself/u);
  // The pane showing the Studio's Session sends it, as pi-axo's remote view does.
  await localCall(socketPath, "axo.peer.session.open", { hostId: studioHost.hostId, sessionId: transcript.sessionId });
  const pane = await agents.socket(transcript.sessionId, "agent", daemon);
  const prompt = localCall(pane, "axo.peer.command", command);
  let forwarded: { id: string; method: string; params: unknown } | undefined;
  while (forwarded?.method !== "axo.remote.session.prompt") forwarded = (await studio.next()) as typeof forwarded;
  assert.deepEqual(forwarded.params, { ...params, target: { hostId: studioHost.hostId, hostGeneration: studioHost.hostGeneration } });
  studio.send({ jsonrpc: "2.0", id: forwarded.id, result: { accepted: true } });
  assert.deepEqual(await prompt, { accepted: true });
});
