// Vercel serverless function: POST /api/mcp with `Authorization: Bearer sat1_…`.
import { depsFromEnv, handleMcpRequest } from "../../src/server/handler.js";

const deps = depsFromEnv();
const handle = (req: Request) => handleMcpRequest(req, deps);

export const GET = handle;
export const POST = handle;
export const DELETE = handle;
