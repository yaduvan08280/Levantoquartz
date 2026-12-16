import { test } from 'node:test';
import assert from 'node:assert/strict';
import { telegramAllowed, isPrivateHost, config } from '../src/config.js';
import { fetchSync, heldBack, isTelegramUrl, UrlFetchApp } from '../src/gas/services.js';

test('Telegram is allowed only on a public https address, unless set by hand', () => {
  assert.equal(telegramAllowed({ PUBLIC_URL: 'https://app.genquartz.com' }), true);
  assert.equal(telegramAllowed({ PUBLIC_URL: 'http://localhost:8090' }), false);
  assert.equal(telegramAllowed({ PUBLIC_URL: 'http://192.168.10.78:8090' }), false);
  assert.equal(telegramAllowed({ PUBLIC_URL: 'https://192.168.10.78' }), false);
  assert.equal(telegramAllowed({ PUBLIC_URL: 'https://levanto' }), false);
  assert.equal(telegramAllowed({ PUBLIC_URL: 'http://app.genquartz.com' }), false, 'plain http is never the live site');
  assert.equal(telegramAllowed({}), false);
  assert.equal(telegramAllowed({ PUBLIC_URL: 'https://app.genquartz.com', TELEGRAM: 'off' }), false);
  assert.equal(telegramAllowed({ PUBLIC_URL: 'http://localhost:8090', TELEGRAM: 'on' }), true);
  assert.ok(isPrivateHost('10.0.0.5') && isPrivateHost('172.20.1.1') && isPrivateHost('pc.local') && !isPrivateHost('172.40.1.1'));
});

test('with Telegram off, a call to it never leaves the machine and reads as "not sent"', () => {
  assert.equal(config.telegram, false, 'tests run as a local copy');
  assert.ok(isTelegramUrl('https://api.telegram.org/bot123:ABC/sendMessage'));
  assert.ok(!isTelegramUrl('https://example.com/telegram.org'));
  const before = heldBack.telegram;
  const started = Date.now();
  const r = fetchSync('https://api.telegram.org/bot123:ABC/sendMessage', { method: 'post', payload: '{}' });
  assert.ok(Date.now() - started < 200, 'answered locally, no network wait');
  assert.equal(JSON.parse(r.text!).ok, false);
  const viaApp = UrlFetchApp.fetch('https://api.telegram.org/bot123:ABC/getUpdates?timeout=0', { muteHttpExceptions: true });
  assert.equal(JSON.parse(viaApp.getContentText()).ok, false);
  assert.equal(heldBack.telegram, before + 2);
});
