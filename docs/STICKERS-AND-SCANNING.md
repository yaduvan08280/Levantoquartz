# Stickers, scanning, repolish and stock check

Slab labels with a QR code, scanner stations, dispatch by scanning, repolish
and the monthly stock check. Everything is at **/slabs** ("Stickers &
Scanning" in the Apps list) and uses the same sign-in as the forms.

Nothing here changes an existing form, tab, column or form key. The manual
Dispatch form works as before and stays as the fallback.

## Who sees what

Nobody sees any of it until an administrator ticks it for them:
**Admin panel → Users → open the person → "Stickers, scanning & stock"**.
"All forms" does not include these, and administrators start with none too.

| Tick | What it opens | Also needs |
| --- | --- | --- |
| Print Stickers | Print Stickers screen, the print offer after a Q.C. entry, the label test page, assigning a number in a stock check | |
| Scanner station | Scanner mode on a phone or handheld | |
| Reservations | Reserve slab numbers or quantities for a container or an order | |
| Dispatch by scanning | Start, watch and finish dispatch sessions | role supervisor or admin |
| Repolish In | Send slabs to repolish | role supervisor or admin |
| Repolish QC | Grade slabs again after repolish (prints their new labels) | |
| Stock check | Run and review stock checks | role supervisor or admin |

## Where the data goes

New tabs, made the first time they are needed:

| Tab | One row per |
| --- | --- |
| Sticker Prints | print (slab, user, time, grade, how many, from where) |
| Scan Sessions | session, saved or cancelled |
| Repolish In | slab sent to repolish |
| Repolish QC Form | grading after repolish (Q.C. Final's fields + Round) |
| Reservations | reservation that was loaded or cancelled |
| Stock Checks | finished check, with its date and totals |
| Stock Check Results | slab in a finished check: Matched, Missing, Extra, In repolish, Dispatched during check |

**Dispatch Form**: a scanned load is saved by the Dispatch form's own code, so
its rows are the same as today's. Four columns are added at the END of the tab
the first time a load is scanned: Dispatch Type, Reference, Scan Session,
Scanner. For a Domestic load the order ID is in "Container No." (so existing
reports still show something) and again, on its own, in Reference.

A session that is still open is kept in the app's settings store, so it
survives the supervisor's phone closing and a restart of the server. It is in
the full backup. No new database table was needed, so there is no migration.

A slab's status is never stored. It is read from the tabs each time:
grade = the latest of Q.C. Final and Repolish QC; dispatched = a row on
Dispatch Form; in repolish = sent in more times than graded again;
in stock = graded, not dispatched.

## The test copy is safe

- **Telegram is off** on any copy whose address is not a public https site.
  `docker-compose.local.yml` sets `http://localhost:8090`, so it is off there,
  even after a live backup (with the live bot token) is restored into it.
  Calls to Telegram are answered inside the app as "not sent"; nothing leaves
  the computer and the live bot's incoming messages are not taken.
- Confirm it four ways: `http://localhost:8090/healthz` says `"telegram":"off"`;
  Admin panel → Overview shows "Telegram alerts: Off (test copy)" with a count
  of calls held back; the new screens show a yellow **TEST COPY** badge;
  `docker compose -f docker-compose.local.yml logs app` has the line
  "Telegram: OFF on this copy".
- Do not add `TELEGRAM=on` to the local compose file. That is the only thing
  that would switch it on.
- The test copy has its own database (the `localdb` volume). Nothing in it
  reads from, writes to or contacts the live app.

## Label printer

75 x 15 mm, one label per page, from the browser's print window, on the
computer the Citizen printer is plugged into.

1. In Windows, open the printer's **Printing preferences** and create a
   paper/stock size of 75 mm wide x 15 mm high. Set the gap/media type to match
   the roll.
2. In the print window: Destination = the Citizen printer, Paper size = that
   75 x 15 stock, Margins = None, Scale = 100, Headers and footers = off.
   If the size is not offered, use "Print using system dialog".
3. Print from **Print Stickers → QR / Code 128 test page** first.

A phone cannot print to a USB printer. Labels are printed from the computer.

## Phones on plant Wi-Fi

Find the test computer's address (`ipconfig`, e.g. 192.168.10.50), allow port
8090 through its firewall, and open `http://192.168.10.50:8090` on the phone.

- **Bluetooth scanner**: pair it with the phone as a keyboard (HID mode), set
  to send Enter after the code. Works on plain http.
- **Camera**: browsers give a page the live camera only on https. On the plain
  http test address the scanner screen offers "Take a photo of the label"
  instead: slower, but it works on every phone.
- To try the **live** camera on the test copy, Android Chrome only: open
  `chrome://flags/#unsafely-treat-insecure-origin-as-secure`, add
  `http://192.168.10.50:8090`, set Enabled, relaunch. iPhones have no such
  switch; there the live camera can only be tried on the real https site.
- Print window, beeps and the scanner all work on plain http.

## Different on the live server

- The live camera reads continuously and the screen is kept awake (https).
- Telegram is on. No TEST COPY badge.
- The dashboard reads grades from Q.C. Final only. A grade given at Repolish
  QC shows in stickers, scanning, dispatch and stock check, not in the dashboard.

## Stock start date

Slabs were graded for months before dispatch was recorded in this app, so many
that left long ago still read "graded, not dispatched". **Stock check → Stock
counted from** sets a start date:

- a slab is expected in a stock check only when its latest grading (Q.C. Final
  or Repolish QC) is on or after that date;
- older slabs are never shown as missing;
- an older slab that is scanned is listed as "Older stock found" — on record,
  but not part of "should be";
- a check keeps the date it started with; the date and the number of older
  slabs found are saved with each finished check (Stock Checks tab, last two
  columns);
- changing the date is recorded in the admin panel's change log.

The date affects the stock check only. An older slab can still be labelled,
dispatched and sent to repolish like any other.

## Reservations

**Reservations** (its own tick) lets the office decide, before loading, what a
container number or a domestic order ID takes:

- **exact slab numbers**, and/or
- **quantities by type**: so many slabs of a design, size, thickness and grade.

When a dispatch session is started for that container or order, the
reservation is the rule:

- a slab that is not reserved is refused (red), and the scanner shows what to
  scan instead: the slab numbers still wanted and what is left of each type;
- one more than a reserved quantity is refused ("Enough already");
- the supervisor cannot add anything else or change a grade. They can still
  remove a wrong scan, cancel the session, or press Done;
- a slab reserved by number is refused in every other load and cannot be sent
  to repolish;
- a load saved short closes the reservation as "Loaded 3 of 20". To load the
  rest later, make a new reservation.

A container or order with no reservation loads freely, as before. A
reservation cannot be changed once made (cancel it and make a new one) and
cannot be cancelled while its load is being scanned. The manual Dispatch form
does not know about reservations.
