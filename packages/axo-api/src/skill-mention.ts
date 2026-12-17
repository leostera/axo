/** A skill mention in a textarea. Positions are UTF-16 offsets, like selectionStart. */
export interface SkillQuery {
  start: number;
  end: number;
  query: string;
}

export const validSkillName = /^[\p{L}\p{N}_-]+(?:[.:][\p{L}\p{N}_-]+)*$/u;

export function skillToken(text: string, start: number): SkillQuery | null {
  const before = text.slice(0, start);
  const match = /(?:^|[\s([{])\$([\p{L}\p{N}_.:-]*)$/u.exec(before);
  if (!match) return null;
  const query = match[1]!;
  const from = start - query.length - 1;
  const suffix = /^[\p{L}\p{N}_.:-]*/u.exec(text.slice(start))![0];
  const token = (query + suffix).replace(/[.:]+$/u, "");
  if (token.length < query.length) return null;
  if (before.split("```").length % 2 === 0 || before.slice(before.lastIndexOf("\n") + 1).split("`").length % 2 === 0) return null;
  return { start: from, end: from + token.length + 1, query };
}

/** Only a deliberate pick can run a skill. A deleted or renamed mention loses that intent. */
export function mentionsSkill(text: string, name: string): boolean {
  const needle = "$" + name;
  for (let i = text.indexOf(needle); i >= 0; i = text.indexOf(needle, i + needle.length)) {
    const end = i + needle.length;
    const token = skillToken(text, end);
    if (token?.start === i && token.end === end) return true;
  }
  return false;
}

/** Pi expands one leading skill command. The original prompt remains its argument verbatim. */
export function skillPrompt(name: string, text: string): string {
  return "/skill:" + name + " " + text;
}
