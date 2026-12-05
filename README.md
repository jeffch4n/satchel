# Satchel (hosted app)

This is the private repository for the hosted Satchel app: the Google sign-in and onboarding flow, shared-space invites through the Google Picker, the website and user docs, and the Vercel deployment. It will also hold the setup app and billing.

The engine (context format, Sheets and Postgres adapters, MCP server, A2A, shared spaces) is the public, Apache-2.0 [Satchel SDK](https://github.com/jeffch4n/satchel-sdk). Change the engine there, tag a release, then bump `@jeffch4n/satchel-sdk` in `package.json` here.

Live at https://satchel-orcin.vercel.app (docs at `/docs/`).

## What's here

| Path | What it is |
| --- | --- |
| `src/server/connect.ts` | Browser sign-in with Google, creating the user's sheet, issuing connectors, shared-space create and join |
| `api/` | Vercel functions: `/api/mcp` and `/api/a2a` (from the SDK), `/api/connect` (this repo) |
| `public/` | Landing page and user docs, served as static files |
| `vercel.json` | Build and the `/.well-known/agent-card.json` rewrite |
| `docs/SETUP.md` | Deploying this app with its Google Cloud setup |

## Develop

```sh
npm install        # also builds the SDK from its tagged release
npm run typecheck
npm test
```

To work on the SDK and the app together, run `npm link` in a clone of `satchel-sdk`, then `npm link @jeffch4n/satchel-sdk` here.

## Deploy

Vercel builds from `main`. Environment variables are listed in `.env.example`: `SATCHEL_SECRET`, `SATCHEL_URL`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, and for shared spaces `GOOGLE_API_KEY` and `GOOGLE_APP_ID`. Never commit real values. CI runs a secret scan.
