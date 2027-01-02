import { useSyncExternalStore } from "react";
import { Icon } from "./icons.tsx";
import { pwaStore, promptInstall } from "../pwa.ts";

/** Subtle Settings → General affordance: Chromium's install prompt or the iOS Home Screen hint. */
export function InstallAppSettings() {
  const state = useSyncExternalStore(pwaStore.subscribe, pwaStore.getSnapshot, pwaStore.getSnapshot);
  if (state.installed) return null;
  if (!state.canInstall && !state.iosInstallHint) return null;
  return (
    <>
      <h4>Install app</h4>
      <div className="grouped">
        <div className="grouped-row">
          <Icon name="arrowDown" size={18} />
          <span className="grouped-label">Install Axo</span>
          {state.canInstall ? (
            <button type="button" className="pill-button" onClick={() => void promptInstall()} aria-label="Install Axo app">
              Install
            </button>
          ) : null}
        </div>
      </div>
      <p className="sheet-note">
        {state.canInstall
          ? "Install Axo on this device for a full-screen window and quicker access."
          : "On iPhone and iPad: tap Share, then Add to Home Screen to install Axo."}
      </p>
    </>
  );
}
