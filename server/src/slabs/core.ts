/**
 * The slab screens' shared state: one index of every slab (model.ts), read
 * from the live tabs and rebuilt only when one of them changes.
 */
import { wb, rt } from '../app.js';
import { IndexCache, TABS, type SlabIndex } from './model.js';

const cache = new IndexCache(() => ({
  batching: wb.rawTab(TABS.batching),
  qc: wb.rawTab(TABS.qc),
  dispatch: wb.rawTab(TABS.dispatch),
  repolishIn: wb.rawTab(TABS.repolishIn),
  repolishQc: wb.rawTab(TABS.repolishQc)
}));

export function slabs(): SlabIndex { return cache.get(); }

/** Grades a slab may be dispatched with, and the full Q.C. list (from the forms' own lists). */
export function dispatchGrades(): string[] { return ((rt.global('FOPT') || {}).DISPATCH_GRADE || []).slice(); }
export function qcGrades(): string[] { return ((rt.global('FOPT') || {}).QC_GRADE || []).slice(); }
export function qcDefects(): string[] { return ((rt.global('FOPT') || {}).QC_DEFECTS || []).slice(); }

/* ------------------------------------------------------------ sessions -- */
import { Sessions } from './sessions.js';

/** The one set of scanner stations and open sessions, kept in the settings store. */
export const sessions = new Sessions({
  store: {
    get: (scope, key) => wb.kvGet(scope, key),
    set: (scope, key, value) => wb.kvSet(scope, key, value),
    del: (scope, key) => wb.kvDelete(scope, key),
    all: (scope) => wb.kvAll(scope)
  },
  slabs,
  now: () => Date.now(),
  dispatchGrades,
  /* A restore or a reload replaces the store: what is held in memory is read again. */
  epoch: () => wb.loadedAt
});
