/**
 * Masters: the dropdown lists the forms offer, managed from the admin panel.
 *
 * The forms' lists are written into the logic (legacy/FormsSchema.gs): one
 * array per list, and a list several forms share is one array they all point
 * at. Nothing in those files changes. What a super admin adds or takes out on
 * the Masters page is kept in three tabs of New Base and laid over the
 * arrays each time the logic's globals are reset (see Runtime.afterFresh) —
 * so the dropdown a phone is sent, the check on submit, and a list that
 * follows another answer (Bag Form's supplier) all see the same thing.
 *
 *   "App Lists"           List | Value | Added By | Added At
 *       additions. The tab the forms' own "+ Design name" button has always
 *       written (legacy/FormsAdminLists.gs), now used for every list.
 *   "App Lists Removed"   List | Value | Removed By | Removed At
 *       the schema's own entries that were taken out. Deleting a row here
 *       puts the entry back.
 *
 *   "App Design Pairs"    Design Name | Design Code | Set By | Set At
 *       which code a design name fills in (and the other way round) where it
 *       differs from the logic's own table. An empty code means "not paired".
 *
 * Lists the logic itself works by (Batching's Line A/B, Bag material, the
 * shift names…) are found and left exactly as written: they are neither
 * shown on the page nor changed by anything in these tabs.
 */
import type { Tab, Workbook } from './store/workbook.js';
import type { Runtime } from './gas/runtime.js';

export const ADD_TAB = 'App Lists';
export const REMOVED_TAB = 'App Lists Removed';
const ADD_HEAD = ['List', 'Value', 'Added By', 'Added At'];
const REMOVED_HEAD = ['List', 'Value', 'Removed By', 'Removed At'];
export const PAIR_TAB = 'App Design Pairs';
const PAIR_HEAD = ['Design Name', 'Design Code', 'Set By', 'Set At'];
const STAMP = 'dd/MM/yyyy HH:mm:ss';
const MAX_LEN = 80;

/** What each shared list is called on the page. A list not named here goes by its field's label. */
const TITLES: Record<string, string> = {
  GRIT: 'Grit supplier codes',
  FILLER: 'Filler supplier codes',
  SIZE: 'Slab sizes',
  RESIN_SUPPLIER: 'Resin suppliers',
  HARDENER_SUPPLIER: 'Hardener suppliers',
  IBC: 'IBC numbers',
  DESIGN_CODE: 'Design codes',
  SUMMARY_DESIGN_NAME: 'Design names',
  QC_DEFECTS: 'Q.C. defects',
  CAL_DEFECTS: 'Calibration defects',
  QC_GRADE: 'Q.C. grades',
  DISPATCH_GRADE: 'Dispatch grades',
  DEFECTS: 'Grade Reporting defects',
  AREAS: 'Areas responsible',
  BAG_MATERIAL: 'Bag materials',
  MOULD: 'Mould numbers',
  CONTAINER_SUPPLIER: 'Container suppliers',
  CONTAINER_CLIENT: 'Container clients',
  CONTAINER_DESIGN: 'Container design names',
  CONTAINER_SIZE: 'Container sizes',
  CONTAINER_GRADE: 'Container grades'
};

/** Lists the logic builds out of other lists: rebuilt after those change, never edited themselves. */
const DERIVED: Record<string, { from: string[]; build: (F: any) => string[] }> = {
  /* Grade Reporting's areas, with the "Other" escape hatch after them. */
  AREAS_ALL: { from: ['AREAS'], build: (F) => [...F.AREAS, F.AREA_OTHER] }
};

/** Fields the logic hands a list to by name, where the form's definition does not say so. */
const EXTRA_USES: Record<string, { form: string; label: string }[]> = {
  DEFECTS: [{ form: 'gradeReport', label: 'Defects' }],
  AREAS: [{ form: 'gradeReport', label: 'Area Responsible' }],
  DISPATCH_GRADE: [{ form: 'dispatch', label: 'Slab Numbers (the grade beside each slab)' }]
};

/** Lists whose choices the logic itself depends on. Shown, never changed. Keyed "form.field". */
const FIXED: Record<string, string> = {
  'batching.line': 'Fixed: the form shows the A-line or the B-line slab list by this answer.',
  'pressing.repressed': 'Fixed: the Repress Parameters section opens on "Yes".',
  'qc.quality': 'Fixed: the Defects section opens on "Defect".',
  'prodSummaryA.shift': 'Fixed: the dashboard reads production by these two shift names.',
  'prodSummaryB.shift': 'Fixed: the dashboard reads production by these two shift names.'
};

/** The one linked pair of dropdowns: picking a design name fills its code in, and the other way round. */
const PAIR = { map: 'DESIGN_NAME_TO_CODE', inverse: 'DESIGN_CODE_TO_NAME', names: 'SUMMARY_DESIGN_NAME', codes: 'DESIGN_CODE' };

/** Lists kept as a column of a data tab (a key of the logic's FORMS_LISTS). None at present: every form takes its design codes from the one list. */
const SHEET_LISTS: Record<string, string> = {};

/**
 * Lists that were merged into another. Rows the two tabs already hold under
 * the old name count for the list that took it over. (The Production Summary
 * forms had a design-code list of their own until 18/12/2026.)
 */
const MERGED: Record<string, string> = { SUMMARY_DESIGN_CODE: 'DESIGN_CODE' };
const listId = (v: unknown) => { const k = String(v === undefined || v === null ? '' : v).trim(); return MERGED[k] || k; };

export class MasterError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

export interface MasterUse { form: string; label: string; note: string }
export interface MasterOption {
  value: string;
  /** builtin: written into the form's definition. added: from the App Lists tab. sheet: a cell of a data tab. */
  state: 'builtin' | 'added' | 'sheet';
  by: string; at: string;
  /** Why this one option cannot be removed, if it cannot. */
  keep: string;
}
export interface MasterList {
  id: string; title: string; kind: 'list' | 'sheet';
  options: MasterOption[];
  /** The form's own entries that were taken out, and can be put back. */
  removed: { value: string; by: string; at: string }[];
  uses: MasterUse[];
  /** Why nothing can be added right now, if nothing can. */
  noAdd: string;
  /** Where a sheet list lives. */
  where: string;
}

export interface MasterPairs {
  /** The fields that fill each other in. */
  uses: MasterUse[];
  /** The two lists the pairs are made from. */
  namesList: { id: string; title: string };
  codesList: { id: string; title: string };
  /** Every design name on the list, with the code it fills in ('' when it has none). */
  rows: { name: string; code: string; by: string; at: string; offList: boolean }[];
  /** Every code on the code list. */
  codes: string[];
}

interface Def {
  id: string; name: string; title: string; kind: 'list' | 'sheet';
  /** The live array inside the logic (the one every field points at). */
  target: string[];
  /** What the schema itself lists, before anything is laid over it. */
  base: string[];
  uses: MasterUse[];
  locked: string;
  keep: Map<string, string>;
  /** Used by a tick-several field: its answers are saved in one cell, joined by commas. */
  multi?: boolean;
  sheet?: { tab: string; col: number; row: number; source: string; fallback: string };
}

interface Row { value: string; by: string; at: string }
interface PairRow { name: string; code: string; by: string; at: string }
interface Overrides { added: Map<string, Row[]>; removed: Map<string, Map<string, Row>>; pairs: Map<string, PairRow> }

const clean = (v: unknown) => String(v === undefined || v === null ? '' : v).replace(/\s+/g, ' ').trim();
/** Two spellings of one entry: case and spacing do not make a new option. */
const norm = (v: unknown) => clean(v).toUpperCase();

function colLetter(n: number): string {
  let s = '';
  while (n > 0) { const r = (n - 1) % 26; s = String.fromCharCode(65 + r) + s; n = Math.floor((n - 1) / 26); }
  return s;
}

export class Masters {
  private defs = new Map<string, Def>();
  private pairUses: MasterUse[] = [];
  /** The logic's own name -> code table, as written. */
  private pairBase: Record<string, string> = {};
  private cache: { key: string; a: Tab | null; r: Tab | null; p: Tab | null; value: Overrides } | null = null;
  private warned = false;

  constructor(private wb: Workbook, private rt: Runtime) {}

  /* ----------------------------------------------------- the two tabs -- */

  private overrides(): Overrides {
    const a = this.wb.rawTab(ADD_TAB), r = this.wb.rawTab(REMOVED_TAB), p = this.wb.rawTab(PAIR_TAB);
    const stamp = (t: Tab | null) => (t ? t.version + ':' + t.structVersion + ':' + t.lastRow() : '-');
    const key = stamp(a) + '|' + stamp(r) + '|' + stamp(p);
    if (this.cache && this.cache.key === key && this.cache.a === a && this.cache.r === r && this.cache.p === p) return this.cache.value;
    const read = (t: Tab | null): Map<string, Row[]> => {
      const out = new Map<string, Row[]>();
      if (!t) return out;
      for (let i = 2; i <= t.lastRow(); i++) {
        const list = listId(t.display(i, 1)), value = clean(t.display(i, 2));
        if (!list || !value) continue;
        const rows = out.get(list) || [];
        if (!rows.length) out.set(list, rows);
        rows.push({ value, by: String(t.display(i, 3) || '').trim(), at: String(t.display(i, 4) || '').trim() });
      }
      return out;
    };
    const removed = new Map<string, Map<string, Row>>();
    for (const [list, rows] of read(r)) removed.set(list, new Map(rows.map((x) => [norm(x.value), x])));
    /* One row per design name; a later row for the same name overrules an earlier one. */
    const pairs = new Map<string, PairRow>();
    if (p) for (let i = 2; i <= p.lastRow(); i++) {
      const name = clean(p.display(i, 1));
      if (name) pairs.set(norm(name), { name, code: clean(p.display(i, 2)), by: String(p.display(i, 3) || '').trim(), at: String(p.display(i, 4) || '').trim() });
    }
    const value: Overrides = { added: read(a), removed, pairs };
    this.cache = { key, a, r, p, value };
    return value;
  }

  private tab(name: string, head: string[]): Tab {
    let t = this.wb.rawTab(name);
    if (!t) {
      t = this.wb.createTab(name);
      head.forEach((h, i) => t!.set(1, i + 1, h));
      t.frozenRows = 1;
    }
    return t;
  }

  /* ------------------------------------------------ reading the logic -- */

  /**
   * Every list the forms use, read off the logic's own definitions as they
   * stand right after a reset — which is why this runs before anything is
   * laid over them.
   */
  private discover(g: any): Map<string, Def> {
    const F = g.FOPT || {}, defsOfForms = g.FORM_DEFS || {}, keys: string[] = g.FORM_KEYS || [];
    const byArray = new Map<unknown, Def>();
    const all: Def[] = [];
    const register = (arr: string[], name: string, title: string): Def => {
      const d: Def = { id: name, name, title, kind: 'list', target: arr, base: arr.map(String), uses: [], locked: '', keep: new Map() };
      byArray.set(arr, d); all.push(d);
      return d;
    };
    for (const name of Object.keys(F)) {
      if (Array.isArray(F[name]) && !DERIVED[name]) register(F[name], name, TITLES[name] || name.replace(/_/g, ' ').toLowerCase().replace(/^./, (c) => c.toUpperCase()));
    }
    const derivedOf = new Map<unknown, string[]>();
    for (const name of Object.keys(DERIVED)) if (Array.isArray(F[name])) derivedOf.set(F[name], DERIVED[name].from);

    const fieldList = new Map<string, Def>();            // "form.field" -> its list
    const fieldLabel = new Map<string, string>();
    const fixed = new Map<string, string>();             // "form.field" -> why
    const keep = new Map<string, Map<string, string>>(); // "form.field" -> value -> why
    const pairUses: MasterUse[] = [];
    const sheets: Def[] = [];
    const lists: Record<string, { tab: string; col: number; row: number }> = g.FORMS_LISTS || {};

    const opens = (form: string, sw: any, what: string) => {
      if (!sw || !sw.field) return;
      const k = form + '.' + sw.field;
      const m = keep.get(k) || new Map<string, string>();
      for (const v of sw.in ? sw.in : [sw.eq]) if (v !== undefined) m.set(norm(v), 'The form opens ' + what + ' on this answer.');
      keep.set(k, m);
    };

    for (const fk of keys) {
      const form = defsOfForms[fk];
      if (!form || !Array.isArray(form.sections)) continue;
      if (form.lineField) fixed.set(fk + '.' + form.lineField, 'Fixed: the form works by this answer.');
      for (const sec of form.sections) {
        opens(fk, sec.showWhen, 'the "' + clean(sec.title) + '" section');
        for (const f of sec.fields || []) {
          const label = clean(f.label), k = fk + '.' + f.id;
          fieldLabel.set(k, label);
          opens(fk, f.showWhen, '"' + label + '"');
          if (f.fills && f.fills.map) pairUses.push({ form: fk, label, note: '' });
          const use = (arr: unknown, note: string): Def | null => {
            if (!Array.isArray(arr)) return null;
            const parents = derivedOf.get(arr);
            if (parents) {
              for (const p of parents) { const d = byArray.get(F[p]); if (d) d.uses.push({ form: fk, label, note }); }
              return null;
            }
            const d = byArray.get(arr) || register(arr as string[], k, label);
            d.uses.push({ form: fk, label, note });
            if (f.type === 'checkbox') d.multi = true;
            return d;
          };
          if (f.optionsWhen && f.optionsWhen.map) {
            const on = fk + '.' + f.optionsWhen.field;
            for (const answer of Object.keys(f.optionsWhen.map)) use(f.optionsWhen.map[answer], 'when ' + (fieldLabel.get(on) || f.optionsWhen.field) + ' is ' + answer);
            fixed.set(on, 'Fixed: "' + label + '" has a list of its own for each of these.');
          } else if (Array.isArray(f.options)) {
            const d = use(f.options, '');
            if (d) {
              fieldList.set(k, d);
              /* A list the forms' own "+" button already adds to keeps the name that button uses. */
              if (f.extendable) d.id = String(f.extendable);
            }
          } else if (typeof f.source === 'string' && f.source) {
            const src = lists[f.source];
            if (SHEET_LISTS[f.source] && src) {
              let d = sheets.find((x) => x.id === f.source);
              if (!d) {
                d = { id: f.source, name: f.source, title: SHEET_LISTS[f.source], kind: 'sheet', target: [], base: [], uses: [], locked: '', keep: new Map(),
                  sheet: { tab: src.tab, col: src.col, row: src.row, source: f.source, fallback: '' } };
                sheets.push(d);
              }
              d.uses.push({ form: fk, label, note: '' });
              const fb = use(f.fallback, 'only while "' + SHEET_LISTS[f.source] + '" is empty');
              if (fb) d.sheet!.fallback = fb.title;
            }
          }
        }
      }
    }
    for (const name of Object.keys(EXTRA_USES)) {
      const d = byArray.get(F[name]);
      if (d) for (const u of EXTRA_USES[name]) if (defsOfForms[u.form]) d.uses.push({ form: u.form, label: u.label, note: '' });
      if (d && name === 'DEFECTS') d.multi = true;        // Grade Reporting ticks several
    }
    for (const [k, d] of fieldList) {
      const why = FIXED[k] || fixed.get(k);
      if (why) d.locked = why;
      const m = keep.get(k);
      if (m) for (const [v, w] of m) d.keep.set(v, w);
    }
    /* This answer is what the Repolish tab and the Dispatch list go by. */
    const qcGrades = byArray.get(F.QC_GRADE);
    if (qcGrades) qcGrades.keep.set(norm(g.FORMS_REPOLISH.word), 'It is what sends a slab to the Repolish tab of the Dispatch app.');
    const out = new Map<string, Def>();
    for (const d of all.concat(sheets)) if (d.uses.length && !out.has(d.id)) out.set(d.id, d);
    this.pairUses = pairUses;
    return out;
  }

  /* -------------------------------------------- laying the changes on -- */

  private effective(d: Def, ov: Overrides): string[] {
    const gone = ov.removed.get(d.id);
    const out = gone ? d.base.filter((v) => !gone.has(norm(v))) : d.base.slice();
    const add = ov.added.get(d.id);
    if (add) {
      const seen = new Set(out.map(norm));
      for (const a of add) { const n = norm(a.value); if (!seen.has(n)) { seen.add(n); out.push(a.value); } }
    }
    return out;
  }

  /** Design name -> code as it stands: the logic's own table with the changes laid over it. */
  private pairsNow(ov: Overrides): Map<string, string> {
    const out = new Map<string, string>(), keyOf = new Map<string, string>();
    for (const k of Object.keys(this.pairBase)) { out.set(k, String(this.pairBase[k])); keyOf.set(norm(k), k); }
    for (const [n, o] of ov.pairs) {
      const old = keyOf.get(n);
      if (old !== undefined) { out.delete(old); keyOf.delete(n); }
      if (o.code) { out.set(o.name, o.code); keyOf.set(n, o.name); }
    }
    return out;
  }

  /** Runs after every reset of the logic's globals. Must never be the reason a form fails. */
  apply(): void {
    try {
      const g = globalThis as any;
      if (!g.FOPT || !g.FORM_DEFS) return;
      const defs = this.discover(g);
      const ov = this.overrides();
      const table = g.FOPT[PAIR.map];
      this.pairBase = table && typeof table === 'object' ? { ...table } : {};
      if (ov.added.size || ov.removed.size) {
        for (const d of defs.values()) {
          if (d.kind !== 'list' || d.locked) continue;
          if (!ov.added.has(d.id) && !ov.removed.has(d.id)) continue;
          const now = this.effective(d, ov);
          /* An emptied dropdown is a form nobody can fill: the schema's list stands. */
          if (!now.length) continue;
          d.target.length = 0;
          for (const v of now) d.target.push(v);
        }
        for (const name of Object.keys(DERIVED)) {
          const arr = g.FOPT[name];
          if (!Array.isArray(arr)) continue;
          const now = DERIVED[name].build(g.FOPT);
          arr.length = 0;
          for (const v of now) arr.push(v);
        }
      }
      if ((ov.pairs.size || ov.added.size || ov.removed.size) && table && typeof table === 'object') {
        /* Keys are spelled as the dropdowns spell them: the form looks a choice up by its exact text.
           A pair whose name or code is no longer on its list is left out: the form would fill in a
           value its own dropdown does not offer, and the Formula Form refuses those. */
        const onList = (list: unknown) => new Map<string, string>((Array.isArray(list) ? list : []).map((x) => [norm(x), String(x)]));
        const names = onList(g.FOPT[PAIR.names]), codes = onList(g.FOPT[PAIR.codes]);
        const now = this.pairsNow(ov);
        const inverse = g.FOPT[PAIR.inverse];
        for (const k of Object.keys(table)) delete table[k];
        if (inverse && typeof inverse === 'object') for (const k of Object.keys(inverse)) delete inverse[k];
        for (const [name, code] of now) {
          const n = names.get(norm(name)), c = codes.get(norm(code));
          if (n === undefined || c === undefined) continue;
          table[n] = c;
          if (inverse && typeof inverse === 'object') inverse[c] = n;
        }
      }
      this.defs = defs;
    } catch (e: any) {
      if (!this.warned) { this.warned = true; console.warn('masters: the dropdown changes could not be applied: ' + ((e && e.message) || e)); }
    }
  }

  /* ------------------------------------------------------ sheet lists -- */

  private sheetValues(d: Def): { tab: Tab | null; cells: { row: number; value: string }[] } {
    const s = d.sheet!;
    const t = this.wb.tab(s.tab);
    const cells: { row: number; value: string }[] = [];
    if (t) {
      for (let r = s.row; r <= t.lastRow(); r++) {
        const value = String(t.display(r, s.col) || '').trim();
        if (value) cells.push({ row: r, value });
      }
    }
    return { tab: t, cells };
  }

  /* ---------------------------------------------------------- reading -- */

  private fresh(): Map<string, Def> {
    this.rt.refresh();
    return this.defs;
  }

  private describe(d: Def, ov: Overrides): MasterList {
    if (d.kind === 'sheet') {
      const s = d.sheet!, { tab, cells } = this.sheetValues(d);
      const seen = new Set<string>(), options: MasterOption[] = [];
      for (const c of cells) if (!seen.has(c.value)) { seen.add(c.value); options.push({ value: c.value, state: 'sheet', by: '', at: '', keep: '' }); }
      const where = 'Kept in the "' + s.tab + '" tab, column ' + colLetter(s.col) + '.';
      const noAdd = !tab ? 'There is no "' + s.tab + '" tab yet.'
        : !options.length && s.fallback ? 'This list is empty, so the form is using "' + s.fallback + '" instead. Change that list.'
        : '';
      return { id: d.id, title: d.title, kind: 'sheet', options, removed: [], uses: d.uses, noAdd, where };
    }
    const gone = d.locked ? undefined : ov.removed.get(d.id);
    const options: MasterOption[] = [];
    const removed: { value: string; by: string; at: string }[] = [];
    const seen = new Set<string>();
    for (const v of d.base) {
      const n = norm(v), r = gone && gone.get(n);
      if (r) { removed.push({ value: v, by: r.by, at: r.at }); continue; }
      seen.add(n);
      options.push({ value: v, state: 'builtin', by: '', at: '', keep: d.keep.get(n) || '' });
    }
    if (!d.locked) {
      for (const a of ov.added.get(d.id) || []) {
        const n = norm(a.value);
        if (seen.has(n)) continue;
        seen.add(n);
        options.push({ value: a.value, state: 'added', by: a.by, at: a.at, keep: d.keep.get(n) || '' });
      }
    }
    /* Taken out and then added again: it is on the list, not waiting to be put back. */
    return { id: d.id, title: d.title, kind: 'list', options, removed: removed.filter((r) => !seen.has(norm(r.value))), uses: d.uses, noAdd: '', where: '' };
  }

  private pairs(defs: Map<string, Def>, ov: Overrides): MasterPairs | null {
    const g = globalThis as any;
    const byName = (name: string) => Array.from(defs.values()).find((d) => d.name === name && d.kind === 'list' && !d.locked);
    const names = byName(PAIR.names), codes = byName(PAIR.codes);
    if (!names || !codes || !g.FOPT || typeof g.FOPT[PAIR.map] !== 'object' || !this.pairUses.length) return null;
    const now = new Map<string, string>();
    for (const [name, code] of this.pairsNow(ov)) now.set(norm(name), code);
    /* "SET" (a sample slab, numbered on the form each time) is a choice on the code list, never a code to pair. */
    const codeList = this.describe(codes, ov).options.map((o) => o.value).filter((c) => !this.isSet(c));
    const onList = new Map(codeList.map((c) => [norm(c), c]));
    const rows = this.describe(names, ov).options.map((o) => {
      const n = norm(o.value), code = now.get(n) || '', set = ov.pairs.get(n);
      return { name: o.value, code: onList.get(norm(code)) || code, by: set ? set.by : '', at: set ? set.at : '', offList: !!code && !onList.has(norm(code)) };
    });
    return { uses: this.pairUses, namesList: { id: names.id, title: names.title }, codesList: { id: codes.id, title: codes.title }, rows, codes: codeList };
  }

  /** "SET" or "SET-122": a sample slab. Any design goes with any SET number, so none is ever paired. */
  private isSet(code: string): boolean {
    const word = norm((globalThis as any).FOPT && (globalThis as any).FOPT.SET_WORD);
    if (!word) return false;
    const c = norm(code);
    return c === word || (c.startsWith(word) && /^[\s\-\u2013]*\d+$/.test(c.slice(word.length)));
  }

  /** Everything the Masters page shows: the lists that can be changed, and the name-code pairs. */
  catalog(): { lists: MasterList[]; forms: { key: string; no: number; title: string; abbr: string }[]; pairs: MasterPairs | null } {
    const defs = this.fresh();
    const ov = this.overrides();
    const g = globalThis as any;
    const forms = ((g.FORM_KEYS || []) as string[]).filter((k) => g.FORM_DEFS[k])
      .map((k) => ({ key: k, no: g.FORM_DEFS[k].no, title: g.FORM_DEFS[k].title, abbr: g.FORM_DEFS[k].abbr }));
    return { lists: Array.from(defs.values()).filter((d) => !d.locked).map((d) => this.describe(d, ov)), forms, pairs: this.pairs(defs, ov) };
  }

  /* --------------------------------------------------------- changing -- */

  private def(id: unknown): Def {
    const d = this.fresh().get(String(id || ''));
    if (!d) throw new MasterError(404, 'There is no such list.');
    if (d.locked) throw new MasterError(400, 'This list cannot be changed. ' + d.locked);
    return d;
  }

  private settle(d: Def): void {
    this.rt.cache.remove('xlists');                                   // the forms' own copy of the additions
    if (d.sheet) this.rt.cache.remove('list_' + d.sheet.source);
    this.rt.refresh();
  }

  /** Add one option. Call inside commit(). Returns the option as it now stands on the list. */
  add(id: unknown, raw: unknown, actor: string): { list: string; value: string; restored: boolean } {
    const d = this.def(id);
    const value = clean(raw);
    if (!value) throw new MasterError(400, 'Type the option to add.');
    if (value.length > MAX_LEN) throw new MasterError(400, 'That is longer than ' + MAX_LEN + ' characters.');
    /* Several of these can be ticked at once and are saved in one cell with commas between them. */
    if (d.multi && value.indexOf(',') !== -1) throw new MasterError(400, 'An option of this list cannot contain a comma: the ticked options are saved with commas between them.');
    const ov = this.overrides();
    const now = this.describe(d, ov);
    if (now.noAdd) throw new MasterError(400, now.noAdd);
    const clash = now.options.find((o) => norm(o.value) === norm(value));
    if (clash) throw new MasterError(409, '"' + clash.value + '" is already on the list.');

    if (d.kind === 'sheet') {
      const s = d.sheet!, { tab, cells } = this.sheetValues(d);
      const row = Math.max(s.row, cells.length ? cells[cells.length - 1].row + 1 : s.row);
      if (tab!.isComputed(row, s.col)) throw new MasterError(400, 'That column is filled in by the app, so nothing can be added to it here.');
      tab!.set(row, s.col, value);
      this.settle(d);
      return { list: d.title, value, restored: false };
    }
    /* One of the form's own entries that was taken out: it goes back where it was. */
    const back = now.removed.find((r) => norm(r.value) === norm(value));
    if (back) {
      const t = this.wb.rawTab(REMOVED_TAB);
      if (t) for (let i = t.lastRow(); i >= 2; i--) {
        if (listId(t.display(i, 1)) === d.id && norm(t.display(i, 2)) === norm(value)) t.deleteRows(i, 1);
      }
      this.settle(d);
      return { list: d.title, value: back.value, restored: true };
    }
    const t = this.tab(ADD_TAB, ADD_HEAD);
    const row = t.lastRow() + 1;
    t.set(row, 1, d.id); t.set(row, 2, value); t.set(row, 3, actor); t.set(row, 4, new Date(), STAMP);
    this.settle(d);
    return { list: d.title, value, restored: false };
  }

  /** Take one option out. Call inside commit(). */
  remove(id: unknown, raw: unknown, actor: string): { list: string; value: string } {
    const d = this.def(id);
    const ov = this.overrides();
    const now = this.describe(d, ov);
    const hit = now.options.find((o) => norm(o.value) === norm(raw));
    if (!hit) throw new MasterError(404, '"' + clean(raw) + '" is not on the list.');
    if (hit.keep) throw new MasterError(400, '"' + hit.value + '" cannot be removed. ' + hit.keep);
    if (now.options.length <= 1) throw new MasterError(400, 'A dropdown needs at least one option. Add another before removing this one.');

    if (d.kind === 'sheet') {
      const s = d.sheet!, { tab, cells } = this.sheetValues(d);
      for (const c of cells) if (c.value === hit.value && !tab!.isComputed(c.row, s.col)) tab!.set(c.row, s.col, '');
      this.settle(d);
      return { list: d.title, value: hit.value };
    }
    const n = norm(hit.value);
    const a = this.wb.rawTab(ADD_TAB);
    if (a) for (let i = a.lastRow(); i >= 2; i--) {
      if (listId(a.display(i, 1)) === d.id && norm(a.display(i, 2)) === n) a.deleteRows(i, 1);
    }
    const own = d.base.find((v) => norm(v) === n);
    const gone = ov.removed.get(d.id);
    if (own !== undefined && !(gone && gone.has(n))) {
      const t = this.tab(REMOVED_TAB, REMOVED_HEAD);
      const row = t.lastRow() + 1;
      t.set(row, 1, d.id); t.set(row, 2, own); t.set(row, 3, actor); t.set(row, 4, new Date(), STAMP);
    }
    this.settle(d);
    return { list: d.title, value: hit.value };
  }

  /** Pair a design name with a code, or (empty code) take its pair away. Call inside commit(). */
  pair(rawName: unknown, rawCode: unknown, actor: string): { name: string; code: string; was: string; addedCode: boolean } {
    const defs = this.fresh();
    let ov = this.overrides();
    const page = this.pairs(defs, ov);
    if (!page) throw new MasterError(404, 'There are no design pairs to manage.');
    const row = page.rows.find((r) => norm(r.name) === norm(rawName));
    if (!row) throw new MasterError(404, '"' + clean(rawName) + '" is not on the ' + page.namesList.title + ' list. Add it there first.');
    let code = clean(rawCode);
    if (code.length > MAX_LEN) throw new MasterError(400, 'That is longer than ' + MAX_LEN + ' characters.');
    if (norm(code) === norm(row.code)) throw new MasterError(409, code ? '"' + row.name + '" is already paired with ' + row.code + '.' : '"' + row.name + '" has no pair.');
    let addedCode = false;
    if (code && this.isSet(code)) {
      throw new MasterError(400, 'A SET is a sample slab: its number is typed on the form each time, and any design can go with any SET. It is not paired with one design.');
    }
    if (code) {
      /* One name, one code: the code fills its name in too, and it can only name one. */
      const taken = page.rows.find((r) => r.code && norm(r.code) === norm(code));
      if (taken) throw new MasterError(409, code + ' is already paired with "' + taken.name + '". Take that pair away first.');
      const known = page.codes.find((c) => norm(c) === norm(code));
      if (known) code = known;
      else {
        /* A code the forms do not offer yet: it goes on the code list as well, or the form could not show it. */
        code = this.add(page.codesList.id, code, actor).value;
        addedCode = true;
        ov = this.overrides();
      }
    }
    const n = norm(row.name);
    const t = this.tab(PAIR_TAB, PAIR_HEAD);
    for (let i = t.lastRow(); i >= 2; i--) if (norm(t.display(i, 1)) === n) t.deleteRows(i, 1);
    /* Back to what the logic's own table says: nothing needs keeping. */
    const baseKey = Object.keys(this.pairBase).find((k) => norm(k) === n);
    const base = baseKey === undefined ? '' : String(this.pairBase[baseKey]);
    if (norm(base) !== norm(code)) {
      const r = t.lastRow() + 1;
      t.set(r, 1, row.name); if (code) t.set(r, 2, code); t.set(r, 3, actor); t.set(r, 4, new Date(), STAMP);
    }
    this.rt.refresh();
    return { name: row.name, code, was: row.code, addedCode };
  }
}
