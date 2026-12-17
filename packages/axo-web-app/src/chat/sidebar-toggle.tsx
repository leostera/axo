import { createContext, useContext, useMemo, useRef, useState } from "react";
import { Icon } from "./icons.tsx";

const COLLAPSED_KEY = "axo.sidebarCollapsed";

/** Narrow screens have their own Chats layer, independent of the desktop preference. */
export function useSidebar(wide: boolean) {
  const [collapsed, setCollapsed] = useState(() => {
    try { return localStorage.getItem(COLLAPSED_KEY) === "true"; }
    catch { return false; }
  });
  const button = useRef<HTMLButtonElement>(null);
  return useMemo(() => wide ? {
    collapsed, button,
    toggle(keyboard: boolean) {
      setCollapsed(!collapsed);
      try { localStorage.setItem(COLLAPSED_KEY, String(!collapsed)); }
      catch { /* The sidebar still works when storage is unavailable. */ }
      // The control moves between headers. Keep keyboard focus on its replacement.
      if (keyboard) requestAnimationFrame(() => button.current?.focus({ preventScroll: true }));
    },
  } : null, [wide, collapsed]);
}

export const SidebarContext = createContext<ReturnType<typeof useSidebar>>(null);

function SidebarButton({ show }: { show: boolean }) {
  const sidebar = useContext(SidebarContext);
  if (!sidebar || sidebar.collapsed !== show) return null;
  const label = show ? "Show sidebar" : "Hide sidebar";
  return (
    <button ref={sidebar.button} type="button" className="plain-icon-button sidebar-toggle"
      title={label} aria-label={label} aria-controls="chat-sidebar" aria-expanded={!show}
      onClick={event => sidebar.toggle(event.detail === 0)}>
      <Icon name="sidebar" size={18} />
    </button>
  );
}

export function ShowSidebar() { return <SidebarButton show />; }
export function HideSidebar() { return <SidebarButton show={false} />; }
