import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  FakeSheetsClient,
  handleMcpRequest,
  handoffText,
  openCredential,
  Satchel,
  sealCredential,
  SheetsAdapter,
  StorageBusyError,
  USER,
  type HandlerDeps,
  type ThreadRecord,
} from "../src/index.js";

const key = randomBytes(32);

/** One user's Google Sheet (faked), reachable through the stateless handler. */
async function setup() {
  const sheet = new FakeSheetsClient();
  const owner = new Satchel(new SheetsAdapter(sheet));
  await owner.init();
  await owner.grant({ agent: "grok", read: ["preference", "thread"], write: ["thread", "memory"] });
  await owner.write({ type: "preference", title: "Vegetarian" }, { agent: USER });
  await owner.write({ type: "preference", title: "Passport number", body: "X123", sensitivity: "private" }, { agent: USER });
  const trip = await owner.write(
    { type: "thread", title: "Japan trip", decided: ["Apr 3 to 12", "Max $250/night"], open: ["Hotel A or B"], next: "Compare the two hotels" },
    { agent: USER },
  );
  if (trip.status !== "written") throw new Error("setup failed");

  let opened = 0;
  const deps: HandlerDeps = {
    key,
    openStorage: async (target) => {
      if (target.kind !== "google-sheets" || target.spreadsheetId !== "sheet-1") throw new Error("wrong storage");
      opened++;
      return { adapter: new SheetsAdapter(sheet, { cache: true }) };
    },
  };
  const credential = (agent: string, kid?: string) =>
    sealCredential(
      { v: 1, agent, kid, storage: { kind: "google-sheets", spreadsheetId: "sheet-1", refreshToken: "rt" }, iat: "2026-12-03T00:00:00Z" },
      key,
    );
  const call = (cred: string) =>
    handleMcpRequest(
      new Request("https://satchel.test/api/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${cred}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "satchel_list", arguments: {} } }),
      }),
      deps,
    );
  const connect = async (agent: string, viaUrl = false) => {
    const cred = credential(agent);
    const url = viaUrl ? `https://satchel.test/api/mcp/${cred}` : "https://satchel.test/api/mcp";
    const transport = new StreamableHTTPClientTransport(new URL(url), {
      fetch: (input, init) => handleMcpRequest(new Request(input, init), deps),
      requestInit: viaUrl ? {} : { headers: { Authorization: `Bearer ${cred}` } },
    });
    const client = new Client({ name: "test-agent", version: "1.0.0" });
    await client.connect(transport);
    return client;
  };
  const text = (res: unknown) => ((res as { content: { text: string }[] }).content[0].text);
  return { owner, sheet, deps, credential, call, trip: trip.record as ThreadRecord, connect, text, opened: () => opened };
}

describe("MCP server", () => {
  it("lists the tools", async () => {
    const { connect } = await setup();
    const client = await connect("grok");
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      "satchel_conflicts", "satchel_forget", "satchel_get", "satchel_handoff", "satchel_inbox", "satchel_list", "satchel_mark_read", "satchel_send_message", "satchel_spaces", "satchel_wake_setup", "satchel_write",
    ]);
  });

  it("passes a message from one agent to another through the user's sheet", async () => {
    const { connect, text, owner, trip } = await setup();
    await owner.grant({ agent: "grok", read: ["preference", "thread", "message"], write: ["thread", "memory", "message"] });
    await owner.grant({ agent: "muse", read: ["preference", "thread", "message"], write: ["message"] });
    const grok = await connect("grok");
    const muse = await connect("muse");

    const bad = await grok.callTool({ name: "satchel_send_message", arguments: { to: "siri", body: "hi" } });
    expect(bad.isError).toBe(true);
    expect(text(bad)).toContain("You can message: grok, muse, user, *");

    const sent = JSON.parse(text(await grok.callTool({
      name: "satchel_send_message",
      arguments: { to: "muse", body: "Jeff chose Hotel A; can you add it to the calendar?", threadId: trip.id, idempotencyKey: "k1" },
    })));
    expect(sent.status).toBe("written");
    expect(sent.message.source.agent).toBe("grok");

    const handoff = text(await muse.callTool({ name: "satchel_handoff", arguments: {} }));
    expect(handoff).toContain("Messages for you (1):");
    expect(handoff).toContain("From grok");
    expect(handoff).toContain("Hotel A; can you add it");

    const inbox = JSON.parse(text(await muse.callTool({ name: "satchel_inbox", arguments: {} })));
    expect(inbox.messages).toHaveLength(1);
    expect(inbox.youCanMessage).toEqual(["grok", "user", "*"]);
    const marked = JSON.parse(text(await muse.callTool({ name: "satchel_mark_read", arguments: { ids: [sent.message.id] } })));
    expect(marked.marked).toEqual([sent.message.id]);
    expect(JSON.parse(text(await muse.callTool({ name: "satchel_inbox", arguments: {} }))).messages).toEqual([]);
    expect(text(await muse.callTool({ name: "satchel_handoff", arguments: {} }))).not.toContain("Messages for you");

    const outbox = JSON.parse(text(await grok.callTool({ name: "satchel_inbox", arguments: { sent: true } })));
    // Read by everyone it was for, so it was deleted from the sheet.
    expect(outbox.messages).toEqual([]);
  });

  it("hands off the active thread and never leaks private records", async () => {
    const { connect, text } = await setup();
    const client = await connect("grok");
    const handoff = text(await client.callTool({ name: "satchel_handoff", arguments: {} }));
    expect(handoff).toContain("Continuing: Japan trip");
    expect(handoff).toContain("- Max $250/night");
    expect(handoff).toContain("Next step: Compare the two hotels");
    expect(handoff).toContain("- Vegetarian");
    expect(handoff).not.toContain("Passport");
    const listed = JSON.parse(text(await client.callTool({ name: "satchel_list", arguments: {} })));
    expect(listed.map((r: { title: string }) => r.title).sort()).toEqual(["Japan trip", "Vegetarian"]);
  });

  it("writes back with version checks, attributed to the agent", async () => {
    const { connect, text, owner, trip } = await setup();
    const client = await connect("grok");
    const ok = JSON.parse(text(await client.callTool({
      name: "satchel_write",
      arguments: { id: trip.id, type: "thread", decided: [...trip.decided, "Hotel A"], open: [], next: "Book Hotel A", ifVersion: 1 },
    })));
    expect(ok.status).toBe("written");
    expect(ok.record.source.agent).toBe("grok");
    expect((await owner.get(USER, trip.id) as ThreadRecord | null)?.next).toBe("Book Hotel A");

    const stale = JSON.parse(text(await client.callTool({
      name: "satchel_write",
      arguments: { id: trip.id, type: "thread", next: "Something else", ifVersion: 1 },
    })));
    expect(stale.status).toBe("conflict");
    expect(await owner.conflicts()).toHaveLength(1);
  });

  it("replaces a fact and forgets one only after a preview", async () => {
    const { connect, text, owner } = await setup();
    const client = await connect("grok");
    const old = JSON.parse(text(await client.callTool({
      name: "satchel_write",
      arguments: { type: "thread", title: "Old hotel", body: "Hotel A", next: "Book A" },
    })));
    const next = JSON.parse(text(await client.callTool({
      name: "satchel_write",
      arguments: {
        type: "thread",
        title: "New hotel",
        body: "Hotel B",
        next: "Book B",
        supersedes: [{ id: old.record.id, ifVersion: old.record.version }],
      },
    })));
    expect(next.status).toBe("written");
    const listed = JSON.parse(text(await client.callTool({ name: "satchel_list", arguments: { type: "thread" } })));
    expect(listed.map((r: { title: string }) => r.title).sort()).toEqual(["Japan trip", "New hotel"]);
    const hidden = JSON.parse(text(await client.callTool({ name: "satchel_get", arguments: { id: old.record.id } })));
    expect(hidden.status).toBe("not-current");
    expect(hidden.reason).toBe("superseded");
    const past = JSON.parse(text(await client.callTool({ name: "satchel_get", arguments: { id: old.record.id, history: true } })));
    expect(past.record.body).toBe("Hotel A");
    expect(past.history).toBe(true);

    const preview = JSON.parse(text(await client.callTool({ name: "satchel_forget", arguments: { query: "Hotel B" } })));
    expect(preview.status).toBe("preview");
    expect(preview.matches.map((m: { id: string }) => m.id)).toEqual([next.record.id]);
    expect((await owner.list(USER, "thread")).map((r) => r.title)).toContain("New hotel");

    const kept = JSON.parse(text(await client.callTool({ name: "satchel_forget", arguments: { query: "Passport", confirm: true } })));
    expect(kept.matches).toEqual([]);
    expect((await owner.list(USER)).map((r) => r.title)).toContain("Passport number");

    const forgotten = JSON.parse(text(await client.callTool({
      name: "satchel_forget",
      arguments: { ids: [next.record.id], confirm: true, expected: [{ id: next.record.id, ifVersion: next.record.version }], idempotencyKey: "forget-hotel" },
    })));
    expect(forgotten.status).toBe("forgotten");
    expect((await owner.list(USER, "thread")).map((r) => r.title)).not.toContain("New hotel");
    expect(await owner.storage.get(next.record.id)).toMatchObject({ forgottenBy: "grok" });
    const replay = JSON.parse(text(await client.callTool({
      name: "satchel_forget",
      arguments: { ids: [next.record.id], confirm: true, idempotencyKey: "forget-hotel" },
    })));
    expect(replay.status).toBe("replayed");
    expect((await owner.storage.get(next.record.id))?.version).toBe(forgotten.matches[0].version);
  });

  it("refuses writes outside the agent's grant and unconfirmed confirmations", async () => {
    const { connect } = await setup();
    const client = await connect("grok");
    const denied = await client.callTool({ name: "satchel_write", arguments: { type: "preference", title: "Likes jazz" } });
    expect(denied.isError).toBe(true);
    const unconfirmed = await client.callTool({ name: "satchel_write", arguments: { type: "thread", title: "Flight", status: "confirmed" } });
    expect(unconfirmed.isError).toBe(true);
  });

  it("refuses an agent that has no grant, with a reason", async () => {
    const { call, credential } = await setup();
    const res = await call(credential("stranger"));
    expect(res.status).toBe(401);
    expect(await res.text()).toContain("disconnected");
  });

  it("retires an old key once the grant's key is replaced, and stops a disconnected agent", async () => {
    const { owner, call, credential } = await setup();
    const grant = (await owner.access("grok"))!;
    expect((await call(credential("grok"))).status).toBe(200); // grants made before key ids accept any key
    await owner.grant({ ...grant, tokenId: "k1" });
    expect((await call(credential("grok", "k1"))).status).toBe(200);
    await owner.grant({ ...grant, tokenId: "k2" });
    const old = await call(credential("grok", "k1"));
    expect(old.status).toBe(401);
    expect(await old.text()).toContain("replaced");
    expect((await call(credential("grok"))).status).toBe(401);
    expect((await call(credential("grok", "k2"))).status).toBe(200);
    await owner.revoke("grok");
    expect((await call(credential("grok", "k2"))).status).toBe(401);
  });

  it("accepts the credential in the URL for clients that only take a URL", async () => {
    const { connect, text } = await setup();
    const client = await connect("grok", true);
    expect(text(await client.callTool({ name: "satchel_handoff", arguments: {} }))).toContain("Japan trip");
  });

  it("reads the sheet once per tool call, and not at all to connect or list tools", async () => {
    const { connect, sheet, text } = await setup();
    sheet.calls.read = sheet.calls.write = 0;
    const client = await connect("grok");
    await client.listTools();
    expect(sheet.calls.read).toBe(0);
    expect(text(await client.callTool({ name: "satchel_handoff", arguments: {} }))).toContain("Japan trip");
    expect(sheet.calls.read).toBe(1);
    expect(sheet.calls.write).toBe(0);
  });

  it("answers 429 with Retry-After when Google is rate limiting, instead of a 500", async () => {
    const { deps, credential } = await setup();
    const busyDeps: HandlerDeps = {
      ...deps,
      openStorage: async () => {
        const client = new FakeSheetsClient();
        client.read = async () => { throw new StorageBusyError(60); };
        return { adapter: new SheetsAdapter(client, { cache: true }) };
      },
    };
    const res = await handleMcpRequest(
      new Request("https://satchel.test/api/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${credential("grok")}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "satchel_handoff", arguments: {} } }),
      }),
      busyDeps,
    );
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("60");
  });

  it("rejects missing, forged and tampered credentials", async () => {
    const { opened } = await setup();
    const deps: HandlerDeps = { key, openStorage: async () => { throw new Error("must not open storage"); } };
    const post = (headers: Record<string, string>) =>
      handleMcpRequest(new Request("https://satchel.test/api/mcp", { method: "POST", headers: { "content-type": "application/json", ...headers }, body: "{}" }), deps);
    expect((await post({})).status).toBe(401);
    const otherKey = sealCredential({ v: 1, agent: "grok", storage: { kind: "postgres", url: "x" }, iat: "" }, randomBytes(32));
    expect((await post({ authorization: `Bearer ${otherKey}` })).status).toBe(401);
    const good = sealCredential({ v: 1, agent: "grok", storage: { kind: "postgres", url: "x" }, iat: "" }, key);
    const tampered = good.slice(0, -2) + (good.endsWith("A") ? "BB" : "AA");
    expect((await post({ authorization: `Bearer ${tampered}` })).status).toBe(401);
    expect(opened()).toBe(0);
  });

  it("seals credentials so the storage token can't be read without the key", () => {
    const cred = { v: 1 as const, agent: "muse", storage: { kind: "postgres" as const, url: "postgres://secret" }, iat: "2026-12-03" };
    const sealed = sealCredential(cred, key);
    expect(sealed).not.toContain("secret");
    expect(openCredential(sealed, key)).toEqual(cred);
  });
});

describe("handoff text", () => {
  it("flags stale observed prices", () => {
    const text = handoffText(
      [{ id: "1", type: "preference", title: "Hotel A price", body: "$240/night", version: 1, status: "suggested", sensitivity: "normal", source: { agent: "grok" }, observedAt: "2026-11-01T00:00:00Z", createdAt: "", updatedAt: "" }],
      { now: new Date("2026-12-03T00:00:00Z") },
    );
    expect(text).toContain("$240/night (as of 2026-11-01, may be stale)");
  });
});

describe("server key", () => {
  it("accepts base64 keys and long passphrases, and rejects short ones", async () => {
    const { parseKey } = await import("../src/index.js");
    const b64 = randomBytes(32).toString("base64");
    expect(parseKey(b64)).toEqual(Buffer.from(b64, "base64"));
    expect(parseKey("correct horse battery staple, but much longer!")).toHaveLength(32);
    expect(() => parseKey("too short")).toThrow();
  });
});
