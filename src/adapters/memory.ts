import {
  StoreNotEmptyError,
  VersionConflictError,
  type PutResult,
  type SearchHit,
  type SearchOptions,
  type StorageAdapter,
} from "../core/adapter.js";
import { keywordSearch } from "../core/recall.js";
import type { ContextRecord, LogEvent, Manifest, RecordType } from "../core/types.js";

const clone = <T>(value: T): T => structuredClone(value);

/**
 * In-memory reference adapter. Used in tests and as the simplest example
 * for anyone writing their own adapter.
 */
export class MemoryAdapter implements StorageAdapter {
  readonly kind = "memory";
  private manifest: Manifest | null = null;
  private records = new Map<string, ContextRecord>();
  private log: LogEvent[] = [];

  async init(): Promise<void> {}

  async getManifest(): Promise<Manifest | null> {
    return this.manifest && clone(this.manifest);
  }

  async setManifest(manifest: Manifest): Promise<void> {
    this.manifest = clone(manifest);
  }

  async list(type?: RecordType): Promise<ContextRecord[]> {
    return [...this.records.values()]
      .filter((r) => !type || r.type === type)
      .sort((a, b) => a.id.localeCompare(b.id))
      .map(clone);
  }

  /** Keyword match. There is no index; the store is already in memory. */
  async search(query: string, opts: SearchOptions): Promise<SearchHit[]> {
    return keywordSearch(await this.list(), query, opts);
  }

  async get(id: string): Promise<ContextRecord | null> {
    const record = this.records.get(id);
    return record ? clone(record) : null;
  }

  async put(record: ContextRecord, ifVersion: number, event: LogEvent): Promise<PutResult> {
    if (this.seen(event.idempotencyKey)) {
      return { record: clone(this.records.get(record.id) ?? record), replayed: true };
    }
    this.checkVersion(record.id, ifVersion);
    this.records.set(record.id, clone(record));
    this.log.push(clone(event));
    return { record: clone(record), replayed: false };
  }

  async remove(id: string, ifVersion: number, event: LogEvent): Promise<{ replayed: boolean }> {
    if (this.seen(event.idempotencyKey)) return { replayed: true };
    this.checkVersion(id, ifVersion);
    this.records.delete(id);
    this.log.push(clone(event));
    return { replayed: false };
  }

  async appendLog(event: LogEvent): Promise<void> {
    if (!this.seen(event.idempotencyKey)) this.log.push(clone(event));
  }

  async readLog(): Promise<LogEvent[]> {
    return this.log.map(clone);
  }

  async importAll(records: ContextRecord[], log: LogEvent[]): Promise<void> {
    if (this.records.size > 0) throw new StoreNotEmptyError(this.kind);
    for (const r of records) this.records.set(r.id, clone(r));
    this.log.push(...log.map(clone));
  }

  async clear(): Promise<void> {
    this.manifest = null;
    this.records.clear();
    this.log = [];
  }

  private seen(key: string): boolean {
    return this.log.some((e) => e.idempotencyKey === key);
  }

  private checkVersion(id: string, ifVersion: number): void {
    const current = this.records.get(id) ?? null;
    if ((current?.version ?? 0) !== ifVersion) {
      throw new VersionConflictError(id, ifVersion, current && clone(current));
    }
  }
}
