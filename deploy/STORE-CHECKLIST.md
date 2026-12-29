# Checking the Store app yourself

Do this on a trial copy first, never on the live data:

```bash
docker compose -f docker-compose.local.yml up --build -d
```

Open http://localhost:8090/admin/ and sign in as `admin` / `admin1234`. The
trial copy starts empty; nothing you do there reaches the plant.

Make these users under **Users** (any password of six characters or more).
For the last five, tick **No production forms**:

| Username | Production role | Store roles to tick (the Store block on the same user) |
|---|---|---|
| `sup1` | supervisor, all forms | none needed |
| `sup2` | supervisor, all forms | none needed |
| `approver1` | admin, all forms | Receives quotations |
| `maint1` | operator | Maintenance person |
| `store1` | operator | Store person |
| `manager1` | operator | Store manager |
| `purchase1` | operator | Purchase person |
| `guard1` | operator | Guard |

Use a different browser, or a private window, for each person: one sign-in
per browser. On a phone, open the same address with the computer's network
address in place of `localhost`.

Each part below ends with what you should see. If you see anything else, that
part has failed.

## 0. Sign-in and roles

1. Sign in as `guard1`. You land in **Store** and the app list offers nothing
   else.
2. Sign in as an operator with no store role. There is no Store tile.
3. As `admin`, Users: open a person and try to tick Store person and Store
   manager together. The second is greyed out, with the reason.
4. Sign in to Forms as `sup1`, open the app list: Store is there, and opens
   without asking for the password again.

## 1. Items and stock

1. As `manager1`: Items > New item. Add "Safety gloves", number `GLV-01`,
   called "dastane", minimum 20, maximum 100. Set opening stock 60.
2. Search for `GLV`, for `gloves`, for `dastane`. All three find it.
3. Items > Labels: print the label (or keep it on screen for the camera).
4. Adjust stock: take away 100. **Refused: it would go below zero.**
5. Adjust stock: add 5 with no reason. **Refused.** Add 5 with a reason: the
   item's ledger shows the line with your name, and `admin` has an alert.
6. As `store1`, open the item: there is no Adjust button, and no Labels.

## 2. Indents

1. As `sup1`: New indent. Pick a section, add Safety gloves × 10, add one item
   with "I don't know its name" and a photo, type a purpose, send. You get a
   number like `GS-000001`.
2. As `store1`: the indent is in the queue. Change gloves to 6 with a remark;
   choose the right item for the described one.
3. As `sup1`: the indent shows "Asked 10, given 6. Changed by … at …".
4. As `store1`: Scan an item to give. Scan a label that is not on the indent:
   **rejected, with the item's name.** Scan the gloves label, type 6.
   Stock goes down by 6.
5. As `sup1`: "Confirm what you received" appears. Confirm it. Do the same
   again with another indent and press "I got less": `admin` sees a flag.
6. As `store1`: Take a return, 2 gloves, with a reason. Try 10: **refused,
   only 4 are out.**
7. Sign in as `sup1`, raise an indent, then try to issue it as `sup1`: there
   is no issue button. (A person with both rights is refused by the server.)

## 3. Breakdowns and maintenance

1. As `sup1`: Breakdown, pick a section. `maint1` gets it at once, in red.
2. As `maint1`: open it, "I am on it", then raise a red slip for 8 of an item
   that has 10 in stock.
3. As `store1`: the red slip is at the top, in red. The item shows total 10,
   held 8, available 2.
4. Still as `store1`: open a green slip for the same item and try to scan it:
   **refused, the red slip is waiting.** Issue the red slip first.
5. Raise a red slip for more than is in stock: it holds what there is and
   shows the shortage. Add stock (an adjustment as `manager1`): the shortage
   shrinks by itself.
6. As `maint1`: Maintenance > Log maintenance. You cannot save without saying
   whether the plant is shut down. Raise a yellow slip under it.

## 4. Purchase list and vendors

1. As `store1`, on any indent: the heart beside an item puts it on the
   purchase list.
2. Purchase list > Recommended: only items below their minimum or used often,
   and never one whose minimum is 0.
3. Scan shelves: scan a shelf label; its items are added without quantities.
4. Send to purchase with a quantity missing: **refused.** Fill them in and
   send: you get `PL-000001` and the list is empty again.
5. As `purchase1`: Vendors > Add a vendor. GST "Yes" with no number:
   **refused.**

## 5. Orders, quotations, Telegram, dispatch

1. As `purchase1`: Lists to order. Tick two items, start an order.
2. If none of its items needs a quotation: type vendor and rates, place it.
   Otherwise add two quotations with photos: one with "Rates include GST",
   one with "Rates are without GST" and a slab; the total is worked out.
   Leave the page: the order shows "Awaiting approval" without pressing
   anything.
2a. On an order of two items, add a quotation with a rate for the first item
   only, and one for the second only. As `approver1` approve the first: the
   first item is now an order of its own (next number) for that vendor, and
   the second is still waiting on the first order.
3. As `purchase1`, try to approve it yourself: there is no button.
4. As `approver1`: approve one quotation. Then, as `admin`, try to approve
   the other: **"already decided by …"**.
5. With the Store quotations bot set (admin panel > Telegram & Reports) and
   `approver1` having pressed Start on it (Store app, Menu > Telegram):
   each quotation arrives as a message with its photo and an Approve button,
   then one message for the order with "Send back".
   Press a button: the app shows the order approved, and the message loses
   its buttons. Press again from another approver's phone: told it is done.
6. As `purchase1`: Dispatch. There is no "mode of transport" field. Enter a
   smaller quantity than ordered for one item: the difference goes back to
   Lists to order.

## 6. Gate and receiving

1. As `guard1`: Gate entry. Dealer, material and a quantity **two less** than
   was dispatched. Save: you get `GP-000001`.
2. As `store1`: Receive delivery. You see `GP-000001` and its time, and
   **nothing the guard typed**. Receive the full dispatched quantity. More
   than was dispatched is refused. You must attach the invoice photo or give
   the date it is expected.
3. As `admin`: Overview shows "Gate and store do not agree". Open it: both
   figures, both names, and the history.
4. Receive another delivery choosing "No gate pass": flagged at once.
5. As `store1`: Invoices due lists the receipt with no invoice. Attach it:
   the guard's entry shows Closed.

## 7. Audit, spot checks, scrap

1. As `manager1`: Monthly audit (it opens by itself on the 15th). Every item
   shows the app's stock beside the box for the count. Count a few
   differently, close the audit: the stock now matches your counts, and the
   report names who handled each item.
2. As `admin`: Spot checks > Start a spot check now. As `store1` there is no
   Spot checks tile and no alert about it. As `manager1`: count the five
   items (the app's figure is hidden until you save).
3. As `manager1`: Scrap > add "Empty can". As `admin`, on the Scrap screen,
   type the chemical can into "Link a stock item" on that line and choose it;
   it shows "every 1 can leaves 1 pcs". Issue 25 cans on an indent: Scrap
   shows 25 expected. Then change the measure to "every 5 can leaves 1 pcs"
   and Save: the 25 stay as they are, and the next 5 cans issued add 1.
4. As `guard1`: Scrap sale, 20 at a rate: the total is worked out. Then try
   6 more: **refused**, and `admin` has a flag.

## 8. Alerts and the overview

1. As `admin`: admin panel > Store settings. Lower "times the normal week" if you want to see an
   alert sooner; alerts need at least two weeks of issues to know what is
   normal.
2. Overview: open flags by kind, manual adjustments, orders waiting for
   approval, active breakdowns, low stock, issues not confirmed, invoices
   missing, deliveries not received, audit reports. Open a flag, read its
   history, close it with a note.
3. Admin panel > Store settings > Self-check: both lines are green.
4. Admin panel > Raw data: a workbook "Store". On Items, change a name in
   a plain (not hatched) column: the Store app shows the new name, and so does the Stock
   movements sheet. Change "In stock" to another figure: the item's page
   shows a stock adjustment for the difference. Type a figure below zero:
   it is put back, and "Sheet edits" says why. Type a new item number and
   name under the last row: the item exists in the app.
4a. On the Issues sheet, change the quantity of an issue: the item's stock,
   the movement and the indent line all show the new figure, and the log
   has a "correction" entry with the old one. On Stock movements, lower an
   opening quantity below what was later given out: it is put back, and
   "Sheet edits" says stock cannot have been below zero.
5. Raw data also has a workbook "Dispatch": the stock verification sheets,
   and "Slabs" with where every slab stands.

## Before going live

- Run the automated tests: `cd server && npm test` against a database whose
  name ends in `_test`. All must pass.
- `./go-live.sh` copies the database before it updates. If the app does not
  come back, the script says so and points to "Undoing an update" in
  `deploy/BACKUP.md`.
- Nobody sees the Store app until you tick a role for them on their user in
  the admin panel.

## A handheld scanner paired to a phone (Bluetooth)

The scanner must be paired as a keyboard (HID mode). In the Store or Dispatch
app, switch the scanner on ("Scanner activated") and scan a label:

- it is taken even though Bluetooth sends the keys far slower than a cable
  does (up to a quarter of a second a key), as long as what arrives is one
  of the app's own labels;
- if nothing happens, read the red line at the foot of the screen. "Too
  slowly": set the scanner's sending speed to fast. "Not one of this app's
  labels" with characters missing: set the sending speed one step slower.
  No line at all: the phone is not receiving keys from the scanner; check
  the pairing by scanning into any note-taking app.

