import { useMemo, useState } from "react";
import type { Project, ProjectRef, ProjectUsageRow, SessionUsage } from "@axo/protocol";
import { Icon } from "./icons.tsx";
import { followInApp, projectPath, routePath } from "./route.ts";
import { useListQuery, type SessionsPageProps } from "./sessions-page.tsx";
import { useProjectUsage } from "./use-project-usage.ts";
import { agentLabel, chatKey, chatTitle, type ChatMenuEntry } from "./workbench.ts";

import "./project-usage.css";

const number = new Intl.NumberFormat("en-US");
const compact = new Intl.NumberFormat("en-US", { notation: "compact", maximumSignificantDigits: 3 });
const dollars = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const percentage = new Intl.NumberFormat("en-US", { style: "percent", maximumFractionDigits: 1 });
const time = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit", second: "2-digit" });

function price(value: number) {
  if (value > 0 && value < 0.0001) return "<$0.0001";
  if (value > 0 && value < 0.01) return "$" + value.toFixed(4);
  return dollars.format(value);
}

const tokenKinds = [
  ["input", "Input"], ["output", "Output"], ["cacheWrite", "Cache write"], ["cacheRead", "Cache read"],
] as const;
const fields = [
  "messages", "toolCalls", "assistantMessages", "meteredMessages", "pricedMessages", "input", "output",
  "cacheWrite", "cacheRead", "totalTokens", "costUSD",
] as const;
type Usage = Pick<SessionUsage, typeof fields[number]>;
const key = (ref: ProjectRef) => ref.hostId + "/" + ref.sessionId;

interface Member {
  ref: ProjectRef;
  title: string;
  host: string;
  agent?: string;
  coordinator: boolean;
  reachable: boolean;
  row?: ProjectUsageRow;
}

function summarize(project: Project, rows: ProjectUsageRow[], chats: readonly ChatMenuEntry[]) {
  // Count each current member once, even as batches arrive or sessions move between projects.
  const byRef = new Map(rows.map(row => [key(row), row]));
  const entries = new Map(chats.map(entry => [chatKey(entry), entry]));
  const totals: Usage = {
    messages: 0, toolCalls: 0, assistantMessages: 0, meteredMessages: 0, pricedMessages: 0,
    input: 0, output: 0, cacheWrite: 0, cacheRead: 0, totalTokens: 0, costUSD: 0,
  };
  let loaded = 0, unavailable = 0, syncing = 0, inherited = 0;
  const members = project.sessions.map((ref): Member => {
    const id = key(ref);
    const row = byRef.get(id);
    const entry = entries.get(id);
    if (row?.usage) {
      loaded++;
      inherited += row.inherited;
      if (row.usage.through < row.usage.head) syncing++;
      for (const field of fields) totals[field] += row.usage[field];
    } else if (row) {
      unavailable++;
    }
    return {
      ref, row, reachable: !!entry,
      title: entry ? chatTitle(entry.session) : "Session " + ref.sessionId.slice(0, 8),
      host: entry?.host.label ?? "Unavailable computer",
      agent: entry?.session.agent && agentLabel(entry.session.agent),
      coordinator: project.coordinator !== undefined && key(project.coordinator) === id,
    };
  });
  const pending = members.length - loaded - unavailable;
  return { members, totals, loaded, unavailable, syncing, pending, inherited };
}

// A provider can report a session total without reporting prices or token counts per reply.
function reportsCost(usage: Usage) {
  return usage.costUSD > 0 || usage.pricedMessages > 0;
}

function reportsTokens(usage: Usage) {
  return usage.totalTokens > 0 || usage.meteredMessages > 0 || usage.assistantMessages === 0;
}

function TokenBreakdown({ usage }: { usage: Usage }) {
  const sum = tokenKinds.reduce((total, [field]) => total + usage[field], 0);
  if (!sum) return <p>No token breakdown reported.</p>;
  return <div className="usage-breakdown">
    {sum === usage.totalTokens ? <div className="usage-bar" aria-hidden="true">
      {tokenKinds.map(([field]) => usage[field] > 0 &&
        <span data-kind={field} key={field} style={{ flexGrow: usage[field] }} />)}
    </div> : <p>The reported token categories overlap or omit some tokens.</p>}
    <dl>{tokenKinds.map(([field, title]) => <div key={field}>
      <dt><i data-kind={field} />{title}</dt><dd>{number.format(usage[field])}</dd>
    </div>)}</dl>
  </div>;
}

function Overview({ data }: { data: ReturnType<typeof summarize> }) {
  const { totals, loaded, pending, unavailable, syncing, inherited } = data;
  const { assistantMessages, pricedMessages, meteredMessages } = totals;
  const partial = unavailable || pending || syncing || data.members.some(({ row }) => {
    const usage = row?.usage;
    return usage && usage.pricedMessages < usage.assistantMessages && (usage.pricedMessages > 0 || !reportsCost(usage));
  });
  const issues = [
    pending && `${number.format(pending)} pending`,
    syncing && `${number.format(syncing)} syncing`,
    unavailable && `${number.format(unavailable)} unavailable`,
  ].filter(Boolean);
  return <section className="usage-overview" aria-label="Project totals">
    {issues.length > 0 && <p role="status">Partial totals · {issues.join(" · ")}</p>}
    <dl className="usage-totals">
      <div>
        <dt>{meteredMessages < assistantMessages ? "Recorded tokens" : "Tokens"}</dt>
        <dd>{loaded && reportsTokens(totals) ? number.format(totals.totalTokens) : "—"}</dd>
        <small>{assistantMessages ? `${number.format(meteredMessages)} of ${number.format(assistantMessages)} replies metered individually` : "Provider total"}</small>
      </div>
      <div>
        <dt>{partial ? "Priced subtotal" : "Reported cost"}</dt>
        <dd>{reportsCost(totals) ? price(totals.costUSD) : "—"}</dd>
        <small>{assistantMessages ? `${number.format(pricedMessages)} of ${number.format(assistantMessages)} replies priced individually` : "USD"}</small>
      </div>
      <div><dt>Messages</dt><dd>{loaded ? number.format(totals.messages) : "—"}</dd>
        <small>{loaded ? number.format(assistantMessages) + (assistantMessages === 1 ? " assistant reply" : " assistant replies") : "—"}</small></div>
      <div><dt>Tool calls</dt><dd>{loaded ? number.format(totals.toolCalls) : "—"}</dd>
        <small>{number.format(loaded)} of {number.format(data.members.length)} sessions reporting</small></div>
    </dl>
    {totals.totalTokens > 0 && <TokenBreakdown usage={totals} />}
    {inherited > 0 && <p>Excludes {number.format(inherited)} {inherited === 1 ? "record" : "records"} copied from earlier conversations.</p>}
  </section>;
}

const sorts = {
  totalTokens: "Most tokens", costUSD: "Highest cost", messages: "Most messages",
  toolCalls: "Most tool calls", session: "Session name",
};
type SortKey = keyof typeof sorts;

function comparable(usage: SessionUsage | undefined | null, sort: Exclude<SortKey, "session">) {
  if (!usage || (sort === "costUSD" && !reportsCost(usage))) return -1;
  return usage[sort];
}

interface OpenChat {
  basePath: string;
  onSelect: SessionsPageProps["onSelect"];
}

function SessionRow({ member, totalTokens, basePath, onSelect, loading }: OpenChat & {
  member: Member; totalTokens: number; loading: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const { ref, title, row } = member;
  const usage = row?.usage;
  const status = !row ? (loading ? "Loading…" : "Pending")
    : !usage ? "Unavailable" : usage.through < usage.head ? "Syncing" : null;
  const measured = usage && reportsTokens(usage);
  const share = measured && totalTokens > 0 ? usage.totalTokens / totalTokens : null;
  const partial = usage && usage.pricedMessages > 0 && usage.pricedMessages < usage.assistantMessages;
  return <>
    <tr className="usage-row" data-open={expanded}>
      <th scope="row">
        <div className="usage-member">
          {usage ? <button className="plain-icon-button" aria-expanded={expanded}
            aria-label={`Usage details for ${title}`} onClick={() => setExpanded(!expanded)}>
            <Icon name={expanded ? "chevronDown" : "chevronRight"} size={14} />
          </button> : <span className="usage-indent" />}
          <div>
            {member.reachable
              ? <a title={title} href={routePath(basePath, ref.hostId, { kind: "chat", sessionId: ref.sessionId })}
                onClick={event => {
                  if (!followInApp(event.nativeEvent)) return;
                  event.preventDefault();
                  onSelect(ref.hostId, ref.sessionId);
                }}>{title}</a>
              : <span title={ref.sessionId}>{title}</span>}
            <small>{[member.coordinator && "Coordinator", status, member.host, member.agent].filter(Boolean).join(" · ")}</small>
          </div>
        </div>
      </th>
      <td className="usage-wide">{usage ? number.format(usage.messages) : "—"}</td>
      <td className="usage-wide">{usage ? number.format(usage.toolCalls) : "—"}</td>
      <td title={measured ? number.format(usage.totalTokens) : undefined}>{measured ? compact.format(usage.totalTokens) : "—"}</td>
      <td className="usage-share">{share === null ? "—" : <div>
        <span><i style={{ width: share * 100 + "%" }} /></span>{share > 0 && share < 0.0005 ? "<0.1%" : percentage.format(share)}
      </div>}</td>
      <td>{usage && reportsCost(usage) ? price(usage.costUSD) : "—"}
        {partial && <small>Partial</small>}
      </td>
    </tr>
    {expanded && usage && <tr className="usage-detail">
      <td colSpan={6}>
        <section aria-label={`Breakdown for ${title}`}>
          <p>{number.format(usage.messages)} {usage.messages === 1 ? "message" : "messages"} · {number.format(usage.toolCalls)} tool {usage.toolCalls === 1 ? "call" : "calls"}
            {measured && <> · {number.format(usage.totalTokens)} tokens</>}</p>
          {usage.totalTokens > 0 && <TokenBreakdown usage={usage} />}
          <p>{number.format(usage.assistantMessages)} assistant {usage.assistantMessages === 1 ? "reply" : "replies"} · {number.format(usage.meteredMessages)} metered · {number.format(usage.pricedMessages)} priced</p>
          {usage.through < usage.head && <p>Synced {number.format(usage.through)} of {number.format(usage.head)} records.</p>}
          {row.inherited > 0 && <p>Excludes {number.format(row.inherited)} copied {row.inherited === 1 ? "record" : "records"}.</p>}
        </section>
      </td>
    </tr>}
  </>;
}

export function ProjectUsagePage({ project, workbench, basePath, onSelect }: OpenChat & {
  project: Project; workbench: SessionsPageProps["workbench"];
}) {
  const { rows, loading, error, refresh, updatedAt } = useProjectUsage(workbench, project);
  const { params, update, scroller, rememberScroll, paginate } = useListQuery(projectPath(basePath, project.id), loading && !rows.length);
  const chats = workbench.recentChats;
  const data = useMemo(() => summarize(project, rows, chats), [project, rows, chats]);
  const query = params.get("q") ?? "";
  const sortBy = params.get("sort") ?? "";
  const sort: SortKey = Object.hasOwn(sorts, sortBy) ? sortBy as SortKey : "totalTokens";
  const matches = useMemo(() => {
    const words = query.toLocaleLowerCase().trim().split(/\s+/);
    return data.members.filter(member => {
      const label = [member.title, member.host, member.agent, member.coordinator && "Coordinator"].filter(Boolean).join(" ").toLocaleLowerCase();
      return words.every(word => label.includes(word));
    }).sort((a, b) => {
      const delta = sort === "session" ? 0 : comparable(b.row?.usage, sort) - comparable(a.row?.usage, sort);
      return delta || a.title.localeCompare(b.title);
    });
  }, [data.members, query, sort]);
  const { rows: visible, pagination } = paginate(matches, false, "sessions");
  return <div className="usage-scroll" ref={scroller}>
    <div className="usage-heading">
      <h2>Project usage</h2>
      <span className="spacer" />
      <span role="status">{loading ? "Updating…" : updatedAt && <time dateTime={new Date(updatedAt).toISOString()}>
        Updated {time.format(updatedAt)}
      </time>}</span>
      <button className="plain-icon-button" aria-label="Refresh usage" title="Refresh usage"
        onClick={refresh} disabled={loading}><Icon name="restart" size={16} /></button>
    </div>
    {error && <div className="projects-failure" role="alert">{error} <button className="link" onClick={refresh} disabled={loading}>Try again</button></div>}
    {!data.members.length ? <div className="sessions-empty">Usage appears when this project has sessions.</div> : <>
      <Overview data={data} />
      <div className="usage-controls">
        <label className="sessions-search">
          <Icon name="search" size={15} />
          <input type="search" aria-label="Find a session" placeholder="Find a session" autoCapitalize="off" spellCheck={false} value={query}
            onChange={event => update("q", event.target.value)} />
        </label>
        <select aria-label="Sort usage" value={sort} onChange={event => update("sort", event.target.value)}>
          {Object.entries(sorts).map(([key, name]) => <option key={key} value={key}>{name}</option>)}
        </select>
      </div>
      <table className="usage-table" aria-label="Usage by session">
        <thead><tr>
          <th scope="col">Session</th><th scope="col" className="usage-wide">Messages</th>
          <th scope="col" className="usage-wide">Tool calls</th><th scope="col">Tokens</th>
          <th scope="col" className="usage-share">Token share</th><th scope="col">Cost (USD)</th>
        </tr></thead>
        <tbody>
          {visible.map(member => <SessionRow key={key(member.ref)} member={member}
            totalTokens={data.totals.totalTokens} loading={loading} basePath={basePath}
            onSelect={(host, session) => { rememberScroll(); onSelect(host, session); }} />)}
        </tbody>
      </table>
      {!visible.length && <div className="sessions-empty">No matching sessions.</div>}
      {matches.length > visible.length && pagination}
    </>}
  </div>;
}
