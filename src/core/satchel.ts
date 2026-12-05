import { monotonicFactory } from "ulid";
import { VersionConflictError, type StorageAdapter } from "./adapter.js";
import {
  FORMAT_VERSION,
  type AgentGrant,
  type ContextRecord,
  type LogEvent,
  type Manifest,
  type Member,
  type MemberRole,
  type MemoryKind,
  type MessageRecord,
  type RecordType,
  type Sensitivity,
  type SpaceLink,
  type Source,
  type Status,
  type ThreadRecord,
} from "./types.js";

/** Ids sort in creation order, even for records made in the same millisecond. */
const ulid = monotonicFactory();

/** The agent name used for edits the user makes themselves (app, sheet, CLI). */
export const USER = "user";

/** Writer name for housekeeping Satchel does itself, such as clearing expired messages. */
export const SYSTEM = "satchel";

/** Message `to` value that reaches every agent the user has connected. */
export const ALL_AGENTS = "*";
/** Message `to` value that reaches every member's agents in a shared space. */
export const ALL_MEMBERS = "all";

/** What a member's agents may do in a shared space, by role. */
export const ROLE_GRANTS: Record<MemberRole, { read: RecordType[]; write: RecordType[] }> = {
  owner: { read: ["preference", "memory", "thread", "message"], write: ["preference", "memory", "thread", "message"] },
  editor: { read: ["preference", "memory", "thread", "message"], write: ["preference", "memory", "thread", "message"] },
  reader: { read: ["preference", "memory", "thread", "message"], write: [] },
};

/** `mem_B/muse` → `mem_B`; a plain agent name has no member. */
export const memberOf = (agent: string): string | undefined =>
  agent.includes("/") ? agent.slice(0, agent.indexOf("/")) : undefined;

export const MESSAGE_DEFAULT_DAYS = 30;
export const MESSAGE_MAX_DAYS = 90;
/** Expired messages stay this long (hidden) before Satchel removes them. */
export const MESSAGE_GRACE_DAYS = 30;
export const MESSAGE_MAX_LENGTH = 4000;

export interface MessageInput {
  /** An agent name, "user", or "*" for every agent. Defaults to the sender of `replyTo`. */
  to?: string;
  body: string;
  /** Short subject; defaults to the first line of the body. */
  subject?: string;
  replyTo?: string;
  threadId?: string;
  /** Days until it expires: 1 to 90, default 30. */
  expiresInDays?: number;
}

/** Fields a writer may set. Omitted fields keep their stored value. */
export interface RecordInput {
  id?: string;
  type: RecordType;
  title?: string;
  body?: string;
  status?: Status;
  sensitivity?: Sensitivity;
  sourceUrl?: string;
  observedAt?: string;
  kind?: MemoryKind;
  decided?: string[];
  open?: string[];
  /** Threads only: append items to decided without replacing the whole list. */
  addDecided?: string[];
  /** Threads only: append items to open without replacing the whole list. */
  addOpen?: string[];
  /** Threads only: remove matching items from open. */
  removeOpen?: string[];
  next?: string;
  /** Threads in a shared space: a memberId or member name who owns the next step. */
  assignee?: string;
}

export interface WriteOptions {
  /** Who is writing: an agent name, or USER. */
  agent: string;
  /** The version the writer read. Required when updating; omit when creating. */
  ifVersion?: number;
  /** Retrying with the same key never creates a duplicate change. */
  idempotencyKey?: string;
  /**
   * Required to set status "confirmed": only a user statement or evidence
   * (for example a booking email) may confirm something.
   */
  confirmedBy?: "user" | "evidence";
}

export type WriteResult =
  | { status: "written" | "replayed"; record: ContextRecord }
  | { status: "conflict"; current: ContextRecord | null; proposed: ContextRecord };

export class AccessDeniedError extends Error {
  constructor(agent: string, action: "read" | "write", type: RecordType) {
    super(`Agent "${agent}" has no ${action} grant for ${type} records`);
    this.name = "AccessDeniedError";
  }
}

export class ValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ValidationError";
  }
}

const now = () => new Date().toISOString();

/**
 * The one place that holds Satchel's rules: merging, status, grants, privacy
 * and conflicts. It works the same over any StorageAdapter.
 */
export class Satchel {
  private readonly clock: () => string;
  private readonly ceiling?: { read: RecordType[]; write: RecordType[] };

  constructor(
    readonly storage: StorageAdapter,
    clockOrOpts: (() => string) | { clock?: () => string; ceiling?: { read: RecordType[]; write: RecordType[] } } = now,
  ) {
    if (typeof clockOrOpts === "function") {
      this.clock = clockOrOpts;
    } else {
      this.clock = clockOrOpts.clock ?? now;
      this.ceiling = clockOrOpts.ceiling;
    }
  }

  /** Prepare storage and write a manifest if there is none. */
  async init(): Promise<Manifest> {
    await this.storage.init();
    const existing = await this.storage.getManifest();
    if (existing) return existing;
    const manifest: Manifest = {
      format: "satchel",
      formatVersion: FORMAT_VERSION,
      createdAt: this.clock(),
      grants: [],
    };
    await this.storage.setManifest(manifest);
    return manifest;
  }

  async grant(grant: AgentGrant): Promise<void> {
    if (grant.agent === USER) throw new ValidationError("The user always has full access");
    const manifest = await this.requireManifest();
    manifest.grants = manifest.grants.filter((g) => g.agent !== grant.agent).concat(grant);
    await this.storage.setManifest(manifest);
  }

  async revoke(agent: string): Promise<void> {
    const manifest = await this.requireManifest();
    manifest.grants = manifest.grants.filter((g) => g.agent !== agent);
    await this.storage.setManifest(manifest);
  }

  /**
   * Records an agent may see: only granted types, never private records.
   * The user sees everything.
   */
  async list(agent: string, type?: RecordType): Promise<ContextRecord[]> {
    const records = await this.storage.list(type);
    if (agent === USER) return records;
    const grant = await this.grantFor(agent);
    const at = this.clock();
    return records.filter(
      (r) =>
        grant?.read.includes(r.type) &&
        r.sensitivity !== "private" &&
        (r.type !== "message" || (canSee(r, agent) && !expired(r, at))),
    );
  }

  async get(agent: string, id: string): Promise<ContextRecord | null> {
    const record = await this.storage.get(id);
    if (!record || agent === USER) return record;
    const grant = await this.grantFor(agent);
    if (!grant?.read.includes(record.type) || record.sensitivity === "private") return null;
    if (record.type === "message" && !canSee(record, agent)) return null;
    return record;
  }

  /**
   * A message by id, including one already deleted because everyone it was
   * for has read it: that last copy comes from the log. Use it to answer or
   * look up a message, never to list an inbox.
   */
  async findMessage(agent: string, id: string): Promise<MessageRecord | null> {
    const live = await this.storage.get(id);
    if (live) {
      const seen = await this.get(agent, id);
      return seen?.type === "message" ? seen : null;
    }
    if (agent !== USER && !(await this.grantFor(agent))?.read.includes("message")) return null;
    const log = await this.storage.readLog();
    for (let i = log.length - 1; i >= 0; i--) {
      const r = log[i].record;
      if (log[i].recordId !== id || r?.type !== "message") continue;
      return agent === USER || canSee(r, agent) ? r : null;
    }
    return null;
  }

  async write(input: RecordInput, opts: WriteOptions): Promise<WriteResult> {
    if (input.type === "message") {
      throw new ValidationError("Messages are sent with sendMessage and can't be edited; send a reply instead");
    }
    await this.checkWrite(opts.agent, input.type);
    const manifest = await this.storage.getManifest();
    if (manifest?.space?.kind === "shared") {
      if (input.sensitivity === "private") {
        throw new ValidationError("A shared space can't hold private records; keep those in your own Satchel");
      }
      if (input.assignee) input = { ...input, assignee: this.resolveMember(manifest, input.assignee) };
    } else if (input.assignee) {
      throw new ValidationError("assignee is only for threads in a shared space");
    }
    const idempotencyKey = opts.idempotencyKey ?? ulid();
    const existing = input.id ? await this.storage.get(input.id) : null;

    if (existing && existing.type !== input.type) {
      throw new ValidationError(`Record ${existing.id} is a ${existing.type}, not a ${input.type}`);
    }
    if (existing && opts.ifVersion === undefined) {
      throw new ValidationError(`Updating ${existing.id} needs ifVersion (the version you read)`);
    }
    if (input.status === "confirmed" && existing?.status !== "confirmed" && !opts.confirmedBy) {
      throw new ValidationError(
        "Only a user statement or evidence can confirm a record; pass confirmedBy",
      );
    }

    const proposed = this.merge(existing, input, opts.agent);
    const ifVersion = existing ? opts.ifVersion! : (opts.ifVersion ?? 0);
    const event: LogEvent = {
      at: proposed.updatedAt,
      action: existing ? "update" : "create",
      recordId: proposed.id,
      recordType: proposed.type,
      agent: opts.agent,
      version: proposed.version,
      idempotencyKey,
      record: proposed,
    };

    try {
      const { record, replayed } = await this.storage.put(proposed, ifVersion, event);
      return { status: replayed ? "replayed" : "written", record };
    } catch (err) {
      if (!(err instanceof VersionConflictError)) throw err;
      // 3-way CRDT-lite auto-merge for collaborative threads: if both sides
      // touched disjoint fields or appended distinct list items, merge cleanly.
      if (ifVersion > 0 && proposed.type === "thread" && err.current?.type === "thread") {
        const merged = await this.tryMergeThread(ifVersion, err.current, proposed, opts.agent);
        if (merged) {
          try {
            const mergeEvent: LogEvent = { ...event, version: merged.version, record: merged };
            const { record, replayed } = await this.storage.put(merged, err.current.version, mergeEvent);
            return { status: replayed ? "replayed" : "written", record };
          } catch (retryErr) {
            if (!(retryErr instanceof VersionConflictError)) throw retryErr;
            // Fell into another concurrent race; fall through to standard conflict logging.
          }
        }
      }
      // Keep both versions: the stored one stays, the proposal goes to the log.
      await this.storage.appendLog({
        ...event,
        action: "conflict",
        version: err.current?.version ?? 0,
        idempotencyKey: `${idempotencyKey}:conflict`,
      });
      return { status: "conflict", current: err.current, proposed };
    }
  }

  /** Deleting is always explicit; a write that omits fields never erases them. */
  async delete(
    id: string,
    opts: { agent: string; ifVersion: number; idempotencyKey?: string },
  ): Promise<{ status: "deleted" | "replayed" | "missing" }> {
    const existing = await this.storage.get(id);
    if (!existing) return { status: "missing" };
    await this.checkWrite(opts.agent, existing.type);
    if (existing.type === "message" && opts.agent !== USER && existing.source.agent !== opts.agent) {
      throw new ValidationError("Agents can only delete messages they sent");
    }
    const { replayed } = await this.storage.remove(id, opts.ifVersion, {
      at: this.clock(),
      action: "delete",
      recordId: id,
      recordType: existing.type,
      agent: opts.agent,
      version: existing.version,
      idempotencyKey: opts.idempotencyKey ?? ulid(),
    });
    return { status: replayed ? "replayed" : "deleted" };
  }

  /**
   * Leave a message in another agent's inbox (or the user's, or every
   * agent's). It waits in the user's storage until the recipient next calls
   * Satchel. Retrying with the same idempotency key never sends it twice.
   */
  async sendMessage(
    input: MessageInput,
    opts: { agent: string; idempotencyKey?: string },
  ): Promise<{ status: "written" | "replayed"; record: MessageRecord }> {
    await this.checkWrite(opts.agent, "message");
    const body = input.body?.trim() ?? "";
    if (!body) throw new ValidationError("A message needs a body");
    if (body.length > MESSAGE_MAX_LENGTH) {
      throw new ValidationError(`Messages are short notes: at most ${MESSAGE_MAX_LENGTH} characters. Put longer content in a thread and link it with threadId`);
    }

    let to = input.to;
    if (input.replyTo) {
      const original = await this.findMessage(opts.agent, input.replyTo);
      if (!original) throw new ValidationError(`No message ${input.replyTo} that you can read`);
      to ??= original.source.agent;
    }
    if (!to) throw new ValidationError("Say who the message is for: an agent name, \"user\", or \"*\" for every agent");
    const manifest = await this.storage.getManifest();
    if (manifest?.space?.kind === "shared") to = this.resolveRecipient(manifest, to);
    const recipients = await this.recipients();
    const memberAgent = manifest?.space?.kind === "shared" && manifest.members?.some((m) => m.memberId === memberOf(to!));
    if (to !== ALL_AGENTS && to !== USER && !recipients.includes(to) && !memberAgent) {
      throw new ValidationError(
        `"${to}" isn't connected to this Satchel or can't read messages. You can message: ${[...recipients, USER, ALL_AGENTS].join(", ")}`,
      );
    }
    if (to === opts.agent) throw new ValidationError("That's you; pick another recipient");
    if (input.threadId && (await this.storage.get(input.threadId))?.type !== "thread") {
      throw new ValidationError(`No thread ${input.threadId}`);
    }

    const days = input.expiresInDays ?? MESSAGE_DEFAULT_DAYS;
    if (!Number.isInteger(days) || days < 1 || days > MESSAGE_MAX_DAYS) {
      throw new ValidationError(`expiresInDays must be a whole number from 1 to ${MESSAGE_MAX_DAYS}`);
    }
    const at = this.clock();
    const record: MessageRecord = {
      id: ulid(),
      type: "message",
      title: (input.subject?.trim() || body.split("\n")[0]).slice(0, 80),
      body,
      version: 1,
      status: "suggested",
      sensitivity: "normal",
      source: { agent: opts.agent },
      createdAt: at,
      updatedAt: at,
      to,
      expiresAt: new Date(Date.parse(at) + days * 86_400_000).toISOString(),
      readBy: [],
    };
    if (input.replyTo) record.replyTo = input.replyTo;
    if (input.threadId) record.threadId = input.threadId;

    const idempotencyKey = opts.idempotencyKey ?? ulid();
    const { record: stored, replayed } = await this.storage.put(record, 0, {
      at,
      action: "create",
      recordId: record.id,
      recordType: "message",
      agent: opts.agent,
      version: 1,
      idempotencyKey,
      record,
    });
    if (!replayed) return { status: "written", record: stored as MessageRecord };
    // A retry: answer with the message the first attempt stored, not a new id.
    const first = (await this.storage.readLog()).find((e) => e.idempotencyKey === idempotencyKey && e.action === "create");
    const original = first && (await this.storage.get(first.recordId));
    return { status: "replayed", record: (original?.type === "message" ? original : stored) as MessageRecord };
  }

  /**
   * Messages waiting for `agent`: addressed to it (or to every agent), not
   * sent by it, not expired, and by default not yet marked read. Oldest first.
   * Reading does not mark anything read; call markRead once acted on.
   */
  async inbox(agent: string, opts: { includeRead?: boolean } = {}): Promise<MessageRecord[]> {
    const at = this.clock();
    return (await this.list(agent, "message"))
      .filter((m): m is MessageRecord => m.type === "message")
      .filter(
        (m) =>
          (agent === USER ? m.to === USER : addressedTo(m, agent)) &&
          m.source.agent !== agent &&
          !expired(m, at) &&
          (opts.includeRead || !m.readBy.includes(agent)),
      );
  }

  /** Messages `agent` sent that haven't expired, with who has read them. */
  async sent(agent: string): Promise<MessageRecord[]> {
    return (await this.list(agent, "message")).filter(
      (m): m is MessageRecord => m.type === "message" && m.source.agent === agent,
    );
  }

  /**
   * Add `agent` to each message's readBy. Read state is a set, so a version
   * clash with another reader is retried on the fresh copy rather than
   * reported as a conflict.
   */
  async markRead(
    agent: string,
    ids: string[],
  ): Promise<{ marked: string[]; skipped: { id: string; reason: string }[] }> {
    if (agent !== USER) {
      const grant = await this.grantFor(agent);
      if (!grant?.read.includes("message")) throw new AccessDeniedError(agent, "read", "message");
    }
    const marked: string[] = [];
    const skipped: { id: string; reason: string }[] = [];
    const manifest = await this.storage.getManifest();
    const run = async () => {
      for (const id of ids) {
        let done = false;
        for (let attempt = 0; attempt < 3 && !done; attempt++) {
          const m = await this.storage.get(id);
          if (m?.type !== "message" || (agent !== USER && !addressedTo(m, agent))) {
            skipped.push({ id, reason: "not a message addressed to you" });
            done = true;
            break;
          }
          if (m.readBy.includes(agent)) {
            marked.push(id);
            done = true;
            break;
          }
          const at = this.clock();
          const next: MessageRecord = { ...m, readBy: [...m.readBy, agent], version: m.version + 1, updatedAt: at };
          const event = { at, recordId: id, recordType: "message" as const, agent, version: next.version, idempotencyKey: ulid(), record: next };
          try {
            // The last reader deletes it: nobody needs it in storage any more.
            // The log keeps that final copy, so replies and lookups still work.
            if (readByAll(next, manifest)) await this.storage.remove(id, m.version, { ...event, action: "delete" });
            else await this.storage.put(next, m.version, { ...event, action: "update" });
            marked.push(id);
            done = true;
          } catch (err) {
            if (!(err instanceof VersionConflictError)) throw err;
            (this.storage as { invalidateCache?: () => void }).invalidateCache?.();
          }
        }
        if (!done) skipped.push({ id, reason: "busy; try again" });
      }
    };
    const batcher = this.storage as { runBatch?: <T>(fn: () => Promise<T>) => Promise<T> };
    if (ids.length > 1 && batcher.runBatch) await batcher.runBatch(run);
    else await run();
    return { marked, skipped };
  }

  /**
   * Remove messages everyone they were for has read (such as ones read before
   * read messages were deleted on the spot), and, as a backstop, messages
   * that expired more than MESSAGE_GRACE_DAYS ago, read or not. The log keeps
   * them. Safe to call often; does at most `max` deletes per call so a
   * request stays fast.
   */
  async sweepExpiredMessages(max = 5): Promise<number> {
    const cutoff = new Date(Date.parse(this.clock()) - MESSAGE_GRACE_DAYS * 86_400_000).toISOString();
    const manifest = await this.storage.getManifest();
    const old = (await this.storage.list("message"))
      .filter((m): m is MessageRecord => m.type === "message" && (m.expiresAt < cutoff || readByAll(m, manifest)))
      .slice(0, max);
    let removed = 0;
    for (const m of old) {
      try {
        await this.storage.remove(m.id, m.version, {
          at: this.clock(),
          action: "delete",
          recordId: m.id,
          recordType: "message",
          agent: SYSTEM,
          version: m.version,
          idempotencyKey: `expire:${m.id}`,
        });
        removed++;
      } catch (err) {
        if (!(err instanceof VersionConflictError)) throw err;
      }
    }
    return removed;
  }

  /**
   * Who a message can be addressed to: agents granted read on messages, and
   * in a shared space also each member (all their agents) and "all".
   */
  async recipients(): Promise<string[]> {
    const manifest = await this.storage.getManifest();
    const agents = (manifest?.grants ?? []).filter((g) => g.read.includes("message")).map((g) => g.agent);
    if (manifest?.space?.kind !== "shared") return agents;
    return [...agents, ...(manifest.members ?? []).map((m) => m.memberId), ALL_MEMBERS];
  }

  /** What `agent` may read and write here, after role limits. */
  async access(agent: string): Promise<AgentGrant | undefined> {
    return this.grantFor(agent);
  }

  async manifest(): Promise<Manifest> {
    return this.requireManifest();
  }

  // ---- Spaces -------------------------------------------------------------

  /**
   * The person this private Satchel belongs to. Creates their memberId the
   * first time, so older Satchels can join shared spaces without migrating.
   */
  async owner(name?: string): Promise<{ memberId: string; name: string }> {
    const manifest = await this.requireManifest();
    if (manifest.space?.kind === "shared") throw new ValidationError("A shared space has members, not an owner record");
    if (manifest.owner) {
      if (name && manifest.owner.name !== name) {
        manifest.owner = { ...manifest.owner, name };
        await this.storage.setManifest(manifest);
      }
      return manifest.owner;
    }
    manifest.owner = { memberId: `mem_${ulid()}`, name: name || "Me" };
    await this.storage.setManifest(manifest);
    return manifest.owner;
  }

  /** Turn an empty store into a shared space owned by `owner`. */
  async initShared(
    space: { id?: string; name: string },
    owner: { memberId: string; name: string },
    agents: string[] = [],
  ): Promise<Manifest> {
    await this.storage.init();
    const existing = await this.storage.getManifest();
    if (existing?.space?.kind === "shared") return existing;
    if ((await this.storage.list()).length > 0) throw new ValidationError("A shared space must start empty");
    const manifest: Manifest = {
      format: "satchel",
      formatVersion: FORMAT_VERSION,
      createdAt: this.clock(),
      space: { id: space.id ?? `spc_${ulid()}`, name: space.name, kind: "shared" },
      members: [],
      grants: [],
    };
    await this.storage.setManifest(manifest);
    await this.addMember(owner, "owner", agents);
    return this.requireManifest();
  }

  /**
   * Add or update a member of a shared space and grant their agents what
   * their role allows. A member's agents write as `${memberId}/${agent}`.
   */
  async addMember(person: { memberId: string; name: string }, role: MemberRole, agents: string[] = []): Promise<Member> {
    const manifest = await this.requireShared();
    const members = manifest.members ?? [];
    const prior = members.find((m) => m.memberId === person.memberId);
    if (prior?.role === "owner") role = "owner";
    else if (role === "owner" && members.some((m) => m.role === "owner")) role = "editor";
    const member: Member = { memberId: person.memberId, name: person.name, role, joinedAt: prior?.joinedAt ?? this.clock() };
    manifest.members = members.filter((m) => m.memberId !== person.memberId).concat(member);
    const prefix = `${person.memberId}/`;
    // Agents listed here get explicit grants; any other agent of this member gets its role's access.
    manifest.grants = manifest.grants
      .filter((g) => !g.agent.startsWith(prefix))
      .concat(agents.map((a) => ({ agent: prefix + a, ...ROLE_GRANTS[role] })));
    await this.storage.setManifest(manifest);
    return member;
  }

  /** Remove a member and every grant of their agents. The owner can't be removed; they delete the space instead. */
  async removeMember(memberId: string): Promise<void> {
    const manifest = await this.requireShared();
    const member = manifest.members?.find((m) => m.memberId === memberId);
    if (!member) return;
    if (member.role === "owner") throw new ValidationError("The owner can't be removed; transfer or delete the space");
    manifest.members = manifest.members!.filter((m) => m.memberId !== memberId);
    manifest.grants = manifest.grants.filter((g) => memberOf(g.agent) !== memberId);
    await this.storage.setManifest(manifest);
  }

  /** Private space: remember a shared space this user joined. */
  async linkSpace(link: SpaceLink): Promise<void> {
    const manifest = await this.requireManifest();
    if (manifest.space?.kind === "shared") throw new ValidationError("Spaces are listed in your own Satchel, not a shared one");
    manifest.spaces = (manifest.spaces ?? []).filter((s) => s.id !== link.id).concat(link);
    await this.storage.setManifest(manifest);
  }

  async unlinkSpace(id: string): Promise<void> {
    const manifest = await this.requireManifest();
    manifest.spaces = (manifest.spaces ?? []).filter((s) => s.id !== id);
    await this.storage.setManifest(manifest);
  }

  /** "Alex", "alex" or "mem_B" → "mem_B". */
  private resolveMember(manifest: Manifest, who: string): string {
    const members = manifest.members ?? [];
    const found =
      members.find((m) => m.memberId === who) ??
      members.find((m) => m.name.toLowerCase() === who.trim().toLowerCase());
    if (!found) {
      throw new ValidationError(`No member "${who}" in this space. Members: ${members.map((m) => m.name).join(", ")}`);
    }
    return found.memberId;
  }

  /** In a shared space, accept member names: "Alex" → "mem_B", "Alex/muse" → "mem_B/muse". */
  private resolveRecipient(manifest: Manifest, to: string): string {
    if (to === USER) throw new ValidationError("In a shared space, name the member (or \"all\") instead of \"user\"");
    if (to === ALL_AGENTS || to === ALL_MEMBERS) return to;
    const [who, agent] = to.split("/", 2);
    const members = manifest.members ?? [];
    const known = members.some((m) => m.memberId === who) || members.some((m) => m.name.toLowerCase() === who.toLowerCase());
    if (!known) return to;
    const memberId = this.resolveMember(manifest, who);
    return agent ? `${memberId}/${agent}` : memberId;
  }

  private async requireShared(): Promise<Manifest> {
    const manifest = await this.requireManifest();
    if (manifest.space?.kind !== "shared") throw new ValidationError("Not a shared space");
    return manifest;
  }

  /** Conflicts still waiting for the user: the stored record has not changed since. */
  async conflicts(): Promise<
    { current: ContextRecord | null; proposed: ContextRecord; at: string; agent: string }[]
  > {
    const log = await this.storage.readLog({ action: "conflict" });
    const open = [];
    for (const e of log) {
      if (e.action !== "conflict" || !e.record) continue;
      const current = await this.storage.get(e.recordId);
      if ((current?.version ?? 0) === e.version) {
        open.push({ current, proposed: e.record, at: e.at, agent: e.agent });
      }
    }
    return open;
  }

  /** Every version a record has had, oldest first, for review or undo. */
  async history(id: string): Promise<LogEvent[]> {
    return this.storage.readLog({ recordId: id });
  }

  /**
   * Search readable records by keyword/relevance. Uses native backend search
   * (e.g. Postgres tsvector GIN) when available, otherwise BM25-weighted token scoring.
   */
  async search(
    agent: string,
    query: string,
    opts: { type?: RecordType; limit?: number } = {},
  ): Promise<ContextRecord[]> {
    const q = query.trim();
    if (!q) return [];
    const limit = Math.min(Math.max(opts.limit ?? 10, 1), 50);
    const grant = agent === USER ? undefined : await this.grantFor(agent);
    if (agent !== USER && !grant) return [];
    if (opts.type && grant && !grant.read.includes(opts.type)) return [];

    if (this.storage.search) {
      const hits = await this.storage.search(q, { type: opts.type, limit: limit * 2 });
      return hits
        .filter((r) => agent === USER || (r.sensitivity !== "private" && grant!.read.includes(r.type)))
        .slice(0, limit);
    }

    const candidates = await this.list(agent, opts.type);
    const terms = tokenize(q);
    if (!terms.length) return [];
    const qLower = q.toLowerCase();
    const nowMs = Date.parse(this.clock());
    const scored: { record: ContextRecord; score: number }[] = [];
    for (const r of candidates) {
      const s = scoreRecord(r, terms, qLower, nowMs);
      if (s > 0) scored.push({ record: r, score: s });
    }
    scored.sort((a, b) => b.score - a.score || b.record.updatedAt.localeCompare(a.record.updatedAt));
    return scored.slice(0, limit).map((x) => x.record);
  }

  /** Attempt a clean 3-way merge of a thread conflict against its base version in the log. */
  private async tryMergeThread(
    baseVersion: number,
    current: ThreadRecord,
    proposed: ThreadRecord,
    agent: string,
  ): Promise<ThreadRecord | null> {
    const hist = await this.history(proposed.id);
    const baseEvent = hist.find((e) => (e.action === "create" || e.action === "update") && e.version === baseVersion && e.record?.type === "thread");
    const base = baseEvent?.record?.type === "thread" ? baseEvent.record : undefined;
    if (!base) return null;

    const pickScalar = <T>(b: T, c: T, p: T): { ok: true; value: T } | { ok: false } => {
      if (p === b) return { ok: true, value: c };
      if (c === b) return { ok: true, value: p };
      if (c === p) return { ok: true, value: c };
      return { ok: false };
    };

    const title = pickScalar(base.title, current.title, proposed.title);
    const body = pickScalar(base.body, current.body, proposed.body);
    const next = pickScalar(base.next, current.next, proposed.next);
    const status = pickScalar(base.status, current.status, proposed.status);
    const sensitivity = pickScalar(base.sensitivity, current.sensitivity, proposed.sensitivity);
    const assignee = pickScalar(base.assignee, current.assignee, proposed.assignee);
    if (!title.ok || !body.ok || !next.ok || !status.ok || !sensitivity.ok || !assignee.ok) return null;

    const merged: ThreadRecord = {
      ...current,
      title: title.value,
      body: body.value,
      next: next.value,
      status: status.value,
      sensitivity: sensitivity.value,
      decided: mergeStringSet(base.decided, current.decided, proposed.decided),
      open: mergeStringSet(base.open, current.open, proposed.open),
      version: current.version + 1,
      source: { agent },
      updatedAt: this.clock(),
    };
    if (assignee.value) merged.assignee = assignee.value;
    else delete merged.assignee;
    return merged;
  }

  private merge(existing: ContextRecord | null, input: RecordInput, agent: string): ContextRecord {
    const at = this.clock();
    const source: Source = { agent };
    if (input.sourceUrl) source.url = input.sourceUrl;
    const pick = <T>(value: T | undefined, fallback: T): T =>
      value === undefined ? fallback : value;

    const base = {
      id: existing?.id ?? input.id ?? ulid(),
      title: pick(input.title, existing?.title ?? ""),
      body: pick(input.body, existing?.body ?? ""),
      version: (existing?.version ?? 0) + 1,
      status: pick(input.status, existing?.status ?? "suggested"),
      sensitivity: pick(input.sensitivity, existing?.sensitivity ?? "normal"),
      source,
      createdAt: existing?.createdAt ?? at,
      updatedAt: at,
    };
    const observedAt = pick(input.observedAt, existing?.observedAt);
    if (observedAt) Object.assign(base, { observedAt });
    if (!base.title) throw new ValidationError("A record needs a title");

    switch (input.type) {
      case "preference":
        return { ...base, type: "preference" };
      case "memory": {
        const prev = existing?.type === "memory" ? existing : undefined;
        return { ...base, type: "memory", kind: pick(input.kind, prev?.kind ?? "semantic") };
      }
      case "thread": {
        const prev = existing?.type === "thread" ? existing : undefined;
        let decided = [...pick(input.decided, prev?.decided ?? [])];
        for (const item of input.addDecided ?? []) {
          const t = item.trim();
          if (t && !decided.includes(t)) decided.push(t);
        }
        let open = [...pick(input.open, prev?.open ?? [])];
        if (input.removeOpen?.length) {
          const drop = new Set(input.removeOpen.map((s) => s.trim().toLowerCase()));
          open = open.filter((item) => !drop.has(item.trim().toLowerCase()));
        }
        for (const item of input.addOpen ?? []) {
          const t = item.trim();
          if (t && !open.includes(t)) open.push(t);
        }
        const thread: ContextRecord = {
          ...base,
          type: "thread",
          decided,
          open,
          next: pick(input.next, prev?.next ?? ""),
        };
        const assignee = pick(input.assignee, prev?.assignee);
        if (assignee) thread.assignee = assignee;
        return thread;
      }
      case "message":
        throw new ValidationError("Messages are sent with sendMessage");
    }
  }

  private async checkWrite(agent: string, type: RecordType): Promise<void> {
    if (agent === USER) return;
    const grant = await this.grantFor(agent);
    if (!grant?.write.includes(type)) throw new AccessDeniedError(agent, "write", type);
  }

  /**
   * The agent's grant. In a shared space it also needs its member to still be
   * a member, and a member can never do more than their role allows: a
   * removed member's agents fail closed even if a stale grant remains.
   */
  private async grantFor(agent: string): Promise<AgentGrant | undefined> {
    const manifest = await this.storage.getManifest();
    const explicit = manifest?.grants.find((g) => g.agent === agent);
    if (manifest?.space?.kind !== "shared") return explicit;
    const member = manifest.members?.find((m) => m.memberId === memberOf(agent));
    if (!member) return undefined;
    const allowed = ROLE_GRANTS[member.role];
    // Without a narrower grant, each of a member's agents gets what their role allows,
    // capped by the agent's private grant ceiling so a read-only agent cannot escalate.
    const grant = explicit ?? { agent, ...allowed };
    let read = grant.read.filter((t) => allowed.read.includes(t));
    let write = grant.write.filter((t) => allowed.write.includes(t));
    if (this.ceiling) {
      read = read.filter((t) => this.ceiling!.read.includes(t));
      write = write.filter((t) => this.ceiling!.write.includes(t));
    }
    return { agent, read, write };
  }

  private async requireManifest(): Promise<Manifest> {
    const manifest = await this.storage.getManifest();
    if (!manifest) throw new ValidationError("Call init() first");
    return manifest;
  }
}

const tokenize = (text: string): string[] =>
  [...new Set(text.toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length >= 2))];

function scoreRecord(r: ContextRecord, terms: string[], qLower: string, nowMs: number): number {
  const title = r.title.toLowerCase();
  const body = r.body.toLowerCase();
  const extra =
    r.type === "thread"
      ? `${r.decided.join(" ")} ${r.open.join(" ")} ${r.next}`.toLowerCase()
      : "";
  let score = 0;
  for (const t of terms) {
    if (title.includes(t)) score += 3;
    if (extra.includes(t)) score += 2;
    if (body.includes(t)) score += 1;
  }
  if (score === 0) return 0;
  if (title.includes(qLower) || body.includes(qLower)) score += 2;
  if (r.status === "confirmed") score += 0.35;
  const ageDays = Math.max(0, (nowMs - Date.parse(r.updatedAt)) / 86_400_000);
  score += 0.5 / (1 + ageDays / 30);
  return score;
}

/** Commutative 3-way set merge: preserves additions & removals from both sides relative to base. */
function mergeStringSet(base: string[], current: string[], proposed: string[]): string[] {
  const baseSet = new Set(base);
  const propSet = new Set(proposed);
  const removedByProp = new Set(base.filter((x) => !propSet.has(x)));
  const out = current.filter((x) => !removedByProp.has(x));
  for (const item of proposed) {
    if (!baseSet.has(item) && !out.includes(item)) out.push(item);
  }
  return out;
}

/** Whether a message is for this agent: by name, by its member, or to everyone. */
export const addressedTo = (m: MessageRecord, agent: string) =>
  m.to === agent ||
  m.to === ALL_AGENTS ||
  m.to === ALL_MEMBERS ||
  (memberOf(agent) !== undefined && m.to === memberOf(agent));

/**
 * Whether everyone a message was for has read it, so it can be deleted.
 * - One agent, or "user": that one has read it.
 * - "*" in a private Satchel: every other agent that can read messages.
 * - In a shared space, read state counts per member (a person), since a
 *   space doesn't list each member's assistants: a member has read it when
 *   any of their assistants has. A message to a member needs that member;
 *   "all" (or "*") needs every member except the sender's own.
 * With nobody to read it, it is never "read by all" and waits for expiry.
 */
export function readByAll(m: MessageRecord, manifest: Manifest | null): boolean {
  const shared = manifest?.space?.kind === "shared";
  const memberRead = (memberId: string) => m.readBy.some((r) => memberOf(r) === memberId);
  if (m.to === ALL_AGENTS || m.to === ALL_MEMBERS) {
    if (shared) {
      const sender = memberOf(m.source.agent);
      const members = (manifest!.members ?? []).map((x) => x.memberId).filter((id) => id !== sender);
      return members.length > 0 && members.every(memberRead);
    }
    const agents = (manifest?.grants ?? [])
      .filter((g) => g.read.includes("message") && g.agent !== m.source.agent)
      .map((g) => g.agent);
    return agents.length > 0 && agents.every((a) => m.readBy.includes(a));
  }
  if (shared && manifest!.members?.some((x) => x.memberId === m.to)) return memberRead(m.to);
  return m.readBy.includes(m.to);
}

/** An agent sees messages addressed to it, or sent by it. */
const canSee = (m: MessageRecord, agent: string) => addressedTo(m, agent) || m.source.agent === agent;

const expired = (m: MessageRecord, at: string) => m.expiresAt <= at;
