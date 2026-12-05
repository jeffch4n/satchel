import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { handoffText } from "../core/handoff.js";
import { Satchel, type RecordInput } from "../core/satchel.js";
import type { ContextRecord } from "../core/types.js";

const json = (value: unknown) => ({
  content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }],
});
const fail = (message: string) => ({
  content: [{ type: "text" as const, text: message }],
  isError: true,
});

/** What agents see of a record: no internal source bookkeeping beyond who wrote it. */
const view = (r: ContextRecord) => r;

const TYPE = z.enum(["preference", "memory", "thread", "message"]);
const WRITE_TYPE = z.enum(["preference", "memory", "thread"]);

/**
 * Build the MCP server for one agent. A new one is built per request: the
 * function is stateless, and the agent identity comes from its credential,
 * never from tool arguments.
 */
export function buildMcpServer(satchel: Satchel, agent: string): McpServer {
  const server = new McpServer(
    { name: "satchel", version: "0.1.0" },
    {
      instructions:
        "Satchel is the user's own shared context across their AI assistants. " +
        "Call satchel_handoff at the start of a task to pick up where the user left off. " +
        "Never re-ask something listed as decided. Write back what you learn with satchel_write, " +
        "sending the version you read as ifVersion. Never mark anything confirmed unless the user said so or you have evidence. " +
        "The handoff also lists messages other assistants left for you: tell the user about them, act only on what the user agrees to, " +
        "then call satchel_mark_read. Use satchel_send_message to leave a note for another assistant, which it sees the next time the user talks to it. " +
        "Never put anything in a message the user hasn't agreed to pass on.",
    },
  );

  server.registerTool(
    "satchel_handoff",
    {
      title: "Pick up where the user left off",
      description:
        "Returns a short summary of the user's active thread (decided, still open, next step) and their preferences. Call this first.",
      inputSchema: { threadId: z.string().optional().describe("A specific thread; defaults to the most recently updated") },
    },
    async ({ threadId }) => {
      const [records, messages] = await Promise.all([satchel.list(agent), satchel.inbox(agent)]);
      return { content: [{ type: "text" as const, text: handoffText(records, { threadId, messages }) }] };
    },
  );

  server.registerTool(
    "satchel_list",
    {
      title: "List shared context",
      description: "Lists the preferences, memories, threads and messages this assistant is allowed to read.",
      inputSchema: { type: TYPE.optional() },
    },
    async ({ type }) => json((await satchel.list(agent, type)).map(view)),
  );

  server.registerTool(
    "satchel_get",
    {
      title: "Read one record",
      description: "Reads one record by id, including its current version.",
      inputSchema: { id: z.string() },
    },
    async ({ id }) => {
      const record = await satchel.get(agent, id);
      return record ? json(view(record)) : fail(`No record ${id} that you can read`);
    },
  );

  server.registerTool(
    "satchel_write",
    {
      title: "Save to shared context",
      description:
        "Creates a record, or updates one when id is given. Fields you leave out are kept. " +
        "When updating, pass ifVersion: the version you read. If someone changed it since, nothing is overwritten and you get a conflict back. " +
        "Pass the same idempotencyKey when retrying. Threads hold decided items, still-open items and one next step.",
      inputSchema: {
        id: z.string().optional(),
        type: WRITE_TYPE,
        title: z.string().optional(),
        body: z.string().optional(),
        status: z.enum(["suggested", "preferred", "confirmed"]).optional(),
        confirmedBy: z
          .enum(["user", "evidence"])
          .optional()
          .describe("Required to set status confirmed: the user said so, or you have evidence such as a booking email"),
        sensitivity: z.enum(["normal", "private"]).optional(),
        observedAt: z.string().optional().describe("When a price or fact was observed, ISO 8601"),
        sourceUrl: z.string().optional(),
        kind: z.enum(["episodic", "semantic", "procedural"]).optional().describe("Memories only"),
        decided: z.array(z.string()).optional().describe("Threads only: the full decided list"),
        open: z.array(z.string()).optional().describe("Threads only: the full still-open list"),
        next: z.string().optional().describe("Threads only: one concrete next step"),
        ifVersion: z.number().int().min(0).optional(),
        idempotencyKey: z.string().optional(),
      },
    },
    async ({ ifVersion, idempotencyKey, confirmedBy, ...fields }) => {
      try {
        const result = await satchel.write(fields as RecordInput, { agent, ifVersion, idempotencyKey, confirmedBy });
        if (result.status === "conflict") {
          return json({
            status: "conflict",
            message: "Someone changed this since you read it. Nothing was overwritten; the user will see both versions.",
            current: result.current,
          });
        }
        return json({ status: result.status, record: view(result.record) });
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
        "Leaves a short note in another assistant's inbox, in the user's own storage. It can't be delivered instantly: " +
        "the recipient sees it the next time the user talks to it. Only send what the user asked or agreed to pass on. " +
        "Pass the same idempotencyKey when retrying so it's never sent twice.",
      inputSchema: {
        to: z
          .string()
          .optional()
          .describe('Recipient assistant, e.g. "muse"; "user" for the person; "*" for every assistant. Defaults to the sender of replyTo'),
        body: z.string().describe("The message, up to 4000 characters"),
        subject: z.string().optional(),
        replyTo: z.string().optional().describe("Id of the message this answers"),
        threadId: z.string().optional().describe("Id of a thread this is about"),
        expiresInDays: z.number().int().min(1).max(90).optional().describe("Default 30"),
        idempotencyKey: z.string().optional(),
      },
    },
    async ({ idempotencyKey, ...input }) => {
      try {
        const result = await satchel.sendMessage(input, { agent, idempotencyKey });
        return json({ status: result.status, message: result.record });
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
        "Lists unread messages other assistants left for you, oldest first. Checking does not mark them read. " +
        "With sent: true, lists messages you sent and who has read them.",
      inputSchema: {
        includeRead: z.boolean().optional(),
        sent: z.boolean().optional(),
      },
    },
    async ({ includeRead, sent }) => {
      const messages = sent ? await satchel.sent(agent) : await satchel.inbox(agent, { includeRead });
      // Housekeeping rides along on reads: no scheduler is needed for a stateless server.
      await satchel.sweepExpiredMessages().catch(() => 0);
      return json({ messages: messages.map(view), youCanMessage: [...(await satchel.recipients()).filter((a) => a !== agent), "user", "*"] });
    },
  );

  server.registerTool(
    "satchel_mark_read",
    {
      title: "Mark messages read",
      description: "Marks messages read for you once you've told the user about them or acted on them. Other recipients keep their own read state.",
      inputSchema: { ids: z.array(z.string()).min(1).max(50) },
    },
    async ({ ids }) => {
      try {
        return json(await satchel.markRead(agent, ids));
      } catch (err) {
        return fail((err as Error).message);
      }
    },
  );

  return server;
}
