import assert from "node:assert/strict";
import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { showWidget } from "../src/widget.js";

const hex = "ab".repeat(32);
const asset = { asset: `sha256:${hex}`, name: "Chart.html", mimeType: "text/html", size: 42 };

test("html and path store the same kind of page, emit webview details and ui:// URI, and do not send a message", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "axo-webview-"));
  await writeFile(join(cwd, "chart.html"), "<p>chart</p>");
  const calls: unknown[] = [];
  const store = async (request: unknown) => { calls.push(request); return asset; };
  const fromHtml = await showWidget(store, "session", cwd, { title: "Chart", alt: "A chart", html: "<p>chart</p>" });
  const fromPath = await showWidget(store, "session", cwd, { title: "Chart", alt: "A chart", path: join(cwd, "chart.html") });
  assert.deepEqual(fromHtml.details, {
    webview: 1,
    asset: `sha256:${hex}`,
    title: "Chart",
    alt: "A chart",
    height: 320,
    size: 42,
  });
  assert.deepEqual(fromPath.details, fromHtml.details);
  assert.ok(fromHtml.content[0].text.includes(`https://axo.leostera.dev/w/${hex}`));
  assert.ok(fromHtml.content[0].text.includes(`ui://axo/widget/${hex}`));
  assert.ok(calls.every(request => (request as { public: boolean }).public === true));
  assert.equal(JSON.stringify(fromHtml).includes("send"), false);
});

test("defaults title/alt/height/public and supports private widgets", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "axo-webview-defaults-"));
  const calls: Array<{ public: boolean; name: string }> = [];
  const store = async (request: { public: boolean; name: string }) => { calls.push(request); return asset; };

  const minimal = await showWidget(store, "session", cwd, { html: "<main>Hi</main>" });
  assert.deepEqual(minimal.details, {
    webview: 1,
    asset: `sha256:${hex}`,
    title: "Widget",
    alt: "Widget",
    height: 320,
    size: 42,
  });
  assert.equal(calls[0]?.public, true);
  assert.equal(calls[0]?.name, "Widget.html");

  const priv = await showWidget(store, "session", cwd, { html: "<main>Private</main>", title: "Secret", height: 480, public: false });
  assert.equal(priv.details.title, "Secret");
  assert.equal(priv.details.alt, "Secret");
  assert.equal(priv.details.height, 480);
  assert.equal(calls[1]?.public, false);
});

test("rejects invalid html, path, height, title, alt, and public inputs", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "axo-webview-invalid-"));
  await writeFile(join(cwd, "chart.html"), "<p>chart</p>");
  const store = async () => asset;

  await assert.rejects(() => showWidget(store, "session", cwd, { title: "Chart", alt: "A chart" }), /Provide html or path/);
  await assert.rejects(() => showWidget(store, "session", cwd, { title: "Chart", alt: "A chart", html: "<p></p>", path: join(cwd, "chart.html") }), /Provide html or path/);
  await assert.rejects(() => showWidget(store, "session", cwd, { html: "   " }), /empty/);
  await assert.rejects(() => showWidget(store, "session", cwd, { html: "<p>\0</p>" }), /NUL/);
  await assert.rejects(() => showWidget(store, "session", cwd, { html: "x".repeat(1024 * 1024 + 1) }), /larger than 1 MiB/);
  await assert.rejects(() => showWidget(store, "session", cwd, { title: "Chart", alt: "A chart", path: "/etc/passwd" }), /inside this Session's folder/);
  const outside = await mkdtemp(join(tmpdir(), "axo-webview-outside-"));
  await writeFile(join(outside, "secret.html"), "<p>secret</p>");
  await symlink(join(outside, "secret.html"), join(cwd, "escape.html"));
  await assert.rejects(() => showWidget(store, "session", cwd, { path: join(cwd, "escape.html") }), /inside this Session's folder/);
  await writeFile(join(cwd, "empty.html"), "");
  await assert.rejects(() => showWidget(store, "session", cwd, { path: join(cwd, "empty.html") }), /at most 8 MiB/);
  await mkdir(join(cwd, "subdir"));
  await assert.rejects(() => showWidget(store, "session", cwd, { path: join(cwd, "subdir") }), /at most 8 MiB/);
  await assert.rejects(() => showWidget(async () => ({ asset: "bad", size: 1 }), "session", cwd, { html: "<p>ok</p>" }), /did not store/);
  await assert.rejects(() => showWidget(store, "session", cwd, { html: "<p>ok</p>", height: 79 }), /height/);
  await assert.rejects(() => showWidget(store, "session", cwd, { html: "<p>ok</p>", height: 2001 }), /height/);
  await assert.rejects(() => showWidget(store, "session", cwd, { html: "<p>ok</p>", title: "   " }), /title/);
  await assert.rejects(() => showWidget(store, "session", cwd, { html: "<p>ok</p>", public: "yes" }), /boolean/);
});
