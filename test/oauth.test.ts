import { createHash, randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { FakeSheetsClient } from "../src/adapters/sheets.js";
import { SheetsAdapter } from "../src/adapters/sheets.js";
import { Satchel } from "../src/core/satchel.js";
import {
  handleConnect,
  handleMcpRequest,
  handleOAuth,
  openCredential,
  redactSecrets,
  sealCredential,
  type ConnectDeps,
  type GoogleSession,
  type HandlerDeps,
  type OAuthDeps,
} from "../src/index.js";

const base = "https://satchel.test";

/** Google Drive as a set of fake sheets, each tagged private or shared. */
class FakeGoogle {
  sheets = new Map<string, { client: FakeSheetsClient; kind: "private" | "shared" }>();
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
        const sheet = this.sheets.get(id);
        if (!sheet) throw new Error(`no sheet ${id}`);
        return new SheetsAdapter(sheet.client);
      },
      findPrivateSheet: async () =>
        [...this.sheets.entries()].find(([id, sheet]) => sheet.kind === "private" && id.endsWith(`-${refreshToken}`))?.[0] ?? null,
      share: async () => undefined,
    };
  }
}

function harness(account = "rt-secret-value") {
  const google = new FakeGoogle();
  const key = randomBytes(32);
  let lastRedirect = "";
  const connect: ConnectDeps = {
    key,
    baseUrl: base,
    googleAuthUrl: (state, redirectUri) =>
      `https://accounts.google.test/auth?state=${encodeURIComponent(state)}&redirect_uri=${encodeURIComponent(redirectUri)}`,
    google: async (code, redirectUri) => {
      if (code !== "good-code") throw new Error(`bad code ${code} token ${account}`);
      lastRedirect = redirectUri;
      return google.session(account);
    },
    googleFromRefresh: async (rt) => google.session(rt),
    picker: { apiKey: "picker-key", appId: "123" },
  };
  const openStorage: OAuthDeps["openStorage"] = async (target) => {
    if (target.kind !== "google-sheets") throw new Error("wrong storage");
    return { adapter: google.session(target.refreshToken).openSheet(target.spreadsheetId) };
  };
  const oauth: OAuthDeps = { ...connect, openStorage };
  const handler: HandlerDeps = { key, baseUrl: base, openStorage };
  return { google, key, connect, oauth, handler, account, redirectUri: () => lastRedirect };
}

function mergeCookies(prev: string, res: Response): string {
  const map = new Map<string, string>();
  for (const part of prev.split(/;\s*/).filter(Boolean)) {
    const i = part.indexOf("=");
    if (i > 0) map.set(part.slice(0, i), part.slice(i + 1));
  }
  for (const raw of res.headers.getSetCookie()) {
    const pair = raw.split(";")[0] ?? "";
    const i = pair.indexOf("=");
    if (i > 0) map.set(pair.slice(0, i), pair.slice(i + 1));
  }
  return [...map].map(([k, v]) => `${k}=${v}`).join("; ");
}

const verifier = () => randomBytes(32).toString("base64url");
const challengeFor = (value: string) => createHash("sha256").update(value).digest("base64url");

async function register(deps: OAuthDeps, body: Record<string, unknown>) {
  const res = await handleOAuth(
    new Request(`${base}/api/oauth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    deps,
  );
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

/** Walk a client from discovery through Google sign-in to an authorization code. */
async function signIn(h: ReturnType<typeof harness>, opts: { name?: string; redirect?: string; resource?: string; state?: string } = {}) {
  const redirectUri = opts.redirect ?? "http://127.0.0.1:8765/callback";
  const codeVerifier = verifier();
  const registered = await register(h.oauth, {
    client_name: opts.name ?? "Cursor",
    redirect_uris: [redirectUri],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  });
  expect(registered.status).toBe(201);
  const clientId = registered.body.client_id as string;
  const params = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    code_challenge: challengeFor(codeVerifier),
    code_challenge_method: "S256",
    scope: "satchel",
    state: opts.state ?? "client-state",
  });
  if (opts.resource !== "") params.set("resource", opts.resource ?? `${base}/api/mcp`);
  const consent = await handleOAuth(new Request(`${base}/api/oauth/authorize?${params}`), h.oauth);
  const cookies = mergeCookies("", consent);
  const allowed = await handleOAuth(
    new Request(`${base}/api/oauth/authorize`, {
      method: "POST",
      headers: { cookie: cookies, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ action: "allow" }),
    }),
    h.oauth,
  );
  const google = new URL(allowed.headers.get("location") ?? "http://missing");
  const back = await handleOAuth(
    new Request(`${base}/api/oauth/callback?code=good-code&state=${encodeURIComponent(google.searchParams.get("state") ?? "")}`, {
      headers: { cookie: mergeCookies(cookies, allowed) },
    }),
    h.oauth,
  );
  const landed = new URL(back.headers.get("location") ?? "http://missing");
  return { clientId, codeVerifier, redirectUri, consent, allowed, back, landed, code: landed.searchParams.get("code") ?? "" };
}

async function exchange(h: ReturnType<typeof harness>, code: string, verifierValue: string, clientId: string, redirectUri: string) {
  const res = await handleOAuth(
    new Request(`${base}/api/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
        client_id: clientId,
        code_verifier: verifierValue,
        resource: `${base}/api/mcp`,
      }),
    }),
    h.oauth,
  );
  return { status: res.status, body: (await res.json()) as Record<string, string | number> };
}

async function refresh(h: ReturnType<typeof harness>, refreshToken: string, clientId: string) {
  const res = await handleOAuth(
    new Request(`${base}/api/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: clientId }),
    }),
    h.oauth,
  );
  return { status: res.status, body: (await res.json()) as Record<string, string | number> };
}

async function mcp(h: ReturnType<typeof harness>, token: string, method = "tools/list") {
  return handleMcpRequest(
    new Request(`${base}/api/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: method === "tools/call" ? { name: "satchel_list", arguments: {} } : {} }),
    }),
    h.handler,
  );
}

describe("MCP OAuth discovery", () => {
  it("answers a missing token with the protected-resource challenge and no error code", async () => {
    const h = harness();
    const res = await handleMcpRequest(
      new Request(`${base}/api/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: "{}",
      }),
      h.handler,
    );
    expect(res.status).toBe(401);
    const www = res.headers.get("www-authenticate") ?? "";
    expect(www).toContain(`resource_metadata="${base}/.well-known/oauth-protected-resource/api/mcp"`);
    expect(www).toContain('scope="satchel"');
    expect(www).not.toContain("error=");
    expect(res.headers.get("access-control-expose-headers")).toContain("www-authenticate");
  });

  it("serves protected-resource and authorization-server metadata, including the OpenID alias", async () => {
    const h = harness();
    const resource = (await (await handleOAuth(new Request(`${base}/.well-known/oauth-protected-resource/api/mcp`), h.oauth)).json()) as {
      resource: string;
      authorization_servers: string[];
      scopes_supported: string[];
    };
    expect(resource.resource).toBe(`${base}/api/mcp`);
    expect(resource.authorization_servers).toEqual([base]);
    expect(resource.scopes_supported).toEqual(["satchel"]);

    const meta = (await (await handleOAuth(new Request(`${base}/.well-known/oauth-authorization-server`), h.oauth)).json()) as Record<string, unknown>;
    expect(meta.issuer).toBe(base);
    expect(meta.authorization_endpoint).toBe(`${base}/api/oauth/authorize`);
    expect(meta.token_endpoint).toBe(`${base}/api/oauth/token`);
    expect(meta.registration_endpoint).toBe(`${base}/api/oauth/register`);
    expect(meta.code_challenge_methods_supported).toEqual(["S256"]);
    expect(meta.grant_types_supported).toEqual(["authorization_code", "refresh_token"]);
    expect(meta.response_types_supported).toEqual(["code"]);
    expect(meta.token_endpoint_auth_methods_supported).toContain("none");
    // Clients that try OpenID discovery get the same server, with PKCE advertised.
    const oidc = (await (await handleOAuth(new Request(`${base}/.well-known/openid-configuration`), h.oauth)).json()) as Record<string, unknown>;
    expect(oidc.authorization_endpoint).toBe(meta.authorization_endpoint);
    expect(oidc.code_challenge_methods_supported).toEqual(["S256"]);
  });

  it("rejects redirect URIs that are not https, loopback, or a private-use scheme", async () => {
    const h = harness();
    const bad = await register(h.oauth, { client_name: "Nope", redirect_uris: ["javascript:alert(1)"] });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toBe("invalid_redirect_uri");
    const remoteHttp = await register(h.oauth, { redirect_uris: ["http://evil.example/cb"] });
    expect(remoteHttp.status).toBe(400);
    const ok = await register(h.oauth, {
      client_name: "Desktop",
      redirect_uris: ["https://claude.ai/api/mcp/auth_callback", "http://127.0.0.1:9/cb", "cursor://anysphere.cursor-mcp/oauth/callback"],
    });
    expect(ok.status).toBe(201);
    expect(ok.body.token_endpoint_auth_method).toBe("none");
    expect(String(ok.body.client_id)).toMatch(/^satd1_/);
    expect(String(ok.body.client_id)).not.toContain("Desktop");
  });
});

describe("MCP OAuth sign-in", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("connects a client with PKCE, maps it to a grant, and keeps pasted keys working", async () => {
    const h = harness();
    const flow = await signIn(h, { name: "Cursor", state: "abc 123" });
    expect(flow.consent.status).toBe(200);
    const consentHtml = await flow.consent.text();
    expect(consentHtml).toContain("Connect Cursor");
    expect(consentHtml).toContain("Continue with Google");
    expect(consentHtml).not.toContain(flow.clientId);
    expect(flow.allowed.status).toBe(302);
    expect(new URL(flow.allowed.headers.get("location")!).host).toBe("accounts.google.test");
    expect(h.redirectUri()).toBe(`${base}/api/oauth/callback`);
    expect(flow.back.status).toBe(302);
    expect(flow.landed.origin).toBe("http://127.0.0.1:8765");
    expect(flow.landed.searchParams.get("state")).toBe("abc 123");
    expect(flow.code.startsWith("satc1_")).toBe(true);
    expect(flow.code).not.toContain(h.account);

    const tokens = await exchange(h, flow.code, flow.codeVerifier, flow.clientId, flow.redirectUri);
    expect(tokens.status).toBe(200);
    expect(tokens.body.token_type).toBe("Bearer");
    expect(tokens.body.expires_in).toBe(3600);
    expect(tokens.body.scope).toBe("satchel");
    const access = String(tokens.body.access_token);
    const refreshToken = String(tokens.body.refresh_token);
    expect(access.startsWith("sat1_")).toBe(true);
    expect(refreshToken.startsWith("satr1_")).toBe(true);
    expect(access).not.toContain(h.account);
    expect(refreshToken).not.toContain(h.account);

    const cred = openCredential(access, h.key);
    expect(cred.agent).toBe("cursor");
    expect(cred.aud).toBe(`${base}/api/mcp`);
    expect(cred.storage).toMatchObject({ kind: "google-sheets", refreshToken: h.account });
    expect(cred.exp).toBeGreaterThan(Math.floor(Date.now() / 1000));

    const transport = new StreamableHTTPClientTransport(new URL(`${base}/api/mcp`), {
      fetch: (input, init) => handleMcpRequest(new Request(input, init), h.handler),
      requestInit: { headers: { authorization: `Bearer ${access}` } },
    });
    const client = new Client({ name: "cursor", version: "1.0.0" });
    await client.connect(transport);
    const wrote = await client.callTool({ name: "satchel_write", arguments: { type: "preference", title: "Aisle seat" } });
    expect(JSON.parse((wrote.content as { text: string }[])[0].text).record.source.agent).toBe("cursor");

    // A pasted key for the same grant is the same credential shape and still works.
    const sheetId = cred.storage.kind === "google-sheets" ? cred.storage.spreadsheetId : "";
    const pasted = sealCredential(
      { v: 1, agent: "cursor", kid: cred.kid, storage: cred.storage, iat: "2026-12-05T00:00:00Z" },
      h.key,
    );
    expect((await mcp(h, pasted, "tools/call")).status).toBe(200);

    const adapter = h.google.session(h.account).openSheet(sheetId);
    const grant = (await adapter.getManifest())?.grants.find((g) => g.agent === "cursor");
    expect(grant?.label).toBe("Cursor");
    expect(grant?.oauthRefreshId).toBeTruthy();
    expect(grant?.read).toEqual(expect.arrayContaining(["preference", "memory", "thread", "message"]));

    const start = await handleConnect(new Request(`${base}/api/connect?action=manage`), h.connect);
    const cookie = start.headers.get("set-cookie")!.split(";")[0]!;
    const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
    const cb = await handleConnect(
      new Request(`${base}/api/connect/callback?code=good-code&state=${encodeURIComponent(state)}`, { headers: { cookie } }),
      h.connect,
    );
    const session = cb.headers.getSetCookie().find((c) => c.startsWith("satchel_session="))!.split(";")[0]!;
    const page = await (await handleConnect(new Request(`${base}${cb.headers.get("location")}`, { headers: { cookie: session } }), h.connect)).text();
    expect(page).toContain("Cursor");
    expect(page).toContain("Signed in");
    expect(page).toContain(`${base}/api/mcp`);
    const shown = [...page.matchAll(/sat1_[A-Za-z0-9_-]+/g)].map((m) => m[0]);
    expect(shown.some((token) => openCredential(token, h.key).agent === "cursor")).toBe(true);

    await new Satchel(adapter).grant({ ...grant!, tokenId: "replaced-kid" });
    expect((await mcp(h, access, "tools/call")).status).toBe(401);
    expect((await mcp(h, pasted, "tools/call")).status).toBe(401);
    const retired = await refresh(h, refreshToken, flow.clientId);
    expect(retired.status).toBe(400);
    expect(retired.body.error).toBe("invalid_grant");
  });

  it("rotates refresh tokens and retires the family when an old one is reused", async () => {
    const h = harness();
    const flow = await signIn(h);
    const first = await exchange(h, flow.code, flow.codeVerifier, flow.clientId, flow.redirectUri);
    const second = await refresh(h, String(first.body.refresh_token), flow.clientId);
    expect(second.status).toBe(200);
    expect(second.body.refresh_token).not.toBe(first.body.refresh_token);
    expect((await mcp(h, String(first.body.access_token), "tools/call")).status).toBe(200);

    const reused = await refresh(h, String(first.body.refresh_token), flow.clientId);
    expect(reused.status).toBe(400);
    expect(reused.body.error).toBe("invalid_grant");
    const family = await refresh(h, String(second.body.refresh_token), flow.clientId);
    expect(family.status).toBe(400);
    expect(family.body.error).toBe("invalid_grant");
  });

  it("refuses a bad PKCE verifier, a swapped redirect, and an unregistered redirect", async () => {
    const h = harness();
    const flow = await signIn(h, { redirect: "https://claude.ai/api/mcp/auth_callback" });
    const badVerifier = await exchange(h, flow.code, verifier(), flow.clientId, flow.redirectUri);
    expect(badVerifier.status).toBe(400);
    expect(badVerifier.body.error).toBe("invalid_grant");
    expect(badVerifier.body.error_description).toContain("PKCE");

    const swapped = await exchange(h, flow.code, flow.codeVerifier, flow.clientId, "https://evil.example/cb");
    expect(swapped.status).toBe(400);

    const attack = new URLSearchParams({
      response_type: "code",
      client_id: flow.clientId,
      redirect_uri: "https://evil.example/phish",
      code_challenge: challengeFor(verifier()),
      code_challenge_method: "S256",
    });
    const refused = await handleOAuth(new Request(`${base}/api/oauth/authorize?${attack}`), h.oauth);
    expect(refused.status).toBe(400);
    expect(refused.headers.get("location")).toBeNull();
    expect(await refused.text()).toContain("isn't registered");
  });

  it("sends the user back with access_denied when they cancel", async () => {
    const h = harness();
    const redirectUri = "http://localhost:9876/callback";
    const registered = await register(h.oauth, { client_name: "Claude", redirect_uris: [redirectUri] });
    const params = new URLSearchParams({
      response_type: "code",
      client_id: String(registered.body.client_id),
      redirect_uri: redirectUri,
      code_challenge: challengeFor(verifier()),
      code_challenge_method: "S256",
      state: "stay",
    });
    const consent = await handleOAuth(new Request(`${base}/api/oauth/authorize?${params}`), h.oauth);
    const cookies = mergeCookies("", consent);
    const denied = await handleOAuth(
      new Request(`${base}/api/oauth/authorize`, {
        method: "POST",
        headers: { cookie: cookies, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ action: "deny" }),
      }),
      h.oauth,
    );
    const back = new URL(denied.headers.get("location")!);
    expect(back.searchParams.get("error")).toBe("access_denied");
    expect(back.searchParams.get("state")).toBe("stay");
    expect(back.searchParams.get("code")).toBeNull();
  });

  it("expires authorization codes and access tokens, and rejects a token for another resource", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-05T12:00:00Z"));
    const h = harness();
    const flow = await signIn(h);
    vi.setSystemTime(new Date("2026-12-05T12:04:00Z"));
    const late = await exchange(h, flow.code, flow.codeVerifier, flow.clientId, flow.redirectUri);
    expect(late.status).toBe(400);
    expect(late.body.error).toBe("invalid_grant");
    vi.useRealTimers();

    const expired = sealCredential(
      {
        v: 1,
        agent: "cursor",
        storage: { kind: "google-sheets", spreadsheetId: "sheet", refreshToken: h.account },
        iat: "2026-12-05T00:00:00Z",
        exp: 1,
        aud: `${base}/api/mcp`,
      },
      h.key,
    );
    const expiredRes = await mcp(h, expired);
    expect(expiredRes.status).toBe(401);
    expect(expiredRes.headers.get("www-authenticate")).toContain('error="invalid_token"');

    const foreign = sealCredential(
      {
        v: 1,
        agent: "cursor",
        storage: { kind: "google-sheets", spreadsheetId: "sheet", refreshToken: h.account },
        iat: "2026-12-05T00:00:00Z",
        aud: "https://evil.example/api/mcp",
      },
      h.key,
    );
    expect((await mcp(h, foreign)).status).toBe(401);
    // A pasted key has no exp and no aud, so the new checks leave it alone.
    const pasted = sealCredential(
      { v: 1, agent: "grok", storage: { kind: "google-sheets", spreadsheetId: "missing", refreshToken: "x" }, iat: "2026-12-05T00:00:00Z" },
      h.key,
    );
    const opened = vi.fn(async () => ({ adapter: new SheetsAdapter(new FakeSheetsClient()) }));
    const res = await handleMcpRequest(
      new Request(`${base}/api/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${pasted}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } } }),
      }),
      { ...h.handler, openStorage: opened },
    );
    expect(res.status).not.toBe(401);
    expect(opened).toHaveBeenCalled();
  });

  it("requires a confidential client's secret and does not log tokens when sign-in fails", async () => {
    const h = harness();
    const registered = await register(h.oauth, {
      client_name: "Secret app",
      redirect_uris: ["https://app.example/cb"],
      token_endpoint_auth_method: "client_secret_post",
    });
    expect(registered.status).toBe(201);
    const secret = String(registered.body.client_secret);
    expect(secret.startsWith("sats1_")).toBe(true);
    expect(String(registered.body.client_id)).not.toContain(secret);

    const missing = await handleOAuth(
      new Request(`${base}/api/oauth/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: "satc1_nope",
          client_id: String(registered.body.client_id),
          redirect_uri: "https://app.example/cb",
          code_verifier: verifier(),
        }),
      }),
      h.oauth,
    );
    expect(missing.status).toBe(401);
    expect(((await missing.json()) as { error: string }).error).toBe("invalid_client");

    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const boom: OAuthDeps = {
      ...h.oauth,
      openStorage: async () => {
        throw new Error(`postgres://user:${h.account} satr1_${"a".repeat(20)}`);
      },
    };
    const flow = await signIn(h);
    const res = await handleOAuth(
      new Request(`${base}/api/oauth/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: flow.code,
          redirect_uri: flow.redirectUri,
          client_id: flow.clientId,
          code_verifier: flow.codeVerifier,
        }),
      }),
      boom,
    );
    expect(res.status).toBe(500);
    const logged = spy.mock.calls.flat().join(" ");
    expect(logged).not.toContain(h.account);
    expect(logged).not.toContain("satr1_");
    expect(logged).not.toContain("postgres://");
    expect(redactSecrets(`satc1_${"b".repeat(16)} sats1_${"c".repeat(16)} sato1_abc`)).toBe("satc1_[redacted] sats1_[redacted] sato1_[redacted]");
  });
});
