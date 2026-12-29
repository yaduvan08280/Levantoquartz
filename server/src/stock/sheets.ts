/**
 * The Store's workbook in the admin panel's Raw data.
 *
 * The Store keeps its records in the database, where the rules are held
 * (stock never below zero, movements and the log only ever added to). This
 * file shows those records as sheets of a workbook "Store", the way New Base
 * shows the forms' data, and lets them be edited there:
 *
 *   one place     every fact is kept once. An item's name is on the Items
 *                 sheet; every other sheet that shows it reads it from there,
 *                 so one edit changes it everywhere. Stock is not typed
 *                 twice either: it is what the movements add up to.
 *   edited here   the plain columns can be typed in (the sheet editor shows
 *                 the others hatched). An edit
 *                 goes through the same code as the Store app's own screens,
 *                 so the same rules apply and the same log entry is written,
 *                 in the name of the person who typed it. Typing a new stock
 *                 figure records the difference as a stock adjustment.
 *                 A row typed under the last one adds a record.
 *   corrected     an entry already made can be put right as well: the
 *                 quantity of a stock movement, an issue, a return or a
 *                 receipt line, the rate on an order line, a scrap sale, the
 *                 invoice number and vehicle a guard wrote. One edit, and
 *                 everything that hangs on the figure follows (correct.ts).
 *   worked out    the other columns are worked out (totals, stock, names
 *                 looked up) and cannot be typed in; the sheet editor shows
 *                 them hatched.
 *   live          after anything changes, in the app or in a sheet, the
 *                 sheets are drawn again from the database within moments.
 *
 * An edit that the rules refuse is put back as it was, and the sheet
 * "Sheet edits" says what was saved and what was refused, and why.
 */
import { pool } from '../db.js';
import { wb, commit, bridge } from '../app.js';
import type { Tab } from '../store/workbook.js';
import type { Cell } from '../store/values.js';
import type { Change } from '../mono/bridge.js';
import { tx, one, all, whoByUsername, need, settings, DEFAULTS, StockError, type Db, type Who } from './core.js';
import * as S from './stock.js';
import * as P from './purchase.js';
import * as A from './audit.js';
import * as I from './indents.js';
import * as C from './control.js';
import * as X from './correct.js';

const BOOK = 'store';
const EDITS = 'Sheet edits';
const CAP = 20000;                                  // the newest rows shown of a sheet that only grows
bridge.titles[BOOK] = 'Store';

type Val = Cell | '';
interface Col { head: string; get: (r: any) => Val; edit?: string; w?: number }
interface Spec {
  name: string;
  /** The records, oldest first, each with an `id`. */
  load: (c: Db) => Promise<any[]>;
  cols: Col[];
  /** Apply what was typed on an existing record: `p` holds the edited fields as typed. */
  save?: (c: Db, who: Who, r: any, p: Record<string, string>) => Promise<void>;
  /** A row typed under the last one. Returns false while too little is typed to add it. */
  create?: (c: Db, who: Who, p: Record<string, string>) => Promise<boolean>;
}

/* ------------------------------------------------------------ helpers -- */
const yes = (v: unknown): boolean => /^(y|yes|true|1|on|in use)$/i.test(String(v ?? '').trim());
const yn = (b: unknown): string => (b ? 'Yes' : 'No');
const num = (v: unknown): Val => (v === null || v === undefined || v === '' ? '' : Number(v));
const day = (v: unknown): Val => (v ? new Date(v as any) : '');
const txt = (v: unknown): string => (v === null || v === undefined ? '' : String(v));
const has = (p: Record<string, string>, k: string) => Object.prototype.hasOwnProperty.call(p, k);
const typed = (p: Record<string, string>, k: string) => String(p[k] ?? '').trim();
function figure(v: unknown, what: string): number {
  const n = Number(String(v ?? '').trim());
  need(String(v ?? '').trim() !== '' && isFinite(n), what + ' must be a number.');
  return n;
}
const sql = (q: string) => (c: Db) => all<any>(c, q);
/** The newest `CAP` rows of a sheet that only grows, oldest first. */
const newest = (q: string, key: string) => (c: Db) => all<any>(c, `SELECT * FROM (${q} ORDER BY ${key} DESC LIMIT ${CAP}) x ORDER BY id`);

async function shelfId(c: Db, code: string): Promise<number | null> {
  if (!code.trim()) return null;
  const s = await one<{ id: number }>(c, 'SELECT id FROM st_shelves WHERE lower(code) = lower($1)', [code.trim()]);
  need(s, 'There is no shelf "' + code.trim() + '". Add it on the Shelves sheet first.');
  return s!.id;
}
async function scrapId(c: Db, name: string): Promise<number | null> {
  if (!name.trim()) return null;
  const s = await one<{ id: number }>(c, 'SELECT id FROM st_scrap_items WHERE lower(name) = lower($1)', [name.trim()]);
  need(s, 'There is no scrap item "' + name.trim() + '". Add it on the Scrap items sheet first.');
  return s!.id;
}
async function categoryId(c: Db, who: Who, name: string): Promise<number> {
  need(name.trim(), 'Type the vendor\'s category.');
  const k = await one<{ id: number }>(c, 'SELECT id FROM st_vendor_categories WHERE lower(name) = lower($1)', [name.trim()]);
  if (k) return k.id;
  return (await P.addVendorCategory(c, who, name.trim())).id;
}

const RULES: [string, string][] = [
  ['confirmHours', 'Hours before an unconfirmed issue is flagged'], ['returnDays', 'Days an indent stays open for returns'],
  ['gateHours', 'Hours before a gate entry with no receipt is flagged'], ['usageFactor', 'Consumption alert: times the normal week'],
  ['usageWeeks', 'Consumption alert: worked out over this many weeks'], ['usageMin', 'Consumption alert: at least this much above normal'],
  ['spotItems', 'Items in each spot check'], ['auditDay', 'Day of the month the audit opens']
];

/* The fields of an item as they are typed on its row. */
async function itemBody(c: Db, p: Record<string, string>): Promise<Record<string, unknown>> {
  const b: Record<string, unknown> = {};
  for (const k of ['item_no', 'name', 'slang', 'unit']) if (has(p, k)) b[k] = typed(p, k);
  if (has(p, 'decimals')) b.decimals = yes(p.decimals);
  if (has(p, 'min_qty')) b.min_qty = typed(p, 'min_qty') === '' ? 0 : figure(p.min_qty, 'Minimum');
  if (has(p, 'max_qty')) b.max_qty = typed(p, 'max_qty') === '' ? 0 : figure(p.max_qty, 'Maximum');
  if (has(p, 'lead_days')) b.lead_days = typed(p, 'lead_days') === '' ? 0 : figure(p.lead_days, 'Lead days');
  if (has(p, 'shelf')) b.shelf_id = await shelfId(c, p.shelf);
  if (has(p, 'needs_quotation')) b.needs_quotation = yes(p.needs_quotation);
  if (has(p, 'scrap')) b.scrap_item_id = await scrapId(c, p.scrap);
  if (has(p, 'scrap_per') && typed(p, 'scrap_per') !== '') b.scrap_per = figure(p.scrap_per, 'How much of the item');
  if (has(p, 'scrap_out') && typed(p, 'scrap_out') !== '') b.scrap_out = figure(p.scrap_out, 'How much scrap it leaves');
  return b;
}

/* -------------------------------------------------------------- sheets -- */
const SPECS: Spec[] = [
  {
    name: 'Items',
    load: sql(`SELECT i.id, i.item_no, i.name, i.slang, i.unit, i.decimals, i.min_qty::float8 AS min_qty, i.max_qty::float8 AS max_qty, i.lead_days, sh.code AS shelf,
        i.needs_quotation, sc.name AS scrap, i.scrap_per::float8 AS scrap_per, i.scrap_out::float8 AS scrap_out, i.active,
        s.on_hand::float8 AS on_hand, s.reserved::float8 AS reserved, (s.on_hand - s.reserved)::float8 AS available,
        (i.active AND i.min_qty > 0 AND (s.on_hand - s.reserved) < i.min_qty) AS low
      FROM st_items i JOIN st_stock s ON s.item_id = i.id LEFT JOIN st_shelves sh ON sh.id = i.shelf_id LEFT JOIN st_scrap_items sc ON sc.id = i.scrap_item_id ORDER BY i.id`),
    cols: [
      { head: 'Item ID', get: (r) => r.id, w: 70 },
      { head: 'Item no.', get: (r) => txt(r.item_no), edit: 'item_no', w: 110 }, { head: 'Item name', get: (r) => txt(r.name), edit: 'name', w: 220 },
      { head: 'Called', get: (r) => txt(r.slang), edit: 'slang', w: 150 }, { head: 'Unit', get: (r) => txt(r.unit), edit: 'unit', w: 70 },
      { head: 'Given in parts', get: (r) => yn(r.decimals), edit: 'decimals', w: 110 },
      { head: 'Minimum', get: (r) => num(r.min_qty), edit: 'min_qty', w: 90 }, { head: 'Maximum', get: (r) => num(r.max_qty), edit: 'max_qty', w: 90 },
      { head: 'Lead days', get: (r) => num(r.lead_days), edit: 'lead_days', w: 90 }, { head: 'Shelf', get: (r) => txt(r.shelf), edit: 'shelf', w: 80 },
      { head: 'Needs quotation', get: (r) => yn(r.needs_quotation), edit: 'needs_quotation', w: 120 },
      { head: 'Leaves scrap', get: (r) => txt(r.scrap), edit: 'scrap', w: 140 },
      { head: 'Scrap: every', get: (r) => (r.scrap ? num(r.scrap_per) : ''), edit: 'scrap_per', w: 100 }, { head: 'Scrap: leaves', get: (r) => (r.scrap ? num(r.scrap_out) : ''), edit: 'scrap_out', w: 100 },
      { head: 'In use', get: (r) => yn(r.active), edit: 'active', w: 70 },
      { head: 'In stock', get: (r) => num(r.on_hand), edit: 'on_hand', w: 90 },
      { head: 'Held', get: (r) => num(r.reserved), w: 80 }, { head: 'Available', get: (r) => num(r.available), w: 90 }, { head: 'Low', get: (r) => (r.low ? 'Low' : ''), w: 60 }
    ],
    save: async (c, who, r, p) => {
      const b = await itemBody(c, p);
      if (Object.keys(b).length) await S.updateItem(c, who, r.id, b);
      if (has(p, 'active') && yes(p.active) !== !!r.active) await S.cancelItem(c, who, r.id, 'Changed in Raw data', yes(p.active));
      /* A new stock figure is not written over the old one: the difference is recorded as an adjustment, like any other. */
      if (has(p, 'on_hand')) {
        const want = figure(p.on_hand, 'Stock');
        const now = (await one<{ on_hand: number }>(c, 'SELECT on_hand::float8 AS on_hand FROM st_stock WHERE item_id = $1 FOR UPDATE', [r.id]))!.on_hand;
        const diff = Math.round((want - now) * 1000) / 1000;
        if (diff) await S.adjustStock(c, who, r.id, diff, 'Corrected in Raw data (the Store workbook)');
      }
    },
    create: async (c, who, p) => {
      if (!typed(p, 'item_no') || !typed(p, 'name')) return false;
      const it = await S.createItem(c, who, { unit: 'pcs', ...(await itemBody(c, p)) });
      if (typed(p, 'on_hand') !== '' && figure(p.on_hand, 'Stock') > 0) await S.openingStock(c, who, it.id, figure(p.on_hand, 'Stock'));
      return true;
    }
  },
  {
    name: 'Shelves',
    load: sql(`SELECT s.id, s.code, s.name, s.active, (SELECT count(*)::int FROM st_items i WHERE i.shelf_id = s.id AND i.active) AS items FROM st_shelves s ORDER BY s.id`),
    cols: [
      { head: 'Shelf ID', get: (r) => r.id, w: 70 }, { head: 'Shelf', get: (r) => txt(r.code), edit: 'code', w: 110 }, { head: 'Name', get: (r) => txt(r.name), edit: 'name', w: 200 },
      { head: 'In use', get: (r) => yn(r.active), edit: 'active', w: 70 }, { head: 'Items on it', get: (r) => num(r.items), w: 90 }
    ],
    save: async (c, who, r, p) => {
      await S.saveShelf(c, who, { id: r.id, code: has(p, 'code') ? typed(p, 'code') : r.code, name: has(p, 'name') ? typed(p, 'name') : r.name, active: has(p, 'active') ? yes(p.active) : r.active });
    },
    create: async (c, who, p) => { if (!typed(p, 'code')) return false; await S.saveShelf(c, who, { code: typed(p, 'code'), name: typed(p, 'name') }); return true; }
  },
  {
    name: 'Sections',
    load: sql(`SELECT id, name, active FROM st_sections ORDER BY id`),
    cols: [
      { head: 'Section ID', get: (r) => r.id, w: 80 }, { head: 'Plant section', get: (r) => txt(r.name), edit: 'name', w: 220 }, { head: 'In use', get: (r) => yn(r.active), edit: 'active', w: 70 }
    ],
    save: async (c, who, r, p) => { await S.saveSection(c, who, { id: r.id, name: has(p, 'name') ? typed(p, 'name') : r.name, active: has(p, 'active') ? yes(p.active) : r.active }); },
    create: async (c, who, p) => { if (!typed(p, 'name')) return false; await S.saveSection(c, who, { name: typed(p, 'name') }); return true; }
  },
  {
    name: 'Vendors',
    load: sql(`SELECT v.id, v.name, v.location, v.gst, v.gst_no, k.name AS category, v.category_id, v.active,
        (SELECT count(*)::int FROM st_vendor_items x WHERE x.vendor_id = v.id) AS items FROM st_vendors v LEFT JOIN st_vendor_categories k ON k.id = v.category_id ORDER BY v.id`),
    cols: [
      { head: 'Vendor ID', get: (r) => r.id, w: 80 }, { head: 'Vendor', get: (r) => txt(r.name), edit: 'name', w: 220 }, { head: 'Location', get: (r) => txt(r.location), edit: 'location', w: 150 },
      { head: 'GST', get: (r) => yn(r.gst), edit: 'gst', w: 60 }, { head: 'GST number', get: (r) => txt(r.gst_no), edit: 'gst_no', w: 170 },
      { head: 'Category', get: (r) => txt(r.category), edit: 'category', w: 140 }, { head: 'In use', get: (r) => yn(r.active), edit: 'active', w: 70 },
      { head: 'Items supplied', get: (r) => num(r.items), w: 110 }
    ],
    save: async (c, who, r, p) => {
      const b: Record<string, unknown> = { id: r.id };
      for (const k of ['name', 'location', 'gst_no']) if (has(p, k)) b[k] = typed(p, k);
      if (has(p, 'gst')) b.gst = yes(p.gst);
      if (has(p, 'category')) b.category_id = await categoryId(c, who, p.category);
      if (has(p, 'active')) { b.active = yes(p.active); if (!b.active) b.cancel_reason = 'Changed in Raw data'; }
      await P.saveVendor(c, who, b);
    },
    create: async (c, who, p) => {
      if (!typed(p, 'name') || !typed(p, 'category')) return false;
      await P.saveVendor(c, who, { name: typed(p, 'name'), location: typed(p, 'location'), gst: yes(p.gst), gst_no: typed(p, 'gst_no'), category_id: await categoryId(c, who, p.category) });
      return true;
    }
  },
  {
    name: 'Scrap items',
    load: sql(`SELECT s.id, s.name, s.unit, s.active, e.expected::float8 AS expected,
        (SELECT string_agg(i.name || ' (every ' || trim(to_char(i.scrap_per, 'FM999999990.###'), '.') || ' ' || i.unit || ' leaves ' || trim(to_char(i.scrap_out, 'FM999999990.###'), '.') || ')', ', ' ORDER BY i.name)
           FROM st_items i WHERE i.scrap_item_id = s.id) AS items
      FROM st_scrap_items s JOIN st_scrap_expected e ON e.scrap_item_id = s.id ORDER BY s.id`),
    cols: [
      { head: 'Scrap ID', get: (r) => r.id, w: 80 }, { head: 'Scrap item', get: (r) => txt(r.name), edit: 'name', w: 200 }, { head: 'Counted in', get: (r) => txt(r.unit), edit: 'unit', w: 90 },
      { head: 'In use', get: (r) => yn(r.active), edit: 'active', w: 70 }, { head: 'In the yard', get: (r) => num(r.expected), edit: 'expected', w: 100 },
      { head: 'Comes from (set on the Items sheet)', get: (r) => txt(r.items), w: 380 }
    ],
    save: async (c, who, r, p) => {
      if (has(p, 'name') || has(p, 'unit') || has(p, 'active')) {
        await A.saveScrapItem(c, who, { id: r.id, name: has(p, 'name') ? typed(p, 'name') : r.name, unit: has(p, 'unit') ? typed(p, 'unit') : r.unit, active: has(p, 'active') ? yes(p.active) : r.active });
      }
      /* A new figure for the yard is a count: the difference is recorded and raised, as a count in the app is. */
      if (has(p, 'expected')) await A.scrapCheck(c, who, { scrap_item_id: r.id, counted: figure(p.expected, 'The count') });
    },
    create: async (c, who, p) => {
      if (!typed(p, 'name')) return false;
      await A.saveScrapItem(c, who, { name: typed(p, 'name'), unit: typed(p, 'unit') || 'pcs', opening: typed(p, 'expected') !== '' ? figure(p.expected, 'The quantity') : undefined });
      return true;
    }
  },
  {
    name: 'Settings',
    load: async (c) => { const v = await settings(c) as Record<string, number>; return RULES.map(([key, label]) => ({ id: key, key, label, value: v[key], normal: (DEFAULTS as Record<string, number>)[key] })); },
    cols: [
      { head: 'Rule', get: (r) => r.label, w: 380 }, { head: 'Value', get: (r) => num(r.value), edit: 'value', w: 90 }, { head: 'Normally', get: (r) => num(r.normal), w: 90 }
    ],
    save: async (c, who, r, p) => { await C.saveSettings(c, who, { [r.key]: figure(p.value, r.label) }); }
  },
  {
    name: 'Indent lines',
    load: newest(`SELECT l.id, i.code, i.slip, i.status AS indent_status, pp.name AS by, it.item_no, COALESCE(it.name, 'Not known: ' || l.asked_desc) AS item, it.unit,
        l.asked_qty::float8 AS asked, l.qty::float8 AS qty, l.issued::float8 AS issued, l.returned::float8 AS returned, l.status, l.remark
      FROM st_indent_lines l JOIN st_indents i ON i.id = l.indent_id JOIN st_people pp ON pp.id = i.raised_by LEFT JOIN st_items it ON it.id = l.item_id`, 'l.id'),
    cols: [
      { head: 'Line ID', get: (r) => r.id, w: 70 }, { head: 'Indent', get: (r) => txt(r.code), w: 100 }, { head: 'Slip', get: (r) => txt(r.slip), w: 70 },
      { head: 'Raised by', get: (r) => txt(r.by), w: 150 }, { head: 'Item no.', get: (r) => txt(r.item_no), w: 110 }, { head: 'Item', get: (r) => txt(r.item), w: 220 },
      { head: 'Unit', get: (r) => txt(r.unit), w: 60 }, { head: 'Asked', get: (r) => num(r.asked), w: 80 },
      { head: 'To give', get: (r) => num(r.qty), edit: 'qty', w: 80 }, { head: 'Remark', get: (r) => txt(r.remark), edit: 'remark', w: 220 },
      { head: 'Given', get: (r) => num(r.issued), w: 80 }, { head: 'Returned', get: (r) => num(r.returned), w: 80 }, { head: 'Line', get: (r) => txt(r.status), w: 70 }, { head: 'Indent is', get: (r) => txt(r.indent_status), w: 90 }
    ],
    save: async (c, who, r, p) => {
      const b: Record<string, unknown> = {};
      if (has(p, 'qty')) b.qty = figure(p.qty, 'The quantity');
      if (has(p, 'remark')) b.remark = typed(p, 'remark');
      await I.editLine(c, who, r.id, b);
    }
  },
  {
    name: 'Indents',
    load: newest(`SELECT i.id, i.code, i.slip, i.status, p.name AS by, i.created_at, s.name AS section, COALESCE(b.code, m.code) AS for_code, i.purpose, i.fulfilled_at, i.closed_at, i.cancel_reason
      FROM st_indents i JOIN st_people p ON p.id = i.raised_by JOIN st_sections s ON s.id = i.section_id LEFT JOIN st_breakdowns b ON b.id = i.breakdown_id LEFT JOIN st_maintenance m ON m.id = i.maintenance_id`, 'i.id'),
    cols: [
      { head: 'Indent', get: (r) => txt(r.code), w: 100 }, { head: 'Slip', get: (r) => txt(r.slip), w: 70 }, { head: 'Status', get: (r) => txt(r.status), w: 90 },
      { head: 'Raised by', get: (r) => txt(r.by), w: 150 }, { head: 'Raised at', get: (r) => day(r.created_at), w: 150 }, { head: 'Section', get: (r) => txt(r.section), w: 120 },
      { head: 'For', get: (r) => txt(r.for_code), w: 100 }, { head: 'Purpose', get: (r) => txt(r.purpose), w: 260 },
      { head: 'Fulfilled at', get: (r) => day(r.fulfilled_at), w: 150 }, { head: 'Closed at', get: (r) => day(r.closed_at), w: 150 }, { head: 'Cancelled because', get: (r) => txt(r.cancel_reason), w: 200 }
    ]
  },
  {
    name: 'Issues',
    load: newest(`SELECT x.id, i.code, it.item_no, it.name AS item, it.unit, x.qty::float8 AS qty, p.name AS by, x.issued_at, x.confirmed_at, x.got_qty::float8 AS got, x.got_note
      FROM st_issues x JOIN st_indents i ON i.id = x.indent_id JOIN st_items it ON it.id = x.item_id JOIN st_people p ON p.id = x.issued_by`, 'x.id'),
    cols: [
      { head: 'Issue ID', get: (r) => r.id, w: 80 }, { head: 'Indent', get: (r) => txt(r.code), w: 100 }, { head: 'Item no.', get: (r) => txt(r.item_no), w: 110 }, { head: 'Item', get: (r) => txt(r.item), w: 220 },
      { head: 'Quantity', get: (r) => num(r.qty), edit: 'qty', w: 80 }, { head: 'Unit', get: (r) => txt(r.unit), w: 60 }, { head: 'Given by', get: (r) => txt(r.by), w: 150 }, { head: 'Given at', get: (r) => day(r.issued_at), w: 150 },
      { head: 'Confirmed at', get: (r) => day(r.confirmed_at), w: 150 }, { head: 'Received', get: (r) => num(r.got), w: 80 }, { head: 'Note', get: (r) => txt(r.got_note), w: 220 }
    ],
    save: async (c, who, r, p) => { await X.correctIssue(c, who, r.id, figure(p.qty, 'The quantity given')); }
  },
  {
    name: 'Returns',
    load: newest(`SELECT x.id, i.code, it.item_no, it.name AS item, it.unit, x.qty::float8 AS qty, x.reason, p.name AS by, x.at
      FROM st_returns x JOIN st_indents i ON i.id = x.indent_id JOIN st_items it ON it.id = x.item_id JOIN st_people p ON p.id = x.taken_by`, 'x.id'),
    cols: [
      { head: 'Return ID', get: (r) => r.id, w: 80 }, { head: 'Indent', get: (r) => txt(r.code), w: 100 }, { head: 'Item no.', get: (r) => txt(r.item_no), w: 110 }, { head: 'Item', get: (r) => txt(r.item), w: 220 },
      { head: 'Quantity', get: (r) => num(r.qty), edit: 'qty', w: 80 }, { head: 'Unit', get: (r) => txt(r.unit), w: 60 }, { head: 'Reason', get: (r) => txt(r.reason), w: 240 },
      { head: 'Taken by', get: (r) => txt(r.by), w: 150 }, { head: 'Taken at', get: (r) => day(r.at), w: 150 }
    ],
    save: async (c, who, r, p) => { await X.correctReturn(c, who, r.id, figure(p.qty, 'The quantity returned')); }
  },
  {
    name: 'Stock movements',
    load: newest(`SELECT m.id, m.at, i.item_no, i.name AS item, i.unit, m.kind, m.qty::float8 AS qty, m.balance::float8 AS balance, m.ref, s.name AS section, p.name AS by, m.reason,
        sc.name AS scrap, m.scrap_qty::float8 AS scrap_qty
      FROM st_movements m JOIN st_items i ON i.id = m.item_id LEFT JOIN st_sections s ON s.id = m.section_id LEFT JOIN st_people p ON p.id = m.person_id LEFT JOIN st_scrap_items sc ON sc.id = m.scrap_item_id`, 'm.id'),
    cols: [
      { head: 'Entry', get: (r) => Number(r.id), w: 70 }, { head: 'When', get: (r) => day(r.at), w: 150 }, { head: 'Item no.', get: (r) => txt(r.item_no), w: 110 }, { head: 'Item', get: (r) => txt(r.item), w: 220 },
      { head: 'What', get: (r) => txt(r.kind), w: 90 }, { head: 'Quantity', get: (r) => num(r.qty), edit: 'qty', w: 80 }, { head: 'Unit', get: (r) => txt(r.unit), w: 60 }, { head: 'Stock after', get: (r) => num(r.balance), w: 90 },
      { head: 'Reference', get: (r) => txt(r.ref), w: 110 }, { head: 'Section', get: (r) => txt(r.section), w: 120 }, { head: 'By', get: (r) => txt(r.by), w: 150 }, { head: 'Reason', get: (r) => txt(r.reason), edit: 'reason', w: 240 },
      { head: 'Scrap', get: (r) => txt(r.scrap), w: 130 }, { head: 'Scrap left', get: (r) => num(r.scrap_qty), w: 90 }
    ],
    /* The quantity is typed as it is kept: below zero for what went out, above for what came in. */
    save: async (c, who, r, p) => {
      await X.correctMovement(c, who, Number(r.id), { qty: has(p, 'qty') ? figure(p.qty, 'The quantity') : undefined, reason: has(p, 'reason') ? typed(p, 'reason') : undefined });
    }
  },
  {
    name: 'Purchase lists',
    load: newest(`SELECT l.id, pl.code, pl.sent_at, p.name AS by, it.item_no, it.name AS item, it.unit, l.qty::float8 AS qty, l.ordered::float8 AS ordered, l.dropped::float8 AS dropped, l.status, l.cancel_reason
      FROM st_purchase_list_lines l JOIN st_purchase_lists pl ON pl.id = l.list_id JOIN st_people p ON p.id = pl.sent_by JOIN st_items it ON it.id = l.item_id`, 'l.id'),
    cols: [
      { head: 'List', get: (r) => txt(r.code), w: 100 }, { head: 'Sent at', get: (r) => day(r.sent_at), w: 150 }, { head: 'Sent by', get: (r) => txt(r.by), w: 150 },
      { head: 'Item no.', get: (r) => txt(r.item_no), w: 110 }, { head: 'Item', get: (r) => txt(r.item), w: 220 }, { head: 'Unit', get: (r) => txt(r.unit), w: 60 },
      { head: 'Asked', get: (r) => num(r.qty), w: 80 }, { head: 'Ordered', get: (r) => num(r.ordered), w: 80 }, { head: 'Will not be bought', get: (r) => num(r.dropped), w: 130 },
      { head: 'Status', get: (r) => txt(r.status), w: 90 }, { head: 'Reason', get: (r) => txt(r.cancel_reason), w: 200 }
    ]
  },
  {
    name: 'Orders',
    load: newest(`SELECT o.id, o.code, o.status, o.needs_approval, v.name AS vendor, cp.name AS by, o.created_at, dp.name AS decided_by, o.decided_at, par.code AS part_of,
        (SELECT COALESCE(sum(l.rate * COALESCE(l.revised_qty, l.qty)), 0)::float8 FROM st_order_lines l WHERE l.order_id = o.id AND l.status <> 'cancelled') AS total, o.cancel_reason
      FROM st_orders o JOIN st_people cp ON cp.id = o.created_by LEFT JOIN st_people dp ON dp.id = o.decided_by LEFT JOIN st_vendors v ON v.id = o.vendor_id LEFT JOIN st_orders par ON par.id = o.parent_id`, 'o.id'),
    cols: [
      { head: 'Order', get: (r) => txt(r.code), w: 100 }, { head: 'Status', get: (r) => txt(r.status), w: 100 }, { head: 'Needs quotation', get: (r) => yn(r.needs_approval), w: 120 },
      { head: 'Vendor', get: (r) => txt(r.vendor), w: 200 }, { head: 'Made by', get: (r) => txt(r.by), w: 150 }, { head: 'Made at', get: (r) => day(r.created_at), w: 150 },
      { head: 'Decided by', get: (r) => txt(r.decided_by), w: 150 }, { head: 'Decided at', get: (r) => day(r.decided_at), w: 150 }, { head: 'Part of', get: (r) => txt(r.part_of), w: 100 },
      { head: 'Total', get: (r) => num(r.total), w: 100 }, { head: 'Cancelled because', get: (r) => txt(r.cancel_reason), w: 200 }
    ]
  },
  {
    name: 'Order lines',
    load: newest(`SELECT l.id, o.code, v.name AS vendor, it.item_no, it.name AS item, it.unit, l.qty::float8 AS qty, l.rate::float8 AS rate, l.revised_qty::float8 AS sent, l.received::float8 AS received, l.status
      FROM st_order_lines l JOIN st_orders o ON o.id = l.order_id LEFT JOIN st_vendors v ON v.id = o.vendor_id JOIN st_items it ON it.id = l.item_id`, 'l.id'),
    cols: [
      { head: 'Order', get: (r) => txt(r.code), w: 100 }, { head: 'Vendor', get: (r) => txt(r.vendor), w: 200 }, { head: 'Item no.', get: (r) => txt(r.item_no), w: 110 }, { head: 'Item', get: (r) => txt(r.item), w: 220 },
      { head: 'Unit', get: (r) => txt(r.unit), w: 60 }, { head: 'Quantity', get: (r) => num(r.qty), w: 80 }, { head: 'Rate (with GST)', get: (r) => num(r.rate), edit: 'rate', w: 120 },
      { head: 'Amount', get: (r) => (r.rate === null ? '' : Math.round(r.rate * (r.sent === null ? r.qty : r.sent) * 100) / 100), w: 100 },
      { head: 'Being sent', get: (r) => num(r.sent), w: 90 }, { head: 'Received', get: (r) => num(r.received), w: 90 }, { head: 'Line', get: (r) => txt(r.status), w: 80 }
    ],
    save: async (c, who, r, p) => { await X.correctRate(c, who, r.id, figure(p.rate, 'The rate')); }
  },
  {
    name: 'Quotations',
    load: newest(`SELECT q.id, o.code, v.name AS vendor, q.status, q.gst_mode, q.gst_pct::float8 AS gst_pct, q.note, p.name AS by, q.updated_at,
        (SELECT COALESCE(sum(ql.rate * ol.qty), 0)::float8 FROM st_quotation_lines ql JOIN st_order_lines ol ON ol.id = ql.order_line_id WHERE ql.quotation_id = q.id) AS amount
      FROM st_quotations q JOIN st_orders o ON o.id = q.order_id JOIN st_vendors v ON v.id = q.vendor_id JOIN st_people p ON p.id = q.created_by`, 'q.id'),
    cols: [
      { head: 'Order', get: (r) => txt(r.code), w: 100 }, { head: 'Vendor', get: (r) => txt(r.vendor), w: 200 }, { head: 'Quotation is', get: (r) => txt(r.status), w: 100 },
      { head: 'GST', get: (r) => (r.gst_mode === 'excl' ? 'Without GST, ' + r.gst_pct + '%' : 'Included'), w: 140 }, { head: 'Amount', get: (r) => num(r.amount), w: 100 },
      { head: 'Total to pay', get: (r) => Math.round(r.amount * (r.gst_mode === 'excl' ? 1 + r.gst_pct / 100 : 1) * 100) / 100, w: 110 },
      { head: 'Note', get: (r) => txt(r.note), w: 220 }, { head: 'Added by', get: (r) => txt(r.by), w: 150 }, { head: 'Last changed', get: (r) => day(r.updated_at), w: 150 }
    ]
  },
  {
    name: 'Gate entries',
    load: newest(`SELECT g.id, g.code, g.at, p.name AS guard, g.kind, COALESCE(v.name, f.dealer_text) AS dealer, f.invoice_no, f.vehicle_no, g.no_invoice, r.code AS receipt, g.closed_at, g.note,
        (SELECT string_agg(trim(to_char(l.qty, 'FM999999990.###'), '.') || ' ' || COALESCE(i.name, l.material_text), ', ' ORDER BY l.id) FROM st_gate_lines l LEFT JOIN st_items i ON i.id = l.item_id WHERE l.gate_id = g.id) AS material
      FROM st_gate_entries g JOIN st_people p ON p.id = g.guard_id LEFT JOIN st_gate_figures f ON f.gate_id = g.id LEFT JOIN st_vendors v ON v.id = f.vendor_id LEFT JOIN st_receipts r ON r.id = g.receipt_id`, 'g.id'),
    cols: [
      { head: 'Gate pass', get: (r) => txt(r.code), w: 100 }, { head: 'Came in', get: (r) => day(r.at), w: 150 }, { head: 'Guard', get: (r) => txt(r.guard), w: 150 },
      { head: 'For', get: (r) => (r.kind === 'store' ? 'The store' : 'Something else'), w: 110 }, { head: 'Dealer', get: (r) => txt(r.dealer), w: 200 },
      { head: 'Material as the guard wrote it', get: (r) => txt(r.material), w: 300 }, { head: 'Invoice number', get: (r) => txt(r.invoice_no), edit: 'invoice_no', w: 130 },
      { head: 'Came without invoice', get: (r) => yn(r.no_invoice), w: 150 }, { head: 'Vehicle', get: (r) => txt(r.vehicle_no), edit: 'vehicle_no', w: 110 },
      { head: 'Receipt', get: (r) => txt(r.receipt), w: 100 }, { head: 'Closed at', get: (r) => day(r.closed_at), w: 150 }, { head: 'Note', get: (r) => txt(r.note), w: 200 }
    ],
    save: async (c, who, r, p) => {
      await X.correctGate(c, who, r.id, { invoice_no: has(p, 'invoice_no') ? typed(p, 'invoice_no') : undefined, vehicle_no: has(p, 'vehicle_no') ? typed(p, 'vehicle_no') : undefined });
    }
  },
  {
    name: 'Receipts',
    load: newest(`SELECT r.id, r.code, o.code AS order_code, g.code AS gate, p.name AS by, r.at, (r.invoice_file_id IS NOT NULL) AS invoice, r.invoice_expected,
        (SELECT string_agg(trim(to_char(l.qty, 'FM999999990.###'), '.') || ' ' || i.name, ', ' ORDER BY l.id) FROM st_receipt_lines l JOIN st_items i ON i.id = l.item_id WHERE l.receipt_id = r.id) AS items
      FROM st_receipts r JOIN st_orders o ON o.id = r.order_id LEFT JOIN st_gate_entries g ON g.id = r.gate_id JOIN st_people p ON p.id = r.received_by`, 'r.id'),
    cols: [
      { head: 'Receipt', get: (r) => txt(r.code), w: 100 }, { head: 'Order', get: (r) => txt(r.order_code), w: 100 }, { head: 'Gate pass', get: (r) => txt(r.gate), w: 100 },
      { head: 'Received by', get: (r) => txt(r.by), w: 150 }, { head: 'Received at', get: (r) => day(r.at), w: 150 }, { head: 'What came', get: (r) => txt(r.items), w: 300 },
      { head: 'Invoice in', get: (r) => yn(r.invoice), w: 90 }, { head: 'Invoice expected', get: (r) => day(r.invoice_expected), w: 130 }
    ]
  },
  {
    name: 'Receipt lines',
    load: newest(`SELECT l.id, r.code, o.code AS order_code, it.item_no, it.name AS item, it.unit, l.qty::float8 AS qty, p.name AS by, r.at
      FROM st_receipt_lines l JOIN st_receipts r ON r.id = l.receipt_id JOIN st_orders o ON o.id = r.order_id JOIN st_items it ON it.id = l.item_id JOIN st_people p ON p.id = r.received_by`, 'l.id'),
    cols: [
      { head: 'Line ID', get: (r) => r.id, w: 70 }, { head: 'Receipt', get: (r) => txt(r.code), w: 100 }, { head: 'Order', get: (r) => txt(r.order_code), w: 100 },
      { head: 'Item no.', get: (r) => txt(r.item_no), w: 110 }, { head: 'Item', get: (r) => txt(r.item), w: 220 },
      { head: 'Quantity received', get: (r) => num(r.qty), edit: 'qty', w: 130 }, { head: 'Unit', get: (r) => txt(r.unit), w: 60 },
      { head: 'Received by', get: (r) => txt(r.by), w: 150 }, { head: 'Received at', get: (r) => day(r.at), w: 150 }
    ],
    save: async (c, who, r, p) => { await X.correctReceiptLine(c, who, r.id, figure(p.qty, 'The quantity received')); }
  },
  {
    name: 'Scrap sales',
    load: newest(`SELECT x.id, x.code, s.name AS scrap, s.unit, x.buyer, x.qty::float8 AS qty, x.rate::float8 AS rate, x.total::float8 AS total, p.name AS guard, x.at
      FROM st_scrap_sales x JOIN st_scrap_items s ON s.id = x.scrap_item_id JOIN st_people p ON p.id = x.guard_id`, 'x.id'),
    cols: [
      { head: 'Sale', get: (r) => txt(r.code), w: 100 }, { head: 'Scrap', get: (r) => txt(r.scrap), w: 180 }, { head: 'Buyer', get: (r) => txt(r.buyer), edit: 'buyer', w: 180 },
      { head: 'Quantity', get: (r) => num(r.qty), edit: 'qty', w: 80 }, { head: 'Unit', get: (r) => txt(r.unit), w: 60 }, { head: 'Rate', get: (r) => num(r.rate), edit: 'rate', w: 80 },
      { head: 'Total', get: (r) => num(r.total), w: 100 }, { head: 'Sold by', get: (r) => txt(r.guard), w: 150 }, { head: 'Sold at', get: (r) => day(r.at), w: 150 }
    ],
    save: async (c, who, r, p) => {
      await X.correctScrapSale(c, who, r.id, { buyer: has(p, 'buyer') ? typed(p, 'buyer') : undefined, qty: has(p, 'qty') ? figure(p.qty, 'The quantity sold') : undefined, rate: has(p, 'rate') ? figure(p.rate, 'The rate') : undefined });
    }
  },
  {
    name: 'Flags',
    load: newest(`SELECT f.id, f.kind, f.title, f.ref, f.created_at, f.closed_at, p.name AS closed_by, f.close_note FROM st_flags f LEFT JOIN st_people p ON p.id = f.closed_by`, 'f.id'),
    cols: [
      { head: 'Flag ID', get: (r) => r.id, w: 70 }, { head: 'Kind', get: (r) => txt(r.kind), w: 130 }, { head: 'Flag', get: (r) => txt(r.title), w: 420 }, { head: 'Record', get: (r) => txt(r.ref), w: 110 },
      { head: 'Raised at', get: (r) => day(r.created_at), w: 150 }, { head: 'Closed at', get: (r) => day(r.closed_at), w: 150 }, { head: 'Closed by', get: (r) => txt(r.closed_by), w: 150 }, { head: 'Closing note', get: (r) => txt(r.close_note), w: 260 }
    ]
  }
];
const specOf = (name: string) => SPECS.find((s) => s.name === name);

/* ------------------------------------------------------------- drawing -- */
/** What each sheet was last drawn from: row 2 is the first record. */
const drawn = new Map<string, any[]>();
const EDIT_BG = '#FBEFCB', READ_BG = '#ECE8DD';

const same = (a: unknown, b: unknown): boolean => {
  const x = a === null || a === undefined ? '' : a, y = b === null || b === undefined ? '' : b;
  if (x instanceof Date && y instanceof Date) return x.getTime() === y.getTime();
  return x === y;
};
function put(tab: Tab, row: number, col: number, v: Val): void { if (!same(tab.get(row, col), v)) tab.set(row, col, v as Cell); }

function draw(spec: Spec, rows: any[]): void {
  let tab = wb.rawTab(spec.name, BOOK);
  if (!tab) tab = wb.createTab(spec.name, BOOK);
  /* The other columns are worked out: shown, not stored, and not open to typing. */
  const ranges: { firstRow: number; firstCol: number; lastCol: number }[] = [];
  spec.cols.forEach((c, i) => {
    if (c.edit) return;
    const last = ranges[ranges.length - 1];
    if (last && last.lastCol === i) last.lastCol = i + 1; else ranges.push({ firstRow: 2, firstCol: i + 1, lastCol: i + 1 });
  });
  tab.computed = ranges;
  let meta = false;
  spec.cols.forEach((c, i) => {
    put(tab!, 1, i + 1, c.head);
    const bg = c.edit ? EDIT_BG : READ_BG;
    if (tab!.headerBg[i + 1] !== bg) { tab!.headerBg[i + 1] = bg; meta = true; }
    if (c.w && !tab!.colWidths[i + 1]) { tab!.colWidths[i + 1] = c.w; meta = true; }
  });
  if (tab.frozenRows !== 1) { tab.frozenRows = 1; meta = true; }
  if (meta) tab.dirtyMeta = true;
  rows.forEach((r, i) => {
    spec.cols.forEach((c, j) => { const v = c.get(r); if (c.edit) put(tab!, i + 2, j + 1, v); else tab!.setComputed(i + 2, j + 1, v as Cell); });
  });
  /* Under the last record: a row someone is typing stays (it becomes a record once enough is typed); anything else is cleared. */
  for (let row = rows.length + 2; row <= tab.rows.length; row++) {
    spec.cols.forEach((c, j) => { if (!c.edit) tab!.setComputed(row, j + 1, ''); else if (!spec.create) put(tab!, row, j + 1, ''); });
  }
  tab.trimComputed();
  drawn.set(spec.name, rows);
}

async function installed(): Promise<boolean> {
  try { return !!(await pool.query(`SELECT to_regclass('st_items') AS t`)).rows[0].t; } catch { return false; }
}

let running: Promise<void> | null = null, again = false, timer: NodeJS.Timeout | null = null;
async function drawAll(only?: Spec[]): Promise<void> {
  if (!(await installed())) return;
  const loaded: [Spec, any[]][] = [];
  for (const spec of only || SPECS) loaded.push([spec, await tx((c) => spec.load(c))]);
  await commit(() => { for (const [spec, rows] of loaded) draw(spec, rows); });
}
/** Draw every sheet again from the database. Calls made while one is running are folded into one more run. */
export function refreshSheets(): Promise<void> {
  if (running) { again = true; return running; }
  running = (async () => { do { again = false; await drawAll(); } while (again); })().finally(() => { running = null; });
  return running;
}
/** Something in the Store changed: the sheets follow a moment later (several changes together are drawn once). */
export function refreshSheetsSoon(ms = 1200): void {
  if (timer) return;
  timer = setTimeout(() => { timer = null; refreshSheets().catch(() => undefined); }, ms);
  timer.unref();
}

/* -------------------------------------------------------------- edits -- */
function note(lines: unknown[][]): void {
  if (!lines.length) return;
  let tab = wb.rawTab(EDITS, BOOK);
  if (!tab) {
    tab = wb.createTab(EDITS, BOOK);
    tab.appendRow(['When', 'Who', 'Sheet', 'Row', 'What was typed', 'Result']);
    tab.frozenRows = 1; tab.dirtyMeta = true;
    [150, 130, 130, 60, 380, 420].forEach((w, i) => { tab!.colWidths[i + 1] = w; });
  }
  for (const l of lines) tab.appendRow(l);
}

/**
 * Someone typed in the Store workbook. Each row that was touched is carried
 * out through the Store's own code, in that person's name; what the rules
 * refuse is put back. The outcome is written on the "Sheet edits" sheet.
 */
export async function sheetEdit(changes: Change[], username: string): Promise<{ saved: number; refused: string[] }> {
  const out = { saved: 0, refused: [] as string[] };
  const mine = changes.filter((c) => specOf(c.tab));
  if (!mine.length) return out;
  const who = await whoByUsername(username);
  const lines: unknown[][] = [];
  const groups = new Map<string, Change[]>();
  for (const c of mine) { const k = c.tab + '\u0000' + c.row; if (!groups.has(k)) groups.set(k, []); groups.get(k)!.push(c); }
  const clear: [string, number][] = [];
  for (const [k, list] of groups) {
    const spec = specOf(list[0].tab)!, row = list[0].row;
    const said = list.map((c) => { const col = spec.cols[c.col - 1]; return (col ? col.head : 'Column ' + c.col) + ': ' + (c.old === '' ? '(empty)' : c.old) + ' → ' + (c.neu === '' ? '(empty)' : c.neu); }).join('; ');
    const done = (result: string) => lines.push([new Date(), username, spec.name, row, said, result]);
    const refuse = (why: string) => { out.refused.push(spec.name + ' row ' + row + ': ' + why); done('Refused and put back: ' + why); };
    if (row <= 1) { refuse('The heading row is fixed.'); continue; }
    const p: Record<string, string> = {};
    for (const c of list) { const col = spec.cols[c.col - 1]; if (col && col.edit) p[col.edit] = c.neu; }
    if (!Object.keys(p).length) { refuse('That column is worked out and cannot be typed in.'); continue; }
    const rec = (drawn.get(spec.name) || [])[row - 2];
    try {
      /* Raw data is for the top administrators; the Store's own screens check each role, so this way in checks it too. */
      if (!who || !who.control) throw new StockError(403, 'This account may not change the Store from Raw data.');
      if (rec) {
        if (!spec.save) throw new StockError(409, 'This sheet shows what has happened and cannot be changed here.');
        await tx((c) => spec.save!(c, who, rec, p));
        out.saved++; done('Saved');
      } else if (spec.create) {
        /* A new row: everything typed on it so far. */
        const tab = wb.rawTab(spec.name, BOOK)!;
        const all: Record<string, string> = {};
        spec.cols.forEach((c, j) => { if (c.edit) { const v = tab.get(row, j + 1); all[c.edit] = v === null || v === undefined ? '' : v instanceof Date ? v.toISOString() : String(v); } });
        if (await tx((c) => spec.create!(c, who, all))) { out.saved++; clear.push([spec.name, row]); done('Added'); }
        /* else: not enough typed yet; the row waits */
      } else throw new StockError(409, 'Nothing can be added on this sheet.');
    } catch (e: any) {
      if (e instanceof StockError) refuse(e.message);
      else { refuse('It could not be saved (' + String((e && e.message) || e).slice(0, 160) + ').'); }
    }
    void k;
  }
  await commit(() => {
    /* A row that became a record is drawn again where records go; its typed copy is removed. */
    for (const [name, row] of clear) { const spec = specOf(name)!, tab = wb.rawTab(name, BOOK); if (tab) spec.cols.forEach((c, j) => { if (c.edit) put(tab, row, j + 1, ''); }); }
    note(lines);
  });
  await refreshSheets();
  return out;
}
