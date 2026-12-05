import { randomBytes, timingSafeEqual } from "node:crypto";
import { auth as googleAuth } from "@googleapis/sheets";
import type { StorageAdapter } from "../core/adapter.js";
import { Satchel, USER } from "../core/satchel.js";
import { GoogleSheetsClient, SheetsAdapter } from "../adapters/sheets.js";
import { openJson, parseKey, sealCredential, sealJson } from "./credentials.js";

/**
 * Browser sign-in for beginners: /api/connect sends the user to Google,
 * /api/connect/callback creates their Satchel sheet in their own Drive and
 * shows a connector for each agent. Stateless like the MCP endpoint: the
 * OAuth state is sealed with the server key and bound to a cookie.
 */

const SCOPE = "https://www.googleapis.com/auth/drive.file";
const STATE_PREFIX = "st1_";
const COOKIE = "satchel_oauth";
const STATE_TTL_MS = 10 * 60 * 1000;
const DEFAULT_AGENTS = ["grok", "grok-bot", "muse"];

export interface ConnectDeps {
  key: Buffer;
  /** Public base URL, e.g. https://satchel.vercel.app. Must match the Google redirect URI. */
  baseUrl: string;
  googleAuthUrl(state: string, redirectUri: string): string;
  /** Exchange the code, create the user's sheet and return its adapter. */
  finishGoogle(code: string, redirectUri: string): Promise<{
    spreadsheetId: string;
    refreshToken: string;
    adapter: StorageAdapter;
  }>;
}

export function connectDepsFromEnv(env: Record<string, string | undefined> = process.env): ConnectDeps {
  const baseUrl = (env.SATCHEL_URL ?? "").replace(/\/$/, "");
  const client = (redirectUri: string) =>
    new googleAuth.OAuth2(env.GOOGLE_CLIENT_ID, env.GOOGLE_CLIENT_SECRET, redirectUri);
  return {
    key: parseKey(env.SATCHEL_SECRET),
    baseUrl,
    googleAuthUrl: (state, redirectUri) =>
      client(redirectUri).generateAuthUrl({ access_type: "offline", prompt: "consent", scope: [SCOPE], state }),
    finishGoogle: async (code, redirectUri) => {
      const oauth = client(redirectUri);
      const { tokens } = await oauth.getToken(code);
      if (!tokens.refresh_token) throw new Error("Google returned no refresh token. Remove Satchel's access in your Google account and try again.");
      oauth.setCredentials(tokens);
      const spreadsheetId = await GoogleSheetsClient.create(oauth, "Satchel");
      return {
        spreadsheetId,
        refreshToken: tokens.refresh_token,
        adapter: new SheetsAdapter(new GoogleSheetsClient(oauth, spreadsheetId)),
      };
    },
  };
}

interface OAuthState {
  nonce: string;
  agents: string[];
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

export async function handleConnect(req: Request, deps: ConnectDeps): Promise<Response> {
  const url = new URL(req.url);
  const redirectUri = `${deps.baseUrl}/api/connect/callback`;
  if (!deps.baseUrl) return html("<h1>Not configured</h1><p>Set SATCHEL_URL on the server.</p>", 500);

  if (!url.pathname.endsWith("/callback")) {
    const requested = (url.searchParams.get("agents") ?? "").split(",").map((a) => a.trim().toLowerCase()).filter(Boolean);
    const agents = [...new Set(requested.length ? requested : DEFAULT_AGENTS)].filter((a) => /^[a-z0-9-]{1,32}$/.test(a)).slice(0, 10);
    const nonce = randomBytes(16).toString("base64url");
    const state = sealJson({ nonce, agents, exp: Date.now() + STATE_TTL_MS } satisfies OAuthState, deps.key, STATE_PREFIX);
    return new Response(null, {
      status: 302,
      headers: {
        location: deps.googleAuthUrl(state, redirectUri),
        "set-cookie": `${COOKIE}=${nonce}; Path=/api/connect; HttpOnly; Secure; SameSite=Lax; Max-Age=600`,
        "cache-control": "no-store",
      },
    });
  }

  const error = url.searchParams.get("error");
  if (error) return html(`<h1>Sign-in cancelled</h1><p>${esc(error)}</p><p><a href="/api/connect">Try again</a></p>`, 400);
  const state = openJson<OAuthState>(url.searchParams.get("state") ?? "", deps.key, STATE_PREFIX);
  const nonce = cookieValue(req, COOKIE);
  if (!state || !nonce || !sameString(state.nonce, nonce) || state.exp < Date.now()) {
    return html(`<h1>This sign-in link expired</h1><p><a href="/api/connect">Start again</a></p>`, 400);
  }
  const code = url.searchParams.get("code");
  if (!code) return html(`<h1>Missing sign-in code</h1><p><a href="/api/connect">Start again</a></p>`, 400);

  const { spreadsheetId, refreshToken, adapter } = await deps.finishGoogle(code, redirectUri);
  const satchel = new Satchel(adapter);
  await satchel.init();
  for (const agent of state.agents) {
    await satchel.grant({ agent, read: ["preference", "memory", "thread", "message"], write: ["memory", "thread", "message"] });
  }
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

  const endpoint = `${deps.baseUrl}/api/mcp`;
  const rows = state.agents
    .map((agent) => {
      const cred = sealCredential(
        { v: 1, agent, storage: { kind: "google-sheets", spreadsheetId, refreshToken }, iat: new Date().toISOString() },
        deps.key,
      );
      return `<section><h2>${esc(agent)}</h2>
        <label>Server URL</label><code>${esc(endpoint)}</code>
        <label>Bearer token</label><code class="secret">${esc(cred)}</code>
        <label>URL only (for clients without a token field)</label><code class="secret">${esc(`${endpoint}/${cred}`)}</code></section>`;
    })
    .join("");

  return html(
    `<h1>Satchel is connected</h1>
     <p>Your context lives in <a href="https://docs.google.com/spreadsheets/d/${esc(spreadsheetId)}" target="_blank" rel="noopener">your Satchel sheet</a>, in your own Drive.</p>
     <p class="warn">Each token below works like a password for that assistant. Copy them into your assistants now; this page won't show them again.</p>
     ${rows}`,
    200,
    { "set-cookie": `${COOKIE}=; Path=/api/connect; HttpOnly; Secure; SameSite=Lax; Max-Age=0` },
  );
}

const CSS = `
:root{color-scheme:light dark;--bg:#fbfaf7;--fg:#1d1c1a;--muted:#6b6862;--card:#fff;--line:#e4e1da;--warn:#8a5a00}
@media (prefers-color-scheme:dark){:root{--bg:#171614;--fg:#eeece7;--muted:#a19d95;--card:#211f1c;--line:#36332e;--warn:#e0b25a}}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.5 system-ui,-apple-system,sans-serif}
main{max-width:640px;margin:0 auto;padding:32px 16px}
h1{font-size:24px;margin:0 0 12px}h2{font-size:17px;margin:0 0 8px}
section{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:16px;margin:16px 0}
label{display:block;color:var(--muted);font-size:13px;margin-top:8px}
code{display:block;word-break:break-all;font-size:13px;padding:8px;border:1px solid var(--line);border-radius:6px;user-select:all}
.warn{color:var(--warn)}a{color:inherit}`;
