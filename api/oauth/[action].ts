// OAuth 2.1 endpoints for MCP sign-in, plus the discovery documents.
// vercel.json rewrites /.well-known/oauth-* and openid-configuration here.
import { handleOAuth, oauthDepsFromEnv } from "../../src/server/oauth.js";
import { lazyHandler } from "../../src/server/lazy.js";

const handle = lazyHandler(() => oauthDepsFromEnv(), handleOAuth);

export const GET = handle;
export const POST = handle;
export const OPTIONS = handle;
