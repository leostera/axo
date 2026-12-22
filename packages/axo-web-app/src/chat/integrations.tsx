import { useCallback, useEffect, useId, useState, type FormEvent } from "react";
import {
  mcpfsConnectResponseSchema,
  mcpfsLegacyChecklistSchema,
  mcpfsReconnectResponseSchema,
  mcpfsStatusSchema,
  type McpfsLegacyChecklist,
  type McpfsLegacyItem,
  type McpfsStatus,
} from "@axo/protocol";
import { Icon } from "./icons.tsx";
import { relativeTime } from "./message-views.tsx";
import { mcpfsOAuthStart } from "./route.ts";
import { legacyItemStateLabel, mcpfsNotice, mcpfsServerStateLabel, mcpfsStateLabel, type IntegrationsNotice } from "./integrations-model.ts";
import "./integrations.css";

export { mcpfsNotice };

type Notice = IntegrationsNotice;

export function IntegrationsSettings({ mcpfsUrl, appsUrl, initialNotice, defaultLegacyOpen = false, onOpenActivity, onClose }: {
  mcpfsUrl: string;
  appsUrl?: string;
  initialNotice: Notice;
  defaultLegacyOpen?: boolean;
  onOpenActivity?: () => void;
  onClose: () => void;
}) {
  const [status, setStatus] = useState<McpfsStatus | null>(null);
  const [legacy, setLegacy] = useState<McpfsLegacyChecklist | null>(null);
  const [urlInput, setUrlInput] = useState("");
  const [editingUrl, setEditingUrl] = useState(false);
  const [notice, setNotice] = useState<Notice>(initialNotice);
  const [busy, setBusy] = useState<"load" | "connect" | "reconnect" | "sync" | "disconnect" | "removeLegacy" | null>("load");
  const [removingKey, setRemovingKey] = useState<string | null>(null);
  const inputId = useId();

  const loadLegacy = useCallback(async (signal?: AbortSignal) => {
    try {
      const next = mcpfsLegacyChecklistSchema.parse(await requestJson(`${mcpfsUrl}/legacy`, "GET", undefined, signal));
      if (!signal?.aborted) setLegacy(next);
    } catch {
      // Legacy checklist is optional during rollout; keep primary mcpfs UI healthy if unavailable.
    }
  }, [mcpfsUrl]);

  const load = useCallback(async (signal?: AbortSignal) => {
    setBusy("load");
    try {
      const [next] = await Promise.all([
        requestJson(mcpfsUrl, "GET", undefined, signal).then((data) => mcpfsStatusSchema.parse(data)),
        loadLegacy(signal),
      ]);
      if (signal?.aborted) return;
      setStatus(next);
      setUrlInput((current) => current || next.endpointUrl || "");
      setEditingUrl(false);
    } catch (error) {
      if (!signal?.aborted) setNotice({ kind: "error", text: errorMessage(error) });
    } finally {
      if (!signal?.aborted) setBusy(null);
    }
  }, [mcpfsUrl, loadLegacy]);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented && !(event.target instanceof HTMLInputElement)) {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  const navigateOAuth = (signInUrl: string) => {
    const target = mcpfsOAuthStart(signInUrl, window.location.href);
    if (!target) {
      setNotice({ kind: "error", text: "Received an unexpected sign-in redirect URL." });
      return;
    }
    window.location.assign(target.href);
  };

  const handleConnect = async (event: FormEvent) => {
    event.preventDefault();
    const candidate = urlInput.trim();
    if (!candidate || busy) return;
    setBusy("connect");
    setNotice(null);
    try {
      const result = mcpfsConnectResponseSchema.parse(
        await requestJson(`${mcpfsUrl}/connect`, "POST", { url: candidate }),
      );
      setStatus(result.status);
      setUrlInput(result.status.endpointUrl ?? candidate);
      setEditingUrl(false);
      if (result.signInUrl) {
        navigateOAuth(result.signInUrl);
        return;
      }
      setNotice({ kind: "ok", text: "Connected to mcpfs." });
    } catch (error) {
      setNotice({ kind: "error", text: errorMessage(error) });
    } finally {
      setBusy(null);
    }
  };

  const handleReconnect = async () => {
    if (busy) return;
    setBusy("reconnect");
    setNotice(null);
    try {
      const result = mcpfsReconnectResponseSchema.parse(
        await requestJson(`${mcpfsUrl}/reconnect`, "POST"),
      );
      setStatus(result.status);
      navigateOAuth(result.signInUrl);
    } catch (error) {
      setNotice({ kind: "error", text: errorMessage(error) });
    } finally {
      setBusy(null);
    }
  };

  const handleSync = async () => {
    if (busy) return;
    setBusy("sync");
    setNotice(null);
    try {
      const next = mcpfsStatusSchema.parse(await requestJson(`${mcpfsUrl}/sync`, "POST"));
      setStatus(next);
      if (next.state === "ready") {
        setNotice({
          kind: "ok",
          text: `Synced ${next.servers.length} ${next.servers.length === 1 ? "server" : "servers"} (${next.toolCount} ${next.toolCount === 1 ? "tool" : "tools"}).`,
        });
      } else if (next.lastError) {
        setNotice({ kind: "error", text: next.lastError });
      }
    } catch (error) {
      setNotice({ kind: "error", text: errorMessage(error) });
    } finally {
      setBusy(null);
    }
  };

  const handleDisconnect = async () => {
    if (busy || !status?.endpointUrl) return;
    if (!window.confirm("Disconnect mcpfs from your Axo account? Axo Cloud will no longer access tools through this mcpfs endpoint until you reconnect.")) {
      return;
    }
    setBusy("disconnect");
    setNotice(null);
    try {
      const next = mcpfsStatusSchema.parse(await requestJson(`${mcpfsUrl}/disconnect`, "POST"));
      setStatus(next);
      setUrlInput("");
      setEditingUrl(false);
      setNotice({ kind: "ok", text: "Disconnected from mcpfs." });
    } catch (error) {
      setNotice({ kind: "error", text: errorMessage(error) });
    } finally {
      setBusy(null);
    }
  };

  const handleRemoveLegacy = async (item: McpfsLegacyItem) => {
    if (busy || !appsUrl) return;
    const itemKey = `${item.kind}:${item.service}:${item.account ?? ""}`;
    const label = item.account ? `${item.title} (${item.account})` : item.title;
    const verb = item.kind === "app" ? "Sign out" : "Remove";
    if (!window.confirm(`${verb} legacy ${label}? Its legacy Axo Apps credential will be removed. You can connect the equivalent server in mcpfs instead.`)) {
      return;
    }
    setBusy("removeLegacy");
    setRemovingKey(itemKey);
    setNotice(null);
    try {
      const payload = item.kind === "app" && item.account ? { account: item.account } : {};
      await requestJson(`${appsUrl}/${encodeURIComponent(item.service)}/remove`, "POST", payload);
      await loadLegacy();
      setNotice({ kind: "ok", text: item.kind === "app" ? `Signed out ${label}.` : `Removed ${label}.` });
    } catch (error) {
      setNotice({ kind: "error", text: errorMessage(error) });
    } finally {
      setRemovingKey(null);
      setBusy(null);
    }
  };

  const isConfigured = Boolean(status?.endpointUrl);
  const showUrlForm = !isConfigured || editingUrl;
  const externalCount = status ? status.servers.filter((server) => !server.nativeInAxoCloud).length : 0;
  const legacyItems = legacy?.items ?? [];
  const legacyDashboardUrl = status?.dashboardUrl ?? legacy?.dashboardUrl ?? null;

  return (
    <div className="settings-page" role="region" aria-label="Integrations">
      <header className="settings-bar">
        <button className="circle-button" onClick={onClose} aria-label="Back"><Icon name="chevronLeft" size={16} /></button>
        <nav className="settings-crumbs" aria-label="Breadcrumb">
          <span>Settings</span>
          <Icon name="chevronRight" size={12} />
          <span aria-current="page">Integrations</span>
        </nav>
        <button className="circle-button" onClick={onClose} aria-label="Close settings"><Icon name="close" size={16} /></button>
      </header>
      <div className="settings-body integrations-settings">
        <div className="apps">
          <div className="integrations-stack">
            <header className="settings-hero">
              <h1>Integrations</h1>
              <p>Connect your mcpfs server once to give Axo Cloud direct access to all your external MCP tools.</p>
            </header>

            {notice ? (
              <p className={notice.kind === "ok" ? "apps-notice" : "apps-notice error"} role={notice.kind === "error" ? "alert" : "status"}>
                {notice.text}
              </p>
            ) : null}

            {status ? (
              <>
                <section className="integrations-card" aria-label="mcpfs connection" aria-busy={busy !== null}>
                  <div className="integrations-card-header">
                    <div className="integrations-card-title">
                      <span className="integrations-icon" aria-hidden="true"><Icon name="plug" size={20} /></span>
                      <div>
                        <h2>mcpfs</h2>
                        <p>Single OAuth 2.1 connection for Linear, Cloudflare, GitHub, ShotKit, and every MCP server you mount.</p>
                      </div>
                    </div>
                    <span className={`integrations-badge ${status.state}`} role="status">
                      <span className={`integrations-dot ${status.state}`} aria-hidden="true" />
                      {mcpfsStateLabel(status.state)}
                    </span>
                  </div>

                  {showUrlForm ? (
                    <form className="integrations-form" onSubmit={(event) => void handleConnect(event)}>
                      <label htmlFor={inputId}>
                        mcpfs endpoint URL
                        <div className="integrations-input-row">
                          <input
                            id={inputId}
                            type="url"
                            required
                            autoCapitalize="off"
                            autoCorrect="off"
                            spellCheck={false}
                            placeholder="https://<handle>.mcpfs.xyz/mcp"
                            value={urlInput}
                            disabled={busy !== null}
                            onChange={(event) => setUrlInput(event.target.value)}
                          />
                          <button className="pill-button primary" type="submit" disabled={busy !== null || !urlInput.trim()}>
                            {busy === "connect" ? "Connecting…" : isConfigured ? "Save & connect" : "Connect mcpfs"}
                          </button>
                          {editingUrl ? (
                            <button
                              className="pill-button"
                              type="button"
                              disabled={busy !== null}
                              onClick={() => {
                                setEditingUrl(false);
                                setUrlInput(status.endpointUrl ?? "");
                              }}
                            >
                              Cancel
                            </button>
                          ) : null}
                        </div>
                      </label>
                      <p className="integrations-meta">
                        Enter your hosted URL (<code>https://&lt;handle&gt;.mcpfs.xyz/mcp</code>) or self-hosted HTTPS endpoint. Credentials stay sealed on your Axo account.
                      </p>
                    </form>
                  ) : (
                    <>
                      <div className="integrations-endpoint-box">
                        <span className="integrations-endpoint-url">{status.endpointUrl}</span>
                        <button
                          className="link"
                          type="button"
                          disabled={busy !== null}
                          onClick={() => {
                            setUrlInput(status.endpointUrl ?? "");
                            setEditingUrl(true);
                          }}
                        >
                          Change URL
                        </button>
                      </div>

                      <div className="integrations-actions">
                        {status.state === "needsSignIn" || status.state === "error" ? (
                          <button className="pill-button primary" type="button" disabled={busy !== null} onClick={() => void handleReconnect()}>
                            {busy === "reconnect" ? "Starting sign-in…" : "Sign in again"}
                          </button>
                        ) : (
                          <button className="pill-button primary" type="button" disabled={busy !== null} onClick={() => void handleSync()}>
                            {busy === "sync" ? "Syncing…" : "Sync now"}
                          </button>
                        )}
                        {status.state === "ready" ? (
                          <button className="bordered-button" type="button" disabled={busy !== null} onClick={() => void handleReconnect()}>
                            {busy === "reconnect" ? "Reconnecting…" : "Reconnect"}
                          </button>
                        ) : null}
                        {status.dashboardUrl ? (
                          <a
                            className="bordered-button"
                            href={status.dashboardUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                          >
                            Manage servers in mcpfs ↗
                          </a>
                        ) : null}
                        <button className="bordered-button" type="button" disabled={busy !== null} onClick={() => void handleDisconnect()}>
                          {busy === "disconnect" ? "Disconnecting…" : "Disconnect"}
                        </button>
                      </div>
                    </>
                  )}

                  {status.lastError ? (
                    <p className="integrations-error" role="alert">{status.lastError}</p>
                  ) : null}

                  {isConfigured ? (
                    <p className="integrations-meta">
                      {status.syncedAt ? `Last synced ${relativeTime(Date.parse(status.syncedAt))}` : "Not synced yet"}
                      {status.toolCount > 0 ? ` · ${status.toolCount} ${status.toolCount === 1 ? "tool" : "tools"} indexed` : ""}
                      {externalCount > 0 ? ` across ${externalCount} external ${externalCount === 1 ? "server" : "servers"}` : ""}
                    </p>
                  ) : null}
                </section>

                {isConfigured ? (
                  <section aria-label="Connected mcpfs servers">
                    <div className="integrations-servers-header">
                      <h2>Connected servers</h2>
                      {status.dashboardUrl ? (
                        <a className="link" href={status.dashboardUrl} target="_blank" rel="noopener noreferrer">
                          Open mcpfs dashboard ↗
                        </a>
                      ) : null}
                    </div>
                    <div className="integrations-server-list" style={{ marginTop: 10 }}>
                      {status.servers.length > 0 ? (
                        status.servers.map((server) => (
                          <div key={server.name} className="integrations-server-row">
                            <div className="integrations-server-main">
                              <span
                                className={`integrations-dot ${server.state === "ready" ? "ready" : server.state === "unknown" ? "" : "error"}`}
                                aria-label={mcpfsServerStateLabel(server.state)}
                                title={mcpfsServerStateLabel(server.state)}
                              />
                              <div className="integrations-server-copy">
                                <strong>{server.name}</strong>
                                <small>
                                  {server.lastError
                                    ? server.lastError
                                    : server.nativeInAxoCloud
                                      ? "Mounted in mcpfs · Axo Cloud uses native Fleet tools directly"
                                      : server.description || mcpfsServerStateLabel(server.state)}
                                </small>
                              </div>
                            </div>
                            <div className="integrations-server-tags">
                              {server.nativeInAxoCloud ? (
                                <span className="integrations-pill native">Native in Axo Cloud</span>
                              ) : null}
                              <span className="integrations-pill">
                                {server.toolCount} {server.toolCount === 1 ? "tool" : "tools"}
                              </span>
                            </div>
                          </div>
                        ))
                      ) : (
                        <p className="integrations-empty">
                          {status.state === "needsSignIn"
                            ? "Complete sign-in to sync your servers from mcpfs."
                            : "No upstream servers found yet. Add MCP servers in your mcpfs dashboard, then click Sync now."}
                        </p>
                      )}
                    </div>
                  </section>
                ) : null}

                {legacyItems.length > 0 ? (
                  <details className="integrations-legacy" open={defaultLegacyOpen} aria-label="Legacy Apps Migration Checklist">
                    <summary className="integrations-legacy-summary">
                      <span className="integrations-legacy-heading">
                        <Icon name="chevronRight" size={14} />
                        <strong>Legacy Apps Migration Checklist</strong>
                      </span>
                      <span className="integrations-legacy-badges">
                        <span className="integrations-pill deprecated">Deprecated</span>
                        <span className="integrations-pill">
                          {legacyItems.length} {legacyItems.length === 1 ? "remaining" : "remaining"}
                        </span>
                      </span>
                    </summary>
                    <div className="integrations-legacy-body">
                      <p className="integrations-meta">
                        Legacy Axo Apps and per-server MCP connections are read-only and will be retired. Move each integration into mcpfs, then sign out or remove it below.
                      </p>
                      <div className="integrations-server-list">
                        {legacyItems.map((item) => {
                          const itemKey = `${item.kind}:${item.service}:${item.account ?? ""}`;
                          const removing = removingKey === itemKey;
                          const detail = item.lastError
                            ? `${item.account ?? item.url ?? item.service} · ${item.lastError}`
                            : `${item.account ?? item.url ?? item.service} · ${legacyItemStateLabel(item.state)}`;
                          return (
                            <div key={itemKey} className="integrations-server-row">
                              <div className="integrations-server-main">
                                <span
                                  className={`integrations-dot ${item.state === "ready" ? "ready" : "error"}`}
                                  aria-label={legacyItemStateLabel(item.state)}
                                  title={legacyItemStateLabel(item.state)}
                                />
                                <div className="integrations-server-copy">
                                  <strong>{item.title}</strong>
                                  <small>{detail}</small>
                                </div>
                              </div>
                              <div className="integrations-server-tags">
                                <span className="integrations-pill">
                                  {item.kind === "app" ? "Legacy app" : "Legacy MCP"}
                                </span>
                                {legacyDashboardUrl ? (
                                  <a
                                    className="link"
                                    href={legacyDashboardUrl}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                  >
                                    Move to mcpfs ↗
                                  </a>
                                ) : null}
                                {appsUrl ? (
                                  <button
                                    className="bordered-button integrations-legacy-remove"
                                    type="button"
                                    disabled={busy !== null}
                                    onClick={() => void handleRemoveLegacy(item)}
                                  >
                                    {removing ? "Removing…" : item.kind === "app" ? "Sign out" : "Remove"}
                                  </button>
                                ) : null}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  </details>
                ) : null}

                {onOpenActivity ? (
                  <section className="integrations-footer" aria-label="Audit activity">
                    <div>
                      <strong>Recent activity &amp; log integrity</strong>
                      <p className="integrations-meta">Inspect 30-day tool call history and verify the tamper-evident hash chain.</p>
                    </div>
                    <button className="bordered-button" type="button" onClick={onOpenActivity}>
                      View activity
                    </button>
                  </section>
                ) : null}
              </>
            ) : busy === "load" ? (
              <p className="settings-muted" role="status">Loading integrations…</p>
            ) : (
              <button className="bordered-button" type="button" onClick={() => void load()}>Try again</button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

async function requestJson(url: string, method: "GET" | "POST", body?: unknown, signal?: AbortSignal): Promise<unknown> {
  const response = await fetch(url, {
    method,
    credentials: "include",
    cache: "no-store",
    headers: body === undefined ? { Accept: "application/json" } : { Accept: "application/json", "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal,
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok) {
    const errorText = payload && typeof payload === "object" && "error" in payload && typeof (payload as { error?: unknown }).error === "string"
      ? (payload as { error: string }).error
      : `Request failed (HTTP ${response.status})`;
    throw new Error(errorText);
  }
  return payload;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message.slice(0, 300) : "Integrations are unavailable.";
}
