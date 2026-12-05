import type { ContextRecord, MemoryRecord, MessageRecord, PreferenceRecord, ThreadRecord } from "./types.js";

const STALE_DAYS = 14;

/**
 * Compact text another assistant can pick up from: what's settled, what's
 * open, and one concrete next task. Callers pass only records the reader may
 * see (Satchel.list already drops private ones). Used by the MCP tool and for
 * copy-paste into agents without MCP, such as Dots.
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
  const visible = records.filter((r) => r.sensitivity !== "private");
  const threads = visible.filter((r): r is ThreadRecord => r.type === "thread");
  const thread = options.threadId
    ? threads.find((t) => t.id === options.threadId)
    : threads.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
  const prefs = visible.filter((r): r is PreferenceRecord => r.type === "preference");
  const memories = visible
    .filter((r): r is MemoryRecord => r.type === "memory")
    .sort((a, b) => rankMemory(b, now) - rankMemory(a, now))
    .slice(0, 5);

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
    lines.push(...bullets(thread.decided, "nothing yet"));
    lines.push("", "Still open:");
    lines.push(...bullets(thread.open, "nothing"));
    const owner = thread.assignee ? ` (${nameOf(thread.assignee)})` : "";
    lines.push("", `Next step${owner}: ${thread.next || "ask me what to do next"}`);
    if (thread.status === "confirmed") lines.push("Status: confirmed by me.");
    else lines.push("Nothing here is booked or confirmed unless it says so.");
    if (thread.body) lines.push("", "Notes:", thread.body);
  }
  if (prefs.length) {
    lines.push("", "About me:");
    for (const p of prefs) {
      let line = `- ${p.title}${p.body ? `: ${p.body}` : ""}`;
      if (p.observedAt) {
        const days = (now.getTime() - Date.parse(p.observedAt)) / 86_400_000;
        line += days > STALE_DAYS ? ` (as of ${p.observedAt.slice(0, 10)}, may be stale)` : ` (as of ${p.observedAt.slice(0, 10)})`;
      }
      lines.push(line);
    }
  }
  if (memories.length) {
    lines.push("", "Recent memories:");
    for (const m of memories) {
      let line = `- ${m.title}`;
      if (m.observedAt) {
        const days = (now.getTime() - Date.parse(m.observedAt)) / 86_400_000;
        line += days > STALE_DAYS ? ` (as of ${m.observedAt.slice(0, 10)}, may be stale)` : ` (as of ${m.observedAt.slice(0, 10)})`;
      }
      lines.push(line);
    }
  }
  if (!lines.length) return "No shared context yet.";
  return lines.join("\n").trim() + "\n";
}

function rankMemory(m: MemoryRecord, now: Date): number {
  const ageDays = Math.max(0, (now.getTime() - Date.parse(m.updatedAt)) / 86_400_000);
  const recency = 1 / (1 + ageDays / 14);
  const statusBoost = m.status === "confirmed" ? 0.4 : m.status === "preferred" ? 0.2 : 0;
  return recency + statusBoost;
}

const bullets = (items: string[], empty: string) =>
  items.length ? items.map((i) => `- ${i}`) : [`- ${empty}`];
