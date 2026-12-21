export type SessionContext = { purpose?: string | null; statusText?: string | null };

/** The display budget includes the separator and ellipsis; never split a Unicode code point. */
export function sessionDescription(session?: SessionContext | null) {
  const fullText = [session?.purpose?.trim(), session?.statusText?.trim()].filter(Boolean).join(" · ");
  const characters = Array.from(fullText);
  const text = characters.length > 256 ? characters.slice(0, 255).join("").trimEnd() + "…" : fullText;
  return { text, fullText };
}
