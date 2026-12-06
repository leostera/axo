import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { showWebview } from "../src/webview.ts";

const asset = { asset: "sha256:" + "ab".repeat(32), name: "Chart.html", mimeType: "text/html", size: 42 };

test("html and path store the same kind of page and do not send a message", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "axo-webview-"));
  await writeFile(join(cwd, "chart.html"), "<p>chart</p>");
  const calls: unknown[] = [];
  const store = async (request: unknown) => { calls.push(request); return asset; };
  const fromHtml = await showWebview(store, "session", cwd, { title: "Chart", alt: "A chart", html: "<p>chart</p>" });
  const fromPath = await showWebview(store, "session", cwd, { title: "Chart", alt: "A chart", path: join(cwd, "chart.html") });
  assert.equal(fromHtml.details.webview, 1);
  assert.equal(fromPath.details.asset, fromHtml.details.asset);
  assert.equal(fromHtml.content[0].text.includes("https://axo.leostera.dev/w/"), true);
  assert.equal(JSON.stringify(fromHtml).includes("send"), false);
  await assert.rejects(() => showWebview(store, "session", cwd, { title: "Chart", alt: "A chart" }));
  await assert.rejects(() => showWebview(store, "session", cwd, { title: "Chart", alt: "A chart", html: "<p></p>", path: join(cwd, "chart.html") }));
  await assert.rejects(() => showWebview(store, "session", cwd, { title: "Chart", alt: "A chart", path: "/etc/passwd" }));
});
