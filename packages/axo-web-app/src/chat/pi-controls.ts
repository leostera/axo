import type { PiCommand, PiModel, PiRuntime, ThinkingLevel } from "@axo/protocol";
import type { WaitingPrompt } from "./workbench.ts";

/**
 * What the message box shows and offers of a Session's Pi (RFD0033): its model and thinking level,
 * the `/` list, and what a held Send can do.
 */

const levelNames: Record<ThinkingLevel, string> = {
  off: "Off", minimal: "Minimal", low: "Low", medium: "Medium", high: "High", xhigh: "Extra high", max: "Max",
};

export function levelName(level: ThinkingLevel): string {
  return levelNames[level];
}

/** "Opus 4.1 · High", as the box names what Pi runs; null until Pi has said. */
export function runtimeLabel(pi: PiRuntime | undefined): string | null {
  if (!pi?.model) return null;
  return pi.thinkingLevel === "off" ? pi.model.name : `${pi.model.name} · ${levelName(pi.thinkingLevel)}`;
}

/** The models by provider, in the order Pi lists them. */
export function modelsByProvider(models: readonly PiModel[]): Array<{ provider: string; models: PiModel[] }> {
  const groups = new Map<string, PiModel[]>();
  for (const model of models) groups.set(model.provider, [...(groups.get(model.provider) ?? []), model]);
  return [...groups].map(([provider, list]) => ({ provider, models: list }));
}

const WORD_BOUNDARY = /[\s\-_./:@·]/u;
const normalizeSeparators = (value: string) => value.replace(/[._]/gu, "-");

function scoreFuzzyPositions(text: string, positions: readonly number[]): number {
  let score = 0;
  let last = -1;
  let consecutive = 0;
  for (const pos of positions) {
    if (last === pos - 1) {
      consecutive += 1;
      score -= consecutive * 5;
    } else {
      consecutive = 0;
      if (last >= 0) score += (pos - last - 1) * 2;
    }
    if (pos === 0 || WORD_BOUNDARY.test(text[pos - 1]!)) score -= 10;
    score += pos * 0.1;
    last = pos;
  }
  return score;
}

function fuzzyMatchText(query: string, text: string): number | null {
  if (!query.length) return 0;
  if (query.length > text.length) return null;

  const greedy: number[] = [];
  let cursor = -1;
  for (let q = 0; q < query.length; q++) {
    const found = text.indexOf(query[q]!, cursor + 1);
    if (found === -1) return null;
    greedy.push(found);
    cursor = found;
  }
  let best = scoreFuzzyPositions(text, greedy);

  // Also check subsequence alignments starting at any word-boundary match of query[0]
  // so e.g. "opus46" aligns on "claude-opus-4-6" instead of an earlier 'o' in "anthropic/".
  for (let start = text.indexOf(query[0]!); start !== -1; start = text.indexOf(query[0]!, start + 1)) {
    if (start > 0 && !WORD_BOUNDARY.test(text[start - 1]!)) continue;
    const positions = [start];
    let pos = start;
    let ok = true;
    for (let q = 1; q < query.length; q++) {
      const next = text.indexOf(query[q]!, pos + 1);
      if (next === -1) { ok = false; break; }
      positions.push(next);
      pos = next;
    }
    if (!ok) break;
    best = Math.min(best, scoreFuzzyPositions(text, positions));
  }

  // Contiguous substring occurrences always beat scattered subsequences.
  for (let start = text.indexOf(query); start !== -1; start = text.indexOf(query, start + 1)) {
    const contiguous: number[] = [];
    for (let k = 0; k < query.length; k++) contiguous.push(start + k);
    best = Math.min(best, scoreFuzzyPositions(text, contiguous) - 12);
  }

  // Reject accidental scattered single-letter coincidences (e.g. "opus" across "anthr[o][p]ic/cla[u]de-[s]onnet").
  if (query.length >= 3 && best > 4) return null;
  if (query === text) best -= 100;
  return best;
}

function fuzzyMatchToken(token: string, fields: readonly string[], crossFields: readonly string[]): number | null {
  const normalizedToken = normalizeSeparators(token);
  const swapAlphaNum = /^([a-z]+)([0-9]+)$/u.exec(token);
  const swapNumAlpha = !swapAlphaNum ? /^([0-9]+)([a-z]+)$/u.exec(token) : null;
  const swapped = swapAlphaNum ? `${swapAlphaNum[2]}${swapAlphaNum[1]}`
    : swapNumAlpha ? `${swapNumAlpha[2]}${swapNumAlpha[1]}` : null;

  const scoreCandidate = (candidate: string, penalty: number): number | null => {
    let best: number | null = null;
    const direct = fuzzyMatchText(token, candidate);
    if (direct !== null) best = direct + penalty;
    const normCandidate = normalizeSeparators(candidate);
    if (normalizedToken !== token || normCandidate !== candidate) {
      const sep = fuzzyMatchText(normalizedToken, normCandidate);
      if (sep !== null) best = best === null ? sep + penalty + 1 : Math.min(best, sep + penalty + 1);
    }
    if (best === null && swapped) {
      const swap = fuzzyMatchText(swapped, normCandidate);
      if (swap !== null) best = swap + penalty + 5;
    }
    return best;
  };

  let best: number | null = null;
  for (const field of fields) {
    if (!field) continue;
    const score = scoreCandidate(field, 0);
    if (score !== null && (best === null || score < best)) best = score;
  }
  if (best === null) {
    for (const joined of crossFields) {
      if (!joined) continue;
      const score = scoreCandidate(joined, 4);
      if (score !== null && (best === null || score < best)) best = score;
    }
  }
  return best;
}

/** Fuzzy-search a large provider catalog across ID, name, account/provider label and provider, ranked best-first. */
export function matchingModels(models: readonly PiModel[], query: string): PiModel[] {
  const words = query.trim().toLocaleLowerCase().split(/\s+/u).filter(Boolean);
  if (!words.length) return [...models];
  const ranked: Array<{ model: PiModel; score: number; index: number }> = [];
  for (let index = 0; index < models.length; index++) {
    const model = models[index]!;
    const id = model.id.toLocaleLowerCase();
    const name = model.name.toLocaleLowerCase();
    const providerLabel = (model.providerLabel ?? "").toLocaleLowerCase();
    const provider = model.provider.toLocaleLowerCase();
    const fields = [id, name, providerLabel, provider];
    const crossFields = [
      providerLabel ? `${providerLabel} ${id}` : "",
      provider ? `${provider} ${id}` : "",
      providerLabel && name !== id ? `${providerLabel} ${name}` : "",
    ];
    let total = 0;
    let matched = true;
    for (const word of words) {
      const score = fuzzyMatchToken(word, fields, crossFields);
      if (score === null) { matched = false; break; }
      total += score;
    }
    if (matched) ranked.push({ model, score: total, index });
  }
  ranked.sort((a, b) => a.score - b.score || a.index - b.index);
  return ranked.map(entry => entry.model);
}

/** The thinking levels the model Pi runs supports, from what Pi listed of it. */
export function levelsOf(models: readonly PiModel[], pi: PiRuntime | undefined): ThinkingLevel[] {
  const current = pi?.model;
  return current ? models.find(model => model.provider === current.provider && model.id === current.id)?.thinkingLevels ?? [] : [];
}

/** What follows a `/` at the start of the box while the command is still being named, or null. */
export function slashQuery(draft: string): string | null {
  const match = /^\/(\S*)$/u.exec(draft);
  return match ? match[1]! : null;
}

/** The commands a query names: those it starts first, then those whose name has it, then by description. */
export function matchingCommands(commands: readonly PiCommand[], query: string): PiCommand[] {
  const q = query.toLowerCase();
  const rank = (command: PiCommand) => {
    const name = command.name.toLowerCase();
    if (name.startsWith(q)) return 0;
    if (name.includes(q)) return 1;
    if (command.description.toLowerCase().includes(q)) return 2;
    return 3;
  };
  return commands
    .map((command, index) => ({ command, index, rank: rank(command) }))
    .filter(entry => entry.rank < 3)
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map(entry => entry.command);
}

/** The box once a command is chosen: the command, ready for its arguments. */
export function withCommand(command: PiCommand): string {
  return `/${command.name} `;
}

/** What a waiting message says of itself. A queued one is in the log: it waits for the reply, or steers it. */
export function pendingLabel(prompt: Pick<WaitingPrompt, "state" | "delivery">): string {
  switch (prompt.state) {
    case "sending": return "Sending…";
    case "sent": return "Sent";
    case "waking": return "Waiting for the agent to start…";
    case "uncertain": return "Not confirmed yet · trying again";
    case "failed": return "Not sent · your next draft is unchanged";
    case "queued":
      return prompt.delivery === "steer" ? "Steering · read at the agent's next step"
        : prompt.delivery === "interrupt" ? "Interrupting · answered next"
          : "Queued · answered after the current reply";
  }
}

/** One row of the conversation: a message, or one of the person's messages the agent has not recorded yet. */
export type ConversationRow<M> = { kind: "message"; message: M; index: number } | { kind: "waiting"; prompt: WaitingPrompt };

/**
 * Recorded/live output stays in conversation order. Unconsumed prompts form a trailing queue,
 * not history anchored to the reply under which they were sent.
 */
export function conversationRows<M>(messages: readonly M[], waiting: readonly WaitingPrompt[]): ConversationRow<M>[] {
  return [
    ...messages.map((message, index): ConversationRow<M> => ({ kind: "message", message, index })),
    ...waiting.map((prompt): ConversationRow<M> => ({ kind: "waiting", prompt })),
  ];
}
