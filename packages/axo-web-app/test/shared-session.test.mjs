import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { startApp, startCloud } from "./fake-cloud.mjs";
import { createServer as createNetServer } from "node:net";
import { once } from "node:events";
import { realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { test } from "node:test";
import react from "@vitejs/plugin-react";
import { chromium } from "playwright-core";
import { createServer as createViteServer } from "vite";

const siteRoot = resolve(import.meta.dirname, "../../../sites/axo.leostera.dev");
const chromePath = process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const shareId = "AbCdEfGhIjKlMnOpQrStUv";

// What `/axo-share` publishes (packages/pi-axo/src/share.ts), already redacted.
const bash = (id, command, output, status = "completed") => ({
  id, role: "tool", text: "", timestamp: 1_760_616_100_000, images: [],
  tool: { callId: id, name: "bash", kind: "shell", subtitle: null, command, status, output, outputTruncated: false },
});
const narrowTable = "| Item | Value |\n| --- | --- |\n| Long ID | " + "a".repeat(150) + " |";
const wideRow = "| " + Array.from({ length: 16 }, (_, index) => `Column ${index + 1}`).join(" | ") + " |";
const wideTable = wideRow + "\n| " + Array(16).fill("---").join(" | ") + " |\n" + wideRow;
const snapshot = {
  version: 1,
  title: "axo: share sessions",
  emoji: "🔗",
  model: { provider: "anthropic", id: "claude-opus-4-5", name: "Claude Opus 4.5" },
  publishedAt: "2026-10-16T12:00:00.000Z",
  messages: [
    { id: "u1", role: "user", text: "Publish this with token [redacted:api-key]. What is $a^2$?", timestamp: 1_760_616_000_000, tool: null, images: [] },
    { id: "a1#0", role: "tool", text: "", timestamp: 1_760_616_000_000, images: [], tool: { callId: "t0", name: "axo_set_title", kind: "generic", subtitle: null, command: null, status: "completed", output: "Session named 🔗 axo: share sessions.", outputTruncated: false } },
    bash("a1#1", "ls ~/axo", "README.md"),
    { id: "a1#2", role: "assistant", text: "Done. **Redacted** before upload.\n\n```ts\nconst answer: number = 42; // the answer\n```", timestamp: 1_760_616_300_000, tool: null, images: [] },
    bash("a2#0", "seq 1 100", Array.from({ length: 100 }, (_, n) => `line ${n + 1}`).join("\n")),
    bash("a2#1", "false", "", "failed"),
    bash("a2#2", "true", ""),
    bash("a2#3", "echo [redacted:local-filesystem-path]", "ok"),
    { id: "a3#0", role: "assistant", text: ["All four ran.", narrowTable, wideTable, String.raw`\[
\frac{1}{2} + ${"x+".repeat(70)}y
\]`].join("\n\n"), timestamp: 1_760_616_600_000, tool: null, images: [] },
  ],
};

test("a logged-out reader sees recorded reasoning and share-owned images in transcript order", { timeout: 60_000 }, async t => {
  // A 1024 × 8 blue strip: wider than a phone, narrow enough to leave the next turn visible.
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAABAAAAAAICAIAAADoYxqqAAAAR0lEQVR4nO3XQQ0AIBDAsNOMLEyCC3isSQXsu1n7AAAAEfO9AAAAeMYAAABAiAEAAIAQAwAAACEGAAAAQgwAAACEGAAAAAi5199j7jacW2IAAAAASUVORK5CYII=", "base64");
  const hex = createHash("sha256").update(png).digest("hex");
  const ref = name => ({ asset: `sha256:${hex}`, mimeType: "image/png", size: png.length, name });
  const snapshotPath = `/api/public-sessions/${shareId}`;
  const imagePath = `${snapshotPath}/images/${hex}`;
  const heicHash = "e".repeat(64), heicPath = `${snapshotPath}/images/${heicHash}`;
  const imageOnly = { id: "u", role: "user", text: "", images: [ref("before.png")], tool: null, timestamp: null };
  const reasoning = { id: "a1", role: "thinking", text: "Compare **corners** near [redacted:example].", images: [], tool: null, timestamp: null };
  const result = { ...bash("t", "inspect", ""), images: [ref("detail.png")] };
  const reply = { id: "a2", role: "assistant", text: "The result", tool: null, timestamp: null, images: [
    ref("after.png"), { name: "source.heic", mimeType: "image/heic", asset: `sha256:${heicHash}`, size: 4 },
  ] };
  let revoked = false;
  let current = { ...snapshot, redaction: "redacted", messages: [imageOnly, reasoning, result, reply] };
  const app = await startApp(await startCloud(new Map(), []));
  try {
    const page = await app.browser.newPage();
    const unexpected = [];
    // No sign-in and no private asset fixture: every image must come from this share.
    await page.route("**/api/**", route => {
      const path = new URL(route.request().url()).pathname;
      if (path === snapshotPath) return route.fulfill({ json: current });
      if (path === imagePath) return route.fulfill(revoked ? { status: 404 } : { contentType: "image/png", body: png });
      if (path === heicPath) return route.fulfill({ contentType: "image/heic", body: Buffer.alloc(4) });
      unexpected.push(path);
      return route.abort();
    });

    for (const [width, scheme] of [[390,"dark"], [1280,"light"]]) {
      current.redaction = scheme === "dark" ? "redacted" : "none";
      await page.emulateMedia({ colorScheme: scheme });
      await page.setViewportSize({ width, height: 820 });
      await page.goto(`${app.appUrl}/s/${shareId}/images`);
      await page.getByText(/Image pixels are unchanged/).waitFor();
      assert.match(await page.locator(".share-note").textContent(),
        current.redaction === "redacted" ? /recorded reasoning were redacted/ : /Published without redaction/);
      const turns = page.locator(".share-transcript > *");
      assert.deepEqual(await turns.evaluateAll(nodes => nodes.map(node => node.tagName)), ["ARTICLE", "DETAILS", "DIV", "ARTICLE"]);
      await turns.nth(1).locator("summary").click();
      await turns.nth(1).getByText("corners", { exact: true }).waitFor();
      if (current.redaction === "none") assert.match(await turns.nth(1).textContent(), /\[redacted:example\]/);
      else assert.equal(await turns.nth(1).locator(".redacted").getAttribute("title"), "Redacted before sharing: example");
      await turns.nth(1).locator("summary").click();
      assert.ok(!(await turns.nth(1).getByText("corners", { exact: true }).isVisible()));
      assert.equal(await page.locator(".share-user-text").count(), 0, "an image-only user has no empty bubble");
      for (const [at, name] of [[0,"before.png"], [2,"detail.png"], [3,"after.png"]]) {
        const image = turns.nth(at).getByRole("img", { name, exact: true });
        await image.scrollIntoViewIfNeeded();
        assert.equal(await image.getAttribute("src"), imagePath);
        assert.equal(await image.evaluate(async img => { await img.decode(); return img.naturalWidth; }), 1024);
        assert.ok((await image.boundingBox()).width <= width);
      }
      const fallback = page.getByRole("link", { name: "Download source.heic" });
      await fallback.waitFor();
      assert.equal(await fallback.getAttribute("href"), heicPath);
      assert.equal(await fallback.getAttribute("download"), "source.heic");
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    }

    await t.test("a split word and its Markdown survive the reasoning wire boundary in one fold", async () => {
      const saved = current;
      const prefix = "a".repeat(39_995);
      current = { ...snapshot, redaction: "none", messages: [
        { ...reasoning, id: "entry#0", text: prefix + " **co" },
        { ...reasoning, id: "thinking-part-1", text: "rners**", images: [ref("reasoning.png")] },
        { ...reasoning, id: "entry#1", text: "Separate observation" },
        result,
      ] };
      await page.reload();
      await page.getByText(/Image pixels are unchanged/).waitFor();
      const folds = page.locator("details.share-reasoning");
      assert.equal(await folds.count(), 2, "distinct original reasoning blocks within the same entry stay separate");
      await page.getByRole("button", { name: "Expand all" }).click();
      assert.equal(await page.locator(".share-transcript details:not([open])").count(), 0);
      const content = folds.first().locator(".markdown");
      assert.equal(await content.textContent(), prefix + " corners");
      assert.equal(await content.locator("strong").textContent(), "corners");
      await folds.first().getByRole("img", { name: "reasoning.png" }).waitFor();
      await page.keyboard.press("e");
      assert.equal(await page.locator(".share-transcript details[open]").count(), 0);
      current = saved;
    });

    revoked = true;
    await page.reload();
    await page.getByRole("link", { name: "Download before.png" }).waitFor();
    assert.equal(await page.locator("img[src^='/api/v1/account/']").count(), 0);

    for (const bad of [{ ...ref("x.png"), url: "https://example.invalid/image" }, { ...ref("x.svg"), mimeType: "image/svg+xml" },
      { ...ref("x.html"), mimeType: "text/html" }, { ...ref("x.png"), asset: "https://example.invalid/image" }]) {
      current = { ...snapshot, messages: [{ ...imageOnly, images: [bad] }] };
      await page.reload();
      await page.getByRole("heading", { name: "This shared session isn’t available" }).waitFor();
      assert.equal(await page.locator(".share-transcript img").count(), 0);
    }
    current = { ...snapshot, messages: [{ ...reasoning, signature: "opaque-provider-metadata" }] };
    await page.reload();
    await page.getByRole("heading", { name: "This shared session isn’t available" }).waitFor();
    assert.deepEqual(unexpected, []);
  } finally {
    await app.close();
  }
});

// The two tiny originals are a moving square (H.264) and a QuickTime Animation clip (qtrle,
// not decodable by Chrome). Neither the viewer nor the test needs a transcoder.
async function videoFixture(name, mimeType) {
  const body = await readFile(resolve(import.meta.dirname, "fixtures", name));
  const hash = createHash("sha256").update(body).digest("hex");
  const path = `/api/public-sessions/${shareId}/videos/${hash}`;
  return { body, path, ref: { asset: `sha256:${hash}`, name, mimeType, size: body.length } };
}

function serveVideo(request, response, { body, ref }) {
  const headers = { "Accept-Ranges": "bytes", "Content-Type": ref.mimeType, "Cache-Control": "no-store" };
  const range = request.headers.range;
  if (!range) return response.writeHead(200, { ...headers, "Content-Length": body.length }).end(body);

  const match = /^bytes=(\d*)-(\d*)$/.exec(range);
  const invalid = () => response.writeHead(416, { ...headers, "Content-Range": `bytes */${body.length}` }).end();
  if (!match || (!match[1] && !match[2])) return invalid();
  const start = match[1] ? Number(match[1]) : Math.max(0, body.length - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(Number(match[2]), body.length - 1) : body.length - 1;
  if (start > end) return invalid();
  response.writeHead(206, { ...headers, "Content-Length": end - start + 1, "Content-Range": `bytes ${start}-${end}/${body.length}` });
  response.end(body.subarray(start, end + 1));
}

async function verifyMotion(player) {
  const sample = await player.evaluate(async video => {
    const canvas = document.createElement("canvas");
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    const context = canvas.getContext("2d", { willReadFrequently: true });
    function squarePosition() {
      context.drawImage(video, 0, 0);
      const scan = context.getImageData(0, 135, canvas.width, 1).data;
      for (let x = 0; x < canvas.width; x++) if (scan[x * 4] > 170) return x;
      return -1;
    }
    // HAVE_CURRENT_DATA can precede the first drawable frame. Sample the paused clip on
    // paint ticks until the fixture's square is visible, before advancing its clock.
    let first = squarePosition();
    while (first < 0) {
      await new Promise(requestAnimationFrame);
      first = squarePosition();
    }
    await video.play();
    await new Promise(resolve => {
      function onFrame(_now, frame) {
        if (frame.mediaTime >= 0.3) { video.pause(); resolve(); }
        else video.requestVideoFrameCallback(onFrame);
      }
      video.requestVideoFrameCallback(onFrame);
    });
    const playing = squarePosition();
    const sought = new Promise(done => video.addEventListener("seeked", done, { once: true }));
    video.currentTime = 2.5;
    await sought;
    return { first, playing, afterSeek: squarePosition(), time: video.currentTime };
  });
  assert.ok(sample.first >= 0 && sample.playing > sample.first && sample.afterSeek > sample.playing && sample.afterSeek > 320, JSON.stringify(sample));
  assert.equal(sample.time, 2.5);
}

test("a logged-out reader plays and seeks the original shared video, or downloads it", { timeout: 90_000 }, async t => {
  const clip = await videoFixture("motion.mp4", "video/mp4");
  const animation = await videoFixture("animation.mov", "video/quicktime");
  const message = (id, role, text, videos) => ({ id, role, text, videos, images: [], tool: null, timestamp: null });
  const longName = "continuous-motion-".repeat(4) + "preview.mp4";
  const user = message("u", "user", "", [{ ...clip.ref, name: longName }]);
  let current = { ...snapshot, title: "Motion study", emoji: "🎞️", redaction: "redacted", messages: [
    user, message("a", "thinking", "Check the ", []), message("thinking-part-1", "thinking", "last frame.", [clip.ref]),
    { ...bash("t", "render preview", ""), videos: [clip.ref] },
    message("a2", "assistant", "The original animation.", [animation.ref]),
  ] };
  const unexpected = [], ranges = [];
  let revoked = false, animationRequests = 0;
  const { port, browser, vite } = await startPublicApp((req, res) => {
    if (req.url === `/api/public-sessions/${shareId}`) return res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(current));
    if (req.url === animation.path) {
      animationRequests++;
      return serveVideo(req, res, animation);
    }
    if (req.url === clip.path) {
      if (revoked) return res.writeHead(404).end();
      ranges.push(req.headers.range);
      return serveVideo(req, res, clip);
    }
    unexpected.push(req.url);
    res.writeHead(404).end();
  });
  t.after(async () => { await browser.close(); await vite.close(); });
  const page = await browser.newPage({ acceptDownloads: true });
  await page.route("https://**/*", route => { unexpected.push(route.request().url()); return route.abort(); });
  await page.goto(`http://127.0.0.1:${port}/s/${shareId}/motion-study`);
  const player = page.locator(".share-user video");
  await page.waitForFunction(() => document.querySelector(".share-user video")?.readyState >= 2);
  assert.deepEqual(await player.evaluate(v => [v.controls, v.playsInline, v.preload, v.autoplay, v.paused, v.videoWidth, v.duration]),
    [true, true, "metadata", false, true, 480, 3]);
  assert.equal(await player.getAttribute("aria-label"), longName);
  assert.equal(await player.getAttribute("src"), clip.path);
  assert.equal(await page.locator(".share-user-text").count(), 0);
  assert.equal(await page.locator(".share-tool-meta").textContent(), "1 video");
  assert.equal(await page.locator(".share-steps-list a[download]").getAttribute("href"), clip.path);
  assert.match(await page.locator(".share-note").textContent(), /were redacted.*Video frames, audio, and metadata are unchanged/);
  await verifyMotion(player);
  assert.ok(ranges.some(range => range?.startsWith("bytes=")), "the media element reads the share using Range");

  const fold = page.locator(".share-reasoning");
  assert.equal(await fold.locator("video").isVisible(), false);
  await page.keyboard.press("e");
  await fold.locator(".share-video").scrollIntoViewIfNeeded();
  await fold.locator("video").waitFor();
  assert.match(await fold.textContent(), /Check the last frame/);
  await page.keyboard.press("e");

  await page.evaluate(() => window.scrollTo(0, 0));
  const link = page.getByRole("link", { name: `Download ${longName}` });
  assert.equal(await link.getAttribute("href"), clip.path);
  assert.equal(await link.getAttribute("download"), longName);
  for (const width of [320, 768, 1440]) {
    await page.setViewportSize({ width, height: 820 });
    for (const colorScheme of ["light", "dark"]) {
      await page.emulateMedia({ colorScheme });
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      assert.ok((await player.boundingBox()).width <= width);
      if (process.env.AXO_WEB_SHOTS) await page.screenshot({ path: resolve(process.env.AXO_WEB_SHOTS, `shared-video-${width}-${colorScheme}.png`) });
    }
  }

  const reply = page.locator(".share-assistant");
  await reply.scrollIntoViewIfNeeded();
  await reply.getByRole("status").waitFor();
  const download = page.waitForEvent("download");
  await reply.getByRole("link", { name: "Download animation.mov" }).click();
  const file = await download;
  assert.equal(file.suggestedFilename(), "animation.mov");
  assert.deepEqual(await readFile(await file.path()), animation.body);

  revoked = true;
  await page.reload();
  await page.locator(".share-user").scrollIntoViewIfNeeded();
  await page.locator(".share-user").getByRole("status").waitFor();
  assert.equal(await link.getAttribute("href"), clip.path, "a revoked clip never falls back to private storage");
  // Media limits count distinct assets, not occurrences. The last attachment in a large
  // transcript must not open a request until the reader actually reaches it.
  revoked = false;
  const previousRequests = animationRequests;
  current = { ...current, messages: [
    ...Array.from({ length: 1000 }, (_, i) => ({ ...user, id: `u-${i}` })),
    message("tail", "assistant", "Last clip", [animation.ref]),
  ] };
  await page.goto(`http://127.0.0.1:${port}/s/${shareId}/long-transcript`);
  await page.waitForFunction(() => document.querySelector(".share-user video")?.readyState >= 2);
  assert.ok(await page.locator(".share-video-load").count() > 990, "offscreen occurrences allocate no players");
  assert.equal(animationRequests, previousRequests, "the offscreen original was not fetched");
  assert.equal(await reply.getByRole("link", { name: "Download animation.mov" }).getAttribute("href"), animation.path);
  await reply.scrollIntoViewIfNeeded();
  await reply.getByRole("status").waitFor();
  assert.ok(animationRequests > previousRequests);

  current = { ...current, messages: [{ ...user, videos: [{ ...clip.ref, url: "https://example.invalid/video.mp4" }] }] };
  await page.reload();
  await page.getByRole("heading", { name: "This shared session isn’t available" }).waitFor();
  assert.deepEqual(unexpected, []);
});

async function freePort() {
  const server = createNetServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  await new Promise((done, fail) => server.close(error => error ? fail(error) : done()));
  return port;
}

async function startPublicApp(serveApi) {
  const port = await freePort();
  const vite = await createViteServer({
    configFile: false,
    root: siteRoot,
    define: { __AXO_WEB_BUILD__: JSON.stringify("test") },
    plugins: [react(), {
      name: "public-sessions-fixture",
      configureServer(server) {
        server.middlewares.use((request, response, next) => {
          if (!request.url?.startsWith("/api/")) return next();
          serveApi(request, response);
        });
      },
    }],
    // The web app from its sources, as a workspace link gives it, even where it is an installed
    // package (Bazel's node_modules): Vite only converts the CommonJS imports of sources.
    resolve: { dedupe: ["react", "react-dom"], alias: { "@axo/web-app": resolve(import.meta.dirname, "../src/main.tsx") } },
    server: { host: "127.0.0.1", port, strictPort: true, fs: { allow: [resolve(siteRoot, "../.."), resolve(realpathSync(resolve(siteRoot, "index.html")), "../../..")] } },
    logLevel: "error",
  });
  await vite.listen();
  const browser = await chromium.launch({ executablePath: chromePath, headless: true, ignoreDefaultArgs: ["--hide-scrollbars"], args: ["--no-sandbox"] });
  return { port, vite, browser };
}

test("a shared session renders read-only from its published snapshot", { timeout: 120_000 }, async () => {
  const requests = [];
  const { port, vite, browser } = await startPublicApp((request, response) => {
    requests.push(request.url);
    if (request.url === `/api/public-sessions/${shareId}`) return response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(snapshot));
    response.writeHead(404).end("Not found");
  });
  try {
    const page = await browser.newPage({ viewport: { width: 1000, height: 800 } });
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));

    await page.goto(`http://127.0.0.1:${port}/s/${shareId}/axo-share-sessions`);
    await page.getByRole("heading", { name: "axo: share sessions" }).waitFor();
    assert.equal(await page.title(), "🔗 axo: share sessions · Axo");
    assert.match(await page.locator(".share-facts").textContent(), /Claude Opus 4\.5 · 5 tool calls · 10 min/);
    assert.equal(await page.locator(".textarea, textarea").count(), 0, "a shared session has no message box");

    // Redactions read as markers; their kind is in the tooltip.
    assert.equal(await page.locator(".share-user .redacted").getAttribute("title"), "Redacted before sharing: api key");
    assert.equal(await page.locator(".share-assistant strong").first().textContent(), "Redacted");
    // Code is coloured, and copied as it was written.
    assert.equal(await page.locator(".md-code .tok-keyword").first().textContent(), "const");
    assert.equal(await page.locator(".md-code code").textContent(), "const answer: number = 42; // the answer");
    // The title tool is the header, not a step.
    assert.equal(await page.getByText("axo_set_title").count(), 0);

    // Ordinary tables wrap even long unbroken values. Wide tables scroll within their own frame.
    await page.setViewportSize({ width: 390, height: 800 });
    const tables = page.getByRole("region", { name: "Table", exact: true });
    await page.locator(".share-user math msup").waitFor({ state: "attached" });
    const equation = page.getByRole("region", { name: "Equation", exact: true });
    await equation.locator("math mfrac").waitFor({ state: "attached" });
    await page.evaluate(() => document.fonts.ready);
    assert.ok(await equation.evaluate(el => el.scrollWidth > el.clientWidth), "a wide equation scrolls within its frame");
    assert.equal(await tables.count(), 2);
    assert.equal(await tables.first().evaluate(el => el.scrollWidth <= el.clientWidth), true);
    const wide = tables.last();
    assert.equal(await wide.evaluate(el => el.scrollWidth > el.clientWidth), true);
    assert.equal(await wide.evaluate(el => el.offsetHeight - el.clientHeight), 8, "the scroll bar takes up visible space");
    await wide.focus();
    await page.keyboard.press("ArrowRight");
    await page.waitForFunction(() => document.activeElement?.scrollLeft > 0);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), "the page itself does not scroll sideways");
    await page.setViewportSize({ width: 1000, height: 800 });

    // One call: a quiet line, folded, with its output a click away.
    const first = page.locator("details.share-tool").first();
    assert.equal(await first.evaluate(details => details.open), false);
    assert.ok(await page.getByText("$ ls ~/axo").first().isVisible());
    await first.locator("summary").click();
    assert.equal(await first.locator(".share-output").textContent(), "README.md");

    // Four calls in a row fold into one line; long output shows its start, then all of it.
    const steps = page.locator("details.share-steps");
    assert.match(await steps.locator(":scope > summary").textContent(), /4 tool calls.*bash ×4.*1 failed/);
    assert.equal(await steps.evaluate(details => details.open), false);
    await steps.locator(":scope > summary").click();
    const long = steps.locator("details.share-tool").first();
    await long.locator("summary").click();
    assert.equal((await long.locator(".share-output").textContent()).split("\n").length, 20);
    await long.getByRole("button", { name: "Show all 100 lines" }).click();
    assert.equal((await long.locator(".share-output").textContent()).split("\n").length, 100);

    // `e` opens or closes every call at once.
    await page.keyboard.press("e");
    assert.equal(await page.locator("details.share-tool:not([open])").count(), 0);
    await page.keyboard.press("e");
    assert.equal(await page.locator("details.share-tool[open]").count(), 0);

    assert.equal(await page.locator("a[download]").first().getAttribute("href"), `/s/${shareId}/axo-share-sessions.jsonl`);
    if (process.env.AXO_WEB_SHOTS) await page.screenshot({ path: resolve(process.env.AXO_WEB_SHOTS, "shared-session.png"), fullPage: true });

    // A snapshot inlined into the page, as the Worker serves it, draws without asking the API.
    const before = requests.length;
    await page.route(`**/s/${shareId}/inlined`, async route => {
      const html = await (await route.fetch()).text();
      const inline = JSON.stringify({ shareId, snapshot: { ...snapshot, title: "inlined title" } }).replace(/</g, "\\u003c");
      await route.fulfill({ contentType: "text/html", body: html.replace("</head>", `<script id="axo-share-snapshot" type="application/json">${inline}</script></head>`) });
    });
    await page.goto(`http://127.0.0.1:${port}/s/${shareId}/inlined`);
    await page.getByRole("heading", { name: "inlined title" }).waitFor();
    assert.equal(requests.length, before, "an inlined snapshot needs no request");

    await page.goto(`http://127.0.0.1:${port}/s/AAAAAAAAAAAAAAAAAAAAAA/missing`);
    await page.getByRole("heading", { name: "This shared session isn’t available" }).waitFor();

    assert.deepEqual([...new Set(requests)], [`/api/public-sessions/${shareId}`, "/api/public-sessions/AAAAAAAAAAAAAAAAAAAAAA"],
      "the viewer reads only the public snapshot, never account or session APIs");
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    await vite.close();
  }
});
