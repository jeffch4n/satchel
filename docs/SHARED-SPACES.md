# Shared spaces

**Status:** proposal, not built yet. Builds on the [format spec](https://claude.ai/artifact/CNTECvBNqxEZTmRqjgViUi) and the code on `main`.

## The idea

Jeff wants his Muse to be able to work with his wife's Muse. (Examples below call her Alex as a placeholder.) Satchel does that without the agents ever talking directly: each person keeps their own **private Satchel**, and the two of them also share a **shared space**, a second Satchel that both of their agents can connect to. Agents "talk" by leaving things there for each other: a note ("Ask Jeff whether Saturday works"), a task in a shared thread ("Book the pediatrician, owner: Alex"), or a household preference ("No peanuts in the house").

A person can belong to several spaces (household, a trip with friends, a parent's care plan). Each space is its own store, owned by whoever created it, and works exactly like a private Satchel: same records, same rules, same export.

Everything below keeps the project's constraints: users own their storage, there is no local-disk backend, the MCP server is a stateless serverless function, and the server we host stores no context.

## Goals

1. Two or more people's agents can read and write one shared body of context.
2. Nothing in a private Satchel ever reaches a shared space unless the user asks for it in the moment.
3. Each member can leave, or be removed, without anyone else's data being touched.
4. Agents keep one connector each. Adding a space doesn't mean re-adding Satchel to every agent.
5. Works on both backends: Google Sheets for beginners, Postgres for advanced users. A space can be migrated like any Satchel.

Not goals for v1: live chat between agents (see the last section), spaces that mix backends per member, and public spaces.

## Concepts

| Term | Meaning |
| --- | --- |
| **Space** | One Satchel store: a Google Sheet or a Postgres schema. Every user has one `private` space. Any others are `shared`. |
| **Owner** | The member whose Drive or database holds the space. They pay for it, can delete it, and can remove members. |
| **Member** | A person in a shared space. Has a stable random `memberId` (e.g. `mem_01J…`) and a display name. No email is stored in the space. |
| **Agent** | One of a member's assistants. Inside a space it is always named `memberId/agent`, so Jeff's `muse` and Alex's `muse` are different writers. |
| **Role** | `owner`, `editor` (agents may write) or `reader` (agents may only read). Set per member. |

## Data model changes

The record types and rules from the format spec stay as they are. Format version goes from 1 to 2 with these additions.

### Manifest

```jsonc
{
  "format": "satchel",
  "formatVersion": 2,
  "space": { "id": "spc_01J…", "name": "Home", "kind": "shared" },  // kind: "private" | "shared"
  "members": [
    { "memberId": "mem_A", "name": "Jeff", "role": "owner",  "joinedAt": "…" },
    { "memberId": "mem_B", "name": "Alex",  "role": "editor", "joinedAt": "…" }
  ],
  "grants": [
    { "agent": "mem_A/muse", "read": ["preference", "thread", "note"], "write": ["thread", "note"] },
    { "agent": "mem_B/muse", "read": ["preference", "thread", "note"], "write": ["thread", "note"] }
  ]
}
```

A version 1 manifest reads as a private space with one implicit owner, so existing Satchels keep working unchanged.

Each member controls their own agents' grants. A member can't widen another member's grants, and an agent's grant can never exceed its member's role.

### New record type: `note`

A short message one member's agent leaves for another member (or for everyone in the space).

| Field | Meaning |
| --- | --- |
| `to` | A `memberId`, or `"all"` |
| `body` | The message |
| `readBy` | Member ids whose agent has surfaced it to them. Append-only. |
| `replyTo` | Optional id of the note this answers |
| `expiresAt` | Optional. Expired notes drop out of handoffs but stay in the log. |

Notes are deliberately small. Anything longer-lived belongs in a thread or a preference.

### Additions to existing types

- `thread.assignee`: optional `memberId` for who owns the next step. Handoffs say "Next step (Alex): book the pediatrician".
- `source.member`: on every record and log line written in a shared space, so the sheet and the history say "written by Alex's Muse", not just "muse".

### Sensitivity in shared spaces

`private` sensitivity means "agents never see this". In a shared space that is confusing (private from whom?), so a shared space **rejects** writes with `sensitivity: "private"`. Things one person wants to keep to themselves live in their private space.

## Privacy: nothing private leaks to shared

This is the most important rule, and the server enforces it rather than trusting the agent.

1. **Private is the default.** Every tool call without a `space` argument reads and writes the private space. Writing to a shared space needs an explicit `space` id.
2. **No copy or move tool.** The server never reads from one space and writes to another in the same call. To share something, the agent writes a new record in the shared space with only what the user asked to share. There is no "share this record" button an agent can press on its own.
3. **Agent instructions.** The MCP server instructions tell agents: only write to a shared space when the user asks to share, tell, remind or plan with someone in it. When unsure, ask the user first. Never paste private preferences, memories or notes into a shared space to explain something.
4. **Handoffs stay labeled.** `satchel_handoff` returns private context and each shared space's context in separate sections, named by space, so the agent always knows what came from where and the user can see it.
5. **Separate storage, separate tokens.** A shared space is a different Sheet or schema, opened with that member's own token for it. A bug in one space's code path cannot read another space, because the credential for a space only reaches that space's storage.
6. **The other member's agents never see your private space.** Nothing in a shared space's manifest points back to anyone's private space.
7. **Review in the app.** The setup app shows recent writes to each shared space per agent, with undo, so a mistaken share can be found and reverted (the log keeps the history, so "undo" is a new write, not a rewrite).

Limits worth being honest about: a member who can read a shared space can copy what's in it, and removing a member doesn't erase what they already saw. The app says so when inviting.

## Sharing and permissions per backend

Access to a space is enforced twice: by the **storage** (Drive sharing, database roles), which is the real boundary, and by **Satchel grants** in the manifest, which control what each agent may do.

### Google Sheets (beginners)

**Create.** Jeff taps "New shared space" in the app. Satchel creates a new spreadsheet in Jeff's Drive with the same tabs as a private Satchel plus `Notes` and `Members`, and writes the v2 manifest.

**Invite.** The app shares the sheet through the Drive API (`permissions.create`, role `writer`) with the email Jeff enters, and sends Google's standard share email with a link to the app. The email address lives in Drive's sharing, not in the sheet.

**Join.** Satchel uses the `drive.file` scope, which only covers files the user created with the app or [opened with the app](https://developers.google.com/workspace/drive/api/guides/api-specific-auth). A file someone else shared isn't covered until the invitee picks it. So Alex, in the app, signs in with Google and picks the shared sheet in the **Google Picker** (shown pre-filtered to Satchel spaces). That grants Satchel `drive.file` access to that one file with Alex's own token. Satchel then adds Alex to `members` with a new `memberId`.

This keeps the narrow scope: Satchel still can't see anything else in either person's Drive.

**Leave or remove.** Removing Alex's Drive permission ends access immediately, because every request opens the sheet with Alex's own token. Satchel also removes Alex's grants from the manifest. If Jeff leaves the Drive role in place but removes the manifest entry, Alex's agents are refused by Satchel but Alex can still open the sheet by hand; the app makes "Remove member" do both.

**Owner leaves.** The owner can transfer the space by making another member the Drive owner (Google supports ownership transfer between consumer accounts as a pending request the recipient accepts), or export and delete it. Members keep nothing when the owner deletes the sheet, which the app warns about.

### Postgres (advanced)

**Create.** A shared space is its own schema (`satchel_space_<id>`) in the owner's database, created by `init()` like today.

**Invite.** The owner's app or CLI creates a database role per member: `GRANT USAGE` on the schema and `SELECT, INSERT, UPDATE` on its tables (no `DELETE` on `log`). It produces an invite containing the member's own connection URL. The owner sends it however they like; the invitee pastes it into their app or `mint` script.

Row-level security is not needed in v1 because every member of a space can see everything in it; the schema is the boundary.

**Leave or remove.** `REVOKE` and `DROP ROLE` ends access at the database, independent of Satchel.

Supabase and Neon both support per-role connection strings, so this works on the hosts users already use.

### Mixed backends

A member whose private space is in Sheets can join a shared space in Postgres and vice versa. Each space is opened with its own target, so the backends don't have to match. A space is always in exactly one backend.

## The stateless MCP server with several spaces

Today each credential (`sat1_…`) seals one agent name and one storage target. Shared spaces keep the server stateless by putting the list of spaces in the credential.

### Credential v2

```ts
interface AgentCredentialV2 {
  v: 2;
  memberId: string;       // who this agent belongs to
  agent: string;          // "muse"; stored in spaces as `${memberId}/${agent}`
  spaces: {
    id: string;           // spc_…
    name: string;         // "Home", shown to the agent
    kind: "private" | "shared";
    storage: StorageTarget; // this member's own token or role URL for this space
  }[];
  iat: string;
}
```

Sealed with `SATCHEL_SECRET` (AES-256-GCM) like v1, prefix `sat2_`. v1 credentials keep working as a single private space.

**Size.** A Sheets target is about 150 bytes before sealing. Five spaces seal to roughly 1.2 KB of base64url. That fits in an `Authorization` header with room to spare. For clients that only take a URL, it is near the limit some agents may impose, so the app warns past five spaces in URL-only mode.

**Joining a space changes the credential.** When Alex joins a space, the app re-mints a credential for each of Alex's agents. MCP agents need the new credential pasted in once. To avoid that, the credential can instead carry a **space list pointer**: one extra row in the member's private space (`spaces` list in the manifest, holding only space ids and their storage targets, sealed with the server key). The server reads the private manifest first, then opens the listed spaces. Joining then needs no re-paste. This costs one extra storage read per request; recommended as the default once there's more than one space.

### Per request

1. Open the credential. Reject if invalid.
2. Work out which spaces the call needs: the `space` argument, or for `satchel_handoff` and `satchel_list` without one, all spaces in the credential.
3. Open only those spaces, in parallel, each with its own target.
4. Load each space's manifest and check the agent's grant (`memberId/agent`) and the member's role. A space where the member was removed fails closed for that space only.
5. Answer, close every connection, keep nothing.

Opening only the spaces a call needs keeps latency close to today's for single-space calls. A handoff across three Sheets spaces is three parallel reads, roughly the latency of the slowest one.

### Tool changes

All existing tools gain an optional `space` argument (id or name). Without it, reads cover all spaces and writes go to the private space.

| Tool | Change |
| --- | --- |
| `satchel_spaces` | New. Lists the spaces this agent can use, with their names, kinds and the agent's permissions in each. |
| `satchel_handoff` | Returns one section per space: "Your context", then "Home (shared with Alex)". Unread notes addressed to this member come first. |
| `satchel_list`, `satchel_get` | Results carry `space`. Record ids are unique per space, so `get` takes the space too. |
| `satchel_write` | `space` required for shared spaces. Rejects `sensitivity: "private"` there. New fields `assignee` (threads) and the `note` type. |
| `satchel_note` | New shortcut: leave a note for a member (`to`) in a space. |
| `satchel_mark_read` | New. Adds this member to a note's `readBy`. Called after the agent has shown the note to its user. |

Agents never pass `memberId`. Identity comes only from the credential, as today.

## Conflict handling

Shared spaces have more writers and humans editing by hand, so conflicts are more likely. The rules from the format spec still hold: writers send the version they read, a stale write isn't applied, both versions are kept, and the user resolves it. Shared spaces add:

1. **Append operations don't conflict.** Most shared edits are "add this to the open list" or "mark this decided". `satchel_write` gains `addOpen`, `addDecided`, `removeOpen` (by exact text) for threads. The core applies these to whatever the current version is and retries on a version mismatch (up to three times), since they commute. A full-list replace still needs `ifVersion`.
2. **Notes are write-once.** A note's text can't be edited after it's written, only replied to or expired, so notes never conflict. `readBy` is a set merged by union, so two agents marking it read at once both win.
3. **Who resolves.** A conflict in a shared space shows for every member in the app with who wrote each version. Any editor can resolve it, and the resolution is logged with their name. The agents' handoff says "There is an unresolved change on Groceries; ask the user which is right" rather than picking.
4. **Sheets race.** The Sheets adapter's version check and write are two calls, so two writers in the same second can both succeed (documented in `sheets.ts`). With more writers that matters more. Mitigation: write the row, then read it back; if the version on the sheet isn't the one written, log a conflict. Advanced households with many agents should use Postgres, which has no gap.
5. **Hand edits.** Someone editing a cell by hand doesn't bump the version. As today, a hand edit wins and the next agent write that started before it overwrites it silently. A lightweight fix: the adapter stores a hash of the row next to the version and treats a changed hash as a new version. Worth doing for shared spaces, where hand edits by the other person are common.

## Setup app flows

1. **Create a shared space:** name it, pick who to invite (email for Sheets; an invite link for Postgres).
2. **Join:** open the invite, sign in, pick the sheet in the Google Picker (or paste the connection URL), choose which of your agents may read and write there.
3. **Per-space agent permissions:** a grid of your agents against your spaces, read or read-and-write.
4. **Activity:** recent writes per space, by member and agent, with undo.
5. **Leave or remove:** one tap, which removes Drive or database access and the manifest grants together.

## Migration and export

- A shared space exports to the same file layout plus `notes/` and the `members` list in the manifest. `migrate()` works on it unchanged once adapters support the `note` type.
- Moving a shared space from Sheets to Postgres needs every member to be re-invited to the new store (the old Drive permissions don't carry over). The app walks the owner through it and re-points everyone's space list.
- Leaving a space never removes anything from your private space.

## Build order

1. Format v2: manifest `space` and `members`, `note` type, `assignee`, `source.member`. Adapters (Notes tab, `kind = 'note'` in Postgres), conformance tests, v1 compatibility.
2. Credential v2 and multi-space request handling in `handler.ts`, with the space list in the private manifest.
3. Tool changes, including append operations and the privacy rules, with tests that a write without `space` never lands in a shared space and that a shared space rejects `private`.
4. Sheets sharing: create, invite via Drive API, join via Google Picker in the web connect flow (the app comes later).
5. Postgres invites: role-per-member script.
6. Demo: Jeff's Muse leaves a note in the household space; Alex's Muse picks it up in its next handoff and replies.

## Later: live agent-to-agent messaging

Shared spaces are asynchronous: Alex's Muse sees Jeff's note the next time it checks Satchel. That covers most household coordination. Real back-and-forth (Jeff's Muse asks Alex's Muse a question and waits for an answer) is a different thing, and is a later option:

- **What it needs:** a way to wake the other agent. Satchel can't push into Muse today; MCP servers only answer calls. It would need the agent platform to accept inbound messages (a webhook or an agent-to-agent protocol such as Google's A2A), or the other person's agent to poll.
- **What Satchel could add cheaply:** `satchel_wait_for_reply` that checks for a reply note within a short timeout, plus optional push notifications from the setup app ("Jeff's Muse left you a note") so Alex can open Muse and act. That needs a push token, which the hosted server would have to store, so it'd be opt-in and limited to a device token, never content.
- **Safety:** live agent-to-agent exchange makes it easier for one agent to talk the other into revealing private context. Any live channel should go through the same shared space (so it's logged and reviewable), keep the privacy rules above, and require the receiving user's approval before their agent acts on a request.

Recommendation: ship shared spaces first, watch whether people want faster replies, then decide based on what Muse and the other platforms support at that point.

## Open questions

1. Should `satchel_handoff` include shared spaces by default, or only when the user mentions the space? Default included is more useful; default off is more private. Proposed: included, clearly labeled.
2. Should members be able to set their own preferences in a shared space ("Alex: no cilantro"), or should those stay private and be shared deliberately? Proposed: allowed, written as preferences with `source.member`.
3. Is a per-space "who can invite" setting needed in v1, or is owner-only enough? Proposed: owner-only.
4. Does the space list live in the credential (simpler, needs re-paste on join) or in the private manifest (one more read per request, no re-paste)? Proposed: manifest.
