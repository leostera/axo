import katex from "katex";
import "katex/dist/katex.min.css";
import { useLayoutEffect, useRef } from "react";

/** React owns the host; only KaTeX writes its children. Never interpret raw message HTML. */
export default function Typeset({ text, source, display }: { text: string; source: string; display: boolean }) {
  const host = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const node = host.current;
    if (!node) return;
    try {
      katex.render(text, node, {
        displayMode: display, output: "htmlAndMathml", trust: false, strict: "error",
        throwOnError: true, maxExpand: 500, maxSize: 20, macros: {},
      });
    } catch {
      node.textContent = source;
    }
  }, [text, source, display]);
  return <span ref={host} />;
}
