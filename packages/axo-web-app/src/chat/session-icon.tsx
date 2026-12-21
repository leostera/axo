import { BrandIcon } from "./brand-icon.tsx";
import { Icon } from "./icons.tsx";
import type { Session } from "./workbench.ts";

/** A decorative leading mark; the row's title remains its accessible name. */
export function SessionIcon({ session }: { session: Pick<Session, "emoji" | "agent"> }) {
  const emoji = session.emoji?.trim();
  return <span className={emoji ? "session-icon session-icon-emoji" : "session-icon"} aria-hidden="true">
    {emoji || (session.agent ? <BrandIcon name={session.agent} /> : <Icon name="chat" size={16} />)}
  </span>;
}
