# Setting up and self-hosting Satchel

Satchel is a stateless MCP + A2A bridge. Your context lives in **your own storage** (Google Sheets or Postgres) and the hosted server never keeps a copy.

---

## 1. Quick setup (hosted)

1. In Claude, Cursor, or ChatGPT, add a remote MCP server named **Satchel** with the URL `https://<your host>/api/mcp` and no key.
2. When the browser opens, choose **Continue with Google**. Satchel creates a spreadsheet in your Google Drive (using the narrow `drive.file` scope — it cannot see any other files in your Drive) and connects that assistant. It shows up on `/api/connect/manage` under the name the app registered with.
3. For an assistant that asks for a key, or for **Dots** (no MCP yet), open `/api/connect`, pick it, and copy the `sat1_…` key from its card. Pasted keys keep working alongside sign-in.
4. Use the **Test your first sync** prompt on `/api/connect/manage` to confirm your assistant is connected. The handoff an assistant sees first is a short profile (who you are, timezone, tone, a few preferences, and the active thread), not the whole store. Lookups use `satchel_recall`.

### Shared spaces
- Open `/api/connect/space` (or click **Create a shared space** from `/api/connect/manage`) to create a separate store for home, a trip, or a project.
- Choose **Editor** or **Reader** permissions for invited people, and send them the generated join link.
- Manage spaces, remove members (with optional Google Drive unsharing), resolve conflicts inline, undo recent writes, or restore a superseded or forgotten record right from `/api/connect/manage`.

---

## 2. Self-hosting on Vercel

Deploy this repo to Vercel and set these environment variables:

| Variable | Required | Purpose |
| --- | --- | --- |
| `SATCHEL_SECRET` | Yes | 32-byte base64 key or 32+ char passphrase sealing `sat1_` / `spc1_` / `satw1_` tokens |
| `SATCHEL_SECRET_PREVIOUS` | Optional | Comma-separated previous keys for zero-downtime key rotation |
| `SATCHEL_URL` | Yes (web connect) | Public base URL, e.g. `https://satchel.yourdomain.com` |
| `GOOGLE_CLIENT_ID` | Yes (Sheets) | Google Cloud OAuth 2.0 Web Client ID |
| `GOOGLE_CLIENT_SECRET` | Yes (Sheets) | Google Cloud OAuth 2.0 Web Client Secret |
| `GOOGLE_API_KEY` | Optional (Join space) | Google Picker API key |
| `GOOGLE_APP_ID` | Optional (Join space) | Google Cloud project number for Picker |

### Google Cloud OAuth checklist
1. Enable **Google Sheets API** and **Google Drive API** (plus **Google Picker API** for joining shared spaces).
2. Under **Google Auth Platform → Branding**, fill in App name, Home page, Privacy Policy (`/docs/#privacy`), and Authorized domains.
3. Under **Audience**, click **Publish app** (switches from *Testing* to *In production*, which lifts the 7-day refresh token expiry and test-user allowlist). Attach a custom domain verified in Google Search Console to remove the "Unverified app" screen.
4. Add both of these to **Authorized redirect URIs**:
   - `<SATCHEL_URL>/api/connect/callback` (the manage-page sign-in)
   - `<SATCHEL_URL>/api/oauth/callback` (MCP sign-in from Claude, Cursor, and ChatGPT)

   No new environment variables. Sign-in reuses `SATCHEL_SECRET`, `SATCHEL_URL`, `GOOGLE_CLIENT_ID`, and `GOOGLE_CLIENT_SECRET`. Until the OAuth callback is listed, pasted `sat1_` keys still work and browser sign-in from an assistant fails at Google.

---

## 3. Self-hosting with Node or Docker (non-Vercel)

Any runtime that supports Web Standard `Request` / `Response` (Node 20+, Fly.io, Railway, Cloudflare, Docker) can run `handleMcpRequest`, `handleA2ARequest`, and `handleConnect` directly from `src/index.ts`.

Example minimal Dockerfile (Node 22):

```dockerfile
FROM node:22-slim
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY . .
ENV PORT=3000
EXPOSE 3000
CMD ["npx", "tsx", "-e", "import http from 'node:http'; import { depsFromEnv, handleMcpRequest } from './src/index.js'; const deps = depsFromEnv(); http.createServer(async (req, res) => { const url = new URL(req.url ?? '/', 'http://localhost'); const body = req.method === 'POST' ? await new Promise(r => { const c=[]; req.on('data', d=>c.push(d)); req.on('end', ()=>r(Buffer.concat(c))); }) : undefined; const out = await handleMcpRequest(new Request(url, { method: req.method, headers: req.headers, body }), deps); res.writeHead(out.status, Object.fromEntries(out.headers)); res.end(Buffer.from(await out.arrayBuffer())); }).listen(process.env.PORT || 3000);"]
```

---

## 4. Migrating from Google Sheets to Postgres (or exporting Markdown)

From a clone of the [SDK](https://github.com/jeffch4n/satchel-sdk), use `scripts/migrate.ts` to move everything (records, manifest, and full log) with nothing lost:

```sh
# Migrate Google Sheets -> Postgres
GOOGLE_CLIENT_ID=... GOOGLE_CLIENT_SECRET=... GOOGLE_REFRESH_TOKEN=... \
  SPREADSHEET_ID=... DATABASE_URL=postgres://user:pass@host/db \
  npx tsx scripts/migrate.ts sheets-to-postgres

# Export to portable Markdown + JSONL files
DATABASE_URL=postgres://user:pass@host/db \
  npx tsx scripts/migrate.ts export ./satchel-backup
```

On `/api/connect/manage`, **Move to Postgres or Supabase** does the same move in the browser: paste a connection URL and Satchel locks the sheet, copies everything (records, versions, history, grants, messages and read state), replays any write that landed during the copy, and leaves a sealed pointer in the sheet. Existing keys keep working because the server follows that pointer; keys minted after the move go straight to Postgres. Shared spaces move the same way (owner only), and every other member gets their own database login. Postgres spaces can also be created from the terminal with the SDK's `scripts/space.ts`. How the locked move works: [`src/server/move.ts`](https://github.com/jeffch4n/satchel-sdk/blob/main/src/server/move.ts) in the SDK.
