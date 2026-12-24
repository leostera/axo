import { useEffect, useId, useMemo, useRef, useState } from "react";
import { cloudProviderTargetKey, cloudProviderTargetSchema, type CloudProvider, type CloudProviderAccount, type CloudProviderLogin, type CloudProvidersSnapshot, type CloudProviderTarget } from "@axo/protocol";
import { Icon } from "./icons.tsx";
import { CloudProvidersClient, cloudTarget, cloudProviderOrder, cloudThinkingLevels, providerError } from "./providers.ts";
import "./providers-settings.css";

type Shared = { client: CloudProvidersClient; onSnapshot: (snapshot: CloudProvidersSnapshot) => void };
type Notice = { error: boolean; text: string } | null;

/** Providers mirrors Apps: a card per service, then its named accounts and Add account. */
export function ProvidersSettings({ url, onClose }: { url: string; onClose: () => void }) {
  const client = useMemo(() => new CloudProvidersClient(url), [url]);
  const [snapshot, setSnapshot] = useState<CloudProvidersSnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const [opened, setOpened] = useState<string | null>(null);
  const back = () => opened ? setOpened(null) : onClose();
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
  useEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented && !(event.target instanceof HTMLInputElement)) back();
    };
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  });
  const selected = snapshot?.providers.find(provider => provider.id === opened);
  const shared = { client, onSnapshot: setSnapshot };
  return <div className="settings-page" role="region" aria-label="Providers">
    <header className="settings-bar">
      <button className="circle-button" onClick={back} aria-label="Back"><Icon name="chevronLeft" size={16} /></button>
      <nav className="settings-crumbs" aria-label="Breadcrumb"><span>Settings</span><Icon name="chevronRight" size={12} />
        {selected ? <><button className="link" onClick={() => setOpened(null)}>Providers</button><Icon name="chevronRight" size={12} /><span aria-current="page">{selected.label}</span></> : <span aria-current="page">Providers</span>}
      </nav>
      <button className="circle-button" onClick={onClose} aria-label="Close settings"><Icon name="close" size={16} /></button>
    </header>
    <div className="settings-body providers-settings"><div className="apps">
      {error ? <p className="apps-notice error" role="alert">{error} <button className="link" onClick={() => setRevision(value => value + 1)}>Try again</button></p> : null}
      {snapshot ? selected ? <ProviderPage key={selected.id} provider={selected} snapshot={snapshot} {...shared} /> : <>
        <header className="settings-hero"><h1>Providers</h1><p>Your accounts for Cloud Ask Axo. Add each work or personal account separately.</p></header>
        <div className="apps-grid provider-cards">
          {cloudProviderOrder.map(id => {
            const provider = snapshot.providers.find(item => item.id === id);
            if (!provider) return null;
            const count = provider.accounts.length;
            return <button key={id} className="app-card provider-card" onClick={() => setOpened(id)}>
              <span className="app-tile large neutral" aria-hidden="true"><Icon name="plug" size={28} /></span>
              <strong>{provider.label}</strong><small className={provider.accounts.some(account => account.connected) ? "connected" : ""}>{count ? `${count} ${count === 1 ? "account" : "accounts"}` : "Add account"}</small>
            </button>;
          })}
        </div>
        <Cooldowns snapshot={snapshot} {...shared} />
        <RoutingSettings snapshot={snapshot} {...shared} />
      </> : !error ? <p className="settings-muted" role="status">Loading providers…</p> : null}
    </div></div>
  </div>;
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

function ProviderPage({ provider, snapshot, ...shared }: Shared & { provider: CloudProvider; snapshot: CloudProvidersSnapshot }) {
  const [adding, setAdding] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { heading.current?.focus({ preventScroll: true }); }, []);
  return <div className="app-layout provider-layout">
    <aside className="app-info"><span className="app-tile large neutral" aria-hidden="true"><Icon name="plug" size={28} /></span>
      <h1 ref={heading} tabIndex={-1}>{provider.label}</h1><p>Use your {provider.label} accounts in Cloud Ask Axo. Each account has its own models and default thinking.</p>
      <p className="app-meta">{provider.accounts.length} {provider.accounts.length === 1 ? "account" : "accounts"}</p>
    </aside>
    <section className="app-main" aria-label={`${provider.label} accounts`}>
      <h2 className="settings-section">Accounts</h2>
      <div className="grouped">
        {provider.accounts.map(account => <AccountRow key={account.accountId} account={account} cooldowns={snapshot.cooldowns} {...shared} />)}
        {!adding ? <button className="grouped-row add-row" onClick={() => setAdding(true)}>Add account</button> : null}
      </div>
      <Cooldowns snapshot={{ ...snapshot, cooldowns: snapshot.cooldowns.filter(item => item.targetKey.startsWith(`${provider.id}:`)) }} {...shared} />
      {adding ? <AddAccount provider={provider} {...shared} onDone={() => setAdding(false)} onCancel={() => setAdding(false)} /> : null}
      <p className="sheet-note">Credentials stay with your Axo account, never in a chat or browser storage. Accounts on your computers are managed separately.</p>
    </section>
  </div>;
}

function authLabel(kind: CloudProviderAccount["authKind"]): string {
  return { apiKey: "API key", deviceCode: "Device sign-in", oauthCode: "OAuth", appOAuth: "ChatGPT App" }[kind];
}

function AccountRow({ account, cooldowns, client, onSnapshot }: Shared & { account: CloudProviderAccount; cooldowns: CloudProvidersSnapshot["cooldowns"] }) {
  const { busy, notice, setNotice, act } = useAction();
  const [renaming, setRenaming] = useState(false);
  const [label, setLabel] = useState(account.label);
  const [model, setModel] = useState(account.defaultModel?.model ?? "");
  const [thinking, setThinking] = useState(account.defaultModel?.thinking ?? "");
  const identity = { provider: account.provider, accountId: account.accountId };
  const parsed = cloudProviderTargetSchema.safeParse({ ...identity, model: model.trim(), ...(thinking ? { thinking } : {}) });
  const saveDefault = (clear = false) => act(signal => client.change({ op: "setAccountDefault", ...identity, model: clear ? null : model.trim(), ...(!clear && parsed.success && parsed.data.thinking ? { thinking: parsed.data.thinking } : {}) }, signal), snapshot => {
    onSnapshot(snapshot);
    if (clear) { setModel(""); setThinking(""); }
    setNotice({ error: false, text: "Account default saved." });
  });
  function remove() {
    if (!window.confirm(`Remove ${account.label}? Cloud Ask Axo can no longer use this account. Any routing choices using it will be removed. Its saved credential will be removed.`)) return;
    void act(signal => client.change({ op: "disconnect", ...identity }, signal), onSnapshot);
  }
  return <div className="provider-account" role="group" aria-label={account.label} aria-busy={busy}>
    <div className="grouped-row connection-row">
      <Icon name="person" size={18} />
      <span className="connection-copy"><strong>{account.label}</strong><small><span className="provider-auth">{authLabel(account.authKind)}</span>{account.keyHint ? ` · ${account.keyHint}` : ""}{account.baseUrl ? ` · ${account.baseUrl}` : ""}</small></span>
      <AccountCooldownBadge account={account} cooldowns={cooldowns} />
      <span className={`mac-dot ${account.connected ? "online" : ""}`} aria-label={account.connected ? "Connected" : "Disconnected"} title={account.connected ? "Connected" : "Disconnected"} />
      <button className="link" disabled={busy} onClick={() => { setLabel(account.label); setRenaming(!renaming); }}>Rename</button>
      <button className="bordered-button" disabled={busy} onClick={() => void act(async signal => { await client.test(account.provider, account.accountId, signal); return client.get(signal); }, snapshot => { onSnapshot(snapshot); setNotice({ error: false, text: "Connection works." }); })}>Test</button>
      <button className="plain-icon-button" aria-label={`Remove ${account.label}`} disabled={busy} onClick={remove}><Icon name="close" size={16} /></button>
    </div>
    {renaming ? <form className="provider-form provider-inline" onSubmit={event => {
      event.preventDefault();
      void act(signal => client.change({ op: "rename", ...identity, label: label.trim() }, signal), snapshot => { onSnapshot(snapshot); setRenaming(false); });
    }}><label>Account name<input autoFocus required maxLength={128} value={label} disabled={busy} onChange={event => setLabel(event.target.value)} /></label><div className="provider-actions"><button className="pill-button primary" disabled={busy || !label.trim()}>Save name</button><button className="pill-button" type="button" onClick={() => setRenaming(false)}>Cancel</button></div></form> : null}
    {account.expiresAt ? <p className="sheet-note">{account.expiresAt <= Date.now() ? "Sign-in expired" : `Expires ${new Date(account.expiresAt).toLocaleString()}`}</p> : null}
    <details className="provider-account-default"><summary>Account default{account.defaultModel ? ` · ${account.defaultModel.model}${account.defaultModel.thinking ? ` · ${account.defaultModel.thinking}` : ""}` : " · Provider default"}</summary>
      <form className="provider-form" onSubmit={event => { event.preventDefault(); if (parsed.success) void saveDefault(); }}>
        <ModelFields models={account.models} model={model} thinking={thinking} onModel={setModel} onThinking={setThinking} disabled={busy || !account.connected} />
        <div className="provider-actions"><button className="pill-button primary" disabled={busy || !account.connected || !parsed.success}>Save account default</button>{account.defaultModel ? <button className="pill-button" type="button" disabled={busy} onClick={() => void saveDefault(true)}>Clear account default</button> : null}</div>
      </form>
    </details>
    <ActionNotice notice={notice} />
  </div>;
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
  return <section className="provider-add" aria-label="Add account" aria-busy={busy}>
    <h2 className="settings-section">Add account</h2>
    {!login ? <div className="provider-form">
      <label>Account name<input autoFocus maxLength={128} placeholder="Personal, Work…" value={label} disabled={busy} onChange={event => setLabel(event.target.value)} /></label>
      {method === "choose" ? <div className="grouped provider-methods">
        {provider.supportsDeviceLogin || provider.supportsOAuthCodeLogin ? <button className="grouped-row add-row" disabled={busy} onClick={() => void act(signal => client.start(provider.id, signal, label), setLogin)}>{busy ? "Starting…" : provider.supportsDeviceLogin ? "Sign in with device code" : "Sign in with OAuth"}</button> : null}
        {provider.supportsApiKey ? <button className="grouped-row add-row" disabled={busy} onClick={() => setMethod("apiKey")}>{isCloudflare ? "Use API token" : "Use API key"}</button> : null}
      </div> : <form className="provider-form" onSubmit={event => {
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
      }}><label>{isCloudflare ? "Cloudflare API token" : "API key"}<input autoFocus type="password" autoComplete="off" autoCapitalize="off" spellCheck={false} required maxLength={8192} disabled={busy} value={apiKey} onChange={event => setApiKey(event.target.value)} /></label>
        {isCloudflare ? <>
          <label>Account ID<input autoComplete="off" autoCapitalize="off" spellCheck={false} maxLength={32} placeholder="32-char hex ID (optional if token has 1 account)" disabled={busy} value={cfAccountId} onChange={event => setCfAccountId(event.target.value)} /></label>
          <label>Gateway ID<input autoComplete="off" autoCapitalize="off" spellCheck={false} maxLength={64} placeholder="default" disabled={busy} value={cfGatewayId} onChange={event => setCfGatewayId(event.target.value)} /></label>
          <p className="provider-detail">Create a Cloudflare API token with <code>Account → AI Gateway → Run</code> permission. Find your Account ID in the Cloudflare dashboard URL.</p>
        </> : null}
        <button className="pill-button primary" disabled={busy || !apiKey.trim() || /\s/.test(apiKey.trim()) || !cfValid}>{busy ? "Connecting…" : "Connect"}</button>
      </form>}
    </div> : <div className="provider-form">
      {login.kind === "deviceCode" ? <>
        <p className="provider-detail">Open the sign-in page and enter this code:</p><DeviceCode code={login.userCode} />
        <a className="pill-button primary" href={login.verificationUrl} target="_blank" rel="noopener noreferrer">Open sign-in page<Icon name="chevronRight" size={14} /></a>
        <p className="provider-detail" role="status">Waiting for approval… This page connects automatically.</p>
      </> : <>
        <a className="pill-button primary" href={login.authorizeUrl} target="_blank" rel="noopener noreferrer">Open sign-in page<Icon name="chevronRight" size={14} /></a>
        <form className="provider-form" onSubmit={event => {
          event.preventDefault(); const authorization = code.trim(); if (!authorization) return;
          setCode(""); void act(signal => client.change({ op: "completeLogin", provider: provider.id, flowId: login.flowId, code: authorization }, signal), value => complete.current(value));
        }}><label>Authorization code<input autoFocus type="password" autoComplete="off" autoCapitalize="off" spellCheck={false} required maxLength={8192} disabled={busy} value={code} onChange={event => setCode(event.target.value)} /></label>
          <p className="provider-detail">After approving, paste the code from the sign-in page here.</p><button className="pill-button primary" disabled={busy || !code.trim()}>{busy ? "Connecting…" : "Complete sign-in"}</button>
        </form>
      </>}
      <p className="provider-detail">Expires {new Date(login.expiresAt).toLocaleTimeString()}.</p>
    </div>}
    <p className="sheet-note">{login ? "Only enter this code if you started this sign-in. " : "Add another account without replacing any existing account. "}<button className="link" onClick={stop}>{login ? "Cancel sign-in" : "Cancel"}</button></p>
    <ActionNotice notice={notice} />
  </section>;
}

function DeviceCode({ code }: { code: string }) {
  const input = useRef<HTMLInputElement>(null);
  const [status, setStatus] = useState<"idle" | "copied" | "manual">("idle");
  async function copy() {
    input.current?.focus(); input.current?.select();
    try { await navigator.clipboard.writeText(code); setStatus("copied"); } catch { setStatus("manual"); }
  }
  return <div className="provider-device-code"><input ref={input} className="provider-code" aria-label="Device sign-in code" readOnly value={code} onFocus={event => event.currentTarget.select()} onClick={event => event.currentTarget.select()} />
    <button className="pill-button" onClick={() => void copy()}>Copy code</button>
    {status !== "idle" ? <p className="provider-detail" role="status">{status === "copied" ? "Code copied." : "Copy isn’t available here. Select the code above and copy it manually."}</p> : null}
  </div>;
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
  return <label>Thinking<select aria-label="Thinking" value={value} disabled={disabled} onChange={event => onChange(event.target.value)}><option value="">Provider default</option>{cloudThinkingLevels.map(level => <option key={level} value={level}>{level === "xhigh" ? "Extra high" : level[0].toUpperCase() + level.slice(1)}</option>)}</select></label>;
}
function ModelFields({ models, model, thinking, onModel, onThinking, disabled }: {
  models: CloudProviderAccount["models"]; model: string; thinking: string; onModel: (value: string) => void; onThinking: (value: string) => void; disabled?: boolean;
}) {
  const [custom, setCustom] = useState(() => !!model && !models.some(item => item.id === model));
  return <>
    <div className="provider-default-fields"><label>Model<select aria-label="Model" value={custom ? "custom" : model ? `model:${model}` : ""} disabled={disabled} onChange={event => {
      const next = event.target.value; setCustom(next === "custom"); onModel(next === "custom" ? "" : next.slice(6));
    }}><option value="" disabled>Choose model</option>{models.map(item => <option key={item.id} value={`model:${item.id}`}>{item.label}</option>)}<option value="custom">Custom model…</option></select></label>
      <ThinkingField value={thinking} onChange={onThinking} disabled={disabled} /></div>
    {custom ? <label>Custom model ID<input autoFocus required maxLength={256} autoComplete="off" autoCapitalize="off" spellCheck={false} value={model} disabled={disabled} onChange={event => onModel(event.target.value)} /></label> : null}
  </>;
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
  const accountKey = value ? `${value.provider}:${value.accountId}` : "";
  return <div className="provider-form provider-target">
    <label>Account<select aria-label="Account" value={accountKey} disabled={disabled} onChange={event => {
      const item = accounts.find(item => `${item.provider.id}:${item.account.accountId}` === event.target.value);
      if (item) onChange({ provider: item.provider.id, accountId: item.account.accountId, model: item.account.defaultModel?.model ?? item.account.models[0]?.id ?? "", ...(item.account.defaultModel?.thinking ? { thinking: item.account.defaultModel.thinking } : {}) });
    }}><option value="" disabled>Choose account</option>{value && !selected ? <option value={accountKey} disabled>Account unavailable</option> : null}{accounts.map(({ provider, account }) => <option key={account.accountId} value={`${provider.id}:${account.accountId}`}>{provider.label} · {account.label}</option>)}</select></label>
    <ModelFields key={accountKey} models={selected?.account.models ?? []} model={value?.model ?? ""} thinking={value?.thinking ?? ""} disabled={disabled || !selected} onModel={model => { if (value) onChange({ ...value, model }); }} onThinking={thinking => {
      if (value) { const { thinking: _, ...target } = value; onChange({ ...target, ...(thinking ? { thinking: thinking as CloudProviderTarget["thinking"] } : {}) }); }
    }} />
  </div>;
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
  return <section className="provider-routing" aria-labelledby={heading}><h2 id={heading}>Cloud routing</h2>
    <p className="provider-detail">Auto starts with your configured primary. A pinned model starts with that account instead. When fallback is enabled, both try your fallback models in order if the first route is unavailable.</p>
    <form className="provider-form" onSubmit={event => { event.preventDefault(); void saveSelection(); }}>
      <h3>New conversations</h3><label>Default selection<select aria-label="Default selection" value={mode} disabled={busy} onChange={event => setMode(event.target.value as "auto" | "pinned")}><option value="auto">Auto</option><option value="pinned">Pinned model</option></select></label>
      {mode === "pinned" ? <TargetFields snapshot={snapshot} value={pinned} onChange={setPinned} disabled={busy} /> : null}
      <div className="provider-actions"><button className="pill-button primary" disabled={busy || mode === "pinned" && !validTarget(snapshot, pinned)}>Save default</button>{selection ? <button className="pill-button" type="button" disabled={busy} onClick={() => void saveSelection(true)}>Clear default</button> : null}</div>
      <p className="sheet-note" role="status">{selection ? selection.mode === "auto" ? "Current default: Auto" : `Current default: ${snapshot.providers.find(provider => provider.id === selection.provider)?.accounts.find(account => account.accountId === selection.accountId)?.label ?? "Unavailable account"} · ${selection.model}` : "No cloud default selected."} Existing conversations stay unchanged.</p>
    </form>
    <form className="provider-form provider-policy" onSubmit={event => {
      event.preventDefault(); if (!validPolicy) return;
      void act(signal => client.change({ op: "setFallbackPolicy", fallbackPolicy: policy }, signal), value => { onSnapshot(value); setNotice({ error: false, text: "Routing policy saved." }); });
    }}>
      <h3>Auto policy</h3><label className="provider-toggle"><input type="checkbox" checked={policy.enabled} disabled={busy} onChange={event => setPolicy({ ...policy, enabled: event.target.checked })} />Enable automatic fallback</label>
      <ThinkingField value={policy.thinking ?? ""} disabled={busy} onChange={thinking => { const { thinking: _, ...rest } = policy; setPolicy({ ...rest, ...(thinking ? { thinking: thinking as CloudProviderTarget["thinking"] } : {}) }); }} />
      <p className="sheet-note">Thinking above applies when a route has no thinking override.</p>
      <fieldset className="provider-route"><legend>Primary</legend>
        <TargetFields key={primaryKey} snapshot={snapshot} value={policy.primary} onChange={primary => setPolicy({ ...policy, primary })} disabled={busy} />
        {!policy.primary ? <p className="sheet-note">No primary configured. Choose a primary account and model; no account is selected implicitly.</p> : null}
        <div className="provider-actions">{policy.primary ? <button className="pill-button" type="button" disabled={busy} onClick={() => setPolicy({ ...policy, primary: null })}>Remove primary</button> : null}
          <button className="pill-button" type="button" aria-label="Move primary down" disabled={busy || !policy.fallbacks.length} onClick={promoteFirstFallback}>Move down</button></div>
      </fieldset>
      <ol className="provider-fallbacks">{policy.fallbacks.map((target, index) => <li key={fallbackKeys[index]}><fieldset className="provider-route"><legend>Fallback {index + 1}</legend>
        <TargetFields snapshot={snapshot} value={target} onChange={value => updateFallback(index, value)} disabled={busy} />
        <div className="provider-actions"><button className="pill-button" type="button" aria-label={`Move fallback ${index + 1} up`} disabled={busy} onClick={() => move(index, -1)}>Move up</button><button className="pill-button" type="button" aria-label={`Move fallback ${index + 1} down`} disabled={busy || index === policy.fallbacks.length - 1} onClick={() => move(index, 1)}>Move down</button><button className="pill-button" type="button" aria-label={`Remove fallback ${index + 1}`} disabled={busy} onClick={() => removeFallback(index)}>Remove</button></div>
      </fieldset></li>)}</ol>
      <button className="pill-button" type="button" disabled={busy || !firstTarget(snapshot) || policy.fallbacks.length >= 64} onClick={addFallback}>Add fallback</button>
      <label>Cooldown (seconds)<input type="number" min={1} max={86400} step={1} placeholder="Provider default" disabled={busy} value={policy.cooldownMs === undefined ? "" : policy.cooldownMs / 1000} onChange={event => { const { cooldownMs: _, ...rest } = policy; setPolicy(event.target.value === "" ? rest : { ...rest, cooldownMs: Number(event.target.value) * 1000 }); }} /></label>
      {duplicate ? <p className="provider-notice warning" role="alert">Choose a different account or model for each route.</p> : null}
      <button className="pill-button primary" disabled={busy || !validPolicy}>Save routing policy</button>
    </form>
    <ActionNotice notice={notice} />
  </section>;
}

function Cooldowns({ snapshot, client, onSnapshot }: Shared & { snapshot: CloudProvidersSnapshot }) {
  const { busy, notice, act } = useAction();
  const [now, setNow] = useState(Date.now());
  useEffect(() => { if (!snapshot.cooldowns.length) return; const timer = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(timer); }, [snapshot.cooldowns.length]);
  const active = snapshot.cooldowns.filter(cooldown => cooldown.expiresAt > now);
  if (!active.length) return null;
  return <section className="provider-cooldowns" aria-label="Model cooldowns"><header><h2>Cooling down <span className="provider-auth">{active.length}</span></h2><button className="link" disabled={busy} onClick={() => void act(signal => client.change({ op: "clearCooldowns" }, signal), onSnapshot)}>Clear all cooldowns</button></header>
    <div className="grouped">{active.map(cooldown => {
      const [provider, accountId, ...model] = cooldown.targetKey.split(":");
      const parsed = cloudProviderTargetSchema.safeParse({ provider, accountId, model: model.join(":") });
      const account = snapshot.providers.find(item => item.id === provider)?.accounts.find(item => item.accountId === accountId);
      return <div className="grouped-row connection-row" key={cooldown.targetKey}><span className="connection-copy"><strong>{account?.label ?? "Unavailable account"} · {model.join(":")}</strong><small>{cooldown.reason}{cooldown.statusCode ? ` · ${cooldown.statusCode}` : ""} · Ready in {Math.ceil((cooldown.expiresAt - now) / 1000)}s · <time dateTime={new Date(cooldown.expiresAt).toISOString()}>{new Date(cooldown.expiresAt).toLocaleTimeString()}</time></small></span>
        {parsed.success ? <button className="link" disabled={busy} aria-label={`Clear cooldown for ${account?.label ?? "account"} ${model.join(":")}`} onClick={() => void act(signal => client.change({ op: "clearCooldowns", target: parsed.data }, signal), onSnapshot)}>Clear</button> : null}
      </div>;
    })}</div><ActionNotice notice={notice} />
  </section>;
}
