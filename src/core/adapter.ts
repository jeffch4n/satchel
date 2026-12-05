import type { ContextRecord, LogAction, LogEvent, Manifest, RecordType } from "./types.js";

/** Optional filter pushdown for `readLog()`. */
export interface LogFilter {
  recordId?: string;
  action?: LogAction;
  since?: string;
  limit?: number;
}

/** Optional search options for `StorageAdapter.search()`. */
export interface SearchOptions {
  type?: RecordType;
  limit?: number;
}

/**
 * Raised by `put` / `remove` when `ifVersion` does not match what is stored.
 * Carries the stored record so the caller can show both versions side by side.
 */
export class VersionConflictError extends Error {
  constructor(
    readonly recordId: string,
    readonly expected: number,
    readonly current: ContextRecord | null,
  ) {
    super(
      `Version conflict on ${recordId}: expected ${expected}, found ${current ? current.version : "nothing"}`,
    );
    this.name = "VersionConflictError";
  }
}

export interface PutResult {
  record: ContextRecord;
  /** True when this idempotency key was already applied and nothing new was written. */
  replayed: boolean;
}

/**
 * The storage contract every backend implements. Adapters are deliberately
 * dumb: merge rules, status rules and conflict logging live in `Satchel`.
 *
 * Third parties can write their own adapter; `test/conformance.ts` is the
 * suite an adapter must pass.
 */
export interface StorageAdapter {
  /** Human-readable backend name, e.g. "postgres". */
  readonly kind: string;

  /** Create tables / tabs if missing. Safe to call repeatedly. */
  init(): Promise<void>;

  getManifest(): Promise<Manifest | null>;
  setManifest(manifest: Manifest): Promise<void>;

  list(type?: RecordType): Promise<ContextRecord[]>;
  get(id: string): Promise<ContextRecord | null>;

  /**
   * Store `record` (whose `version` is already the new version) together with
   * its log event, as one operation where the backend allows.
   *
   * - `ifVersion` is the version the writer read; 0 means "must not exist".
   *   A mismatch throws VersionConflictError and writes nothing.
   * - If `event.idempotencyKey` was already applied, return the stored record
   *   with `replayed: true` and write nothing.
   */
  put(record: ContextRecord, ifVersion: number, event: LogEvent): Promise<PutResult>;

  /** Delete with the same version and idempotency rules as `put`. */
  remove(id: string, ifVersion: number, event: LogEvent): Promise<{ replayed: boolean }>;

  /** Append an event that changes no record (e.g. a conflict). */
  appendLog(event: LogEvent): Promise<void>;

  /** Log events, oldest first. Adapters may push filters down to storage. */
  readLog(filter?: LogFilter): Promise<LogEvent[]>;

  /** Optional native full-text / hybrid search. Falls back to in-memory BM25 in Satchel. */
  search?(query: string, opts?: SearchOptions): Promise<ContextRecord[]>;

  /**
   * Load a full export into an EMPTY store, keeping versions and history
   * exactly. Used to move between backends. Throws if the store has records.
   */
  importAll(records: ContextRecord[], log: LogEvent[]): Promise<void>;
}

export class StoreNotEmptyError extends Error {
  constructor(kind: string) {
    super(`The ${kind} store already has records; import needs an empty store`);
    this.name = "StoreNotEmptyError";
  }
}
