// Vercel serverless function: POST /api/mcp (credential in the Authorization header)
// or /api/mcp/<credential> for clients that only take a URL (see vercel.json).
import { depsFromEnv, handleMcpRequest } from "../src/server/handler.js";

const deps = depsFromEnv();
const handle = (req: Request) => handleMcpRequest(req, deps);

export const GET = handle;
export const POST = handle;
export const DELETE = handle;
