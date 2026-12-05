import { describe, expect, it } from "vitest";
import {
  AccessDeniedError,
  exportFiles,
  importFiles,
  Satchel,
  StoreNotEmptyError,
  USER,
  ValidationError,
  type MessageRecord,
  type StorageAdapter,
  type ThreadRecord,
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

    it("keeps citations on a decision, and reads threads saved before citations existed", async () => {
      const s = await fresh();
      const mem = await s.write({ type: "memory", kind: "episodic", title: "Kyoto ryokan", body: "Gion, 2019" }, { agent: USER });
      const pref = await s.write({ type: "preference", title: "Budget", body: "$250" }, { agent: USER });
      if (mem.status !== "written" || pref.status !== "written") throw new Error("not written");
      const created = await s.write(
        {
          type: "thread",
          title: "Japan trip",
          decided: ["Stay in a ryokan"],
          cite: [{ item: "Stay in a ryokan", sources: [mem.record.id, pref.record.id] }],
          next: "Book",
        },
        { agent: USER },
      );
      if (created.status !== "written") throw new Error("not written");
      const id = created.record.id;
      expect(await s.get(USER, id)).toMatchObject({
        decided: ["Stay in a ryokan"],
        citations: { "Stay in a ryokan": [mem.record.id, pref.record.id] },
      });

      // A later edit that doesn't mention the decision keeps the citations.
      const kept = await s.write({ id, type: "thread", open: ["Which ryokan"] }, { agent: USER, ifVersion: 1 });
      expect(kept.status).toBe("written");
      expect(await s.get(USER, id)).toMatchObject({
        decided: ["Stay in a ryokan"],
        open: ["Which ryokan"],
        citations: { "Stay in a ryokan": [mem.record.id, pref.record.id] },
      });

      // Replacing the decided list drops citations for items that are gone.
      const dropped = await s.write({ id, type: "thread", decided: ["Fly direct"] }, { agent: USER, ifVersion: 2 });
      expect(dropped.status).toBe("written");
      const cleared = await s.get(USER, id);
      expect(cleared).toMatchObject({ decided: ["Fly direct"] });
      expect((cleared as ThreadRecord).citations).toBeUndefined();

      // The same write can add the item and attach its sources.
      const again = await s.write(
        { id, type: "thread", addDecided: [{ text: "Stay in a ryokan", sources: [mem.record.id] }] },
        { agent: USER, ifVersion: 3 },
      );
      expect(again.status).toBe("written");
      expect(await s.get(USER, id)).toMatchObject({ citations: { "Stay in a ryokan": [mem.record.id] } });

      await expect(
        s.write({ id, type: "thread", cite: [{ item: "Stay in a ryokan", sources: ["no-such-record"] }] }, { agent: USER, ifVersion: 4 }),
      ).rejects.toBeInstanceOf(ValidationError);
      await expect(
        s.write({ type: "thread", title: "Other", cite: [{ item: "Nope", sources: [mem.record.id] }] }, { agent: USER }),
      ).rejects.toBeInstanceOf(ValidationError);

      const secret = await s.write({ type: "memory", title: "Passport", sensitivity: "private" }, { agent: USER });
      if (secret.status !== "written") throw new Error("not written");
      await expect(
        s.write({ id, type: "thread", cite: [{ item: "Stay in a ryokan", sources: [secret.record.id] }] }, { agent: USER, ifVersion: 4 }),
      ).rejects.toBeInstanceOf(ValidationError);
      await s.grant({ agent: "grok", read: ["thread"], write: ["thread"] });
      await expect(
        s.write({ id, type: "thread", cite: [{ item: "Stay in a ryokan", sources: [mem.record.id] }] }, { agent: "grok", ifVersion: 4 }),
      ).rejects.toBeInstanceOf(ValidationError);
      await s.grant({ agent: "muse", read: ["message"], write: ["message"] });
      const note = await s.sendMessage({ to: "muse", body: "See you there" }, { agent: USER });
      await expect(
        s.write({ id, type: "thread", cite: [{ item: "Stay in a ryokan", sources: [note.record.id] }] }, { agent: USER, ifVersion: 4 }),
      ).rejects.toBeInstanceOf(ValidationError);

      // What was stored still round-trips through the file export.
      const files = await exportFiles(s.storage);
      const target = await make();
      await importFiles(target, files);
      expect(await target.get(id)).toEqual(await s.storage.get(id));

      // An empty source list clears the citation and leaves the decision.
      const wiped = await s.write(
        { id, type: "thread", cite: [{ item: "Stay in a ryokan", sources: [] }] },
        { agent: USER, ifVersion: 4 },
      );
      expect(wiped.status).toBe("written");
      const bare = await s.get(USER, id);
      expect(bare).toMatchObject({ decided: expect.arrayContaining(["Stay in a ryokan"]) });
      expect(bare?.type === "thread" && bare.citations).toBeUndefined();

      // A thread saved before citations existed has the old shape and still updates.
      const store = await make();
      await store.init();
      const old: ThreadRecord = {
        id: "old-thread",
        type: "thread",
        title: "Japan",
        body: "",
        version: 1,
        status: "suggested",
        sensitivity: "normal",
        source: { agent: "user" },
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        decided: ["Apr 3 to 12"],
        open: ["Hotel"],
        next: "Book",
      };
      await store.importAll([old], []);
      expect(await store.get(old.id)).toEqual(old);
      const moved = new Satchel(store);
      const updated = await moved.write({ id: old.id, type: "thread", open: ["Hotel", "Train"] }, { agent: USER, ifVersion: 1 });
      expect(updated.status).toBe("written");
      const loaded = await store.get(old.id);
      expect(loaded).toMatchObject({ decided: ["Apr 3 to 12"], open: ["Hotel", "Train"] });
      expect(loaded?.type === "thread" && loaded.citations).toBeUndefined();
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
      await s.grant({ agent: "dots", read: ["message"], write: ["message"] });
      await s.grant({ agent: "grok", read: ["message"], write: ["message"] });
      const sent = await s.sendMessage({ to: "dots", body: "Hotel A is booked\nconfirmation in email", threadId: t.record.id }, { agent: "grok" });
      await s.sendMessage({ to: "grok", replyTo: sent.record.id, body: "Thanks" }, { agent: "dots" });
      await s.markRead("dots", [sent.record.id]);

      const files = await exportFiles(s.storage);
      const target = await make();
      await importFiles(target, files);

      expect(await target.list()).toEqual(await s.storage.list());
      expect(await target.readLog()).toEqual(await s.storage.readLog());
      expect(await target.getManifest()).toEqual(await s.storage.getManifest());
      await expect(importFiles(target, files)).rejects.toBeInstanceOf(StoreNotEmptyError);
      // Inbox state survives the move.
      const moved = new Satchel(target);
      expect((await moved.inbox("grok")).map((m) => m.body)).toEqual(["Thanks"]);
      expect(await moved.inbox("dots")).toEqual([]);
    });

    it("deletes a message once everyone it was for has read it, and only messages", async () => {
      const s = await fresh();
      for (const agent of ["muse", "dots", "grok"]) {
        await s.grant({ agent, read: ["preference", "message"], write: ["preference", "message"] });
      }
      const pref = await s.write({ type: "preference", title: "Aisle seat" }, { agent: "muse" });
      const all = await s.sendMessage({ to: "*", body: "Trip moved" }, { agent: "muse" });
      const toUser = await s.sendMessage({ to: "user", body: "Your hotel is booked" }, { agent: "dots" });

      // A broadcast stays until every other agent has read it.
      await s.markRead("dots", [all.record.id]);
      expect(await s.get(USER, all.record.id)).not.toBeNull();
      await s.markRead("muse", [all.record.id]); // the sender reading doesn't count
      await s.markRead("grok", [all.record.id]);
      expect(await s.get(USER, all.record.id)).toBeNull();

      await s.markRead(USER, [toUser.record.id]);
      expect(await s.get(USER, toUser.record.id)).toBeNull();
      expect(await s.list(USER, "message")).toEqual([]);
      // Nothing else is ever deleted.
      expect((await s.list(USER)).map((r) => r.id)).toEqual([pref.status === "written" ? pref.record.id : ""]);

      // The sweep clears read messages left from before, a few at a time.
      const left = await s.sendMessage({ to: "dots", body: "Old" }, { agent: "muse" });
      if (left.status !== "written") throw new Error("not written");
      const read = { ...left.record, readBy: ["dots"], version: 2 };
      await s.storage.put(read, 1, { at: read.updatedAt, action: "update", recordId: read.id, recordType: "message", agent: "dots", version: 2, idempotencyKey: "old-read", record: read });
      expect(await s.sweepExpiredMessages()).toBe(1);
      expect(await s.get(USER, left.record.id)).toBeNull();
    });

    it("delivers messages to the addressed agent, with read state per agent and expiry", async () => {
      let now = "2026-12-05T00:00:00.000Z";
      const s = new Satchel(await make(), () => now);
      await s.init();
      for (const agent of ["muse", "dots", "grok"]) {
        await s.grant({ agent, read: ["message"], write: ["message"] });
      }
      await s.grant({ agent: "reader", read: ["preference"], write: [] });

      const note = await s.sendMessage({ to: "dots", body: "Jeff picked Hotel A. Please book it." }, { agent: "muse", idempotencyKey: "m1" });
      expect(note.status).toBe("written");
      expect(note.record).toMatchObject({ to: "dots", readBy: [], title: "Jeff picked Hotel A. Please book it.", expiresAt: "2027-01-04T00:00:00.000Z" });
      expect((await s.sendMessage({ to: "dots", body: "Jeff picked Hotel A. Please book it." }, { agent: "muse", idempotencyKey: "m1" })).status).toBe("replayed");
      const all = await s.sendMessage({ to: "*", body: "Trip dates moved to Apr 4", expiresInDays: 2 }, { agent: "muse" });

      // Only the addressee (and the sender) can see a direct message.
      expect((await s.inbox("dots")).map((m) => m.id)).toEqual([note.record.id, all.record.id]);
      expect((await s.inbox("grok")).map((m) => m.id)).toEqual([all.record.id]);
      expect(await s.inbox("muse")).toEqual([]);
      expect(await s.get("grok", note.record.id)).toBeNull();
      expect((await s.sent("muse")).map((m) => m.id)).toEqual([note.record.id, all.record.id]);

      // Unknown recipients, editing and ungranted senders are refused.
      await expect(s.sendMessage({ to: "siri", body: "hi" }, { agent: "muse" })).rejects.toBeInstanceOf(ValidationError);
      await expect(s.sendMessage({ to: "reader", body: "hi" }, { agent: "muse" })).rejects.toBeInstanceOf(ValidationError);
      await expect(s.sendMessage({ to: "muse", body: "hi" }, { agent: "reader" })).rejects.toBeInstanceOf(AccessDeniedError);
      await expect(s.write({ id: note.record.id, type: "message", body: "changed" }, { agent: "muse", ifVersion: 1 })).rejects.toBeInstanceOf(ValidationError);

      // Read state is per agent: grok reading the broadcast doesn't clear it for dots.
      expect(await s.markRead("grok", [all.record.id, note.record.id])).toEqual({
        marked: [all.record.id],
        skipped: [{ id: note.record.id, reason: "not a message addressed to you" }],
      });
      expect((await s.inbox("dots")).map((m) => m.id)).toEqual([note.record.id, all.record.id]);
      await s.markRead("dots", [note.record.id]);
      await s.markRead("dots", [note.record.id]); // idempotent
      expect((await s.inbox("dots")).map((m) => m.id)).toEqual([all.record.id]);
      // Its only recipient read it, so it is deleted; the log keeps the last copy.
      expect(await s.get(USER, note.record.id)).toBeNull();
      expect((await s.findMessage("dots", note.record.id))?.readBy).toEqual(["dots"]);
      expect(await s.findMessage("grok", note.record.id)).toBeNull();
      expect((await s.history(note.record.id)).map((e) => e.action)).toEqual(["create", "delete"]);

      // A reply goes back to the sender by default, even after the original was deleted.
      const reply = await s.sendMessage({ replyTo: note.record.id, body: "Booked, confirmation 123" }, { agent: "dots" });
      expect(reply.record).toMatchObject({ to: "muse", replyTo: note.record.id });

      // Expired messages drop out of inboxes, then get cleared after the grace period.
      now = "2026-12-08T00:00:00.000Z";
      expect(await s.inbox("dots")).toEqual([]);
      expect(await s.sweepExpiredMessages()).toBe(0);
      now = "2027-01-08T00:00:00.000Z";
      expect(await s.sweepExpiredMessages()).toBe(1);
      expect(await s.get(USER, all.record.id)).toBeNull();
      expect((await s.history(all.record.id)).map((e) => [e.action, e.agent])).toEqual([["create", "muse"], ["update", "grok"], ["delete", "satchel"]]);
    });
  });
}
