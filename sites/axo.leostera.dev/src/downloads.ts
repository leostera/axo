import { LATEST_RELEASE_KEY, parseRelease, type Release } from "./releases.ts";

export type DownloadPlatform = "macos" | "linux" | "windows";
export type DownloadArch = "arm64" | "x86_64" | "universal";
export type HostDownload = Readonly<{
  platform: DownloadPlatform;
  arch: DownloadArch;
  target: string;
  filename: string;
  url: string;
  format: "zip" | "tar.gz";
  sha256: string | null;
  size: number | null;
}>;

const PLATFORM_ORDER: Record<DownloadPlatform, number> = { macos: 0, linux: 1, windows: 2 };
const ARCH_ORDER: Record<DownloadArch, number> = { arm64: 0, x86_64: 1, universal: 2 };

/** Classifies a target triplet into a download platform/architecture, or null when unknown. */
export function classifyTarget(target: string): { platform: DownloadPlatform; arch: DownloadArch } | null {
  const parts = target.split("-");
  const arch = parts[0];
  const normalizedArch: DownloadArch | null =
    arch === "aarch64" ? "arm64" : arch === "x86_64" ? "x86_64" : arch === "universal" ? "universal" : null;
  if (!normalizedArch) return null;
  if (parts.includes("darwin") || parts[1] === "apple") return { platform: "macos", arch: normalizedArch };
  if (parts.includes("linux")) return { platform: "linux", arch: normalizedArch };
  if (parts.includes("windows")) return { platform: "windows", arch: normalizedArch };
  return null;
}

/** Every advertised release artifact, ordered Mac, Linux, Windows, then architecture. */
export function hostDownloads(release: Release): HostDownload[] {
  const downloads: HostDownload[] = [];
  for (const [target, filename] of Object.entries(release.artifacts)) {
    const classified = classifyTarget(target);
    if (!classified) continue;
    const integrity = release.integrity?.[target];
    downloads.push({
      ...classified,
      target,
      filename,
      url: `/cdn/${filename}`,
      format: filename.endsWith(".tar.gz") ? "tar.gz" : "zip",
      sha256: integrity?.sha256 ?? null,
      size: integrity?.size ?? null,
    });
  }
  return downloads.sort((a, b) =>
    PLATFORM_ORDER[a.platform] - PLATFORM_ORDER[b.platform]
    || ARCH_ORDER[a.arch] - ARCH_ORDER[b.arch]
    || a.target.localeCompare(b.target));
}

async function latest(bucket: R2Bucket): Promise<Release | null> {
  const object = await bucket.get(LATEST_RELEASE_KEY);
  if (!object) return null;
  if (object.size > 65536) throw new Error("oversized release pointer");
  return parseRelease(JSON.parse(await object.text()));
}

const noStore = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { ...noStore, "Content-Type": "application/json; charset=utf-8" } });
}

/** Public download directory for every advertised host platform (RFD0048/RFD0075). */
export async function downloadsResponse(request: Request, bucket: R2Bucket): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response(JSON.stringify({ error: "Method not allowed" }), {
      status: 405,
      headers: { ...noStore, Allow: "GET, HEAD", "Content-Type": "application/json; charset=utf-8" },
    });
  }
  try {
    const release = await latest(bucket);
    if (!release) return json({ error: "No release published" }, 404);
    const body = {
      version: release.version,
      build: release.build,
      axodBuild: release.axodBuild,
      commit: release.commit,
      downloads: hostDownloads(release),
    };
    return new Response(request.method === "HEAD" ? null : JSON.stringify(body), {
      headers: { ...noStore, "Content-Type": "application/json; charset=utf-8" },
    });
  } catch {
    return new Response(JSON.stringify({ error: "Invalid release manifest" }), {
      status: 503,
      headers: { ...noStore, "Content-Type": "application/json; charset=utf-8" },
    });
  }
}

