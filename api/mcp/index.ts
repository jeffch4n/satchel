// Vercel serverless function: POST /api/mcp.
// A pasted `sat1_` key or an OAuth access token goes in `Authorization: Bearer`.
// No token: 401 with the OAuth discovery challenge, so a client can sign in.
import { depsFromEnv, handleMcpRequest } from "../../src/server/handler.js";
import { lazyHandler } from "../../src/server/lazy.js";

const handle = lazyHandler(() => depsFromEnv(), handleMcpRequest);

export const GET = handle;
export const POST = handle;
export const DELETE = handle;
export const OPTIONS = handle;
