/**
 * Repolish, as the Dispatch form has to see it.
 *
 * The Dispatch form works its candidate list and its "Grade Changed" record
 * out from the Q.C. Final tab alone (legacy/FormsLists.gs). Two things about
 * a slab are now recorded elsewhere:
 *
 *   it is waiting in repolish        -> it must not be offered for dispatch
 *   it was graded again afterwards   -> that newer grade is its grade
 *
 * The form's two functions each call one of these at the end of their own
 * work. With no repolish records both leave everything exactly as it was.
 */
import type { SlabIndex } from './model.js';

/**
 * `order` is the candidate list, `grade` the default grade per slab ('' when
 * the grade is not one a slab is dispatched with). Returns the list without
 * the slabs waiting in repolish; `grade` is corrected in place.
 */
export function dispatchList(ix: SlabIndex, order: string[], grade: Record<string, string>, allowed: Record<string, boolean>): string[] {
  const out: string[] = [];
  for (const slab of order) {
    const s = ix.get(slab);
    if (s && s.repolish) { delete grade[slab]; continue; }
    if (s && s.gradeFrom === 'repolish') grade[slab] = allowed[s.grade] ? s.grade : '';
    out.push(slab);
  }
  return out;
}

/** `out` maps slab -> the grade Q.C. Final recorded; a later repolish grading replaces it. */
export function latestGrades(ix: SlabIndex, out: Record<string, string>): void {
  for (const slab of Object.keys(out)) {
    const s = ix.get(slab);
    if (s && s.gradeFrom === 'repolish') out[slab] = s.grade;
  }
}
