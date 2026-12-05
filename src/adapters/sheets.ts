import { sheets as googleSheets, type sheets_v4 } from "@googleapis/sheets";
import {
  StoreNotEmptyError,
  VersionConflictError,
  type PutResult,
  type StorageAdapter,
} from "../core/adapter.js";
import {
  RECORD_TYPES,
  type ContextRecord,
  type LogEvent,
  type Manifest,
  type MemoryKind,
  type RecordType,
  type Sensitivity,
  type Status,
} from "../core/types.js";

/**
 * The handful of spreadsheet operations Satchel needs. `GoogleSheetsClient`
 * implements it against the real API; tests use `FakeSheetsClient`.
 * Row indexes are 0-based and count data rows only (the header is row -1).
 */
export interface SheetsClient {
  tabs(): Promise<string[]>;
  addTab(name: string, headers: string[]): Promise<void>;
  readRows(tab: string): Promise<string[][]>;
  appendRows(tab: string, rows: string[][]): Promise<void>;
  updateRow(tab: string, index: number, row: string[]): Promise<void>;
  deleteRow(tab: string, index: number): Promise<void>;
}

/** One tab per record type, plus the manifest and the change log. */
export const TABS = {
  manifest: "Manifest",
  preference: "Preferences",
  memory: "Memories",
  thread: "Threads",
  message: "Messages",
  log: "Log",
} as const;

const COMMON = [
  "id", "title", "body", "status", "sensitivity", "version",
  "source_agent", "source_url", "observed_at", "created_at", "updated_at",
];
export const HEADERS: Record<keyof typeof TABS, string[]> = {
  manifest: ["key", "value"],
  preference: COMMON,
  memory: [...COMMON, "kind"],
  thread: [...COMMON, "decided", "still_open", "next_step", "assignee"],
  message: [...COMMON, "to", "reply_to", "thread_id", "expires_at", "read_by"],
  log: ["at", "action", "record_id", "record_type", "agent", "version", "idempotency_key", "record_json"],
};

// List items are one per line in a cell, so people can read and edit them.
const joinLines = (items: string[]) => items.join("\n");
const splitLines = (cell: string) => (cell ? cell.split("\n").filter((s) => s.trim()) : []);

function recordToRow(r: ContextRecord): string[] {
  const row = [
    r.id, r.title, r.body, r.status, r.sensitivity, String(r.version),
    r.source.agent, r.source.url ?? "", r.observedAt ?? "", r.createdAt, r.updatedAt,
  ];
  if (r.type === "memory") row.push(r.kind);
  if (r.type === "thread") row.push(joinLines(r.decided), joinLines(r.open), r.next, r.assignee ?? "");
  if (r.type === "message") row.push(r.to, r.replyTo ?? "", r.threadId ?? "", r.expiresAt, joinLines(r.readBy));
  return row;
}

function rowToRecord(type: RecordType, row: string[]): ContextRecord {
  const cell = (i: number) => row[i] ?? "";
  const base = {
    id: cell(0),
    title: cell(1),
    body: cell(2),
    status: (cell(3) || "suggested") as Status,
    sensitivity: (cell(4) || "normal") as Sensitivity,
    version: Number(cell(5)) || 1,
    source: cell(7) ? { agent: cell(6), url: cell(7) } : { agent: cell(6) },
    createdAt: cell(9),
    updatedAt: cell(10),
  };
  if (cell(8)) Object.assign(base, { observedAt: cell(8) });
  switch (type) {
    case "preference":
      return { ...base, type };
    case "memory":
      return { ...base, type, kind: (cell(11) || "semantic") as MemoryKind };
    case "thread": {
      const t = { ...base, type, decided: splitLines(cell(11)), open: splitLines(cell(12)), next: cell(13) };
      if (cell(14)) Object.assign(t, { assignee: cell(14) });
      return t;
    }
    case "message": {
      const m = { ...base, type, to: cell(11), expiresAt: cell(14), readBy: splitLines(cell(15)) };
      if (cell(12)) Object.assign(m, { replyTo: cell(12) });
      if (cell(13)) Object.assign(m, { threadId: cell(13) });
      return m;
    }
  }
}

const eventToRow = (e: LogEvent): string[] => [
  e.at, e.action, e.recordId, e.recordType, e.agent, String(e.version), e.idempotencyKey,
  e.record ? JSON.stringify(e.record) : "",
];

function rowToEvent(row: string[]): LogEvent {
  const e: LogEvent = {
    at: row[0],
    action: row[1] as LogEvent["action"],
    recordId: row[2],
    recordType: row[3] as RecordType,
    agent: row[4],
    version: Number(row[5]),
    idempotencyKey: row[6],
  };
  if (row[7]) e.record = JSON.parse(row[7]);
  return e;
}

/**
 * Google Sheets adapter for beginners: one spreadsheet in the user's own
 * Drive, a tab per record type, one row per record. People can read and edit
 * it by hand.
 *
 * Limitation: the Sheets API has no transactions, so the version check and
 * the write are two calls. Two agents writing the same record in the same
 * second could both succeed; the log still records both. Postgres has no
 * such gap.
 */
export class SheetsAdapter implements StorageAdapter {
  readonly kind = "google-sheets";

  constructor(private readonly client: SheetsClient) {}

  async init(): Promise<void> {
    const existing = new Set(await this.client.tabs());
    for (const key of Object.keys(TABS) as (keyof typeof TABS)[]) {
      if (!existing.has(TABS[key])) await this.client.addTab(TABS[key], HEADERS[key]);
    }
  }

  async getManifest(): Promise<Manifest | null> {
    const row = (await this.client.readRows(TABS.manifest)).find((r) => r[0] === "manifest");
    return row ? JSON.parse(row[1]) : null;
  }

  async setManifest(manifest: Manifest): Promise<void> {
    const rows = await this.client.readRows(TABS.manifest);
    const index = rows.findIndex((r) => r[0] === "manifest");
    const row = ["manifest", JSON.stringify(manifest)];
    if (index < 0) await this.client.appendRows(TABS.manifest, [row]);
    else await this.client.updateRow(TABS.manifest, index, row);
  }

  async list(type?: RecordType): Promise<ContextRecord[]> {
    const types: readonly RecordType[] = type ? [type] : RECORD_TYPES;
    const out: ContextRecord[] = [];
    for (const t of types) {
      for (const row of await this.rows(t)) {
        if (row[0]) out.push(rowToRecord(t, row));
      }
    }
    return out.sort((a, b) => a.id.localeCompare(b.id));
  }

  async get(id: string): Promise<ContextRecord | null> {
    return (await this.find(id))?.record ?? null;
  }

  async put(record: ContextRecord, ifVersion: number, event: LogEvent): Promise<PutResult> {
    if (await this.seen(event.idempotencyKey)) {
      return { record: (await this.get(record.id)) ?? record, replayed: true };
    }
    const found = await this.find(record.id);
    if ((found?.record.version ?? 0) !== ifVersion) {
      throw new VersionConflictError(record.id, ifVersion, found?.record ?? null);
    }
    if (found && found.record.type !== record.type) {
      throw new VersionConflictError(record.id, ifVersion, found.record);
    }
    if (found) await this.client.updateRow(TABS[record.type], found.index, recordToRow(record));
    else await this.client.appendRows(TABS[record.type], [recordToRow(record)]);
    await this.client.appendRows(TABS.log, [eventToRow(event)]);
    return { record, replayed: false };
  }

  async remove(id: string, ifVersion: number, event: LogEvent): Promise<{ replayed: boolean }> {
    if (await this.seen(event.idempotencyKey)) return { replayed: true };
    const found = await this.find(id);
    if (!found || found.record.version !== ifVersion) {
      throw new VersionConflictError(id, ifVersion, found?.record ?? null);
    }
    await this.client.deleteRow(TABS[found.record.type], found.index);
    await this.client.appendRows(TABS.log, [eventToRow(event)]);
    return { replayed: false };
  }

  async appendLog(event: LogEvent): Promise<void> {
    if (!(await this.seen(event.idempotencyKey))) {
      await this.client.appendRows(TABS.log, [eventToRow(event)]);
    }
  }

  async readLog(): Promise<LogEvent[]> {
    return (await this.client.readRows(TABS.log)).filter((r) => r[0]).map(rowToEvent);
  }

  async importAll(records: ContextRecord[], log: LogEvent[]): Promise<void> {
    if ((await this.list()).length > 0) throw new StoreNotEmptyError(this.kind);
    for (const t of RECORD_TYPES) {
      const rows = records.filter((r) => r.type === t).map(recordToRow);
      if (rows.length) await this.client.appendRows(TABS[t], rows);
    }
    if (log.length) await this.client.appendRows(TABS.log, log.map(eventToRow));
  }

  private async find(id: string): Promise<{ record: ContextRecord; index: number } | null> {
    for (const t of RECORD_TYPES) {
      const rows = await this.rows(t);
      const index = rows.findIndex((r) => r[0] === id);
      if (index >= 0) return { record: rowToRecord(t, rows[index]), index };
    }
    return null;
  }

  /**
   * Rows of a record tab. A sheet made before a record type existed (such as
   * Messages) gets the tab added the first time it is needed, so older
   * Satchels keep working without a manual upgrade.
   */
  private async rows(type: RecordType): Promise<string[][]> {
    try {
      return await this.client.readRows(TABS[type]);
    } catch (err) {
      if ((await this.client.tabs()).includes(TABS[type])) throw err;
      await this.client.addTab(TABS[type], HEADERS[type]);
      return [];
    }
  }

  private async seen(key: string): Promise<boolean> {
    return (await this.client.readRows(TABS.log)).some((r) => r[6] === key);
  }
}

/**
 * SheetsClient over the real Google Sheets API. `auth` is any googleapis auth
 * client (OAuth2 for a signed-in user). Request only the `drive.file` scope:
 * the app then sees the one spreadsheet it created and nothing else in Drive.
 */
export class GoogleSheetsClient implements SheetsClient {
  private readonly api: sheets_v4.Sheets;
  private sheetIds = new Map<string, number>();

  constructor(auth: sheets_v4.Options["auth"], private readonly spreadsheetId: string) {
    this.api = googleSheets({ version: "v4", auth });
  }

  /** Create the user's Satchel spreadsheet with all tabs and headers. Returns its id. */
  static async create(auth: sheets_v4.Options["auth"], title = "Satchel"): Promise<string> {
    const api = googleSheets({ version: "v4", auth });
    const keys = Object.keys(TABS) as (keyof typeof TABS)[];
    const res = await api.spreadsheets.create({
      requestBody: {
        properties: { title },
        sheets: keys.map((k) => ({
          properties: { title: TABS[k], gridProperties: { frozenRowCount: 1 } },
          data: [{ rowData: [{ values: HEADERS[k].map((h) => ({ userEnteredValue: { stringValue: h } })) }] }],
        })),
      },
    });
    return res.data.spreadsheetId!;
  }

  async tabs(): Promise<string[]> {
    const res = await this.api.spreadsheets.get({ spreadsheetId: this.spreadsheetId, fields: "sheets.properties" });
    this.sheetIds.clear();
    for (const s of res.data.sheets ?? []) this.sheetIds.set(s.properties!.title!, s.properties!.sheetId!);
    return [...this.sheetIds.keys()];
  }

  async addTab(name: string, headers: string[]): Promise<void> {
    await this.api.spreadsheets.batchUpdate({
      spreadsheetId: this.spreadsheetId,
      requestBody: { requests: [{ addSheet: { properties: { title: name, gridProperties: { frozenRowCount: 1 } } } }] },
    });
    await this.api.spreadsheets.values.update({
      spreadsheetId: this.spreadsheetId,
      range: `'${name}'!A1`,
      valueInputOption: "RAW",
      requestBody: { values: [headers] },
    });
    this.sheetIds.clear();
  }

  async readRows(tab: string): Promise<string[][]> {
    const res = await this.api.spreadsheets.values.get({
      spreadsheetId: this.spreadsheetId,
      range: `'${tab}'!A2:Z`,
      valueRenderOption: "UNFORMATTED_VALUE",
    });
    return (res.data.values ?? []).map((row) => row.map((v) => (v === null || v === undefined ? "" : String(v))));
  }

  async appendRows(tab: string, rows: string[][]): Promise<void> {
    await this.api.spreadsheets.values.append({
      spreadsheetId: this.spreadsheetId,
      range: `'${tab}'!A1`,
      valueInputOption: "RAW",
      insertDataOption: "INSERT_ROWS",
      requestBody: { values: rows },
    });
  }

  async updateRow(tab: string, index: number, row: string[]): Promise<void> {
    await this.api.spreadsheets.values.update({
      spreadsheetId: this.spreadsheetId,
      range: `'${tab}'!A${index + 2}`,
      valueInputOption: "RAW",
      requestBody: { values: [row] },
    });
  }

  async deleteRow(tab: string, index: number): Promise<void> {
    if (!this.sheetIds.has(tab)) await this.tabs();
    await this.api.spreadsheets.batchUpdate({
      spreadsheetId: this.spreadsheetId,
      requestBody: {
        requests: [
          {
            deleteDimension: {
              range: { sheetId: this.sheetIds.get(tab)!, dimension: "ROWS", startIndex: index + 1, endIndex: index + 2 },
            },
          },
        ],
      },
    });
  }
}

/** In-memory SheetsClient for tests and local development. */
export class FakeSheetsClient implements SheetsClient {
  readonly data = new Map<string, string[][]>();

  async tabs(): Promise<string[]> {
    return [...this.data.keys()];
  }
  async addTab(name: string, headers: string[]): Promise<void> {
    this.data.set(name, [[...headers]]);
  }
  async readRows(tab: string): Promise<string[][]> {
    return this.tab(tab).slice(1).map((r) => [...r]);
  }
  async appendRows(tab: string, rows: string[][]): Promise<void> {
    this.tab(tab).push(...rows.map((r) => [...r]));
  }
  async updateRow(tab: string, index: number, row: string[]): Promise<void> {
    this.tab(tab)[index + 1] = [...row];
  }
  async deleteRow(tab: string, index: number): Promise<void> {
    this.tab(tab).splice(index + 1, 1);
  }
  private tab(name: string): string[][] {
    const t = this.data.get(name);
    if (!t) throw new Error(`No tab ${name}`);
    return t;
  }
}
