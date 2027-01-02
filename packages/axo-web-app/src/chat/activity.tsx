import { useEffect, useState } from "react";
import { appsResults, type CallRecord } from "@axo/protocol";
import { Icon } from "./icons.tsx";
import { relativeTime } from "./message-views.tsx";

/**
 * Settings › Integrations › Activity (RFD0104): 30-day tool call audit history and
 * tamper-evident hash chain verification (`/api/v1/account/activity` and `/integrity`).
 */

type ChainCheck = {
  verified: boolean;
  events: number;
  head: string | null;
  reason: string | null;
};

export function ActivitySettings({ activityUrl, onBack, onClose }: {
  activityUrl: string;
  onBack: () => void;
  onClose: () => void;
}) {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  return (
    <div className="settings-page" role="region" aria-label="Activity">
      <header className="settings-bar">
        <button className="circle-button" onClick={onBack} aria-label="Back"><Icon name="chevronLeft" size={16} /></button>
        <nav className="settings-crumbs" aria-label="Breadcrumb">
          <button className="link" type="button" onClick={onBack}>Integrations</button>
          <Icon name="chevronRight" size={12} />
          <span aria-current="page">Activity</span>
        </nav>
        <button className="circle-button" onClick={onClose} aria-label="Close settings"><Icon name="close" size={16} /></button>
      </header>
      <div className="settings-body">
        <div className="apps">
          <div className="settings-narrow">
            <header className="settings-hero">
              <h1>Activity</h1>
              <p>What your Sessions used in the last 30 days.</p>
            </header>
            <Integrity activityUrl={activityUrl} />
            <Calls activityUrl={activityUrl} />
          </div>
        </div>
      </div>
    </div>
  );
}

function Integrity({ activityUrl }: { activityUrl: string }) {
  const [check, setCheck] = useState<ChainCheck | null | "failed">(null);
  useEffect(() => {
    let live = true;
    requestJson(`${activityUrl}/integrity`)
      .then((answer) => { if (live) setCheck(answer as ChainCheck); })
      .catch(() => { if (live) setCheck("failed"); });
    return () => { live = false; };
  }, [activityUrl]);
  if (check === null || check === "failed") return null;
  return (
    <p className={`integrity${check.verified ? "" : " broken"}`} title={check.head ? `Chain head ${check.head}` : undefined}>
      <Icon name={check.verified ? "check" : "warning"} size={14} />
      {check.verified ? `Log intact · ${count(check.events, "entry", "entries")}` : `Log was changed: ${check.reason ?? "unknown"}`}
    </p>
  );
}

function Calls({ activityUrl, limit = 50 }: { activityUrl: string; limit?: number }) {
  const [records, setRecords] = useState<CallRecord[] | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    const query = new URLSearchParams({ limit: String(limit) });
    requestJson(`${activityUrl}?${query}`)
      .then((log) => { if (live) setRecords(appsResults["axo.apps.log"].parse(log).records); })
      .catch(() => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [activityUrl, limit]);
  return (
    <div className="grouped">
      {records === null ? <p className="grouped-row muted">{failed ? "Activity is unavailable." : "Loading…"}</p> : null}
      {records?.map((record) => (
        <div key={record.callId} className="grouped-row call-row" title={JSON.stringify(record.input)}>
          <span className={`call-outcome ${record.outcome}`}>{record.outcome === "ok" ? "✓" : record.outcome === "error" ? "✕" : "?"}</span>
          <span className="connection-copy">
            <strong>{callTitle(record, false)}</strong>
            <small>{summary(record)}</small>
          </span>
          <small className="call-age">{relativeTime(Date.parse(record.at))}</small>
        </div>
      ))}
      {records && records.length === 0 ? <p className="grouped-row muted">Nothing yet.</p> : null}
    </div>
  );
}

const SERVICE_TITLES: Record<string, string> = {
  bash: "Terminal",
  computer: "Computer use",
  hosts: "Hosts",
  assets: "Assets",
  notify: "Notifications",
  ai: "Local AI",
  mcpfs: "mcpfs",
};

/** "Search issues", or with its service first: "mcpfs · Search issues". */
export function callTitle(record: Pick<CallRecord, "service" | "tool">, ofOne: boolean): string {
  const words = record.tool.replace(/_/g, " ");
  const tool = words.charAt(0).toUpperCase() + words.slice(1);
  if (ofOne) return tool;
  const service = record.service.startsWith("mcpfs:")
    ? `mcpfs (${record.service.slice("mcpfs:".length)})`
    : (SERVICE_TITLES[record.service] ?? record.service);
  return `${service} · ${tool}`;
}

/** One-line summary of a call's recorded input and any error. */
export function summary(record: Pick<CallRecord, "input" | "error">): string {
  const input = record.input;
  let what: string;
  if (input && typeof input === "object" && !Array.isArray(input)) {
    const { command, account, ...rest } = input as Record<string, unknown>;
    if (typeof command === "string") what = command;
    else {
      const values = Object.values(rest)
        .filter((v) => v !== null && v !== undefined && v !== "")
        .map((v) => (typeof v === "string" || typeof v === "number" || typeof v === "boolean" ? String(v) : JSON.stringify(v)));
      what = [typeof account === "string" ? account : null, ...values].filter(Boolean).join(" · ");
    }
  } else what = input === null || input === undefined ? "" : JSON.stringify(input);
  const line = what.replace(/\s+/g, " ").slice(0, 100);
  return record.error ? `${line}${line ? " · " : ""}${record.error.slice(0, 80)}` : line;
}

function count(n: number, noun: string, nouns = `${noun}s`): string {
  return n === 0 ? `No ${nouns}` : n === 1 ? `1 ${noun}` : `${n} ${nouns}`;
}

async function requestJson(url: string): Promise<unknown> {
  const response = await fetch(url, {
    method: "GET",
    credentials: "include",
    cache: "no-store",
    headers: { Accept: "application/json" },
  });
  const payload = (await response.json().catch(() => null)) as { error?: string } | null;
  if (!response.ok) throw new Error(payload?.error ?? `Request failed (${response.status})`);
  return payload;
}
