import { randomBytes, timingSafeEqual } from "node:crypto";
import { auth as googleAuth } from "@googleapis/sheets";
import pg from "pg";
import { VersionConflictError, type StorageAdapter } from "../core/adapter.js";
import { captureFacts, isCaptureSuggestion, quoteFromBody, reviewSuggestions, textLooksPrivate } from "../core/capture.js";
import { AccessDeniedError, Satchel, USER, ValidationError } from "../core/satchel.js";
import { PostgresAdapter } from "../adapters/postgres.js";
import { GitHubAdapter, GitHubFetchClient } from "../adapters/github.js";
import { GoogleSheetsClient, SheetsAdapter, StorageBusyError } from "../adapters/sheets.js";
import { handoffText } from "../core/handoff.js";
import type { AgentGrant, ContextRecord, MovedTo, ThreadRecord } from "../core/types.js";
import { openJson, openTarget, parseKeys, sealCredential, sealJson, sealTarget, type KeyRing, type StorageTarget } from "./credentials.js";
import { checkPostgresUrl, followMove, moveStore, postgresLabel } from "./move.js";
import { createSpace, joinSpace, leaveSpace, moveSpaceToPostgres } from "./spaces.js";
import { agentId, agentName, agentPicker, esc, field, guideForGrant, listNames, page } from "./setup.js";

/**
 * Browser flows for beginners, all on Google Sheets:
 *
 *   /api/connect                 pick your assistants, then sign in; creates (or reuses) your Satchel sheet
 *   /api/connect/manage          your assistants: setup steps, view or replace keys, disconnect, add more
 *   /api/connect/space           form: create a shared space and invite people by email
 *   /api/connect/join?space=…    join a space you were invited to (Google Picker grants access to that one sheet)
 *
 * Stateless like the MCP endpoint: OAuth state is sealed with the server key
 * and bound to a cookie, the join step carries its own sealed, short-lived
 * ticket, and the manage page uses a sealed one-hour session cookie. Nothing
 * is stored on the server.
 */

const SCOPE = "https://www.googleapis.com/auth/drive.file";
const STATE_PREFIX = "st1_";
const TICKET_PREFIX = "jt1_";
const SESSION_PREFIX = "ss1_";
const COOKIE = "satchel_oauth";
const SESSION_COOKIE = "satchel_session";
const STATE_TTL_MS = 10 * 60 * 1000;
const SESSION_TTL_S = 60 * 60;
/** Pre-ticked in the picker. */
const SUGGESTED_AGENTS = ["muse", "dots"];
const MAX_AGENTS = 10;
/**
 * What a connected assistant may do. Preferences an agent writes start as
 * "suggested", and only the user (or evidence) can confirm them.
 */
const DEFAULT_GRANT = { read: ["preference", "memory", "thread", "message"], write: ["preference", "memory", "thread", "message"] } as const;

/** What the flows need from one signed-in Google account. Faked in tests. */
export interface GoogleSession {
  refreshToken: string;
  /** Short-lived, for the Google Picker in the user's own browser. */
  accessToken: string;
  /** Create a spreadsheet with Satchel's tabs, tagged so it can be found again. */
  createSheet(title: string, kind: "private" | "shared"): Promise<string>;
  openSheet(spreadsheetId: string): StorageAdapter;
  /** The user's private Satchel sheet, if this app created one for them. */
  findPrivateSheet(): Promise<string | null>;
  /** Share a sheet as writer or reader; Google emails them with `message`. */
  share(spreadsheetId: string, email: string, message: string, role?: "writer" | "reader"): Promise<void>;
  /** Revoke a user's Google Drive permission on a shared sheet by email, if present. */
  unshare?(spreadsheetId: string, email: string): Promise<void>;
}

export interface ConnectDeps {
  key: KeyRing;
  /** Public base URL, e.g. https://satchel.vercel.app. Must match the Google redirect URI. */
  baseUrl: string;
  googleAuthUrl(state: string, redirectUri: string): string;
  /** Exchange a sign-in code for a session. */
  google(code: string, redirectUri: string): Promise<GoogleSession>;
  /** Resume a session from a refresh token (the join step, after the Picker). */
  googleFromRefresh(refreshToken: string): Promise<GoogleSession>;
  /** Google Picker settings; joining a space needs them. */
  picker?: { apiKey: string; appId: string };
  /** Open a Postgres database, for moving to Postgres and for Satchels that moved there. Defaults to node-postgres. */
  postgres?: (url: string, schema: string) => PostgresHandle;
  /** Open a GitHub repo adapter. Overridable for tests; defaults to GitHubFetchClient. */
  github?: (target: Extract<StorageTarget, { kind: "github" }>) => StorageAdapter;
  /** Wait after locking a sheet before copying it. Tests set 0. */
  moveSettleMs?: number;
  /** Per request: connections to close when the response is ready. Set by handleConnect. */
  scope?: (() => Promise<void>)[];
}

export interface PostgresHandle {
  adapter: StorageAdapter;
  /** Run SQL as this login, e.g. to create a space member's login. */
  query(sql: string): Promise<unknown>;
  close(): Promise<void>;
}

export function nodePostgres(url: string, schema: string): PostgresHandle {
  const pool = new pg.Pool({ connectionString: url, connectionTimeoutMillis: 10_000, idleTimeoutMillis: 10_000, max: 3 });
  // A dropped idle connection must not crash the function.
  pool.on("error", () => undefined);
  return { adapter: new PostgresAdapter({ connection: pool, schema }), query: (sql) => pool.query(sql), close: () => pool.end() };
}

export function connectDepsFromEnv(env: Record<string, string | undefined> = process.env): ConnectDeps {
  const baseUrl = (env.SATCHEL_URL ?? "").replace(/\/$/, "");
  const client = (redirectUri?: string) => new googleAuth.OAuth2(env.GOOGLE_CLIENT_ID, env.GOOGLE_CLIENT_SECRET, redirectUri);
  const session = async (oauth: InstanceType<typeof googleAuth.OAuth2>, refreshToken: string): Promise<GoogleSession> => {
    const accessToken = (await oauth.getAccessToken()).token ?? "";
    const drive = async (path: string, init: RequestInit = {}) => {
      const res = await fetch(`https://www.googleapis.com/drive/v3/${path}`, {
        ...init,
        headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json", ...init.headers },
      });
      if (!res.ok) throw new Error(`Google Drive said ${res.status}: ${(await res.text()).slice(0, 200)}. Is the Google Drive API enabled?`);
      return res.json() as Promise<Record<string, unknown>>;
    };
    return {
      refreshToken,
      accessToken,
      createSheet: async (title, kind) => {
        const id = await GoogleSheetsClient.create(oauth, title);
        await drive(`files/${id}`, { method: "PATCH", body: JSON.stringify({ appProperties: { satchel: kind } }) });
        return id;
      },
      openSheet: (id) => new SheetsAdapter(new GoogleSheetsClient(oauth, id)),
      findPrivateSheet: async () => {
        const q = encodeURIComponent(
          "(appProperties has { key='satchel' and value='private' } or name='Satchel') and " +
            "mimeType='application/vnd.google-apps.spreadsheet' and trashed=false",
        );
        const res = await drive(`files?q=${q}&orderBy=createdTime&fields=files(id)&pageSize=1`);
        return ((res.files as { id: string }[] | undefined) ?? [])[0]?.id ?? null;
      },
      share: async (id, email, message, role = "writer") => {
        await drive(`files/${id}/permissions?sendNotificationEmail=true&emailMessage=${encodeURIComponent(message)}`, {
          method: "POST",
          body: JSON.stringify({ type: "user", role, emailAddress: email }),
        });
      },
      unshare: async (id, email) => {
        const list = await drive(`files/${id}/permissions?fields=permissions(id,emailAddress)`);
        const perms = (list.permissions as { id: string; emailAddress?: string }[] | undefined) ?? [];
        const match = perms.find((p) => p.emailAddress?.toLowerCase() === email.toLowerCase());
        if (match) {
          const res = await fetch(`https://www.googleapis.com/drive/v3/files/${id}/permissions/${match.id}`, {
            method: "DELETE",
            headers: { authorization: `Bearer ${accessToken}` },
          });
          if (!res.ok && res.status !== 404) throw new Error(`Google Drive unshare failed (${res.status})`);
        }
      },
    };
  };
  return {
    key: parseKeys(env.SATCHEL_SECRET, env.SATCHEL_SECRET_PREVIOUS),
    baseUrl,
    googleAuthUrl: (state, redirectUri) =>
      client(redirectUri).generateAuthUrl({ access_type: "offline", prompt: "consent", scope: [SCOPE], state }),
    google: async (code, redirectUri) => {
      const oauth = client(redirectUri);
      const { tokens } = await oauth.getToken(code);
      if (!tokens.refresh_token) throw new Error("Google returned no refresh token. Remove Satchel's access in your Google account and try again.");
      oauth.setCredentials(tokens);
      return session(oauth, tokens.refresh_token);
    },
    googleFromRefresh: async (refreshToken) => {
      const oauth = client();
      oauth.setCredentials({ refresh_token: refreshToken });
      return session(oauth, refreshToken);
    },
    picker: env.GOOGLE_API_KEY && env.GOOGLE_APP_ID ? { apiKey: env.GOOGLE_API_KEY, appId: env.GOOGLE_APP_ID } : undefined,
  };
}

type OAuthState =
  | { nonce: string; exp: number; action: "connect"; agents: string[] }
  | { nonce: string; exp: number; action: "manage" }
  | { nonce: string; exp: number; action: "create-space"; spaceName: string; yourName: string; invite: string[]; role: "editor" | "reader" }
  | { nonce: string; exp: number; action: "join"; spaceId: string; yourName: string; role: "editor" | "reader" };

/** Carries a signed-in session from the Picker page to the join step. Sealed; expires in 10 minutes. */
interface JoinTicket {
  refreshToken: string;
  privateSheetId: string;
  spaceId: string;
  yourName: string;
  role?: "editor" | "reader";
  exp: number;
}

/** The manage page's signed-in session, sealed into a cookie (storage-agnostic). */
type Session =
  | { kind?: "google-sheets"; refreshToken: string; spreadsheetId: string; exp: number }
  | { kind: "postgres"; url: string; schema?: string; exp: number }
  | { kind: "github"; owner: string; repo: string; token: string; branch?: string; prefix?: string; exp: number };

function sessionTarget(s: Session): StorageTarget {
  if (s.kind === "postgres") return { kind: "postgres", url: s.url, ...(s.schema ? { schema: s.schema } : {}) };
  if (s.kind === "github") {
    return {
      kind: "github",
      owner: s.owner,
      repo: s.repo,
      token: s.token,
      ...(s.branch ? { branch: s.branch } : {}),
      ...(s.prefix ? { prefix: s.prefix } : {}),
    };
  }
  return { kind: "google-sheets", spreadsheetId: s.spreadsheetId, refreshToken: s.refreshToken };
}

function sessionCookieForTarget(deps: ConnectDeps, target: StorageTarget): string {
  const payload: Session = { ...target, exp: Date.now() + SESSION_TTL_S * 1000 };
  const value = sealJson(payload, deps.key, SESSION_PREFIX);
  return `${SESSION_COOKIE}=${value}; Path=/api/connect; HttpOnly; Secure; SameSite=Lax; Max-Age=${SESSION_TTL_S}`;
}

const NO_STORE = { "cache-control": "no-store", "referrer-policy": "no-referrer" };

const html = (body: string, status = 200, cookies: string[] = [], nav?: string) => {
  const headers = new Headers({ "content-type": "text/html; charset=utf-8", ...NO_STORE });
  for (const c of cookies) headers.append("set-cookie", c);
  return new Response(page(body, { nav }), { status, headers });
};

const redirect = (location: string, cookies: string[] = []) => {
  const headers = new Headers({ location, ...NO_STORE });
  for (const c of cookies) headers.append("set-cookie", c);
  return new Response(null, { status: 303, headers });
};

const cookieValue = (req: Request, name: string) =>
  req.headers.get("cookie")?.split(/;\s*/).find((c) => c.startsWith(`${name}=`))?.slice(name.length + 1);

const sameString = (a: string, b: string) =>
  a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

const EMAIL = /^[^\s@<>"']+@[^\s@<>"']+\.[^\s@<>"']+$/;
const SHEET_ID = /^[A-Za-z0-9_-]{10,100}$/;
const clean = (s: string | null, max = 60) => (s ?? "").replace(/[\u0000-\u001f]/g, "").trim().slice(0, max);
const clearCookie = [`${COOKIE}=; Path=/api/connect; HttpOnly; Secure; SameSite=Lax; Max-Age=0`];
const clearSession = `${SESSION_COOKIE}=; Path=/api/connect; HttpOnly; Secure; SameSite=Lax; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT`;

function sessionCookie(deps: ConnectDeps, refreshToken: string, spreadsheetId: string): string {
  const value = sealJson({ refreshToken, spreadsheetId, exp: Date.now() + SESSION_TTL_S * 1000 } satisfies Session, deps.key, SESSION_PREFIX);
  return `${SESSION_COOKIE}=${value}; Path=/api/connect; HttpOnly; Secure; SameSite=Lax; Max-Age=${SESSION_TTL_S}`;
}

function readSession(req: Request, deps: ConnectDeps): Session | null {
  const s = openJson<Session>(cookieValue(req, SESSION_COOKIE) ?? "", deps.key, SESSION_PREFIX);
  return s && s.exp > Date.now() ? s : null;
}

/** Agent ids from the picker (`agent` checkboxes, `other` box) or a `?agents=a,b` link. */
function agentsFrom(params: URLSearchParams | FormData): string[] {
  const raw = [
    ...params.getAll("agent").map(String),
    ...String(params.get("agents") ?? "").split(","),
    ...String(params.get("other") ?? "").split(","),
  ];
  return [...new Set(raw.map(agentId).filter((a): a is string => !!a && a !== USER))].slice(0, MAX_AGENTS);
}

/** Open a Postgres handle that closes when this request is done. */
type StorageDeps = Pick<ConnectDeps, "key" | "googleFromRefresh" | "postgres" | "github" | "scope">;

function openPostgres(deps: StorageDeps, url: string, schema: string): PostgresHandle {
  const handle = (deps.postgres ?? nodePostgres)(url, schema);
  deps.scope?.push(() => handle.close());
  return handle;
}

/** Open any storage target a Satchel can live in. */
async function openAny(deps: StorageDeps, target: StorageTarget): Promise<{ adapter: StorageAdapter }> {
  if (target.kind === "postgres") return { adapter: openPostgres(deps, target.url, target.schema ?? "satchel").adapter };
  if (target.kind === "github") return { adapter: deps.github ? deps.github(target) : new GitHubAdapter(new GitHubFetchClient(target)) };
  return { adapter: (await deps.googleFromRefresh(target.refreshToken)).openSheet(target.spreadsheetId) };
}

/**
 * The user's private Satchel, wherever it lives now: its sheet, or the
 * database it moved to (`moved` says so).
 */
async function openPrivate(
  deps: StorageDeps,
  google: GoogleSession,
  spreadsheetId: string,
): Promise<{ satchel: Satchel; moved?: MovedTo; movedTarget?: StorageTarget }> {
  const followed = await followMove({ adapter: google.openSheet(spreadsheetId) }, { key: deps.key, open: (t) => openAny(deps, t) });
  return {
    satchel: new Satchel(followed.storage.adapter),
    moved: followed.movedTo,
    movedTarget: followed.movedTarget ? (openTarget(followed.movedTarget, deps.key) ?? undefined) : undefined,
  };
}

/** Open a shared space, following a move to its new home when the link still points at the old one. */
async function openLinked(
  deps: StorageDeps,
  target: StorageTarget,
  memberId?: string,
): Promise<{ adapter: StorageAdapter; movedTarget?: string }> {
  const first = await openAny(deps, target);
  const followed = await followMove({ adapter: first.adapter }, { key: deps.key, open: (t) => openAny(deps, t) }, memberId);
  return { adapter: followed.storage.adapter, movedTarget: followed.movedTarget };
}

export async function handleConnect(req: Request, deps: ConnectDeps): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname.replace(/\/$/, "");
  const redirectUri = `${deps.baseUrl}/api/connect/callback`;
  if (!deps.baseUrl) return html("<h1>Not configured</h1><p>Set SATCHEL_URL on the server.</p>", 500);
  const scope: (() => Promise<void>)[] = [];
  const scoped = { ...deps, scope };

  try {
    if (path.endsWith("/callback")) return await callback(req, url, scoped, redirectUri);
    if (path.endsWith("/manage")) return req.method === "POST" ? await manageAction(req, scoped) : await manage(req, url, scoped);
    if (path.endsWith("/space")) {
      if (req.method === "POST") return await directCreateSpace(req, scoped);
      const s = readSession(req, scoped);
      const tab = s?.kind === "postgres" ? "postgres" : s?.kind === "github" ? "github" : "google";
      return spaceForm({ signedIn: Boolean(s), activeTab: tab });
    }
    if (path.endsWith("/join") && req.method === "POST") return await finishJoin(req, scoped);
    if (path.endsWith("/join") && !url.searchParams.get("name")) {
      const s = readSession(req, scoped);
      const hasSheet = SHEET_ID.test(url.searchParams.get("space") ?? "");
      const tab = hasSheet ? "google" : s?.kind === "postgres" ? "postgres" : s?.kind === "github" ? "github" : "google";
      return joinForm(url, { signedIn: Boolean(s), activeTab: tab });
    }
    if (path.endsWith("/connect") && req.method === "POST") return await directConnect(req, scoped);
    if (path.endsWith("/connect") && url.searchParams.get("action") === "create-space") {
      const existingSession = readSession(req, scoped);
      if (existingSession && (!existingSession.kind || existingSession.kind === "google-sheets")) {
        return await createSpaceWithSession(existingSession, url, scoped);
      }
    }
    if (path.endsWith("/connect") && !url.searchParams.has("action") && !agentsFrom(url.searchParams).length) {
      if (readSession(req, scoped)) return redirect("/api/connect/manage");
      return pickerPage(scoped.baseUrl, url.searchParams.has("agent") || url.searchParams.has("other") ? "Pick at least one assistant." : "");
    }
    return startSignIn(url, scoped, redirectUri);
  } catch (err) {
    if (err instanceof ValidationError) return html(`<h1>That didn't work</h1><p>${esc(err.message)}</p>`, 400, clearCookie);
    if (err instanceof StorageBusyError) {
      return html(`<h1>One moment</h1><p>${esc(err.message)}</p><p><a href="/api/connect/manage">Reload</a></p>`, 503);
    }
    throw err;
  } finally {
    await Promise.all(scope.map((close) => close().catch(() => undefined)));
  }
}

function startSignIn(url: URL, deps: ConnectDeps, redirectUri: string): Response {
  const nonce = randomBytes(16).toString("base64url");
  const exp = Date.now() + STATE_TTL_MS;
  const action = url.searchParams.get("action") ?? (url.pathname.endsWith("/join") ? "join" : "connect");
  let state: OAuthState;
  if (action === "create-space") {
    const spaceName = clean(url.searchParams.get("space"));
    const yourName = clean(url.searchParams.get("name"));
    const inviteRaw = url.searchParams.get("invite") ?? "";
    const role: "editor" | "reader" = url.searchParams.get("role") === "reader" ? "reader" : "editor";
    const invite = inviteRaw.split(/[\s,;]+/).map((e) => e.trim().toLowerCase()).filter(Boolean);
    if (!spaceName || !yourName) {
      return spaceForm({ space: spaceName, name: yourName, invite: inviteRaw, role, error: "Name the space and yourself." }, 400);
    }
    const bad = invite.filter((e) => !EMAIL.test(e));
    if (bad.length || invite.length > 10) {
      return spaceForm(
        { space: spaceName, name: yourName, invite: inviteRaw, role, error: "Check the email addresses (up to 10, separated by commas)." },
        400,
      );
    }
    state = { nonce, exp, action, spaceName, yourName, invite: [...new Set(invite)], role };
  } else if (action === "join") {
    const rawSpace = (url.searchParams.get("space") ?? "").trim();
    const extracted = (() => {
      try {
        return new URL(rawSpace).searchParams.get("space") ?? rawSpace;
      } catch {
        return rawSpace;
      }
    })();
    const spaceId = extracted;
    const yourName = clean(url.searchParams.get("name"));
    const role: "editor" | "reader" = url.searchParams.get("role") === "reader" ? "reader" : "editor";
    if (!SHEET_ID.test(spaceId) || !yourName) {
      return html(`<h1>This invite link is incomplete</h1><p>Paste the full invite link from the person who invited you, or ask them to send it again.</p><p><a href="/api/connect/join">Try again</a></p>`, 400);
    }
    if (!deps.picker) return html(`<h1>Joining isn't set up on this server</h1><p>Set GOOGLE_API_KEY and GOOGLE_APP_ID.</p>`, 500);
    state = { nonce, exp, action, spaceId, yourName, role };
  } else if (action === "manage") {
    state = { nonce, exp, action };
  } else {
    state = { nonce, exp, action: "connect", agents: agentsFrom(url.searchParams) };
  }
  return new Response(null, {
    status: 302,
    headers: {
      location: deps.googleAuthUrl(sealJson(state, deps.key, STATE_PREFIX), redirectUri),
      "set-cookie": `${COOKIE}=${nonce}; Path=/api/connect; HttpOnly; Secure; SameSite=Lax; Max-Age=600`,
      "cache-control": "no-store",
    },
  });
}

async function finishCreateSpace(
  google: GoogleSession,
  privateId: string,
  opts: { spaceName: string; yourName: string; invite: string[]; role: "editor" | "reader" },
  deps: ConnectDeps,
  cookies: string[],
  connectors: string,
): Promise<Response> {
  const { satchel: priv } = await openPrivate(deps, google, privateId);
  const sheetId = await google.createSheet(`Satchel: ${opts.spaceName}`, "shared");
  const link = await createSpace({
    priv,
    key: deps.key,
    spaceName: opts.spaceName,
    yourName: opts.yourName,
    space: { adapter: google.openSheet(sheetId), target: { kind: "google-sheets", spreadsheetId: sheetId, refreshToken: google.refreshToken } },
  });
  const roleQ = opts.role === "reader" ? "&role=reader" : "";
  const joinUrl = `${deps.baseUrl}/api/connect/join?space=${encodeURIComponent(sheetId)}&title=${encodeURIComponent(opts.spaceName)}&from=${encodeURIComponent(opts.yourName)}${roleQ}`;
  const driveRole = opts.role === "reader" ? "reader" : "writer";
  const failed: string[] = [];
  for (const email of opts.invite) {
    const message = `${opts.yourName} invited you to "${opts.spaceName}", a Satchel shared space where your AI assistants can work together. To join, open ${joinUrl}`;
    await google.share(sheetId, email, message, driveRole).catch(() => failed.push(email));
  }
  const invited = opts.invite.filter((e) => !failed.includes(e));
  return html(
    `<h1>${esc(link.name)} is ready</h1>
     <p>It lives in <a href="https://docs.google.com/spreadsheets/d/${esc(sheetId)}" target="_blank" rel="noopener">a sheet in your Drive</a>. Your assistants can use it now: ask one to leave a message there.</p>
     ${invited.length ? `<div class="callout ok"><p>Google emailed an invite (${esc(opts.role)}) to ${invited.map(esc).join(", ")}.</p></div>` : ""}
     ${failed.length ? `<div class="callout warn"><p>Couldn't share with ${failed.map(esc).join(", ")}. Share the sheet with them in Google Drive, then send them the link below.</p></div>` : ""}
     ${field("Join link (send it to anyone you shared the sheet with)", joinUrl)}
     ${connectors}
     <p><a href="/api/connect/manage">Back to your Satchel</a></p>`,
    200,
    cookies,
  );
}

async function createSpaceWithSession(
  session: Extract<Session, { kind?: "google-sheets" }>,
  url: URL,
  deps: ConnectDeps,
): Promise<Response> {
  const spaceName = clean(url.searchParams.get("space"));
  const yourName = clean(url.searchParams.get("name"));
  const inviteRaw = url.searchParams.get("invite") ?? "";
  const role: "editor" | "reader" = url.searchParams.get("role") === "reader" ? "reader" : "editor";
  const invite = inviteRaw.split(/[\s,;]+/).map((e) => e.trim().toLowerCase()).filter(Boolean);
  if (!spaceName || !yourName) {
    return spaceForm({ space: spaceName, name: yourName, invite: inviteRaw, role, signedIn: true, error: "Name the space and yourself." }, 400);
  }
  const bad = invite.filter((e) => !EMAIL.test(e));
  if (bad.length || invite.length > 10) {
    return spaceForm(
      { space: spaceName, name: yourName, invite: inviteRaw, role, signedIn: true, error: "Check the email addresses (up to 10, separated by commas)." },
      400,
    );
  }
  let google: GoogleSession;
  try {
    google = await deps.googleFromRefresh(session.refreshToken);
  } catch {
    return startSignIn(url, deps, `${deps.baseUrl}/api/connect/callback`);
  }
  return finishCreateSpace(google, session.spreadsheetId, { spaceName, yourName, invite: [...new Set(invite)], role }, deps, [], "");
}

async function callback(req: Request, url: URL, deps: ConnectDeps, redirectUri: string): Promise<Response> {
  const error = url.searchParams.get("error");
  if (error) return html(`<h1>Sign-in cancelled</h1><p>${esc(error)}</p><p><a href="/api/connect">Try again</a></p>`, 400);
  const state = openJson<OAuthState>(url.searchParams.get("state") ?? "", deps.key, STATE_PREFIX);
  const nonce = cookieValue(req, COOKIE);
  if (!state || !nonce || !sameString(state.nonce, nonce) || state.exp < Date.now()) {
    return html(`<h1>This sign-in link expired</h1><p><a href="/api/connect">Start again</a></p>`, 400);
  }
  const code = url.searchParams.get("code");
  if (!code) return html(`<h1>Missing sign-in code</h1><p><a href="/api/connect">Start again</a></p>`, 400);
  const google = await deps.google(code, redirectUri);

  if (state.action === "connect" || state.action === "manage") {
    const agents = state.action === "connect" ? state.agents : [];
    const { spreadsheetId, created } = await setUpPrivate(deps, google, agents);
    const q = new URLSearchParams();
    if (agents.length) q.set("added", agents.join(","));
    if (created) q.set("welcome", "1");
    const qs = q.toString();
    return redirect(`/api/connect/manage${qs ? `?${qs}` : ""}`, [...clearCookie, sessionCookie(deps, google.refreshToken, spreadsheetId)]);
  }

  // Shared-space flows work from the user's private Satchel, creating it if this is their first visit.
  const { spreadsheetId: privateId, created } = await setUpPrivate(deps, google, []);
  const session = sessionCookie(deps, google.refreshToken, privateId);
  const connectors = created
    ? `<div class="callout ok"><p>We also made your own Satchel sheet. <a href="/api/connect/manage">Set up your assistants</a> so they can use this space.</p></div>`
    : "";

  if (state.action === "create-space") {
    return finishCreateSpace(google, privateId, state, deps, [...clearCookie, session], connectors);
  }

  // Join: the invitee picks the shared sheet in the Google Picker, which grants this app access to that one file.
  const ticket = sealJson(
    { refreshToken: google.refreshToken, privateSheetId: privateId, spaceId: state.spaceId, yourName: state.yourName, role: state.role, exp: Date.now() + STATE_TTL_MS } satisfies JoinTicket,
    deps.key,
    TICKET_PREFIX,
  );
  return html(spacePicker(deps.picker!, google.accessToken, state.spaceId, ticket, connectors), 200, [...clearCookie, session]);
}

async function directCreateSpace(req: Request, deps: ConnectDeps): Promise<Response> {
  if (!isAllowedOrigin(req, deps.baseUrl)) return html(`<h1>Request refused</h1>`, 403);
  const session = readSession(req, deps);
  const form = await req.formData();
  const backend = String(form.get("backend") ?? "");
  const tab: "google" | "postgres" | "github" = backend === "github" ? "github" : "postgres";
  const spaceName = clean(String(form.get("space") ?? ""));
  const yourName = clean(String(form.get("name") ?? ""));
  if (!session) {
    return spaceForm(
      {
        space: spaceName,
        name: yourName,
        activeTab: tab,
        error: "Connect your private Satchel first on /api/connect so this shared space can be linked to your assistants.",
      },
      400,
    );
  }
  if (!spaceName || !yourName) {
    return spaceForm({ space: spaceName, name: yourName, signedIn: true, activeTab: tab, error: "Name the space and yourself." }, 400);
  }
  let target: StorageTarget;
  if (backend === "postgres") {
    const rawUrl = String(form.get("url") ?? "").trim();
    const schema = clean(String(form.get("schema") ?? ""), 63).toLowerCase() || `space_${spaceName.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "shared"}`;
    let pgUrl: string;
    try {
      pgUrl = checkPostgresUrl(rawUrl);
    } catch (err) {
      return spaceForm({ space: spaceName, name: yourName, signedIn: true, activeTab: "postgres", error: (err as Error).message }, 400);
    }
    if (!SCHEMA.test(schema)) {
      return spaceForm({ space: spaceName, name: yourName, signedIn: true, activeTab: "postgres", error: "Schema name must use lowercase letters, digits, and underscores." }, 400);
    }
    target = { kind: "postgres", url: pgUrl, schema };
  } else if (backend === "github") {
    const repoRaw = clean(String(form.get("repo") ?? ""), 120);
    const token = String(form.get("token") ?? "").trim();
    const branch = clean(String(form.get("branch") ?? ""), 80) || undefined;
    const m = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(repoRaw);
    if (!m || !token) {
      return spaceForm({ space: spaceName, name: yourName, signedIn: true, activeTab: "github", error: "Enter a GitHub repository (owner/repo) and a personal access token." }, 400);
    }
    target = { kind: "github", owner: m[1], repo: m[2], token, ...(branch ? { branch } : {}) };
  } else {
    return spaceForm({ signedIn: true, error: "Choose a storage backend." }, 400);
  }

  const { satchel: priv } = await openSession(deps, session);
  const { adapter: spaceAdapter } = await openAny(deps, target);
  await spaceAdapter.init();
  const link = await createSpace({
    priv,
    key: deps.key,
    spaceName,
    yourName,
    space: { adapter: spaceAdapter, target },
  });
  const whereHtml =
    target.kind === "github"
      ? `<p>It lives in <a href="https://github.com/${esc(target.owner)}/${esc(target.repo)}" target="_blank" rel="noopener">${esc(target.owner)}/${esc(target.repo)}</a>. Add collaborators to that repo on GitHub, then have them join at <a href="/api/connect/join">/api/connect/join</a> using the <strong>GitHub Repo</strong> tab.</p>`
      : `<p>It lives in your Postgres database (schema <code>${esc(target.schema ?? "satchel")}</code>). Share a database login for that schema with people you invite, then have them join at <a href="/api/connect/join">/api/connect/join</a> using the <strong>Postgres</strong> tab.</p>`;
  return html(
    `<h1>${esc(link.name)} is ready</h1>
     ${whereHtml}
     <p><a href="/api/connect/manage#spaces">Back to your Satchel</a></p>`,
  );
}

async function finishJoin(req: Request, deps: ConnectDeps): Promise<Response> {
  const form = await req.formData();
  const backend = String(form.get("backend") ?? "");
  if (backend === "postgres" || backend === "github") {
    if (!isAllowedOrigin(req, deps.baseUrl)) return html(`<h1>Request refused</h1>`, 403);
    const session = readSession(req, deps);
    const yourName = clean(String(form.get("name") ?? ""));
    if (!session) {
      return joinForm(new URL(req.url), {
        activeTab: backend,
        error: "Connect your private Satchel first on /api/connect, then come back to join this shared space.",
      });
    }
    if (!yourName) {
      return joinForm(new URL(req.url), { signedIn: true, activeTab: backend, error: "Enter your name as others will see it." });
    }
    let target: StorageTarget;
    if (backend === "postgres") {
      const rawUrl = String(form.get("url") ?? "").trim();
      const schema = clean(String(form.get("schema") ?? ""), 63).toLowerCase() || "satchel";
      let pgUrl: string;
      try {
        pgUrl = checkPostgresUrl(rawUrl);
      } catch (err) {
        return joinForm(new URL(req.url), { signedIn: true, activeTab: "postgres", error: (err as Error).message });
      }
      if (!SCHEMA.test(schema)) {
        return joinForm(new URL(req.url), { signedIn: true, activeTab: "postgres", error: "Schema name must use lowercase letters, digits, and underscores." });
      }
      target = { kind: "postgres", url: pgUrl, schema };
    } else {
      const repoRaw = clean(String(form.get("repo") ?? ""), 120);
      const token = String(form.get("token") ?? "").trim();
      const branch = clean(String(form.get("branch") ?? ""), 80) || undefined;
      const m = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(repoRaw);
      if (!m || !token) {
        return joinForm(new URL(req.url), { signedIn: true, activeTab: "github", error: "Enter a GitHub repository (owner/repo) and a personal access token." });
      }
      target = { kind: "github", owner: m[1], repo: m[2], token, ...(branch ? { branch } : {}) };
    }
    const { satchel: priv } = await openSession(deps, session);
    const { adapter: spaceAdapter } = await openAny(deps, target);
    const link = await joinSpace({ priv, key: deps.key, yourName, space: { adapter: spaceAdapter, target } });
    const members = ((await spaceAdapter.getManifest())?.members ?? []).map((m) => m.name);
    return html(
      `<h1>You joined ${esc(link.name)}</h1>
       <p>Members: ${members.map(esc).join(", ")}. Your assistants can now read and leave messages there; nothing from your own Satchel is shared unless you ask.</p>
       <p><a href="/api/connect/manage#spaces">Back to your Satchel</a></p>`,
    );
  }
  const ticket = openJson<JoinTicket>(String(form.get("ticket") ?? ""), deps.key, TICKET_PREFIX);
  if (!ticket || ticket.exp < Date.now()) return html(`<h1>This page expired</h1><p>Open the invite link again.</p>`, 400);
  const picked = String(form.get("fileId") ?? "");
  if (picked !== ticket.spaceId) {
    return html(
      `<h1>That's a different sheet</h1>
       <p>Pick the shared sheet you were invited to (named <em>Satchel: …</em>).</p>
       <p><a href="/api/connect/join?space=${encodeURIComponent(ticket.spaceId)}&name=${encodeURIComponent(ticket.yourName)}">Try picking again</a></p>`,
      400,
    );
  }
  const google = await deps.googleFromRefresh(ticket.refreshToken);
  const { satchel: priv } = await openPrivate(deps, google, ticket.privateSheetId);
  const link = await joinSpace({
    priv,
    key: deps.key,
    yourName: ticket.yourName,
    role: ticket.role,
    space: { adapter: google.openSheet(picked), target: { kind: "google-sheets", spreadsheetId: picked, refreshToken: ticket.refreshToken } },
  });
  const members = ((await google.openSheet(picked).getManifest())?.members ?? []).map((m) => m.name);
  return html(
    `<h1>You joined ${esc(link.name)}</h1>
     <p>Members: ${members.map(esc).join(", ")}. Your assistants can now read and leave messages there; nothing from your own Satchel is shared unless you ask.</p>
     <p><a href="/api/connect/manage">Set up or manage your assistants</a></p>`,
  );
}

/**
 * Find or create the user's private Satchel sheet, and connect `agents`,
 * keeping any agent already connected as it is (including its key). `label`
 * is the name to show, used when an MCP client connects by OAuth.
 */
export async function connectAgents(
  google: GoogleSession,
  agents: { id: string; label?: string }[],
  deps?: StorageDeps,
): Promise<{ spreadsheetId: string; created: boolean; satchel: Satchel }> {
  const existing = await google.findPrivateSheet();
  const spreadsheetId = existing ?? (await google.createSheet("Satchel", "private"));
  if (!existing) await new Satchel(google.openSheet(spreadsheetId)).init();
  // A Satchel that moved to Postgres keeps its sheet as the way in; grants go to where it lives now.
  const satchel = deps ? (await openPrivate(deps, google, spreadsheetId)).satchel : new Satchel(google.openSheet(spreadsheetId));
  await satchel.init();
  // Connecting an agent again tops its grant up to the defaults, keeping anything extra it had and its key.
  const grants = (await satchel.storage.getManifest())?.grants ?? [];
  for (const { id: agent, label } of agents) {
    if (!agent || agent === USER) continue;
    const prev = grants.find((g) => g.agent === agent);
    if (!prev) {
      await satchel.grant(newGrant(agent, label));
      continue;
    }
    const union = (a: readonly string[], b: readonly string[]) => [...new Set([...b, ...a])];
    await satchel.grant({
      ...prev,
      read: union(DEFAULT_GRANT.read, prev.read) as AgentGrant["read"],
      write: union(DEFAULT_GRANT.write, prev.write) as AgentGrant["write"],
      ...(label ? { label } : {}),
    });
  }
  if (!existing) {
    await satchel.write(
      {
        type: "thread",
        title: "Try Satchel",
        decided: ["Satchel is set up in my own Google Sheet"],
        open: ["Does context carry between my assistants?"],
        next: "Add something here from one assistant, then ask another one about it",
      },
      { agent: USER },
    );
  }
  return { spreadsheetId, created: !existing, satchel };
}

/** Find or create the user's private Satchel sheet, and connect `agents`. */
async function setUpPrivate(deps: ConnectDeps, google: GoogleSession, agents: string[]): Promise<{ spreadsheetId: string; created: boolean }> {
  return connectAgents(
    google,
    agents.map((id) => ({ id })),
    deps,
  );
}

const newKeyId = () => randomBytes(9).toString("base64url");
const newGrant = (agent: string, label?: string): AgentGrant => ({
  agent,
  read: [...DEFAULT_GRANT.read],
  write: [...DEFAULT_GRANT.write],
  tokenId: newKeyId(),
  ...(label ? { label } : {}),
});

const isAllowedOrigin = (req: Request, baseUrl: string): boolean => {
  const origin = req.headers.get("origin");
  if (!origin) return true;
  return origin === new URL(baseUrl).origin || origin === new URL(req.url).origin;
};

/** Connect directly to Postgres or a GitHub repo — no Google account required. */
async function directConnect(req: Request, deps: ConnectDeps): Promise<Response> {
  if (!isAllowedOrigin(req, deps.baseUrl)) return html(`<h1>Request refused</h1>`, 403);
  const form = await req.formData();
  const backend = String(form.get("backend") ?? "");
  const agents = agentsFrom(form);
  let target: StorageTarget;

  if (backend === "postgres") {
    const rawUrl = String(form.get("url") ?? "").trim();
    const schema = clean(String(form.get("schema") ?? "satchel"), 60) || "satchel";
    if (!/^[a-z_][a-z0-9_]*$/.test(schema)) {
      return pickerPage(deps.baseUrl, "Schema name must use lowercase letters, numbers, and underscores.", "postgres");
    }
    let pgUrl: string;
    try {
      pgUrl = checkPostgresUrl(rawUrl);
    } catch (err) {
      return pickerPage(deps.baseUrl, (err as Error).message, "postgres");
    }
    target = { kind: "postgres", url: pgUrl, schema };
  } else if (backend === "github") {
    const repoRaw = clean(String(form.get("repo") ?? ""), 120);
    const token = String(form.get("token") ?? "").trim();
    const branch = clean(String(form.get("branch") ?? ""), 80) || undefined;
    const prefix = clean(String(form.get("prefix") ?? ""), 120) || undefined;
    const m = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(repoRaw);
    if (!m || !token) return pickerPage(deps.baseUrl, "Enter a GitHub repository (owner/repo) and a personal access token.", "github");
    target = { kind: "github", owner: m[1], repo: m[2], token, ...(branch ? { branch } : {}), ...(prefix ? { prefix } : {}) };
  } else {
    return pickerPage(deps.baseUrl, "Choose a storage backend.");
  }

  let adapter: StorageAdapter;
  try {
    ({ adapter } = await openAny(deps, target));
    await adapter.init();
  } catch (err) {
    return pickerPage(
      deps.baseUrl,
      `Couldn't connect to ${backend}: ${(err as Error).message}`,
      backend === "postgres" || backend === "github" ? backend : "sheets",
    );
  }

  const satchel = new Satchel(adapter);
  const existingManifest = await satchel.storage.getManifest();
  await satchel.init();
  const grants = (await satchel.storage.getManifest())?.grants ?? [];
  const added: string[] = [];
  for (const agent of agents) {
    if (!agent || agent === USER) continue;
    const prev = grants.find((g) => g.agent === agent);
    if (!prev) {
      await satchel.grant(newGrant(agent));
      added.push(agent);
    } else {
      const union = (a: readonly string[], b: readonly string[]) => [...new Set([...b, ...a])];
      await satchel.grant({
        ...prev,
        read: union(DEFAULT_GRANT.read, prev.read) as AgentGrant["read"],
        write: union(DEFAULT_GRANT.write, prev.write) as AgentGrant["write"],
      });
    }
  }
  const created = !existingManifest;
  if (created) {
    await satchel.write(
      {
        type: "thread",
        title: "Try Satchel",
        decided: [`Satchel is set up in my own ${target.kind === "github" ? "GitHub repo" : "Postgres database"}`],
        open: ["Does context carry between my assistants?"],
        next: "Add something here from one assistant, then ask another one about it",
      },
      { agent: USER },
    );
  }
  const q = new URLSearchParams();
  if (added.length) q.set("added", added.join(","));
  if (created) q.set("welcome", "1");
  const qs = q.toString();
  return redirect(`/api/connect/manage${qs ? `?${qs}` : ""}`, [sessionCookieForTarget(deps, target)]);
}

/** A key for this agent's current grant. Every key minted for the same key id is equivalent. */
function mintKey(deps: ConnectDeps, session: Session, grant: AgentGrant, storage?: StorageTarget): string {
  return sealCredential(
    {
      v: 1,
      agent: grant.agent,
      kid: grant.tokenId,
      // After a move, new keys go straight to the database; old ones still work through the sheet.
      storage: storage ?? sessionTarget(session),
      iat: new Date().toISOString(),
    },
    deps.key,
  );
}

function pickerPage(baseUrl: string, error = "", activeBackend: "sheets" | "postgres" | "github" = "sheets"): Response {
  const endpoint = `${baseUrl}/api/mcp`;
  const is = (b: "sheets" | "postgres" | "github") => activeBackend === b;
  return html(`
    <h1>Connect your assistants</h1>
    <p class="lede">Pick where your Satchel lives. Your context stays in storage <strong>you</strong> own — Google Sheets, Postgres, or a GitHub repo. Satchel never keeps a copy.</p>
    <div class="mcp-banner"><p><strong>Using Claude, Cursor, or ChatGPT with Google?</strong> Skip setup: add <code class="inline">${esc(endpoint)}</code> as a remote MCP server and sign in with Google when prompted, or open <a href="/api/connect/manage">Your Satchel</a>.</p></div>
    ${error ? `<div class="callout warn"><p>${esc(error)}</p></div>` : ""}

    <div data-switch-group>
      <div class="switcher" role="tablist" aria-label="Choose storage backend">
        <button type="button" class="switch-btn${is("sheets") ? " active" : ""}" role="tab" aria-selected="${is("sheets")}" data-switch-btn="sheets">
          <span>Google Sheets</span><span class="switch-sub">Easiest · Drive file</span>
        </button>
        <button type="button" class="switch-btn${is("postgres") ? " active" : ""}" role="tab" aria-selected="${is("postgres")}" data-switch-btn="postgres">
          <span>Postgres</span><span class="switch-sub">Supabase · Neon · Fast</span>
        </button>
        <button type="button" class="switch-btn${is("github") ? " active" : ""}" role="tab" aria-selected="${is("github")}" data-switch-btn="github">
          <span>GitHub Repo</span><span class="switch-sub">Markdown · Git history</span>
        </button>
      </div>

      <section class="switch-panel" data-switch-panel="sheets" role="tabpanel"${is("sheets") ? "" : " hidden"}>
        <form method="get" action="/api/connect" class="card">
          ${agentPicker({ checked: SUGGESTED_AGENTS })}
          <div class="callout">
            <strong>What happens next</strong>
            <ol>
              <li>You sign in with Google. While Satchel is in testing, Google says it <em>hasn't verified this app</em>: choose <strong>Advanced</strong>, then <strong>Go to Satchel</strong>. Satchel can only open the files it creates.</li>
              <li>Satchel makes a sheet called <em>Satchel</em> in your Drive, or reuses yours if you've signed in before.</li>
              <li>You get step-by-step setup for each assistant, with copy buttons. You can come back to it any time.</li>
            </ol>
          </div>
          <div class="primary-row"><button>Continue with Google</button><a href="/api/connect?action=manage">Already set up? Manage your assistants</a></div>
        </form>
      </section>

      <section class="switch-panel" data-switch-panel="postgres" role="tabpanel"${is("postgres") ? "" : " hidden"}>
        <form method="post" action="/api/connect" class="card">
          <input type="hidden" name="backend" value="postgres">
          <p class="small" style="margin-top:0">No Google account needed. Paste your Postgres connection string — Satchel creates its tables in your schema and seals the URL inside your session and assistant keys.</p>
          <label for="pg-url">Postgres connection URL</label>
          <input id="pg-url" name="url" required placeholder="postgres://user:pass@host:5432/dbname?sslmode=require">
          <label for="pg-schema">Schema <span class="muted">(default: satchel)</span></label>
          <input id="pg-schema" name="schema" value="satchel" maxlength="60">
          ${agentPicker({ checked: ["claude", "muse"] })}
          <div class="primary-row"><button>Connect Postgres</button></div>
        </form>
      </section>

      <section class="switch-panel" data-switch-panel="github" role="tabpanel"${is("github") ? "" : " hidden"}>
        <form method="post" action="/api/connect" class="card">
          <input type="hidden" name="backend" value="github">
          <p class="small" style="margin-top:0">No Google account needed. Store your Satchel as plain Markdown files in a private GitHub repo (Obsidian-friendly). Use a fine-grained Personal Access Token scoped to <strong>Contents: Read and write</strong> on that one repo.</p>
          <label for="gh-repo">Repository (owner/repo)</label>
          <input id="gh-repo" name="repo" required placeholder="yourname/my-satchel">
          <label for="gh-token">GitHub Personal Access Token</label>
          <input id="gh-token" name="token" type="password" required placeholder="github_pat_…">
          <label for="gh-branch">Branch <span class="muted">(optional, defaults to repo default)</span></label>
          <input id="gh-branch" name="branch" placeholder="main">
          ${agentPicker({ checked: ["claude", "muse"] })}
          <div class="primary-row"><button>Connect GitHub Repo</button></div>
        </form>
      </section>
    </div>`);
}

const signedOut = (justSignedOut = false) =>
  html(`<h1>Sign in to manage your assistants</h1>
    ${justSignedOut ? `<div class="callout ok"><p><strong>You've been signed out.</strong> Your session cookie was cleared.</p></div>` : ""}
    <p class="lede">For your safety, this page signs you out after an hour.</p>
    <div class="primary-row"><a href="/api/connect?action=manage"><button type="button">Sign in with Google</button></a><a href="/api/connect">Use Postgres, GitHub, or start setup</a></div>`);

const ACCESS_LABEL: Record<string, string> = { preference: "preferences", memory: "memories", thread: "threads", message: "messages" };
const accessText = (g: AgentGrant) =>
  `Can read ${listNames(g.read.map((t) => ACCESS_LABEL[t] ?? t)) || "nothing"}; can save ${listNames(g.write.map((t) => ACCESS_LABEL[t] ?? t)) || "nothing"}.`;

function relativeTime(iso: string): string {
  const diffS = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 1000));
  if (diffS < 60) return "just now";
  if (diffS < 3600) return `${Math.floor(diffS / 60)}m ago`;
  if (diffS < 86400) return `${Math.floor(diffS / 3600)}h ago`;
  return `${Math.floor(diffS / 86400)}d ago`;
}

type GoogleSessionCookie = Extract<Session, { kind?: "google-sheets" }>;
const isGoogleSession = (s: Session): s is GoogleSessionCookie => !s.kind || s.kind === "google-sheets";

async function openSession(
  deps: ConnectDeps,
  session: Session,
): Promise<{ satchel: Satchel; google?: GoogleSession; moved?: MovedTo; movedTarget?: StorageTarget }> {
  if (isGoogleSession(session)) {
    const google = await deps.googleFromRefresh(session.refreshToken);
    const opened = await openPrivate(deps, google, session.spreadsheetId);
    return { ...opened, google };
  }
  const { adapter } = await openAny(deps, sessionTarget(session));
  return { satchel: new Satchel(adapter) };
}

function monogram(name: string): string {
  const parts = name.trim().split(/[\s_-]+/).filter(Boolean);
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
  return (parts[0]?.slice(0, 2) || "?").toUpperCase();
}

async function manage(req: Request, url: URL, deps: ConnectDeps): Promise<Response> {
  const session = readSession(req, deps);
  if (!session) return signedOut(url.searchParams.has("signedout"));
  let opened: { satchel: Satchel; google?: GoogleSession; moved?: MovedTo; movedTarget?: StorageTarget };
  try {
    opened = await openSession(deps, session);
  } catch {
    return html(
      `<h1>Your session expired</h1>
       <p class="lede">Sign in or reconnect your storage to manage your assistants and spaces.</p>
       <div class="primary-row"><a href="/api/connect?action=manage"><button type="button">Sign in with Google</button></a><a href="/api/connect">Connect Postgres or GitHub</a></div>`,
      200,
      [clearSession],
    );
  }
  const { satchel, moved, movedTarget } = opened;
  const [manifest, allRecords, retired, log, openConflicts] = await Promise.all([
    satchel.manifest(),
    satchel.list(USER).catch(() => []),
    satchel.list(USER, undefined, { include: "retired" }).catch(() => []),
    satchel.storage.readLog().catch(() => []),
    satchel.conflicts().catch(() => []),
  ]);
  const added = new Set((url.searchParams.get("added") ?? "").split(",").filter(Boolean));
  const show = url.searchParams.get("show") ?? "";
  const notice = clean(url.searchParams.get("notice"), 200);
  const okMsg = clean(url.searchParams.get("ok"), 200);
  const done = clean(url.searchParams.get("done"), 300);
  const endpoint = `${deps.baseUrl}/api/mcp`;

  // Compute last-seen timestamp per agent from the append-only log.
  const lastSeen = new Map<string, string>();
  for (const e of log) {
    if (e.agent && e.agent !== USER && (!lastSeen.has(e.agent) || e.at > lastSeen.get(e.agent)!)) {
      lastSeen.set(e.agent, e.at);
    }
  }

  const cards = await Promise.all(
    manifest.grants.map(async (grant) => {
      const guide = guideForGrant(grant.agent, grant.label);
      const key = mintKey(deps, session, grant, movedTarget);
      let handoff: string | undefined;
      if (guide.method === "paste") {
        const [records, messages] = await Promise.all([satchel.list(grant.agent), satchel.inbox(grant.agent).catch(() => [])]);
        handoff = `Here's my context from Satchel, the shared memory I use across my AI assistants. This is a short profile (who I am, how I like to talk, and what I'm in the middle of), not everything stored. Use it in this conversation, and don't ask me again for what it already answers.\n\n${handoffText(records, { messages })}`;
      }
      const open = added.has(grant.agent) || show === grant.agent;
      const a = esc(grant.agent);
      const seen = lastSeen.get(grant.agent);
      const seenBadge = seen ? `<span class="badge ok">Active ${esc(relativeTime(seen))}</span>` : "";
      const signedIn = grant.oauthRefreshId ? `<span class="badge ok">Signed in</span>` : "";
      const avatarCls = seen || grant.oauthRefreshId ? "avatar pine" : "avatar";
      return `<details class="agent" id="agent-${a}"${open ? " open" : ""}>
        <summary><div class="agent-head"><span class="${avatarCls}" aria-hidden="true">${esc(monogram(guide.name))}</span><h3>${esc(guide.name)}<span class="badge${added.has(grant.agent) ? " new" : ""}">${added.has(grant.agent) ? "New" : guide.method === "paste" ? "Copy-paste" : "MCP"}</span>${signedIn}${seenBadge}</h3></div></summary>
        <div class="body">
          ${guide.steps({ endpoint, key, urlOnly: `${endpoint}/${key}`, handoff, id: grant.agent })}
          <p class="access">${esc(accessText(grant))}</p>
          <div class="actions">
            <details class="more"><summary>Replace key</summary>
              <form method="post" action="/api/connect/manage"><input type="hidden" name="action" value="replace"><input type="hidden" name="agent" value="${a}">
                <p class="small">Makes a new secret key for ${esc(guide.name)} and stops the old one right away.</p>
                <button class="secondary">Confirm replace key</button></form>
            </details>
            <details class="more"><summary>Disconnect ${esc(guide.name)}</summary>
              <form method="post" action="/api/connect/manage"><input type="hidden" name="action" value="disconnect"><input type="hidden" name="agent" value="${a}">
                <p class="small">${esc(guide.name)} stops reaching your Satchel right away. What it already saved stays in your storage.</p>
                <button class="danger">Disconnect</button></form>
            </details>
          </div>
        </div>
      </details>`;
    }),
  );

  const addedNames = [...added].filter((a) => manifest.grants.some((g) => g.agent === a)).map(agentName);
  const banner = url.searchParams.get("welcome")
    ? `<div class="callout ok"><p><strong>You're set up.</strong> Your context lives in your own storage. Now follow the steps for each assistant below.</p></div>`
    : addedNames.length
      ? `<div class="callout ok"><p><strong>${esc(listNames(addedNames))} ${addedNames.length > 1 ? "are" : "is"} ready to connect.</strong> Follow the steps below.</p></div>`
      : "";
  const sheetUrl = isGoogleSession(session) ? `https://docs.google.com/spreadsheets/d/${esc(session.spreadsheetId)}` : "";
  const connected = manifest.grants.map((g) => g.agent);

  // Shared spaces section (with visual cards, member pills & owner remove controls)
  const spaces = manifest.spaces ?? [];
  const spaceCards = await Promise.all(
    spaces.map(async (sp) => {
      const sealed = openTarget(sp.target, deps.key);
      let live = sealed;
      let membersHtml = "";
      let isOwner = false;
      if (sealed) {
        try {
          const openedSpace = await openLinked(deps, sealed, manifest.owner?.memberId);
          if (openedSpace.movedTarget) {
            await satchel.linkSpace({ ...sp, target: openedSpace.movedTarget }).catch(() => undefined);
            live = openTarget(openedSpace.movedTarget, deps.key) ?? live;
          }
          const sm = await openedSpace.adapter.getManifest();
          const meId = manifest.owner?.memberId;
          const members = sm?.members ?? [];
          isOwner = Boolean(meId && members.some((m) => m.memberId === meId && m.role === "owner"));
          if (members.length) {
            membersHtml = `<div class="member-list">${members
              .map((m) => {
                const pill = `<span class="member-pill"><span class="member-init" aria-hidden="true">${esc(monogram(m.name))}</span><span>${esc(m.name)}</span><span class="member-role">${esc(m.role)}</span></span>`;
                if (!isOwner || m.memberId === meId) return pill;
                return `${pill}<details class="more" style="display:inline-block;margin:0"><summary>Remove</summary>
                  <form method="post" action="/api/connect/manage" style="margin-top:6px">
                    <input type="hidden" name="action" value="remove-member">
                    <input type="hidden" name="spaceId" value="${esc(sp.id)}">
                    <input type="hidden" name="memberId" value="${esc(m.memberId)}">
                    <input type="email" name="email" placeholder="Optional: their Google email to also revoke Drive access">
                    <button class="danger" style="margin-top:6px">Remove ${esc(m.name)}</button>
                  </form>
                </details>`;
              })
              .join("")}</div>`;
          }
        } catch {
          // Space temporarily unreachable; still render the link and leave button.
        }
      }
      const joinUrl =
        live?.kind === "google-sheets"
          ? `${deps.baseUrl}/api/connect/join?space=${encodeURIComponent(live.spreadsheetId)}&title=${encodeURIComponent(sp.name)}`
          : "";
      const where =
        live?.kind === "postgres"
          ? `<p class="small">This space is in Postgres.</p>`
          : live?.kind === "google-sheets"
            ? `<details class="more"><summary>Move this space to Postgres</summary>
                <form method="post" action="/api/connect/manage">
                  <input type="hidden" name="action" value="move-space"><input type="hidden" name="space" value="${esc(sp.id)}">
                  <p class="small">Only the space's owner can move it. Everyone else gets their own database login, and their assistants follow on the next request.</p>
                  <label for="pg-url-${esc(sp.id)}">Your connection URL</label><input id="pg-url-${esc(sp.id)}" name="url" type="password" required autocomplete="off" spellcheck="false" placeholder="postgresql://postgres.yourref:password@aws-0-us-east-1.pooler.supabase.com:5432/postgres">
                  <button class="secondary">Move ${esc(sp.name)}</button>
                </form>
              </details>`
            : "";
      const leaveBtn = !isOwner
        ? `<details class="more" style="margin:0"><summary>Leave space</summary>
            <form method="post" action="/api/connect/manage">
              <input type="hidden" name="action" value="leave-space">
              <input type="hidden" name="spaceId" value="${esc(sp.id)}">
              <p class="small">Disconnects your assistants from ${esc(sp.name)}. Your own private Satchel is untouched.</p>
              <button class="danger">Leave ${esc(sp.name)}</button>
            </form>
          </details>`
        : "";
      const targetBadge =
        live?.kind === "postgres"
          ? `<span class="badge ok">Postgres</span>`
          : live?.kind === "github"
            ? `<span class="badge ok">GitHub</span>`
            : `<span class="badge">Google Sheet</span>`;
      return `<div class="space-card">
        <div class="space-card-head">
          <div>
            <strong>${esc(sp.name)}</strong> ${targetBadge} <span class="badge">${esc(sp.id)}</span>
          </div>
          ${leaveBtn}
        </div>
        ${membersHtml}
        ${joinUrl ? `<div style="margin-top:10px">${field("Invite link", joinUrl)}</div>` : ""}
        ${where}
      </div>`;
    }),
  );
  const spacesHtml = spaceCards.length
    ? spaceCards.join("")
    : `<div class="card"><p class="muted" style="margin:0">No shared spaces yet. Create one to collaborate with family or teammates, or join with an invite link.</p></div>`;

  // Conflicts with 1-click inline resolution
  const conflictsHtml = openConflicts.length
    ? `<div class="callout warn">
        <p><strong>${openConflicts.length} unresolved conflict${openConflicts.length > 1 ? "s" : ""}</strong> — two edits raced on the same record. Choose which version to keep:</p>
        ${openConflicts
          .slice(0, 5)
          .map(
            (c) => `<div class="card" style="margin:10px 0">
              <p><strong>${esc(c.proposed.title)}</strong> <span class="small">(${esc(c.agent)} · ${esc(relativeTime(c.at))})</span></p>
              <p class="small"><strong>Current:</strong> ${esc(c.current?.title ?? "(deleted)")}${c.current?.body ? ` — ${esc(c.current.body.slice(0, 140))}` : ""}</p>
              <p class="small"><strong>Proposed:</strong> ${esc(c.proposed.title)}${c.proposed.body ? ` — ${esc(c.proposed.body.slice(0, 140))}` : ""}</p>
              <div class="actions" style="margin-top:10px;padding-top:10px">
                <form method="post" action="/api/connect/manage">
                  <input type="hidden" name="action" value="resolve-conflict">
                  <input type="hidden" name="recordId" value="${esc(c.proposed.id)}">
                  <input type="hidden" name="choice" value="current">
                  <button class="secondary">Keep current</button>
                </form>
                <form method="post" action="/api/connect/manage">
                  <input type="hidden" name="action" value="resolve-conflict">
                  <input type="hidden" name="recordId" value="${esc(c.proposed.id)}">
                  <input type="hidden" name="choice" value="proposed">
                  <input type="hidden" name="conflictAt" value="${esc(c.at)}">
                  <button>Accept proposed</button>
                </form>
              </div>
            </div>`,
          )
          .join("")}
      </div>`
    : "";

  // Guided "First sync" check on welcome or before any assistant has written
  const firstSyncHtml =
    url.searchParams.get("welcome") || (manifest.grants.length > 0 && lastSeen.size === 0)
      ? `<div class="card">
          <h3>Test your first sync</h3>
          <p class="small">After pasting your key into an assistant, send this prompt to confirm it can reach Satchel:</p>
          ${field("Test prompt", "Check Satchel and save a preference that I prefer aisle seats.")}
          <div class="primary-row" style="margin-top:12px">
            <a href="/api/connect/manage"><button type="button" class="secondary">Check if it worked</button></a>
            ${lastSeen.size > 0 ? `<span class="badge ok">Connected ✓</span>` : `<span class="small">Waiting for first write from an assistant…</span>`}
          </div>
        </div>`
      : "";

  // Recent activity with 1-click Undo
  const recentEvents = [...log]
    .filter((e) => (e.action === "create" || e.action === "update") && e.record && e.recordType !== "message")
    .slice(-8)
    .reverse();
  const activityHtml = recentEvents.length
    ? `<div class="card">${recentEvents
        .map(
          (e) => `<div class="space-row">
            <div>
              <strong>${esc(e.record!.title)}</strong>
              <span class="badge">${esc(e.agent)}</span>
              <span class="small"> ${esc(e.action)}d ${esc(relativeTime(e.at))} (v${e.version})</span>
            </div>
            ${
              e.version > 1
                ? `<form method="post" action="/api/connect/manage" style="margin:0">
                    <input type="hidden" name="action" value="undo-event">
                    <input type="hidden" name="recordId" value="${esc(e.recordId)}">
                    <input type="hidden" name="version" value="${e.version}">
                    <button class="secondary" style="padding:4px 10px;font-size:13px">Undo</button>
                  </form>`
                : ""
            }
          </div>`,
        )
        .join("")}</div>`
    : `<p class="muted">No recent writes yet.</p>`;

  const suggestions = allRecords
    .filter(isCaptureSuggestion)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, 30);
  const suggestionsHtml = suggestions.length
    ? `<h2>Suggestions to review</h2>
       <p class="small">An assistant captured these from a conversation. They stay suggestions until you confirm them. Dismissing removes them from your storage.</p>
       <form method="post" action="/api/connect/manage" class="card">
         <input type="hidden" name="action" value="review-suggestions">
         ${suggestions
           .map((s) => {
             const quote = quoteFromBody(s.body) ?? "";
             return `<label class="suggest">
               <span class="suggest-row"><input type="checkbox" name="ids" value="${esc(s.id)}" checked>
                 <strong>${esc(s.title)}</strong>
                 <span class="badge">${esc(s.type)}</span>
                 ${s.sensitivity === "private" ? `<span class="badge">private</span>` : ""}
                 <span class="small">${esc(s.source.agent)} · ${esc(relativeTime(s.updatedAt))}</span>
               </span>
               ${quote ? `<span class="small">From the conversation: ${esc(quote)}</span>` : ""}
             </label>`;
           })
           .join("")}
         <div class="actions">
           <button name="decision" value="confirm">Confirm selected</button>
           <button name="decision" value="dismiss" class="danger">Dismiss selected</button>
         </div>
       </form>`
    : "";

  const activeRecords = allRecords.filter((r) => !isCaptureSuggestion(r));
  const threads: ThreadRecord[] = [];
  for (const r of activeRecords) {
    if (r.type === "thread" && threads.length < 4) threads.push(r);
  }
  const prefs = activeRecords.filter((r) => r.type === "preference").slice(0, 12);
  const memories = activeRecords.filter((r) => r.type === "memory").slice(0, 6);
  const contextHtml =
    threads.length || prefs.length || memories.length
      ? `<div class="context-grid">
          ${threads
            .map(
              (t) => `<div class="context-card">
                <h4>${esc(t.title)}</h4>
                ${
                  t.decided.length
                    ? `<div class="chip-group"><span class="chip-label decided">Decided</span><ul>${t.decided.slice(0, 3).map((d) => `<li>${esc(d)}</li>`).join("")}</ul></div>`
                    : ""
                }
                ${
                  t.open.length
                    ? `<div class="chip-group"><span class="chip-label open">Open</span><ul>${t.open.slice(0, 2).map((o) => `<li>${esc(o)}</li>`).join("")}</ul></div>`
                    : ""
                }
                ${t.next ? `<div class="next">Next: ${esc(t.next)}</div>` : ""}
              </div>`,
            )
            .join("")}
          ${
            prefs.length
              ? `<div class="context-card"><h4>Preferences</h4><div class="pref-pills">${prefs
                  .map((p) => `<span class="pref-pill${p.sensitivity === "private" ? " private" : ""}">${esc(p.title)}</span>`)
                  .join("")}</div></div>`
              : ""
          }
          ${
            memories.length
              ? `<div class="context-card"><h4>Recent memories</h4><ul>${memories.map((m) => `<li>${esc(m.title)}</li>`).join("")}</ul></div>`
              : ""
          }
        </div>`
      : `<div class="card"><p class="muted" style="margin:0">Nothing saved yet. Use Quick add above, or tell a connected assistant something about your preferences or current plans.</p></div>`;

  const lede =
    session.kind === "postgres"
      ? `Everything your assistants share lives in your own Postgres database (<strong>${esc(postgresLabel(session.url, session.schema ?? "satchel"))}</strong>).`
      : session.kind === "github"
        ? `Everything your assistants share lives in your GitHub repo <a href="https://github.com/${esc(session.owner)}/${esc(session.repo)}" target="_blank" rel="noopener">${esc(session.owner)}/${esc(session.repo)}</a>.`
        : moved
          ? `Everything your assistants share lives in your own database (${esc(moved.label ?? "Postgres")}), since ${esc(moved.at.slice(0, 10))}. <a href="${sheetUrl}" target="_blank" rel="noopener">Your old sheet</a> stays in your Drive as a backup, frozen at the move.`
          : `Everything your assistants share lives in <a href="${sheetUrl}" target="_blank" rel="noopener">your Satchel storage</a>, in your own Google Drive.`;

  const storageBadge =
    session.kind === "postgres"
      ? `Postgres · ${postgresLabel(session.url, session.schema ?? "satchel")}`
      : session.kind === "github"
        ? `GitHub · ${session.owner}/${session.repo}`
        : moved
          ? `Postgres · ${moved.label ?? "Postgres"}`
          : "Google Drive";

  const byId = new Map<string, ContextRecord>();
  for (const r of [...allRecords, ...retired]) byId.set(r.id, r);
  const retiredBy = new Map<string, { agent: string; at: string }>();
  for (const e of log) {
    if ((e.action === "supersede" || e.action === "forget") && e.recordId) retiredBy.set(e.recordId, { agent: e.agent, at: e.at });
  }
  const retiredRows = [...retired].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, 20);
  const historyHtml = retiredRows.length
    ? `<div class="card">${retiredRows
        .map((r) => {
          const who = retiredBy.get(r.id);
          const replaced = r.supersededBy ? byId.get(r.supersededBy) : undefined;
          const label = r.forgottenAt ? "Forgotten" : "Superseded";
          const detail = [
            who ? `by ${who.agent}` : "",
            who ? relativeTime(who.at) : relativeTime(r.updatedAt),
            r.sensitivity === "private" ? "private" : "",
            replaced ? `replaced by “${replaced.title}”` : r.supersededBy ? `replaced by ${r.supersededBy}` : "",
          ]
            .filter(Boolean)
            .join(" · ");
          return `<div class="space-row">
            <div>
              <strong>${esc(r.title)}</strong>
              <span class="badge">${label}</span>
              <div class="small">${esc(detail)}</div>
              ${r.body && r.body.trim() && r.body.trim() !== r.title ? `<div class="small">${esc(r.body.trim().slice(0, 140))}</div>` : ""}
            </div>
            <form method="post" action="/api/connect/manage" style="margin:0">
              <input type="hidden" name="action" value="restore">
              <input type="hidden" name="recordId" value="${esc(r.id)}">
              <input type="hidden" name="version" value="${r.version}">
              <button class="secondary" style="padding:4px 10px;font-size:13px">Restore</button>
            </form>
          </div>`;
        })
        .join("")}${retired.length > retiredRows.length ? `<p class="small">And ${retired.length - retiredRows.length} more in your storage.</p>` : ""}</div>`
    : `<p class="muted">Nothing superseded or forgotten. When an assistant replaces a fact, or forgets one, it shows up here and you can restore it.</p>`;

  const attentionCount = openConflicts.length + suggestions.length;
  const activeCount = activeRecords.length;
  const defaultTab: "context" | "assistants" =
    added.size > 0 || url.searchParams.has("welcome") || Boolean(show) ? "assistants" : "context";
  const isTab = (t: "context" | "assistants" | "spaces" | "history") => defaultTab === t;

  const statusStripHtml = `<div class="status-strip" aria-label="Satchel status">
    <span class="stat-pill storage"><span class="stat-dot" aria-hidden="true"></span>${esc(storageBadge)}</span>
    <button type="button" class="stat-pill" data-goto-tab="assistants">${manifest.grants.length} Assistant${manifest.grants.length === 1 ? "" : "s"}</button>
    <button type="button" class="stat-pill" data-goto-tab="spaces">${spaces.length} Space${spaces.length === 1 ? "" : "s"}</button>
    <button type="button" class="stat-pill" data-goto-tab="context">${activeCount} Active item${activeCount === 1 ? "" : "s"}</button>
    ${
      attentionCount > 0
        ? `<button type="button" class="stat-pill warn" data-goto-tab="context"><span class="stat-dot" aria-hidden="true"></span>${attentionCount} to review</button>`
        : ""
    }
  </div>`;

  const quickAddHtml = `<form method="post" action="/api/connect/manage" class="quick-add">
    <input type="hidden" name="action" value="quick-add">
    <div class="quick-add-label"><span>Quick add to your Satchel</span><span class="small">Saved immediately for all assistants</span></div>
    <div class="quick-row">
      <select name="kind" aria-label="Item type">
        <option value="preference">Preference</option>
        <option value="memory">Memory</option>
      </select>
      <input name="text" required maxlength="400" placeholder="e.g. I'm vegetarian, Prefer window seats, Flying to Tokyo in May…">
      <button type="submit">Save</button>
    </div>
  </form>`;

  return html(
    `<h1>Your Satchel</h1>
     <p class="lede">${lede}</p>
     ${statusStripHtml}
     ${banner}
     ${okMsg ? `<div class="callout ok"><p>${esc(okMsg)}</p></div>` : ""}
     ${done ? `<div class="callout ok"><p>${esc(done)}</p></div>` : ""}
     ${notice ? `<div class="callout warn"><p>${esc(notice)}</p></div>` : ""}

     <div class="tabs" role="tablist" aria-label="Manage Satchel" data-tabs>
       <button type="button" class="tab-btn${isTab("context") ? " active" : ""}" role="tab" aria-selected="${isTab("context")}" data-tab="context">
         Context <span class="tab-count${attentionCount > 0 ? " warn" : ""}">${attentionCount > 0 ? attentionCount : activeCount}</span>
       </button>
       <button type="button" class="tab-btn${isTab("assistants") ? " active" : ""}" role="tab" aria-selected="${isTab("assistants")}" data-tab="assistants">
         Assistants <span class="tab-count">${manifest.grants.length}</span>
       </button>
       <button type="button" class="tab-btn${isTab("spaces") ? " active" : ""}" role="tab" aria-selected="${isTab("spaces")}" data-tab="spaces">
         Shared Spaces <span class="tab-count">${spaces.length}</span>
       </button>
       <button type="button" class="tab-btn${isTab("history") ? " active" : ""}" role="tab" aria-selected="${isTab("history")}" data-tab="history">
         History &amp; Storage${retired.length ? ` <span class="tab-count">${retired.length}</span>` : ""}
       </button>
     </div>

     <section class="tab-panel" data-panel="context" role="tabpanel"${isTab("context") ? "" : " hidden"}>
       ${conflictsHtml}
       ${suggestionsHtml}
       ${firstSyncHtml}
       ${quickAddHtml}
       <h2>Active context</h2>
       ${contextHtml}
     </section>

     <section class="tab-panel" data-panel="assistants" role="tabpanel"${isTab("assistants") ? "" : " hidden"}>
       <h2>Your assistants</h2>
       ${cards.length ? cards.join("") : `<p class="muted">No assistants connected yet. Add one below.</p>`}
       <h2>Add an assistant</h2>
       <form method="post" action="/api/connect/manage" class="card">
         <input type="hidden" name="action" value="add">
         ${agentPicker({ exclude: connected })}
         <div class="primary-row"><button>Connect</button></div>
       </form>
     </section>

     <section class="tab-panel" data-panel="spaces" role="tabpanel"${isTab("spaces") ? "" : " hidden"}>
       <div class="section-head">
         <h2>Shared spaces</h2>
         <div class="section-actions">
           <a class="pill-link primary" href="/api/connect/space">+ Create space</a>
           <a class="pill-link" href="/api/connect/join">Join invite</a>
         </div>
       </div>
       ${spacesHtml}
     </section>

     <section class="tab-panel" data-panel="history" role="tabpanel"${isTab("history") ? "" : " hidden"}>
       <h2>Recent activity</h2>
       ${activityHtml}
       <h2>No longer current</h2>
       <p class="small">Superseded and forgotten records stay in your storage. Assistants don't see them. Restore one if you still want it.</p>
       ${historyHtml}
       ${isGoogleSession(session) ? storageSection(moved) : ""}
       <h2>More</h2>
       <p><a href="/docs/">Read the docs</a> for tips, self-hosting, and troubleshooting.</p>
       <p class="small">If you think a key leaked, use <strong>Replace key</strong> on that assistant. To stop every key at once, remove Satchel in your <a href="https://myaccount.google.com/connections" target="_blank" rel="noopener">Google account connections</a>.</p>
     </section>`,
    200,
    [],
    `<form method="post" action="/api/connect/manage"><input type="hidden" name="action" value="signout"><button type="submit">Sign out</button></form>`,
  );
}

async function manageAction(req: Request, deps: ConnectDeps): Promise<Response> {
  // SameSite=Lax keeps the session cookie off cross-site posts; refuse a foreign Origin too.
  if (!isAllowedOrigin(req, deps.baseUrl)) return html(`<h1>Request refused</h1>`, 403);
  const form = await req.formData();
  const action = String(form.get("action") ?? "");
  if (action === "signout") return redirect("/api/connect/manage?signedout=1", [clearSession]);
  const session = readSession(req, deps);
  if (!session) return signedOut();
  let opened: { satchel: Satchel; google?: GoogleSession };
  try {
    opened = await openSession(deps, session);
  } catch {
    return html(`<h1>Your session expired</h1><p><a href="/api/connect">Connect again</a></p>`, 200, [clearSession]);
  }
  const { satchel, google } = opened;
  const manifest = await satchel.manifest();
  const back = (q: Record<string, string> = {}, hash = "") => {
    const frag = q.show ? `#agent-${q.show}` : hash ? `#${hash}` : "";
    return redirect(`/api/connect/manage${Object.keys(q).length ? `?${new URLSearchParams(q)}` : ""}${frag}`);
  };

  if (action === "quick-add") {
    const text = clean(String(form.get("text") ?? ""), 400);
    const rawKind = String(form.get("kind") ?? "preference");
    const type = rawKind === "memory" ? "memory" : "preference";
    if (!text) return back({ notice: "Type something to save to your Satchel." }, "context");
    const sensitivity = textLooksPrivate(text) ? ("private" as const) : ("normal" as const);
    const title = text.length > 80 ? `${text.slice(0, 77)}…` : text;
    const body = text.length > 80 ? text : undefined;
    await satchel.write(
      type === "memory"
        ? { type: "memory", kind: "semantic", title, ...(body ? { body } : {}), status: "confirmed", sensitivity }
        : { type: "preference", title, ...(body ? { body } : {}), status: "confirmed", sensitivity },
      { agent: USER, confirmedBy: "user" },
    );
    return back({ ok: `Saved ${type}: "${title}".` }, "context");
  }

  if (action === "add") {
    const agents = agentsFrom(form).filter((a) => !manifest.grants.some((g) => g.agent === a));
    if (!agents.length) return back({ notice: "Pick an assistant that isn't connected yet." }, "assistants");
    for (const a of agents) await satchel.grant(newGrant(a));
    return back({ added: agents.join(",") }, "assistants");
  }
  if (action === "move") {
    if (!google || !isGoogleSession(session)) return back({ notice: "Already using direct storage." }, "history");
    return moveAction(form, deps, google, session);
  }
  if (action === "move-space") {
    if (!google || !isGoogleSession(session)) return back({ notice: "Move to Postgres applies to Google Sheets spaces." }, "spaces");
    return moveSpaceAction(form, deps, google, session);
  }
  if (action === "leave-space") {
    const spaceId = String(form.get("spaceId") ?? "");
    const link = (manifest.spaces ?? []).find((s) => s.id === spaceId);
    if (!link) return back({ notice: "That shared space isn't linked anymore." }, "spaces");
    await leaveSpace({
      priv: satchel,
      spaceId,
      key: deps.key,
      openSpace: async (target) => (await openAny(deps, target)).adapter,
    });
    return back({ ok: `Left "${link.name}". Your private Satchel is untouched.` }, "spaces");
  }
  if (action === "remove-member") {
    const spaceId = String(form.get("spaceId") ?? "");
    const memberId = String(form.get("memberId") ?? "");
    const email = clean(String(form.get("email") ?? ""), 120);
    const link = (manifest.spaces ?? []).find((s) => s.id === spaceId);
    if (!link) return back({ notice: "That shared space isn't linked anymore." }, "spaces");
    const target = openTarget(link.target, deps.key);
    if (!target) return back({ notice: "That space's access can't be read. Join it again." }, "spaces");
    const opened = await openLinked(deps, target, manifest.owner?.memberId);
    if (opened.movedTarget) await satchel.linkSpace({ ...link, target: opened.movedTarget }).catch(() => undefined);
    const shared = new Satchel(opened.adapter);
    await shared.removeMember(memberId);
    let driveNote = "";
    if (email && EMAIL.test(email) && google?.unshare && target.kind === "google-sheets") {
      await google.unshare(target.spreadsheetId, email).catch(() => {
        driveNote = " (Couldn't revoke Google Drive sharing automatically — remove them in Drive too.)";
      });
    }
    return back({ ok: `Removed member from "${link.name}".${driveNote}` }, "spaces");
  }
  if (action === "resolve-conflict") {
    const recordId = String(form.get("recordId") ?? "");
    const choice = String(form.get("choice") ?? "");
    const conflictAt = String(form.get("conflictAt") ?? "");
    const current = await satchel.storage.get(recordId);
    if (choice === "current") {
      if (!current || current.type === "message") return back({ notice: "Conflict is already resolved." }, "context");
      await satchel.write({ id: current.id, type: current.type, title: current.title }, { agent: USER, ifVersion: current.version });
      return back({ ok: `Kept current version of "${current.title}".` }, "context");
    }
    if (choice === "proposed") {
      const open = await satchel.conflicts();
      const match = open.find((c) => c.proposed.id === recordId && (!conflictAt || c.at === conflictAt));
      if (!match || match.proposed.type === "message") return back({ notice: "Conflict is already resolved." }, "context");
      const p = match.proposed;
      await satchel.write(
        {
          id: p.id,
          type: p.type,
          title: p.title,
          body: p.body,
          status: p.status,
          sensitivity: p.sensitivity,
          ...(p.type === "memory" ? { kind: p.kind } : {}),
          ...(p.type === "thread" ? { decided: p.decided, open: p.open, next: p.next, assignee: p.assignee, citations: p.citations ?? {} } : {}),
        },
        { agent: USER, ifVersion: current?.version ?? 0, confirmedBy: p.status === "confirmed" ? "user" : undefined },
      );
      return back({ ok: `Accepted proposed version of "${p.title}".` }, "context");
    }
    return back({}, "context");
  }
  if (action === "restore") {
    const recordId = String(form.get("recordId") ?? "");
    const ver = Number(form.get("version") ?? "0");
    try {
      const result = await satchel.restore(recordId, { agent: USER, ifVersion: ver });
      const again = result.status === "replayed" ? "Already restored" : "Restored";
      return back({ ok: `${again} "${result.record.title}". Assistants can see it again.` }, "history");
    } catch (err) {
      if (err instanceof ValidationError) return back({ notice: err.message }, "history");
      if (err instanceof VersionConflictError) return back({ notice: "That record changed. Refresh and try again." }, "history");
      throw err;
    }
  }
  if (action === "review-suggestions") {
    const decision = String(form.get("decision") ?? "");
    if (decision !== "confirm" && decision !== "dismiss") return back({}, "context");
    const ids = form.getAll("ids").map((value) => String(value)).filter(Boolean);
    if (!ids.length) return back({ notice: "Select at least one suggestion." }, "context");
    const result = await reviewSuggestions(satchel, ids, decision);
    const verb = decision === "confirm" ? "Confirmed" : "Dismissed";
    const extra = result.skipped.length ? ` ${result.skipped.length} left unchanged.` : "";
    return back({ ok: `${verb} ${result.done.length} suggestion${result.done.length === 1 ? "" : "s"}.${extra}` }, "context");
  }
  if (action === "undo-event") {
    const recordId = String(form.get("recordId") ?? "");
    const ver = Number(form.get("version") ?? "0");
    const hist = await satchel.history(recordId);
    const prev = [...hist].reverse().find((e) => (e.action === "create" || e.action === "update") && e.version < ver && e.record);
    const current = await satchel.storage.get(recordId);
    if (!prev?.record || !current || prev.record.type === "message") {
      return back({ notice: "Nothing earlier to undo for that record." }, "history");
    }
    const r = prev.record;
    try {
      await satchel.write(
        {
          id: r.id,
          type: r.type,
          title: r.title,
          body: r.body,
          status: r.status,
          sensitivity: r.sensitivity,
          ...(r.type === "memory" ? { kind: r.kind } : {}),
          ...(r.type === "thread" ? { decided: r.decided, open: r.open, next: r.next, assignee: r.assignee, citations: r.citations ?? {} } : {}),
        },
        { agent: USER, ifVersion: current.version, confirmedBy: r.status === "confirmed" ? "user" : undefined },
      );
    } catch (err) {
      if (err instanceof ValidationError) return back({ notice: err.message }, "history");
      if (err instanceof VersionConflictError) return back({ notice: "That record changed. Refresh and try again." }, "history");
      throw err;
    }
    return back({ ok: `Undid change on "${r.title}" (restored v${prev.version}).` }, "history");
  }
  const agent = agentId(String(form.get("agent") ?? "")) ?? "";
  const grant = manifest.grants.find((g) => g.agent === agent);
  if (!grant) return back({ notice: "That assistant isn't connected." }, "assistants");
  const name = grant.label || agentName(agent);
  if (action === "replace") {
    await satchel.grant({ ...grant, tokenId: newKeyId() });
    return back({ show: agent, ok: `${name} has a new key. The old one stopped working, so paste the new one into ${name}.` });
  }
  if (action === "disconnect") {
    await satchel.revoke(agent);
    return back({ ok: `${name} is disconnected. What it saved is still in your storage.` }, "assistants");
  }
  if (action === "note") {
    const text = String(form.get("text") ?? "").trim().slice(0, 4000);
    if (!text) return back({ show: agent });
    try {
      const captured = await captureFacts(satchel, { text }, { agent });
      const saved = captured.items.filter((item) => item.status === "suggested").length;
      const duplicates = captured.items.some((item) => item.status === "duplicate");
      if (saved > 0 || duplicates) {
        const ok = saved
          ? `Saved ${saved} suggestion${saved === 1 ? "" : "s"} from ${name}. Confirm or dismiss them below.`
          : `${name}'s note is already in Satchel.`;
        return back({ show: agent, ok });
      }
    } catch (err) {
      if (!(err instanceof AccessDeniedError) && !(err instanceof ValidationError)) throw err;
    }
    const firstLine = text.split("\n")[0].replace(/^[#*\s-]+/, "").trim();
    const title = (firstLine.length > 80 ? `${firstLine.slice(0, 77)}…` : firstLine) || `Note from ${name}`;
    const sensitivity = textLooksPrivate(text) ? "private" as const : "normal" as const;
    try {
      await satchel.write({ type: "memory", kind: "semantic", title, body: text, sensitivity }, { agent });
    } catch (err) {
      if (!(err instanceof AccessDeniedError)) throw err;
      await satchel.write({ type: "memory", kind: "semantic", title, body: `From ${name}:\n\n${text}`, sensitivity }, { agent: USER });
    }
    return back({ show: agent, ok: `Saved ${name}'s note to Satchel. Your other assistants will see it.` });
  }
  return back();
}

const spaceForm = (
  vals: {
    space?: string;
    name?: string;
    invite?: string;
    role?: "editor" | "reader";
    signedIn?: boolean;
    activeTab?: "google" | "postgres" | "github";
    error?: string;
  } = {},
  status = 200,
) => {
  const tab = vals.activeTab ?? "google";
  const panel = (id: "google" | "postgres" | "github") => (tab === id ? "" : " hidden");
  const sel = (id: "google" | "postgres" | "github") => (tab === id ? ' aria-selected="true"' : ' aria-selected="false"');
  return html(
    `<h1>Create a shared space</h1>
    <p class="lede">A shared space is a separate store — in <strong>Google Sheets</strong>, <strong>Postgres</strong>, or a <strong>GitHub repo</strong> — that your assistants and the people you invite can all use. Nothing from your own Satchel goes there unless you ask.</p>
    ${vals.error ? `<div class="callout warn"><p>${esc(vals.error)}</p></div>` : ""}
    <div class="switcher" role="tablist" aria-label="Choose space storage" data-switcher="space-storage">
      <button type="button" role="tab" data-panel="sp-google"${sel("google")}>Google Sheets</button>
      <button type="button" role="tab" data-panel="sp-postgres"${sel("postgres")}>Postgres</button>
      <button type="button" role="tab" data-panel="sp-github"${sel("github")}>GitHub Repo</button>
    </div>

    <div id="sp-google" class="switch-panel" role="tabpanel"${panel("google")}>
      <form method="get" action="/api/connect" class="card">
        <input type="hidden" name="action" value="create-space">
        <label for="space">Space name</label><input id="space" name="space" required maxlength="60" placeholder="Home" value="${esc(vals.space ?? "")}">
        <label for="name">Your name, as others will see it</label><input id="name" name="name" required maxlength="60" value="${esc(vals.name ?? "")}">
        <label for="invite">Invite by email (comma separated)</label><input id="invite" name="invite" placeholder="alex@example.com" value="${esc(vals.invite ?? "")}">
        <label for="role">Permission for invited people</label>
        <select id="role" name="role">
          <option value="editor"${vals.role !== "reader" ? " selected" : ""}>Editor — can read and write</option>
          <option value="reader"${vals.role === "reader" ? " selected" : ""}>Reader — read-only</option>
        </select>
        <div class="primary-row"><button>${vals.signedIn ? "Create shared space" : "Sign in with Google and create"}</button></div>
      </form>
    </div>

    <div id="sp-postgres" class="switch-panel" role="tabpanel"${panel("postgres")}>
      <form method="post" action="/api/connect/space" class="card">
        <input type="hidden" name="backend" value="postgres">
        <p class="small">Store this shared space in your own Postgres database (Supabase, Neon, or self-hosted) — no Google account required.</p>
        <label for="pg-space">Space name</label><input id="pg-space" name="space" required maxlength="60" placeholder="Home" value="${esc(vals.space ?? "")}">
        <label for="pg-name">Your name, as others will see it</label><input id="pg-name" name="name" required maxlength="60" value="${esc(vals.name ?? "")}">
        <label for="pg-sp-url">Postgres connection URL</label><input id="pg-sp-url" name="url" type="password" required placeholder="postgres://user:pass@host:5432/dbname?sslmode=require">
        <label for="pg-sp-schema">Schema <span class="muted">(optional, e.g. space_home)</span></label><input id="pg-sp-schema" name="schema" maxlength="63" placeholder="space_home">
        <div class="primary-row"><button>Create Postgres space</button></div>
      </form>
    </div>

    <div id="sp-github" class="switch-panel" role="tabpanel"${panel("github")}>
      <form method="post" action="/api/connect/space" class="card">
        <input type="hidden" name="backend" value="github">
        <p class="small">Store this shared space as plain Markdown files in a private GitHub repo. Add teammates or family as repo collaborators so they can join.</p>
        <label for="gh-space">Space name</label><input id="gh-space" name="space" required maxlength="60" placeholder="Home" value="${esc(vals.space ?? "")}">
        <label for="gh-name">Your name, as others will see it</label><input id="gh-name" name="name" required maxlength="60" value="${esc(vals.name ?? "")}">
        <label for="gh-sp-repo">Repository (owner/repo)</label><input id="gh-sp-repo" name="repo" required placeholder="yourname/home-satchel">
        <label for="gh-sp-token">GitHub Personal Access Token</label><input id="gh-sp-token" name="token" type="password" required placeholder="github_pat_…">
        <label for="gh-sp-branch">Branch <span class="muted">(optional)</span></label><input id="gh-sp-branch" name="branch" placeholder="main">
        <div class="primary-row"><button>Create GitHub space</button></div>
      </form>
    </div>`,
    status,
  );
};

const joinForm = (
  url: URL,
  opts: { signedIn?: boolean; activeTab?: "google" | "postgres" | "github"; error?: string } = {},
) => {
  const space = url.searchParams.get("space") ?? "";
  const title = clean(url.searchParams.get("title"), 60);
  const from = clean(url.searchParams.get("from"), 60);
  const hasSpace = SHEET_ID.test(space);
  const tab = opts.activeTab ?? "google";
  const panel = (id: "google" | "postgres" | "github") => (tab === id ? "" : " hidden");
  const sel = (id: "google" | "postgres" | "github") => (tab === id ? ' aria-selected="true"' : ' aria-selected="false"');
  const heading = title ? `Join “${esc(title)}”` : "Join a shared space";
  const sub =
    from && title
      ? `${esc(from)} invited you to <strong>${esc(title)}</strong>. Sign in with Google, then pick the shared sheet in the picker so Satchel can open that one file.`
      : "Join a shared space stored in <strong>Google Sheets</strong>, <strong>Postgres</strong>, or a <strong>GitHub repo</strong>.";
  return html(`<h1>${heading}</h1>
    <p class="lede">${sub}</p>
    ${opts.error ? `<div class="callout warn"><p>${esc(opts.error)}</p></div>` : ""}
    ${
      hasSpace
        ? ""
        : `<div class="switcher" role="tablist" aria-label="Choose space storage" data-switcher="join-storage">
            <button type="button" role="tab" data-panel="jn-google"${sel("google")}>Google Sheets</button>
            <button type="button" role="tab" data-panel="jn-postgres"${sel("postgres")}>Postgres</button>
            <button type="button" role="tab" data-panel="jn-github"${sel("github")}>GitHub Repo</button>
          </div>`
    }

    <div id="jn-google" class="switch-panel" role="tabpanel"${panel("google")}>
      <div class="callout">
        <strong>What happens next</strong>
        <ol>
          <li>You sign in with Google. While Satchel is in testing, Google says it <em>hasn't verified this app</em>: choose <strong>Advanced</strong>, then <strong>Go to Satchel</strong>.</li>
          <li>A Google Picker opens so you can select the shared sheet${title ? ` (<strong>Satchel: ${esc(title)}</strong>)` : ""} — Satchel never sees anything else in your Drive.</li>
        </ol>
      </div>
      <form method="get" action="/api/connect/join" class="card">
        ${
          hasSpace
            ? `<input type="hidden" name="space" value="${esc(space)}">`
            : `<label for="space">Invite link or shared sheet ID</label><input id="space" name="space" required maxlength="300" placeholder="Paste the invite link you received">`
        }
        <label for="name">Your name, as others will see it</label><input id="name" name="name" required maxlength="60" placeholder="Alex">
        <div class="primary-row"><button>Sign in with Google</button></div>
      </form>
    </div>

    <div id="jn-postgres" class="switch-panel" role="tabpanel"${panel("postgres")}>
      <form method="post" action="/api/connect/join" class="card">
        <input type="hidden" name="backend" value="postgres">
        <p class="small">Paste the Postgres connection URL and schema shared with you. Requires an active Satchel session (<a href="/api/connect">connect yours first</a> if you haven't yet).</p>
        <label for="jn-pg-url">Postgres connection URL</label><input id="jn-pg-url" name="url" type="password" required placeholder="postgres://member:pass@host:5432/dbname?sslmode=require">
        <label for="jn-pg-schema">Schema</label><input id="jn-pg-schema" name="schema" required maxlength="63" placeholder="space_home">
        <label for="jn-pg-name">Your name, as others will see it</label><input id="jn-pg-name" name="name" required maxlength="60" placeholder="Alex">
        <div class="primary-row"><button>Join Postgres space</button></div>
      </form>
    </div>

    <div id="jn-github" class="switch-panel" role="tabpanel"${panel("github")}>
      <form method="post" action="/api/connect/join" class="card">
        <input type="hidden" name="backend" value="github">
        <p class="small">Enter the shared GitHub repository you were invited to and your fine-grained Personal Access Token (<strong>Contents: Read and write</strong>).</p>
        <label for="jn-gh-repo">Repository (owner/repo)</label><input id="jn-gh-repo" name="repo" required placeholder="yourname/home-satchel">
        <label for="jn-gh-token">GitHub Personal Access Token</label><input id="jn-gh-token" name="token" type="password" required placeholder="github_pat_…">
        <label for="jn-gh-branch">Branch <span class="muted">(optional)</span></label><input id="jn-gh-branch" name="branch" placeholder="main">
        <label for="jn-gh-name">Your name, as others will see it</label><input id="jn-gh-name" name="name" required maxlength="60" placeholder="Alex">
        <div class="primary-row"><button>Join GitHub space</button></div>
      </form>
    </div>`);
};

const SCHEMA = /^[a-z_][a-z0-9_]{0,62}$/;
const MOVE_HELP = `<p class="small">Paste the connection URL of a Postgres database you own, with its password in it. On Supabase: <strong>Connect</strong> → <strong>Session pooler</strong> → copy the URI (the direct connection doesn't work from Satchel's server). Satchel keeps it sealed with the server key and never shows it again.</p>`;

function storageSection(moved: MovedTo | undefined): string {
  if (moved) {
    return `<h2>Storage</h2><p>Your Satchel lives in ${esc(moved.label ?? "Postgres")}. Your assistants' old keys keep working. The keys above go straight to the database, so they answer a little faster: paste them in when it suits you.</p>`;
  }
  return `<h2>Storage</h2>
    <details class="card"><summary><strong>Move to Postgres or Supabase</strong></summary>
      <p>For more room and speed, move everything (preferences, memories, threads, messages and their history) into your own database in one step. It takes under a minute. Your assistants pause for a few seconds and keep their current keys. Your sheet stays in your Drive as a backup.</p>
      <form method="post" action="/api/connect/manage">
        <input type="hidden" name="action" value="move">
        <label for="pg-url">Connection URL</label><input id="pg-url" name="url" type="password" required autocomplete="off" spellcheck="false" placeholder="postgresql://postgres.yourref:password@aws-0-us-east-1.pooler.supabase.com:5432/postgres">
        <label for="pg-schema">Schema (optional)</label><input id="pg-schema" name="schema" maxlength="63" placeholder="satchel" autocomplete="off">
        ${MOVE_HELP}
        <div class="primary-row"><button>Move my Satchel</button></div>
      </form>
    </details>`;
}

/** Connect to the pasted database and create Satchel's tables, with a readable error. Never echoes the URL. */
async function reachPostgres(deps: ConnectDeps, rawUrl: string, schema: string): Promise<{ url: string; handle: PostgresHandle }> {
  const url = checkPostgresUrl(rawUrl);
  if (!SCHEMA.test(schema)) throw new ValidationError("A schema name uses lowercase letters, digits and underscores, starting with a letter.");
  const handle = openPostgres(deps, url, schema);
  try {
    await handle.adapter.init();
  } catch (err) {
    const msg = String((err as Error).message ?? err).replaceAll(url, "[url]");
    throw new ValidationError(`Couldn't reach that database: ${msg}. Check the password and that the URL is the one for connecting from outside.`);
  }
  return { url, handle };
}

const countText = (r: { records: number; caughtUp: number }) =>
  `${r.records} record${r.records === 1 ? "" : "s"}${r.caughtUp ? `, plus ${r.caughtUp} change${r.caughtUp === 1 ? "" : "s"} made during the move` : ""}`;

async function moveAction(form: FormData, deps: ConnectDeps, google: GoogleSession, session: GoogleSessionCookie): Promise<Response> {
  const schema = clean(String(form.get("schema") ?? ""), 63).toLowerCase() || "satchel";
  const { url, handle } = await reachPostgres(deps, String(form.get("url") ?? ""), schema);
  const result = await moveStore({
    from: google.openSheet(session.spreadsheetId),
    to: handle.adapter,
    target: sealTarget({ kind: "postgres", url, schema }, deps.key),
    label: postgresLabel(url, schema),
    settleMs: deps.moveSettleMs,
  });
  return redirect(`/api/connect/manage?${new URLSearchParams({ done: `Moved ${countText(result)} to your database. Your assistants keep working with the keys they have.` })}`);
}

async function moveSpaceAction(form: FormData, deps: ConnectDeps, google: GoogleSession, session: GoogleSessionCookie): Promise<Response> {
  const { satchel: priv } = await openPrivate(deps, google, session.spreadsheetId);
  const spaceId = String(form.get("space") ?? "");
  const link = (await priv.manifest()).spaces?.find((s) => s.id === spaceId);
  const target = link && openTarget(link.target, deps.key);
  if (!link || !target) throw new ValidationError("You aren't in that space");
  if (target.kind !== "google-sheets") throw new ValidationError("That space is already in a database");
  const schema = `satchel_space_${spaceId.replace(/^spc_/, "").toLowerCase().replace(/[^a-z0-9]/g, "")}`.slice(0, 63);
  const { url, handle } = await reachPostgres(deps, String(form.get("url") ?? ""), schema);
  const result = await moveSpaceToPostgres({
    priv,
    key: deps.key,
    spaceId,
    from: (await openAny(deps, target)).adapter,
    ownerUrl: url,
    schema,
    to: handle.adapter,
    query: (sql) => handle.query(sql),
    settleMs: deps.moveSettleMs,
  });
  const others = result.logins ? ` Each of the ${result.logins + 1} members has their own login, and their assistants follow on their next request.` : "";
  return redirect(`/api/connect/manage?${new URLSearchParams({ done: `Moved ${link.name}: ${countText(result)}, now in schema ${schema}.${others}` })}`);
}

function spacePicker(picker: { apiKey: string; appId: string }, accessToken: string, spaceId: string, ticket: string, connectors: string): string {
  const cfg = JSON.stringify({ apiKey: picker.apiKey, appId: picker.appId, token: accessToken, fileId: spaceId }).replace(/</g, "\\u003c");
  return `<h1>One more step</h1>
    <p class="lede">Choose the shared sheet you were invited to. Satchel can then open that one file, and nothing else in your Drive.</p>
    <form id="join" method="post" action="/api/connect/join" class="card">
      <input type="hidden" name="ticket" value="${esc(ticket)}"><input type="hidden" name="fileId" id="fileId">
      <button type="button" id="pick" disabled>Loading Google Picker…</button>
      <p id="pick-err" class="small warn" style="display:none;margin-top:10px"></p>
    </form>
    ${connectors}
    <script>
      const cfg = ${cfg};
      const btn = document.getElementById("pick");
      const errEl = document.getElementById("pick-err");
      function openPicker() {
        const view = new google.picker.DocsView(google.picker.ViewId.SPREADSHEETS).setFileIds(cfg.fileId).setMode(google.picker.DocsViewMode.LIST);
        new google.picker.PickerBuilder().addView(view).setOAuthToken(cfg.token).setDeveloperKey(cfg.apiKey).setAppId(cfg.appId)
          .setCallback((d) => { if (d.action === google.picker.Action.PICKED) { document.getElementById("fileId").value = d.docs[0].id; document.getElementById("join").submit(); } })
          .build().setVisible(true);
      }
      window.onGapiLoad = function () {
        btn.disabled = false;
        btn.textContent = "Choose the shared sheet";
        btn.onclick = () => gapi.load("picker", openPicker);
      };
      window.onGapiError = function () {
        btn.disabled = true;
        btn.textContent = "Picker blocked";
        errEl.style.display = "block";
        errEl.textContent = "Couldn't load Google Picker (check ad/script blockers) and reload this page.";
      };
    </script>
    <script src="https://apis.google.com/js/api.js" async onload="onGapiLoad()" onerror="onGapiError()"></script>`;
}
