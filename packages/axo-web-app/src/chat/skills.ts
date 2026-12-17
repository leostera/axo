import { mentionsSkill, skillToken, validSkillName, type PiCommand, type SkillQuery } from "@axo/protocol";
export { mentionsSkill, skillPrompt, type SkillQuery } from "@axo/protocol";

// Pi advertises "skill:name". Older catalogs may supply the bare name.
export function skillName(command: PiCommand): string {
  return command.name.replace(/^skill:/u, "");
}

export function matchingSkills(commands: readonly PiCommand[], query: string): PiCommand[] {
  const q = query.toLowerCase();
  // Pi dispatches extensions before expanding skills, even if both publish the same command.
  const extensions = new Set(commands.filter(c => c.source === "extension").map(c => c.name));
  const names = new Set<string>();
  const ranked: { command: PiCommand; rank: number }[] = [];
  for (const command of commands) {
    if (command.source !== "skill") continue;
    const name = skillName(command);
    if (!validSkillName.test(name) || names.has(name) || extensions.has("skill:" + name)) continue;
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

export function insertSkill(text: string, token: SkillQuery, name: string) {
  const left = text.slice(0, token.start) + "$" + name;
  const right = text.slice(token.end);
  return { text: left + (right || " "), caret: left.length + (!right || right.startsWith(" ") ? 1 : 0) };
}

/** Fold Pi's expansion only when the original prompt still contains the corresponding mention. */
export function expandedSkill(text: string) {
  const header = /^<skill name="([^"\n]+)" location="[^"\n]+">\nReferences are relative to [^\n]+\.\n\n/u.exec(text);
  if (!header || !validSkillName.test(header[1]!)) return null;
  const stop = text.indexOf("\n</skill>\n\n", header[0].length);
  if (stop < 0) return null;
  const prompt = text.slice(stop + "\n</skill>\n\n".length);
  if (!mentionsSkill(prompt, header[1]!)) return null;
  return { name: header[1]!, instructions: text.slice(0, stop + "\n</skill>".length), prompt };
}
