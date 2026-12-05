import { afterAll, describe, expect, it } from "vitest";
import pg from "pg";
import {
  exportFiles,
  FakeSheetsClient,
  markdownToRecord,
  MemoryAdapter,
  migrate,
  PostgresAdapter,
  recordToMarkdown,
  Satchel,
  SheetsAdapter,
  USER,
} from "../src/index.js";
import { conformance } from "./conformance.js";

conformance("memory", async () => new MemoryAdapter());
conformance("google-sheets (fake client)", async () => new SheetsAdapter(new FakeSheetsClient()));

// Postgres runs when DATABASE_URL is set, e.g. postgres://postgres:postgres@localhost/satchel_test
const url = process.env.DATABASE_URL;
const pool = url ? new pg.Pool({ connectionString: url }) : undefined;
const schemas: string[] = [];
const freshPostgres = async () => {
  const schema = `t_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  schemas.push(schema);
  return new PostgresAdapter({ connection: pool!, schema });
};

if (pool) {
  conformance("postgres", freshPostgres);
  afterAll(async () => {
    for (const s of schemas) await pool.query(`DROP SCHEMA IF EXISTS "${s}" CASCADE`);
    await pool.end();
  });
} else {
  describe.skip("postgres adapter (set DATABASE_URL to run)", () => it("skipped", () => {}));
}

describe("Google Sheets adapter", () => {
  it("adds the Messages tab to a sheet made before messages existed", async () => {
    const client = new FakeSheetsClient();
    const s = new Satchel(new SheetsAdapter(client));
    await s.init();
    client.data.delete("Messages");
    await s.grant({ agent: "muse", read: ["message"], write: ["message"] });
    await s.grant({ agent: "dots", read: ["message"], write: ["message"] });
    expect(await s.inbox("dots")).toEqual([]);
    await s.sendMessage({ to: "dots", body: "hello" }, { agent: "muse" });
    expect(client.data.get("Messages")?.[0]).toContain("read_by");
    expect((await s.inbox("dots")).map((m) => m.body)).toEqual(["hello"]);
  });
});

describe("migration", () => {
  it("moves messages and their read state from a Sheet to another backend", async () => {
    const sheet = new Satchel(new SheetsAdapter(new FakeSheetsClient()));
    await sheet.init();
    await sheet.grant({ agent: "muse", read: ["message"], write: ["message"] });
    await sheet.grant({ agent: "dots", read: ["message"], write: ["message"] });
    const a = await sheet.sendMessage({ to: "dots", body: "First" }, { agent: "muse" });
    await sheet.sendMessage({ to: "*", body: "Second" }, { agent: "muse" });
    await sheet.markRead("dots", [a.record.id]);
    const target = new MemoryAdapter();
    await migrate(sheet.storage, target);
    expect(await exportFiles(target)).toEqual(await exportFiles(sheet.storage));
    expect((await new Satchel(target).inbox("dots")).map((m) => m.body)).toEqual(["Second"]);
  });

  it.skipIf(!pool)("moves a beginner's Google Sheet to Postgres with nothing lost", async () => {
    const sheet = new Satchel(new SheetsAdapter(new FakeSheetsClient()));
    await sheet.init();
    await sheet.grant({ agent: "grok", read: ["preference", "thread"], write: ["thread"] });
    await sheet.write({ type: "preference", title: "Vegetarian" }, { agent: USER });
    const t = await sheet.write({ type: "thread", title: "Japan trip", decided: ["Apr 3 to 12"], next: "Pick hotel" }, { agent: USER });
    if (t.status !== "written") throw new Error("not written");
    await sheet.write({ id: t.record.id, type: "thread", open: ["Hotel A or B"] }, { agent: "grok", ifVersion: 1 });

    const target = await freshPostgres();
    await migrate(sheet.storage, target);

    expect(await exportFiles(target)).toEqual(await exportFiles(sheet.storage));
    const pgSatchel = new Satchel(target);
    expect((await pgSatchel.list("grok")).map((r) => r.title).sort()).toEqual(["Japan trip", "Vegetarian"]);
    // Writing continues where the sheet left off.
    const next = await pgSatchel.write({ id: t.record.id, type: "thread", next: "Book hotel A" }, { agent: "grok", ifVersion: 2 });
    expect(next.status === "written" && next.record.version).toBe(3);
  });
});

describe("Markdown records", () => {
  it("survive bodies with blank lines and dashes", () => {
    const record = {
      id: "01J", type: "memory" as const, kind: "procedural" as const, title: "How I pack",
      body: "\nFirst line\n---\nlast line\n\n", version: 4, status: "preferred" as const,
      sensitivity: "normal" as const, source: { agent: "dots" },
      createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-02T00:00:00.000Z",
    };
    expect(markdownToRecord(recordToMarkdown(record))).toEqual(record);
  });
});
