import { monotonicFactory } from "ulid";
import { VersionConflictError, type StorageAdapter } from "./adapter.js";
import {
  FORMAT_VERSION,
  type AgentGrant,
  type ContextRecord,
  type LogEvent,
  type Manifest,
  type MemoryKind,
  type MessageRecord,
  type RecordType,
  type Sensitivity,
  type Source,
  type Status,
} from "./types.js";

/** Ids sort in creation order, even for records made in the same millisecond. */
const ulid = monotonicFactory();

/** The agent name used for edits the user makes themselves (app, sheet, CLI). */
export const USER = "user";

/** Writer name for housekeeping Satchel does itself, such as clearing expired messages. */
export const SYSTEM = "satchel";

/** Message `to` value that reaches every agent the user has connected. */
export const ALL_AGENTS = "*";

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
  next?: string;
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
  constructor(
    readonly storage: StorageAdapter,
    private readonly clock: () => string = now,
  ) {}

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

  async write(input: RecordInput, opts: WriteOptions): Promise<WriteResult> {
    if (input.type === "message") {
      throw new ValidationError("Messages are sent with sendMessage and can't be edited; send a reply instead");
    }
    await this.checkWrite(opts.agent, input.type);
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
      const original = await this.get(opts.agent, input.replyTo);
      if (original?.type !== "message") throw new ValidationError(`No message ${input.replyTo} that you can read`);
      to ??= original.source.agent;
    }
    if (!to) throw new ValidationError("Say who the message is for: an agent name, \"user\", or \"*\" for every agent");
    const recipients = await this.recipients();
    if (to !== ALL_AGENTS && to !== USER && !recipients.includes(to)) {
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
          (m.to === agent || (m.to === ALL_AGENTS && agent !== USER)) &&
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
    for (const id of ids) {
      let done = false;
      for (let attempt = 0; attempt < 3 && !done; attempt++) {
        const m = await this.storage.get(id);
        if (m?.type !== "message" || (agent !== USER && !(m.to === agent || m.to === ALL_AGENTS))) {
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
        try {
          await this.storage.put(next, m.version, {
            at,
            action: "update",
            recordId: id,
            recordType: "message",
            agent,
            version: next.version,
            idempotencyKey: ulid(),
            record: next,
          });
          marked.push(id);
          done = true;
        } catch (err) {
          if (!(err instanceof VersionConflictError)) throw err;
        }
      }
      if (!done) skipped.push({ id, reason: "busy; try again" });
    }
    return { marked, skipped };
  }

  /**
   * Remove messages that expired more than MESSAGE_GRACE_DAYS ago. The log
   * keeps them. Safe to call often; does at most `max` deletes per call so a
   * request stays fast.
   */
  async sweepExpiredMessages(max = 5): Promise<number> {
    const cutoff = new Date(Date.parse(this.clock()) - MESSAGE_GRACE_DAYS * 86_400_000).toISOString();
    const old = (await this.storage.list("message"))
      .filter((m): m is MessageRecord => m.type === "message" && m.expiresAt < cutoff)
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

  /** Agents that can receive messages: those granted read on messages. */
  async recipients(): Promise<string[]> {
    const manifest = await this.storage.getManifest();
    return (manifest?.grants ?? []).filter((g) => g.read.includes("message")).map((g) => g.agent);
  }

  /** Conflicts still waiting for the user: the stored record has not changed since. */
  async conflicts(): Promise<
    { current: ContextRecord | null; proposed: ContextRecord; at: string; agent: string }[]
  > {
    const log = await this.storage.readLog();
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
    return (await this.storage.readLog()).filter((e) => e.recordId === id);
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
        return {
          ...base,
          type: "thread",
          decided: pick(input.decided, prev?.decided ?? []),
          open: pick(input.open, prev?.open ?? []),
          next: pick(input.next, prev?.next ?? ""),
        };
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

  private async grantFor(agent: string): Promise<AgentGrant | undefined> {
    const manifest = await this.storage.getManifest();
    return manifest?.grants.find((g) => g.agent === agent);
  }

  private async requireManifest(): Promise<Manifest> {
    const manifest = await this.storage.getManifest();
    if (!manifest) throw new ValidationError("Call init() first");
    return manifest;
  }
}

/** An agent sees messages sent to it, to every agent, or sent by it. */
const canSee = (m: MessageRecord, agent: string) =>
  m.to === agent || m.to === ALL_AGENTS || m.source.agent === agent;

const expired = (m: MessageRecord, at: string) => m.expiresAt <= at;
