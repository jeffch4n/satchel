import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { auth as googleAuth } from "@googleapis/sheets";
import type { StorageAdapter } from "../core/adapter.js";
import { Satchel } from "../core/satchel.js";
import { PostgresAdapter } from "../adapters/postgres.js";
import { GoogleSheetsClient, SheetsAdapter, StorageBusyError } from "../adapters/sheets.js";
import { credentialProblem, InvalidCredentialError, openCredential, openTarget, parseKey, type StorageTarget } from "./credentials.js";
import { followMove } from "./move.js";
import { buildMcpServer, type SpaceHandle } from "./tools.js";

export interface OpenedStorage {
  adapter: StorageAdapter;
  close?: () => Promise<void>;
}

export interface HandlerDeps {
  /** The 32-byte key that seals credentials. */
  key: Buffer;
  /** Connect to the user's storage. Overridable for tests. */
  openStorage: (target: StorageTarget) => Promise<OpenedStorage>;
  /** Outbound HTTP for A2A wake-ups. Overridable for tests. */
  fetch?: typeof fetch;
  /** DNS lookup used to refuse private addresses. Overridable for tests. */
  resolve?: (host: string) => Promise<string[]>;
}

/** Default deps from environment variables, for deployment. */
export function depsFromEnv(env: Record<string, string | undefined> = process.env): HandlerDeps {
  return {
    key: parseKey(env.SATCHEL_SECRET),
    openStorage: async (target) => {
      if (target.kind === "postgres") {
        const adapter = new PostgresAdapter({ connection: target.url, schema: target.schema });
        return { adapter, close: () => adapter.close() };
      }
      const oauth = new googleAuth.OAuth2(env.GOOGLE_CLIENT_ID, env.GOOGLE_CLIENT_SECRET);
      oauth.setCredentials({ refresh_token: target.refreshToken });
      // A new adapter per request, so it may keep what it read for the request:
      // one Sheets read serves every lookup a tool call makes.
      return { adapter: new SheetsAdapter(new GoogleSheetsClient(oauth, target.spreadsheetId), { cache: true }) };
    },
  };
}

/**
 * The credential comes from `Authorization: Bearer sat1_…`, or, for clients
 * that only accept a URL, the last path segment (`/api/mcp/sat1_…`).
 */
export function credentialFrom(req: Request): string | null {
  const header = req.headers.get("authorization");
  if (header?.startsWith("Bearer ")) return header.slice(7).trim();
  const last = new URL(req.url).pathname.split("/").pop() ?? "";
  return last.startsWith("sat1_") ? last : null;
}

const unauthorized = (message: string) =>
  new Response(JSON.stringify({ error: message }), {
    status: 401,
    headers: { "content-type": "application/json", "www-authenticate": "Bearer" },
  });

/** Google refused for quota: tell the client when to come back instead of failing with a 500 it retries at once. */
export const busy = (err: StorageBusyError) =>
  new Response(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32000, message: err.message } }), {
    status: 429,
    headers: { "content-type": "application/json", "retry-after": String(err.retryAfterSeconds) },
  });

/** True if the JSON-RPC body (one message or a batch) includes a tools/call. */
async function callsTools(req: Request): Promise<boolean> {
  if (req.method !== "POST") return false;
  try {
    const body: unknown = await req.clone().json();
    const msgs = Array.isArray(body) ? body : [body];
    return msgs.some((m) => (m as { method?: unknown })?.method === "tools/call");
  } catch {
    return false; // not JSON: the MCP transport refuses it without storage
  }
}

/**
 * Handle one MCP request statelessly: open the credential, connect to the
 * user's own storage, answer, disconnect. Nothing is kept between requests.
 */
export async function handleMcpRequest(req: Request, deps: HandlerDeps): Promise<Response> {
  const token = credentialFrom(req);
  if (!token) return unauthorized("Missing Satchel credential");
  let cred;
  try {
    cred = openCredential(token, deps.key);
  } catch (err) {
    if (err instanceof InvalidCredentialError) return unauthorized(err.message);
    throw err;
  }

  let storage = await deps.openStorage(cred.storage);
  const opened: OpenedStorage[] = [storage];
  try {
    // Only tool calls touch storage. initialize, tools/list and notifications
    // are answered without reading the user's sheet, which saves quota.
    let shared: SpaceHandle[] = [];
    let satchel = new Satchel(storage.adapter);
    if (await callsTools(req)) {
      // If the Satchel moved (say from a Sheet to Postgres), old keys follow it there.
      const followed = await followMove(storage, { key: deps.key, open: deps.openStorage });
      if (followed.storage !== storage) opened.push((storage = followed.storage));
      satchel = new Satchel(storage.adapter);
      // A disconnected agent or a replaced key is refused here, with a reason the agent can pass on.
      const problem = credentialProblem(cred, followed.manifest);
      if (problem) return unauthorized(problem);
      shared = await sharedSpaces(satchel, cred.agent, deps, opened);
    }
    const server = buildMcpServer(satchel, cred.agent, { wake: { key: deps.key, fetch: deps.fetch, resolve: deps.resolve }, shared });
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined, // stateless
      enableJsonResponse: true,
    });
    await server.connect(transport);
    const res = await transport.handleRequest(req);
    // Read the whole body before closing storage, so no tool call is cut off.
    const body = await res.text();
    await server.close();
    return new Response(body || null, { status: res.status, headers: res.headers });
  } catch (err) {
    if (err instanceof StorageBusyError) return busy(err);
    throw err;
  } finally {
    await Promise.all(opened.map((s) => s.close?.().catch(() => undefined)));
  }
}

/**
 * The shared spaces this user joined, listed in their private manifest. Each
 * opens only if a tool call needs it, with this member's own access for that
 * space, so one space's credentials can never reach another.
 */
async function sharedSpaces(
  priv: Satchel,
  agent: string,
  deps: HandlerDeps,
  opened: OpenedStorage[],
): Promise<SpaceHandle[]> {
  const manifest = await priv.storage.getManifest();
  const memberId = manifest?.owner?.memberId;
  if (!memberId || !manifest?.spaces?.length) return [];
  return manifest.spaces.map((link) => {
    let opening: Promise<Satchel> | undefined;
    return {
      id: link.id,
      name: link.name,
      kind: "shared" as const,
      agent: `${memberId}/${agent}`,
      open: () =>
        (opening ??= (async () => {
          const target = openTarget(link.target, deps.key);
          if (!target) throw new Error("This space's access can't be read; join it again");
          const first = await deps.openStorage(target);
          opened.push(first);
          const { storage, manifest: space, movedTarget } = await followMove(first, { key: deps.key, open: deps.openStorage }, memberId);
          if (storage !== first) opened.push(storage);
          if (space?.space?.id !== link.id) throw new Error("This space was moved or deleted");
          // The space moved since this member last used it: keep their own link pointing at the new home.
          if (movedTarget) await priv.linkSpace({ ...link, target: movedTarget }).catch(() => undefined);
          return new Satchel(storage.adapter);
        })()),
    };
  });
}
