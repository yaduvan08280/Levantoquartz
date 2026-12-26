/* Container Tracker's queued Telegram messages (new tasks, deadlines,
   approvals, reminders) really go out, against a database of its own:

     DATABASE_URL=postgres://levanto:levanto@127.0.0.1:5432/levanto_test npm test

   It EMPTIES the database it is pointed at, so it refuses any whose name does
   not end in _test. Telegram is a stand-in that keeps what it is sent; it runs
   in a thread of its own because the Tracker's sends block this one. */
process.env.SCHEDULER = 'off';
process.env.LOG_LEVEL = 'error';
const TG_PORT = 8096;
process.env.TELEGRAM_API = 'http://127.0.0.1:' + TG_PORT;
process.env.FETCH_TIMEOUT_MS = '3000';
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgres://levanto:levanto@127.0.0.1:5432/levanto_test';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'levanto-tracker-test-'));

const R = '../src/';
await import(R + 'config.js');
const { pool, migrate } = await import(R + 'db.js');
if (!/_test$/.test(String((await pool.query('SELECT current_database() AS d')).rows[0].d))) {
  console.error('This test empties its database: point DATABASE_URL at one whose name ends in _test.');
  process.exit(1);
}
await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
await migrate();
const { boot, wb, commit, tracker, runApp, ensureJobs } = await import(R + 'app.js');
await boot();
const { installPauseGate, setPaused } = await import(R + 'reports/pause.js');

/* ---- a stand-in for Telegram, in its own thread ---- */
const fake = new Worker(`
  const http = require('node:http');
  const { parentPort } = require('node:worker_threads');
  let sent = [], refuse = [], delay = 0;
  http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => setTimeout(() => {
      let body = {};
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch (e) {}
      const method = String(req.url).split('/').pop();
      res.setHeader('Content-Type', 'application/json');
      if (method === 'sendMessage' && refuse.includes(String(body.chat_id))) {
        res.statusCode = 403;
        return res.end(JSON.stringify({ ok: false, error_code: 403, description: 'Forbidden: bot was blocked by the user' }));
      }
      if (method === 'sendMessage') sent.push({ chat: String(body.chat_id), text: String(body.text) });
      res.end(JSON.stringify({ ok: true, result: method === 'getUpdates' ? [] : { message_id: 1 } }));
    }, delay));
  }).listen(${TG_PORT}, () => parentPort.postMessage({ ready: true }));
  parentPort.on('message', (m) => {
    if (m.refuse) refuse = m.refuse;
    if (m.delay !== undefined) delay = m.delay;
    if (m.take) { parentPort.postMessage({ sent }); sent = []; }
  });
`, { eval: true });
await new Promise((res) => fake.once('message', res));
const taken = (): Promise<{ chat: string; text: string }[]> => new Promise((res) => { fake.once('message', (m) => res(m.sent)); fake.postMessage({ take: true }); });

/* ---- the Tracker, set up as its own first run does, with a bot ---- */
await commit(() => {
  tracker.evalIn('setup()');
  tracker.evalIn(`PropertiesService.getScriptProperties().setProperty('TG_TOKEN', '123456789:${'A'.repeat(35)}')`);
});
const queue = (chat: string | number, text: string) => commit(() => tracker.evalIn(`queueMsg_(${JSON.stringify(String(chat))}, ${JSON.stringify(text)})`));
const waiting = (): number => tracker.evalIn(`Object.keys(PropertiesService.getScriptProperties().getProperties()).filter(function (k) { return k.indexOf('NQ_') === 0; }).length`);
const flush = (): Promise<number> => commit(() => tracker.evalIn('flushQueue_()'));

const warnings: string[] = [];
const realWarn = console.warn;
console.warn = (...a: unknown[]) => { warnings.push(a.map(String).join(' ')); };

after(async () => { console.warn = realWarn; await fake.terminate(); await pool.end(); });

test('queued messages are sent, merged per chat, and the queue is left empty', async () => {
  await queue(111, 'Task one'); await queue(222, 'Task two'); await queue(111, 'Task three');
  assert.equal(waiting(), 3);
  assert.equal(await flush(), 2, 'one message per chat');
  const got = await taken();
  assert.deepEqual(got.map((m) => m.chat).sort(), ['111', '222']);
  const first = got.find((m) => m.chat === '111')!.text;
  assert.ok(first.includes('Task one') && first.includes('Task three'));
  assert.equal(waiting(), 0);
});

test('the page\'s own call and the five-minute job both send what is queued', async () => {
  await queue(333, 'From a save');
  const login: any = await runApp(tracker, 'login', ['admin', 'Admin@123']);
  assert.ok(login && login.token, 'signed in to the Tracker');
  assert.equal(await runApp(tracker, 'flushNotify', [login.token]), true);
  assert.deepEqual((await taken()).map((m) => m.chat), ['333']);
  await queue(444, 'From the clock');
  const out: any = await runApp(tracker, 'cronTick', [true]);
  assert.equal(out.sent, 1);
  assert.deepEqual((await taken()).map((m) => m.chat), ['444']);
});

test('more messages than one batch holds all go out, side by side', async () => {
  for (let i = 0; i < 60; i++) await queue(5000 + i, 'Message ' + i);
  fake.postMessage({ delay: 250 });
  const t0 = Date.now();
  assert.equal(await flush(), 60);
  const took = Date.now() - t0;
  fake.postMessage({ delay: 0 });
  assert.equal((await taken()).length, 60);
  /* One after another, 60 messages of a quarter second each would hold the app for 15 seconds. */
  assert.ok(took < 5000, 'sent in ' + took + ' ms');
});

test('a refusal by Telegram is an answer: that message is done, the others still go', async () => {
  fake.postMessage({ refuse: ['666'] });
  await queue(666, 'To someone who blocked the bot'); await queue(777, 'To someone else');
  assert.equal(await flush(), 2);
  fake.postMessage({ refuse: [] });
  assert.deepEqual((await taken()).map((m) => m.chat), ['777']);
  assert.equal(waiting(), 0, 'not kept: sending it again would be refused again');
});

test('Telegram out of reach: the message is kept and sent at the next run, and the log says so', async () => {
  await queue(888, 'Deadline in two hours');
  const real = process.env.TELEGRAM_API;
  process.env.TELEGRAM_API = 'http://127.0.0.1:9';           // nothing listens there
  warnings.length = 0;
  await flush();
  assert.equal(waiting(), 1, 'back on the queue');
  assert.ok(warnings.some((w) => /could not be sent and is kept/.test(w)), 'said in the log: ' + warnings.join(' | '));
  process.env.TELEGRAM_API = real;
  assert.equal(await flush(), 1);
  const got = await taken();
  assert.deepEqual(got.map((m) => [m.chat, m.text]), [['888', 'Deadline in two hours']]);
  assert.equal(waiting(), 0);

  /* Out of reach three runs in a row: given up, and said. */
  await queue(999, 'Never arrives');
  process.env.TELEGRAM_API = 'http://127.0.0.1:9';
  warnings.length = 0;
  await flush(); assert.equal(waiting(), 1);
  await flush(); assert.equal(waiting(), 1);
  await flush(); assert.equal(waiting(), 0);
  assert.ok(warnings.some((w) => /given up/.test(w)));
  process.env.TELEGRAM_API = real;
  assert.equal((await taken()).length, 0);
});

test('a paused bot sends nothing', async () => {
  installPauseGate();
  await setPaused('tracker', true, 'admin');
  await taken();                                             // the "paused" notice itself, if anyone was to get it
  await queue(121, 'While paused');
  await flush();
  assert.equal((await taken()).length, 0);
  assert.equal(waiting(), 0, 'held means dropped, as for every paused bot');
  await setPaused('tracker', false, 'admin');
  await taken();
  await queue(121, 'After resuming');
  await flush();
  assert.deepEqual((await taken()).map((m) => m.text), ['After resuming']);
});

test('the five-minute job is registered when the server starts, even if the Tracker\'s own setup never ran here', async () => {
  await commit(() => { for (const t of tracker.triggers()) wb.kvDelete(tracker.triggerScope, t.id); });
  assert.equal(tracker.triggers().length, 0);
  await ensureJobs();
  const jobs = tracker.triggers();
  assert.equal(jobs.filter((t: any) => t.handler === 'cronTick' && t.everyMinutes === 5).length, 1);
  await ensureJobs();
  assert.equal(tracker.triggers().filter((t: any) => t.handler === 'cronTick').length, 1, 'once');
});
