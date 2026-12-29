/**
 * Background jobs. The logic registers them itself, as it did with Apps
 * Script triggers ("alertScan every 5 minutes", "telegramPoll every minute");
 * this runs whatever is registered, on time, one at a time.
 */
import { rt, wb, run, runApp, apps } from './app.js';
import { listTriggers } from './gas/services.js';
import { reportsTick } from './reports/index.js';
import { tgEnsure } from './assistant/telegram.js';
import { customTick } from './assistant/customreports.js';
import { connectTick } from './reports/connect.js';
import { refreshPaused } from './reports/pause.js';
import { storeTick } from './stock/jobs.js';
import { dispatchSheets } from './dispatch/sheets.js';

const lastRun = new Map<string, number>();
let timer: NodeJS.Timeout | null = null;
let busy = false;

async function tick(log: { warn: (o: any, m: string) => void }): Promise<void> {
  if (busy) return;
  busy = true;
  try {
    rt.cache.sweep();
    const now = Date.now();
    for (const t of listTriggers(wb)) {
      if (!(t.everyMinutes > 0)) continue;
      const due = (lastRun.get(t.id) || 0) + t.everyMinutes * 60000 - 2000;
      if (now < due || !rt.has(t.handler)) continue;
      lastRun.set(t.id, now);
      try { await run(t.handler, []); }
      catch (e: any) { log.warn({ job: t.handler, err: String((e && e.message) || e) }, 'scheduled job failed'); }
    }
    for (const app of apps) {
      if (!app.installed || !wb.tabsOf(app.id).length) continue;
      app.cache.sweep();
      for (const t of app.triggers()) {
        if (!(t.everyMinutes > 0) || !app.has(t.handler)) continue;
        const key = app.id + ':' + t.id;
        if (now < (lastRun.get(key) || 0) + t.everyMinutes * 60000 - 2000) continue;
        lastRun.set(key, now);
        try { await runApp(app, t.handler, []); }
        catch (e: any) { log.warn({ app: app.id, job: t.handler, err: String((e && e.message) || e) }, 'scheduled job failed'); }
      }
    }
  } finally { busy = false; }
  /* Telegram reports keep their own guard: a slow send must not hold up the
     jobs above, and the jobs above must not hold up an 08:30 report. */
  void reportsTick(log);
  void customTick(log);           // reports scheduled from the chatbot (assistant/customreports.ts)
  refreshPaused();                // a token changed while paused stays paused (reports/pause.ts)
  tgEnsure(log);
  void connectTick(log);          // connect once for all apps (reports/connect.ts)
  void storeTick(log);            // the store module's clockwork (stock/jobs.ts)
  void dispatchSheets().catch((e) => log.warn({ job: 'dispatchSheets', err: String((e && e.message) || e) }, 'dispatch workbook'));   // the Dispatch workbook in Raw data
}

export function startScheduler(log: { warn: (o: any, m: string) => void }): void {
  if (timer) return;
  timer = setInterval(() => { void tick(log); }, 15000);
  timer.unref();
}

export function stopScheduler(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
