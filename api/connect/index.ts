// Browser sign-in: GET /api/connect[?agents=grok,muse] starts Google sign-in.
// Also serves /api/connect/space (create a shared space) and /api/connect/join (join one).
import { connectDepsFromEnv, handleConnect } from "../../src/server/connect.js";
import { lazyHandler } from "../../src/server/lazy.js";

export const GET = lazyHandler(() => {
  if (!process.env.GOOGLE_CLIENT_ID || !process.env.GOOGLE_CLIENT_SECRET) {
    throw new Error("Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET");
  }
  return connectDepsFromEnv();
}, handleConnect);

export const POST = GET;
