# Demo setup

This gets Satchel running end to end: your context in a Google Sheet in your own Drive, a serverless MCP endpoint on Vercel, and Grok, Grok Bot and Muse reading and writing the same context. It takes about 15 minutes, all in the browser.

Nothing you create here goes in the repository. Secrets live only in Vercel's environment variables (and your `.env` if you use the terminal script; it is ignored by git).

## 1. Deploy to Vercel

1. In [Vercel](https://vercel.com/new), import the `satchel` repository. Leave the framework as **Other**; `vercel.json` already sets the build.
2. Under **Environment Variables**, add:
   - `SATCHEL_SECRET` (mark it **Sensitive**): a random passphrase of at least 32 characters, for example one your password manager generates, or 32 bytes in base64. If it ever leaks, replace it: every connector stops working and you sign in again.
   - `SATCHEL_URL`: the deployment's production URL, for example `https://satchel-abc.vercel.app`.
3. Deploy.

## 2. Create a Google OAuth client

1. Open [Google Cloud Console](https://console.cloud.google.com/) and create a project, for example "Satchel".
2. **APIs & Services → Library:** enable the **Google Sheets API**.
3. **Google Auth Platform → Branding:** fill in the app name and your email. Under **Audience**, choose **External** and add your own Google account as a test user.
4. **Data Access:** add the scope `.../auth/drive.file`. Satchel then sees only the files it creates, nothing else in your Drive.
5. **Clients → Create client:** choose **Web application**. Under **Authorized redirect URIs**, add `<SATCHEL_URL>/api/connect/callback`.
6. Add the client ID and secret to Vercel as `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`, then redeploy.

While the app is in Testing mode, Google expires the sign-in after 7 days. That's fine for a demo: sign in again when it lapses. Publishing the app removes the limit.

## 3. Sign in

Open `<SATCHEL_URL>/api/connect` in your browser, pick your assistants and sign in with Google. You land on `/api/connect/manage`, which shows setup steps and keys for each assistant and lets you replace a key or disconnect one later. `?agents=muse,dots` skips the picker.

It creates a **Satchel** spreadsheet in your Drive, grants each agent access, adds a starter thread, and shows a connector for each agent once. Treat each one like a password.

Prefer a terminal? `npx tsx --env-file=.env scripts/connect-google.ts grok grok-bot muse` does the same, if you also add `http://127.0.0.1:8765/callback` as a redirect URI.

## 4. Add Satchel to each agent

| Agent | How |
| --- | --- |
| Grok | Connectors → New Connector → Custom. Use the **URL** and paste the **Bearer token** when asked for authentication. If it only takes a URL, use the **URL only** line. |
| Grok Bot | Ask the bot in chat to add an MCP server with the **URL** and the header `Authorization: Bearer <token>`. |
| Muse | Add a remote MCP server with your usual command, using the **URL** and **Bearer token**. |
| Dots | No custom MCP yet. Ask another assistant for `satchel_handoff` and paste the text. |

## 5. Try it

1. In Grok: "Check Satchel and add that I'm vegetarian and planning a Japan trip in April with a $250 per night hotel cap."
2. Open your sheet: the new rows are there, with `grok` as the source.
3. In Muse: "What do you know about my Japan trip from Satchel?" It should pick up the dates and the budget cap without asking again.
4. Edit a cell in the sheet by hand, then ask either agent again. Your edit wins.

## 6. Share a space with someone (optional)

A shared space lets your assistants and another person's assistants leave each other messages and keep shared threads, without touching either person's own Satchel.

1. In Google Cloud Console, **APIs & Services → Library:** enable the **Google Drive API** and the **Google Picker API**.
2. **APIs & Services → Credentials → Create credentials → API key.** Restrict it to the Google Picker API, and to your `SATCHEL_URL` as the website. Add it to Vercel as `GOOGLE_API_KEY`.
3. Add your project **number** (on the Cloud Console home page) to Vercel as `GOOGLE_APP_ID`, then redeploy.
4. Open `<SATCHEL_URL>/api/connect/space`, name the space, and enter the other person's email. Google emails them a link.
5. They open the link, sign in with Google and pick the shared sheet. If they don't have a Satchel yet, they get one, with connectors for their assistants.
6. Try it: tell your Muse "Leave Alex a note in Home: can you do pickup Thursday?" Next time Alex talks to their Muse, it brings it up.

While your Google app is in Testing mode, add the other person as a test user too.

Postgres users can do the same from the terminal with `scripts/space.ts` (create, invite, join, remove, leave).

## 7. Wake agents with A2A (optional)

Satchel's A2A Agent Card is at `<SATCHEL_URL>/.well-known/agent-card.json`. An agent that can receive A2A push notifications can ask to be woken when a message arrives: in chat, ask it to call `satchel_wake_setup` with its HTTPS endpoint, or point its A2A client at the card and register a push notification config with the same Satchel token. Agents that can't be woken see messages on their next check. Details: [A2A.md](A2A.md).

## Moving to Postgres later

On the manage page (`/api/connect/manage`), **Storage → Move to Postgres or Supabase** moves a Satchel in one step: paste a connection URL and it locks the sheet for the copy, copies everything (records, versions, history, grants, messages and read state), replays any write that landed during the copy, and leaves a sealed pointer in the sheet. Existing keys keep working because the server follows that pointer; keys minted after the move go straight to Postgres. Shared spaces move the same way (owner only), and every other member gets their own database login. How it works: `src/server/move.ts`.

From code, `migrate()` still copies one store to another, and `moveStore()` does the whole locked move.
