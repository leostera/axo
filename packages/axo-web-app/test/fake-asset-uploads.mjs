import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";

const partBytes = 32 * 1024 ** 2;

/** Loopback upload fixture. Keep parts on disk so digest checks don't buffer an entire video. */
export function fakeAssetUploads() {
  const calls = [];
  const assets = new Map();
  const reservations = new Map();
  const completedIds = new Map();
  let folder, failPart, corruptNext = false;
  async function handle(req, res, hex, route) {
    calls.push(`${req.method} ${route || "asset"}`);
    const send = (status, data) => { res.statusCode = status; res.end(JSON.stringify(data)); };
    const reject = (status, code) => send(status, { code, error: code });
    const metadata = size => ({ asset: `sha256:${hex}`, size, name: decodeURIComponent(req.headers["x-axo-asset-name"]), mimeType: req.headers["content-type"], version: 1, createdAt: new Date().toISOString() });
    if (!route && req.method === "PUT") {
      const hash = createHash("sha256");
      let size = 0;
      for await (const chunk of req) { hash.update(chunk); size += chunk.length; }
      if (size > 100 * 1024 ** 2) return reject(413, "tooLarge");
      if (hex !== hash.digest("hex")) return reject(400, "mismatch");
      assets.set(hex, metadata(size));
      return send(201, assets.get(hex));
    }
    if (route === "uploads" && req.method === "POST") {
      let body = "";
      for await (const chunk of req) body += chunk;
      const { size } = JSON.parse(body);
      if (assets.has(hex)) return send(200, assets.get(hex));
      if (reservations.has(hex)) return reject(409, "busy");
      if (!Number.isInteger(size) || size < 1 || size > 5 * 1024 ** 3) return reject(413, "tooLarge");
      folder ??= await mkdtemp(join(tmpdir(), "axo-upload-test-"));
      const plan = { uploadId: randomUUID(), partBytes, parts: Math.ceil(size / partBytes) };
      reservations.set(hex, { plan, asset: metadata(size), files: new Map() });
      return send(201, plan);
    }
    const [, id, action, number] = route.split("/");
    if (action === "complete" && req.method === "POST" && completedIds.get(hex) === id) return send(200, assets.get(hex));
    const upload = reservations.get(hex);
    if (!upload || upload.plan.uploadId !== id) return reject(404, "notFound");
    const { plan, asset, files } = upload;
    if (!action && req.method === "GET") return send(200, { ...plan, size: asset.size, received: [...files.keys()].sort((a, b) => a - b) });
    if (!action && req.method === "DELETE") { reservations.delete(hex); return send(204); }
    if (action === "parts" && req.method === "PUT") {
      const part = Number(number);
      if (!Number.isInteger(part) || part < 1 || part > plan.parts) return reject(400, "invalid");
      const path = join(folder, `${id}-${part}`);
      await pipeline(req, createWriteStream(path));
      if ((await stat(path)).size !== Math.min(partBytes, asset.size - (part - 1) * partBytes)) return reject(400, "invalid");
      files.set(part, path);
      if (part === failPart) { failPart = null; return reject(503, "Upload interrupted."); }
      return send(200, { part });
    }
    if (action === "complete" && req.method === "POST") {
      if (files.size !== plan.parts) return reject(409, "missing");
      const hash = createHash("sha256");
      for (let i = 1; i <= plan.parts; i++) for await (const chunk of createReadStream(files.get(i))) hash.update(chunk);
      if (corruptNext) { corruptNext = false; hash.update("corrupt"); }
      if (hex !== hash.digest("hex")) { reservations.delete(hex); return reject(400, "mismatch"); }
      assets.set(hex, asset);
      reservations.delete(hex);
      completedIds.set(hex, id);
      return send(201, asset);
    }
    return reject(404, "notFound");
  }
  return {
    handle, calls,
    failPartOnce(n) { failPart = n; },
    corruptOnce() { corruptNext = true; },
    async close() { if (folder) await rm(folder, { force: true, recursive: true }); },
  };
}
