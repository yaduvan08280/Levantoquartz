/* Small builders for tests: tabs made in memory, no database. */
import { Tab } from '../src/store/workbook.js';
import type { Cell } from '../src/store/values.js';
import type { SourceTabs } from '../src/slabs/model.js';

export function tab(name: string, rows: Cell[][]): Tab {
  const t = new Tab(name);
  t.rows = rows.map((r) => r.slice());
  return t;
}

export const at = (day: number, hour = 10, min = 0) => new Date(2026, 11, day, hour, min, 0);

const BATCH_HEAD = ['Timestamp', 'Email', 'Slab Numbers', 'Design code ', 'Size'];
while (BATCH_HEAD.length < 24) BATCH_HEAD.push('x' + BATCH_HEAD.length);
BATCH_HEAD.push('Line ', 'Slab Number (A)', 'Slab Number (B)');

export function batchRow(slab: string, design: string, size: string, day = 1): Cell[] {
  const r: Cell[] = [at(day), 'op', '', design, size];
  while (r.length < 24) r.push('');
  r.push(slab[0], slab[0] === 'A' ? slab : '', slab[0] === 'B' ? slab : '');
  return r;
}
export const QC_HEAD = ['Slab Number', 'Timestamp', 'Email address', 'Quality', 'Material Final Grade ', 'Defect 1', 'Defect 2', 'Defect 3',
  'Defect 4', 'Defect 5', 'Defect 6', 'Defects', 'Remark', '', 'Duplicate Check'];
export const qcRow = (slab: string, grade: string, day = 2, hour = 10): Cell[] => [slab, at(day, hour), 'qc1', 'Perfect', grade];
export const DISPATCH_HEAD = ['Timestamp', 'Email address', 'Container No.', 'Slab Number', 'Dispatched Grade', 'Grade Changed', 'Q.C. Grade'];
export const dispatchRow = (slab: string, grade: string, ref: string, day = 5): Cell[] => [at(day), 'lucky', ref, slab, grade];
export const RIN_HEAD = ['Timestamp', 'Username', 'Slab Number', 'Session', 'How', 'Scanner'];
export const rinRow = (slab: string, day = 6, hour = 10): Cell[] => [at(day, hour), 'sup', slab, 'S1', 'scan', 'Scanner 1'];
export const RQC_HEAD = ['Slab Number', 'Timestamp', 'Email address', 'Quality', 'Material Final Grade', 'Defects', 'Remark', 'Round'];
export const rqcRow = (slab: string, grade: string, day = 7, hour = 10, round = 1): Cell[] => [slab, at(day, hour), 'qc1', 'Perfect', grade, '', '', round];

export function plant(parts: Partial<Record<keyof SourceTabs, Cell[][]>> = {}): SourceTabs {
  const make = (name: string, head: Cell[], rows?: Cell[][]) => (rows ? tab(name, [head, ...rows]) : null);
  return {
    batching: make('Batching Form', BATCH_HEAD, parts.batching),
    qc: make('Q.C. Final Form', QC_HEAD, parts.qc),
    dispatch: make('Dispatch Form', DISPATCH_HEAD, parts.dispatch),
    repolishIn: make('Repolish In', RIN_HEAD, parts.repolishIn),
    repolishQc: make('Repolish QC Form', RQC_HEAD, parts.repolishQc)
  };
}

/* The browser scripts in extras/ are plain <script> files; run one here and take what it exports. */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const EXTRAS = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'extras');
export function browserScript<T = any>(rel: string, globals: Record<string, unknown> = {}): T {
  const src = fs.readFileSync(path.join(EXTRAS, rel), 'utf8');
  const module = { exports: {} as any };
  const names = Object.keys(globals);
  new Function('module', 'exports', ...names, src)(module, module.exports, ...names.map((n) => globals[n]));
  return module.exports as T;
}
