import { quoteFromBody } from "./capture.js";
import { isCurrent, type ContextRecord, type MemoryRecord, type MessageRecord, type PreferenceRecord, type ThreadRecord } from "./types.js";

const STALE_DAYS = 14;
/** How many memories a handoff includes. Cited ones come first. */
export const HANDOFF_MEMORY_LIMIT = 6;
const MEMORY_BODY_LIMIT = 180;
const CITATIONS_SHOWN = 4;

const STOP = new Set(
  "a an the and or of to for in on at by is it my me we our your you from with as be was were this that".split(" "),
);

/**
 * Compact text another assistant can pick up from: what's settled, the
 * records those decisions rest on, a few related memories, what's open,
 * and one concrete next task. Callers pass only records the reader may
 * see (Satchel.list already drops private ones and records that were
 * superseded or forgotten). Those are filtered again here, so a citation
 * or a memory line never surfaces one.
 *
 * A short notebook alone drifts: the next agent overwrites a good conclusion
 * with a weaker one. The bracketed ids and the memory lines are the way back
 * to the record the conclusion came from.
 */
export function handoffText(
  records: ContextRecord[],
  options: {
    threadId?: string;
    now?: Date;
    messages?: MessageRecord[];
    /** Display names in a shared space: "mem_B/muse" → "Alex's muse". */
    nameOf?: (writerOrMember: string) => string;
  } = {},
): string {
  const nameOf = options.nameOf ?? ((s: string) => s);
  const now = options.now ?? new Date();
  const visible = records.filter((r) => r.sensitivity !== "private" && isCurrent(r));
  const visibleIds = new Set(visible.map((r) => r.id));
  const threads = visible.filter((r): r is ThreadRecord => r.type === "thread");
  const thread = options.threadId
    ? threads.find((t) => t.id === options.threadId)
    : threads.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
  const prefs = visible.filter((r): r is PreferenceRecord => r.type === "preference");
  const memories = visible.filter((r): r is MemoryRecord => r.type === "memory");
  const citations = thread ? visibleCitations(thread, visibleIds) : {};
  const citedIds = new Set(Object.values(citations).flat());
  const picked = selectMemories(memories, thread, citations);

  const lines: string[] = [];
  const messages = options.messages ?? [];
  if (messages.length) {
    lines.push(`Messages for you (${messages.length}):`);
    for (const m of messages) {
      const about = m.threadId ? `, about thread ${m.threadId}` : "";
      lines.push(`- From ${nameOf(m.source.agent)}, ${m.createdAt.slice(0, 10)}${about} [id ${m.id}]: ${m.body}`);
    }
    lines.push("Tell me about these, then mark them read.", "");
  }
  if (thread) {
    lines.push(`Continuing: ${thread.title}`, "");
    lines.push("Decided (don't reopen these):");
    if (thread.decided.some((item) => citations[item]?.length)) {
      lines.push("Open a bracketed id with satchel_get before you replace that item.");
    }
    lines.push(...(thread.decided.length ? thread.decided.map((item) => decisionLine(item, citations[item])) : ["- nothing yet"]));
    lines.push("", "Still open:");
    lines.push(...bullets(thread.open, "nothing"));
    const owner = thread.assignee ? ` (${nameOf(thread.assignee)})` : "";
    lines.push("", `Next step${owner}: ${thread.next || "ask me what to do next"}`);
    if (thread.status === "confirmed") lines.push("Status: confirmed by me.");
    else lines.push("Nothing here is booked or confirmed unless it says so.");
    if (thread.body) lines.push("", "Notes:", thread.body);
  }
  if (picked.length) {
    lines.push("", "Memories (open an id with satchel_get):");
    for (const memory of picked) lines.push(memoryLine(memory));
  }
  if (prefs.length) {
    lines.push("", "About me:");
    for (const p of prefs) {
      const cited = citedIds.has(p.id) ? ` [${p.id}]` : "";
      const captured = quoteFromBody(p.body);
      let line = `- ${p.title}${cited}${p.body && !captured ? `: ${p.body}` : ""}`;
      if (p.status === "suggested" && captured) line += " (suggested, not confirmed yet)";
      if (p.observedAt) {
        const days = (now.getTime() - Date.parse(p.observedAt)) / 86_400_000;
        line += days > STALE_DAYS ? ` (as of ${p.observedAt.slice(0, 10)}, may be stale)` : ` (as of ${p.observedAt.slice(0, 10)})`;
      }
      lines.push(line);
    }
  }
  if (!lines.length) return "No shared context yet.";
  return lines.join("\n").trim() + "\n";
}

const bullets = (items: string[], empty: string) =>
  items.length ? items.map((i) => `- ${i}`) : [`- ${empty}`];

function decisionLine(text: string, sources: string[] | undefined): string {
  if (!sources?.length) return `- ${text}`;
  const shown = sources.slice(0, CITATIONS_SHOWN);
  const extra = sources.length - shown.length;
  return `- ${text} [${shown.join(", ")}${extra > 0 ? ` +${extra}` : ""}]`;
}

function visibleCitations(thread: ThreadRecord, visibleIds: Set<string>): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [item, sources] of Object.entries(thread.citations ?? {})) {
    const keep = sources.filter((id) => visibleIds.has(id));
    if (keep.length) out[item] = keep;
  }
  return out;
}

/** Cited memories first, then ones that share words with the thread, capped. */
function selectMemories(
  memories: MemoryRecord[],
  thread: ThreadRecord | undefined,
  citations: Record<string, string[]>,
): MemoryRecord[] {
  const byId = new Map(memories.map((m) => [m.id, m]));
  const chosen: MemoryRecord[] = [];
  const seen = new Set<string>();
  const add = (memory: MemoryRecord | undefined) => {
    if (!memory || seen.has(memory.id) || chosen.length >= HANDOFF_MEMORY_LIMIT) return;
    seen.add(memory.id);
    chosen.push(memory);
  };
  if (thread) {
    for (const item of thread.decided) {
      for (const id of citations[item] ?? []) add(byId.get(id));
    }
  }
  const rest = memories.filter((m) => !seen.has(m.id));
  const want = thread ? tokens(threadBlob(thread)) : new Set<string>();
  const ranked =
    thread && want.size > 0
      ? rest
          .map((m) => ({ m, score: scoreMemory(m, want) }))
          .filter((s) => s.score > 0)
          .sort((a, b) => b.score - a.score || b.m.updatedAt.localeCompare(a.m.updatedAt))
          .map((s) => s.m)
      : [...rest].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  for (const memory of ranked) add(memory);
  return chosen;
}

function threadBlob(thread: ThreadRecord): string {
  return [thread.title, thread.body, thread.next, ...thread.decided, ...thread.open].join(" ");
}

function tokens(text: string): Set<string> {
  const out = new Set<string>();
  for (const word of text.toLowerCase().split(/[^a-z0-9]+/)) {
    if (word.length > 2 && !STOP.has(word)) out.add(word);
  }
  return out;
}

function scoreMemory(memory: MemoryRecord, want: Set<string>): number {
  let score = 0;
  for (const word of tokens(memory.title)) if (want.has(word)) score += 3;
  for (const word of tokens(memory.body)) if (want.has(word)) score += 1;
  return score;
}

function memoryLine(memory: MemoryRecord): string {
  const when = (memory.observedAt ?? memory.updatedAt).slice(0, 10);
  const dated = /^\d{4}-\d{2}-\d{2}$/.test(when) ? `, ${when}` : "";
  const captured = quoteFromBody(memory.body);
  const shown = captured ? clip(captured) : memory.body ? clip(memory.body) : "";
  const body = shown ? `: ${shown}` : "";
  const suggested = memory.status === "suggested" && captured ? " (suggested, not confirmed yet)" : "";
  return `- ${memory.id} "${memory.title}" (${memory.kind}${dated})${body}${suggested}`;
}

function clip(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= MEMORY_BODY_LIMIT) return flat;
  return `${flat.slice(0, MEMORY_BODY_LIMIT - 1).trimEnd()}…`;
}
