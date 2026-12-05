import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { FakeSheetsClient, openCredential, Satchel, SheetsAdapter, USER } from "@jeffch4n/satchel-sdk";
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

describe("browser sign-in", () => {
  it("sends the user to Google with a sealed state and a bound cookie", async () => {
    const { d } = deps();
    const { res, state, cookie, location } = await start(d, "?agents=grok,Muse,bad name!");
    expect(res.status).toBe(302);
    expect(location.searchParams.get("redirect_uri")).toBe(`${base}/api/connect/callback`);
    expect(state.startsWith("st1_")).toBe(true);
    expect(cookie).toMatch(/^satchel_oauth=.+/);
    expect(res.headers.get("set-cookie")).toContain("HttpOnly");
  });

  it("creates the sheet, grants agents and shows a working connector for each", async () => {
    const { d, sheet: firstSheet, redirect } = deps();
    const { state, cookie } = await start(d, "?agents=grok,muse");
    const res = await handleConnect(
      new Request(`${base}/api/connect/callback?code=good-code&state=${encodeURIComponent(state)}`, { headers: { cookie } }),
      d,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(redirect()).toBe(`${base}/api/connect/callback`);
    const page = await res.text();
    expect(page).toContain("docs.google.com/spreadsheets/d/sheet-1-refresh-xyz");
    const sheet = firstSheet()!;

    const tokens = [...page.matchAll(/<code class="secret">(sat1_[A-Za-z0-9_-]+)<\/code>/g)].map((m) => m[1]);
    expect(tokens).toHaveLength(2);
    const creds = tokens.map((t) => openCredential(t, key));
    expect(creds.map((c) => c.agent)).toEqual(["grok", "muse"]);
    expect(creds[0].storage).toEqual({ kind: "google-sheets", spreadsheetId: "sheet-1-refresh-xyz", refreshToken: "refresh-xyz" });

    const satchel = new Satchel(new SheetsAdapter(sheet));
    expect((await satchel.list("muse")).map((r) => r.title)).toEqual(["Try Satchel"]);
    expect((await satchel.storage.getManifest())?.grants.map((g) => g.agent)).toEqual(["grok", "muse"]);
    expect((await satchel.list(USER))).toHaveLength(1);
  });

  it("signing in again reuses the sheet and adds the new agents", async () => {
    const { d, google, sheet } = deps();
    const first = await start(d, "?agents=grok,muse");
    await handleConnect(new Request(`${base}/api/connect/callback?code=good-code&state=${encodeURIComponent(first.state)}`, { headers: { cookie: first.cookie } }), d);
    const again = await start(d, "?agents=dots,muse");
    const res = await handleConnect(new Request(`${base}/api/connect/callback?code=good-code&state=${encodeURIComponent(again.state)}`, { headers: { cookie: again.cookie } }), d);
    const page = await res.text();
    expect(google.sheets.size).toBe(1);
    const tokens = [...page.matchAll(/<code class="secret">(sat1_[A-Za-z0-9_-]+)<\/code>/g)].map((m) => m[1]);
    expect(tokens.map((t) => openCredential(t, key).agent)).toEqual(["dots", "muse"]);
    const satchel = new Satchel(new SheetsAdapter(sheet()!));
    expect((await satchel.storage.getManifest())?.grants.map((g) => g.agent).sort()).toEqual(["dots", "grok", "muse"]);
    expect(await satchel.list(USER)).toHaveLength(1);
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
    const { state } = await start(d);
    const other = await start(d);
    const res = await handleConnect(
      new Request(`${base}/api/connect/callback?code=good-code&state=${encodeURIComponent(state)}`, { headers: { cookie: other.cookie } }),
      d,
    );
    expect(res.status).toBe(400);
  });

  it("rejects a forged state", async () => {
    const { d } = deps();
    const { cookie } = await start(d);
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
    expect(page).toContain("Connect your assistants"); // Jeff had no Satchel yet, so one was made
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
});
