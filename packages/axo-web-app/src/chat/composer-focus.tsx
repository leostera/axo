import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";

type ComposerFocus = { revision: number; request(): void; keyboardNavigation(): boolean };
const ComposerFocusContext = createContext<ComposerFocus>({
  revision: 0,
  request: () => {},
  keyboardNavigation: () => false,
});

/** Local overlays can return to the composer without pretending to navigate to another chat. */
export function ComposerFocusProvider({ children }: { children: ReactNode }) {
  const [revision, setRevision] = useState(0);
  const keyboard = useRef(false);
  const request = useCallback(() => setRevision(current => current + 1), []);
  const keyboardNavigation = useCallback(() => keyboard.current, []);
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (event.isComposing) return;
      const editing = event.target instanceof Element && event.target.closest('input, textarea, select, [contenteditable]');
      // Touchscreen keyboards also emit typing events. Only navigation/shortcut keys establish intent.
      if (event.metaKey || event.ctrlKey || event.altKey || event.key === "Tab" || event.key === "Escape"
        || (event.key === "Enter" && !editing)) keyboard.current = true;
    };
    const pointer = () => { keyboard.current = false; };
    document.addEventListener("keydown", key, true);
    document.addEventListener("pointerdown", pointer, true);
    return () => {
      document.removeEventListener("keydown", key, true);
      document.removeEventListener("pointerdown", pointer, true);
    };
  }, []);
  const value = useMemo(() => ({ revision, request, keyboardNavigation }), [revision, request, keyboardNavigation]);
  return <ComposerFocusContext.Provider value={value}>{children}</ComposerFocusContext.Provider>;
}

export const useComposerFocus = () => useContext(ComposerFocusContext);

/** Request restoration after a local overlay is removed, not while its focus trap still exists. */
export function useReturnToComposer(open = true) {
  const { request } = useComposerFocus();
  useEffect(() => open ? request : undefined, [open, request]);
}
