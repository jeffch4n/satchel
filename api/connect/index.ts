// Browser sign-in: GET /api/connect[?agents=grok,muse] starts Google sign-in.
// Also serves /api/connect/space (create a shared space) and /api/connect/join (join one).
import { connectDepsFromEnv, handleConnect } from "../../src/server/connect.js";
import { lazyHandler } from "../../src/server/lazy.js";

export const GET = lazyHandler(() => connectDepsFromEnv(), handleConnect);

export const POST = GET;
