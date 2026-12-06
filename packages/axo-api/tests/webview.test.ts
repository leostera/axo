import assert from "node:assert/strict";
import test from "node:test";
import { parseWebviewRoute, webviewRoute } from "../src/webview.ts";

const asset = `sha256:${"ab".repeat(32)}`;

test("agent page routes survive URL path normalization without becoming chat routes", () => {
  assert.equal(webviewRoute(asset), `/w/${"ab".repeat(32)}`);
  for (const path of [`/w/${asset}`, webviewRoute(asset)!, `/w/${encodeURIComponent(asset)}`, `/w/${encodeURIComponent(asset).replace("%3A", "%3a")}`]) {
    assert.equal(parseWebviewRoute(path), asset);
    assert.equal(parseWebviewRoute(`${path}/`), asset);
  }
  for (const path of ["/w/%", `/w/${asset}/extra`, `/w/${encodeURIComponent(asset + "/extra")}`, `/w/${encodeURIComponent(encodeURIComponent(asset))}`, `/app/${asset}`]) {
    assert.equal(parseWebviewRoute(path), null);
  }
});
