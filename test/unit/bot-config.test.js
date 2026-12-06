import test from 'node:test';
import assert from 'node:assert/strict';
import { loadLooping, plain, BOT_FILES } from './helpers.js';

const B = loadLooping(BOT_FILES).bot;
const good = { enabled: true, serverUrl: 'https://z.example.com/', email: 'bot@z.example.com', apiKey: 'k', commandChannel: 'ops', commandTopic: 'cmd' };

test('normalizeServerUrl enforces https and returns the origin', () => {
  assert.equal(B.normalizeServerUrl('https://z.example.com/some/path?x=1').origin, 'https://z.example.com');
  assert.equal(B.normalizeServerUrl('z.example.com').origin, 'https://z.example.com');
  assert.equal(B.normalizeServerUrl('  https://z.example.com:8443  ').origin, 'https://z.example.com:8443');
});

test('normalizeServerUrl allows http only for localhost', () => {
  assert.equal(B.normalizeServerUrl('http://localhost:9991').origin, 'http://localhost:9991');
  assert.equal(B.normalizeServerUrl('http://127.0.0.1:9991').origin, 'http://127.0.0.1:9991');
  assert.match(B.normalizeServerUrl('http://z.example.com').error, /https/);
  assert.match(B.normalizeServerUrl('ftp://z.example.com').error, /https/);
  assert.match(B.normalizeServerUrl('').error, /required/);
  assert.match(B.normalizeServerUrl(null).error, /required/);
  assert.match(B.normalizeServerUrl('http://').error, /valid/);
});

test('sanitizeBotConfig trims, clamps and normalises', () => {
  const c = plain(B.sanitizeBotConfig({ ...good, email: '  bot@z.example.com ', notifyEveryRounds: 99999, hangAfterSec: 1, allowedSenders: 'A@x.com, b@x.com;a@x.com  c@x.com' }));
  assert.equal(c.serverUrl, 'https://z.example.com');
  assert.equal(c.email, 'bot@z.example.com');
  assert.equal(c.notifyEveryRounds, 1000);
  assert.equal(c.hangAfterSec, 60);
  assert.deepEqual(c.allowedSenders, ['a@x.com', 'b@x.com', 'c@x.com']);
  assert.equal(B.sanitizeBotConfig(null).enabled, false);
  assert.equal(B.sanitizeBotConfig({ serverUrl: 'http://evil.example.com' }).serverUrl, '', 'insecure URLs are dropped');
  assert.deepEqual(plain(B.sanitizeBotConfig({ allowedSenders: ['X@Y.com', ' '] }).allowedSenders), ['x@y.com']);
});

test('validateBotConfig lists every missing piece', () => {
  assert.deepEqual(plain(B.validateBotConfig(B.sanitizeBotConfig(good))), []);
  const problems = B.validateBotConfig(B.sanitizeBotConfig({ enabled: true }));
  assert.equal(problems.length, 5);
  assert.match(B.validateBotConfig(B.sanitizeBotConfig({ ...good, notifyChannel: 'alerts' })).join(' '), /both the notification channel and topic/);
  assert.match(B.validateBotConfig(B.sanitizeBotConfig({ ...good, notifyTopic: 't' })).join(' '), /both/);
  assert.deepEqual(plain(B.validateBotConfig(B.sanitizeBotConfig({ ...good, notifyChannel: 'a', notifyTopic: 't' }))), []);
});

test('isReady needs enabled and a valid config; cursorKey tracks server, account and channel', () => {
  assert.equal(B.isReady(B.sanitizeBotConfig(good)), true);
  assert.equal(B.isReady(B.sanitizeBotConfig({ ...good, enabled: false })), false);
  assert.equal(B.isReady(B.sanitizeBotConfig({ ...good, apiKey: '' })), false);
  const a = B.cursorKey(B.sanitizeBotConfig(good));
  assert.notEqual(a, B.cursorKey(B.sanitizeBotConfig({ ...good, commandChannel: 'other' })));
  assert.notEqual(a, B.cursorKey(B.sanitizeBotConfig({ ...good, email: 'x@z.example.com' })));
  assert.equal(a, B.cursorKey(B.sanitizeBotConfig({ ...good, commandTopic: 'different topic' })), 'topic changes need no new queue');
});

test('snapshots are off unless explicitly enabled', () => {
  assert.equal(B.sanitizeBotConfig({}).allowSnapshots, false);
  assert.equal(B.sanitizeBotConfig({ allowSnapshots: true }).allowSnapshots, true);
  assert.equal(B.sanitizeBotConfig({ allowSnapshots: 'yes' }).allowSnapshots, true);
  assert.equal(B.sanitizeBotConfig({ allowSnapshots: 0 }).allowSnapshots, false);
  assert.equal(B.DEFAULT_BOT_CONFIG.allowSnapshots, false);
});
