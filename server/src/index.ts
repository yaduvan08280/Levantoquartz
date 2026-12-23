import { config } from './config.js';
import { migrate, pool } from './db.js';
import { boot, wb } from './app.js';
import { buildServer } from './server.js';
import { startScheduler, stopScheduler } from './scheduler.js';
import { installLinkHooks } from './reports/bot.js';
import { installPauseGate } from './reports/pause.js';

const t0 = Date.now();
await migrate();
await boot();
installLinkHooks();                 // connecting works through the server's own bots too (reports/bot.ts)
installPauseGate();                 // paused bots send nothing (reports/pause.ts)
/* WhatsApp was tried and taken out again (Dec 2026). Its settings, a Meta
   access token among them, would otherwise sit in the database and in every
   full backup: remove whatever it left. */
{
  const left = Object.keys(wb.kvAll('whatsapp'));
  if (left.length) { for (const k of left) wb.kvDelete('whatsapp', k); await wb.flush(); }
}
const app = await buildServer();
await app.listen({ port: config.port, host: config.host });
app.log.info({ tabs: wb.tabs.length, ms: Date.now() - t0 }, 'data loaded');
if (config.scheduler) startScheduler(app.log);

let closing = false;
async function shutdown(): Promise<void> {
  if (closing) return;
  closing = true;
  stopScheduler();
  /* Requests in progress are allowed to finish (so nobody's entry is cut off
     by an update), but an open live-update stream must not hold the restart
     up: after a few seconds what is left is closed. Everything is written to
     the database before the process ends. */
  try {
    await Promise.race([app.close(), new Promise((r) => setTimeout(r, 4000))]);
    await wb.flush();
    await pool.end();
  } finally { process.exit(0); }
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
