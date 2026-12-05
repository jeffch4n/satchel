import { randomBytes, timingSafeEqual } from "node:crypto";
import { auth as googleAuth } from "@googleapis/sheets";
import pg from "pg";
import type { StorageAdapter } from "../core/adapter.js";
import { AccessDeniedError, Satchel, USER, ValidationError } from "../core/satchel.js";
import { GoogleSheetsClient, SheetsAdapter, StorageBusyError } from "../adapters/sheets.js";
import { PostgresAdapter } from "../adapters/postgres.js";
import { handoffText } from "../core/handoff.js";
import type { AgentGrant, MovedTo } from "../core/types.js";
import { openJson, openTarget, parseKey, sealCredential, sealJson, sealTarget, type StorageTarget } from "./credentials.js";
import { checkPostgresUrl, followMove, moveStore, postgresLabel } from "./move.js";
import { createSpace, joinSpace, moveSpaceToPostgres } from "./spaces.js";
import { agentId, agentName, agentPicker, esc, guideFor, listNames, page } from "./setup.js";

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
  /** Share a sheet as an editor; Google emails them with `message`. */
  share(spreadsheetId: string, email: string, message: string): Promise<void>;
}

export interface ConnectDeps {
  key: Buffer;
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
  const pool = new pg.Pool({ connectionString: url, connectionTimeoutMillis: 10_000, max: 3 });
  // A dropped idle connection must not crash the function.
  pool.on("error", () => undefined);
  return { adapter: new PostgresAdapter({ connection: pool, schema }), query: (sql) => pool.query(sql), close: () => pool.end() };
}

/** Open a Postgres handle that closes when this request is done. */
function openPostgres(deps: ConnectDeps, url: string, schema: string): PostgresHandle {
  const handle = (deps.postgres ?? nodePostgres)(url, schema);
  deps.scope?.push(() => handle.close());
  return handle;
}

/** Open any storage target a Satchel can live in. */
async function openAny(deps: ConnectDeps, target: StorageTarget): Promise<{ adapter: StorageAdapter }> {
  if (target.kind === "postgres") return { adapter: openPostgres(deps, target.url, target.schema ?? "satchel").adapter };
  return { adapter: (await deps.googleFromRefresh(target.refreshToken)).openSheet(target.spreadsheetId) };
}

/**
 * The user's private Satchel, wherever it lives now: its sheet, or the
 * database it moved to (`moved` says so).
 */
async function openPrivate(
  deps: ConnectDeps,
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
      share: async (id, email, message) => {
        await drive(`files/${id}/permissions?sendNotificationEmail=true&emailMessage=${encodeURIComponent(message)}`, {
          method: "POST",
          body: JSON.stringify({ type: "user", role: "writer", emailAddress: email }),
        });
      },
    };
  };
  return {
    key: parseKey(env.SATCHEL_SECRET),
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
  | { nonce: string; exp: number; action: "create-space"; spaceName: string; yourName: string; invite: string[] }
  | { nonce: string; exp: number; action: "join"; spaceId: string; yourName: string };

/** Carries a signed-in session from the Picker page to the join step. Sealed; expires in 10 minutes. */
interface JoinTicket {
  refreshToken: string;
  privateSheetId: string;
  spaceId: string;
  yourName: string;
  exp: number;
}

/** The manage page's signed-in session, sealed into a cookie. */
interface Session {
  refreshToken: string;
  spreadsheetId: string;
  exp: number;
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
const clearSession = `${SESSION_COOKIE}=; Path=/api/connect; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;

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

export async function handleConnect(req: Request, deps: ConnectDeps): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname.replace(/\/$/, "");
  const redirectUri = `${deps.baseUrl}/api/connect/callback`;
  if (!deps.baseUrl) return html("<h1>Not configured</h1><p>Set SATCHEL_URL on the server.</p>", 500);
  const scope: (() => Promise<void>)[] = [];
  try {
    return await route(req, url, path, { ...deps, scope }, redirectUri);
  } finally {
    await Promise.all(scope.map((close) => close().catch(() => undefined)));
  }
}

async function route(req: Request, url: URL, path: string, deps: ConnectDeps, redirectUri: string): Promise<Response> {
  try {
    if (path.endsWith("/callback")) return await callback(req, url, deps, redirectUri);
    if (path.endsWith("/manage")) return req.method === "POST" ? await manageAction(req, deps) : await manage(req, url, deps);
    if (path.endsWith("/space")) return spaceForm();
    if (path.endsWith("/join") && req.method === "POST") return await finishJoin(req, deps);
    if (path.endsWith("/join") && !url.searchParams.get("name")) return joinForm(url);
    if (path.endsWith("/connect") && !url.searchParams.has("action") && !agentsFrom(url.searchParams).length) {
      if (readSession(req, deps)) return redirect("/api/connect/manage");
      return pickerPage(url.searchParams.has("agent") || url.searchParams.has("other") ? "Pick at least one assistant." : "");
    }
    return startSignIn(url, deps, redirectUri);
  } catch (err) {
    if (err instanceof ValidationError) return html(`<h1>That didn't work</h1><p>${esc(err.message)}</p>`, 400, clearCookie);
    if (err instanceof StorageBusyError) {
      return html(`<h1>One moment</h1><p>${esc(err.message)}</p><p><a href="/api/connect/manage">Reload</a></p>`, 503);
    }
    throw err;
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
    const invite = (url.searchParams.get("invite") ?? "").split(/[\s,;]+/).map((e) => e.trim().toLowerCase()).filter(Boolean);
    if (!spaceName || !yourName) return html(`<h1>Missing details</h1><p>Name the space and yourself. <a href="/api/connect/space">Back</a></p>`, 400);
    const bad = invite.filter((e) => !EMAIL.test(e));
    if (bad.length || invite.length > 10) return html(`<h1>Check the email addresses</h1><p>Up to 10, separated by commas. <a href="/api/connect/space">Back</a></p>`, 400);
    state = { nonce, exp, action, spaceName, yourName, invite: [...new Set(invite)] };
  } else if (action === "join") {
    const spaceId = url.searchParams.get("space") ?? "";
    const yourName = clean(url.searchParams.get("name"));
    if (!SHEET_ID.test(spaceId) || !yourName) return html(`<h1>This invite link is incomplete</h1><p>Ask for the link again.</p>`, 400);
    if (!deps.picker) return html(`<h1>Joining isn't set up on this server</h1><p>Set GOOGLE_API_KEY and GOOGLE_APP_ID.</p>`, 500);
    state = { nonce, exp, action, spaceId, yourName };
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
    const { satchel: priv } = await openPrivate(deps, google, privateId);
    const sheetId = await google.createSheet(`Satchel: ${state.spaceName}`, "shared");
    const link = await createSpace({
      priv,
      key: deps.key,
      spaceName: state.spaceName,
      yourName: state.yourName,
      space: { adapter: google.openSheet(sheetId), target: { kind: "google-sheets", spreadsheetId: sheetId, refreshToken: google.refreshToken } },
    });
    const joinUrl = `${deps.baseUrl}/api/connect/join?space=${encodeURIComponent(sheetId)}`;
    const failed: string[] = [];
    for (const email of state.invite) {
      const message = `${state.yourName} invited you to "${state.spaceName}", a Satchel shared space where your AI assistants can work together. To join, open ${joinUrl}`;
      await google.share(sheetId, email, message).catch(() => failed.push(email));
    }
    const invited = state.invite.filter((e) => !failed.includes(e));
    return html(
      `<h1>${esc(link.name)} is ready</h1>
       <p>It lives in <a href="https://docs.google.com/spreadsheets/d/${esc(sheetId)}" target="_blank" rel="noopener">a sheet in your Drive</a>. Your assistants can use it now: ask one to leave a message there.</p>
       ${invited.length ? `<p>Google emailed an invite to ${invited.map(esc).join(", ")}.</p>` : ""}
       ${failed.length ? `<p class="warn">Couldn't share with ${failed.map(esc).join(", ")}. Share the sheet with them in Google Drive, then send them the link below.</p>` : ""}
       <label class="label">Join link (send it to anyone you shared the sheet with)</label><code>${esc(joinUrl)}</code>
       ${connectors}
       <p><a href="/api/connect/manage">Back to your Satchel</a></p>`,
      200,
      [...clearCookie, session],
    );
  }

  // Join: the invitee picks the shared sheet in the Google Picker, which grants this app access to that one file.
  const ticket = sealJson(
    { refreshToken: google.refreshToken, privateSheetId: privateId, spaceId: state.spaceId, yourName: state.yourName, exp: Date.now() + STATE_TTL_MS } satisfies JoinTicket,
    deps.key,
    TICKET_PREFIX,
  );
  return html(spacePicker(deps.picker!, google.accessToken, state.spaceId, ticket, connectors), 200, [...clearCookie, session]);
}

async function finishJoin(req: Request, deps: ConnectDeps): Promise<Response> {
  const form = await req.formData();
  const ticket = openJson<JoinTicket>(String(form.get("ticket") ?? ""), deps.key, TICKET_PREFIX);
  if (!ticket || ticket.exp < Date.now()) return html(`<h1>This page expired</h1><p>Open the invite link again.</p>`, 400);
  const picked = String(form.get("fileId") ?? "");
  if (picked !== ticket.spaceId) {
    return html(`<h1>That's a different sheet</h1><p>Pick the sheet you were invited to. Open the invite link again to retry.</p>`, 400);
  }
  const google = await deps.googleFromRefresh(ticket.refreshToken);
  const { satchel: priv } = await openPrivate(deps, google, ticket.privateSheetId);
  const link = await joinSpace({
    priv,
    key: deps.key,
    yourName: ticket.yourName,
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
 * keeping any agent already connected as it is.
 */
async function setUpPrivate(deps: ConnectDeps, google: GoogleSession, agents: string[]): Promise<{ spreadsheetId: string; created: boolean }> {
  const existing = await google.findPrivateSheet();
  const spreadsheetId = existing ?? (await google.createSheet("Satchel", "private"));
  if (!existing) await new Satchel(google.openSheet(spreadsheetId)).init();
  // A Satchel that moved to Postgres keeps its sheet as the way in; grants go to where it lives now.
  const { satchel } = await openPrivate(deps, google, spreadsheetId);
  await satchel.init();
  // Connecting an agent again tops its grant up to the defaults, keeping anything extra it had and its key.
  const grants = (await satchel.storage.getManifest())?.grants ?? [];
  for (const agent of agents) {
    const prev = grants.find((g) => g.agent === agent);
    if (!prev) {
      await satchel.grant(newGrant(agent));
      continue;
    }
    const union = (a: readonly string[], b: readonly string[]) => [...new Set([...b, ...a])];
    await satchel.grant({
      ...prev,
      read: union(DEFAULT_GRANT.read, prev.read) as AgentGrant["read"],
      write: union(DEFAULT_GRANT.write, prev.write) as AgentGrant["write"],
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
  return { spreadsheetId, created: !existing };
}

const newKeyId = () => randomBytes(9).toString("base64url");
const newGrant = (agent: string): AgentGrant => ({ agent, read: [...DEFAULT_GRANT.read], write: [...DEFAULT_GRANT.write], tokenId: newKeyId() });

/** A key for this agent's current grant. Every key minted for the same key id is equivalent. */
function mintKey(deps: ConnectDeps, session: Session, grant: AgentGrant, storage?: StorageTarget): string {
  return sealCredential(
    {
      v: 1,
      agent: grant.agent,
      kid: grant.tokenId,
      // After a move, new keys go straight to the database; old ones still work through the sheet.
      storage: storage ?? { kind: "google-sheets", spreadsheetId: session.spreadsheetId, refreshToken: session.refreshToken },
      iat: new Date().toISOString(),
    },
    deps.key,
  );
}

function pickerPage(error = ""): Response {
  return html(`
    <h1>Connect your assistants</h1>
    <p class="lede">Pick the assistants you use. Each one gets its own key, so you can see who wrote what and disconnect any of them later.</p>
    ${error ? `<div class="callout warn"><p>${esc(error)}</p></div>` : ""}
    <form method="get" action="/api/connect">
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
    </form>`);
}

const signedOut = () =>
  html(`<h1>Sign in to manage your assistants</h1>
    <p class="lede">For your safety, this page signs you out after an hour.</p>
    <div class="primary-row"><a href="/api/connect?action=manage"><button type="button">Sign in with Google</button></a><a href="/api/connect">New here? Start setup</a></div>`);

const ACCESS_LABEL: Record<string, string> = { preference: "preferences", memory: "memories", thread: "threads", message: "messages" };
const accessText = (g: AgentGrant) =>
  `Can read ${listNames(g.read.map((t) => ACCESS_LABEL[t] ?? t)) || "nothing"}; can save ${listNames(g.write.map((t) => ACCESS_LABEL[t] ?? t)) || "nothing"}.`;

async function manage(req: Request, url: URL, deps: ConnectDeps): Promise<Response> {
  const session = readSession(req, deps);
  if (!session) return signedOut();
  const google = await deps.googleFromRefresh(session.refreshToken);
  const { satchel, moved, movedTarget } = await openPrivate(deps, google, session.spreadsheetId);
  const manifest = await satchel.manifest();
  const done = clean(url.searchParams.get("done"), 300);
  const added = new Set((url.searchParams.get("added") ?? "").split(",").filter(Boolean));
  const show = url.searchParams.get("show") ?? "";
  const notice = clean(url.searchParams.get("notice"), 200);
  const endpoint = `${deps.baseUrl}/api/mcp`;

  const cards = await Promise.all(
    manifest.grants.map(async (grant) => {
      const guide = guideFor(grant.agent);
      const key = mintKey(deps, session, grant, movedTarget);
      let handoff: string | undefined;
      if (guide.method === "paste") {
        const [records, messages] = await Promise.all([satchel.list(grant.agent), satchel.inbox(grant.agent).catch(() => [])]);
        handoff = `Here's my context from Satchel, the shared memory I use across my AI assistants. Use it in this conversation, and don't ask me again for what it already answers.\n\n${handoffText(records, { messages })}`;
      }
      const open = added.has(grant.agent) || show === grant.agent;
      const a = esc(grant.agent);
      return `<details class="agent" id="agent-${a}"${open ? " open" : ""}>
        <summary><h3>${esc(guide.name)}<span class="badge${added.has(grant.agent) ? " new" : ""}">${added.has(grant.agent) ? "New" : guide.method === "paste" ? "Copy-paste" : "MCP"}</span></h3></summary>
        <div class="body">
          ${guide.steps({ endpoint, key, urlOnly: `${endpoint}/${key}`, handoff, id: grant.agent })}
          <p class="access">${esc(accessText(grant))}</p>
          <div class="actions">
            <form method="post" action="/api/connect/manage"><input type="hidden" name="action" value="replace"><input type="hidden" name="agent" value="${a}">
              <button class="secondary" title="Makes a new key and stops the old one">Replace key</button></form>
            <details class="more"><summary>Disconnect ${esc(guide.name)}</summary>
              <form method="post" action="/api/connect/manage"><input type="hidden" name="action" value="disconnect"><input type="hidden" name="agent" value="${a}">
                <p class="small">${esc(guide.name)} stops reaching your Satchel right away. What it already saved stays in your sheet.</p>
                <button class="danger">Disconnect</button></form>
            </details>
          </div>
        </div>
      </details>`;
    }),
  );

  const addedNames = [...added].filter((a) => manifest.grants.some((g) => g.agent === a)).map(agentName);
  const banner = url.searchParams.get("welcome")
    ? `<div class="callout ok"><p><strong>You're set up.</strong> Your context lives in a sheet in your own Drive. Now follow the steps for each assistant below.</p></div>`
    : addedNames.length
      ? `<div class="callout ok"><p><strong>${esc(listNames(addedNames))} ${addedNames.length > 1 ? "are" : "is"} ready to connect.</strong> Follow the steps below.</p></div>`
      : "";
  const sheetUrl = `https://docs.google.com/spreadsheets/d/${esc(session.spreadsheetId)}`;
  const connected = manifest.grants.map((g) => g.agent);

  const lede = moved
    ? `Everything your assistants share lives in your own database (${esc(moved.label ?? "Postgres")}), since ${esc(moved.at.slice(0, 10))}. <a href="${sheetUrl}" target="_blank" rel="noopener">Your old sheet</a> stays in your Drive as a backup, frozen at the move.`
    : `Everything your assistants share lives in <a href="${sheetUrl}" target="_blank" rel="noopener">your Satchel sheet</a>, in your own Google Drive.`;

  return html(
    `<h1>Your Satchel</h1>
     <p class="lede">${lede}</p>
     ${banner}
     ${done ? `<div class="callout ok"><p>${esc(done)}</p></div>` : ""}
     ${notice ? `<div class="callout warn"><p>${esc(notice)}</p></div>` : ""}
     <h2>Your assistants</h2>
     ${cards.length ? cards.join("") : `<p class="muted">No assistants connected yet. Add one below.</p>`}
     <h2>Add an assistant</h2>
     <form method="post" action="/api/connect/manage" class="card">
       <input type="hidden" name="action" value="add">
       ${agentPicker({ exclude: connected })}
       <div class="primary-row"><button>Connect</button></div>
     </form>
     ${storageSection(deps, moved, manifest.spaces ?? [])}
     <h2>More</h2>
     <p><a href="/api/connect/space">Create a shared space</a> so your assistants can work with someone else's. <a href="/docs/">Read the docs</a> for tips and troubleshooting.</p>
     <p class="small">If you think a key leaked, use <strong>Replace key</strong> on that assistant. To stop every key at once, remove Satchel in your <a href="https://myaccount.google.com/connections" target="_blank" rel="noopener">Google account connections</a>.</p>`,
    200,
    [],
    `<form method="post" action="/api/connect/manage"><input type="hidden" name="action" value="signout"><button>Sign out</button></form>`,
  );
}

async function manageAction(req: Request, deps: ConnectDeps): Promise<Response> {
  // SameSite=Lax keeps the session cookie off cross-site posts; refuse a foreign Origin too.
  const origin = req.headers.get("origin");
  if (origin && origin !== new URL(deps.baseUrl).origin) return html(`<h1>Request refused</h1>`, 403);
  const form = await req.formData();
  const action = String(form.get("action") ?? "");
  if (action === "signout") return redirect("/", [clearSession]);
  const session = readSession(req, deps);
  if (!session) return signedOut();
  const google = await deps.googleFromRefresh(session.refreshToken);
  if (action === "move") return moveAction(form, deps, google, session);
  if (action === "move-space") return moveSpaceAction(form, deps, google, session);
  const { satchel } = await openPrivate(deps, google, session.spreadsheetId);
  const manifest = await satchel.manifest();
  const agent = agentId(String(form.get("agent") ?? "")) ?? "";
  const grant = manifest.grants.find((g) => g.agent === agent);
  const back = (q: Record<string, string> = {}) => redirect(`/api/connect/manage${Object.keys(q).length ? `?${new URLSearchParams(q)}` : ""}${q.show ? `#agent-${q.show}` : ""}`);

  if (action === "add") {
    const agents = agentsFrom(form).filter((a) => !manifest.grants.some((g) => g.agent === a));
    if (!agents.length) return back({ notice: "Pick an assistant that isn't connected yet." });
    for (const a of agents) await satchel.grant(newGrant(a));
    return back({ added: agents.join(",") });
  }
  if (!grant) return back({ notice: "That assistant isn't connected." });
  const name = agentName(agent);
  if (action === "replace") {
    await satchel.grant({ ...grant, tokenId: newKeyId() });
    return back({ show: agent, notice: `${name} has a new key. The old one stopped working, so paste the new one into ${name}.` });
  }
  if (action === "disconnect") {
    await satchel.revoke(agent);
    return back({ notice: `${name} is disconnected. What it saved is still in your sheet.` });
  }
  if (action === "note") {
    const text = String(form.get("text") ?? "").trim().slice(0, 4000);
    if (!text) return back({ show: agent });
    const firstLine = text.split("\n")[0].replace(/^[#*\s-]+/, "").trim();
    const title = (firstLine.length > 80 ? `${firstLine.slice(0, 77)}…` : firstLine) || `Note from ${name}`;
    try {
      await satchel.write({ type: "memory", kind: "semantic", title, body: text }, { agent });
    } catch (err) {
      if (!(err instanceof AccessDeniedError)) throw err;
      await satchel.write({ type: "memory", kind: "semantic", title, body: `From ${name}:\n\n${text}` }, { agent: USER });
    }
    return back({ show: agent, notice: `Saved ${name}'s note to Satchel. Your other assistants will see it.` });
  }
  return back();
}

const SCHEMA = /^[a-z_][a-z0-9_]{0,62}$/;
const manageUrl = (q: Record<string, string>) => redirect(`/api/connect/manage?${new URLSearchParams(q)}`);

const MOVE_HELP = `<p class="small">Paste the connection URL of a Postgres database you own, with its password in it. On Supabase: <strong>Connect</strong> → <strong>Session pooler</strong> → copy the URI (the direct connection doesn't work from Satchel's server). Satchel keeps it sealed with the server key and never shows it again.</p>`;

function storageSection(deps: ConnectDeps, moved: MovedTo | undefined, spaces: { id: string; name: string; target: string }[]): string {
  const own = moved
    ? `<p>Your Satchel lives in ${esc(moved.label ?? "Postgres")}. Your assistants' old keys keep working. The keys above go straight to the database, so they answer a little faster: paste them in when it suits you.</p>`
    : `<details class="card"><summary><strong>Move to Postgres or Supabase</strong></summary>
        <p>For more room and speed, move everything (preferences, memories, threads, messages and their history) into your own database in one step. It takes under a minute. Your assistants pause for a few seconds and keep their current keys. Your sheet stays in your Drive as a backup.</p>
        <form method="post" action="/api/connect/manage">
          <input type="hidden" name="action" value="move">
          <label for="pg-url">Connection URL</label><input id="pg-url" name="url" type="password" required autocomplete="off" spellcheck="false" placeholder="postgresql://postgres.yourref:password@aws-0-us-east-1.pooler.supabase.com:5432/postgres">
          <label for="pg-schema">Schema (optional)</label><input id="pg-schema" name="schema" maxlength="63" placeholder="satchel" autocomplete="off">
          ${MOVE_HELP}
          <div class="primary-row"><button>Move my Satchel</button></div>
        </form>
      </details>`;
  const rows = spaces.map((s) => {
    const kind = openTarget(s.target, deps.key)?.kind;
    if (kind === "postgres") return `<li><strong>${esc(s.name)}</strong>: in Postgres</li>`;
    return `<li><strong>${esc(s.name)}</strong>: in a Google Sheet
      <details class="more"><summary>Move this space to Postgres</summary>
        <form method="post" action="/api/connect/manage">
          <input type="hidden" name="action" value="move-space"><input type="hidden" name="space" value="${esc(s.id)}">
          <p class="small">Only the space's owner can move it. Everyone else gets their own database login automatically, and their assistants follow the move on their next request. Nobody re-joins.</p>
          <label for="pg-url-${esc(s.id)}">Your connection URL</label><input id="pg-url-${esc(s.id)}" name="url" type="password" required autocomplete="off" spellcheck="false" placeholder="postgresql://postgres.yourref:password@aws-0-us-east-1.pooler.supabase.com:5432/postgres">
          ${MOVE_HELP}
          <button class="secondary">Move ${esc(s.name)}</button>
        </form>
      </details></li>`;
  });
  return `<h2>Storage</h2>${own}${rows.length ? `<h3>Shared spaces</h3><ul>${rows.join("")}</ul>` : ""}`;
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

async function moveAction(form: FormData, deps: ConnectDeps, google: GoogleSession, session: Session): Promise<Response> {
  const schema = clean(String(form.get("schema") ?? ""), 63).toLowerCase() || "satchel";
  const { url, handle } = await reachPostgres(deps, String(form.get("url") ?? ""), schema);
  const result = await moveStore({
    from: google.openSheet(session.spreadsheetId),
    to: handle.adapter,
    target: sealTarget({ kind: "postgres", url, schema }, deps.key),
    label: postgresLabel(url, schema),
    settleMs: deps.moveSettleMs,
  });
  return manageUrl({ done: `Moved ${countText(result)} to your database. Your assistants keep working with the keys they have.` });
}

async function moveSpaceAction(form: FormData, deps: ConnectDeps, google: GoogleSession, session: Session): Promise<Response> {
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
  return manageUrl({ done: `Moved ${link.name}: ${countText(result)}, now in schema ${schema}.${others}` });
}

const spaceForm = () =>
  html(`<h1>Create a shared space</h1>
    <p>A shared space is a separate Google Sheet in your Drive that your assistants and the people you invite (and their assistants) can all use. Nothing from your own Satchel goes there unless you ask.</p>
    <form method="get" action="/api/connect">
      <input type="hidden" name="action" value="create-space">
      <label for="space">Space name</label><input id="space" name="space" required maxlength="60" placeholder="Home">
      <label for="name">Your name, as others will see it</label><input id="name" name="name" required maxlength="60">
      <label for="invite">Invite by email (comma separated)</label><input id="invite" name="invite" placeholder="alex@example.com">
      <button>Sign in with Google and create</button>
    </form>`);

const joinForm = (url: URL) => {
  const space = url.searchParams.get("space") ?? "";
  if (!SHEET_ID.test(space)) return html(`<h1>This invite link is incomplete</h1><p>Ask for the link again.</p>`, 400);
  return html(`<h1>Join a shared space</h1>
    <p>You'll sign in with Google, then pick the shared sheet so Satchel can open that one file. If you don't have a Satchel yet, one is created for you.</p>
    <form method="get" action="/api/connect/join">
      <input type="hidden" name="space" value="${esc(space)}">
      <label for="name">Your name, as others will see it</label><input id="name" name="name" required maxlength="60">
      <button>Sign in with Google</button>
    </form>`);
};

function spacePicker(picker: { apiKey: string; appId: string }, accessToken: string, spaceId: string, ticket: string, connectors: string): string {
  const cfg = JSON.stringify({ apiKey: picker.apiKey, appId: picker.appId, token: accessToken, fileId: spaceId }).replace(/</g, "\\u003c");
  return `<h1>One more step</h1>
    <p>Choose the shared sheet you were invited to. Satchel can then open that one file, and nothing else in your Drive.</p>
    <form id="join" method="post" action="/api/connect/join">
      <input type="hidden" name="ticket" value="${esc(ticket)}"><input type="hidden" name="fileId" id="fileId">
      <button type="button" id="pick">Choose the shared sheet</button>
    </form>
    ${connectors}
    <script>
      const cfg = ${cfg};
      function open() {
        const view = new google.picker.DocsView(google.picker.ViewId.SPREADSHEETS).setFileIds(cfg.fileId).setMode(google.picker.DocsViewMode.LIST);
        new google.picker.PickerBuilder().addView(view).setOAuthToken(cfg.token).setDeveloperKey(cfg.apiKey).setAppId(cfg.appId)
          .setCallback((d) => { if (d.action === google.picker.Action.PICKED) { document.getElementById("fileId").value = d.docs[0].id; document.getElementById("join").submit(); } })
          .build().setVisible(true);
      }
      document.getElementById("pick").onclick = () => gapi.load("picker", open);
    </script>
    <script src="https://apis.google.com/js/api.js" async></script>`;
}
