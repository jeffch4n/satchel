// Browser sign-in: GET /api/connect[?agents=grok,muse] starts Google sign-in.
import { connectDepsFromEnv, handleConnect } from "../../src/server/connect.js";

const deps = connectDepsFromEnv();
export const GET = (req: Request) => handleConnect(req, deps);
