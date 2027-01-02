import { useEffect, useState } from "react";

type DownloadPlatform = "macos" | "linux" | "windows";
type DownloadEntry = {
  platform: DownloadPlatform;
  arch: string;
  target: string;
  filename: string;
  url: string;
  format: string;
  sha256: string | null;
  size: number | null;
};
type DownloadsPayload = {
  version: string;
  build: number;
  axodBuild: number;
  commit: string;
  downloads: DownloadEntry[];
};
type State =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; data: DownloadsPayload };

const PLATFORMS: Array<{ id: DownloadPlatform; name: string; note: string }> = [
  { id: "macos", name: "macOS", note: "The native Axo app for Mac (Apple Silicon and Intel)." },
  { id: "linux", name: "Linux", note: "Headless host runtime: axo CLI, axod daemon, axo-askpass, and AxoPi." },
  { id: "windows", name: "Windows", note: "Headless host runtime: axod.exe for a Windows PC." },
];

const ARCH_LABELS: Record<string, string> = {
  arm64: "arm64",
  x86_64: "x86_64",
  universal: "Universal",
};

function formatBytes(bytes: number | null): string {
  if (bytes === null || !Number.isFinite(bytes)) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function platformDownloads(downloads: DownloadEntry[], platform: DownloadPlatform): DownloadEntry[] {
  return downloads.filter((download) => download.platform === platform);
}

export function DownloadsPage() {
  const [state, setState] = useState<State>({ status: "loading" });

  useEffect(() => {
    const controller = new AbortController();
    fetch(new URL("/api/downloads", window.location.origin), { cache: "no-store", signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error(response.status === 404 ? "No release has been published yet." : `Downloads are unavailable (${response.status}).`);
        const payload = await response.json() as Partial<DownloadsPayload>;
        const validDownloads = Array.isArray(payload.downloads) && payload.downloads.every((entry) =>
          entry !== null && typeof entry === "object"
          && typeof entry.platform === "string" && typeof entry.arch === "string"
          && typeof entry.target === "string" && typeof entry.filename === "string"
          && typeof entry.url === "string" && typeof entry.format === "string"
          && (entry.sha256 === null || typeof entry.sha256 === "string")
          && (entry.size === null || typeof entry.size === "number"));
        if (typeof payload.version !== "string" || typeof payload.build !== "number"
          || typeof payload.axodBuild !== "number" || typeof payload.commit !== "string"
          || !validDownloads) {
          throw new Error("The download manifest is invalid.");
        }
        if (controller.signal.aborted) return;
        setState({ status: "ready", data: payload as DownloadsPayload });
      })
      .catch((error) => {
        if (controller.signal.aborted) return;
        setState({ status: "error", message: error instanceof Error ? error.message : "Could not load downloads." });
      });
    return () => controller.abort();
  }, []);

  return (
    <main className="downloads">
      <div className="downloads-inner">
        <header className="downloads-header">
          <a className="downloads-back" href="/">← Axo</a>
          <h1>Download Axo</h1>
          <p>Run an Axo host on your Mac, Linux server, or Windows PC.</p>
          {state.status === "ready" ? (
            <>
              <p className="downloads-version">
                Version {state.data.version} · Mac build {state.data.build} · axod build {state.data.axodBuild} ·{" "}
                <code>{state.data.commit.slice(0, 12)}</code>
              </p>
              {state.data.downloads.some((entry) => entry.sha256 !== null) ? (
                <p className="downloads-version">
                  <a className="downloads-checksums-link" href="/cdn/SHA256SUMS.txt" download>Download SHA256SUMS.txt</a>
                </p>
              ) : null}
            </>
          ) : null}
        </header>

        {state.status === "loading" ? <p className="downloads-status" role="status">Loading releases…</p> : null}
        {state.status === "error" ? <p className="downloads-error" role="alert">{state.message}</p> : null}
        {state.status === "ready" ? (
          <div className="downloads-grid">
            {PLATFORMS.map((platform) => {
              const entries = platformDownloads(state.data.downloads, platform.id);
              return (
                <section className="downloads-card" key={platform.id} aria-labelledby={`download-${platform.id}`}>
                  <h2 id={`download-${platform.id}`}>{platform.name}</h2>
                  <p>{platform.note}</p>
                  {entries.length === 0 ? <p className="downloads-missing">Not available in this release.</p> : (
                    <ul className="downloads-list">
                      {entries.map((entry) => (
                        <li key={`${entry.target}-${entry.format}`}>
                          <a className="downloads-button" href={entry.url} download={entry.filename}>
                            {entry.format === "pkg"
                              ? `Download macOS installer (${ARCH_LABELS[entry.arch] ?? entry.arch}, .pkg)`
                              : entry.format === "dmg"
                                ? `Download macOS disk image (${ARCH_LABELS[entry.arch] ?? entry.arch}, .dmg)`
                                : entry.format === "exe"
                                  ? `Download Windows installer (${ARCH_LABELS[entry.arch] ?? entry.arch}, .exe)`
                                  : entry.format === "deb"
                                    ? `Download Linux package (${ARCH_LABELS[entry.arch] ?? entry.arch}, .deb)`
                                    : entry.format === "rpm"
                                      ? `Download Linux package (${ARCH_LABELS[entry.arch] ?? entry.arch}, .rpm)`
                                      : `Download for ${platform.name} (${ARCH_LABELS[entry.arch] ?? entry.arch})`}
                          </a>
                          <div className="downloads-meta">
                            <span>{entry.filename}</span>
                            {entry.size !== null ? <span>{formatBytes(entry.size)}</span> : null}
                          </div>
                          {entry.sha256 ? (
                            <code className="downloads-checksum" title="SHA-256">sha256: {entry.sha256}</code>
                          ) : null}
                        </li>
                      ))}
                    </ul>
                  )}
                  {platform.id === "macos" && entries.some((entry) => entry.format === "pkg" || entry.format === "dmg") ? (
                    <p className="downloads-note">PKG and DMG installers are listed only when signed and notarized.</p>
                  ) : null}
                  {platform.id === "macos" && entries.length > 0 ? (
                    <p className="downloads-note">
                      Or install from Terminal: <code>curl -fsSL {window.location.origin}/install | sh</code>
                    </p>
                  ) : null}
                  {platform.id === "linux" && entries.some((entry) => entry.format === "deb" || entry.format === "rpm") ? (
                    <p className="downloads-note">Debian/Ubuntu .deb and Fedora/RHEL .rpm packages are unsigned direct downloads.</p>
                  ) : null}
                  {platform.id === "linux" && entries.length > 0 ? (
                    <p className="downloads-note">Extract the archive and keep axo, axod, axo-askpass, and AxoPi together.</p>
                  ) : null}
                  {platform.id === "linux" && entries.length > 0 ? (
                    <p className="downloads-note">
                      Or install from Terminal: <code>curl -fsSL {window.location.origin}/install/linux | sh</code>
                    </p>
                  ) : null}
                  {platform.id === "windows" && entries.some((entry) => entry.format === "exe") ? (
                    <p className="downloads-note">The Windows installer is listed only when Authenticode signed.</p>
                  ) : null}
                  {platform.id === "windows" && entries.length > 0 ? (
                    <p className="downloads-note">Extract the archive and run axod.exe; see its bundled README for setup.</p>
                  ) : null}
                </section>
              );
            })}
          </div>
        ) : null}
      </div>
    </main>
  );
}
