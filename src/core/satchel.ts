import { ulid } from "ulid";
import { VersionConflictError, type StorageAdapter } from "./adapter.js";
import {
  FORMAT_VERSION,
  type AgentGrant,
  type ContextRecord,
  type LogEvent,
  type Manifest,
  type MemoryKind,
  type RecordType,
  type Sensitivity,
  type Source,
  type Status,
} from "./types.js";

/** The agent name used for edits the user makes themselves (app, sheet, CLI). */
export const USER = "user";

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
    return records.filter(
      (r) => grant?.read.includes(r.type) && r.sensitivity !== "private",
    );
  }

  async get(agent: string, id: string): Promise<ContextRecord | null> {
    const record = await this.storage.get(id);
    if (!record || agent === USER) return record;
    const grant = await this.grantFor(agent);
    if (!grant?.read.includes(record.type) || record.sensitivity === "private") return null;
    return record;
  }

  async write(input: RecordInput, opts: WriteOptions): Promise<WriteResult> {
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
