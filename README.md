# Satchel (hosted app)

This is the private repository for the hosted Satchel app: the Google sign-in and onboarding flow, shared-space invites through the Google Picker, the website and user docs, and the Vercel deployment. It will also hold the setup app and billing.

The engine (context format, Sheets, Postgres and GitHub adapters, MCP server, A2A, shared spaces, the Sheets-to-Postgres move) is the public, Apache-2.0 [Satchel SDK](https://github.com/jeffch4n/satchel-sdk). Change the engine there, tag a release, then bump `@jeffch4n/satchel-sdk` in `package.json` here.

Live at https://satchel-orcin.vercel.app (docs at `/docs/`).

## What's here

| Path | What it is |
| --- | --- |
| `src/server/connect.ts` | Browser setup: storage choice (Sheets, Postgres or GitHub), issuing keys, the manage hub, moving to Postgres, shared-space create and join |
| `src/server/oauth.ts` | OAuth 2.1 sign-in so assistants connect with just the MCP URL |
| `src/server/setup.ts` | Page templates and per-assistant setup guides |
| `api/` | Vercel functions: `/api/mcp` and `/api/a2a` (from the SDK), `/api/connect` and `/api/oauth` (this repo) |
| `public/` | Landing page and user docs, served as static files |
| `vercel.json` | Build and the `/.well-known/` rewrites (Agent Card, OAuth discovery) |
| `docs/SETUP.md` | Deploying this app with its Google Cloud setup |

## Develop

```sh
npm install        # also builds the SDK from its tagged release
npm run typecheck
npm test
```

To work on the SDK and the app together, run `npm link` in a clone of `satchel-sdk`, then `npm link @jeffch4n/satchel-sdk` here.

## Deploy

Vercel builds from `main`. Environment variables are listed in `.env.example`: `SATCHEL_SECRET`, `SATCHEL_URL`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, for shared spaces `GOOGLE_API_KEY` and `GOOGLE_APP_ID`, and optionally the `SATCHEL_CAPTURE_LLM_*` settings. Never commit real values. CI runs a secret scan.
