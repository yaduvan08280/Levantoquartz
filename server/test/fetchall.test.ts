/*
 * UrlFetchApp.fetchAll, as the Container Tracker's queued Telegram messages
 * call it. Needs no database and nothing outside this machine: the requests
 * go to a small HTTP server started here, in its own thread because
 * UrlFetchApp blocks the calling thread until the answer is in.
 */
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { UrlFetchApp, fetchAllVia } from '../src/gas/services.js';

const ECHO_SERVER = `
const http = require('node:http');
const { parentPort } = require('node:worker_threads');
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    res.writeHead(req.url.startsWith('/fail') ? 500 : 200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ path: req.url, method: req.method, type: req.headers['content-type'] || '', body }));
  });
});
server.listen(0, '127.0.0.1', () => parentPort.postMessage(server.address().port));
`;

let server: Worker;
let base = '';

before(async () => {
  server = new Worker(ECHO_SERVER, { eval: true });
  const port = await new Promise<number>((resolve, reject) => { server.once('message', resolve); server.once('error', reject); });
  base = 'http://127.0.0.1:' + port;
});
after(() => server.terminate());

test('fetchAll answers request objects and plain URLs in the order given', () => {
  const out = UrlFetchApp.fetchAll([
    { url: base + '/one', method: 'post', contentType: 'application/json', muteHttpExceptions: true, payload: JSON.stringify({ chat_id: '1' }) },
    base + '/two',
    { url: base + '/three', method: 'post', contentType: 'application/json', muteHttpExceptions: true, payload: JSON.stringify({ chat_id: '3' }) }
  ]);
  assert.equal(out.length, 3);
  const got = out.map((r) => JSON.parse(r.getContentText()));
  assert.deepEqual(got.map((g) => g.path), ['/one', '/two', '/three']);
  assert.deepEqual(got.map((g) => g.method), ['POST', 'GET', 'POST']);
  assert.equal(got[0].type, 'application/json');
  assert.deepEqual(JSON.parse(got[2].body), { chat_id: '3' });
  assert.equal(out[0].getResponseCode(), 200);
});

test('fetchAll follows muteHttpExceptions per request, like fetch', () => {
  const muted = UrlFetchApp.fetchAll([{ url: base + '/fail', muteHttpExceptions: true }]);
  assert.equal(muted[0].getResponseCode(), 500);
  assert.throws(() => UrlFetchApp.fetchAll([base + '/ok', base + '/fail']), /returned code 500/);
});

test('fetchAll of nothing is nothing, and a request needs a url', () => {
  assert.deepEqual(UrlFetchApp.fetchAll([]), []);
  assert.throws(() => UrlFetchApp.fetchAll([{ method: 'post' }]), /no url/);
});

test('a batch goes through the fetch it is given, one call per request', () => {
  const seen: any[] = [];
  const out = fetchAllVia((url, opts) => { seen.push([url, opts]); return seen.length; }, ['a://x', { url: 'b://y', method: 'post' }]);
  assert.deepEqual(out, [1, 2]);
  assert.deepEqual(seen, [['a://x', {}], ['b://y', { method: 'post' }]]);
});
