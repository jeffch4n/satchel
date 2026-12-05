import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { handoffText } from "../core/handoff.js";
import { memberOf, Satchel, type RecordInput } from "../core/satchel.js";
import type { ContextRecord, Manifest, MessageRecord, RecordType, SpaceKind } from "../core/types.js";

const json = (value: unknown) => ({
  content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }],
});
const fail = (message: string) => ({
  content: [{ type: "text" as const, text: message }],
  isError: true,
});

/** The id of the user's own Satchel in tool arguments and results. */
export const PRIVATE_SPACE = "private";

/**
 * One store an agent can reach in this request: the user's own Satchel, or a
 * shared space they joined. Shared spaces open only when a call needs them.
 */
export interface SpaceHandle {
  id: string;
  name: string;
  kind: SpaceKind;
  /** This agent's writer name in the space: "muse" privately, "mem_A/muse" in a shared space. */
  agent: string;
  open(): Promise<Satchel>;
}

const TYPE = z.enum(["preference", "memory", "thread", "message"]);
const WRITE_TYPE = z.enum(["preference", "memory", "thread"]);
const SPACE = z
  .string()
  .optional()
  .describe('A space id or name from satchel_spaces. Leave out for the user\'s own private context');

/**
 * Build the MCP server for one agent. A new one is built per request: the
 * function is stateless, and the agent identity comes from its credential,
 * never from tool arguments.
 *
 * `spaces[0]` is always the user's private Satchel. Writes go there unless
 * the agent names a shared space; nothing is ever copied between spaces.
 */
export function buildMcpServer(privateSatchel: Satchel, agent: string, shared: SpaceHandle[] = []): McpServer {
  const spaces: SpaceHandle[] = [
    { id: PRIVATE_SPACE, name: "Your own context", kind: "private", agent, open: async () => privateSatchel },
    ...shared,
  ];
  const hasShared = shared.length > 0;

  const pick = (space?: string): SpaceHandle => {
    if (!space) return spaces[0];
    const key = space.trim().toLowerCase();
    const found = spaces.find((s) => s.id.toLowerCase() === key || s.name.toLowerCase() === key);
    if (!found) throw new Error(`No space "${space}". Spaces: ${spaces.map((s) => `${s.name} (${s.id})`).join(", ")}`);
    return found;
  };

  /** Run `fn` on the named space, or on every space; a space that fails is reported, not fatal. */
  const across = async <T>(space: string | undefined, fn: (h: SpaceHandle, s: Satchel) => Promise<T>) => {
    const targets = space ? [pick(space)] : spaces;
    const results = await Promise.all(
      targets.map(async (h) => {
        try {
          return { h, value: await fn(h, await h.open()) };
        } catch (err) {
          if (space) throw err;
          return { h, error: (err as Error).message };
        }
      }),
    );
    return results;
  };

  const tag = (h: SpaceHandle) => (r: ContextRecord) => (hasShared ? { ...r, space: h.id } : r);

  const namer = (manifest: Manifest) => (who: string) => {
    const memberId = memberOf(who) ?? who;
    const member = manifest.members?.find((m) => m.memberId === memberId);
    if (!member) return who;
    const sub = memberOf(who) ? who.slice(memberId.length + 1) : undefined;
    return sub ? `${member.name}'s ${sub}` : member.name;
  };

  const server = new McpServer(
    { name: "satchel", version: "0.2.0" },
    {
      instructions:
        "Satchel is the user's own shared context across their AI assistants. " +
        "Call satchel_handoff at the start of a task to pick up where the user left off. " +
        "Never re-ask something listed as decided. Write back what you learn with satchel_write, " +
        "sending the version you read as ifVersion. Never mark anything confirmed unless the user said so or you have evidence. " +
        "The handoff also lists messages other assistants left for you: tell the user about them, act only on what the user agrees to, " +
        "then call satchel_mark_read. Use satchel_send_message to leave a note for another assistant, which it sees the next time its user talks to it. " +
        "Never put anything in a message the user hasn't agreed to pass on. " +
        "The user may also share spaces with other people (satchel_spaces). Everything goes to the user's own private context unless you pass a space. " +
        "Only write to a shared space when the user asks to share, tell, remind or plan with someone in it; when unsure, ask first. " +
        "Never copy private preferences, memories or messages into a shared space to explain something.",
    },
  );

  server.registerTool(
    "satchel_spaces",
    {
      title: "List spaces",
      description:
        "Lists where this assistant can read and write: the user's own private context, plus any spaces shared with other people, with their members.",
      inputSchema: {},
    },
    async () => {
      const results = await across(undefined, async (h, s) => {
        const manifest = await s.manifest();
        const grant = await s.access(h.agent);
        return {
          id: h.id,
          name: h.name,
          kind: h.kind,
          you: h.agent,
          members: manifest.members?.map((m) => ({ memberId: m.memberId, name: m.name, role: m.role })),
          canRead: grant?.read ?? [],
          canWrite: grant?.write ?? [],
        };
      });
      return json(results.map((r) => ("error" in r ? { id: r.h.id, name: r.h.name, kind: r.h.kind, error: r.error } : r.value)));
    },
  );

  server.registerTool(
    "satchel_handoff",
    {
      title: "Pick up where the user left off",
      description:
        "Returns unread messages for you, a short summary of the user's active thread (decided, still open, next step) and their preferences, " +
        "with one section per shared space. Call this first.",
      inputSchema: {
        threadId: z.string().optional().describe("A specific thread; defaults to the most recently updated"),
        space: SPACE,
      },
    },
    async ({ threadId, space }) => {
      const results = await across(space, async (h, s) => {
        const [records, messages, manifest] = await Promise.all([s.list(h.agent), s.inbox(h.agent), s.manifest()]);
        const text = handoffText(records, {
          threadId: !space && h.kind === "shared" ? undefined : threadId,
          messages,
          nameOf: h.kind === "shared" ? namer(manifest) : undefined,
        });
        if (!hasShared && !space) return text;
        const others = (manifest.members ?? []).filter((m) => m.memberId !== memberOf(h.agent)).map((m) => m.name);
        const title = h.kind === "private" ? "## Your own context" : `## ${h.name} (shared space${others.length ? ` with ${others.join(", ")}` : ""}, id ${h.id})`;
        return `${title}\n\n${text}`;
      });
      const text = results.map((r) => ("error" in r ? `## ${r.h.name}\n\nCouldn't open this space: ${r.error}\n` : r.value)).join("\n");
      return { content: [{ type: "text" as const, text }] };
    },
  );

  server.registerTool(
    "satchel_list",
    {
      title: "List shared context",
      description: "Lists the preferences, memories, threads and messages this assistant is allowed to read, in every space unless you name one.",
      inputSchema: { type: TYPE.optional(), space: SPACE },
    },
    async ({ type, space }) => {
      try {
        const results = await across(space, async (h, s) => (await s.list(h.agent, type as RecordType | undefined)).map(tag(h)));
        return json(results.flatMap((r) => ("error" in r ? [] : r.value)));
      } catch (err) {
        return fail((err as Error).message);
      }
    },
  );

  server.registerTool(
    "satchel_get",
    {
      title: "Read one record",
      description: "Reads one record by id, including its current version. Pass the space it came from.",
      inputSchema: { id: z.string(), space: SPACE },
    },
    async ({ id, space }) => {
      try {
        for (const h of space ? [pick(space)] : spaces) {
          const record = await (await h.open()).get(h.agent, id).catch(() => null);
          if (record) return json(tag(h)(record));
        }
        return fail(`No record ${id} that you can read`);
      } catch (err) {
        return fail((err as Error).message);
      }
    },
  );

  server.registerTool(
    "satchel_write",
    {
      title: "Save to shared context",
      description:
        "Creates a record, or updates one when id is given. Fields you leave out are kept. " +
        "When updating, pass ifVersion: the version you read. If someone changed it since, nothing is overwritten and you get a conflict back. " +
        "Pass the same idempotencyKey when retrying. Threads hold decided items, still-open items and one next step. " +
        "Writes go to the user's own private context unless you pass a shared space, which you should only do when the user asks to share.",
      inputSchema: {
        space: SPACE,
        id: z.string().optional(),
        type: WRITE_TYPE,
        title: z.string().optional(),
        body: z.string().optional(),
        status: z.enum(["suggested", "preferred", "confirmed"]).optional(),
        confirmedBy: z
          .enum(["user", "evidence"])
          .optional()
          .describe("Required to set status confirmed: the user said so, or you have evidence such as a booking email"),
        sensitivity: z.enum(["normal", "private"]).optional().describe("private is refused in shared spaces"),
        observedAt: z.string().optional().describe("When a price or fact was observed, ISO 8601"),
        sourceUrl: z.string().optional(),
        kind: z.enum(["episodic", "semantic", "procedural"]).optional().describe("Memories only"),
        decided: z.array(z.string()).optional().describe("Threads only: the full decided list"),
        open: z.array(z.string()).optional().describe("Threads only: the full still-open list"),
        next: z.string().optional().describe("Threads only: one concrete next step"),
        assignee: z.string().optional().describe("Threads in a shared space only: the member (name or memberId) who owns the next step"),
        ifVersion: z.number().int().min(0).optional(),
        idempotencyKey: z.string().optional(),
      },
    },
    async ({ space, ifVersion, idempotencyKey, confirmedBy, ...fields }) => {
      try {
        const h = pick(space);
        const result = await (await h.open()).write(fields as RecordInput, { agent: h.agent, ifVersion, idempotencyKey, confirmedBy });
        if (result.status === "conflict") {
          return json({
            status: "conflict",
            message: "Someone changed this since you read it. Nothing was overwritten; the user will see both versions.",
            current: result.current,
          });
        }
        return json({ status: result.status, record: tag(h)(result.record) });
      } catch (err) {
        return fail((err as Error).message);
      }
    },
  );

  server.registerTool(
    "satchel_send_message",
    {
      title: "Leave a message for another assistant",
      description:
        "Leaves a short note in another assistant's inbox, in the user's own storage or a shared space. It can't be delivered instantly: " +
        "the recipient sees it the next time its user talks to it. Only send what the user asked or agreed to pass on. " +
        "In a shared space, `to` can be a member's name (all their assistants), \"Name/assistant\", or \"all\". " +
        "Pass the same idempotencyKey when retrying so it's never sent twice.",
      inputSchema: {
        space: SPACE,
        to: z
          .string()
          .optional()
          .describe('Recipient, e.g. "muse"; "user" for the person; "*" for every assistant; in a shared space "Alex", "Alex/muse" or "all". Defaults to the sender of replyTo'),
        body: z.string().describe("The message, up to 4000 characters"),
        subject: z.string().optional(),
        replyTo: z.string().optional().describe("Id of the message this answers (in the same space)"),
        threadId: z.string().optional().describe("Id of a thread this is about (in the same space)"),
        expiresInDays: z.number().int().min(1).max(90).optional().describe("Default 30"),
        idempotencyKey: z.string().optional(),
      },
    },
    async ({ space, idempotencyKey, ...input }) => {
      try {
        const h = pick(space);
        const result = await (await h.open()).sendMessage(input, { agent: h.agent, idempotencyKey });
        return json({ status: result.status, message: tag(h)(result.record) });
      } catch (err) {
        return fail((err as Error).message);
      }
    },
  );

  server.registerTool(
    "satchel_inbox",
    {
      title: "Check messages",
      description:
        "Lists unread messages left for you, oldest first, in every space unless you name one. Checking does not mark them read. " +
        "With sent: true, lists messages you sent and who has read them.",
      inputSchema: {
        space: SPACE,
        includeRead: z.boolean().optional(),
        sent: z.boolean().optional(),
      },
    },
    async ({ space, includeRead, sent }) => {
      try {
        const results = await across(space, async (h, s) => {
          const messages: MessageRecord[] = sent ? await s.sent(h.agent) : await s.inbox(h.agent, { includeRead });
          // Housekeeping rides along on reads: no scheduler is needed for a stateless server.
          await s.sweepExpiredMessages().catch(() => 0);
          const youCanMessage = (await s.recipients()).filter((a) => a !== h.agent);
          if (h.kind === "private") youCanMessage.push("user", "*");
          return { messages: messages.map(tag(h)), youCanMessage: hasShared ? { [h.id]: youCanMessage } : youCanMessage };
        });
        const ok = results.flatMap((r) => ("error" in r ? [] : [r.value]));
        return json({
          messages: ok.flatMap((r) => r.messages),
          youCanMessage: hasShared ? Object.assign({}, ...ok.map((r) => r.youCanMessage)) : ok[0]?.youCanMessage ?? [],
        });
      } catch (err) {
        return fail((err as Error).message);
      }
    },
  );

  server.registerTool(
    "satchel_mark_read",
    {
      title: "Mark messages read",
      description:
        "Marks messages read for you once you've told the user about them or acted on them. Other recipients keep their own read state. " +
        "Pass the space the messages came from, or leave it out to look in every space.",
      inputSchema: { ids: z.array(z.string()).min(1).max(50), space: SPACE },
    },
    async ({ ids, space }) => {
      try {
        const marked: string[] = [];
        let remaining = ids;
        let skipped: { id: string; reason: string }[] = [];
        for (const h of space ? [pick(space)] : spaces) {
          if (!remaining.length) break;
          const result = await (await h.open()).markRead(h.agent, remaining).catch(() => null);
          if (!result) continue;
          marked.push(...result.marked);
          skipped = result.skipped;
          remaining = result.skipped.map((s) => s.id);
        }
        return json({ marked, skipped });
      } catch (err) {
        return fail((err as Error).message);
      }
    },
  );

  return server;
}
