import { describe, expect, it } from "vitest";
import {
  AccessDeniedError,
  exportFiles,
  importFiles,
  Satchel,
  StoreNotEmptyError,
  USER,
  ValidationError,
  type StorageAdapter,
} from "../src/index.js";

/**
 * The suite every StorageAdapter must pass, including third-party ones.
 * `make` returns a fresh, empty adapter each time.
 */
export function conformance(name: string, make: () => Promise<StorageAdapter>): void {
  const fresh = async () => {
    const satchel = new Satchel(await make());
    await satchel.init();
    return satchel;
  };

  describe(`${name} adapter`, () => {
    it("creates, reads and lists records of every type", async () => {
      const s = await fresh();
      const pref = await s.write({ type: "preference", title: "Aisle seat", body: "Always" }, { agent: USER });
      await s.write({ type: "memory", title: "Lisbon 2025", kind: "episodic" }, { agent: USER });
      await s.write(
        { type: "thread", title: "Japan trip", decided: ["Dates: Apr 3 to 12", "Max $250/night"], open: ["Hotel A or B"], next: "Compare the two hotels" },
        { agent: USER },
      );
      expect(pref.status).toBe("written");
      if (pref.status !== "written") return;
      expect(pref.record.version).toBe(1);
      expect(await s.get(USER, pref.record.id)).toEqual(pref.record);
      expect(await s.list(USER)).toHaveLength(3);
      const [thread] = await s.list(USER, "thread");
      expect(thread).toMatchObject({ decided: ["Dates: Apr 3 to 12", "Max $250/night"], open: ["Hotel A or B"], next: "Compare the two hotels" });
    });

    it("keeps fields a writer leaves out", async () => {
      const s = await fresh();
      const created = await s.write({ type: "thread", title: "Japan trip", decided: ["Dates set"], next: "Pick a hotel", body: "Notes" }, { agent: USER });
      if (created.status !== "written") throw new Error("not written");
      const updated = await s.write({ id: created.record.id, type: "thread", open: ["Hotel A or B"] }, { agent: USER, ifVersion: 1 });
      if (updated.status !== "written") throw new Error("not written");
      expect(updated.record).toMatchObject({ version: 2, decided: ["Dates set"], next: "Pick a hotel", body: "Notes", open: ["Hotel A or B"] });
      expect(updated.record.createdAt).toBe(created.record.createdAt);
    });

    it("rejects a stale write, keeps both versions and reports the conflict", async () => {
      const s = await fresh();
      const created = await s.write({ type: "preference", title: "Budget", body: "$200" }, { agent: USER });
      if (created.status !== "written") throw new Error("not written");
      const id = created.record.id;
      await s.write({ id, type: "preference", body: "$250" }, { agent: USER, ifVersion: 1 });
      const stale = await s.write({ id, type: "preference", body: "$300" }, { agent: USER, ifVersion: 1 });
      expect(stale.status).toBe("conflict");
      expect((await s.get(USER, id))?.body).toBe("$250");
      const conflicts = await s.conflicts();
      expect(conflicts).toHaveLength(1);
      expect(conflicts[0].current?.body).toBe("$250");
      expect(conflicts[0].proposed.body).toBe("$300");
      // Resolving it (any newer write) clears it.
      await s.write({ id, type: "preference", body: "$275" }, { agent: USER, ifVersion: 2 });
      expect(await s.conflicts()).toHaveLength(0);
    });

    it("treats two creates of the same id as a conflict", async () => {
      const s = await fresh();
      await s.write({ id: "fixed-id", type: "preference", title: "A" }, { agent: USER });
      const second = await s.storage.put(
        { ...(await s.get(USER, "fixed-id"))!, version: 1 },
        0,
        { at: new Date().toISOString(), action: "create", recordId: "fixed-id", recordType: "preference", agent: USER, version: 1, idempotencyKey: "other" },
      ).catch((e) => e);
      expect(second).toHaveProperty("name", "VersionConflictError");
    });

    it("never applies the same idempotency key twice", async () => {
      const s = await fresh();
      const first = await s.write({ type: "memory", title: "Likes ramen" }, { agent: USER, idempotencyKey: "k1" });
      if (first.status !== "written") throw new Error("not written");
      const id = first.record.id;
      const upd = { id, type: "memory" as const, body: "Especially tonkotsu" };
      const a = await s.write(upd, { agent: USER, ifVersion: 1, idempotencyKey: "k2" });
      const b = await s.write(upd, { agent: USER, ifVersion: 1, idempotencyKey: "k2" });
      expect(a.status).toBe("written");
      expect(b.status).toBe("replayed");
      expect((await s.get(USER, id))?.version).toBe(2);
      expect(await s.history(id)).toHaveLength(2);
    });

    it("only deletes on an explicit delete, and logs it", async () => {
      const s = await fresh();
      const created = await s.write({ type: "preference", title: "Window seat" }, { agent: USER });
      if (created.status !== "written") throw new Error("not written");
      const id = created.record.id;
      expect((await s.delete(id, { agent: USER, ifVersion: 1, idempotencyKey: "d1" })).status).toBe("deleted");
      expect(await s.get(USER, id)).toBeNull();
      expect((await s.history(id)).map((e) => e.action)).toEqual(["create", "delete"]);
    });

    it("needs a user statement or evidence to confirm", async () => {
      const s = await fresh();
      await expect(
        s.write({ type: "thread", title: "Hotel", status: "confirmed" }, { agent: USER }),
      ).rejects.toBeInstanceOf(ValidationError);
      const ok = await s.write({ type: "thread", title: "Hotel", status: "confirmed" }, { agent: USER, confirmedBy: "evidence" });
      expect(ok.status).toBe("written");
    });

    it("limits agents to their grants and hides private records", async () => {
      const s = await fresh();
      await s.write({ type: "preference", title: "Vegetarian" }, { agent: USER });
      await s.write({ type: "preference", title: "Passport number", sensitivity: "private" }, { agent: USER });
      await s.write({ type: "thread", title: "Japan trip" }, { agent: USER });

      await expect(s.write({ type: "memory", title: "x" }, { agent: "grok" })).rejects.toBeInstanceOf(AccessDeniedError);
      expect(await s.list("grok")).toEqual([]);

      await s.grant({ agent: "grok", read: ["preference"], write: ["memory"] });
      expect((await s.list("grok")).map((r) => r.title)).toEqual(["Vegetarian"]);
      const wrote = await s.write({ type: "memory", title: "Asked about ryokans" }, { agent: "grok" });
      expect(wrote.status === "written" && wrote.record.source.agent).toBe("grok");

      await s.revoke("grok");
      expect(await s.list("grok")).toEqual([]);
    });

    it("round-trips through the file export exactly", async () => {
      const s = await fresh();
      await s.grant({ agent: "muse", read: ["thread"], write: ["thread"] });
      const t = await s.write(
        { type: "thread", title: "Japan trip", body: "Line one\n\n---\nnot front matter\n", decided: ["Dates"], open: [], next: "Book" },
        { agent: USER },
      );
      if (t.status !== "written") throw new Error("not written");
      await s.write({ id: t.record.id, type: "thread", open: ["Hotel"] }, { agent: "muse", ifVersion: 1 });
      await s.write({ type: "preference", title: "Price snapshot", observedAt: "2026-12-01T10:00:00.000Z", sourceUrl: "https://example.com" }, { agent: USER });

      const files = await exportFiles(s.storage);
      const target = await make();
      await importFiles(target, files);

      expect(await target.list()).toEqual(await s.storage.list());
      expect(await target.readLog()).toEqual(await s.storage.readLog());
      expect(await target.getManifest()).toEqual(await s.storage.getManifest());
      await expect(importFiles(target, files)).rejects.toBeInstanceOf(StoreNotEmptyError);
    });
  });
}
