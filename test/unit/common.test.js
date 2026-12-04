import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { runSource } from './helpers.js';

function load() {
  const context = vm.createContext({ URL });
  context.globalThis = context;
  runSource('src/common.js', context);
  return context.Looping;
}

const L = load();
const plain = (v) => JSON.parse(JSON.stringify(v));

test('sanitizeCfg falls back to defaults for junk input', () => {
  for (const junk of [null, undefined, 'x', 42, []]) {
    const cfg = L.sanitizeCfg(junk);
    assert.deepEqual(plain(cfg.queue), []);
    assert.equal(cfg.intervalSec, L.DEFAULT_CFG.intervalSec);
    assert.equal(cfg.maxRounds, L.DEFAULT_CFG.maxRounds);
    assert.equal(cfg.cycle, true);
    assert.equal(cfg.autoNewChat, true);
  }
});

test('sanitizeCfg clamps numbers into their allowed range', () => {
  const cfg = L.sanitizeCfg({ intervalSec: 0, maxRounds: -5, roundsPerSession: 1e9 });
  assert.equal(cfg.intervalSec, 1);
  assert.equal(cfg.maxRounds, 0);
  assert.equal(cfg.roundsPerSession, 100000);
  assert.equal(L.sanitizeCfg({ intervalSec: '12.9' }).intervalSec, 12);
  assert.equal(L.sanitizeCfg({ intervalSec: 'abc' }).intervalSec, L.DEFAULT_CFG.intervalSec);
});

test('sanitizeCfg keeps valid queue items, drops blanks, and assigns missing ids', () => {
  const cfg = L.sanitizeCfg({
    queue: [{ id: 'keep', text: 'a' }, { text: 'no id' }, { id: 'x', text: '   ' }, null, { id: 'y', text: 5 }],
  });
  assert.equal(cfg.queue.length, 2);
  assert.deepEqual(plain(cfg.queue[0]), { id: 'keep', text: 'a' });
  assert.equal(cfg.queue[1].text, 'no id');
  assert.ok(cfg.queue[1].id);
});

test('sanitizeCfg preserves explicit false booleans and string options', () => {
  const cfg = L.sanitizeCfg({ cycle: false, autoNewChat: 0, newSessionPrompt: 'hi', extraFullPatterns: 'a\nb' });
  assert.equal(cfg.cycle, false);
  assert.equal(cfg.autoNewChat, false);
  assert.equal(cfg.newSessionPrompt, 'hi');
  assert.equal(cfg.extraFullPatterns, 'a\nb');
  assert.equal(L.sanitizeCfg({ newSessionPrompt: 7 }).newSessionPrompt, '');
});

test('sanitizeCfg does not mutate its input', () => {
  const input = { queue: [{ text: 'a' }], intervalSec: 0 };
  const snapshot = JSON.stringify(input);
  L.sanitizeCfg(input);
  assert.equal(JSON.stringify(input), snapshot);
});

test('parseQueueText splits on --- lines and trims', () => {
  assert.deepEqual(plain(L.parseQueueText('one\n---\ntwo\nlines\n  ---  \n\n---\nthree')), ['one', 'two\nlines', 'three']);
  assert.deepEqual(plain(L.parseQueueText('')), []);
  assert.deepEqual(plain(L.parseQueueText(null)), []);
  assert.deepEqual(plain(L.parseQueueText('a --- b')), ['a --- b']);
});

test('renderTemplate fills round, index, date and time', () => {
  const out = L.renderTemplate('r{{round}} i{{index}} {{date}} {{time}} {{round}}', { round: 4, index: 1 });
  assert.match(out, /^r5 i2 \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} 5$/);
  assert.equal(L.renderTemplate('plain', { round: 0 }), 'plain');
  assert.equal(L.renderTemplate('{{index}}', { round: 0 }), '1');
});

test('clampInt and uid helpers', () => {
  assert.equal(L.clampInt(5, 1, 3, 9), 3);
  assert.equal(L.clampInt(NaN, 1, 3, 9), 9);
  assert.notEqual(L.uid(), L.uid());
  assert.equal(L.cfgKey(7), 'cfg:7');
  assert.equal(L.runKey(7), 'run:7');
});

test('loading common.js twice keeps the first definitions', () => {
  const context = vm.createContext({ URL });
  context.globalThis = context;
  runSource('src/common.js', context);
  const first = context.Looping.sanitizeCfg;
  runSource('src/common.js', context);
  assert.equal(context.Looping.sanitizeCfg, first);
});

const UUID = '3f2b8c1e-9d4a-4e7b-8a61-0c5d2f7e9b13';
const UUID2 = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';

test('extractSessionId understands the supported sites\' URL shapes', () => {
  const cases = {
    [`https://chatgpt.com/c/${UUID}`]: UUID,
    [`https://chatgpt.com/g/g-p-123abc456/c/${UUID}`]: UUID,
    [`https://chatgpt.com/c/${UUID}?model=gpt-5`]: UUID,
    [`https://claude.ai/chat/${UUID}`]: UUID,
    [`https://grok.com/c/${UUID}`]: UUID,
    [`https://chat.deepseek.com/a/chat/s/${UUID}`]: UUID,
    'https://gemini.google.com/app/8f3a9c2b1d7e4f60': '8f3a9c2b1d7e4f60',
    'https://gemini.google.com/u/1/app/8f3a9c2b1d7e4f60': '8f3a9c2b1d7e4f60',
    'https://www.kimi.com/chat/19abc0de-1111-2222-3333-444455556666': '19abc0de-1111-2222-3333-444455556666',
    'https://example.com/anything/here?conversationId=conv_12345': 'conv_12345',
    [`https://example.com/room/${UUID}/view`]: UUID,
  };
  for (const [url, id] of Object.entries(cases)) assert.equal(L.extractSessionId(url), id, url);
});

test('extractSessionId returns an empty string when the URL has no chat id', () => {
  for (const url of [
    'https://chatgpt.com/',
    'https://chatgpt.com/c/new',
    'https://claude.ai/new',
    'https://gemini.google.com/app',
    'https://gemini.google.com/app/download',
    'https://example.com/chat/abc',
    'https://example.com/?x=1',
    'not a url',
    '',
    null,
  ]) {
    assert.equal(L.extractSessionId(url), '', String(url));
  }
});

test('extractSessionId takes the last UUID when several are present and decodes percent-escapes', () => {
  assert.equal(L.extractSessionId(`https://example.com/${UUID}/x/${UUID2}`), UUID2);
  assert.equal(L.extractSessionId('https://example.com/chat/abc%2Ddef123'), 'abc-def123');
  assert.equal(L.extractSessionId('https://example.com/chat/%E0%A4%A'), '');
});

test('a custom pattern replaces auto-detection: capture group, whole match, no match, bad regex', () => {
  const url = `https://example.com/w/team1/thread-99887766?x=1`;
  assert.equal(L.extractSessionId(url, '/thread-(\\d+)'), '99887766');
  assert.equal(L.extractSessionId(url, 'thread-\\d+'), 'thread-99887766');
  assert.equal(L.extractSessionId(url, '/nomatch-(\\d+)'), '');
  assert.equal(L.extractSessionId(`https://chatgpt.com/c/${UUID}`, '/nomatch/(\\d+)'), '', 'no fallback once a pattern is set');
  assert.equal(L.extractSessionId(`https://chatgpt.com/c/${UUID}`, '(unbalanced['), UUID, 'invalid regex is ignored');
  assert.equal(L.extractSessionId(url, 'x=(\\d)').length, 1);
});

test('sessionPatch: the first id seen makes session and lastSession the same', () => {
  const p = plain(L.sessionPatch({ sessionId: '', lastSessionId: '' }, 'AAA111'));
  assert.deepEqual(p, { sessionId: 'AAA111', lastSessionId: 'AAA111' });
});

test('sessionPatch: moving to another chat keeps the old one as lastSession', () => {
  const p = plain(L.sessionPatch({ sessionId: 'AAA111', lastSessionId: 'AAA111' }, 'BBB222'));
  assert.deepEqual(p, { sessionId: 'BBB222', lastSessionId: 'AAA111' });
});

test('sessionPatch: no change when the id is unchanged or the URL has no id', () => {
  assert.deepEqual(plain(L.sessionPatch({ sessionId: 'A1', lastSessionId: 'A0' }, 'A1')), {});
  assert.deepEqual(plain(L.sessionPatch({ sessionId: 'A1', lastSessionId: 'A0' }, '')), {});
  assert.deepEqual(plain(L.sessionPatch(null, '')), {});
});

test('sessionPatch: opening a new chat parks the current id as lastSession until the new id appears', () => {
  const opened = plain(L.sessionPatch({ sessionId: 'AAA111', lastSessionId: 'AAA111' }, '', { newChat: true }));
  assert.deepEqual(opened, { lastSessionId: 'AAA111', sessionId: '' });
  const assigned = plain(L.sessionPatch({ sessionId: '', lastSessionId: 'AAA111' }, 'BBB222'));
  assert.deepEqual(assigned, { sessionId: 'BBB222', lastSessionId: 'AAA111' });
  assert.deepEqual(plain(L.sessionPatch({ sessionId: 'AAA111', lastSessionId: 'Z' }, 'BBB222', { newChat: true })), { lastSessionId: 'AAA111', sessionId: 'BBB222' });
  assert.deepEqual(plain(L.sessionPatch({ sessionId: 'AAA111', lastSessionId: 'Z' }, 'AAA111', { newChat: true })), {});
});

test('sessionPatch: a new chat opened before any id was known keeps the older lastSession', () => {
  assert.deepEqual(plain(L.sessionPatch({ sessionId: '', lastSessionId: 'OLD111' }, '', { newChat: true })), { lastSessionId: 'OLD111', sessionId: '' });
});

test('renderTemplate fills {{session}} and {{lastSession}}, and blanks them when unknown', () => {
  const run = { round: 0, index: 0, sessionId: 'AAA111', lastSessionId: 'ZZZ999' };
  assert.equal(L.renderTemplate('now {{session}} before {{lastSession}} / {{session}}', run), 'now AAA111 before ZZZ999 / AAA111');
  assert.equal(L.renderTemplate('[{{session}}][{{lastSession}}]', { round: 0 }), '[][]');
});

test('sanitizeCfg trims sessionIdPattern and rejects non-strings', () => {
  assert.equal(L.sanitizeCfg({ sessionIdPattern: '  /c/(\\w+) ' }).sessionIdPattern, '/c/(\\w+)');
  assert.equal(L.sanitizeCfg({ sessionIdPattern: 5 }).sessionIdPattern, '');
  assert.equal(L.sanitizeCfg({}).sessionIdPattern, '');
});
