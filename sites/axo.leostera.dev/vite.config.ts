import react from "@vitejs/plugin-react";
import { cloudflare } from "@cloudflare/vite-plugin";
import { execSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { defineConfig, type Plugin } from "vite";

/** The commit this build is from, shown on the sign-in page: "91ef481", or "91ef481+" with changes. */
function webBuild(): string {
  try {
    const commit = execSync("git rev-parse --short HEAD", { encoding: "utf8" }).trim();
    const dirty = execSync("git status --porcelain -- ../../packages/axo-web-app ../../sites/axo.leostera.dev", { encoding: "utf8" }).trim();
    return dirty ? `${commit}+` : commit;
  } catch {
    return "dev";
  }
}

/**
 * The exact source this build is from, for /api/health and continuous delivery (tools/cd): the
 * full commit, with "+" when anything tracked in the repository differs from it.
 */
function exactBuild(): string {
  try {
    const commit = execSync("git rev-parse HEAD", { encoding: "utf8" }).trim();
    const dirty = execSync("git status --porcelain --untracked-files=no -- ../..", { encoding: "utf8" }).trim();
    return dirty ? `${commit}+` : commit;
  } catch {
    return "dev";
  }
}

const PWA_PRECACHE_URLS = [
  "/",
  "/app",
  "/manifest.webmanifest",
  "/offline.html",
  "/favicon-32.png",
  "/favicon-192.png",
  "/apple-touch-icon.png",
  "/icon-512.png",
  "/icon-maskable-192.png",
  "/icon-maskable-512.png",
] as const;

function renderServiceWorker(version: string, urls: readonly string[]): string {
  const template = readFileSync(resolve(import.meta.dirname, "src/service-worker.js"), "utf8");
  return template
    .replace("__AXO_SW_VERSION__", JSON.stringify(version))
    .replace("__AXO_SW_PRECACHE__", JSON.stringify(urls));
}

/** Generates /sw.js from the build's hashed client assets so the app shell precaches the exact build. */
function pwaServiceWorker(): Plugin {
  return {
    name: "axo-pwa-service-worker",
    apply: "build",
    generateBundle(_options, bundle) {
      const outputs = Object.values(bundle);
      const indexHtml = outputs.find((output) => output.type === "asset" && output.fileName === "index.html");
      // The Worker environment shares this config; only the browser bundle emits the app's SW.
      if (!indexHtml && this.environment?.name !== "client") return;
      const precache = new Set<string>(PWA_PRECACHE_URLS);
      if (indexHtml?.type === "asset" && typeof indexHtml.source === "string") {
        for (const match of indexHtml.source.matchAll(/\/assets\/[A-Za-z0-9._-]+\.(?:js|css)/g)) precache.add(match[0]);
      }
      for (const output of outputs) {
        const fileName = output.fileName;
        if (!fileName.startsWith("assets/")) continue;
        if (!/\.(?:js|css)$/.test(fileName)) continue;
        if (/\.worker-/.test(fileName) || fileName.startsWith("assets/dictation-capture-")) continue;
        precache.add(`/${fileName}`);
      }
      const urls = [...precache].sort();
      const hash = createHash("sha256").update(urls.join("\n")).digest("hex").slice(0, 10);
      const version = `${Date.now()}-${exactBuild().replace(/[^a-zA-Z0-9+._-]/g, "")}-${hash}`;
      this.emitFile({ type: "asset", fileName: "sw.js", source: renderServiceWorker(version, urls) });
    },
  };
}

export default defineConfig(({ command }) => ({
  // `cf types` owns Bazel's read-only generated declaration; only dev may rewrite it.
  plugins: [react(), cloudflare({ types: { generate: command !== "build" } }), pwaServiceWorker()],
  define: { __AXO_WEB_BUILD__: JSON.stringify(webBuild()), __AXO_BUILD__: JSON.stringify(exactBuild()) },
  build: {
    target: "es2022",
  },
  // Workers load outside Vite's initial dependency scan. Prebundle them so Talk doesn't reload the app in dev.
  optimizeDeps: {
    include: [
      "@axo/web-app > @noble/hashes/sha2.js",
      "@axo/web-app > @noble/hashes/utils.js",
      "@axo/web-app > onnxruntime-web",
      "@axo/web-app > parakeet.js/parakeet",
    ],
  },
  server: {
    host: "127.0.0.1",
    port: Number(process.env.PORT ?? 5173),
    strictPort: true,
    // The wordmark's font is shared with the apps, in the repository's assets/.
    fs: { allow: ["../.."] },
  },
}));
