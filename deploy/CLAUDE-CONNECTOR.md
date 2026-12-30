# The Claude connector

The connector lets you ask Claude, in an ordinary chat, to look things up in the
app's data and to correct mistakes in it. For example:

- "In Q.C. Final, show me the slabs graded C this week."
- "Find container MSKU1234567 and tell me what is still pending."
- "Rows 412 to 440 of Batching have design code LQ-214. It should be LQ-241. Fix them."

It is **off** until you switch it on, and only a super admin can connect it.

---

## How a change works

Claude never changes anything in one go. It is always two steps:

1. **Claude proposes.** Nothing is changed. Claude shows you each cell: what it
   holds now and what it would hold.
2. **You say yes, and Claude applies it.** Exactly what was shown is written.
   If anyone changed those cells or rows in the meantime, the change is refused
   and nothing is written; Claude reads the data again and proposes afresh.

Every changed cell goes into the **Change log** in the admin panel, under your
name, marked "via Claude" with a batch number. A batch can be put back whole:
say "undo batch b_…" (or "undo the last change") and Claude restores every
cell of it. An undo is refused if those cells were changed again afterwards,
so it never overwrites newer work.

A proposal waits 15 minutes for your yes. After that Claude has to propose again.

---

## Setting it up

You need the live site (an `https://` address). Claude cannot reach a copy
running on your own computer.

### 1. Switch it on

Admin panel → **Claude connector** → **Switch on**.
The page shows the address to give Claude. It is your site's address followed
by `/mcp`, for example `https://app.example.com/mcp`.

### 2. Add it in Claude

On a personal plan (Free, Pro, Max):

1. Open Claude. Go to **Customize**, then **Connectors**
   (or open `https://claude.ai/customize/connectors`).
2. Choose **Add**, then **Add custom connector**.
3. Paste the address and choose **Continue**.
4. Leave the settings Claude detected as they are. Choose **Add**, then **Connect**.

On a Team or Enterprise plan, an owner adds it once under
**Organization settings → Connectors → Add → Custom → Web**, and then you
choose **Connect** on your own Connectors page.

### 3. Sign in

Claude opens a Levanto page titled **Connect Claude to Levanto**. Check that
the address bar shows your own site, then sign in with your own username and
password. You are sent back to Claude, connected.

**Never type your password into a chat.** Claude does not need it and never
sees it. The only place it is typed is that page, on your own site.

Only start this from Claude yourself. If a link or a message brings you to
that page without you having asked for it, close it.

### 4. Use it

In a chat, choose **+**, then **Connectors**, and turn **Levanto** on.

Claude asks before it uses a tool. The tools that only read can be set to
"Always allow". Leave **Apply a proposal** and **Undo a batch** on asking
every time: that question is your last look before data changes.

---

## Switching it off

| You want to | Do this |
|---|---|
| Stop everything now | Admin panel → Claude connector → **Switch off**. Nothing can be read or changed until it is switched on again. |
| End one connection | Admin panel → Claude connector → **Disconnect** on its line. |
| End every connection | Admin panel → Claude connector → **Disconnect all**. |
| Remove it from Claude | In Claude: Customize → Connectors → the connector's three-dot menu → **Remove**. |

Switching off does not end connections; it blocks them. They work again when
you switch back on. Use **Disconnect all** if you want every connection to
need a new sign-in.

A connection also ends by itself when:

- your password is changed, your role changes, or you stop being a super admin;
- it has not been used for 30 days;
- a full backup is restored.

Restoring a backup never switches the connector on: the switch is not part of
a backup.

---

## What it can do

- List the data workbooks (New Base, the submission log, Marketing, Container Tracker) and their sheets and columns.
- Read rows, with filters ("Quality equals C", "Date at least 01/12/2026"), a page at a time.
- Find rows by a value, such as a slab, container or invoice number.
- Propose corrections to existing cells, apply them after your yes, and undo a batch.
- Show the recent changes made through the connector.

## What it cannot do

- **Add or delete rows, or add, rename or delete sheets.** It corrects cells in rows that exist.
- **Change column headings** (row 1). The apps find their columns by them.
- **Change calculated columns.** The app fills those in; correct the columns they are worked out from.
- **Change a log** (the submission log, an app's Log tab). Logs can be read only.
- **Change more than 500 cells at once.** Larger corrections are done in parts.
- **Read or change accounts, passwords, sessions, settings or bot tokens.** The users tabs, Config and Settings tabs, the Masters lists, and any column whose heading says password, hash, token, key or code are out of reach. Anything in a cell that looks like a token or a key is shown as `(hidden)`.
- **Be used by anyone but a super admin**, or with a shared key. There is no key to share: each connection belongs to the person who signed in.
- **Write anything that looks like a password, token or key** into a cell.
- **Run fast enough to do damage unnoticed.** At most 20 change-steps and 120 reads a minute per connection.

A value is stored the way typing it into the sheet would store it: `12/05/2026`
becomes a date and `0497` becomes the number 497. The preview shows what will
be stored. To keep something as text exactly, Claude starts it with an
apostrophe (`'0497`), as in any sheet.

A very long cell (over 500 characters) is cut short when Claude reads a sheet,
and says so. To correct one, Claude reads it in full first. In the preview of
a long value you see the part that changes and how long the whole value is.

### Columns the app works out

Columns the app works out from other columns follow a change made through
Claude exactly as they follow any other change, and they follow an undo too.
Calculated columns are recalculated; in Q.C. Final "Defect 1" to
"Defect 6" are worked out again from "Defects" whenever "Defects" of a row is
changed; and in the Container Tracker "Current Step" is worked out again when
a step of a container is changed. An undo puts back the very values that were there, timestamps to the
fraction of a second.

### Very large sheets

A very large sheet is searched a slice at a time, so that a search never
holds up the people filling forms. A search across every column of the
submission log can take Claude several steps; naming the column to look in is
much quicker.

---

## If it does not connect

- **Claude says the connector is switched off**: switch it on in the admin panel, on the Claude connector page.
- **The address must be exact**: `https://your-site/mcp`, no extra slash, no port.
- **Claude says it cannot reach the server**: Claude connects from Anthropic's
  servers, not from your computer. If Cloudflare (or another protection in
  front of the site) blocks automated visitors, it blocks Claude too. Look for
  blocked requests to `/mcp`, `/.well-known/…` and `/connector/…` in the
  Cloudflare dashboard and allow them. Anthropic publishes the addresses its
  requests come from at `https://platform.claude.com/docs/en/api/ip-addresses`.
- **The sign-in page says "This link cannot be used"**: remove the connector
  in Claude and add it again. If it happens again, when adding it open the
  sign-in settings and choose **Automatic registration (DCR)** instead of
  Claude's OAuth client.
- **"You do not have access to this."**: the account you signed in with is not
  a super admin.
- **It worked and now shows "Reconnect"**: the connection ended (see above).
  Choose Reconnect and sign in again.

---

## For whoever maintains the server

- Code: `server/src/connector/` and `server/src/routes/connector.ts`. Tables:
  `server/migrations/004_connector.sql` and `005_connector_switch.sql`
  (`connector_clients`, `connector_sessions`, `connector_batches`,
  `connector_settings`). The switch is the row `enabled` of
  `connector_settings`; it is deliberately not among the settings a full
  backup carries.
- Writes go through `applyEdit` in `server/src/routes/mono.ts`, the same
  function the sheet editor's saves go through, with a patch built by
  `Bridge.valuePatch`. So calculated columns, value parsing, the change log and
  the refresh of the forms, dashboard and other apps behave exactly as for an
  edit in the sheet editor. Change-log rows carry
  `detail = {"via":"claude-connector","batch":"b_…","session":"cs_…"}`.
- Protocol: Model Context Protocol over Streamable HTTP at `/mcp`, plain JSON
  answers, nothing kept between calls. Both generations are answered:
  revision `2026-07-28` (`server/discover`, per-request metadata) and the
  `initialize` handshake of `2025-11-25`, `2025-06-18`, `2025-03-26`.
- Sign-in: OAuth 2.1 with PKCE (S256), public clients only, rotating refresh
  tokens, keys stored as hashes. Claude is recognised either by the document
  it publishes at `claude.ai` (a "client ID metadata document") or by
  registering itself (`/connector/register`). A sign-in can only return to
  `https://claude.ai/api/mcp/auth_callback` or to a program on the person's
  own computer (`http://localhost…`, which is what Claude Code uses).
- Optional settings (environment variables), none needed normally:
  `CONNECTOR_REDIRECTS` (other exact return addresses),
  `CONNECTOR_CLIENT_HOSTS` (sites whose client document is trusted; default
  `claude.ai,claude.com`), `CONNECTOR_ORIGINS` (web pages allowed to call
  `/mcp` from a browser; default `https://claude.ai,https://claude.com`).
  `PUBLIC_URL` must be the site's real `https://` address (it already is on
  the live server).
- Tests, against a development database only (they write to it):

  ```bash
  cd server && npx tsx test/connector.ts
  ```

  ```bash
  cd server && npx tsx test/connector-e2e.ts
  ```

  The first covers sign-in, both protocol generations, reading, redaction,
  propose and apply, refusal after a conflicting edit, the cell limit,
  calculated columns, undo, connections, the rate limit, the off switch, a
  restored backup, and a failure straight after a write.
  The second drives the server with the official MCP client library
  (`@modelcontextprotocol/client`, a test-only dependency) and checks the
  sign-in against the client documents Claude publishes.
