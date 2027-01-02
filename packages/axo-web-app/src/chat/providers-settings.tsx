import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type MutableRefObject } from "react";
import { createPortal } from "react-dom";
import { cloudModelPolicyAllows, cloudModelPatternSchema, CLOUD_MODEL_POLICY_LIMITS, cloudProviderTargetKey, cloudProviderTargetSchema, type CloudProvider, type CloudProviderAccount, type CloudProviderId, type CloudProviderLogin, type CloudProvidersSnapshot, type CloudProviderTarget } from "@axo/protocol";
import { Icon } from "./icons.tsx";
import { ModelSearchList, type ModelSearchOption } from "./model-search.tsx";
import { CloudProvidersClient, cloudTarget, cloudProviderOrder, cloudThinkingLevels, providerError } from "./providers.ts";
import "./providers-settings.css";

type Shared = { client: CloudProvidersClient; onSnapshot: (snapshot: CloudProvidersSnapshot) => void };
type Notice = { error: boolean; text: string } | null;

function ProviderBadge({ id, large }: { id: CloudProviderId; large?: boolean }) {
  const size = large ? 24 : 20;
  return (
    <span className={`provider-badge provider-badge-${id}${large ? " large" : ""}`} aria-hidden="true">
      {id === "anthropic" ? (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor">
          <path d="M13.827 3.52h3.603L24 20h-3.603l-6.57-16.48zm-7.258 0h3.767L16.906 20h-3.674l-1.343-3.461H5.017l-1.344 3.46H0L6.57 3.522zm4.132 9.959L8.453 7.687 6.205 13.48H10.7z" />
        </svg>
      ) : id === "openai" ? (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor">
          <path d="M9.205 8.658v-2.26c0-.19.072-.333.238-.428l4.543-2.616c.619-.357 1.356-.523 2.117-.523 2.854 0 4.662 2.212 4.662 4.566 0 .167 0 .357-.024.547l-4.71-2.759a.797.797 0 00-.856 0l-5.97 3.473zm10.609 8.8V12.06c0-.333-.143-.57-.429-.737l-5.97-3.473 1.95-1.118a.433.433 0 01.476 0l4.543 2.617c1.309.76 2.189 2.378 2.189 3.948 0 1.808-1.07 3.473-2.76 4.163zM7.802 12.703l-1.95-1.142c-.167-.095-.239-.238-.239-.428V5.899c0-2.545 1.95-4.472 4.591-4.472 1 0 1.927.333 2.712.928L8.23 5.067c-.285.166-.428.404-.428.737v6.898zM12 15.128l-2.795-1.57v-3.33L12 8.658l2.795 1.57v3.33L12 15.128zm1.796 7.23c-1 0-1.927-.332-2.712-.927l4.686-2.712c.285-.166.428-.404.428-.737v-6.898l1.974 1.142c.167.095.238.238.238.428v5.233c0 2.545-1.974 4.472-4.614 4.472zm-5.637-5.303l-4.544-2.617c-1.308-.761-2.188-2.378-2.188-3.948A4.482 4.482 0 014.21 6.327v5.423c0 .333.143.571.428.738l5.947 3.449-1.95 1.118a.432.432 0 01-.476 0zm-.262 3.9c-2.688 0-4.662-2.021-4.662-4.519 0-.19.024-.38.047-.57l4.686 2.71c.286.167.571.167.856 0l5.97-3.448v2.26c0 .19-.07.333-.237.428l-4.543 2.616c-.619.357-1.356.523-2.117.523zm5.899 2.83a5.947 5.947 0 005.827-4.756C22.287 18.339 24 15.84 24 13.296c0-1.665-.713-3.282-1.998-4.448.119-.5.19-.999.19-1.498 0-3.401-2.759-5.947-5.946-5.947-.642 0-1.26.095-1.88.31A5.962 5.962 0 0010.205 0a5.947 5.947 0 00-5.827 4.757C1.713 5.447 0 7.945 0 10.49c0 1.666.713 3.283 1.998 4.448-.119.5-.19 1-.19 1.499 0 3.401 2.759 5.946 5.946 5.946.642 0 1.26-.095 1.88-.309a5.96 5.96 0 004.162 1.713z" />
        </svg>
      ) : id === "xai" ? (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor">
          <path d="M6.469 8.776L16.512 23h-4.464L2.005 8.776H6.47zm-.004 7.9l2.233 3.164L6.467 23H2l4.465-6.324zM22 2.582V23h-3.659V7.764L22 2.582zM22 1l-9.952 14.095-2.233-3.163L17.533 1H22z" />
        </svg>
      ) : id === "google" ? (
        <svg width={size} height={size} viewBox="0 0 24 24">
          <path d="M23 12.245c0-.905-.075-1.565-.236-2.25h-10.54v4.083h6.186c-.124 1.014-.797 2.542-2.294 3.569l-.021.136 3.332 2.53.23.022C21.779 18.417 23 15.593 23 12.245z" fill="#4285F4" />
          <path d="M12.225 23c3.03 0 5.574-.978 7.433-2.665l-3.542-2.688c-.948.648-2.22 1.1-3.891 1.1a6.745 6.745 0 01-6.386-4.572l-.132.011-3.465 2.628-.045.124C4.043 20.531 7.835 23 12.225 23z" fill="#34A853" />
          <path d="M5.84 14.175A6.65 6.65 0 015.463 12c0-.758.138-1.491.361-2.175l-.006-.147-3.508-2.67-.115.054A10.831 10.831 0 001 12c0 1.772.436 3.447 1.197 4.938l3.642-2.763z" fill="#FBBC05" />
          <path d="M12.225 5.253c2.108 0 3.529.892 4.34 1.638l3.167-3.031C17.787 2.088 15.255 1 12.225 1 7.834 1 4.043 3.469 2.197 7.062l3.63 2.763a6.77 6.77 0 016.398-4.572z" fill="#EB4335" />
        </svg>
      ) : (
        <svg width={size} height={size} viewBox="0 0 24 24">
          <path d="M16.493 17.4c.135-.52.08-.983-.161-1.338-.215-.328-.592-.519-1.05-.519l-8.663-.109a.148.148 0 01-.135-.082c-.027-.054-.027-.109-.027-.163.027-.082.108-.164.189-.164l8.744-.11c1.05-.054 2.153-.9 2.556-1.937l.511-1.31c.027-.055.027-.11.027-.164C17.92 8.91 15.66 7 12.942 7c-2.503 0-4.628 1.638-5.381 3.903a2.432 2.432 0 00-1.803-.491c-1.21.109-2.153 1.092-2.287 2.32-.027.328 0 .628.054.9C1.56 13.688 0 15.326 0 17.319c0 .19.027.355.027.545 0 .082.08.137.161.137h15.983c.08 0 .188-.055.215-.164l.107-.437" fill="#F38020" />
          <path d="M19.238 11.75h-.242c-.054 0-.108.054-.135.109l-.35 1.2c-.134.52-.08.983.162 1.338.215.328.592.518 1.05.518l1.855.11c.054 0 .108.027.135.082.027.054.027.109.027.163-.027.082-.108.164-.188.164l-1.91.11c-1.05.054-2.153.9-2.557 1.937l-.134.355c-.027.055.026.137.107.137h6.592c.081 0 .162-.055.162-.137.107-.41.188-.846.188-1.31-.027-2.62-2.153-4.777-4.762-4.777" fill="#FCAD32" />
        </svg>
      )}
    </span>
  );
}

/** Account-owned Cloud Ask Axo providers, accounts, cooldowns and routing inside Settings. */
export function ProvidersSettings({ url, escapeRef }: { url: string; escapeRef?: MutableRefObject<(() => boolean) | null> }) {
  const client = useMemo(() => new CloudProvidersClient(url), [url]);
  const [snapshot, setSnapshot] = useState<CloudProvidersSnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const [opened, setOpened] = useState<string | null>(null);

  useEffect(() => {
    if (!escapeRef) return;
    escapeRef.current = () => {
      if (!opened) return false;
      setOpened(null);
      return true;
    };
    return () => { escapeRef.current = null; };
  }, [escapeRef, opened]);

  useEffect(() => {
    const controller = new AbortController();
    setError(null);
    void client.get(controller.signal).then(value => {
      if (!controller.signal.aborted) setSnapshot(value);
    }).catch(error => {
      if (!controller.signal.aborted) setError(providerError(error));
    });
    return () => controller.abort();
  }, [client, revision]);

  const selected = snapshot?.providers.find(provider => provider.id === opened);
  const shared = { client, onSnapshot: setSnapshot };
  const connectedCount = snapshot?.providers.reduce((sum, item) => sum + item.accounts.filter(a => a.connected).length, 0) ?? 0;

  return (
    <div className="providers-settings">
      {error ? (
        <p className="apps-notice error" role="alert">
          {error} <button className="link" onClick={() => setRevision(value => value + 1)}>Try again</button>
        </p>
      ) : null}
      {snapshot ? selected ? (
        <ProviderPage key={selected.id} provider={selected} snapshot={snapshot} onBack={() => setOpened(null)} {...shared} />
      ) : (
        <>
          <header className="providers-header">
            <div>
              <h3>Providers</h3>
              <p className="providers-subtitle">Your accounts for Cloud Ask Axo. Add work or personal accounts separately.</p>
            </div>
            {connectedCount > 0 ? <span className="provider-pill connected">{connectedCount} connected</span> : null}
          </header>

          <div className="provider-cards">
            {cloudProviderOrder.map(id => {
              const provider = snapshot.providers.find(item => item.id === id);
              if (!provider) return null;
              const count = provider.accounts.length;
              const connected = provider.accounts.some(account => account.connected);
              const cooling = snapshot.cooldowns.some(item => item.targetKey.startsWith(`${provider.id}:`) && item.expiresAt > Date.now());
              return (
                <button key={id} className={`provider-card${connected ? " is-connected" : ""}`} onClick={() => setOpened(id)}>
                  <ProviderBadge id={provider.id} />
                  <span className="provider-card-copy">
                    <strong>{provider.label}</strong>
                    <small className={connected ? "connected" : ""}>
                      {connected ? <span className={`provider-dot${cooling ? " warning" : ""}`} aria-hidden="true" /> : null}
                      {count ? `${count} ${count === 1 ? "account" : "accounts"}` : "Add account"}
                    </small>
                  </span>
                  <Icon name="chevronRight" size={14} />
                </button>
              );
            })}
          </div>

          <Cooldowns snapshot={snapshot} {...shared} />
          <RoutingSettings snapshot={snapshot} {...shared} />
        </>
      ) : !error ? (
        <p className="settings-muted" role="status">Loading providers…</p>
      ) : null}
    </div>
  );
}

/** One in-flight action per form; cancelling or leaving can never publish a late result. */
function useAction() {
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice>(null);
  const action = useRef<AbortController | null>(null);
  useEffect(() => () => { action.current?.abort(); }, []);
  function cancel() { action.current?.abort(); action.current = null; setBusy(false); setNotice(null); }
  async function act<T>(work: (signal: AbortSignal) => Promise<T>, done: (value: T) => void) {
    if (action.current) return;
    const controller = new AbortController();
    action.current = controller; setBusy(true); setNotice(null);
    try {
      const value = await work(controller.signal);
      if (!controller.signal.aborted) done(value);
    } catch (error) {
      if (!controller.signal.aborted) setNotice({ error: true, text: providerError(error) });
    } finally {
      if (action.current === controller && !controller.signal.aborted) { action.current = null; setBusy(false); }
    }
  }
  return { busy, notice, setNotice, act, cancel };
}
function ActionNotice({ notice }: { notice: Notice }) {
  return notice ? <p className={notice.error ? "provider-notice warning" : "provider-notice"} role={notice.error ? "alert" : "status"}>{notice.text}</p> : null;
}

function ProviderPage({ provider, snapshot, onBack, ...shared }: Shared & { provider: CloudProvider; snapshot: CloudProvidersSnapshot; onBack: () => void }) {
  const [adding, setAdding] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { heading.current?.focus({ preventScroll: true }); }, []);
  const providerCooldowns = snapshot.cooldowns.filter(item => item.targetKey.startsWith(`${provider.id}:`));
  return (
    <div className="provider-detail-view">
      <div className="provider-nav-bar">
        <button className="circle-button provider-back-btn" onClick={onBack} aria-label="Back"><Icon name="chevronLeft" size={16} /></button>
        <nav className="provider-crumbs" aria-label="Breadcrumb">
          <button className="link" onClick={onBack}>Providers</button>
          <Icon name="chevronRight" size={12} />
          <span aria-current="page">{provider.label}</span>
        </nav>
      </div>

      <header className="provider-detail-hero">
        <ProviderBadge id={provider.id} large />
        <div className="provider-detail-hero-copy">
          <h3 ref={heading} tabIndex={-1}>{provider.label}</h3>
          <p>Use your {provider.label} accounts in Cloud Ask Axo. Each account has its own models and default thinking.</p>
        </div>
        <span className="provider-pill">{provider.accounts.length} {provider.accounts.length === 1 ? "account" : "accounts"}</span>
      </header>

      <section className="provider-accounts-section" aria-label={`${provider.label} accounts`}>
        <div className="provider-section-head">
          <h4>Accounts</h4>
          {!adding ? <button className="pill-button primary" onClick={() => setAdding(true)}>Add account</button> : null}
        </div>
        {provider.accounts.length ? (
          <div className="provider-accounts-list">
            {provider.accounts.map(account => <AccountRow key={account.accountId} account={account} cooldowns={snapshot.cooldowns} {...shared} />)}
          </div>
        ) : !adding ? (
          <div className="provider-empty-card">
            <p>No {provider.label} accounts connected yet.</p>
          </div>
        ) : null}

        <Cooldowns snapshot={{ ...snapshot, cooldowns: providerCooldowns }} {...shared} />
        {adding ? <AddAccount provider={provider} {...shared} onDone={() => setAdding(false)} onCancel={() => setAdding(false)} /> : null}
        <p className="sheet-note provider-footnote">Credentials stay with your Axo account, never in a chat or browser storage. Accounts on your computers are managed separately.</p>
      </section>
    </div>
  );
}

function authLabel(kind: CloudProviderAccount["authKind"]): string {
  return { apiKey: "API key", deviceCode: "Device sign-in", oauthCode: "OAuth", appOAuth: "ChatGPT App" }[kind];
}

function parsePolicyList(text: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of text.split(/[\n,]+/)) {
    const value = raw.trim();
    if (!value || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

function AccountRow({ account, cooldowns, client, onSnapshot }: Shared & { account: CloudProviderAccount; cooldowns: CloudProvidersSnapshot["cooldowns"] }) {
  const { busy, notice, setNotice, act } = useAction();
  const [renaming, setRenaming] = useState(false);
  const [policyOpen, setPolicyOpen] = useState(false);
  const [label, setLabel] = useState(account.label);
  const [model, setModel] = useState(account.defaultModel?.model ?? "");
  const [thinking, setThinking] = useState(account.defaultModel?.thinking ?? "");
  const [allowedText, setAllowedText] = useState(account.modelPolicy.allowed.join("\n"));
  const [forbiddenText, setForbiddenText] = useState(account.modelPolicy.forbidden.join("\n"));
  const policyKey = JSON.stringify(account.modelPolicy);
  useEffect(() => {
    setAllowedText(account.modelPolicy.allowed.join("\n"));
    setForbiddenText(account.modelPolicy.forbidden.join("\n"));
  }, [policyKey]);
  const identity = { provider: account.provider, accountId: account.accountId };
  const parsed = cloudProviderTargetSchema.safeParse({ ...identity, model: model.trim(), ...(thinking ? { thinking } : {}) });
  const allowed = parsePolicyList(allowedText);
  const forbidden = parsePolicyList(forbiddenText);
  const policyInvalid = [...allowed, ...forbidden].some(pattern => !cloudModelPatternSchema.safeParse(pattern).success)
    || allowed.length > CLOUD_MODEL_POLICY_LIMITS.maxPatternsPerList
    || forbidden.length > CLOUD_MODEL_POLICY_LIMITS.maxPatternsPerList;
  const policySummary = account.modelPolicy.allowed.length === 0 && account.modelPolicy.forbidden.length === 0
    ? "No restriction"
    : `${account.modelPolicy.allowed.length ? `${account.modelPolicy.allowed.length} allowed` : "All allowed"}${account.modelPolicy.forbidden.length ? ` · ${account.modelPolicy.forbidden.length} forbidden` : ""}`;
  const availableModels = account.models.filter(item => cloudModelPolicyAllows(account.modelPolicy, item.id));
  const savePolicy = (clear = false) => {
    const nextAllowed = clear ? [] : allowed;
    const nextForbidden = clear ? [] : forbidden;
    void act(
      signal => client.change({ op: "setModelPolicy", ...identity, allowed: nextAllowed, forbidden: nextForbidden }, signal),
      snapshot => {
        onSnapshot(snapshot);
        setAllowedText(nextAllowed.join("\n"));
        setForbiddenText(nextForbidden.join("\n"));
        setNotice({ error: false, text: clear ? "Model policy cleared." : "Model policy saved." });
      },
    );
  };
  const saveDefault = (clear = false) => act(signal => client.change({ op: "setAccountDefault", ...identity, model: clear ? null : model.trim(), ...(!clear && parsed.success && parsed.data.thinking ? { thinking: parsed.data.thinking } : {}) }, signal), snapshot => {
    onSnapshot(snapshot);
    if (clear) { setModel(""); setThinking(""); }
    setNotice({ error: false, text: "Account default saved." });
  });
  function remove() {
    if (!window.confirm(`Remove ${account.label}? Cloud Ask Axo can no longer use this account. Any routing choices using it will be removed. Its saved credential will be removed.`)) return;
    void act(signal => client.change({ op: "disconnect", ...identity }, signal), onSnapshot);
  }
  return (
    <div className="provider-account" role="group" aria-label={account.label} aria-busy={busy}>
      <div className="provider-account-row">
        <span className={`mac-dot ${account.connected ? "online" : ""}`} aria-label={account.connected ? "Connected" : "Disconnected"} title={account.connected ? "Connected" : "Disconnected"} />
        <span className="provider-account-copy">
          <strong>{account.label}</strong>
          <small>
            <span className="provider-auth">{authLabel(account.authKind)}</span>
            {account.keyHint ? <span className="provider-meta-item">{account.keyHint}</span> : null}
            {account.baseUrl ? <span className="provider-meta-url" title={account.baseUrl}>{account.baseUrl}</span> : null}
          </small>
        </span>
        <AccountCooldownBadge account={account} cooldowns={cooldowns} />
        <div className="provider-row-actions">
          <button className="pill-button" disabled={busy} onClick={() => void act(async signal => { await client.test(account.provider, account.accountId, signal); return client.get(signal); }, snapshot => { onSnapshot(snapshot); setNotice({ error: false, text: "Connection works." }); })}>Test</button>
          <button className="pill-button" disabled={busy} onClick={() => { setLabel(account.label); setRenaming(!renaming); }}>Rename</button>
          <button className="plain-icon-button" aria-label={`Remove ${account.label}`} disabled={busy} onClick={remove}><Icon name="close" size={16} /></button>
        </div>
      </div>

      {renaming ? (
        <form className="provider-form provider-inline" onSubmit={event => {
          event.preventDefault();
          void act(signal => client.change({ op: "rename", ...identity, label: label.trim() }, signal), snapshot => { onSnapshot(snapshot); setRenaming(false); });
        }}>
          <label>Account name<input autoFocus required maxLength={128} value={label} disabled={busy} onChange={event => setLabel(event.target.value)} /></label>
          <div className="provider-actions">
            <button className="pill-button primary" disabled={busy || !label.trim()}>Save name</button>
            <button className="pill-button" type="button" onClick={() => setRenaming(false)}>Cancel</button>
          </div>
        </form>
      ) : null}

      {account.expiresAt ? (
        <p className="sheet-note provider-account-meta">{account.expiresAt <= Date.now() ? "Sign-in expired" : `Expires ${new Date(account.expiresAt).toLocaleString()}`}</p>
      ) : null}

      <details className="provider-account-default">
        <summary>Account default{account.defaultModel ? ` · ${account.defaultModel.model}${account.defaultModel.thinking ? ` · ${account.defaultModel.thinking}` : ""}` : " · Provider default"}</summary>
        <form className="provider-form" onSubmit={event => { event.preventDefault(); if (parsed.success) void saveDefault(); }}>
          <ModelFields models={availableModels} model={model} thinking={thinking} onModel={setModel} onThinking={setThinking} disabled={busy || !account.connected} />
          <div className="provider-actions">
            <button className="pill-button primary" disabled={busy || !account.connected || !parsed.success}>Save account default</button>
            {account.defaultModel ? <button className="pill-button" type="button" disabled={busy} onClick={() => void saveDefault(true)}>Clear account default</button> : null}
          </div>
        </form>
      </details>
      <div className="provider-account-default provider-account-policy">
        <button type="button" className="provider-policy-toggle" aria-expanded={policyOpen} onClick={() => setPolicyOpen(!policyOpen)}>
          Model policy · {policySummary}
        </button>
        {policyOpen ? (
          <form className="provider-form" onSubmit={event => { event.preventDefault(); if (!policyInvalid) savePolicy(); }}>
            <label>Allowed models (optional allowlist)
              <textarea rows={2} value={allowedText} disabled={busy || !account.connected} placeholder="e.g. claude-opus-*, @cf/meta/*" onChange={event => setAllowedText(event.target.value)} />
            </label>
            <label>Forbidden models (denylist)
              <textarea rows={2} value={forbiddenText} disabled={busy || !account.connected} placeholder="e.g. gpt-5.*, workers-ai/@cf/mistral/*" onChange={event => setForbiddenText(event.target.value)} />
            </label>
            <p className="provider-detail">One model id or glob per line or comma. <code>*</code> matches any characters and <code>?</code> matches one; matching is case-sensitive. Forbidden always wins over allowed. Leave both empty for no restriction.</p>
            {policyInvalid ? <p className="provider-notice warning" role="alert">Use model ids or globs without spaces (max {CLOUD_MODEL_POLICY_LIMITS.maxPatternChars} chars, {CLOUD_MODEL_POLICY_LIMITS.maxPatternsPerList} patterns per list).</p> : null}
            <div className="provider-actions">
              <button className="pill-button primary" disabled={busy || !account.connected || policyInvalid}>Save model policy</button>
              {account.modelPolicy.allowed.length || account.modelPolicy.forbidden.length ? <button className="pill-button" type="button" disabled={busy} onClick={() => savePolicy(true)}>Clear restriction</button> : null}
            </div>
          </form>
        ) : null}
      </div>
      <ActionNotice notice={notice} />
    </div>
  );
}

function AddAccount({ provider, client, onSnapshot, onDone, onCancel }: Shared & { provider: CloudProvider; onDone: () => void; onCancel: () => void }) {
  const { busy, notice, setNotice, act, cancel } = useAction();
  const [label, setLabel] = useState("");
  const [method, setMethod] = useState<"choose" | "apiKey">("choose");
  const [apiKey, setApiKey] = useState("");
  const [cfAccountId, setCfAccountId] = useState("");
  const [cfGatewayId, setCfGatewayId] = useState("default");
  const [code, setCode] = useState("");
  const [login, setLogin] = useState<CloudProviderLogin | null>(null);
  const isCloudflare = provider.id === "cloudflare";
  const trimmedAccountId = cfAccountId.trim();
  const trimmedGatewayId = cfGatewayId.trim();
  const cfValid = !isCloudflare || (
    (!trimmedAccountId || /^[a-f0-9]{32}$/i.test(trimmedAccountId)) &&
    (!trimmedGatewayId || /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(trimmedGatewayId))
  );
  const complete = useRef((snapshot: CloudProvidersSnapshot) => { onSnapshot(snapshot); onDone(); });
  complete.current = snapshot => { setApiKey(""); setCfAccountId(""); setCfGatewayId("default"); setCode(""); onSnapshot(snapshot); onDone(); };
  const stop = () => { cancel(); setApiKey(""); setCfAccountId(""); setCfGatewayId("default"); setCode(""); setLogin(null); onCancel(); };
  useEffect(() => {
    if (!login) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const expire = () => {
      controller.abort(); cancel(); setCode(""); setLogin(null);
      setNotice({ error: true, text: "Sign-in expired. Sign in again to get a new code." });
    };
    const expiry = setTimeout(expire, Math.max(0, login.expiresAt - Date.now()));
    const poll = async () => {
      try {
        const result = await client.poll(provider.id, login.flowId, controller.signal);
        if (controller.signal.aborted) return;
        if (Date.now() >= login.expiresAt) return expire();
        if (result.status === "connected") {
          const snapshot = await client.get(controller.signal);
          if (!controller.signal.aborted) complete.current(snapshot);
        } else timer = setTimeout(poll, Math.max(250, result.intervalMs));
      } catch (error) {
        if (!controller.signal.aborted) { setLogin(null); setNotice({ error: true, text: providerError(error) }); }
      }
    };
    if (login.kind === "deviceCode") timer = setTimeout(poll, Math.max(250, login.intervalMs));
    return () => { controller.abort(); clearTimeout(timer); clearTimeout(expiry); };
  }, [login, client, provider.id]);

  return (
    <section className="provider-add provider-panel" aria-label="Add account" aria-busy={busy}>
      <div className="provider-add-header">
        <h4>Add account</h4>
        <button className="link" type="button" onClick={stop}>{login ? "Cancel sign-in" : "Cancel"}</button>
      </div>
      {!login ? (
        <div className="provider-form">
          <label>Account name<input autoFocus maxLength={128} placeholder="Personal, Work…" value={label} disabled={busy} onChange={event => setLabel(event.target.value)} /></label>
          {method === "choose" ? (
            <div className="provider-methods">
              {provider.supportsDeviceLogin || provider.supportsOAuthCodeLogin ? (
                <button className="provider-method-btn" disabled={busy} onClick={() => void act(signal => client.start(provider.id, signal, label), setLogin)}>
                  <Icon name="person" size={16} />
                  <span>{busy ? "Starting…" : provider.supportsDeviceLogin ? "Sign in with device code" : "Sign in with OAuth"}</span>
                  <Icon name="chevronRight" size={14} />
                </button>
              ) : null}
              {provider.supportsApiKey ? (
                <button className="provider-method-btn" disabled={busy} onClick={() => setMethod("apiKey")}>
                  <Icon name="plug" size={16} />
                  <span>{isCloudflare ? "Use API token" : "Use API key"}</span>
                  <Icon name="chevronRight" size={14} />
                </button>
              ) : null}
            </div>
          ) : (
            <form className="provider-form" onSubmit={event => {
              event.preventDefault(); const credential = apiKey.trim();
              if (!credential || /\s/.test(credential) || !cfValid) return;
              setApiKey("");
              void act(signal => client.change({
                op: "connectApiKey",
                provider: provider.id,
                apiKey: credential,
                ...(label.trim() ? { label: label.trim() } : {}),
                ...(isCloudflare && trimmedAccountId ? { cloudflareAccountId: trimmedAccountId } : {}),
                ...(isCloudflare && trimmedGatewayId ? { cloudflareGatewayId: trimmedGatewayId } : {}),
              }, signal), value => complete.current(value));
            }}>
              <label>{isCloudflare ? "Cloudflare API token" : "API key"}<input autoFocus type="password" autoComplete="off" autoCapitalize="off" spellCheck={false} required maxLength={8192} disabled={busy} value={apiKey} onChange={event => setApiKey(event.target.value)} /></label>
              {isCloudflare ? (
                <>
                  <div className="provider-default-fields">
                    <label>Account ID<input autoComplete="off" autoCapitalize="off" spellCheck={false} maxLength={32} placeholder="32-char hex (optional if 1 account)" disabled={busy} value={cfAccountId} onChange={event => setCfAccountId(event.target.value)} /></label>
                    <label>Gateway ID<input autoComplete="off" autoCapitalize="off" spellCheck={false} maxLength={64} placeholder="default" disabled={busy} value={cfGatewayId} onChange={event => setCfGatewayId(event.target.value)} /></label>
                  </div>
                  <p className="provider-detail">Create a Cloudflare API token with <code>Account → AI Gateway → Run</code> permission. Find your Account ID in the Cloudflare dashboard URL.</p>
                </>
              ) : null}
              <div className="provider-actions">
                <button className="pill-button primary" disabled={busy || !apiKey.trim() || /\s/.test(apiKey.trim()) || !cfValid}>{busy ? "Connecting…" : "Connect"}</button>
              </div>
            </form>
          )}
        </div>
      ) : (
        <div className="provider-form">
          {login.kind === "deviceCode" ? (
            <>
              <p className="provider-detail">Open the sign-in page and enter this code:</p>
              <DeviceCode code={login.userCode} />
              <div className="provider-actions">
                <a className="pill-button primary" href={login.verificationUrl} target="_blank" rel="noopener noreferrer">Open sign-in page<Icon name="chevronRight" size={14} /></a>
              </div>
              <p className="provider-detail" role="status">Waiting for approval… This page connects automatically.</p>
            </>
          ) : (
            <>
              <div className="provider-actions">
                <a className="pill-button primary" href={login.authorizeUrl} target="_blank" rel="noopener noreferrer">Open sign-in page<Icon name="chevronRight" size={14} /></a>
              </div>
              <form className="provider-form" onSubmit={event => {
                event.preventDefault(); const authorization = code.trim(); if (!authorization) return;
                setCode(""); void act(signal => client.change({ op: "completeLogin", provider: provider.id, flowId: login.flowId, code: authorization }, signal), value => complete.current(value));
              }}>
                <label>Authorization code<input autoFocus type="password" autoComplete="off" autoCapitalize="off" spellCheck={false} required maxLength={8192} disabled={busy} value={code} onChange={event => setCode(event.target.value)} /></label>
                <p className="provider-detail">After approving, paste the code from the sign-in page here.</p>
                <button className="pill-button primary" disabled={busy || !code.trim()}>{busy ? "Connecting…" : "Complete sign-in"}</button>
              </form>
            </>
          )}
          <p className="provider-detail">Expires {new Date(login.expiresAt).toLocaleTimeString()}.</p>
        </div>
      )}
      <p className="sheet-note">{login ? "Only enter this code if you started this sign-in." : "Add another account without replacing any existing account."}</p>
      <ActionNotice notice={notice} />
    </section>
  );
}

function DeviceCode({ code }: { code: string }) {
  const input = useRef<HTMLInputElement>(null);
  const [status, setStatus] = useState<"idle" | "copied" | "manual">("idle");
  async function copy() {
    input.current?.focus(); input.current?.select();
    try { await navigator.clipboard.writeText(code); setStatus("copied"); } catch { setStatus("manual"); }
  }
  return (
    <div className="provider-device-code">
      <input ref={input} className="provider-code" aria-label="Device sign-in code" readOnly value={code} onFocus={event => event.currentTarget.select()} onClick={event => event.currentTarget.select()} />
      <button className="pill-button" onClick={() => void copy()}>Copy code</button>
      {status !== "idle" ? <p className="provider-detail" role="status">{status === "copied" ? "Code copied." : "Copy isn’t available here. Select the code above and copy it manually."}</p> : null}
    </div>
  );
}

function AccountCooldownBadge({ account, cooldowns }: { account: CloudProviderAccount; cooldowns: CloudProvidersSnapshot["cooldowns"] }) {
  const [now, setNow] = useState(Date.now());
  const accountCooldowns = cooldowns.filter(item => item.targetKey.startsWith(`${account.provider}:${account.accountId}:`));
  useEffect(() => {
    if (!accountCooldowns.length) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [accountCooldowns.length]);
  const active = accountCooldowns.filter(item => item.expiresAt > now);
  if (!active.length) return null;
  const earliest = Math.min(...active.map(item => item.expiresAt));
  return <span className="provider-auth provider-cooldown-badge" role="status" title={active.map(item => item.reason).join("; ")}>Cooling down · {Math.ceil((earliest - now) / 1000)}s</span>;
}

function ThinkingField({ value, onChange, disabled }: { value: string; onChange: (value: string) => void; disabled?: boolean }) {
  return (
    <label>Thinking
      <select aria-label="Thinking" value={value} disabled={disabled} onChange={event => onChange(event.target.value)}>
        <option value="">Provider default</option>
        {cloudThinkingLevels.map(level => <option key={level} value={level}>{level === "xhigh" ? "Extra high" : level[0].toUpperCase() + level.slice(1)}</option>)}
      </select>
    </label>
  );
}

function ModelFields({ models, model, thinking, onModel, onThinking, disabled }: {
  models: CloudProviderAccount["models"]; model: string; thinking: string; onModel: (value: string) => void; onThinking: (value: string) => void; disabled?: boolean;
}) {
  const [custom, setCustom] = useState(() => !!model && !models.some(item => item.id === model));
  const [open, setOpen] = useState(false);
  const [popoverStyle, setPopoverStyle] = useState<CSSProperties | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const labelId = useId();

  useLayoutEffect(() => {
    if (!open) { setPopoverStyle(null); return; }
    const updatePosition = () => {
      const trigger = triggerRef.current;
      if (!trigger) return;
      const rect = trigger.getBoundingClientRect();
      const margin = 8;
      const gap = 6;
      const width = Math.min(420, Math.max(rect.width, 300), window.innerWidth - margin * 2);
      const left = Math.max(margin, Math.min(rect.left, window.innerWidth - width - margin));
      const spaceBelow = window.innerHeight - rect.bottom - gap - margin;
      const spaceAbove = rect.top - gap - margin;
      const openAbove = spaceBelow < 220 && spaceAbove > spaceBelow;
      const maxHeight = Math.min(340, Math.max(150, openAbove ? spaceAbove : spaceBelow));
      setPopoverStyle(openAbove
        ? { position: "fixed", left, bottom: window.innerHeight - rect.top + gap, top: "auto", right: "auto", width, maxHeight }
        : { position: "fixed", left, top: rect.bottom + gap, bottom: "auto", right: "auto", width, maxHeight });
    };
    updatePosition();
    const onScroll = (event: Event) => {
      if (popoverRef.current?.contains(event.target as Node)) return;
      updatePosition();
    };
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onOutside = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!rootRef.current?.contains(target) && !popoverRef.current?.contains(target)) setOpen(false);
    };
    window.addEventListener("pointerdown", onOutside);
    return () => window.removeEventListener("pointerdown", onOutside);
  }, [open]);

  const options = useMemo<ModelSearchOption[]>(() => models.map(item => ({
    key: item.id,
    id: item.id,
    label: item.label,
    detail: item.label !== item.id ? item.id : undefined,
    searchText: item.label !== item.id ? `${item.label} ${item.id}` : item.id,
    selected: !custom && model === item.id,
    disabled,
  })), [models, custom, model, disabled]);

  const selectedLabel = custom
    ? "Custom model…"
    : models.find(item => item.id === model)?.label ?? (model || "Choose model");

  const portalHost = open ? (rootRef.current?.closest("dialog") ?? document.body) : null;

  return (
    <>
      <div className="provider-default-fields">
        <div className="provider-model-field" ref={rootRef}>
          <span className="provider-field-label" id={labelId}>Model</span>
          <button
            ref={triggerRef}
            type="button"
            className={`provider-model-trigger${!model && !custom ? " is-placeholder" : ""}`}
            aria-label="Model"
            aria-labelledby={labelId}
            aria-haspopup="dialog"
            aria-expanded={open}
            title={selectedLabel}
            disabled={disabled}
            onClick={() => setOpen(value => !value)}
          >
            <span className="provider-model-trigger-label">{selectedLabel}</span>
            <Icon name="chevronDown" size={12} />
          </button>
          {open && portalHost ? createPortal(
            <div
              ref={popoverRef}
              className="host-menu model-menu provider-model-popover"
              role="dialog"
              aria-label="Choose model"
              style={popoverStyle ?? { visibility: "hidden" }}
            >
              <ModelSearchList
                options={options}
                placeholder="Search model…"
                emptyMessage="No catalog models available."
                footerAction={{
                  label: "Custom model…",
                  detail: "Enter any model ID manually",
                  selected: custom,
                  disabled,
                  onSelect: () => {
                    setCustom(true);
                    onModel("");
                    setOpen(false);
                  },
                }}
                onSelect={option => {
                  setCustom(false);
                  onModel(option.id);
                  setOpen(false);
                  triggerRef.current?.focus({ preventScroll: true });
                }}
                onEscape={() => {
                  setOpen(false);
                  triggerRef.current?.focus({ preventScroll: true });
                }}
              />
            </div>,
            portalHost,
          ) : null}
        </div>
        <ThinkingField value={thinking} onChange={onThinking} disabled={disabled} />
      </div>
      {custom ? <label>Custom model ID<input autoFocus required maxLength={256} autoComplete="off" autoCapitalize="off" spellCheck={false} value={model} disabled={disabled} onChange={event => onModel(event.target.value)} /></label> : null}
    </>
  );
}

function firstTarget(snapshot: CloudProvidersSnapshot): CloudProviderTarget | null {
  for (const provider of snapshot.providers) {
    for (const account of provider.accounts) {
      if (account.connected && (account.defaultModel || account.models.length)) return { provider: provider.id, accountId: account.accountId, model: account.defaultModel?.model ?? account.models[0].id, ...(account.defaultModel?.thinking ? { thinking: account.defaultModel.thinking } : {}) };
    }
  }
  return null;
}
function validTarget(snapshot: CloudProvidersSnapshot, target: CloudProviderTarget | null): boolean {
  return !!target && !!cloudTarget(snapshot, target.provider, target.accountId, target.model, target.thinking ?? "");
}

function TargetFields({ snapshot, value, onChange, disabled }: { snapshot: CloudProvidersSnapshot; value: CloudProviderTarget | null; onChange: (value: CloudProviderTarget) => void; disabled: boolean }) {
  const accounts = snapshot.providers.flatMap(provider => provider.accounts.filter(account => account.connected).map(account => ({ provider, account })));
  const selected = accounts.find(item => item.provider.id === value?.provider && item.account.accountId === value.accountId);
  const allowedModels = selected ? selected.account.models.filter(item => cloudModelPolicyAllows(selected.account.modelPolicy, item.id)) : [];
  const accountKey = value ? `${value.provider}:${value.accountId}` : "";
  return (
    <div className="provider-form provider-target">
      <label>Account
        <select aria-label="Account" value={accountKey} disabled={disabled} onChange={event => {
          const item = accounts.find(item => `${item.provider.id}:${item.account.accountId}` === event.target.value);
          if (item) {
            const models = item.account.models.filter(model => cloudModelPolicyAllows(item.account.modelPolicy, model.id));
            const preferred = item.account.defaultModel && cloudModelPolicyAllows(item.account.modelPolicy, item.account.defaultModel.model) ? item.account.defaultModel : null;
            onChange({ provider: item.provider.id, accountId: item.account.accountId, model: preferred?.model ?? models[0]?.id ?? "", ...(preferred?.thinking ? { thinking: preferred.thinking } : {}) });
          }
        }}>
          <option value="" disabled>Choose account</option>
          {value && !selected ? <option value={accountKey} disabled>Account unavailable</option> : null}
          {accounts.map(({ provider, account }) => <option key={account.accountId} value={`${provider.id}:${account.accountId}`}>{provider.label} · {account.label}</option>)}
        </select>
      </label>
      <ModelFields key={accountKey} models={allowedModels} model={value?.model ?? ""} thinking={value?.thinking ?? ""} disabled={disabled || !selected} onModel={model => { if (value) onChange({ ...value, model }); }} onThinking={thinking => {
        if (value) { const { thinking: _, ...target } = value; onChange({ ...target, ...(thinking ? { thinking: thinking as CloudProviderTarget["thinking"] } : {}) }); }
      }} />
    </div>
  );
}

function RoutingSettings({ snapshot, client, onSnapshot }: Shared & { snapshot: CloudProvidersSnapshot }) {
  const { busy, notice, setNotice, act } = useAction();
  const selection = snapshot.defaultSelection;
  const [mode, setMode] = useState<"auto" | "pinned">(selection?.mode ?? "auto");
  const [pinned, setPinned] = useState<CloudProviderTarget | null>(selection?.mode === "pinned" ? selection : firstTarget(snapshot));
  const [policy, setPolicy] = useState(snapshot.fallbackPolicy);
  const [primaryKey, setPrimaryKey] = useState("primary");
  const [fallbackKeys, setFallbackKeys] = useState<string[]>(() => snapshot.fallbackPolicy.fallbacks.map(() => crypto.randomUUID()));
  const heading = useId();
  const selectionSignature = JSON.stringify(selection);
  const policySignature = JSON.stringify(snapshot.fallbackPolicy);
  // Each server value owns only its own draft. Other saves and snapshot refreshes must not reset it.
  useEffect(() => {
    setMode(selection?.mode ?? "auto");
    setPinned(selection?.mode === "pinned" ? selection : firstTarget(snapshot));
  }, [selectionSignature]);
  useEffect(() => {
    setPolicy(snapshot.fallbackPolicy);
    setPrimaryKey(crypto.randomUUID());
    setFallbackKeys(snapshot.fallbackPolicy.fallbacks.map(() => crypto.randomUUID()));
  }, [policySignature]);
  const targets = [...(policy.primary ? [policy.primary] : []), ...policy.fallbacks];
  const duplicate = new Set(targets.map(cloudProviderTargetKey)).size !== targets.length;
  const validPolicy = targets.every(target => validTarget(snapshot, target)) && !duplicate;
  const saveSelection = (clear = false) => act(signal => client.change({ op: "setDefaultSelection", defaultSelection: clear ? null : mode === "auto" ? { mode: "auto" } : pinned ? { ...pinned, mode: "pinned" } : null }, signal), value => {
    onSnapshot(value);
    if (clear) setMode("auto");
    setNotice({ error: false, text: "Conversation default saved." });
  });
  function updateFallback(index: number, value: CloudProviderTarget) { setPolicy({ ...policy, fallbacks: policy.fallbacks.map((target, position) => position === index ? value : target) }); }
  function promoteFirstFallback() {
    const [primary, ...rest] = policy.fallbacks;
    if (!primary) return;
    setPolicy({ ...policy, primary, fallbacks: policy.primary ? [policy.primary, ...rest] : rest });
    const [firstKey, ...restKeys] = fallbackKeys;
    setFallbackKeys(policy.primary ? [primaryKey, ...restKeys] : restKeys);
    setPrimaryKey(firstKey);
  }
  function move(index: number, direction: number) {
    if (index === 0 && direction === -1) return promoteFirstFallback();
    const fallbacks = [...policy.fallbacks], keys = [...fallbackKeys];
    [fallbacks[index], fallbacks[index + direction]] = [fallbacks[index + direction], fallbacks[index]];
    [keys[index], keys[index + direction]] = [keys[index + direction], keys[index]];
    setPolicy({ ...policy, fallbacks }); setFallbackKeys(keys);
  }
  function removeFallback(index: number) {
    setPolicy({ ...policy, fallbacks: policy.fallbacks.filter((_, position) => position !== index) });
    setFallbackKeys(fallbackKeys.filter((_, position) => position !== index));
  }
  function addFallback() {
    const target = firstTarget(snapshot);
    if (!target) return;
    setPolicy({ ...policy, fallbacks: [...policy.fallbacks, target] });
    setFallbackKeys([...fallbackKeys, crypto.randomUUID()]);
  }

  return (
    <section className="provider-routing" aria-labelledby={heading}>
      <div className="provider-routing-head">
        <h2 id={heading}>Cloud routing</h2>
        <p className="provider-detail">Auto starts with your primary route. A pinned model starts with that account instead. When fallback is enabled, both try your fallbacks in order if a route is unavailable.</p>
      </div>

      <form className="provider-form provider-panel" onSubmit={event => { event.preventDefault(); void saveSelection(); }}>
        <h3>New conversations</h3>
        <label>Default selection
          <select aria-label="Default selection" value={mode} disabled={busy} onChange={event => setMode(event.target.value as "auto" | "pinned")}>
            <option value="auto">Auto</option>
            <option value="pinned">Pinned model</option>
          </select>
        </label>
        {mode === "pinned" ? <TargetFields snapshot={snapshot} value={pinned} onChange={setPinned} disabled={busy} /> : null}
        <div className="provider-card-footer">
          <p className="sheet-note" role="status">{selection ? selection.mode === "auto" ? "Current default: Auto" : `Current default: ${snapshot.providers.find(provider => provider.id === selection.provider)?.accounts.find(account => account.accountId === selection.accountId)?.label ?? "Unavailable account"} · ${selection.model}` : "No cloud default selected."} Existing conversations stay unchanged.</p>
          <div className="provider-actions">
            {selection ? <button className="pill-button" type="button" disabled={busy} onClick={() => void saveSelection(true)}>Clear default</button> : null}
            <button className="pill-button primary" disabled={busy || mode === "pinned" && !validTarget(snapshot, pinned)}>Save default</button>
          </div>
        </div>
      </form>

      <form className="provider-form provider-panel provider-policy" onSubmit={event => {
        event.preventDefault(); if (!validPolicy) return;
        void act(signal => client.change({ op: "setFallbackPolicy", fallbackPolicy: policy }, signal), value => { onSnapshot(value); setNotice({ error: false, text: "Routing policy saved." }); });
      }}>
        <div className="provider-policy-top">
          <h3>Auto policy</h3>
          <label className="provider-toggle">
            <input type="checkbox" checked={policy.enabled} disabled={busy} onChange={event => setPolicy({ ...policy, enabled: event.target.checked })} />
            Enable automatic fallback
          </label>
        </div>
        <ThinkingField value={policy.thinking ?? ""} disabled={busy} onChange={thinking => { const { thinking: _, ...rest } = policy; setPolicy({ ...rest, ...(thinking ? { thinking: thinking as CloudProviderTarget["thinking"] } : {}) }); }} />
        <label>Cooldown (seconds)
          <input type="number" min={1} max={86400} step={1} placeholder="Provider default" disabled={busy} value={policy.cooldownMs === undefined ? "" : policy.cooldownMs / 1000} onChange={event => { const { cooldownMs: _, ...rest } = policy; setPolicy(event.target.value === "" ? rest : { ...rest, cooldownMs: Number(event.target.value) * 1000 }); }} />
        </label>
        <p className="sheet-note provider-policy-note">Thinking above applies when a route has no thinking override.</p>
        <fieldset className="provider-route">
          <legend>Primary</legend>
          <TargetFields key={primaryKey} snapshot={snapshot} value={policy.primary} onChange={primary => setPolicy({ ...policy, primary })} disabled={busy} />
          {!policy.primary ? <p className="sheet-note">No primary configured. Choose a primary account and model; no account is selected implicitly.</p> : null}
          <div className="provider-actions">
            {policy.primary ? <button className="pill-button" type="button" disabled={busy} onClick={() => setPolicy({ ...policy, primary: null })}>Remove primary</button> : null}
            <button className="pill-button" type="button" aria-label="Move primary down" disabled={busy || !policy.fallbacks.length} onClick={promoteFirstFallback}>Move down</button>
          </div>
        </fieldset>
        {policy.fallbacks.length ? (
          <ol className="provider-fallbacks">
            {policy.fallbacks.map((target, index) => (
              <li key={fallbackKeys[index]}>
                <fieldset className="provider-route">
                  <legend>Fallback {index + 1}</legend>
                  <TargetFields snapshot={snapshot} value={target} onChange={value => updateFallback(index, value)} disabled={busy} />
                  <div className="provider-actions">
                    <button className="pill-button" type="button" aria-label={`Move fallback ${index + 1} up`} disabled={busy} onClick={() => move(index, -1)}>Move up</button>
                    <button className="pill-button" type="button" aria-label={`Move fallback ${index + 1} down`} disabled={busy || index === policy.fallbacks.length - 1} onClick={() => move(index, 1)}>Move down</button>
                    <button className="pill-button" type="button" aria-label={`Remove fallback ${index + 1}`} disabled={busy} onClick={() => removeFallback(index)}>Remove</button>
                  </div>
                </fieldset>
              </li>
            ))}
          </ol>
        ) : null}
        {duplicate ? <p className="provider-notice warning" role="alert">Choose a different account or model for each route.</p> : null}
        <div className="provider-policy-footer">
          <button className="pill-button" type="button" disabled={busy || !firstTarget(snapshot) || policy.fallbacks.length >= 64} onClick={addFallback}>Add fallback</button>
          <button className="pill-button primary" disabled={busy || !validPolicy}>Save routing policy</button>
        </div>
      </form>
      <ActionNotice notice={notice} />
    </section>
  );
}

function Cooldowns({ snapshot, client, onSnapshot }: Shared & { snapshot: CloudProvidersSnapshot }) {
  const { busy, notice, act } = useAction();
  const [now, setNow] = useState(Date.now());
  useEffect(() => { if (!snapshot.cooldowns.length) return; const timer = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(timer); }, [snapshot.cooldowns.length]);
  const active = snapshot.cooldowns.filter(cooldown => cooldown.expiresAt > now);
  if (!active.length) return null;
  return (
    <section className="provider-cooldowns" aria-label="Model cooldowns">
      <header>
        <h2>Cooling down <span className="provider-auth provider-cooldown-badge">{active.length}</span></h2>
        <button className="link" disabled={busy} onClick={() => void act(signal => client.change({ op: "clearCooldowns" }, signal), onSnapshot)}>Clear all cooldowns</button>
      </header>
      <div className="provider-cooldown-list">
        {active.map(cooldown => {
          const [provider, accountId, ...model] = cooldown.targetKey.split(":");
          const account = snapshot.providers.find(item => item.id === provider)?.accounts.find(item => item.accountId === accountId);
          const modelId = model.join(":");
          const parsed = cloudProviderTargetSchema.safeParse({ provider, accountId, model: modelId });
          return (
            <div className="provider-cooldown-row" key={cooldown.targetKey}>
              <span className="provider-account-copy">
                <strong>{account?.label ?? "Account"} · {modelId}</strong>
                <small>{cooldown.reason} · {Math.ceil((cooldown.expiresAt - now) / 1000)}s left</small>
              </span>
              {parsed.success ? (
                <button className="pill-button" aria-label={`Clear cooldown for ${account?.label ?? "Account"} ${modelId}`} disabled={busy} onClick={() => void act(signal => client.change({ op: "clearCooldowns", target: parsed.data }, signal), onSnapshot)}>Clear</button>
              ) : null}
            </div>
          );
        })}
      </div>
      <ActionNotice notice={notice} />
    </section>
  );
}
