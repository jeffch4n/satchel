import { afterAll, describe, expect, it } from "vitest";
import pg from "pg";
import {
  exportFiles,
  FakeGitHubClient,
  FakeSheetsClient,
  GitHubAdapter,
  handoffText,
  markdownToRecord,
  MemoryAdapter,
  migrate,
  PostgresAdapter,
  recordToMarkdown,
  Satchel,
  SheetsAdapter,
  StorageBusyError,
  USER,
  withRetry,
} from "../src/index.js";
import { conformance } from "./conformance.js";

conformance("memory", async () => new MemoryAdapter());
conformance("google-sheets (fake client)", async () => new SheetsAdapter(new FakeSheetsClient()));
conformance("google-sheets (request cache)", async () => new SheetsAdapter(new FakeSheetsClient(), { cache: true }));
conformance("github (fake client)", async () => new GitHubAdapter(new FakeGitHubClient()));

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
  it("costs one read and one write per call, and one read per request with the cache", async () => {
    const client = new FakeSheetsClient();
    const setup = new Satchel(new SheetsAdapter(client));
    await setup.init();
    for (const agent of ["muse", "dots"]) await setup.grant({ agent, read: ["preference", "message"], write: ["preference", "message"] });
    await setup.write({ type: "preference", title: "Aisle seat" }, { agent: USER });
    await setup.sendMessage({ to: "dots", body: "one" }, { agent: "muse" });
    await setup.sendMessage({ to: "dots", body: "two" }, { agent: "muse" });

    // One request: list, check the inbox, sweep, see recipients, mark two read.
    client.calls.read = client.calls.write = 0;
    const s = new Satchel(new SheetsAdapter(client, { cache: true }));
    expect(await s.list("dots", "preference")).toHaveLength(1);
    const inbox = await s.inbox("dots");
    await s.sweepExpiredMessages();
    await s.recipients();
    await s.markRead("dots", inbox.map((m) => m.id));
    expect(client.calls.read).toBe(2); // the tabs once, and the log once for the writes
    expect(client.calls.write).toBe(1); // all message deletes and log rows batched into one write

    // Without the cache each call reads afresh, but still in one read, and a write is one write.
    client.calls.read = client.calls.write = 0;
    const plain = new Satchel(new SheetsAdapter(client));
    await plain.write({ type: "preference", title: "Window seat" }, { agent: USER });
    expect(client.calls.write).toBe(1);
    expect(client.calls.read).toBeLessThanOrEqual(3);
  });

  it("retries 429s with backoff, then gives a clear busy error", async () => {
    const quota = Object.assign(new Error("Quota exceeded"), { status: 429 });
    const waits: number[] = [];
    const sleep = async (ms: number) => void waits.push(ms);
    let tries = 0;
    expect(await withRetry(async () => (++tries < 3 ? Promise.reject(quota) : "ok"), { sleep, baseMs: 100 })).toBe("ok");
    expect(waits).toHaveLength(2);
    expect(waits[1]).toBeGreaterThanOrEqual(200);
    await expect(withRetry(() => Promise.reject(quota), { sleep, baseMs: 1 })).rejects.toBeInstanceOf(StorageBusyError);
    // A failed write is not retried on a 5xx: it may have landed.
    tries = 0;
    const flaky = Object.assign(new Error("backend"), { status: 503 });
    await expect(withRetry(() => (tries++, Promise.reject(flaky)), { sleep })).rejects.toBe(flaky);
    expect(tries).toBe(1);
  });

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

describe("Advanced features (search, 3-way thread merge, log filters, ranked handoff)", () => {
  it("auto-merges disjoint thread edits & list appends, and still flags true scalar collisions", async () => {
    const s = new Satchel(new MemoryAdapter());
    await s.init();
    await s.grant({ agent: "muse", read: ["thread"], write: ["thread"] });
    await s.grant({ agent: "dots", read: ["thread"], write: ["thread"] });

    const created = await s.write(
      { type: "thread", title: "Groceries", decided: ["Whole Foods"], open: ["Bread"], next: "Check pantry" },
      { agent: USER },
    );
    if (created.status !== "written") throw new Error("expected written");

    // Muse appends "Milk" to open and updates next (v1 -> v2)
    const r1 = await s.write(
      { id: created.record.id, type: "thread", addOpen: ["Milk"], next: "Go at 5pm" },
      { agent: "muse", ifVersion: 1 },
    );
    expect(r1.status).toBe("written");

    // Dots was still on v1, appends "Eggs" to open and adds "Cash" to decided -> should auto-merge cleanly!
    const r2 = await s.write(
      { id: created.record.id, type: "thread", addOpen: ["Eggs"], addDecided: ["Cash"] },
      { agent: "dots", ifVersion: 1 },
    );
    expect(r2.status).toBe("written");
    if (r2.status === "written" && r2.record.type === "thread") {
      expect(r2.record.version).toBe(3);
      expect(r2.record.open).toEqual(["Bread", "Milk", "Eggs"]);
      expect(r2.record.decided).toEqual(["Whole Foods", "Cash"]);
      expect(r2.record.next).toBe("Go at 5pm");
    }

    // Both editing `next` to different values from v1 must still raise a true conflict
    const r3 = await s.write(
      { id: created.record.id, type: "thread", next: "Go at 7pm" },
      { agent: "dots", ifVersion: 1 },
    );
    expect(r3.status).toBe("conflict");
  });

  it("ranks search results by relevance and respects grants & privacy", async () => {
    const s = new Satchel(new MemoryAdapter());
    await s.init();
    await s.grant({ agent: "muse", read: ["preference", "memory", "thread"], write: ["memory"] });
    await s.write({ type: "preference", title: "Hotel preference", body: "Prefer quiet boutique hotels near transit" }, { agent: USER });
    await s.write({ type: "memory", title: "Tokyo ramen spots", body: "Afuri and Fuunji in Shinjuku" }, { agent: USER });
    await s.write({ type: "memory", title: "Secret hotel code", body: "VIP hotel door code 9999", sensitivity: "private" }, { agent: USER });

    const hits = await s.search("muse", "hotel transit");
    expect(hits.map((h) => h.title)).toEqual(["Hotel preference"]);
    expect(hits.some((h) => h.sensitivity === "private")).toBe(false);

    const logOnly = await s.storage.readLog({ action: "create", limit: 2 });
    expect(logOnly).toHaveLength(2);
  });

  it("surfaces ranked recent memories in handoffText", async () => {
    const s = new Satchel(new MemoryAdapter());
    await s.init();
    await s.grant({ agent: "muse", read: ["memory", "preference"], write: [] });
    await s.write({ type: "memory", title: "Alex's birthday is June 12", status: "confirmed" }, { agent: USER, confirmedBy: "user" });
    const text = handoffText(await s.list("muse"));
    expect(text).toContain("Recent memories:");
    expect(text).toContain("Alex's birthday is June 12");
  });
});
