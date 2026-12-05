// A2A JSON-RPC endpoint: POST /api/a2a with `Authorization: Bearer sat1_…`.
import { handleA2ARequest } from "../../src/a2a/handler.js";
import { depsFromEnv } from "../../src/server/handler.js";
import { lazyHandler } from "../../src/server/lazy.js";

const handle = lazyHandler(() => depsFromEnv(), handleA2ARequest);

export const GET = handle;
export const POST = handle;
