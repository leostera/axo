import type { Project } from "@axo/protocol";

/** Shared by quick search, the session directory and the project membership picker. */
export function projectSearch(query: string) {
  const names = new Set<string | null>();
  const text = query.toLowerCase().replace(/(?:^|\s)project:(?:"([^"]+)"|(\S+))/gu,
    (_, quoted: string | undefined, plain: string) => {
      names.add(plain === "none" ? null : (quoted ?? plain).normalize("NFC"));
      return " ";
    });
  return {
    scoped: names.size > 0,
    terms: text.split(/\s+/).filter(Boolean),
    matches(project: Project | undefined) {
      return !names.size || names.has(project ? project.name.toLowerCase().normalize("NFC") : null);
    },
  };
}
