import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { Satchel, USER } from "../core/satchel.js";
import { StorageBusyError } from "../adapters/sheets.js";
import {
  credentialProblem,
  openJson,
  sealCredential,
  sealJson,
  type KeyRing,
  type StorageTarget,
} from "./credentials.js";
import { connectAgents, connectDepsFromEnv, type ConnectDeps, type GoogleSession } from "./connect.js";
import { depsFromEnv, type HandlerDeps } from "./handler.js";
import { agentId, esc, page } from "./setup.js";

/**
 * OAuth 2.1 authorization server for the MCP endpoint, so Claude, Cursor and
 * ChatGPT can connect with the URL alone and a Google sign-in.
 *
 * This is hosted-app code, like `connect.ts`. It is not part of the engine.
 * The only thing the engine sees is a normal `sat1_` access token: an agent
 * name, a key id, and the user's own storage. Revoke and replace in the
 * manage hub therefore work unchanged.
 *
 * Nothing is stored on the server. A dynamic client registration, the
 * in-progress sign-in, and the authorization code are JSON sealed with
 * SATCHEL_SECRET. The one piece of OAuth state that has to change (which
 * refresh token is current) lives on the agent's grant, in the user's own
 * manifest. Public clients get a new refresh token on every use; presenting
 * an old one retires the whole refresh family, which is what OAuth 2.1
 * requires when a server can't remember used tokens any other way.
 *
 * Authorization codes are sealed, bound to PKCE S256, and expire in a few
 * minutes. A retry of the same code still exchanges (the client may not have
 * seen the first response) and rotates the refresh token.
 */

const CLIENT_PREFIX = "satd1_";
const TXN_PREFIX = "satt1_";
const GOOGLE_STATE_PREFIX = "sato1_";
const CODE_PREFIX = "satc1_";
const REFRESH_PREFIX = "satr1_";
const COOKIE = "satchel_mcp_auth";
const TXN_TTL_MS = 10 * 60 * 1000;
const CODE_TTL_MS = 3 * 60 * 1000;
const ACCESS_TTL_S = 60 * 60;
const SCOPE = "satchel";

const CORS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "authorization, content-type, accept",
  "access-control-max-age": "86400",
};

export interface OAuthDeps {
  key: KeyRing;
  /** Public base URL, no trailing slash. Must match the Google redirect URI. */
  baseUrl: string;
  googleAuthUrl: ConnectDeps["googleAuthUrl"];
  google: ConnectDeps["google"];
  googleFromRefresh: ConnectDeps["googleFromRefresh"];
  /** Opens the storage sealed inside an access or refresh token. */
  openStorage: HandlerDeps["openStorage"];
}

export function oauthDepsFromEnv(env: Record<string, string | undefined> = process.env): OAuthDeps {
  const connect = connectDepsFromEnv(env);
  const handler = depsFromEnv(env);
  return {
    key: connect.key,
    baseUrl: connect.baseUrl,
    googleAuthUrl: connect.googleAuthUrl,
    google: connect.google,
    googleFromRefresh: connect.googleFromRefresh,
    openStorage: handler.openStorage,
  };
}

interface DynamicClient {
  v: 1;
  name: string;
  redirectUris: string[];
  auth: "none" | "client_secret_basic" | "client_secret_post";
  /** Present only for confidential clients. A `sats1_` secret, so logs can redact it. */
  secret?: string;
  iat: number;
}

interface Txn {
  v: 1;
  nonce: string;
  exp: number;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  state?: string;
  scope: string;
  /** Canonical MCP resource this sign-in is for. */
  resource: string;
}

interface GoogleState {
  v: 1;
  nonce: string;
  exp: number;
}

interface AuthCode {
  v: 1;
  exp: number;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  scope: string;
  aud: string;
  agent: string;
  kid?: string;
  storage: StorageTarget;
}

interface RefreshSeal {
  v: 1;
  clientId: string;
  agent: string;
  kid?: string;
  storage: StorageTarget;
  scope: string;
  aud: string;
  refreshId: string;
  iat: string;
}

const NO_STORE = { "cache-control": "no-store", pragma: "no-cache", "referrer-policy": "no-referrer" };

function json(status: number, body: unknown, extra: Record<string, string> = {}): Response {
  const headers = new Headers({ "content-type": "application/json", ...NO_STORE, ...CORS, ...extra });
  return new Response(JSON.stringify(body), { status, headers });
}

const oauthError = (status: number, error: string, description: string) =>
  json(status, { error, error_description: description });

function html(body: string, status = 200, cookies: string[] = []): Response {
  const headers = new Headers({ "content-type": "text/html; charset=utf-8", ...NO_STORE });
  for (const c of cookies) headers.append("set-cookie", c);
  return new Response(page(body), { status, headers });
}

function redirect(location: string, cookies: string[] = []): Response {
  const headers = new Headers({ location, ...NO_STORE });
  for (const c of cookies) headers.append("set-cookie", c);
  return new Response(null, { status: 302, headers });
}

const cookieValue = (req: Request, name: string) =>
  req.headers.get("cookie")?.split(/;\s*/).find((c) => c.startsWith(`${name}=`))?.slice(name.length + 1);

const sameString = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

const cookieAttrs = "Path=/api/oauth; HttpOnly; Secure; SameSite=Lax";
const setTxnCookie = (value: string) => `${COOKIE}=${value}; ${cookieAttrs}; Max-Age=600`;
const clearTxnCookie = `${COOKIE}=; ${cookieAttrs}; Max-Age=0`;

function mcpResource(baseUrl: string): string {
  return `${baseUrl.replace(/\/$/, "")}/api/mcp`;
}

function sameResource(got: string, expected: string): boolean {
  try {
    const a = new URL(got);
    const b = new URL(expected);
    if (a.search || a.hash || a.username || a.password) return false;
    const path = (p: string) => p.replace(/\/$/, "") || "/";
    return a.protocol === b.protocol && a.host.toLowerCase() === b.host.toLowerCase() && path(a.pathname) === path(b.pathname);
  } catch {
    return false;
  }
}

/** The resource a client asked for, or our MCP URL when they left it off. */
function resourceOf(raw: string | null, baseUrl: string): string | null {
  const canonical = mcpResource(baseUrl);
  if (!raw) return canonical;
  return sameResource(raw, canonical) ? canonical : null;
}

const EXTRA_SCOPES = new Set(["openid", "profile", "email", "offline_access"]);

/** `satchel`, ignoring OIDC scopes a client may send along. Null if anything else is asked for. */
function normalizeScope(raw: string | null): string | null {
  if (!raw?.trim()) return SCOPE;
  const parts = raw.trim().split(/\s+/);
  if (parts.some((s) => s !== SCOPE && !EXTRA_SCOPES.has(s))) return null;
  return SCOPE;
}

const BANNED_SCHEMES = new Set(["javascript", "data", "file", "blob", "vbscript", "about"]);

/** An OAuth 2.1 redirect URI: https, loopback http, or a private-use app scheme. No fragments. */
function checkRedirect(uri: unknown): string | null {
  if (typeof uri !== "string" || uri.length === 0 || uri.length > 500) return null;
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return null;
  }
  if (url.hash || url.username || url.password) return null;
  const scheme = url.protocol.slice(0, -1).toLowerCase();
  if (BANNED_SCHEMES.has(scheme)) return null;
  if (scheme === "http") {
    const host = url.hostname;
    if (host !== "localhost" && host !== "127.0.0.1" && host !== "[::1]") return null;
  } else if (scheme !== "https" && !/^[a-z][a-z0-9+.-]*$/.test(scheme)) {
    return null;
  }
  return uri;
}

function openClient(id: string, key: KeyRing): DynamicClient | null {
  const client = openJson<DynamicClient>(id, key, CLIENT_PREFIX);
  if (!client || client.v !== 1 || !client.name || !client.redirectUris?.length) return null;
  return client;
}

function secretOk(client: DynamicClient, secret: string | undefined): boolean {
  if (client.auth === "none") return true;
  if (!client.secret || secret === undefined) return false;
  return sameString(client.secret, secret);
}

function pkceOk(verifier: string, challenge: string): boolean {
  // RFC 7636: 43 to 128 characters from the unreserved set.
  if (!/^[\w.~-]{43,128}$/.test(verifier)) return false;
  const got = createHash("sha256").update(verifier).digest("base64url");
  return sameString(got, challenge);
}

/** Agent id and the name to show, from the client's registered name. */
function agentFromName(name: string): { id: string; label: string } {
  const label = name.replace(/[\u0000-\u001f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 60) || "MCP client";
  const id = agentId(label);
  if (!id || id === USER) return { id: "mcp-client", label };
  return { id, label };
}

function routeOf(pathname: string): string {
  const path = pathname.replace(/\/$/, "");
  if (path === "/.well-known/oauth-protected-resource" || path.startsWith("/.well-known/oauth-protected-resource/")) return "protected-resource";
  if (path === "/.well-known/oauth-authorization-server" || path.startsWith("/.well-known/oauth-authorization-server/")) return "authorization-server";
  if (path === "/.well-known/openid-configuration" || path.startsWith("/.well-known/openid-configuration/")) return "openid-configuration";
  return path.split("/").pop() ?? "";
}

export async function handleOAuth(req: Request, deps: OAuthDeps): Promise<Response> {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: { ...NO_STORE, ...CORS } });
  const route = routeOf(new URL(req.url).pathname);
  try {
    if (!deps.baseUrl) return oauthError(500, "server_error", "Set SATCHEL_URL on the server.");
    if (route === "protected-resource") return protectedResource(deps);
    if (route === "authorization-server" || route === "openid-configuration") return authorizationServer(deps);
    if (route === "register") return req.method === "POST" ? await register(req, deps) : methodNotAllowed("POST");
    if (route === "authorize") return await authorize(req, deps);
    if (route === "callback") return await callback(req, deps);
    if (route === "token") return req.method === "POST" ? await token(req, deps) : methodNotAllowed("POST");
    return oauthError(404, "not_found", "No such OAuth endpoint.");
  } catch (err) {
    if (err instanceof StorageBusyError) {
      return json(503, { error: "temporarily_unavailable", error_description: "Storage is busy. Try again shortly." }, {
        "retry-after": String(err.retryAfterSeconds),
      });
    }
    // The name only. Error messages from Google's client can echo a code or a token.
    console.error("[satchel/oauth]", (err as Error)?.name || "Error");
    return oauthError(500, "server_error", "Something went wrong.");
  }
}

function methodNotAllowed(allow: string): Response {
  return json(405, { error: "invalid_request", error_description: "Method not allowed." }, { allow });
}

function meta(body: unknown): Response {
  return json(200, body, { "cache-control": "public, max-age=3600" });
}

function protectedResource(deps: OAuthDeps): Response {
  const issuer = deps.baseUrl.replace(/\/$/, "");
  return meta({
    resource: mcpResource(issuer),
    authorization_servers: [issuer],
    scopes_supported: [SCOPE],
    bearer_methods_supported: ["header"],
    resource_name: "Satchel",
    resource_documentation: `${issuer}/docs/`,
  });
}

function authorizationServer(deps: OAuthDeps): Response {
  const issuer = deps.baseUrl.replace(/\/$/, "");
  return meta({
    issuer,
    authorization_endpoint: `${issuer}/api/oauth/authorize`,
    token_endpoint: `${issuer}/api/oauth/token`,
    registration_endpoint: `${issuer}/api/oauth/register`,
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none", "client_secret_basic", "client_secret_post"],
    scopes_supported: [SCOPE],
  });
}

async function register(req: Request, deps: OAuthDeps): Promise<Response> {
  const text = await req.text();
  if (text.length > 20_000) return json(400, { error: "invalid_client_metadata", error_description: "Registration is too large." });
  const ct = req.headers.get("content-type") ?? "";
  if (!ct.includes("application/json") && !text.trim().startsWith("{")) {
    return json(400, { error: "invalid_client_metadata", error_description: "Send a JSON registration." });
  }
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return json(400, { error: "invalid_client_metadata", error_description: "Registration is not valid JSON." });
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return json(400, { error: "invalid_client_metadata", error_description: "Send a JSON object." });
  }
  const raw = body as Record<string, unknown>;
  const uris = raw.redirect_uris;
  if (!Array.isArray(uris) || uris.length < 1 || uris.length > 8) {
    return json(400, { error: "invalid_redirect_uri", error_description: "Provide 1 to 8 redirect URIs." });
  }
  const redirectUris: string[] = [];
  for (const uri of uris) {
    const ok = checkRedirect(uri);
    if (!ok) {
      return json(400, {
        error: "invalid_redirect_uri",
        error_description: "A redirect URI must be https, a loopback http address, or a private-use app scheme, with no fragment.",
      });
    }
    if (!redirectUris.includes(ok)) redirectUris.push(ok);
  }
  const name = typeof raw.client_name === "string" ? raw.client_name.replace(/[\u0000-\u001f]/g, " ").trim().slice(0, 80) : "";
  const authRaw = raw.token_endpoint_auth_method;
  const auth =
    authRaw === undefined || authRaw === "none"
      ? "none"
      : authRaw === "client_secret_basic" || authRaw === "client_secret_post"
        ? authRaw
        : null;
  if (!auth) {
    return json(400, {
      error: "invalid_client_metadata",
      error_description: "token_endpoint_auth_method must be none, client_secret_basic, or client_secret_post.",
    });
  }
  if (raw.grant_types !== undefined) {
    if (!Array.isArray(raw.grant_types) || raw.grant_types.some((g) => g !== "authorization_code" && g !== "refresh_token")) {
      return json(400, { error: "invalid_client_metadata", error_description: "grant_types must be authorization_code, refresh_token, or both." });
    }
  }
  if (raw.response_types !== undefined) {
    if (!Array.isArray(raw.response_types) || raw.response_types.some((r) => r !== "code")) {
      return json(400, { error: "invalid_client_metadata", error_description: "response_types must be code." });
    }
  }
  const iat = Math.floor(Date.now() / 1000);
  const secret = auth === "none" ? undefined : `sats1_${randomBytes(32).toString("base64url")}`;
  const client: DynamicClient = { v: 1, name: name || "MCP client", redirectUris, auth, ...(secret ? { secret } : {}), iat };
  const clientId = sealJson(client, deps.key, CLIENT_PREFIX);
  return json(201, {
    client_id: clientId,
    client_id_issued_at: iat,
    client_secret_expires_at: 0,
    ...(secret ? { client_secret: secret } : {}),
    client_name: client.name,
    redirect_uris: redirectUris,
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: auth,
    scope: SCOPE,
  });
}

async function authorize(req: Request, deps: OAuthDeps): Promise<Response> {
  if (req.method === "POST") return consent(req, deps);
  if (req.method !== "GET") return methodNotAllowed("GET, POST");
  const q = new URL(req.url).searchParams;
  const clientId = q.get("client_id") ?? "";
  const client = openClient(clientId, deps.key);
  const redirectUri = q.get("redirect_uri") ?? "";
  // Only redirect back when this exact URI was registered. Anything else is an open-redirect attempt.
  const redirectOk = !!client && client.redirectUris.includes(redirectUri);
  const fail = (error: string, description: string) => {
    if (!redirectOk) return html(`<h1>Can't start sign-in</h1><p>${esc(description)}</p>`, 400);
    return redirectClient({ redirectUri, state: q.get("state") ?? undefined }, { error, error_description: description });
  };
  if (!client) {
    return html(
      `<h1>Unknown app</h1><p>This sign-in didn't come from a registered connector. In your assistant, remove Satchel and add <code>${esc(mcpResource(deps.baseUrl))}</code> again.</p>`,
      400,
    );
  }
  if (!redirectOk) return html(`<h1>Can't start sign-in</h1><p>That redirect address isn't registered for this app.</p>`, 400);
  if ((q.get("response_type") ?? "") !== "code") return fail("unsupported_response_type", "Only the authorization code flow is supported.");
  const scope = normalizeScope(q.get("scope"));
  if (!scope) return fail("invalid_scope", "Request the satchel scope.");
  const challenge = q.get("code_challenge") ?? "";
  if (q.get("code_challenge_method") !== "S256" || !/^[A-Za-z0-9_-]{43}$/.test(challenge)) {
    return fail("invalid_request", "PKCE with S256 is required.");
  }
  const resource = resourceOf(q.get("resource"), deps.baseUrl);
  if (!resource) return fail("invalid_target", "The resource must be this Satchel MCP server.");
  const state = q.get("state") ?? undefined;
  if (state && state.length > 1024) return fail("invalid_request", "The state parameter is too long.");

  const txn: Txn = {
    v: 1,
    nonce: randomBytes(16).toString("base64url"),
    exp: Date.now() + TXN_TTL_MS,
    clientId,
    redirectUri,
    codeChallenge: challenge,
    ...(state ? { state } : {}),
    scope,
    resource,
  };
  return html(consentPage(client, redirectUri), 200, [setTxnCookie(sealJson(txn, deps.key, TXN_PREFIX))]);
}

function consentPage(client: DynamicClient, redirectUri: string): string {
  let host = redirectUri;
  let loopback = false;
  try {
    const url = new URL(redirectUri);
    host = url.host || url.protocol.replace(/:$/, "");
    loopback = url.protocol === "http:";
  } catch {
    // The URI was checked before we rendered this page.
  }
  return `<h1>Connect ${esc(client.name)}</h1>
    <p class="lede"><strong>${esc(client.name)}</strong> wants to use your Satchel: reading and saving preferences, memories, threads and messages.</p>
    <div class="callout"><p>After Google sign-in you'll return to <strong>${esc(host)}</strong>.</p></div>
    ${loopback ? `<div class="callout warn"><p>This address is on your own computer. Continue only if you just asked an assistant to connect.</p></div>` : ""}
    <div class="callout"><p>While Satchel is in testing, Google says it <em>hasn't verified this app</em>. Choose <strong>Advanced</strong>, then <strong>Go to Satchel</strong>.</p></div>
    <form method="post" action="/api/oauth/authorize" class="card">
      <div class="primary-row">
        <button name="action" value="allow">Continue with Google</button>
        <button class="secondary" name="action" value="deny">Cancel</button>
      </div>
    </form>
    <p class="small">Satchel stores nothing of its own. Your context stays in your Google Drive. You can disconnect this assistant later from <a href="/api/connect/manage">Your Satchel</a>.</p>`;
}

function openTxn(req: Request, key: KeyRing): Txn | null {
  const txn = openJson<Txn>(cookieValue(req, COOKIE) ?? "", key, TXN_PREFIX);
  if (!txn || txn.v !== 1 || !txn.nonce || !txn.clientId || !txn.redirectUri || txn.exp < Date.now()) return null;
  return txn;
}

async function consent(req: Request, deps: OAuthDeps): Promise<Response> {
  const txn = openTxn(req, deps.key);
  if (!txn) {
    return html(`<h1>This sign-in expired</h1><p>Go back to your assistant and connect again.</p>`, 400, [clearTxnCookie]);
  }
  const client = openClient(txn.clientId, deps.key);
  if (!client || !client.redirectUris.includes(txn.redirectUri)) {
    return html(`<h1>Can't sign in</h1><p>This app's registration is no longer valid. Add Satchel again in your assistant.</p>`, 400, [clearTxnCookie]);
  }
  const form = await req.formData();
  if (String(form.get("action") ?? "") !== "allow") {
    return redirectClient(txn, { error: "access_denied", error_description: "You cancelled sign-in." });
  }
  const state = sealJson({ v: 1, nonce: txn.nonce, exp: txn.exp } satisfies GoogleState, deps.key, GOOGLE_STATE_PREFIX);
  const raw = cookieValue(req, COOKIE) ?? "";
  return redirect(deps.googleAuthUrl(state, `${deps.baseUrl.replace(/\/$/, "")}/api/oauth/callback`), [setTxnCookie(raw)]);
}

async function callback(req: Request, deps: OAuthDeps): Promise<Response> {
  if (req.method !== "GET") return methodNotAllowed("GET");
  const url = new URL(req.url);
  const state = openJson<GoogleState>(url.searchParams.get("state") ?? "", deps.key, GOOGLE_STATE_PREFIX);
  const txn = openTxn(req, deps.key);
  if (!state || !txn || state.exp < Date.now() || !sameString(state.nonce, txn.nonce)) {
    return html(`<h1>This sign-in expired</h1><p>Go back to your assistant and connect again.</p>`, 400, [clearTxnCookie]);
  }
  if (url.searchParams.get("error")) {
    return redirectClient(txn, { error: "access_denied", error_description: "Sign-in was cancelled." });
  }
  const code = url.searchParams.get("code");
  if (!code) return redirectClient(txn, { error: "server_error", error_description: "Google didn't return a sign-in code." });
  const client = openClient(txn.clientId, deps.key);
  if (!client || !client.redirectUris.includes(txn.redirectUri)) {
    return redirectClient(txn, { error: "invalid_client", error_description: "This app is no longer registered." });
  }
  let google: GoogleSession;
  try {
    google = await deps.google(code, `${deps.baseUrl.replace(/\/$/, "")}/api/oauth/callback`);
  } catch {
    return redirectClient(txn, { error: "server_error", error_description: "Google sign-in failed. Try again." });
  }
  const { id, label } = agentFromName(client.name);
  let spreadsheetId: string;
  let satchel: Satchel;
  try {
    ({ spreadsheetId, satchel } = await connectAgents(google, [{ id, label }], deps));
  } catch {
    return redirectClient(txn, { error: "server_error", error_description: "Couldn't open your Satchel. Try again." });
  }
  const manifest = await satchel.manifest();
  const grant = manifest?.grants.find((g) => g.agent === id);
  if (!grant) return redirectClient(txn, { error: "server_error", error_description: "Couldn't connect this assistant." });
  const authCode = sealJson(
    {
      v: 1,
      exp: Date.now() + CODE_TTL_MS,
      clientId: txn.clientId,
      redirectUri: txn.redirectUri,
      codeChallenge: txn.codeChallenge,
      scope: txn.scope,
      aud: txn.resource,
      agent: id,
      ...(grant.tokenId ? { kid: grant.tokenId } : {}),
      storage: { kind: "google-sheets", spreadsheetId, refreshToken: google.refreshToken },
    } satisfies AuthCode,
    deps.key,
    CODE_PREFIX,
  );
  return redirectClient(txn, { code: authCode });
}

function redirectClient(txn: { redirectUri: string; state?: string }, params: Record<string, string>): Response {
  const url = new URL(txn.redirectUri);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  if (txn.state) url.searchParams.set("state", txn.state);
  return redirect(url.toString(), [clearTxnCookie]);
}

async function readForm(req: Request): Promise<URLSearchParams> {
  const text = await req.text();
  const ct = req.headers.get("content-type") ?? "";
  if (ct.includes("application/json")) {
    const params = new URLSearchParams();
    try {
      const parsed = JSON.parse(text) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
          if (typeof value === "string" || typeof value === "number") params.set(key, String(value));
        }
      }
    } catch {
      // An empty param set fails closed as invalid_request below.
    }
    return params;
  }
  return new URLSearchParams(text);
}

function presentedClient(req: Request, body: URLSearchParams): { id: string; secret?: string } | null {
  const header = req.headers.get("authorization") ?? "";
  if (/^basic\s+/i.test(header)) {
    let decoded: string;
    try {
      decoded = Buffer.from(header.replace(/^basic\s+/i, "").trim(), "base64").toString("utf8");
    } catch {
      return null;
    }
    const split = decoded.indexOf(":");
    if (split < 0) return null;
    try {
      return { id: decodeURIComponent(decoded.slice(0, split)), secret: decodeURIComponent(decoded.slice(split + 1)) };
    } catch {
      return null;
    }
  }
  const id = body.get("client_id") ?? "";
  if (!id) return null;
  const secret = body.get("client_secret");
  return { id, secret: secret ?? undefined };
}

async function token(req: Request, deps: OAuthDeps): Promise<Response> {
  const body = await readForm(req);
  const presented = presentedClient(req, body);
  if (!presented) return oauthError(401, "invalid_client", "The client could not be authenticated.");
  const client = openClient(presented.id, deps.key);
  if (!client || !secretOk(client, presented.secret)) return oauthError(401, "invalid_client", "The client could not be authenticated.");
  const grantType = body.get("grant_type");
  if (grantType === "authorization_code") return codeGrant(body, presented.id, deps);
  if (grantType === "refresh_token") return refreshGrant(body, presented.id, deps);
  return oauthError(400, "unsupported_grant_type", "Use authorization_code or refresh_token.");
}

async function codeGrant(body: URLSearchParams, clientId: string, deps: OAuthDeps): Promise<Response> {
  const code = openJson<AuthCode>(body.get("code") ?? "", deps.key, CODE_PREFIX);
  if (!code || code.v !== 1 || code.exp < Date.now()) return oauthError(400, "invalid_grant", "This sign-in code is invalid or expired.");
  if (!sameString(code.clientId, clientId)) return oauthError(400, "invalid_grant", "This sign-in code was issued to a different client.");
  if (code.redirectUri !== (body.get("redirect_uri") ?? "")) return oauthError(400, "invalid_grant", "redirect_uri does not match.");
  if (!pkceOk(body.get("code_verifier") ?? "", code.codeChallenge)) return oauthError(400, "invalid_grant", "PKCE verification failed.");
  const resource = body.get("resource");
  if (resource && !sameResource(resource, code.aud)) return oauthError(400, "invalid_target", "The resource does not match this sign-in.");
  return issueTokens(deps, code);
}

async function refreshGrant(body: URLSearchParams, clientId: string, deps: OAuthDeps): Promise<Response> {
  const refresh = openJson<RefreshSeal>(body.get("refresh_token") ?? "", deps.key, REFRESH_PREFIX);
  if (!refresh || refresh.v !== 1 || !refresh.refreshId) return oauthError(400, "invalid_grant", "This refresh token is invalid.");
  if (!sameString(refresh.clientId, clientId)) return oauthError(400, "invalid_grant", "This refresh token was issued to a different client.");
  const resource = body.get("resource");
  if (resource && !sameResource(resource, refresh.aud)) return oauthError(400, "invalid_target", "The resource does not match.");
  const opened = await deps.openStorage(refresh.storage);
  try {
    const satchel = new Satchel(opened.adapter);
    const manifest = await satchel.storage.getManifest();
    const grant = manifest?.grants.find((g) => g.agent === refresh.agent);
    const problem = credentialProblem(
      { v: 1, agent: refresh.agent, kid: refresh.kid, storage: refresh.storage, iat: refresh.iat },
      manifest,
    );
    if (!grant || problem) return oauthError(400, "invalid_grant", problem ?? "This assistant was disconnected. Sign in again.");
    // A reused refresh token retires the family: the id we write matches no token we have issued.
    if (grant.oauthRefreshId !== refresh.refreshId) {
      await satchel.grant({ ...grant, oauthRefreshId: randomBytes(9).toString("base64url") });
      return oauthError(400, "invalid_grant", "This refresh token was already used. Sign in again.");
    }
    const refreshId = randomBytes(9).toString("base64url");
    await satchel.grant({ ...grant, oauthRefreshId: refreshId });
    return tokenResponse(deps.key, {
      agent: refresh.agent,
      kid: grant.tokenId,
      storage: refresh.storage,
      aud: refresh.aud,
      scope: refresh.scope,
      clientId: refresh.clientId,
      refreshId,
    });
  } finally {
    await opened.close?.();
  }
}

async function issueTokens(deps: OAuthDeps, code: AuthCode): Promise<Response> {
  const opened = await deps.openStorage(code.storage);
  try {
    const satchel = new Satchel(opened.adapter);
    const manifest = await satchel.storage.getManifest();
    const grant = manifest?.grants.find((g) => g.agent === code.agent);
    const problem = credentialProblem(
      { v: 1, agent: code.agent, kid: code.kid, storage: code.storage, iat: new Date().toISOString() },
      manifest,
    );
    if (!grant || problem) return oauthError(400, "invalid_grant", problem ?? "This assistant was disconnected. Sign in again.");
    const refreshId = randomBytes(9).toString("base64url");
    await satchel.grant({ ...grant, oauthRefreshId: refreshId });
    return tokenResponse(deps.key, {
      agent: code.agent,
      kid: grant.tokenId,
      storage: code.storage,
      aud: code.aud,
      scope: code.scope,
      clientId: code.clientId,
      refreshId,
    });
  } finally {
    await opened.close?.();
  }
}

function tokenResponse(
  key: KeyRing,
  opts: { agent: string; kid?: string; storage: StorageTarget; aud: string; scope: string; clientId: string; refreshId: string },
): Response {
  const exp = Math.floor(Date.now() / 1000) + ACCESS_TTL_S;
  const access = sealCredential(
    {
      v: 1,
      agent: opts.agent,
      ...(opts.kid ? { kid: opts.kid } : {}),
      storage: opts.storage,
      iat: new Date().toISOString(),
      exp,
      aud: opts.aud,
    },
    key,
  );
  const refresh = sealJson(
    {
      v: 1,
      clientId: opts.clientId,
      agent: opts.agent,
      ...(opts.kid ? { kid: opts.kid } : {}),
      storage: opts.storage,
      scope: opts.scope,
      aud: opts.aud,
      refreshId: opts.refreshId,
      iat: new Date().toISOString(),
    } satisfies RefreshSeal,
    key,
    REFRESH_PREFIX,
  );
  return json(200, {
    access_token: access,
    token_type: "Bearer",
    expires_in: ACCESS_TTL_S,
    refresh_token: refresh,
    scope: opts.scope,
  });
}
