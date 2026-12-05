# Satchel

Satchel keeps one body of context (preferences, memories and active threads) in sync across your always-on agents, such as Muse and Dots. The context lives in storage **you** own. Satchel never stores it.

User docs and sign-in: https://satchel-orcin.vercel.app (docs at `/docs/`, source in `public/`).

## What's here (step 2: storage)

| Path | What it is |
| --- | --- |
| `src/core/types.ts` | Record types: `preference`, `memory`, `thread` (Decided / Still open / Next step), `message` (agent inbox) |
| `src/core/adapter.ts` | `StorageAdapter`, the contract every backend implements |
| `src/core/satchel.ts` | `Satchel`: merge rules, status rules, per-agent grants, privacy, conflicts |
| `src/core/files.ts` | The portable file export (Markdown + front matter, JSONL log) and `migrate()` |
| `src/adapters/sheets.ts` | Google Sheets backend for beginners: one spreadsheet, a tab per record type |
| `src/adapters/postgres.ts` | Postgres backend for advanced users (works with Supabase and Neon) |
| `src/adapters/memory.ts` | In-memory reference adapter |
| `src/a2a/` | A2A: Agent Card, JSON-RPC endpoint, and wake-ups (push notifications) |
| `test/conformance.ts` | The suite any adapter must pass, including your own |

## Rules Satchel enforces

- **Writers send the version they read.** A stale write is not applied. Both versions are kept, and `conflicts()` lists them for the user.
- **Retries are safe.** The same idempotency key is never applied twice.
- **Leaving a field out never erases it.** Deleting is a separate, explicit call. Forgetting hides a record (it stays in storage and in the log) after a preview; a write can name the records it replaces, and those become history. Suggested records from capture can be replaced or forgotten the same way.
- **Only a user statement or evidence can confirm.** Setting `status: "confirmed"` needs `confirmedBy`. `satchel_capture` only saves `suggested` records.
- **Agents see only what they're granted, and never `private` records.**
- **A decision can cite the records it rests on.** The handoff shows those ids and a few related memories, so the next assistant can open the evidence before it changes the decision. Private records can't be cited.
- **Everything is logged**, with the agent that wrote it, so any change can be reviewed or undone.

## Usage

```ts
import { Satchel, SheetsAdapter, GoogleSheetsClient, PostgresAdapter, migrate, USER } from "satchel";

// Beginner: a Google Sheet in their own Drive (OAuth scope: drive.file)
const spreadsheetId = await GoogleSheetsClient.create(auth);
const satchel = new Satchel(new SheetsAdapter(new GoogleSheetsClient(auth, spreadsheetId)));
await satchel.init();
await satchel.grant({ agent: "grok", read: ["preference", "thread"], write: ["thread"] });

await satchel.write(
  { type: "thread", title: "Japan trip", decided: ["Apr 3 to 12", "Max $250/night"], open: ["Hotel A or B"], next: "Compare the two hotels" },
  { agent: USER },
);

// Later, move to Postgres with nothing lost
await migrate(satchel.storage, new PostgresAdapter({ connection: process.env.DATABASE_URL! }));
```

## Develop

```sh
npm install
npm run typecheck
DATABASE_URL=postgres://postgres:postgres@localhost/satchel_test npm test   # Postgres tests skip without it
```

## Writing your own adapter

Implement `StorageAdapter` (including `apply`, which updates several records together) and run the conformance suite against it. `search()` is optional: without it, `Satchel.recall` ranks with a keyword match.

```ts
import { conformance } from "./test/conformance.js";
conformance("my-store", async () => new MyStoreAdapter(/* a fresh, empty store */));
```

## MCP server (step 3)

Agents that support remote MCP (Claude, Cursor, ChatGPT, Grok, Muse) connect to one stateless serverless function, `api/mcp/index.ts`. It keeps nothing between requests.

**With the URL alone.** Add `https://<your host>/api/mcp`. The server answers `401` with OAuth protected-resource metadata. The client registers, sends the user through Google sign-in (PKCE), and comes back with an access token. That token is a normal `sat1_` credential for a grant named after the client, so it shows up on Your Satchel and can be replaced or disconnected there. Client registrations, sign-in transactions, and authorization codes are sealed with `SATCHEL_SECRET`. The only OAuth state that changes is the current refresh-token id, stored on the grant in the user's own manifest.

**With a pasted key.** The same endpoint still accepts `Authorization: Bearer sat1_…`, or the key as the last URL segment for clients that only take a URL. Inside the credential are the agent's name and the user's own storage location and token.

Either way, the function connects to the user's Sheet or Postgres, applies the user's grants, answers, and disconnects.

Tools: `satchel_handoff` (a short standing profile: identity, timezone, tone, a few preferences, the active thread with the record ids behind decided items, and a few related memories — not the whole store), `satchel_recall` (the current records most relevant to a query, ranked and limited; Postgres full-text search, or a keyword match on a Sheet or in memory; superseded and forgotten records are left out), `satchel_list`, `satchel_get`, `satchel_write` (including `cite` and `supersedes`), `satchel_capture`, `satchel_forget`, and the agent inbox: `satchel_send_message`, `satchel_inbox`, `satchel_mark_read`, `satchel_wake_setup`. A write can pass `supersedes` so older records, including suggestions, drop out of current reads and stay as history. `satchel_forget` previews by default and, only when `confirm` is true, soft-deletes by id or by a title/body match; the audit log records it and the user can restore it. `satchel_capture` turns a chunk of conversation into a few suggested records, each with a short quote, and skips facts that are still current. It works with no model key. Set `SATCHEL_CAPTURE_LLM_URL` to an OpenAI-compatible chat completions endpoint to use a model instead; if that call fails, the built-in extractor runs. The chunk is sent to that URL only when the variable is set. A message is saved in the user's own storage and deleted once everyone it was for has read it. If the recipient registered an A2A endpoint, Satchel wakes it right away; otherwise the recipient sees it on its next check. With shared spaces (`satchel_spaces`, and a `space` argument on every tool), different people's assistants can message each other and share threads; see [docs/SHARED-SPACES.md](docs/SHARED-SPACES.md). Capture writes only in the space you name, and private facts are dropped rather than saved in a shared space. Agents can't hard-delete, can't read private records, and can't confirm anything without the user's word or evidence. The user confirms or dismisses open suggestions on `/api/connect/manage`. A2A agents call `satchel/capture` on the private Satchel. Replacing and forgetting facts stay on MCP.

## A2A

Satchel is also an [A2A](https://a2a-protocol.org) agent (protocol 1.0, plus 0.3 for older agents). Its Agent Card is at `/.well-known/agent-card.json`, and its JSON-RPC endpoint is `/api/a2a`, with the same `sat1_` credential. Any A2A agent can leave a message in the user's inbox, and any agent that registers a push endpoint gets woken when a message arrives for it. See [docs/A2A.md](docs/A2A.md).

Deploy on Vercel with `SATCHEL_SECRET`, `SATCHEL_URL`, `GOOGLE_CLIENT_ID`, and `GOOGLE_CLIENT_SECRET` (see `.env.example`). The Google client needs two redirect URIs: `<SATCHEL_URL>/api/connect/callback` and `<SATCHEL_URL>/api/oauth/callback`. No new variables for MCP sign-in. Never commit real values: this repository is public, and CI runs a secret scan.

To run the demo end to end, follow [docs/SETUP.md](docs/SETUP.md). The setup app will replace these steps for users.

## Next: shared spaces

[docs/SHARED-SPACES.md](docs/SHARED-SPACES.md) proposes how two people's agents (for example, a couple's Muses) share context through a shared Satchel while each keeps a private one.
