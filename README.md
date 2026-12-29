# Levanto Quartz — production control

The plant's forms app (previously the "Slabworks Forms" Apps Script on the
"New Base" Google Sheet), running as a web app on Postgres, with an admin
panel for users and data.

| Address | What |
|---|---|
| `/` | The forms app operators use. The same page as before. |
| `/dashboard` | The production dashboard (Overview, Live, Quality, Costing, Reports…). The same page as before; admins and supervisors sign in. |
| `/marketing` | Domestic Marketing: field sales (visits, customers, orders). The same app as before, with its own user accounts. |
| `/store` | Store: indents and stock, purchase, maintenance and breakdowns, the gate register, scrap. Each person sees the screens of their store roles. |
| `/dispatch` | Dispatch: loading by scanner, stock verification, repolish, barcode labels. Each person sees the screens ticked for them. |
| `/admin/` | Admin panel: users, masters (the forms' dropdown lists), raw data, change log, import and backup. Admin accounts only; Masters, like raw data, is for super admins. |
| `/sheets/` | Mono Sheets on the live data (also shown inside the admin panel under Raw data). Super admins only. |

## How it is put together

```
server/
  legacy/        The original Apps Script project, unchanged: the page (FormsPage/Css/Js.html)
                 and the production logic (form definitions, validation, duplicate rules,
                 grade alerts, Telegram).
  legacy-dashboard/  The dashboard's Apps Script project, unchanged (Code.js, DashAuth.js,
                 SlabworksFeedback.js, Dashboard.html). Its data routes are served at /exec.
  legacy-marketing/  The Domestic Marketing Apps Script project, unchanged. It runs in a scope
                 of its own (src/gas/appRuntime.ts) on its own workbook, "marketing".
  src/store/     The data: every tab held in memory, committed to Postgres on each request.
                 computed.ts reproduces the columns the spreadsheet filled with formulas.
  src/gas/       The platform the logic expects (sheet, cache, settings, files, HTTP, jobs).
  src/routes/    forms.ts and dashboard.ts serve the two pages and their calls; admin.ts is the admin panel's API;
                 store.ts is the Store app's.
  src/stock/     The Store app's logic (see "Store" below). Its data is in tables of its own, not in tabs.
  src/masters.ts The forms' dropdown lists as changed from the admin panel (see "Masters" below).
  src/importer/  Reads a Google Sheets .xlsx export.
  migrations/    Database schema.
  monosheets/    Mono Sheets, copied unchanged from the monosheets project (its public/ folder).
  src/mono/      The bridge: answers Mono Sheets' own save and live-update calls from the
                 data store, in both directions.
admin/           Admin panel (React + TypeScript + Vite). Its "Raw data" page is Mono Sheets.
store/           The Store app's screens (React + TypeScript + Vite), built into server/public/store.
dispatch/        The Dispatch app's screens, built the same way into server/public/dispatch.
```

**Why the original logic is run rather than rewritten.** The requirement was
that forms look and behave exactly as before. The page and the logic behind it
are the same files that ran in production, so there is nothing to drift. What
changed is underneath: instead of a spreadsheet, they read and write a store
backed by Postgres. A save that took seconds to minutes now takes a few
milliseconds.

**Data model.** Data stays in the shape the plant works in — named tabs of
rows — in two tables (`tabs`, `tab_rows`), so the raw-data view shows exactly
what the Google Sheet held. `kv` holds settings and sign-in sessions;
`audit_log` records every change made from the admin panel.

## One list of users for every app

The admin panel's Users page lists everyone: production users, and people who
only have a Domestic Marketing account. Opening a person shows one block per
app — whether they have access, and their role there (operator / supervisor /
admin in production; exec / manager / admin in Marketing, with mobile and areas).

Giving a production user Marketing access creates a marketing account *linked*
to them: one password (the production one) everywhere, and no second sign-in
when moving between apps. A marketing account that already existed under the
same username is joined only when the admin confirms it is the same person —
see `server/src/people.ts` for why. Marketing-only people keep their own
password. Users can no longer be created from inside the Marketing app.

## Admins and super admins

An **admin** manages users and reads the change log. A **super admin** is an admin
who can also open Masters and Raw data (Mono Sheets), import a workbook, download a backup and
reload from the database. The username in `SUPER_ADMINS` (default `admin`) is always
one; a super admin can tick "Super admin" on other admins under Users. An admin
cannot change, reset the password of, or delete a super admin. Super admins are not
shown to the other admins at all: not in the list of users, not in the counts
on Overview, and not in the change log (neither what a super admin did nor what
was done to one). A super admin sees everyone.

## Q.C. Final: Defect 1 … Defect 6

The Q.C. form saves every ticked defect in one cell, "Defects". The tab's
"Defect 1" … "Defect 6" columns, one defect each, used to be filled by a script
that ran when Google Forms delivered a row. They are now filled by the store
itself just before every commit (`server/src/store/defects.ts`), so a row is
saved already split however it arrived: the form, rows added from a file, an
import, a restore, or a cell typed in Raw data. Rows that were there before are
filled when the server next starts. Only rows whose "Defect N" cells are all
empty are touched; anything already in those columns is left as it is. A
dropdown option of a tick-several list cannot contain a comma, since the ticks
are saved with commas between them.

## Masters: the forms' dropdown lists

The admin panel's Masters page lists every dropdown the forms offer, grouped by
the form it shows in; a list several forms share (grit and filler supplier
codes, design names, slab sizes…) is listed once, with every form and field it
reaches. **Only a super admin sees this page**: other admins do not have the
tab, and its calls refuse them.

The lists themselves are written into the logic (`server/legacy/FormsSchema.gs`)
and that file is not changed. What is added or removed is kept in two tabs of
New Base and laid over the lists each time the logic runs (`server/src/masters.ts`),
so the dropdown, the check on submit and a list that follows another answer all
agree:

- **App Lists** — additions (`List | Value | Added By | Added At`). The same tab
  the "+ Design name" / "+ Size" buttons on the Container form have always written.
- **App Lists Removed** — the forms' own entries that were taken out. Deleting a
  row there (or "Put back" on the page) restores the entry in its old place.

- **App Design Pairs** — which code a design name fills in where that differs
  from the logic's own table (an empty code means "not paired").

**Design name and code pairs.** In the Production Summary forms and the Formula
Form, picking a design name fills in its code and picking the code fills in the
name. The page lists every design name with its code: a new name is added under
"Design names" and paired here, with a code from the list or a new one (which is
then added to the code list too). One name has one code. A pair whose code
is not on the code dropdown is flagged, with a button that puts the code there —
the Formula Form refuses a code that is not on its list.

**SET numbers (sample slabs).** A SET is a sample slab, not a design: any design
can be run under any SET number, so no SET number is paired with a design name.
The design-code dropdown of the Batching Form, the Production Summary forms and
the Formula Form offers one choice, "SET", which opens a number box; the two are
saved together in the code's own column as `SET-122`. Under the box the form
shows the highest SET number used so far (across all four forms), and warns as
soon as a number already on that form is typed — a warning, not a refusal.
Production Summary and Formula ask once more on Submit and do not carry the
number over with "Fill previous values". Batching, where one set is many slabs,
shows the note with the number of entries so far, does not interrupt Submit, and
carries the number over. "SET" cannot be removed from the code list or paired
on the Masters page (`server/legacy/FormsSets.gs`).

Only lists that can be changed are shown. The ones the forms' own logic works
by (Batching's Line A/B, Bag material, Quality, Repressed, the shift names) and
the pick-lists that fill themselves from the entries (slabs, bundles, bags) are
left out and cannot be changed from here. An option another question opens on
("Other" for the container client) cannot be removed. There is one design-code
list for Batching, both Production Summary forms and the Formula Form: a code
added or removed there changes all four. Removing an option never changes entries already saved with it. Every change is
in the change log.

## Raw data: Mono Sheets and the database

Mono Sheets runs unmodified. Its server calls (`/api/workbook…`, `/api/live`, `/api/me`)
are answered by `server/src/mono/bridge.ts` from the same store the forms use:

- **Sheet to database.** An edit is saved the way Mono Sheets always saves — a patch of
  changed cells — and written into the tab cell by cell. Values are read as typed input
  ("5" is a number, "1/2/2026" a date); if the store keeps something different from what
  was typed, the sheet is sent the stored value. Columns the app calculates are locked,
  and an attempt to overwrite one is put back.
- **Database to sheet.** Every change to a tab — an operator's entry, a recalculated
  column, another admin — is pushed to open sheets over Mono Sheets' live stream, so
  rows appear without reloading.
- "New Base" is one workbook with every tab; the App Submission Log is a second
  workbook (it is large), opened from the workbook list.
- A sheet added in Mono Sheets becomes a new tab in the database. Deleting a data
  sheet is refused. Inserting, deleting or sorting rows is accepted only on the latest
  data, so it can never undo an entry that arrived meanwhile.
- Layout and formatting done in Mono Sheets (widths, filters, colours) is kept per tab.
  A formula typed into a cell is stored as its text: Mono Sheets shows the result, the
  forms and dashboard see the text.

- Alternating colours, row and column groups, charts, images and slicers placed on a sheet
  are kept per tab with the rest of its layout. A workbook's named ranges and theme are kept
  in the settings table, so they survive a restart.
- Mono Scripts run in the browser only. The parts that need a Mono server — runs on a clock,
  web apps, mail, secrets, the Google and GitHub sign-ins — answer "not available here", and
  script files are not kept between visits.

- The page loads Mono Sheets' files from an address that names the running server's start,
  `/sheets-<commit>-<start>/…`, so a cache on the way (the Cloudflare edge, or the browser)
  can never hand out the previous version's files after an update. `/sheets/.source-commit`
  shows which copy the server holds.

To take a newer Mono Sheets: `tools/update-monosheets.sh /path/to/monosheets`, then rebuild.
`server/monosheets/.source-commit` names the monosheets commit the copy was taken from.

## Run it locally

Needs Node 22 and Postgres 16.

```bash
createdb levanto            # or point DATABASE_URL at any empty database
cd admin && npm install && npm run build
cd ../server && npm install
npm run import -- "/path/to/New Base.xlsx"     # optional: load the Google Sheets export
npm run import -- "/path/to/Domestic Marketing.xlsx" --book marketing
npm run dev                                    # http://localhost:8080
```

Environment variables (all optional locally): `DATABASE_URL`, `PORT`,
`PUBLIC_URL` (the address used in Telegram links), `DATA_DIR` (uploaded photos),
`ADMIN_PASSWORD` (first run on an empty database), `TRUST_PROXY=1` behind a proxy.

## Deploy on a server with a domain

1. Point the domain's DNS A record at the server. Install Docker.
2. `cp .env.example .env` and set `DOMAIN`, `POSTGRES_PASSWORD`, `ADMIN_PASSWORD`.
3. `docker compose up -d --build`
4. Open `https://<domain>/admin/`, sign in as `admin`, and import the workbook
   under **Import & backup** (in Google Sheets: File → Download → Microsoft Excel).
   The import brings the existing users and their passwords with it.
5. In the admin panel, open **Telegram & Reports** and enter the grade reporting bot's token
   again — it was stored in Apps Script and does not travel with the sheet. Turn on
   alert checking there too.

Back up the `dbdata` and `media` Docker volumes; the admin panel can also
download everything as one `.xlsx`.

## Cut-over from Google Sheets

Operators must stop using the old Apps Script link before the final import,
or entries made there afterwards are left behind. Suggested order: announce a
time between shifts → take the old web app offline → download the .xlsx →
import it → share the new link.

## Checks

```bash
cd server
python3 tools/verify_import.py "/path/to/New Base.xlsx"   # every imported cell vs. the source file (local database)
npx tsx test/parity-computed.ts   # computed columns vs. the sheet's own formula results (run right after an import)
npx tsx test/smoke.ts             # every read call, every form, with timings
npx tsx test/lifecycle.ts         # one slab through all stages (writes test rows — dev database only)
npx tsx test/dispatch.ts          # the Dispatch app and the repolish round (fills its own data — empty database only)
```

## Safeguards

- **Sign-in**: every sign-in screen shares one brake — 10 wrong passwords for a
  username (60 for an address) in ten minutes and it waits. New passwords need
  6 characters. Changing someone's password, role or access signs them out of
  every screen, the dashboard and Marketing included.
- **Super admins** can only be created, changed, woken or removed by a super
  admin. Someone who stops being an active admin stops being a super admin.
- **Uploads**: photos, videos and PDFs open in the browser; any other file is
  only offered as a download. Uploads stop (with a message) when the disk has
  under 1 GB free.
- **Sheet editor**: a save built on an out-of-date copy is refused and the
  editor reloads, so it cannot undo an operator's entry or land on the wrong
  row. Rows that are only moved (sorted, shifted) keep their exact values.
- **Storage**: a failed write is retried cleanly; "Reload from database" waits
  for entries in progress.

`server/test/security.py` (against a running test copy, never production)
walks through the user-management and sign-in rules.

## Passwords

The original app kept a fast, unsalted hash. Accounts are now converted, one
by one, to a slow per-person derivation (scrypt with a random salt) the first
time their owner signs in — nobody has to change a password or do anything.
The app's own sign-in code is untouched; `server/src/passwords.ts` explains
how. Passwords set from the admin panel or the `set-password` command are
stored the strong way straight away.

## Full backup

**Import & backup → Full backup** (super admins) downloads one `.lvbak` file
holding everything in the database: both workbooks with layout and colours,
users, every setting (Telegram, alerts, schedules) and the change log.
**Restore a full backup** puts the whole system back to that moment, all or
nothing. Uploaded photos and videos are files on disk and are covered by the
nightly backup (`deploy/BACKUP.md`), not by this file. The file contains the
Telegram bot token and hashed passwords: keep it private.

The Excel download remains, as a readable copy of the data only.

## Phones

On phone-width screens only, the dashboard and Marketing get finger-sized
buttons and fields (`server/src/routes/phone.ts`); on desktop and tablets
they are exactly the original screens. iPhones no longer zoom the page when a
field is tapped, and date fields are given a stable size in Safari.

## Container Tracker

The export-container app (booking to gate-in) is the fifth app, at `/tracker`.
Its page and logic are the Apps Script project in `server/legacy-tracker`,
running against its own workbook (`tracker`) in the database, the same way
Domestic Marketing does. The **Data** tab was added here.

- **Data tab**: one row per container, one column per detail, read-only.
  Booking and container number stay fixed on the left; the tick boxes choose
  which steps' details are shown (it opens on the person's own steps;
  none ticked means all). A cell says **Pending** by the same rules as the
  task list: required, empty, and that step's turn has come (red once past the
  deadline). A dash is optional or not required yet. Headers sort and filter
  like Live Production, and clicking a row opens the container to fill it.

- **Data**: Import & backup → choose **Container Tracker** → import the Excel
  download of the "Container Tracker" spreadsheet. Until that is done the
  address shows a "not set up yet" page.
- **People**: managed in the admin panel like every other app. Users → a
  person → **Container Tracker**: access, role (Admin, Process Coordinator,
  User) and the steps they are responsible for. Accounts that came with the
  import keep their own passwords until an admin joins them to a production
  user ("This is the same person"), after which that person has one password
  everywhere. The app's own "add/edit user" screen is switched off.
- **Telegram**: its bot token is a setting, not part of the spreadsheet, so
  it has to be entered once in Container Tracker → Admin. It must be a
  different bot from the forms app's: two listeners on one bot steal each
  other's messages. People's Telegram links come across with the import.
- **Files**: uploads are kept on this server. The app only accepts `https://`
  file links, so uploading works on the live domain, not on a plain
  `http://localhost` test copy.
- The "Documents" tab was one spreadsheet formula over Containers; it is
  reproduced in `server/src/store/computed.ts` and stays live.
- Its five-minute deadline check (`cronTick`) is run by the scheduler. It is
  registered by the app's own setup, and by the server as it starts if it is
  missing (an imported workbook never ran that setup).
- **Queued Telegram messages** (new tasks, deadlines, approvals, reminders)
  are sent in one go with Apps Script's `fetchAll`, after the app has taken
  them off its queue. The server provides `fetchAll`: the batch goes out side
  by side in the background thread, so it holds the app for as long as its
  slowest message, not their sum. A message that cannot reach Telegram at all
  is put back on the queue and sent at the next run (three runs, then given
  up), and the server's log says so; a refusal by Telegram is final. A paused
  bot sends nothing. `server/test/tracker-queue.test.ts` covers it.

## Dispatch app

`/dispatch` (source in `dispatch/`, built into `server/public/dispatch/`; calls in
`server/src/routes/dispatch.ts`). It uses the forms app's sign-in. Which of its screens a
person has is ticked on the admin panel's **Users** page; admins have all of them.

- **Dispatch**: the Dispatch form filled by a handheld scanner. A scan fills the empty
  row and the next one opens; the grade starts on what Q.C. recorded and can be changed.
  Refused: a slab already on the list, already dispatched, marked for repolish, not
  through Q.C., or not in the records. It is saved by the Dispatch form's own writer, so
  the rows and the "Grade Changed" record are the same. An unfinished list is kept on
  the device.
- **Stock verification**: the stock by design and size, and how much of it has been
  scanned. One runs at a time, with any number of scanners. "Count only slabs graded on
  or after" leaves out old slabs that left before dispatch was recorded in the app.
  Kept on the tabs *Stock Verifications*, *Stock Verification Scans* and
  *Stock Verification Missing*. It never changes a slab's own records.
- **Repolish**: `Repolish Required` is an answer of the Q.C. form's grade list. The slab
  leaves the dispatch lists (here and in the forms app) and waits on this screen;
  scanning it (tab *Repolish Scans*) puts it back on the Q.C. form. Every inspection
  stays as its own Q.C. row and the latest one counts, on the dashboard too. The rules
  are in `server/legacy/FormsRepolish.gs`.
- **Labels**: a saved Q.C. entry prints three labels, 75 × 15 mm, Code 128 with the slab
  number under it (`server/extras/slab-labels.js`). This screen prints them again, for
  stock made before there were labels, and chooses the label printer's computer.

Q.C. is filled on phones, so labels go through a queue
(`server/src/dispatch/labelqueue.ts`) to the one computer the label printer is connected
to. On that computer, once: open **Dispatch → Labels** and choose **Use this computer**.
Its page, `/label-station`, then stays open and prints whatever comes. It has a key of its
own, so it goes on after the sign-in has ended. While it is closed, labels wait. A label
counts as printed once it was handed to the browser's print window; the page and the
Labels screen can print it again.

The page also asks which paper is in the printer: label slips, or normal A4 (for
testing without a label printer). On A4 it waits for three slabs and prints their nine
labels on one sheet, at the same 75 × 15 mm; **Print now** prints one or two without waiting. On
`localhost` it starts on A4. The choice is kept on that computer.

To print without that window asking each time, make the label printer the default printer
(paper 75 × 15 mm) and open the page from a shortcut, with a profile of its own because
Chrome ignores the option when it is already running:

```
"C:\Program Files\Google\Chrome\Application\chrome.exe" --user-data-dir="%LOCALAPPDATA%\LevantoLabels" --kiosk-printing --app=https://YOUR-ADDRESS/label-station
```

A scanner must be in keyboard mode (the usual setting) and read Code 128.

## Installing it as an app

The site installs like an app on Android, Windows and iPhone: its own icon,
its own window, no browser bars. There is nothing to download from a store
and nothing to update by hand — an installed copy is always the live site.

- **Android** (Chrome): open the site → the Apps button → **Install app**, or
  Chrome's menu → *Install app* / *Add to Home screen*.
- **Windows** (Chrome or Edge): open the site → the install icon at the right
  end of the address bar → *Install*. It then has a Start-menu and taskbar
  entry.
- **iPhone / iPad** (Safari): Share → *Add to Home Screen*.

The installed app opens `/start`, which goes to the app the person used last
(or shows the list of apps if they are signed out). Nothing is kept for
offline use — with no connection it says so and offers to try again — so
nobody ever works on stale data. Files: `server/extras/start.html`, `sw.js`,
`icons/`, and the manifest route in `server/src/routes/sso.ts`.

## One sign-in

There is one sign-in page, `/login`, for every app. Any screen opened while
signed out sends the person there and brings them back afterwards; the
apps' own sign-in screens are no longer shown.

- The username and password are tried against the person's main account and
  against any account of their own in Marketing or Container Tracker. They
  come away signed in to every app they may open (`POST /api/login` in
  `server/src/routes/sso.ts`).
- They land on the screen they asked for if they may open it, otherwise on
  their last-used or first app. The main address therefore works for
  everyone, whichever apps they have.
- Opening an app they have no access to shows their own apps with a note,
  not a sign-in form.
- Signing out anywhere signs out of everything and returns to `/login`.

### Staying signed in

- A sign-in lasts as long as it is being used: every time a screen is opened
  it is good for another `SESSION_DAYS` (30 unless set in `.env`). A device
  left unused that long, or a sign-out, ends it.
- If one screen's own sign-in runs out while the person is still signed in
  elsewhere in the browser, that screen signs itself in again and carries
  on; nobody is sent to the sign-in page for it. Only pressing Sign out /
  Log out, or having no valid sign-in left, does that.
- Saving a person in the admin panel no longer ends their sign-ins in
  Marketing or Container Tracker; changing their password, role or access
  still does.
- On shared plant tablets, people should press Sign out when they hand the
  device over.

## Telegram reports

Admin panel → **Telegram & Reports**, for the **super admin only** (other admins see
neither the page nor its data; the server refuses them). Four reports, each a PDF sent
to the people on its list. Each report shows only the people on it; **+ Add person**
opens a search that narrows as you type (every word must match the name or username),
and × takes someone off. Only people who have connected Telegram can be added.

**Everything on the page saves itself** 2 seconds after the last change: report lists,
on/off, the chatbot's settings, and bot tokens and the DeepSeek key once a whole one is
pasted. The top right says *Saving…*, *All changes saved* or *Not saved* (with why).

**Pausing for maintenance.** The *Maintenance* card pauses every bot at once; each bot's
card also has its own **Pause notifications / Resume notifications**. Pausing first sends
everyone that bot writes to a last message ("notifications are paused, as the app is in
maintenance"), then nothing goes out from it: grade alerts, reports, Marketing's and the
Tracker's alerts are dropped, not queued (a scheduled report falls in that time is logged
as not sent and not retried). The help chatbot, paused, answers that it is in maintenance.
Resuming sends "notifications are now live; some notifications were lost while they were
paused, so please check the app once" and says how many were held back. Reading goes on
while paused (people can still connect). The pause survives a restart
(server/src/reports/pause.ts; the apps' own sends are stopped in gas/services.ts).

The grade reporting bot now has **Remove** too: alerts stop, and people connect through
the reports bot instead.

**People connected to Telegram** lists everyone connected in any app, with the apps.
**Disconnect** clears their connection in all of those apps (logged in the change log);
connect-once does not put it back, and they can connect again themselves.

| Report | When | What |
|---|---|---|
| Day-wise polishing | 08:30 daily, for yesterday | Slabs that had Q.C. that day (however old), per shift, by design and size: A, B, C; the day's A/B/C share at the end |
| Production | Once per production day, when 90% of its slabs have Q.C. | By design and size: A, B, C, pending, total; A/B/C % at the end |
| Raw slabs pending Q.C. | 08:30 daily | Every production day with slabs still without Q.C.; then the same by design and size |
| Costing & extras | 08:30 daily, for yesterday's production | Per shift, by design and size: cost by formula, actual cost, extra resin / grit / filler kg (negative = less used); cost green up to +2%, red above |

- "Polished" means the slab has its Q.C. Final entry (Q.C. is the last step). Days and
  shifts are the plant's: Day 08:00–20:00, Night 20:00–08:00 belonging to the day it started.
- Only grades A, B and C are counted; A#, B#, C#, Sample and E are left out of every count
  and percentage (a slab with one of them is not pending either).
- Costing is the dashboard's Costing tab worked out on the server (`server/src/reports/costing.ts`,
  a copy of the dashboard's own functions), at the prices saved there. Change one, change both.
- Each page has **Preview PDF** and **Send now**. Switching the production report on looks
  back 7 days, so it does not send one for every day in the plant's history.
- What was sent, to whom, and any problem (someone not connected, the bot not set up) is
  listed on the page. A scheduled report that reaches nobody (Telegram or the internet
  down at 08:30) is tried again, up to three times 15 minutes apart; once it reaches
  anyone it is recorded as sent and never repeated.

### Two bots

- **Grade reporting bot**: connecting Telegram (forms app, Menu → Notifications) and the
  B / C grade alerts. Its token, alert checking, the reset and who alerts reach are on
  the admin panel's **Telegram & Reports** page; the forms app's Notifications page only connects,
  tests and disconnects each person.
- **Reports bot**: a second bot, its token entered on the same **Telegram & Reports** page (checked
  with Telegram first). The four report PDFs come from it; it only sends. Until one is
  set, reports use the grade reporting bot.
- **Help chatbot bot**: a third, below.
- **Domestic Marketing bot** and **Container Tracker bot**: each app's own, for its
  own alerts. Their tokens are set on the same **Telegram & Reports** page too, no longer inside
  the apps (the apps show where it is set). Each section appears once that app has data.

No two of these five may be the same bot: the page refuses a token already in use and
says which bot it is.

**Connecting** (forms app, Menu → Notifications → Connect to Telegram, or the code sent
as a message) works through whichever bot is set up: the grade reporting bot if there
is one, otherwise the reports bot, otherwise the help chatbot. The server listens to its
own two bots continuously, so they answer in seconds. Use each bot on **one server
only**: two servers reading the same bot (say the live server and a test copy) take
each other's messages.

A person's chat id is the same for every bot, so whoever connected through the grade
bot can get reports from the reports bot too, once they have opened it and pressed
**Start** (a bot cannot write first). A report that cannot reach someone says why on the
page ("has not pressed Start on @…").

**Prompt when an app opens.** The forms app, Domestic Marketing and Container Tracker
each show a bar at the top after sign-in when Telegram needs a step: *Connect Telegram*
when the person is not connected, or *Open @bot and press Start* when they are connected
but that app's bot cannot message them yet. "Later" hides it until the next sign-in.
Everyone can connect in the forms app now (reports and the help chatbot reach any role);
grade alerts still go to supervisors and admins only.

**Connect once for all apps.** When someone connects in one app, the same chat id is put
on their accounts in the other apps, within about a minute (server/src/reports/connect.ts).
Only between accounts an administrator has linked to the person (Users page), only into
an account with none, and never back into one the person disconnected. They still press
Start once on each app's bot; the bar above takes them there.

## The help chatbot (DeepSeek), a third bot

Admin panel → **Telegram & Reports → Help chatbot**. A Telegram bot of its own, apart from the
grade reporting bot and the reports bot. Staff ask it in plain language ("where is slab
LQ-1234?", "kal kitne slab bane?", "how do I fill the Mixer form?") and it answers with
DeepSeek (`deepseek-chat` by default), looked up with read-only tools over the live data
(`server/src/assistant/tools.ts`): slab status across every form, production and Q.C. by
day, pending Q.C., counts for any filter (design, size, production or Q.C. day or range,
Q.C. pending or done, grade, dispatched or not, from the Dispatch Form), the slab numbers
themselves when asked for (up to 300 in chat, more as a PDF), stages reached or not yet
(work in progress, e.g. in the oven now), form help, and costing for admins in a private
chat only. For anything else it queries any form directly (`server/src/assistant/query.ts`):
filter on any column, dates or shift; group by columns, day, shift or month; count, sum,
average, min or max; or return the rows. What it may read depends on who asks:

| Who | Reads |
|---|---|
| **Super admin, private chat** | Everything: every tab of every workbook (the users list, Marketing and Container Tracker included), money and costing, and the admin change log |
| Admin, private chat | The forms and Grade Alerts, money and costing; and the other apps' working data (Domestic Marketing, Container Tracker, any app added later), but not those apps' users, logs or settings |
| Everyone else, and **everyone in a group** (super admin too) | The forms and Grade Alerts, without money, costing, users or the change log |

Never, to anyone: password hashes, salts, the set-password column, Telegram linking codes,
tokens and keys (also hidden inside change-log entries). Passwords are stored one-way and
exist nowhere to be read; the chatbot says so and points to Users in the admin panel. It is
told to answer exactly what was asked, say what period and filter it used, and ask back
when a question can be read two ways. It can send PDFs into the chat: a slab-number list for the same filters, or any of
the four daily reports. Long answers are split over several messages.

### Custom reports, in the chat

Anyone connected can ask the chatbot for a report made their way, there and then: *"last
week's grades by design as a table and a pie chart, blue header, our logo on top"*,
*"resin drawn per supplier this month, landscape, in Excel"*. It arrives in the chat as a
PDF (or an Excel workbook). They can ask for changes (*"make the header maroon"*, *"add a
line chart"*) and it is made again.

- **The figures are never the chatbot's.** It writes only a layout: the title, the look and,
  for each table, chart and figure, *what to read* (a source, filters, grouping). The
  server reads the numbers when the file is made (`server/src/assistant/reportdata.ts`),
  with the same slab filter and form query the chat answers use and under the asker's own
  access (no money columns for a non-admin or in a group). A typed number is refused: a
  text block may not contain digits at all, and a sentence that needs a figure names one
  (`{produced}`) that is read the same way. A filter the server does not understand is an
  error, never ignored. Under every table and chart the report prints, in small type, what
  it covers as the server ran it (the dates resolved), and the footer says when the
  figures were read.
- **What can be asked for** (`server/src/reports/custom.ts`): tables (totals, share-%
  column, renamed column headers, cells highlighted by rule), charts (bar, horizontal bar,
  stacked, line, pie, donut), big figures, headings, text, pictures; a theme
  (`classic`, `ocean`, `forest`, `sunset`, `royal`, `rose`, `slate`, `gold`, `mono`) or any
  colours of their own for the header, text, page, rows and chart series; fonts
  (helvetica, times, courier, and the TrueType families in `server/extras/fonts`: Lora,
  Montserrat, Open Sans, Playfair Display, Poppins, Roboto; drop in
  `Family-Regular.ttf` + `Family-Bold.ttf` to add one); portrait or landscape, A4, A3 or
  Letter; a logo (the company's, or a picture sent to the bot) and their own header and
  footer text. A picture is sent to the bot as a photo or a JPEG / PNG file and then
  named in the request.
- **Sources.** `slabs`: every batched slab with its Q.C. and dispatch, filtered like
  `count_slabs`, grouped by day, week, month, shift, design, size, grade, Q.C. status / day
  / month / shift, dispatch status / day / month or container, optionally with one more
  dimension across the top. `bags`: the bag ledger (below). Or any form by name: grouped by its columns or by day, week,
  month or shift, counting rows or summing / averaging a number column; or the rows.
- **Days** may be written relatively (`yesterday`, `today-7`, `this_week_start`,
  `last_month_start`, `last_month_end` ...), so a report made again covers the right period.
- **Saved layouts.** *"Save this as weekly quality"* keeps the layout (with its pictures)
  for that person; *"send me weekly quality"* makes it again with fresh data. Up to 25 each.
- **On a clock.** A report can be sent to chosen people every day, on given weekdays or
  on a day of the month, at a time (India time). This is set up only in a private chat by
  an account that may open **Telegram & Reports** in the admin panel; that page lists the
  schedules (send now, pause, remove). Everyone else, admins included, gets any report at
  once on request but cannot schedule one: the chatbot says recurring reports are set up
  centrally and offers to send or save it instead. A scheduled report is read with the
  access of whoever scheduled it, goes out from the reports bot (or the chatbot's own
  bot, to someone who never opened the reports bot), is retried up to three times 15
  minutes apart when it reaches nobody, and is not sent while notifications are paused.
- The chatbot is never told that any role above admin exists, the column that marks such
  accounts cannot be queried by anyone, and the phrase is filtered out of whatever a tool
  returns and of the chatbot's own words.
- Not possible: text in scripts other than Latin inside the PDF (Hindi words in the data
  print as `?` with the built-in fonts), and charts inside the Excel file (their figures
  are there as tables).

### Bags, full lists, and answers that are not sent

- **Bag consumption** (`server/src/reports/bags.ts`): every grit and filler bag in the Bag
  Form with what the Batching Form drew from it, joined exactly as the dashboard's
  Material → Bags page joins them (material + bag number + supplier, the latest bag of
  that number that had arrived; the same tolerance; unused / partially / fully / extra
  consumed; draws that name no bag counted apart). The chatbot's `bags` tool answers
  "kitne bags khali ho chuke", "kitne 10% se kam consume hue", "bag 7004 ka kitna use hua"
  from it, and `bags` is a source for lists and reports.
- **Full lists in the chat** (`send_table`): any table or list of rows, from any source,
  goes into the chat as text straight from the data, every row, over as many messages as
  it takes (up to 600 lines; longer goes as a PDF). The chatbot does not retype lists and
  is told never to split one by hand or to send people to an export instead.
- **An answer with figures no tool returned is not sent.** Every figure of three digits or
  more in a draft answer is checked against what the tools returned in the conversation
  (a tool's figure, rounded, passes; percentages are the chatbot's arithmetic). With four
  or more that rest on nothing, the draft is held back and the chatbot is told to get them
  from a tool; if it does it again the person gets a short "could not back those figures"
  instead of the invention. Shown as a problem in the question log.
- **Tool calls written out as text** (DeepSeek's `<｜DSML｜invoke …>` markup, which now and
  then arrives as the message instead of as a call) are run as the calls they are, or,
  when cut off, asked for again; the markup never reaches the chat. At most 12 calls run
  in one step: more is the chatbot querying item by item, and it is told to group instead.
- The bot shows "typing…" for as long as a question is being worked on.

### Anything else: the chatbot's own queries

The tools above answer what is asked every day. For the rest (a relation nobody wired up,
such as which supplier's bags went into the slabs graded C; another app's data; a tab or
form added next month) the chatbot looks at what there is (`data_schema`) and writes one
read-only query over it (`sql_query`, `server/src/assistant/sql.ts`).

- **What it can reach** is exactly what the asker may read elsewhere in the chat: the same
  tabs and the same columns (no money for a non-admin, no secrets for anyone), each as a
  table. A new form, tab or app therefore shows up by itself, under the same rules. An
  admin in a private chat reads the Domestic Marketing and Container Tracker data too
  (customers, visits, orders, containers ...); those apps' own users, logs and settings,
  the users list and the change log are read only by a full-access account in a private
  chat. Supervisors, operators and every group chat get the forms only.
- **Ready tables** `slabs` and `bags` carry the plant's own rules (the latest Q.C. row
  counts, shift days, re-used bag numbers), so the chatbot is told to build on them.
  Every table with a Timestamp also has `_day` (the shift day) and `_shift`.
- **Read-only by construction.** The query runs on a copy of those tables made in memory
  for that one question (SQLite, built into Node 22.13+), in a bare child process with no
  database password or tokens, killed after 12 seconds. Only a single `SELECT` is
  accepted; the copy is thrown away afterwards. Nothing can be written to the real data.
- **A query's result** can be read by the chatbot (100 rows), sent into the chat in full
  (`send_table`) or drawn in a report as a table or chart (`source: "sql"`), with what it
  works out printed under it. Days written `{yesterday}`, `{today-7}`,
  `{this_month_start}` are filled in when it runs, so a saved or scheduled report built
  on a query stays current.
- **What is and is not guaranteed.** The figures are real and the query really ran. *How*
  the tables were related is the chatbot's own reading, and a wrong join gives a wrong
  figure that looks right. So: the chatbot is told to say which columns it matched, to
  check a join that comes back empty or odd, and every query it writes is kept with its
  question under Telegram & Reports → Help chatbot → Recent questions. For figures that
  matter and are asked for often, a ready tool (like `bags`) is still the safer thing.

### The plant's own order, grouped lists, corrections and pictures

- **Process order** (`server/src/reports/line.ts`): "process", "stage" and "line" mean the
  production line as the dashboard draws it, read from the same settings (the Configure
  page's order, groups, names, hidden and side stages in `_DashboardConfig`), followed by
  the other forms. The chatbot has it as a tool (`production_line`) and as a ready table
  for its queries (`processes`: step, stage, form, tab), and is told that anything listed
  by process, form or stage follows it, never the alphabet. Change the order on the
  dashboard and the chatbot follows.
- **Grouped lists**: "process wise, then shift wise, then who filled how many" is shown
  that way in the chat: each process once as a heading with its subtotal, the shifts
  under it, the people under each shift, and a total. Any list with two or more name
  columns is grouped like this (`layout: "table"` gives the flat grid); in a PDF a name
  that repeats down a leading column is printed once.
- **Who filled which form**: the App Submission Log is readable in chat (its Payload
  column, like money, only by admins in a private chat).
- **Corrections**: told that an answer is not what was meant, the chatbot is instructed
  not to send the same thing again but to change what differs (order, grouping, names,
  period), or to ask one short question.
- **Pictures**: the chat model reads text only. With **Model that reads pictures** set
  (Telegram & Reports → Help chatbot; a model on the same account that accepts images,
  sent the OpenAI way as an `image_url` part to `/chat/completions`), a picture sent with
  a question, or alone just before one, is described by that model and the chatbot
  answers from the description. Left empty, or when the picture cannot be read (the
  reason is in the question log), the chatbot is told it cannot see the picture: it
  checks whether what it can look up already settles what the person means (a screenshot
  of the dashboard's line does), and otherwise says so and asks for the point in words.

`server/test/custom-reports.ts` runs all of this end to end on an empty database.

- Only people connected to Slabworks get answers: private chat, or in a group when the
  bot is @mentioned or replied to. Someone not yet connected sends it the code from
  Menu → Notifications. `/new` starts a fresh conversation.
- Settings: the chatbot's bot token (checked with Telegram; it may not be either other
  bot) and the DeepSeek API key, both kept on the server and never shown again; the
  model; a per-person hourly limit. Each question is logged with its token use.
  Conversations are remembered for 3 hours per chat, in memory (a restart forgets them).
- DeepSeek's chat API is called directly (`server/src/assistant/index.ts`); the server
  must be able to reach `api.deepseek.com`.

## Timestamps saved as text

Some rows that came over from the Google Sheet have their Timestamp as text written
month first (`9/13/2026 0:00:53` is 13 September), not as a date. The dashboard reads
dates day first, so those entries showed in the wrong month: the 13th–31st as months
of the next year, the 1st–12th silently in another month of the same year.

Admin panel → **Import & backup** → **Fix timestamps saved as text** (super admins)
finds every text value in a Timestamp column and turns it into a real date. It shows
what it would do first. Which way round a column is written is decided per column
(a value with a number over 12 proves it); a column that is mixed, or whose values
all read both ways, is left alone and reported. Real dates are never touched, so it
can be run again at any time, after restoring an old backup or importing the Google
Sheet again. Each changed cell's old text is kept in the change log.

## Adding missed entries from Excel

Admin panel → **Import & backup** → **Add missed entries from Excel** (super admins).
For entries that were never made at the time and were written up by hand later.

- One sheet per tab, named exactly like the tab (for example `Batching Form`), with the tab's own headings in row 1.
- The file is checked as soon as it is picked; nothing is written until **Add rows** is pressed, and nothing at all if any row fails.
- Rows are added in time order by their Timestamp. Existing rows are never changed.
- Formula columns (such as Batching's "Slab Numbers") are left to the app. For Batching, put the slab in "Slab Number (A)" or "Slab Number (B)".
- A slab number already in the tab, or twice in the file, is refused — so loading the same file twice does nothing.
- The addition is recorded in the change log.

## Store: stock, purchase, maintenance, gate and scrap

`/store` is one app for everything that moves through the store, built so
that every movement is recorded, checked against a second source, and tied to
a named person.

| Role | Does |
|---|---|
| Supervisor (or anyone ticked "Can raise green slips") | Raises green slips, reports breakdowns, confirms on their own phone what reached them |
| Maintenance person | Handles breakdowns, logs maintenance, raises red slips (a breakdown) and yellow slips (logged maintenance) |
| Store person | Issues by scanning the item's label, takes returns, builds and sends the purchase list, receives deliveries |
| Store manager | Item master, labels, manual adjustments, the monthly audit, spot checks, scrap counts |
| Purchase person | Vendors, orders, quotations, dispatch |
| Admin ticked "Receives quotations" | Approves a quotation or sends the order back, in the app or with the buttons on Telegram |
| Guard | Gate register for incoming deliveries, scrap sales |

Roles are ticked per person in the admin panel's Users page (the Store block
on each user), on top of their production role, by the top administrators. Roles that check each other cannot be one person:
store person with store manager, purchase, guard or approver; purchase with
guard or approver. Someone who only works in the store (a guard) gets an
account with **No production forms** in the admin panel's Users page, and
signs in to the Store app alone.

### Where the data is, and what the database itself refuses

Unlike everything else, the store's data is not in workbook tabs. A tab can be
edited from Raw data and replaced by an import; these rules must hold whatever
anyone does. It is in tables named `st_*` (migrations 004 to 012), and the
rules are the database's own:

- **Stock changes only through a movement** (`st_movements`: opening, issue,
  return, receipt, manual adjustment, audit adjustment). The balance in
  `st_stock` is moved by the database from each new movement and cannot be
  set directly. It cannot go below zero, or below what is reserved, even when
  two people act in the same instant: each waits for the item's row.
- **Movements, the log, price history and scrap movements can only be added
  to.** Changing or removing a row is refused. Every log entry also carries a
  fingerprint of the entry before it, so a line altered behind the app's back
  breaks the chain from there on; a nightly check raises it, with any item
  whose balance is not the sum of its movements.
- **What was asked for on an indent is fixed**: who raised it, the item and
  the quantity. What the store gives instead sits beside it.
- **Nothing is deleted.** Records are cancelled with a compulsory reason.
- **An approved order's quotations are locked.**

Someone holding the database's own password on the server could still go
around this; the chain and the nightly copy on Google Drive are what would
show it.

### The checks

- **Issue by scan only.** A label holds a long random code, not the item
  number. The store person is never told a code by the app, so an item
  cannot be issued without its label. A handheld 2D scanner or the phone's
  camera both work; typing does not.
- **Red slips first.** A red slip reserves its quantities; reserved stock
  cannot be issued to any other indent, and nothing else is issued while a
  red slip has stock waiting. Short stock is reserved as it arrives.
- **Separation of duties.** Whoever raised an indent cannot issue it; whoever
  made an order cannot approve it or receive it; whoever issued or received
  in a period cannot close its audit. The top administrators may, and each
  time it is recorded and listed.
- **The blind gate check.** The guard's dealer, material and quantity are kept
  apart from the gate pass. Nothing a store person can call returns them:
  the store sees a gate pass number and its time. On receipt the two are
  compared and any difference is raised, as is a receipt with no gate entry
  and a gate entry never received.
- **Flags**: gate mismatches, a rate above the last one, unusual consumption
  by a plant section, a missing invoice, an issue not confirmed, received less
  than issued, scrap sold above what should be there, spot-check differences.
  Each links to the full history of its record, and is closed with a note.

The help chatbot does not see the store's tables.

### The Store and Dispatch workbooks in Raw data

Raw data (admin panel) shows a workbook **Store** and a workbook
**Dispatch** beside New Base.

**Store.** The Store keeps its records in the database, where its rules are
held (stock never below zero, movements and the log only ever added to). The
workbook shows those records as sheets, drawn again from the database within
moments of any change, and lets them be edited:

- *One place.* Every fact is kept once. An item's name is on the Items
  sheet; every sheet that shows it reads it from there. Stock is what the
  movements add up to.
- *Plain columns can be typed in*: Items (number, name, what it is called,
  unit, minimum, maximum, lead days, shelf, quotation needed, the scrap it
  leaves and how much, in use, and the stock figure), Shelves, Sections,
  Vendors, Scrap items, Settings, and on Indent lines the quantity to give
  and the remark. A row typed under the last one adds a record (an item
  needs its number and name; a vendor its name and category).
- *An edit goes through the Store's own code*, in the name of whoever typed
  it, so the same rules apply and the same log entry is written. A new stock
  figure is not written over the old one: the difference is recorded as a
  stock adjustment, and a new figure for scrap in the yard is recorded as a
  count.
- *An entry already made can be corrected* in the same way: the quantity of
  a stock movement (typed as it is kept: below zero for what went out), of an
  issue, a return or a receipt line; the reason on a movement; the rate on an
  order line; a scrap sale's buyer, quantity and rate; the invoice number and
  vehicle on a gate entry. One edit, and everything that hangs on the figure
  follows in the same step: the stock, the balance after every later movement
  of that item, the scrap it left, the indent line or order line it belongs
  to, the price history. Each correction is written to the log with who made
  it and what the figure was before.
- *What a correction may not do*: remove an entry, change which item or what
  kind of movement it was, leave stock below zero at any point of its
  history or below what is held for breakdowns, or touch the log. The
  database refuses a change made any other way than through this code.
- *Hatched columns are worked out* (stock, totals, names looked up, dates,
  who did it) and cannot be typed in. Indents, purchase lists, orders,
  quotations, receipts and flags are shown to read. A sheet that only grows
  shows its newest 20,000 rows.
- *What the rules refuse is put back*, and the sheet "Sheet edits" says what
  was saved and what was refused, and why.
- "Store Log" is a copy of the log's entries to read, search and filter; the
  log itself stays where it cannot be edited.

Only the top administrators reach Raw data, and the sheet layer checks that
again for every edit.

**Dispatch.** Its own sheets (the stock verifications, their scans, what was
missing) are ordinary sheets of this workbook: what is typed there is what
the app reads next. They are moved here from New Base the first time the
server runs with this version. "Slabs" lists every slab and where it stands
(in stock, waiting for repolish, dispatched), worked out from the forms'
sheets in New Base; a slab's grade or dispatch is corrected once, on its
form's sheet there, and Slabs follows within a minute. The Dispatch Form and
Repolish Scans sheets stay in New Base, because the forms themselves write
to them.

### Setting it up

1. Deploy. The tables are created as the app starts; nobody sees anything new
   until they hold a role.
2. Admin panel > Users: open each person and tick their roles in the Store
   block.
3. Store app > Items: add the items, or paste them from Excel (Import), with
   opening stock. Print labels (Items > Labels) and stick them on.
4. Optional, on the admin panel's Telegram & Reports page: create two bots
   with @BotFather and paste their tokens. **Store bot** sends what needs a
   person (each person connects from the Store app's Menu > Telegram).
   **Store quotations bot** is used only to send quotations to the admins who
   approve them: each quotation is a message with its photo and an Approve
   button. Each approver opens that bot once and presses Start (Menu >
   Telegram has the link). Without it, quotations go out from the Store bot.
5. Admin panel > Store settings holds the thresholds (hours before an
   unconfirmed issue is raised, days an indent stays open for returns, the
   consumption alert level), the plant sections and the self-check. The
   Store app itself has no settings screen.

### Quotations

- A quotation's rates either include GST, or are without it and name the
  slab (0, 5, 12, 18 or 28 per cent). The total to pay is worked out, and an
  item is bought at its rate with GST, which is what the price history keeps.
- A quotation may cover only some of an order's items (leave the others'
  rates empty). When such a quotation is approved its items leave as an
  order of their own for that vendor, with the next order number, because
  dispatch, the gate and receiving work one vendor at a time; the rest stays
  on the first order, still waiting. A quotation that covers everything left
  approves the order itself.
- Quotations go for approval by themselves when the purchase person leaves
  the order's page; an order whose quotations sit unsent for ten minutes is
  sent by the server. Until one is approved, quotations can be added or
  changed, and every change sends all of them to the approvers again; the
  earlier messages are marked as replaced and lose their buttons.

### Tests, and undoing

`npm test` in `server/` runs `test/store.test.ts` against a database whose
name ends in `_test` (it empties it): no negative stock, two people issuing
the same stock at once, red-slip reservation, return and receiving limits,
role permissions, separation of duties, the hidden guard figures, the scrap
sum, approval once only, the log.

Every migration from 004 on has an undo file in `server/migrations/down`;
`npm run migrate:down` undoes the newest. See "Undoing an update" in
`deploy/BACKUP.md`.
