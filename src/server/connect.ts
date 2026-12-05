import { randomBytes, timingSafeEqual } from "node:crypto";
import { auth as googleAuth } from "@googleapis/sheets";
import type { StorageAdapter } from "../core/adapter.js";
import type { AgentGrant } from "../core/types.js";
import { Satchel, USER, ValidationError } from "../core/satchel.js";
import { GoogleSheetsClient, SheetsAdapter } from "../adapters/sheets.js";
import { openJson, parseKey, sealCredential, sealJson } from "./credentials.js";
import { createSpace, joinSpace } from "./spaces.js";

/**
 * Browser flows for beginners, all on Google Sheets:
 *
 *   /api/connect                 sign in; creates your Satchel sheet and shows a connector per agent
 *   /api/connect/space           form: create a shared space and invite people by email
 *   /api/connect/join?space=…    join a space you were invited to (Google Picker grants access to that one sheet)
 *
 * Stateless like the MCP endpoint: OAuth state is sealed with the server key
 * and bound to a cookie, and the join step carries its own sealed, short-lived
 * ticket. Nothing is stored on the server.
 */

const SCOPE = "https://www.googleapis.com/auth/drive.file";
const STATE_PREFIX = "st1_";
const TICKET_PREFIX = "jt1_";
const COOKIE = "satchel_oauth";
const STATE_TTL_MS = 10 * 60 * 1000;
const DEFAULT_AGENTS = ["grok", "grok-bot", "muse"];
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

const html = (body: string, status = 200, headers: Record<string, string> = {}) =>
  new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
      `<meta name="robots" content="noindex"><title>Satchel</title><style>${CSS}</style></head><body><main>${body}</main></body></html>`,
    { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer", ...headers } },
  );

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

const cookieValue = (req: Request, name: string) =>
  req.headers.get("cookie")?.split(/;\s*/).find((c) => c.startsWith(`${name}=`))?.slice(name.length + 1);

const sameString = (a: string, b: string) =>
  a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

const EMAIL = /^[^\s@<>"']+@[^\s@<>"']+\.[^\s@<>"']+$/;
const SHEET_ID = /^[A-Za-z0-9_-]{10,100}$/;
const clean = (s: string | null, max = 60) => (s ?? "").replace(/[\u0000-\u001f]/g, "").trim().slice(0, max);
const clearCookie = { "set-cookie": `${COOKIE}=; Path=/api/connect; HttpOnly; Secure; SameSite=Lax; Max-Age=0` };

export async function handleConnect(req: Request, deps: ConnectDeps): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname.replace(/\/$/, "");
  const redirectUri = `${deps.baseUrl}/api/connect/callback`;
  if (!deps.baseUrl) return html("<h1>Not configured</h1><p>Set SATCHEL_URL on the server.</p>", 500);

  try {
    if (path.endsWith("/callback")) return await callback(req, url, deps, redirectUri);
    if (path.endsWith("/space")) return spaceForm();
    if (path.endsWith("/join") && req.method === "POST") return await finishJoin(req, deps);
    if (path.endsWith("/join") && !url.searchParams.get("name")) return joinForm(url);
    return startSignIn(url, deps, redirectUri);
  } catch (err) {
    if (err instanceof ValidationError) return html(`<h1>That didn't work</h1><p>${esc(err.message)}</p>`, 400, clearCookie);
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
  } else {
    const requested = (url.searchParams.get("agents") ?? "").split(",").map((a) => a.trim().toLowerCase()).filter(Boolean);
    const agents = [...new Set(requested.length ? requested : DEFAULT_AGENTS)].filter((a) => /^[a-z0-9-]{1,32}$/.test(a)).slice(0, 10);
    state = { nonce, exp, action: "connect", agents };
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

  if (state.action === "connect") {
    const { spreadsheetId, connectors } = await setUpPrivate(google, state.agents, deps, true);
    return html(
      `<h1>Satchel is connected</h1>
       <p>Your context lives in <a href="https://docs.google.com/spreadsheets/d/${esc(spreadsheetId)}" target="_blank" rel="noopener">your Satchel sheet</a>, in your own Drive.</p>
       ${connectors}
       <p>Want your assistants to work with someone else's? <a href="/api/connect/space">Create a shared space</a>.</p>`,
      200,
      clearCookie,
    );
  }

  // Shared-space flows work from the user's private Satchel, creating it if this is their first visit.
  const { spreadsheetId: privateId, connectors } = await setUpPrivate(google, DEFAULT_AGENTS, deps, false);

  if (state.action === "create-space") {
    const priv = new Satchel(google.openSheet(privateId));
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
       <label>Join link (send it to anyone you shared the sheet with)</label><code>${esc(joinUrl)}</code>
       ${connectors}`,
      200,
      clearCookie,
    );
  }

  // Join: the invitee picks the shared sheet in the Google Picker, which grants this app access to that one file.
  const ticket = sealJson(
    { refreshToken: google.refreshToken, privateSheetId: privateId, spaceId: state.spaceId, yourName: state.yourName, exp: Date.now() + STATE_TTL_MS } satisfies JoinTicket,
    deps.key,
    TICKET_PREFIX,
  );
  return html(pickerPage(deps.picker!, google.accessToken, state.spaceId, ticket, connectors), 200, clearCookie);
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
  const priv = new Satchel(google.openSheet(ticket.privateSheetId));
  const link = await joinSpace({
    priv,
    key: deps.key,
    yourName: ticket.yourName,
    space: { adapter: google.openSheet(picked), target: { kind: "google-sheets", spreadsheetId: picked, refreshToken: ticket.refreshToken } },
  });
  const members = ((await google.openSheet(picked).getManifest())?.members ?? []).map((m) => m.name);
  return html(
    `<h1>You joined ${esc(link.name)}</h1>
     <p>Members: ${members.map(esc).join(", ")}. Your assistants can now read and leave messages there; nothing from your own Satchel is shared unless you ask.</p>`,
  );
}

/**
 * Find or create the user's private Satchel sheet. On a plain connect
 * (`connect` true) the requested agents are granted access, keeping any
 * existing grant, and a connector is shown for each; otherwise connectors are
 * shown only when the sheet was just created.
 */
async function setUpPrivate(
  google: GoogleSession,
  agents: string[],
  deps: ConnectDeps,
  connect: boolean,
): Promise<{ spreadsheetId: string; connectors: string }> {
  const existing = await google.findPrivateSheet();
  const spreadsheetId = existing ?? (await google.createSheet("Satchel", "private"));
  const satchel = new Satchel(google.openSheet(spreadsheetId));
  await satchel.init();
  if (existing && !connect) return { spreadsheetId, connectors: "" };
  // Connecting an agent again tops its grant up to the defaults, keeping anything extra it already had.
  const grants = (await satchel.storage.getManifest())?.grants ?? [];
  for (const agent of agents) {
    const prev = grants.find((g) => g.agent === agent);
    const union = (a: readonly string[], b: readonly string[] = []) => [...new Set([...b, ...a])];
    await satchel.grant({
      ...prev,
      agent,
      read: union(DEFAULT_GRANT.read, prev?.read) as AgentGrant["read"],
      write: union(DEFAULT_GRANT.write, prev?.write) as AgentGrant["write"],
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
  const endpoint = `${deps.baseUrl}/api/mcp`;
  const rows = agents
    .map((agent) => {
      const cred = sealCredential(
        { v: 1, agent, storage: { kind: "google-sheets", spreadsheetId, refreshToken: google.refreshToken }, iat: new Date().toISOString() },
        deps.key,
      );
      return `<section><h2>${esc(agent)}</h2>
        <label>Server URL</label><code>${esc(endpoint)}</code>
        <label>Bearer token</label><code class="secret">${esc(cred)}</code>
        <label>URL only (for clients without a token field)</label><code class="secret">${esc(`${endpoint}/${cred}`)}</code></section>`;
    })
    .join("");
  return {
    spreadsheetId,
    connectors: `<h2>Connect your assistants</h2>
      <p class="warn">Each token below works like a password for that assistant. Copy them into your assistants now; this page won't show them again.</p>
      ${rows}`,
  };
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

function pickerPage(picker: { apiKey: string; appId: string }, accessToken: string, spaceId: string, ticket: string, connectors: string): string {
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

const CSS = `
:root{color-scheme:light dark;--bg:#fbfaf7;--fg:#1d1c1a;--muted:#6b6862;--card:#fff;--line:#e4e1da;--warn:#8a5a00}
@media (prefers-color-scheme:dark){:root{--bg:#171614;--fg:#eeece7;--muted:#a19d95;--card:#211f1c;--line:#36332e;--warn:#e0b25a}}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.5 system-ui,-apple-system,sans-serif}
main{max-width:640px;margin:0 auto;padding:32px 16px}
h1{font-size:24px;margin:0 0 12px}h2{font-size:17px;margin:16px 0 8px}
section{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:16px;margin:16px 0}
label{display:block;color:var(--muted);font-size:13px;margin-top:12px}
input{display:block;width:100%;box-sizing:border-box;font:inherit;padding:8px;border:1px solid var(--line);border-radius:6px;background:var(--card);color:inherit}
button{margin-top:16px;font:inherit;padding:10px 16px;border-radius:8px;border:1px solid var(--line);background:var(--fg);color:var(--bg);cursor:pointer}
code{display:block;word-break:break-all;font-size:13px;padding:8px;border:1px solid var(--line);border-radius:6px;user-select:all}
.warn{color:var(--warn)}a{color:inherit}`;
