// ============================================================
//  Mono Scripts — when a clock trigger runs next
//  ------------------------------------------------------------
//  Builder semantics follow ClockTriggerBuilder: everyMinutes(1|5|10|15|30),
//  everyHours(1|2|4|6|8|12), everyDays(n).atHour(h).nearMinute(m),
//  everyWeeks(n).onWeekDay(d).atHour(h), onMonthDay(d), at(date),
//  after(ms), atDate(y,m,d). Times are wall-clock in the trigger's zone.
//
//  One deliberate difference from Apps Script: Google may run a daily
//  trigger anywhere inside the chosen hour; Mono runs it at the minute.
// ============================================================
import { wallParts, tzOffsetMinutes } from './values.js';

const MIN = 60000, HOUR = 3600000, DAY = 86400000;
const WD = { SUNDAY: 0, MONDAY: 1, TUESDAY: 2, WEDNESDAY: 3, THURSDAY: 4, FRIDAY: 5, SATURDAY: 6 };

/** Wall-clock fields in tz -> the UTC instant. */
export function wallToUtc(y, M, d, H, m, tz) {
  const wall = Date.UTC(y, M - 1, d, H, m, 0, 0);
  let utc = wall - tzOffsetMinutes(new Date(wall), tz) * MIN;
  utc = wall - tzOffsetMinutes(new Date(utc), tz) * MIN;
  return utc;
}

/** The first run strictly after `from` (ms), or Infinity when it won't run again. */
export function nextRun(t, from, tzDefault = 'UTC') {
  const c = t.clock || {}; const tz = c.tz || tzDefault;
  const last = t.lastRun || null;
  switch (c.kind) {
    case 'after': case 'at': return last ? Infinity : (c.at > from ? c.at : from);
    case 'atDate': return last ? Infinity : Math.max(from, wallToUtc(c.date[0], c.date[1], c.date[2], c.hour || 0, c.minute || 0, tz));
    case 'minutes': {
      const step = c.every * MIN;
      const p = wallParts(new Date(from), tz);
      const minuteOfDay = p.H * 60 + p.m;
      const nextMin = Math.floor(minuteOfDay / c.every) * c.every + c.every;
      const base = wallToUtc(p.y, p.M, p.d, 0, 0, tz);
      let at = base + nextMin * MIN;
      while (at <= from) at += step;
      return at;
    }
    case 'hours': {
      const p = wallParts(new Date(from), tz);
      const minute = c.minute || 0;
      for (let k = 0; k < 48; k++) {
        const h = p.H + k;
        const dd = new Date(Date.UTC(p.y, p.M - 1, p.d) + Math.floor(h / 24) * DAY);
        const hh = ((h % 24) + 24) % 24;
        if (hh % c.every !== 0) continue;
        const at = wallToUtc(dd.getUTCFullYear(), dd.getUTCMonth() + 1, dd.getUTCDate(), hh, minute, tz);
        if (at > from) return at;
      }
      return from + c.every * HOUR;
    }
    case 'days': case 'weeks': case 'month': {
      const hour = c.hour == null ? 0 : c.hour, minute = c.minute || 0;
      const p = wallParts(new Date(from), tz);
      const startDay = Date.UTC(p.y, p.M - 1, p.d);
      const lastDay = last ? (() => { const q = wallParts(new Date(last), tz); return Date.UTC(q.y, q.M - 1, q.d); })() : null;
      for (let k = 0; k < 400; k++) {
        const day = new Date(startDay + k * DAY);
        const y = day.getUTCFullYear(), M = day.getUTCMonth() + 1, d = day.getUTCDate(), wd = day.getUTCDay();
        if (c.kind === 'weeks' && c.weekday && WD[String(c.weekday)] !== wd) continue;
        if (c.kind === 'month' && d !== c.monthday) continue;
        if (lastDay != null) {
          const gap = Math.round((day.getTime() - lastDay) / DAY);
          const every = c.kind === 'weeks' ? 7 * (c.every || 1) : c.kind === 'days' ? (c.every || 1) : 1;
          if (gap < every && gap >= 0) continue;
        }
        const at = wallToUtc(y, M, d, hour, minute, tz);
        if (at > from) return at;
      }
      return Infinity;
    }
    default: return Infinity;
  }
}

/** Triggers whose next run is due at `now`. Initialises `next` on first sight. */
export function dueTriggers(list, now, tz) {
  const out = [];
  for (const t of list) {
    if (t.event !== 'CLOCK' || t.enabled === false) continue;
    if (t.next == null) t.next = nextRun(t, Math.max(t.created || now, (t.lastRun || 0)) - 1, tz);
    if (t.next <= now) out.push(t);
  }
  return out;
}
