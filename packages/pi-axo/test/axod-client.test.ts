import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { callAxod } from "../src/axod-client.js";

test("the RPC client refuses Pi bridge records and uncorrelated replies", async t => {
  const directory = await mkdtemp(join(tmpdir(), "axo-rpc-"));
  const path = join(directory, "rpc.sock");
  let answer: unknown;
  const server = createServer(socket => {
    socket.once("data", () => socket.end(`${JSON.stringify(answer)}\n`));
  });
  server.listen(path);
  await once(server, "listening");
  t.after(async () => {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await rm(directory, { recursive: true });
  });
  for (const invalid of [
    { type: "protocolError", message: "bridge authentication failed" },
    { jsonrpc: "2.0", id: 2, result: {} },
    { jsonrpc: "2.0", id: 1 },
    { jsonrpc: "2.0", id: 1, result: {}, error: {} },
    null,
  ]) {
    answer = invalid;
    await assert.rejects(callAxod(path, "axo.session.webview.store", {}, 1000), /malformed JSON-RPC reply/);
  }
  answer = { jsonrpc: "2.0", id: 1, result: null };
  assert.equal(await callAxod(path, "axo.session.webview.store", {}, 1000), null);
});
