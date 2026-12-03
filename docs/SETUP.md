# Demo setup

This gets Satchel running end to end: your context in a Google Sheet in your own Drive, a serverless MCP endpoint on Vercel, and Grok, Grok Bot and Muse reading and writing the same context. It takes about 20 minutes.

Nothing you create here goes in the repository. Secrets live only in your `.env` file (ignored by git) and in Vercel's environment variables.

## 1. Make a server key

```sh
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
```

Copy `.env.example` to `.env` and paste the output as `SATCHEL_SECRET`. The same value goes into Vercel in step 3. If it ever leaks, make a new one: every agent connector stops working and you re-run step 4.

## 2. Create a Google OAuth client

1. Open [Google Cloud Console](https://console.cloud.google.com/) and create a project, for example "Satchel".
2. **APIs & Services → Library:** enable the **Google Sheets API**.
3. **Google Auth Platform → Branding:** fill in the app name and your email. Under **Audience**, choose **External** and add your own Google account as a test user.
4. **Data Access:** add the scope `.../auth/drive.file`. This lets Satchel see only the files it creates, nothing else in your Drive.
5. **Clients → Create client:** choose **Desktop app**. Copy the client ID and secret into `.env` as `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`.

While the app is in Testing mode, Google expires the sign-in after 7 days. That's fine for a demo: re-run step 4 when it lapses. Publishing the app removes the limit.

## 3. Deploy to Vercel

1. In [Vercel](https://vercel.com/new), import the `satchel` repository. Leave the framework as **Other**. `vercel.json` already sets the build.
2. Under **Environment Variables**, add `SATCHEL_SECRET`, `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`, with the same values as your `.env`.
3. Deploy, and note the URL, for example `https://satchel-abc.vercel.app`. Add it to `.env` as `SATCHEL_URL`.

## 4. Connect your Google account

```sh
npm install
npx tsx --env-file=.env scripts/connect-google.ts grok grok-bot muse
```

Open the link it prints and sign in. It creates a **Satchel** spreadsheet in your Drive, grants each agent access, adds a starter thread, and prints a connector for each agent. Treat each connector like a password.

## 5. Add Satchel to each agent

| Agent | How |
| --- | --- |
| Grok | Connectors → New Connector → Custom. Use the **URL** and paste the **Bearer token** when asked for authentication. If it only takes a URL, use the **URL only** line. |
| Grok Bot | Ask the bot in chat to add an MCP server with the **URL** and the header `Authorization: Bearer <token>`. |
| Muse | Add a remote MCP server with your usual command, using the **URL** and **Bearer token**. |
| Dots | No custom MCP yet. Ask another assistant for `satchel_handoff` and paste the text. |

## 6. Try it

1. In Grok: "Check Satchel and add that I'm vegetarian and planning a Japan trip in April with a $250 per night hotel cap."
2. Open your sheet: the new rows are there, with `grok` as the source.
3. In Muse: "What do you know about my Japan trip from Satchel?" It should pick up the dates and the budget cap without asking again.
4. Edit a cell in the sheet by hand, then ask either agent again. Your edit wins.

## Moving to Postgres later

`migrate()` copies everything, including versions and history, from the sheet to any Postgres (Supabase and Neon work). Then mint new connectors that point at it with `scripts/mint.ts`.
