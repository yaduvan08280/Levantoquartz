/**
 * The store module's clockwork, run from the scheduler: messages waiting to
 * go out, indents that close after their days for returns, issues nobody
 * confirmed, invoices due, gate entries never received, the monthly audit,
 * the weekly spot check, consumption alerts, and the nightly self-check.
 */
import { autoSubmit } from './purchase.js';
import { mirrorLog } from './mirror.js';
import { refreshSheets } from './sheets.js';
import { pool } from '../db.js';
import { tx } from './core.js';
import { closeOldIndents, flagUnconfirmed } from './indents.js';
import { invoiceClock, gateClock } from './gate.js';
import { auditClock, spotClock } from './audit.js';
import { usageClock, integrityClock } from './control.js';
import { flushOutbox, storeBotEnsure } from './telegram.js';

type Log = { warn: (o: any, m: string) => void };
const last: Record<string, number> = {};
let busy = false;

async function every(name: string, ms: number, log: Log, work: () => Promise<unknown>): Promise<void> {
  if (Date.now() - (last[name] || 0) < ms) return;
  last[name] = Date.now();
  try { await work(); } catch (e: any) { log.warn({ job: 'store:' + name, err: String((e && e.message) || e) }, 'scheduled job failed'); }
}

/** Is the store module's schema there? (It is, once its migrations have run.) */
let ready: boolean | null = null;
async function installed(): Promise<boolean> {
  if (ready === null) ready = !!(await pool.query(`SELECT to_regclass('st_usage_rules') AS t`)).rows[0].t;
  return ready;
}

export async function storeTick(log: Log): Promise<void> {
  if (busy || !(await installed())) return;
  busy = true;
  try {
    storeBotEnsure(log);
    await every('outbox', 5000, log, () => flushOutbox(log));
    await every('minute', 60000, log, async () => {
      await tx(closeOldIndents);
      await tx(flagUnconfirmed);
      await tx(invoiceClock);
      await tx(gateClock);
      await tx((c) => auditClock(c));
      await tx((c) => spotClock(c));
      await tx((c) => autoSubmit(c));                 // quotations that were added and left go for approval
      await mirrorLog();                              // the log, copied onto its sheet in Raw data
      await refreshSheets();                          // the Store workbook follows what the clocks above did
    });
    await every('usage', 6 * 3600000, log, () => tx(usageClock));
    await every('nightly', 24 * 3600000, log, async () => {
      await tx(integrityClock);
      await pool.query(`DELETE FROM st_requests WHERE at < now() - interval '3 days'`);
      await pool.query(`DELETE FROM st_outbox WHERE sent_at < now() - interval '30 days'`);
    });
  } finally { busy = false; }
}
