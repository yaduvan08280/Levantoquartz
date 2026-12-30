/* Q.C. Final's "Defect 1" … "Defect 6" follow "Defects": filled when a row
   arrives, worked out again whenever "Defects" of a row is changed, and left
   alone when rows only move.

   Writes to the database it is pointed at — a development copy only. It adds
   a few rows at the foot of the Q.C. tab and removes them afterwards.
     npx tsx test/defects.ts                                                */
process.env.SCHEDULER = 'off';
process.env.LOG = 'off';
import '../src/config.js';
import { pool, migrate } from '../src/db.js';
import { boot, rt, wb, commit, bridge } from '../src/app.js';

await migrate();
await boot();
let fails = 0, passes = 0;
const ok = (label: string, cond: unknown, extra?: unknown) => {
  if (cond) passes++; else fails++;
  console.log((cond ? 'ok   ' : 'FAIL ') + label + (cond || extra === undefined ? '' : '  ' + JSON.stringify(extra).slice(0, 400)));
};

const name = String((((rt.global('FORM_DEFS') || {}) as any).qc || {}).tab || 'Q.C. Final Form');
const tab = () => wb.tab(name)!;
if (!wb.tab(name)) { console.log('no "' + name + '" tab in this database: nothing to check'); await pool.end(); process.exit(0); }
const tight = (v: unknown) => String(v ?? '').replace(/\s+/g, '').toLowerCase();
const head = () => { const out: Record<string, number> = {}; for (let c = 1; c <= tab().lastCol(); c++) out[tight(tab().get(1, c))] = c; return out; };
const H = head();
const SRC = H.defects, D = [1, 2, 3, 4, 5, 6].map((n) => H['defect' + n]).filter(Boolean);
if (!SRC || D.length < 3) { console.log('"' + name + '" has no Defects / Defect N columns: nothing to check'); await pool.end(); process.exit(0); }
const first = tab().lastRow() + 1;
const split = (r: number) => D.map((c) => String(tab().get(r, c))).join('|').replace(/\|+$/, '');
const R = { a: first, b: first + 1, c: first + 2, d: first + 3 };

/* Rows arrive: one from the form (only "Defects"), one that carries free text in its own Defect columns. */
await commit(() => {
  const t = tab();
  t.set(R.a, 1, 'T-DEF-A'); t.set(R.a, SRC, 'Chipping, Pin Hole , Crack');
  t.set(R.b, 1, 'T-DEF-B'); t.set(R.b, SRC, 'Stain'); t.set(R.b, D[0], 'old free text'); t.set(R.b, D[1], 'kept');
  t.set(R.c, 1, 'T-DEF-C'); t.set(R.c, SRC, 'Bend, Warp');
  t.set(R.d, 1, 'T-DEF-D');
});
ok('a new row is stored with its defects spread out', split(R.a) === 'Chipping|Pin Hole|Crack', split(R.a));
ok('a row that arrives with its own text in the Defect columns keeps it', split(R.b) === 'old free text|kept', split(R.b));

await commit(() => tab().set(R.a, SRC, 'Pin Hole, Shade Variation'));
ok('"Defects" corrected: the columns are worked out again, and the one no longer needed is emptied', split(R.a) === 'Pin Hole|Shade Variation', split(R.a));
await commit(() => tab().setEntered(R.a, SRC, 'Pin Hole, Shade Variation, Crack, Chipping'));
ok('a defect added: it appears', split(R.a) === 'Pin Hole|Shade Variation|Crack|Chipping', split(R.a));
await commit(() => tab().set(R.a, SRC, ''));
ok('"Defects" emptied: the columns are emptied', split(R.a) === '', split(R.a));
await commit(() => tab().set(R.a, SRC, 'Crack'));
ok('"Defects" entered again: filled again', split(R.a) === 'Crack', split(R.a));
await commit(() => tab().set(R.d, SRC, 'Stain, Crack'));
ok('"Defects" entered later into a row that had none: filled', split(R.d) === 'Stain|Crack', split(R.d));

await commit(() => tab().set(R.c, D[1], 'typed by hand'));
await commit(() => tab().set(R.c, 2, 'something else in the row'));
ok('a Defect column typed by hand stays while "Defects" is not changed', split(R.c) === 'Bend|typed by hand', split(R.c));
await commit(() => tab().set(R.c, SRC, 'Bend,Warp'));
ok('…and when "Defects" is only written another way (same defects)', split(R.c) === 'Bend|typed by hand', split(R.c));
await commit(() => tab().set(R.c, SRC, 'Bend, Warp, Stain'));
ok('…and is worked out again once "Defects" is changed', split(R.c) === 'Bend|Warp|Stain', split(R.c));
await commit(() => tab().set(R.b, SRC, 'Stain, Chipping'));
ok('the same for a row that carried free text: changing its "Defects" works the columns out again', split(R.b) === 'Stain|Chipping', split(R.b));

/* Rows only move (a sort in the sheet editor sends the whole sheet back, rearranged). */
await commit(() => { tab().set(R.b, D[0], 'hand B'); tab().set(R.c, D[0], 'hand C'); });
const before = { b: split(R.b), c: split(R.c), bs: String(tab().get(R.b, SRC)), cs: String(tab().get(R.c, SRC)) };
const book = bridge.bookOf(tab());
await commit(() => undefined);
await commit(() => {
  const sheet = bridge.sheetJson(tab());
  const swap = (r1: number, r2: number) => {
    for (let c = 0; c < tab().lastCol(); c++) {
      const k1 = (r1 - 1) + ',' + c, k2 = (r2 - 1) + ',' + c;
      const x = sheet.cells[k1], y = sheet.cells[k2];
      if (y) sheet.cells[k1] = y; else delete sheet.cells[k1];
      if (x) sheet.cells[k2] = x; else delete sheet.cells[k2];
    }
  };
  swap(R.b, R.c);
  return bridge.applyPatch(book, { sheets: { [sheet.id]: { replace: sheet } } }, bridge.version(book), 'test');
});
ok('two rows swapped by a sort: each keeps its own Defect columns, hand-typed ones included',
  String(tab().get(R.b, SRC)) === before.cs && split(R.b) === before.c && String(tab().get(R.c, SRC)) === before.bs && split(R.c) === before.b, [split(R.b), split(R.c), before]);

await commit(() => tab().deleteRows(first, 4));
ok('the test rows are gone again', tab().lastRow() === first - 1);
await wb.flush();
await pool.end();
console.log('\n' + passes + ' passed, ' + fails + ' failed');
process.exit(fails ? 1 : 0);
