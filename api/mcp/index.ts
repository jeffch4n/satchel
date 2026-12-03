// Vercel serverless function: POST /api/mcp with `Authorization: Bearer sat1_…`.
import { depsFromEnv, handleMcpRequest } from "../../src/server/handler.js";
import { lazyHandler } from "../../src/server/lazy.js";

const handle = lazyHandler(() => depsFromEnv(), handleMcpRequest);

export const GET = handle;
export const POST = handle;
export const DELETE = handle;
