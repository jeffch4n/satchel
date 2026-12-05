import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  FakeGitHubClient,
  FakeSheetsClient,
  GitHubAdapter,
  MemoryAdapter,
  openCredential,
  Satchel,
  SheetsAdapter,
  USER,
} from "@jeffch4n/satchel-sdk";
import { handleConnect, type ConnectDeps, type GoogleSession } from "../src/server/connect.js";

const key = randomBytes(32);
const base = "https://satchel.test";

/** Google Drive as a set of fake sheets, each tagged private or shared. */
export class FakeGoogle {
  sheets = new Map<string, { client: FakeSheetsClient; kind: "private" | "shared" }>();
  shared: { id: string; email: string; message: string }[] = [];
  private n = 0;
  session(refreshToken: string): GoogleSession {
    return {
      refreshToken,
      accessToken: `access-${refreshToken}`,
      createSheet: async (_title, kind) => {
        const id = `sheet-${++this.n}-${refreshToken}`;
        this.sheets.set(id, { client: new FakeSheetsClient(), kind });
        return id;
      },
      openSheet: (id) => {
        const s = this.sheets.get(id);
        if (!s) throw new Error(`no sheet ${id}`);
        return new SheetsAdapter(s.client);
      },
      findPrivateSheet: async () =>
        [...this.sheets.entries()].find(([id, s]) => s.kind === "private" && id.endsWith(`-${refreshToken}`))?.[0] ?? null,
      share: async (id, email, message) => {
        this.shared.push({ id, email, message });
      },
    };
  }
}

function deps(google = new FakeGoogle(), account = "refresh-xyz") {
  let lastRedirect = "";
  const d: ConnectDeps = {
    key,
    baseUrl: base,
    googleAuthUrl: (state, redirectUri) => `https://accounts.google.test/auth?state=${encodeURIComponent(state)}&redirect_uri=${encodeURIComponent(redirectUri)}`,
    google: async (code, redirectUri) => {
      if (code !== "good-code") throw new Error("bad code");
      lastRedirect = redirectUri;
      return google.session(account);
    },
    googleFromRefresh: async (rt) => google.session(rt),
    picker: { apiKey: "picker-key", appId: "123" },
  };
  return { d, google, redirect: () => lastRedirect, sheet: () => [...google.sheets.values()][0]?.client };
}

async function start(d: ConnectDeps, query = "") {
  const res = await handleConnect(new Request(`${base}/api/connect${query}`), d);
  const location = new URL(res.headers.get("location")!);
  const cookie = res.headers.get("set-cookie")!.split(";")[0];
  return { res, state: location.searchParams.get("state")!, cookie, location };
}

/** Follow a callback's redirect to the manage page with the session cookie it set. */
async function landOnManage(d: ConnectDeps, res: Response) {
  expect(res.status).toBe(303);
  const session = res.headers.getSetCookie().find((c) => c.startsWith("satchel_session="))!.split(";")[0];
  const location = res.headers.get("location")!;
  const page = await (await handleConnect(new Request(`${base}${location}`, { headers: { cookie: session } }), d)).text();
  return { session, location, page };
}

const keysIn = (page: string) => [...new Set([...page.matchAll(/(sat1_[A-Za-z0-9_-]+)/g)].map((m) => m[1]))];

async function connect(d: ConnectDeps, query: string) {
  const { state, cookie } = await start(d, query);
  const res = await handleConnect(new Request(`${base}/api/connect/callback?code=good-code&state=${encodeURIComponent(state)}`, { headers: { cookie } }), d);
  return landOnManage(d, res);
}

const act = (d: ConnectDeps, session: string, fields: Record<string, string>, origin = base) =>
  handleConnect(
    new Request(`${base}/api/connect/manage`, { method: "POST", headers: { cookie: session, origin }, body: new URLSearchParams(fields) }),
    d,
  );

describe("browser sign-in", () => {
  it("shows an assistant picker before sign-in", async () => {
    const { d } = deps();
    const res = await handleConnect(new Request(`${base}/api/connect`), d);
    expect(res.status).toBe(200);
    const page = await res.text();
    expect(page).toContain('name="agent" value="muse" checked');
    expect(page).toContain('name="agent" value="dots" checked');
    expect(page).toContain('value="claude"');
    expect(page).toContain("hasn't verified this app");
  });

  it("sends the user to Google with a sealed state and a bound cookie", async () => {
    const { d } = deps();
    const { res, state, cookie, location } = await start(d, "?agent=muse&agent=dots&other=Grok Bot, bad name!");
    expect(res.status).toBe(302);
    expect(location.searchParams.get("redirect_uri")).toBe(`${base}/api/connect/callback`);
    expect(state.startsWith("st1_")).toBe(true);
    expect(cookie).toMatch(/^satchel_oauth=.+/);
    expect(res.headers.get("set-cookie")).toContain("HttpOnly");
  });

  it("creates the sheet, grants the picked agents and shows working setup for each", async () => {
    const { d, sheet: firstSheet, redirect } = deps();
    const { location, page } = await connect(d, "?agent=muse&agent=dots&other=Grok Bot");
    expect(redirect()).toBe(`${base}/api/connect/callback`);
    expect(location).toContain("added=muse%2Cdots%2Cgrok-bot");
    expect(page).toContain("docs.google.com/spreadsheets/d/sheet-1-refresh-xyz");
    expect(page).toContain("You're set up");
    expect(page).toContain("API key"); // the key is labelled the way assistants ask for it
    expect(page).toContain("Handoff for Dots");
    expect(page).toContain("Try Satchel"); // Dots' handoff carries the starter thread

    const creds = keysIn(page).map((t) => openCredential(t, key));
    expect([...new Set(creds.map((c) => c.agent))].sort()).toEqual(["dots", "grok-bot", "muse"]);
    const muse = creds.find((c) => c.agent === "muse")!;
    expect(muse.storage).toEqual({ kind: "google-sheets", spreadsheetId: "sheet-1-refresh-xyz", refreshToken: "refresh-xyz" });

    const satchel = new Satchel(new SheetsAdapter(firstSheet()!));
    const grants = (await satchel.storage.getManifest())!.grants;
    expect(grants.map((g) => g.agent)).toEqual(["muse", "dots", "grok-bot"]);
    expect(muse.kid).toBe(grants[0].tokenId);
    expect(await satchel.list(USER)).toHaveLength(1);
  });

  it("signing in again reuses the sheet, keeps existing keys and adds the new agents", async () => {
    const { d, google, sheet } = deps();
    await connect(d, "?agents=grok,muse");
    const satchel = new Satchel(new SheetsAdapter(sheet()!));
    const before = (await satchel.storage.getManifest())!.grants.find((g) => g.agent === "muse")!.tokenId;
    const { page } = await connect(d, "?agents=dots,muse");
    expect(google.sheets.size).toBe(1);
    expect(page).not.toContain("You're set up");
    const grants = (await satchel.storage.getManifest())!.grants;
    expect(grants.map((g) => g.agent).sort()).toEqual(["dots", "grok", "muse"]);
    expect(grants.find((g) => g.agent === "muse")!.tokenId).toBe(before);
    expect(await satchel.list(USER)).toHaveLength(1);
  });

  it("lets a returning user sign in just to manage", async () => {
    const { d } = deps();
    await connect(d, "?agents=muse");
    const { location, page } = await connect(d, "?action=manage");
    expect(location).toBe("/api/connect/manage");
    expect(keysIn(page).map((t) => openCredential(t, key).agent)).toContain("muse");
  });

  it("replaces a key, disconnects an agent, adds one, and saves a Dots note", async () => {
    const { d, sheet } = deps();
    const { session } = await connect(d, "?agents=muse,dots");
    const satchel = new Satchel(new SheetsAdapter(sheet()!));
    const kid = async (agent: string) => (await satchel.storage.getManifest())!.grants.find((g) => g.agent === agent)?.tokenId;

    const old = await kid("muse");
    const replaced = await act(d, session, { action: "replace", agent: "muse" });
    expect(replaced.status).toBe(303);
    expect(replaced.headers.get("location")).toContain("show=muse");
    expect(await kid("muse")).not.toBe(old);

    await act(d, session, { action: "disconnect", agent: "muse" });
    expect(await kid("muse")).toBeUndefined();

    await act(d, session, { action: "add", agent: "claude", other: "dots" });
    expect((await satchel.storage.getManifest())!.grants.map((g) => g.agent)).toEqual(["dots", "claude"]);

    await act(d, session, { action: "note", agent: "dots", text: "Booked Hotel B for Apr 3\nNon-refundable" });
    const note = (await satchel.list(USER, "memory"))[0];
    expect(note).toMatchObject({ title: "Booked Hotel B for Apr 3", source: { agent: "dots" } });

    expect((await act(d, session, { action: "disconnect", agent: "dots" }, "https://evil.test")).status).toBe(403);
    expect(await kid("dots")).toBeDefined();
  });

  it("moves the Satchel to Postgres from the page, and old and new keys both reach it", async () => {
    const { d, sheet } = deps();
    const db = new MemoryAdapter();
    const closed: string[] = [];
    d.moveSettleMs = 0;
    d.postgres = (url, schema) => ({ adapter: db, query: async () => undefined, close: async () => void closed.push(schema) });
    const { session, page } = await connect(d, "?agents=muse,dots");
    expect(page).toContain("Move to Postgres or Supabase");
    const [oldKey] = keysIn(page);

    const bad = await act(d, session, { action: "move", url: "mysql://nope" });
    expect(bad.status).toBe(400);
    const pw = await act(d, session, { action: "move", url: "postgresql://postgres:[YOUR-PASSWORD]@db.x.supabase.co:5432/postgres" });
    expect(await pw.text()).toContain("in place of [YOUR-PASSWORD]");

    const dbUrl = "postgresql://postgres:hunter2hunter2@db.abc.supabase.co:5432/postgres";
    const moved = await act(d, session, { action: "move", url: dbUrl });
    expect(moved.status).toBe(303);
    expect(new URL(moved.headers.get("location")!, base).searchParams.get("done")).toContain("Moved 1 record");
    expect(closed).toContain("satchel");

    const after = await (await handleConnect(new Request(`${base}${moved.headers.get("location")}`, { headers: { cookie: session } }), d)).text();
    expect(after).toContain("Postgres at db.abc.supabase.co");
    expect(after).not.toContain("hunter2");
    expect(after).not.toContain("Move to Postgres or Supabase");
    // New keys go straight to the database; the old one still points at the sheet, which forwards.
    const newKey = keysIn(after)[0];
    expect(openCredential(newKey, key).storage.kind).toBe("postgres");
    expect(openCredential(oldKey, key).storage.kind).toBe("google-sheets");
    expect(openCredential(newKey, key).kid).toBe(openCredential(oldKey, key).kid);
    expect((await new SheetsAdapter(sheet()!).getManifest())!.movedTo).toBeTruthy();

    // Changes on the page now go to the database, not the frozen sheet.
    await act(d, session, { action: "disconnect", agent: "dots" });
    expect((await db.getManifest())!.grants.map((g) => g.agent)).toEqual(["muse"]);
    expect((await new SheetsAdapter(sheet()!).getManifest())!.grants.map((g) => g.agent)).toEqual(["muse", "dots"]);
    // Signing in again connects new agents in the database too.
    await connect(d, "?agents=claude");
    expect((await db.getManifest())!.grants.map((g) => g.agent)).toEqual(["muse", "claude"]);
  });

  it("asks a signed-out visitor to sign in, and signs out", async () => {
    const { d } = deps();
    expect(await (await handleConnect(new Request(`${base}/api/connect/manage`), d)).text()).toContain("Sign in to manage");
    const forged = await handleConnect(new Request(`${base}/api/connect/manage`, { headers: { cookie: "satchel_session=ss1_forged" } }), d);
    expect(await forged.text()).toContain("Sign in to manage");
    const { session } = await connect(d, "?agents=muse");
    const out = await act(d, session, { action: "signout" });
    expect(out.headers.get("set-cookie")).toContain("Max-Age=0");
  });

  it("tops up an older grant when the agent connects again, and lets it suggest preferences", async () => {
    const { d, sheet } = deps();
    const first = await start(d, "?agents=muse");
    await handleConnect(new Request(`${base}/api/connect/callback?code=good-code&state=${encodeURIComponent(first.state)}`, { headers: { cookie: first.cookie } }), d);
    const satchel = new Satchel(new SheetsAdapter(sheet()!));
    await satchel.grant({ agent: "muse", read: ["memory"], write: ["memory"], });
    const again = await start(d, "?agents=muse");
    await handleConnect(new Request(`${base}/api/connect/callback?code=good-code&state=${encodeURIComponent(again.state)}`, { headers: { cookie: again.cookie } }), d);
    const grant = (await satchel.storage.getManifest())?.grants.find((g) => g.agent === "muse");
    expect(grant?.write).toEqual(expect.arrayContaining(["preference", "memory", "thread", "message"]));
    const res = await satchel.write({ type: "preference", title: "Oat milk" }, { agent: "muse" });
    expect(res.status).toBe("written");
    if (res.status === "written") expect(res.record.status).toBe("suggested");
  });

  it("rejects a callback without the matching cookie", async () => {
    const { d } = deps();
    const { state } = await start(d, "?agents=muse");
    const other = await start(d, "?agents=muse");
    const res = await handleConnect(
      new Request(`${base}/api/connect/callback?code=good-code&state=${encodeURIComponent(state)}`, { headers: { cookie: other.cookie } }),
      d,
    );
    expect(res.status).toBe(400);
  });

  it("rejects a forged state", async () => {
    const { d } = deps();
    const { cookie } = await start(d, "?agents=muse");
    const res = await handleConnect(new Request(`${base}/api/connect/callback?code=good-code&state=st1_forged`, { headers: { cookie } }), d);
    expect(res.status).toBe(400);
  });

  it("escapes what Google sends back in errors", async () => {
    const { d } = deps();
    const res = await handleConnect(new Request(`${base}/api/connect/callback?error=<script>x</script>`), d);
    expect(await res.text()).not.toContain("<script>x");
  });
});

async function signIn(d: ConnectDeps, path: string) {
  const res = await handleConnect(new Request(`${base}${path}`), d);
  expect(res.status).toBe(302);
  const state = new URL(res.headers.get("location")!).searchParams.get("state")!;
  const cookie = res.headers.get("set-cookie")!.split(";")[0];
  return handleConnect(new Request(`${base}/api/connect/callback?code=good-code&state=${encodeURIComponent(state)}`, { headers: { cookie } }), d);
}

describe("shared spaces in the browser", () => {
  it("creates a space, invites by email, and lets the invitee join through the Picker", async () => {
    const google = new FakeGoogle();
    const jeff = deps(google, "rt-jeff");
    const alex = deps(google, "rt-alex");

    expect(await (await handleConnect(new Request(`${base}/api/connect/space`), jeff.d)).text()).toContain("Create a shared space");
    const bad = await handleConnect(new Request(`${base}/api/connect?action=create-space&space=Home&name=Jeff&invite=${encodeURIComponent("alex@example.com, bad")}`), jeff.d);
    expect(bad.status).toBe(400); // a bad address is refused before sign-in
    const made = await signIn(jeff.d, `/api/connect?action=create-space&space=Home&name=Jeff&invite=alex@example.com`);
    const page = await made.text();
    expect(made.status).toBe(200);
    expect(page).toContain("Home is ready");
    expect(page).toContain("Set up your assistants"); // Jeff had no Satchel yet, so one was made
    expect(google.shared).toHaveLength(1);
    expect(google.shared[0]).toMatchObject({ email: "alex@example.com" });
    const spaceId = google.shared[0].id;
    expect(google.shared[0].message).toContain(`/api/connect/join?space=${spaceId}`);

    // Alex opens the invite link: asked for a name, then signs in, then sees the Picker.
    expect(await (await handleConnect(new Request(`${base}/api/connect/join?space=${spaceId}`), alex.d)).text()).toContain("Your name");
    const picker = await (await signIn(alex.d, `/api/connect/join?space=${spaceId}&name=Alex`)).text();
    expect(picker).toContain("google.picker");
    expect(picker).toContain('"apiKey":"picker-key"');
    const ticket = /name="ticket" value="([^"]+)"/.exec(picker)![1];

    const post = (fileId: string) =>
      handleConnect(new Request(`${base}/api/connect/join`, { method: "POST", body: new URLSearchParams({ ticket, fileId }) }), alex.d);
    expect((await post("some-other-sheet-id")).status).toBe(400);
    const joined = await post(spaceId);
    expect(joined.status).toBe(200);
    expect(await joined.text()).toContain("Members: Jeff, Alex");

    const space = new Satchel(new SheetsAdapter(google.sheets.get(spaceId)!.client));
    expect((await space.manifest()).members?.map((m) => [m.name, m.role])).toEqual([["Jeff", "owner"], ["Alex", "editor"]]);
    const alexPrivate = [...google.sheets.entries()].find(([id, s]) => s.kind === "private" && id.endsWith("rt-alex"))![0];
    const link = (await new Satchel(new SheetsAdapter(google.sheets.get(alexPrivate)!.client)).manifest()).spaces![0];
    expect(link.name).toBe("Home");
    expect(link.target).not.toContain("rt-alex"); // sealed
  });

  it("refuses a forged join ticket", async () => {
    const { d } = deps();
    const res = await handleConnect(
      new Request(`${base}/api/connect/join`, { method: "POST", body: new URLSearchParams({ ticket: "jt1_forged", fileId: "x" }) }),
      d,
    );
    expect(res.status).toBe(400);
  });

  it("shows a paste-invite-link form when /api/connect/join is opened without ?space=", async () => {
    const { d } = deps();
    const res = await handleConnect(new Request(`${base}/api/connect/join`), d);
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain("Join a shared space");
    expect(body).toContain('name="space"');
  });

  it("reuses existing session on create-space, resolves conflicts inline, and undoes recent writes", async () => {
    const { d, sheet } = deps();
    const { session } = await connect(d, "?agents=muse");

    // Create a shared space while already signed in — no OAuth redirect!
    const made = await handleConnect(
      new Request(`${base}/api/connect?action=create-space&space=Trip&name=Jeff&role=reader`, { headers: { cookie: session } }),
      d,
    );
    expect(made.status).toBe(200);
    expect(await made.text()).toContain("Trip is ready");

    // Trigger a conflict & an update, then resolve conflict and undo from /api/connect/manage.
    const satchel = new Satchel(new SheetsAdapter(sheet()!));
    const created = await satchel.write({ type: "preference", title: "Window seat" }, { agent: "muse" });
    if (created.status !== "written") throw new Error("expected written");
    await satchel.write({ id: created.record.id, type: "preference", title: "Aisle seat" }, { agent: USER, ifVersion: 1 });
    await satchel.write({ id: created.record.id, type: "preference", title: "Middle seat" }, { agent: "muse", ifVersion: 1 });
    expect(await satchel.conflicts()).toHaveLength(1);

    const resolve = await act(d, session, { action: "resolve-conflict", recordId: created.record.id, choice: "proposed" });
    expect(resolve.status).toBe(303);
    expect((await satchel.storage.get(created.record.id))?.title).toBe("Middle seat");
    expect(await satchel.conflicts()).toHaveLength(0);

    const undone = await act(d, session, { action: "undo-event", recordId: created.record.id, version: "3" });
    expect(undone.status).toBe(303);
    expect((await satchel.storage.get(created.record.id))?.title).toBe("Aisle seat");
  });

  it("shows superseded and forgotten records and restores one", async () => {
    const { d, sheet } = deps();
    const { session } = await connect(d, "?agents=muse");
    const satchel = new Satchel(new SheetsAdapter(sheet()!));
    const created = await satchel.write({ type: "preference", title: "Window seat", body: "Always" }, { agent: USER });
    if (created.status !== "written") throw new Error("expected written");
    await satchel.forget({ ids: [created.record.id] }, { agent: USER, confirm: true });
    expect((await satchel.list(USER)).map((r) => r.title)).not.toContain("Window seat");

    const page = await (await handleConnect(new Request(`${base}/api/connect/manage`, { headers: { cookie: session } }), d)).text();
    expect(page).toContain("No longer current");
    expect(page).toContain("Window seat");
    expect(page).toContain("Forgotten");
    expect(page).toContain("Always");

    const restored = await act(d, session, { action: "restore", recordId: created.record.id, version: "2" });
    expect(restored.status).toBe(303);
    expect(await satchel.get(USER, created.record.id)).toMatchObject({ title: "Window seat", body: "Always" });
    expect(await satchel.list(USER, undefined, { include: "retired" })).toEqual([]);
  });

  it("confirms and dismisses captured suggestions in bulk", async () => {
    const { d, sheet } = deps();
    const { session } = await connect(d, "?agent=muse");
    const satchel = new Satchel(new SheetsAdapter(sheet()!));
    const manage = () => handleConnect(new Request(`${base}/api/connect/manage`, { headers: { cookie: session } }), d).then((res) => res.text());

    const noted = await act(d, session, { action: "note", agent: "muse", text: "Remember that I prefer aisle seats." });
    expect(noted.status).toBe(303);
    expect(noted.headers.get("location")).toContain("suggestion");
    let page = await manage();
    expect(page).toContain("Suggestions to review");
    expect(page).toContain("Prefers aisle seats");
    expect(page).toContain("From the conversation:");
    const [id] = [...page.matchAll(/name="ids" value="([^"]+)"/g)].map((match) => match[1]);
    expect(id).toBeTruthy();

    const confirmed = await handleConnect(
      new Request(`${base}/api/connect/manage`, {
        method: "POST",
        headers: { cookie: session, origin: base },
        body: new URLSearchParams([
          ["action", "review-suggestions"],
          ["decision", "confirm"],
          ["ids", id],
        ]),
      }),
      d,
    );
    expect(confirmed.status).toBe(303);
    expect((await satchel.storage.get(id))?.status).toBe("confirmed");
    expect(await manage()).not.toContain("Suggestions to review");

    await act(d, session, { action: "note", agent: "muse", text: "I like jazz." });
    page = await manage();
    const [jazz] = [...page.matchAll(/name="ids" value="([^"]+)"/g)].map((match) => match[1]);
    const dismissed = await handleConnect(
      new Request(`${base}/api/connect/manage`, {
        method: "POST",
        headers: { cookie: session, origin: base },
        body: new URLSearchParams([
          ["action", "review-suggestions"],
          ["decision", "dismiss"],
          ["ids", jazz],
          ["ids", id],
        ]),
      }),
      d,
    );
    expect(dismissed.status).toBe(303);
    expect(await satchel.storage.get(jazz)).toBeNull();
    expect((await satchel.storage.get(id))?.status).toBe("confirmed");
  });

  it("connects directly to Postgres and GitHub repos without Google sign-in", async () => {
    const pgMem = new MemoryAdapter();
    const ghClient = new FakeGitHubClient();
    const { d } = deps();
    d.google = async () => {
      throw new Error("Google OAuth must not be called");
    };
    d.googleFromRefresh = async () => {
      throw new Error("Google refresh must not be called");
    };
    d.postgres = () => ({ adapter: pgMem, query: async () => undefined, close: async () => undefined });
    d.github = () => new GitHubAdapter(ghClient);

    const pgRes = await handleConnect(
      new Request(`${base}/api/connect`, {
        method: "POST",
        headers: { origin: base },
        body: new URLSearchParams({
          backend: "postgres",
          url: "postgres://user:pass@db.example.com:5432/satchel?sslmode=require",
          schema: "satchel",
          agent: "claude",
        }),
      }),
      d,
    );
    const pgLand = await landOnManage(d, pgRes);
    expect(pgLand.page).toContain("db.example.com");
    const pgCred = openCredential(keysIn(pgLand.page)[0], key);
    expect(pgCred.storage).toEqual({
      kind: "postgres",
      url: "postgres://user:pass@db.example.com:5432/satchel?sslmode=require",
      schema: "satchel",
    });

    const ghRes = await handleConnect(
      new Request(`${base}/api/connect`, {
        method: "POST",
        headers: { origin: base },
        body: new URLSearchParams({
          backend: "github",
          repo: "jeffch4n/my-satchel",
          token: "github_pat_secret123",
          branch: "main",
          agent: "muse",
        }),
      }),
      d,
    );
    const ghLand = await landOnManage(d, ghRes);
    expect(ghLand.page).toContain("jeffch4n/my-satchel");
    const ghCred = openCredential(keysIn(ghLand.page)[0], key);
    expect(ghCred.storage).toEqual({
      kind: "github",
      owner: "jeffch4n",
      repo: "my-satchel",
      token: "github_pat_secret123",
      branch: "main",
    });
  });

  it("saves preferences and memories inline via quick-add on /api/connect/manage", async () => {
    const { d, sheet } = deps();
    const { session } = await connect(d, "?agents=muse");
    const satchel = new Satchel(new SheetsAdapter(sheet()!));

    const prefRes = await act(d, session, { action: "quick-add", kind: "preference", text: "Prefer window seats" });
    expect(prefRes.status).toBe(303);
    expect(prefRes.headers.get("location")).toContain("#context");

    const memRes = await act(d, session, { action: "quick-add", kind: "memory", text: "Flying to Tokyo in May" });
    expect(memRes.status).toBe(303);

    const prefs = await satchel.list(USER, "preference");
    expect(prefs).toHaveLength(1);
    expect(prefs[0]).toMatchObject({ title: "Prefer window seats", status: "confirmed", source: { agent: USER } });

    const mems = await satchel.list(USER, "memory");
    expect(mems).toHaveLength(1);
    expect(mems[0]).toMatchObject({ title: "Flying to Tokyo in May", source: { agent: USER } });

    const page = await (await handleConnect(new Request(`${base}/api/connect/manage`, { headers: { cookie: session } }), d)).text();
    expect(page).toContain("Prefer window seats");
    expect(page).toContain("Flying to Tokyo in May");
    expect(page).toContain('data-tab="context"');
    expect(page).toContain('data-reveal="');

    // Empty text returns a notice without creating a record
    const emptyRes = await act(d, session, { action: "quick-add", kind: "preference", text: "   " });
    expect(emptyRes.status).toBe(303);
    expect(emptyRes.headers.get("location")).toContain("notice=");
    expect(await satchel.list(USER, "preference")).toHaveLength(1);
  });

  it("creates and joins a GitHub Repo shared space without Google sign-in", async () => {
    const repos = new Map<string, FakeGitHubClient>();
    const repoOf = (key: string) => {
      let c = repos.get(key);
      if (!c) repos.set(key, (c = new FakeGitHubClient()));
      return c;
    };
    const { d } = deps();
    d.google = async () => {
      throw new Error("Google OAuth must not be called");
    };
    d.googleFromRefresh = async () => {
      throw new Error("Google refresh must not be called");
    };
    d.github = (t) => new GitHubAdapter(repoOf(`${t.owner}/${t.repo}`));

    // Jeff connects his private GitHub Satchel
    const jeffStart = await handleConnect(
      new Request(`${base}/api/connect`, {
        method: "POST",
        headers: { origin: base },
        body: new URLSearchParams({ backend: "github", repo: "jeff/private", token: "pat-j", agent: "muse" }),
      }),
      d,
    );
    const { session: jeffSession } = await landOnManage(d, jeffStart);

    // /api/connect/space shows all 3 storage options
    const spaceUi = await (await handleConnect(new Request(`${base}/api/connect/space`, { headers: { cookie: jeffSession } }), d)).text();
    expect(spaceUi).toContain("Google Sheets");
    expect(spaceUi).toContain("Postgres");
    expect(spaceUi).toContain("GitHub Repo");

    // Jeff creates a GitHub shared space
    const created = await handleConnect(
      new Request(`${base}/api/connect/space`, {
        method: "POST",
        headers: { cookie: jeffSession, origin: base },
        body: new URLSearchParams({ backend: "github", space: "Home", name: "Jeff", repo: "jeff/home-space", token: "pat-j" }),
      }),
      d,
    );
    expect(created.status).toBe(200);
    expect(await created.text()).toContain("Home is ready");

    // Alex connects her private GitHub Satchel and joins jeff/home-space
    const alexStart = await handleConnect(
      new Request(`${base}/api/connect`, {
        method: "POST",
        headers: { origin: base },
        body: new URLSearchParams({ backend: "github", repo: "alex/private", token: "pat-a", agent: "claude" }),
      }),
      d,
    );
    const { session: alexSession } = await landOnManage(d, alexStart);
    const joined = await handleConnect(
      new Request(`${base}/api/connect/join`, {
        method: "POST",
        headers: { cookie: alexSession, origin: base },
        body: new URLSearchParams({ backend: "github", name: "Alex", repo: "jeff/home-space", token: "pat-a" }),
      }),
      d,
    );
    expect(joined.status).toBe(200);
    expect(await joined.text()).toContain("Members: Jeff, Alex");

    // Manage page renders the GitHub storage badge on the Shared Space card
    const manageHtml = await (await handleConnect(new Request(`${base}/api/connect/manage`, { headers: { cookie: alexSession } }), d)).text();
    expect(manageHtml).toContain("Home");
    expect(manageHtml).toContain(">GitHub<");
  });
});
