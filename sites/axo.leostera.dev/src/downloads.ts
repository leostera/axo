import { LATEST_RELEASE_KEY, parseRelease, type Release } from "./releases.ts";

export type DownloadPlatform = "macos" | "linux" | "windows";
export type DownloadArch = "arm64" | "x86_64" | "universal";
export type DownloadFormat = "zip" | "tar.gz" | "pkg" | "dmg" | "exe" | "deb" | "rpm";
export type HostDownload = Readonly<{
  platform: DownloadPlatform;
  arch: DownloadArch;
  target: string;
  filename: string;
  url: string;
  format: DownloadFormat;
  sha256: string | null;
  size: number | null;
}>;

const PLATFORM_ORDER: Record<DownloadPlatform, number> = { macos: 0, linux: 1, windows: 2 };
const ARCH_ORDER: Record<DownloadArch, number> = { arm64: 0, x86_64: 1, universal: 2 };
const FORMAT_ORDER: Record<DownloadFormat, number> = { zip: 0, "tar.gz": 0, deb: 1, rpm: 2, pkg: 1, dmg: 2, exe: 3 };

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
  for (const [target, formats] of Object.entries(release.installers ?? {})) {
    const classified = classifyTarget(target);
    if (!classified) continue;
    for (const format of ["pkg", "dmg", "exe", "deb", "rpm"] as const) {
      const installer = formats[format];
      if (!installer) continue;
      downloads.push({
        ...classified,
        target,
        filename: installer.filename,
        url: `/cdn/${installer.filename}`,
        format,
        sha256: installer.sha256,
        size: installer.size,
      });
    }
  }
  return downloads.sort((a, b) =>
    PLATFORM_ORDER[a.platform] - PLATFORM_ORDER[b.platform]
    || ARCH_ORDER[a.arch] - ARCH_ORDER[b.arch]
    || a.target.localeCompare(b.target)
    || FORMAT_ORDER[a.format] - FORMAT_ORDER[b.format]);
}

async function latest(bucket: R2Bucket): Promise<Release | null> {
  const object = await bucket.get(LATEST_RELEASE_KEY);
  if (!object) return null;
  if (object.size > 65536) throw new Error("oversized release pointer");
  return parseRelease(JSON.parse(await object.text()));
}

const noStore = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
function json(request: Request, value: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(request.method === "HEAD" ? null : JSON.stringify(value), {
    status,
    headers: { ...noStore, ...extra, "Content-Type": "application/json; charset=utf-8" },
  });
}

/** SHA256SUMS.txt format: `<sha256>  <filename>\n`, sorted by filename. */
export function formatChecksums(release: Release): string {
  if (!release.integrity) throw new Error("release has no integrity metadata");
  const entries = Object.entries(release.artifacts).map(([target, filename]) => {
    const integrity = release.integrity?.[target];
    if (!integrity) throw new Error(`missing integrity for ${target}`);
    return { filename, sha256: integrity.sha256 };
  });
  for (const formats of Object.values(release.installers ?? {})) {
    for (const format of ["pkg", "dmg", "exe", "deb", "rpm"] as const) {
      const installer = formats[format];
      if (installer) entries.push({ filename: installer.filename, sha256: installer.sha256 });
    }
  }
  entries.sort((left, right) => left.filename.localeCompare(right.filename));
  return entries.map((entry) => `${entry.sha256}  ${entry.filename}`).join("\n") + "\n";
}

/** Public download directory for every advertised host platform (RFD0048/RFD0075). */
export async function downloadsResponse(request: Request, bucket: R2Bucket): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return json(request, { error: "Method not allowed" }, 405, { Allow: "GET, HEAD" });
  }
  try {
    const release = await latest(bucket);
    if (!release) return json(request, { error: "No release published" }, 404);
    return json(request, {
      version: release.version,
      build: release.build,
      axodBuild: release.axodBuild,
      commit: release.commit,
      downloads: hostDownloads(release),
    });
  } catch {
    return json(request, { error: "Invalid release manifest" }, 503);
  }
}

/** Canonical SHA256SUMS.txt for every advertised artifact, derived from latest.json. */
export async function checksumsResponse(request: Request, bucket: R2Bucket): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return json(request, { error: "Method not allowed" }, 405, { Allow: "GET, HEAD" });
  }
  try {
    const release = await latest(bucket);
    if (!release || !release.integrity) return json(request, { error: "No checksum manifest published" }, 404);
    const body = formatChecksums(release);
    return new Response(request.method === "HEAD" ? null : body, {
      headers: {
        ...noStore,
        "Content-Type": "text/plain; charset=utf-8",
        "Content-Length": String(new TextEncoder().encode(body).byteLength),
      },
    });
  } catch {
    return json(request, { error: "Invalid release manifest" }, 503);
  }
}
