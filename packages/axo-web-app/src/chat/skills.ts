import type { PiCommand } from "@axo/protocol";

/** A skill mention in a textarea. Positions are UTF-16 offsets, like selectionStart. */
export interface SkillQuery {
  start: number;
  end: number;
  query: string;
}

// Pi advertises "skill:name". Older catalogs may supply the bare name.
export function skillName(command: PiCommand): string {
  return command.name.replace(/^skill:/u, "");
}

const validName = /^[\p{L}\p{N}_-]+(?:[.:][\p{L}\p{N}_-]+)*$/u;

export function matchingSkills(commands: readonly PiCommand[], query: string): PiCommand[] {
  const q = query.toLowerCase();
  // Pi dispatches extensions before expanding skills, even if both publish the same command.
  const extensions = new Set(commands.filter(c => c.source === "extension").map(c => c.name));
  const names = new Set<string>();
  const ranked: { command: PiCommand; rank: number }[] = [];
  for (const command of commands) {
    if (command.source !== "skill") continue;
    const name = skillName(command);
    if (!validName.test(name) || names.has(name) || extensions.has("skill:" + name)) continue;
    names.add(name);
    const lower = name.toLowerCase();
    let index = 0;
    for (const char of lower) if (char === q[index]) index++;
    const rank = lower === q ? 0 : lower.startsWith(q) ? 1 : lower.includes(q) ? 2
      : index === q.length ? 3 : command.description.toLowerCase().includes(q) ? 4 : -1;
    if (rank >= 0) ranked.push({ command, rank });
  }
  return ranked.sort((a, b) => a.rank - b.rank).map(entry => entry.command);
}

/** Find just the token around a collapsed caret. Leave prices, shell variables and code alone. */
export function skillQuery(text: string, start: number, end: number): SkillQuery | null {
  if (start !== end) return null;
  const token = skillToken(text, start);
  if (!token || /^(?:[\d.]+|[A-Z_][A-Z_\d]*)$/u.test(text.slice(token.start + 1, token.end))) return null;
  return token;
}

function skillToken(text: string, start: number): SkillQuery | null {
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

export function insertSkill(text: string, token: SkillQuery, name: string) {
  const left = text.slice(0, token.start) + "$" + name;
  const right = text.slice(token.end);
  return { text: left + (right || " "), caret: left.length + (!right || right.startsWith(" ") ? 1 : 0) };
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

/** Fold Pi's expansion only when the original prompt still contains the corresponding mention. */
export function expandedSkill(text: string) {
  const header = /^<skill name="([^"\n]+)" location="[^"\n]+">\nReferences are relative to [^\n]+\.\n\n/u.exec(text);
  if (!header || !validName.test(header[1]!)) return null;
  const stop = text.indexOf("\n</skill>\n\n", header[0].length);
  if (stop < 0) return null;
  const prompt = text.slice(stop + "\n</skill>\n\n".length);
  if (!mentionsSkill(prompt, header[1]!)) return null;
  return { name: header[1]!, instructions: text.slice(0, stop + "\n</skill>".length), prompt };
}
