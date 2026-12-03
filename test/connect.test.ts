import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  FakeSheetsClient,
  handleConnect,
  openCredential,
  Satchel,
  SheetsAdapter,
  USER,
  type ConnectDeps,
} from "../src/index.js";

const key = randomBytes(32);
const base = "https://satchel.test";

function deps() {
  const sheet = new FakeSheetsClient();
  let lastRedirect = "";
  const d: ConnectDeps = {
    key,
    baseUrl: base,
    googleAuthUrl: (state, redirectUri) => `https://accounts.google.test/auth?state=${encodeURIComponent(state)}&redirect_uri=${encodeURIComponent(redirectUri)}`,
    finishGoogle: async (code, redirectUri) => {
      if (code !== "good-code") throw new Error("bad code");
      lastRedirect = redirectUri;
      return { spreadsheetId: "sheet-123", refreshToken: "refresh-xyz", adapter: new SheetsAdapter(sheet) };
    },
  };
  return { d, sheet, redirect: () => lastRedirect };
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
    const { d, sheet, redirect } = deps();
    const { state, cookie } = await start(d, "?agents=grok,muse");
    const res = await handleConnect(
      new Request(`${base}/api/connect/callback?code=good-code&state=${encodeURIComponent(state)}`, { headers: { cookie } }),
      d,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(redirect()).toBe(`${base}/api/connect/callback`);
    const page = await res.text();
    expect(page).toContain("docs.google.com/spreadsheets/d/sheet-123");

    const tokens = [...page.matchAll(/<code class="secret">(sat1_[A-Za-z0-9_-]+)<\/code>/g)].map((m) => m[1]);
    expect(tokens).toHaveLength(2);
    const creds = tokens.map((t) => openCredential(t, key));
    expect(creds.map((c) => c.agent)).toEqual(["grok", "muse"]);
    expect(creds[0].storage).toEqual({ kind: "google-sheets", spreadsheetId: "sheet-123", refreshToken: "refresh-xyz" });

    const satchel = new Satchel(new SheetsAdapter(sheet));
    expect((await satchel.list("muse")).map((r) => r.title)).toEqual(["Try Satchel"]);
    expect((await satchel.storage.getManifest())?.grants.map((g) => g.agent)).toEqual(["grok", "muse"]);
    expect((await satchel.list(USER))).toHaveLength(1);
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
