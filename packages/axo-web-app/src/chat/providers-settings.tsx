import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { CloudProvider, CloudProviderLogin, CloudProvidersSnapshot } from "@axo/protocol";
import { Icon } from "./icons.tsx";
import { CloudProvidersClient, cloudDefault, cloudProviderOrder, cloudThinkingLevels, providerError } from "./providers.ts";
import "./providers-settings.css";

export function ProvidersSettings({ url, onClose }: { url: string; onClose: () => void }) {
  const client = useMemo(() => new CloudProvidersClient(url), [url]);
  const [snapshot, setSnapshot] = useState<CloudProvidersSnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setError(null);
    void client.get(controller.signal).then(snapshot => {
      if (!controller.signal.aborted) setSnapshot(snapshot);
    }).catch(error => {
      if (!controller.signal.aborted) setError(providerError(error));
    });
    return () => controller.abort();
  }, [client, revision]);
  useEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) onClose();
    };
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [onClose]);
  const closeButton = useRef<HTMLButtonElement>(null);
  useEffect(() => { closeButton.current?.focus({ preventScroll: true }); }, []);

  return (
    <div className="settings-page" role="region" aria-label="Providers">
      <header className="settings-bar">
        <button className="circle-button" onClick={onClose} aria-label="Back"><Icon name="chevronLeft" size={16} /></button>
        <nav className="settings-crumbs" aria-label="Breadcrumb"><span>Settings</span><Icon name="chevronRight" size={12} /><span aria-current="page">Providers</span></nav>
        <button ref={closeButton} className="circle-button" onClick={onClose} aria-label="Close settings"><Icon name="close" size={16} /></button>
      </header>
      <div className="settings-body providers-settings">
        <header className="settings-hero"><h1>Providers</h1><p>Connect your accounts for Cloud Ask Axo. Models on your computers are managed separately.</p></header>
        {error ? <p className="apps-notice error" role="alert">{error} <button type="button" className="link" onClick={() => setRevision(value => value + 1)}>Try again</button></p> : null}
        {snapshot ? <>
          <div className="provider-cards">
            {cloudProviderOrder.map(id => {
              const provider = snapshot.providers.find(item => item.id === id);
              return provider ? <ProviderCard key={id} provider={provider} client={client} onSnapshot={setSnapshot} /> : null;
            })}
          </div>
          <DefaultModel key={JSON.stringify(snapshot.defaultModel)} snapshot={snapshot} client={client} onSnapshot={setSnapshot} />
        </> : !error ? <p className="settings-muted" role="status">Loading providers…</p> : null}
      </div>
    </div>
  );
}

type ConnectionForm = { kind: "none" } | { kind: "apiKey" } | { kind: "login"; login: CloudProviderLogin };

function ProviderCard({ provider, client, onSnapshot }: {
  provider: CloudProvider; client: CloudProvidersClient; onSnapshot: (snapshot: CloudProvidersSnapshot) => void;
}) {
  const [form, setForm] = useState<ConnectionForm>({ kind: "none" });
  const [apiKey, setApiKey] = useState("");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ error: boolean; text: string } | null>(null);
  const action = useRef<AbortController | null>(null);
  const heading = useId();
  useEffect(() => () => { action.current?.abort(); }, []);

  async function act<T>(work: (signal: AbortSignal) => Promise<T>, done: (value: T) => void) {
    if (action.current) return;
    const controller = new AbortController();
    action.current = controller;
    setBusy(true);
    setNotice(null);
    try {
      const result = await work(controller.signal);
      if (!controller.signal.aborted) done(result);
    } catch (error) {
      if (!controller.signal.aborted) setNotice({ error: true, text: providerError(error) });
    } finally {
      if (action.current === controller) { action.current = null; setBusy(false); }
    }
  }

  function cancel() {
    action.current?.abort();
    action.current = null;
    setBusy(false);
    setForm({ kind: "none" });
    setApiKey("");
    setCode("");
    setNotice(null);
  }
  function connected(snapshot: CloudProvidersSnapshot) {
    setApiKey("");
    setCode("");
    setForm({ kind: "none" });
    onSnapshot(snapshot);
    setNotice({ error: false, text: "Connected." });
  }

  const login = form.kind === "login" ? form.login : null;
  useEffect(() => {
    if (!login) return;
    const controller = new AbortController();
    let pollTimer: ReturnType<typeof setTimeout>;
    const expire = () => {
      controller.abort();
      action.current?.abort();
      action.current = null;
      setBusy(false);
      setCode("");
      setForm({ kind: "none" });
      setNotice({ error: true, text: "Sign-in expired. Sign in again to get a new code." });
    };
    const expiryTimer = setTimeout(expire, Math.max(0, login.expiresAt - Date.now()));
    const poll = async () => {
      try {
        const result = await client.poll(provider.id, login.flowId, controller.signal);
        if (controller.signal.aborted) return;
        if (Date.now() >= login.expiresAt) { expire(); return; }
        if (result.status === "connected") {
          const snapshot = await client.get(controller.signal);
          if (!controller.signal.aborted) connected(snapshot);
        } else pollTimer = setTimeout(poll, Math.max(250, result.intervalMs));
      } catch (error) {
        if (controller.signal.aborted) return;
        setForm({ kind: "none" });
        setNotice({ error: true, text: providerError(error) });
      }
    };
    if (login.kind === "deviceCode") pollTimer = setTimeout(poll, Math.max(250, login.intervalMs));
    return () => { controller.abort(); clearTimeout(pollTimer); clearTimeout(expiryTimer); };
  }, [login, client, provider.id]);

  function disconnect() {
    const explanation = provider.authKind === "appOAuth"
      ? "This only removes Cloud Ask Axo access. Your ChatGPT App stays connected in Settings → Apps. Any cloud default using this provider will be removed."
      : "Cloud Ask Axo will no longer use this account. Its saved credential and any cloud default using this provider will be removed.";
    if (!window.confirm(`Disconnect ${provider.label}? ${explanation}`)) return;
    void act(signal => client.change({ op: "disconnect", provider: provider.id }, signal), snapshot => {
      onSnapshot(snapshot);
      setNotice({ error: false, text: "Disconnected." });
    });
  }

  const signIn = provider.supportsDeviceLogin || provider.supportsOAuthCodeLogin;
  return (
    <section className="provider-card" aria-labelledby={heading} aria-busy={busy}>
      <header><h2 id={heading}>{provider.label}</h2><span className={provider.connected ? "provider-status connected" : "provider-status"}>{provider.connected ? "Connected" : "Not connected"}</span></header>
      <p className="provider-detail">{provider.connected
        ? provider.authKind === "appOAuth" ? <><span>Connected via ChatGPT App</span>{provider.accountLabel ? ` · ${provider.accountLabel}` : ""}</> : [provider.accountLabel, provider.authKind === "apiKey" ? "API key" : "Signed in", provider.keyHint].filter(Boolean).join(" · ")
        : provider.id === "google" ? "Use a Google API key to connect." : "Sign in with your account or use an API key."}</p>
      {provider.connected && provider.authKind === "appOAuth" ? <p className="provider-detail">Disconnecting here only removes Cloud Ask Axo access. Your ChatGPT App stays connected in Settings → Apps.</p> : null}
      {provider.connected && provider.expiresAt ? <p className="provider-detail">{provider.expiresAt <= Date.now() ? "Sign-in expired" : "Expires " + new Date(provider.expiresAt).toLocaleString()}</p> : null}
      {form.kind === "none" ? <div className="provider-actions">
        {!provider.connected ? <>
          {signIn ? <button className="pill-button primary" disabled={busy} onClick={() => void act(signal => client.start(provider.id, signal), login => setForm({ kind: "login", login }))}>{busy ? "Starting…" : "Sign in"}</button> : null}
          {provider.supportsApiKey ? <button className={signIn ? "pill-button" : "pill-button primary"} disabled={busy} onClick={() => { setNotice(null); setForm({ kind: "apiKey" }); }}>Use API Key</button> : null}
        </> : <>
          <button className="pill-button" disabled={busy} onClick={() => void act(signal => client.test(provider.id, signal), () => setNotice({ error: false, text: "Connection works." }))}>Test connection</button>
          <button className="pill-button" disabled={busy} onClick={disconnect}>Disconnect</button>
        </>}
      </div> : null}
      {form.kind === "apiKey" ? <form className="provider-form" onSubmit={event => {
        event.preventDefault();
        const credential = apiKey.trim();
        if (!credential || /\s/.test(credential)) return;
        setApiKey("");
        void act(signal => client.change({ op: "connectApiKey", provider: provider.id, apiKey: credential }, signal), connected);
      }}>
        <label>API key<input type="password" value={apiKey} required maxLength={8192} autoFocus autoComplete="off" spellCheck={false} autoCapitalize="off" disabled={busy} onChange={event => setApiKey(event.target.value)} /></label>
        <p className="provider-detail">Sent securely to your Axo account. Not saved in this browser or added to a chat.</p>
        <div className="provider-actions"><button className="pill-button primary" disabled={busy || !apiKey.trim() || /\s/.test(apiKey.trim())} type="submit">{busy ? "Connecting…" : "Connect"}</button><button className="pill-button" type="button" onClick={cancel}>Cancel</button></div>
      </form> : null}
      {login ? <div className="provider-form">
        {login.kind === "deviceCode" ? <>
          <p className="provider-detail">Open the sign-in page and enter this code:</p>
          <DeviceCode code={login.userCode} />
          <a className="pill-button primary" href={login.verificationUrl} target="_blank" rel="noopener noreferrer">Open sign-in page<Icon name="chevronRight" size={14} /></a>
          <p className="provider-detail" role="status">Waiting for approval… This page connects automatically.</p>
        </> : <>
          <a className="pill-button primary" href={login.authorizeUrl} target="_blank" rel="noopener noreferrer">Open sign-in page<Icon name="chevronRight" size={14} /></a>
          <form className="provider-form" onSubmit={event => {
            event.preventDefault();
            const authorization = code.trim();
            if (!authorization) return;
            setCode("");
            void act(signal => client.change({ op: "completeLogin", provider: provider.id, flowId: login.flowId, code: authorization }, signal), connected);
          }}>
            <label>Authorization code<input value={code} type="password" required maxLength={8192} autoFocus autoComplete="off" spellCheck={false} autoCapitalize="off" disabled={busy} onChange={event => setCode(event.target.value)} /></label>
            <p className="provider-detail">After approving, paste the code from the sign-in page here.</p>
            <button className="pill-button primary" type="submit" disabled={busy || !code.trim()}>{busy ? "Connecting…" : "Complete sign-in"}</button>
          </form>
        </>}
        <p className="provider-detail">Expires {new Date(login.expiresAt).toLocaleTimeString()}.</p>
        <button className="pill-button" type="button" onClick={cancel}>Cancel sign-in</button>
      </div> : null}
      {notice ? <p className={notice.error ? "provider-notice warning" : "provider-notice"} role={notice.error ? "alert" : "status"}>{notice.text}</p> : null}
    </section>
  );
}

function DeviceCode({ code }: { code: string }) {
  const input = useRef<HTMLInputElement>(null);
  const [status, setStatus] = useState<"idle" | "copied" | "manual">("idle");
  async function copy() {
    input.current?.focus();
    input.current?.select();
    try {
      await navigator.clipboard.writeText(code);
      setStatus("copied");
    } catch {
      setStatus("manual");
    }
  }
  return <div className="provider-device-code">
    <input ref={input} className="provider-code" aria-label="Device sign-in code" readOnly value={code}
      onFocus={event => event.currentTarget.select()} onClick={event => event.currentTarget.select()} />
    <button className="pill-button" type="button" onClick={() => void copy()}>Copy code</button>
    {status !== "idle" ? <p className="provider-detail" role="status">{status === "copied" ? "Code copied." : "Copy isn’t available here. Select the code above and copy it manually."}</p> : null}
  </div>;
}

function DefaultModel({ snapshot, client, onSnapshot }: {
  snapshot: CloudProvidersSnapshot; client: CloudProvidersClient; onSnapshot: (snapshot: CloudProvidersSnapshot) => void;
}) {
  const [provider, setProvider] = useState(snapshot.defaultModel?.provider ?? "");
  const [model, setModel] = useState(snapshot.defaultModel?.model ?? "");
  const [thinking, setThinking] = useState(snapshot.defaultModel?.thinking ?? "");
  const [custom, setCustom] = useState(() => !!snapshot.defaultModel && !snapshot.providers.find(item => item.id === snapshot.defaultModel?.provider)?.models.some(item => item.id === snapshot.defaultModel?.model));
  const modelInput = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const action = useRef<AbortController | null>(null);
  useEffect(() => () => { action.current?.abort(); }, []);
  const connected = snapshot.providers.filter(item => item.connected);
  const selected = connected.find(item => item.id === provider);
  const value = cloudDefault(snapshot, provider, model, thinking);
  const saved = snapshot.defaultModel;
  useEffect(() => { if (custom) modelInput.current?.focus({ preventScroll: true }); }, [custom]);

  async function save(clear = false) {
    if (action.current || (!clear && !value)) return;
    const controller = new AbortController();
    action.current = controller;
    setBusy(true); setNotice(null);
    try {
      const result = await client.change({ op: "setDefault", defaultModel: clear ? null : value }, controller.signal);
      if (!controller.signal.aborted) onSnapshot(result);
    } catch (error) {
      if (!controller.signal.aborted) setNotice(providerError(error));
    } finally {
      if (!controller.signal.aborted) { action.current = null; setBusy(false); }
    }
  }

  return <section className="provider-default" aria-labelledby="cloud-default-heading">
    <h2 id="cloud-default-heading">Default Cloud Model</h2>
    <p className="provider-detail">Used for new Cloud Ask Axo conversations. Existing chats and models on your computers stay unchanged.</p>
    <p className="provider-detail" role="status">{saved ? `Current default: ${saved.provider} / ${saved.model}${saved.thinking ? " · " + saved.thinking : ""}` : "No cloud default selected."}</p>
    {!connected.length ? <p className="settings-muted">Connect a provider to choose a default.</p> : <form className="provider-form" onSubmit={event => { event.preventDefault(); void save(); }}>
      <div className="provider-default-fields">
        <label>Default provider<select aria-label="Default provider" value={selected ? provider : ""} disabled={busy} onChange={event => {
          setProvider(event.target.value);
          const models = connected.find(item => item.id === event.target.value)?.models ?? [];
          setModel(models[0]?.id ?? ""); setCustom(models.length === 0);
          setThinking(""); setNotice(null);
        }} required><option value="" disabled>Choose provider</option>{connected.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}</select></label>
        <label>Default model<select aria-label="Default model" value={custom ? "custom" : model ? "model:" + model : ""} disabled={!selected || busy} required onChange={event => {
          const custom = event.target.value === "custom";
          setCustom(custom); setModel(custom ? "" : event.target.value.slice("model:".length));
        }}>
          <option value="" disabled>Choose model</option>{selected?.models.map(item => <option key={item.id} value={"model:" + item.id}>{item.label}</option>)}<option value="custom">Custom model…</option>
        </select></label>
        <label>Thinking<select aria-label="Thinking" value={thinking} disabled={busy || !selected} onChange={event => setThinking(event.target.value)}><option value="">Provider default</option>{cloudThinkingLevels.map(level => <option key={level} value={level}>{level === "xhigh" ? "Extra high" : level[0].toUpperCase() + level.slice(1)}</option>)}</select></label>
      </div>
      {custom ? <label>Custom model ID<input ref={modelInput} value={model} disabled={!selected || busy} required maxLength={256} autoComplete="off" autoCapitalize="off" spellCheck={false} placeholder="Enter the provider’s model ID" onChange={event => setModel(event.target.value)} /></label> : null}
      <div className="provider-actions"><button className="pill-button primary" type="submit" disabled={busy || !value}>{busy ? "Saving…" : "Save default"}</button>{saved ? <button className="pill-button" type="button" disabled={busy} onClick={() => void save(true)}>Clear default</button> : null}</div>
    </form>}
    {!connected.length && saved ? <button className="pill-button" disabled={busy} onClick={() => void save(true)}>Clear default</button> : null}
    {notice ? <p className="provider-notice warning" role="alert">{notice}</p> : null}
  </section>;
}
