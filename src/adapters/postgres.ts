import pg from "pg";
import {
  StoreNotEmptyError,
  VersionConflictError,
  type PutResult,
  type RecordWrite,
  type StorageAdapter,
} from "../core/adapter.js";
import type { ContextRecord, LogEvent, Manifest, RecordType } from "../core/types.js";

export interface PostgresOptions {
  /** A connection string, e.g. a Supabase or Neon URL, or an existing pool. */
  connection: string | pg.Pool;
  /** Schema to keep Satchel's tables in. Default "satchel". */
  schema?: string;
}

const UNIQUE_VIOLATION = "23505";

/**
 * Postgres adapter for advanced users. Works with any Postgres 13+,
 * including Supabase and Neon. Each write is one transaction, and version
 * checks happen in the UPDATE itself, so concurrent writers are safe.
 */
export class PostgresAdapter implements StorageAdapter {
  readonly kind = "postgres";
  private readonly pool: pg.Pool;
  private readonly ownsPool: boolean;
  private readonly s: string;

  constructor(options: PostgresOptions) {
    const schema = options.schema ?? "satchel";
    if (!/^[a-z_][a-z0-9_]*$/.test(schema)) throw new Error(`Invalid schema name: ${schema}`);
    this.s = `"${schema}"`;
    this.ownsPool = typeof options.connection === "string";
    this.pool =
      typeof options.connection === "string"
        ? new pg.Pool({
            connectionString: options.connection,
            max: 2,
            connectionTimeoutMillis: 5_000,
            idleTimeoutMillis: 10_000,
          })
        : options.connection;
  }

  async close(): Promise<void> {
    if (this.ownsPool) await this.pool.end();
  }

  async init(): Promise<void> {
    await this.pool.query(`
      CREATE SCHEMA IF NOT EXISTS ${this.s};
      CREATE TABLE IF NOT EXISTS ${this.s}.manifest (
        id int PRIMARY KEY DEFAULT 1 CHECK (id = 1),
        data jsonb NOT NULL
      );
      CREATE TABLE IF NOT EXISTS ${this.s}.records (
        id text PRIMARY KEY,
        type text NOT NULL,
        version int NOT NULL,
        updated_at timestamptz NOT NULL,
        data jsonb NOT NULL
      );
      CREATE INDEX IF NOT EXISTS records_type_idx ON ${this.s}.records (type);
      CREATE INDEX IF NOT EXISTS records_message_to_idx ON ${this.s}.records ((data->>'to'))
        WHERE type = 'message';
      CREATE TABLE IF NOT EXISTS ${this.s}.log (
        seq bigserial PRIMARY KEY,
        at timestamptz NOT NULL,
        idempotency_key text NOT NULL UNIQUE,
        record_id text NOT NULL,
        action text NOT NULL,
        event jsonb NOT NULL
      );
      CREATE INDEX IF NOT EXISTS log_record_idx ON ${this.s}.log (record_id);
    `);
  }

  async getManifest(): Promise<Manifest | null> {
    const { rows } = await this.pool.query(`SELECT data FROM ${this.s}.manifest WHERE id = 1`);
    return rows[0]?.data ?? null;
  }

  async setManifest(manifest: Manifest): Promise<void> {
    const existing = await this.getManifest();
    if (existing && manifest.manifestVersion !== undefined) {
      const next: Manifest = { ...manifest, manifestVersion: manifest.manifestVersion + 1 };
      const res = await this.pool.query(
        `UPDATE ${this.s}.manifest SET data = $1
         WHERE id = 1 AND COALESCE((data->>'manifestVersion')::int, 0) = $2`,
        [next, manifest.manifestVersion],
      );
      if (res.rowCount !== 1) throw new VersionConflictError("manifest", manifest.manifestVersion, null);
      return;
    }
    const next: Manifest = { ...manifest, manifestVersion: existing ? (existing.manifestVersion ?? 0) + 1 : (manifest.manifestVersion ?? 1) };
    await this.pool.query(
      `INSERT INTO ${this.s}.manifest (id, data) VALUES (1, $1)
       ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data`,
      [next],
    );
  }

  async list(type?: RecordType): Promise<ContextRecord[]> {
    const { rows } = type
      ? await this.pool.query(`SELECT data FROM ${this.s}.records WHERE type = $1 ORDER BY id`, [type])
      : await this.pool.query(`SELECT data FROM ${this.s}.records ORDER BY id`);
    return rows.map((r) => r.data);
  }

  async get(id: string): Promise<ContextRecord | null> {
    const { rows } = await this.pool.query(`SELECT data FROM ${this.s}.records WHERE id = $1`, [id]);
    return rows[0]?.data ?? null;
  }

  async put(record: ContextRecord, ifVersion: number, event: LogEvent): Promise<PutResult> {
    const { replayed } = await this.apply([{ record, ifVersion, event }]);
    if (!replayed) return { record, replayed: false };
    return { record: (await this.get(record.id)) ?? record, replayed: true };
  }

  async apply(writes: RecordWrite[]): Promise<{ replayed: boolean }> {
    if (!writes.length) return { replayed: false };
    const primary = writes[0].event.idempotencyKey;
    return this.tx(
      async (c) => {
        if (await this.seen(c, primary)) return { replayed: true };
        for (const w of writes) {
          const current = await this.getWith(c, w.record.id);
          if ((current?.version ?? 0) !== w.ifVersion || (current && current.type !== w.record.type)) {
            throw new VersionConflictError(w.record.id, w.ifVersion, current);
          }
          const res =
            w.ifVersion === 0
              ? await c.query(
                  `INSERT INTO ${this.s}.records (id, type, version, updated_at, data)
                   VALUES ($1, $2, $3, $4, $5) ON CONFLICT (id) DO NOTHING`,
                  [w.record.id, w.record.type, w.record.version, w.record.updatedAt, w.record],
                )
              : await c.query(
                  `UPDATE ${this.s}.records SET version = $3, updated_at = $4, data = $5
                   WHERE id = $1 AND type = $2 AND version = $6`,
                  [w.record.id, w.record.type, w.record.version, w.record.updatedAt, w.record, w.ifVersion],
                );
          if (res.rowCount !== 1) {
            throw new VersionConflictError(w.record.id, w.ifVersion, await this.getWith(c, w.record.id));
          }
          await this.insertLog(c, w.event);
        }
        return { replayed: false };
      },
      primary,
      async () => ({ replayed: true }),
    );
  }

  async remove(id: string, ifVersion: number, event: LogEvent): Promise<{ replayed: boolean }> {
    return this.tx(async (c) => {
      if (await this.seen(c, event.idempotencyKey)) return { replayed: true };
      const res = await c.query(`DELETE FROM ${this.s}.records WHERE id = $1 AND version = $2`, [
        id,
        ifVersion,
      ]);
      if (res.rowCount !== 1) {
        throw new VersionConflictError(id, ifVersion, await this.getWith(c, id));
      }
      await this.insertLog(c, event);
      return { replayed: false };
    }, event.idempotencyKey, async () => ({ replayed: true }));
  }

  async appendLog(event: LogEvent): Promise<void> {
    await this.pool.query(
      `INSERT INTO ${this.s}.log (at, idempotency_key, record_id, action, event)
       VALUES ($1, $2, $3, $4, $5) ON CONFLICT (idempotency_key) DO NOTHING`,
      [event.at, event.idempotencyKey, event.recordId, event.action, event],
    );
  }

  async readLog(): Promise<LogEvent[]> {
    const { rows } = await this.pool.query(`SELECT event FROM ${this.s}.log ORDER BY seq`);
    return rows.map((r) => r.event);
  }

  async importAll(records: ContextRecord[], log: LogEvent[]): Promise<void> {
    await this.tx(async (c) => {
      const { rows } = await c.query(`SELECT count(*)::int AS n FROM ${this.s}.records`);
      if (rows[0].n > 0) throw new StoreNotEmptyError(this.kind);
      for (const r of records) {
        await c.query(
          `INSERT INTO ${this.s}.records (id, type, version, updated_at, data) VALUES ($1, $2, $3, $4, $5)`,
          [r.id, r.type, r.version, r.updatedAt, r],
        );
      }
      for (const e of log) await this.insertLog(c, e);
    });
  }

  async clear(): Promise<void> {
    await this.pool.query(`TRUNCATE ${this.s}.manifest, ${this.s}.records, ${this.s}.log`);
  }

  /** The schema this adapter keeps its tables in. */
  get schema(): string {
    return this.s.slice(1, -1);
  }

  private async tx<T>(
    fn: (c: pg.PoolClient) => Promise<T>,
    idempotencyKey?: string,
    onDuplicateKey?: () => Promise<T>,
  ): Promise<T> {
    const c = await this.pool.connect();
    let destroy = false;
    try {
      await c.query("BEGIN");
      const result = await fn(c);
      await c.query("COMMIT");
      return result;
    } catch (err) {
      await c.query("ROLLBACK").catch(() => {
        destroy = true;
      });
      // Two retries of the same write raced: the other one won, so this is a replay.
      if (
        onDuplicateKey &&
        (err as { code?: string }).code === UNIQUE_VIOLATION &&
        idempotencyKey &&
        (await this.seen(this.pool, idempotencyKey))
      ) {
        return onDuplicateKey();
      }
      throw err;
    } finally {
      c.release(destroy);
    }
  }

  private async seen(c: pg.Pool | pg.PoolClient, key: string): Promise<boolean> {
    const { rowCount } = await c.query(`SELECT 1 FROM ${this.s}.log WHERE idempotency_key = $1`, [key]);
    return rowCount === 1;
  }

  private async getWith(c: pg.PoolClient, id: string): Promise<ContextRecord | null> {
    const { rows } = await c.query(`SELECT data FROM ${this.s}.records WHERE id = $1`, [id]);
    return rows[0]?.data ?? null;
  }

  private async insertLog(c: pg.PoolClient, event: LogEvent): Promise<void> {
    await c.query(
      `INSERT INTO ${this.s}.log (at, idempotency_key, record_id, action, event) VALUES ($1, $2, $3, $4, $5)`,
      [event.at, event.idempotencyKey, event.recordId, event.action, event],
    );
  }
}
