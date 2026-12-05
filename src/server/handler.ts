import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { auth as googleAuth } from "@googleapis/sheets";
import type { StorageAdapter } from "../core/adapter.js";
import type { Manifest } from "../core/types.js";
import { Satchel } from "../core/satchel.js";
import { PostgresAdapter } from "../adapters/postgres.js";
import { GoogleSheetsClient, SheetsAdapter } from "../adapters/sheets.js";
import { credentialProblem, InvalidCredentialError, openCredential, openTarget, parseKey, type StorageTarget } from "./credentials.js";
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
      return { adapter: new SheetsAdapter(new GoogleSheetsClient(oauth, target.spreadsheetId)) };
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

  const storage = await deps.openStorage(cred.storage);
  const opened: OpenedStorage[] = [storage];
  try {
    const satchel = new Satchel(storage.adapter);
    const manifest = await satchel.storage.getManifest();
    const problem = credentialProblem(cred, manifest);
    if (problem) return unauthorized(problem);
    const shared = sharedSpaces(manifest, cred.agent, deps, opened);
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
  } finally {
    await Promise.all(opened.map((s) => s.close?.().catch(() => undefined)));
  }
}

/**
 * The shared spaces this user joined, listed in their private manifest. Each
 * opens only if a tool call needs it, with this member's own access for that
 * space, so one space's credentials can never reach another.
 */
function sharedSpaces(
  manifest: Manifest | null,
  agent: string,
  deps: HandlerDeps,
  opened: OpenedStorage[],
): SpaceHandle[] {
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
          const storage = await deps.openStorage(target);
          opened.push(storage);
          const space = await storage.adapter.getManifest();
          if (space?.space?.id !== link.id) throw new Error("This space was moved or deleted");
          return new Satchel(storage.adapter);
        })()),
    };
  });
}
