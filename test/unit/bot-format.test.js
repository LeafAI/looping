import test from 'node:test';
import assert from 'node:assert/strict';
import { loadLooping, BOT_FILES } from './helpers.js';

const L = loadLooping(BOT_FILES);
const F = L.bot.format;
const NOW = 1_800_000_000_000;

const tab = (over = {}) => ({
  tabId: 1, label: 'chatgpt', site: 'ChatGPT', url: 'https://chatgpt.com/c/abc', hung: false,
  cfg: { ...L.sanitizeCfg({ queue: [{ id: 'a', text: 'one' }, { id: 'b', text: 'two' }], maxRounds: 10, intervalSec: 5 }) },
  run: { ...L.DEFAULT_RUN, running: true, status: 'waiting', round: 3, index: 1, sessions: 2, sessionRounds: 1, nextAt: NOW + 5000, lastTickAt: NOW - 2000, ...(over.run || {}) },
  ...Object.fromEntries(Object.entries(over).filter(([k]) => k !== 'run')),
});

test('oneLine collapses whitespace and truncates with an ellipsis', () => {
  assert.equal(F.oneLine('a \n  b\t c'), 'a b c');
  assert.equal(F.oneLine('x'.repeat(200), 10), 'xxxxxxxxx…');
  assert.equal(F.safeInline('use `code` here'), "use 'code' here");
});

test('ago formats seconds, minutes and hours', () => {
  assert.equal(F.ago(5000), '5s');
  assert.equal(F.ago(125000), '2m05s');
  assert.equal(F.ago(3_900_000), '1h05m');
  assert.equal(F.ago(-5), '0s');
});

test('statusWord reports hung only for a running tab', () => {
  assert.equal(F.statusWord(tab({ hung: true }), NOW), 'hung');
  assert.equal(F.statusWord(tab({ run: { running: false, status: 'stopped' } }), NOW), 'stopped');
  assert.equal(F.statusWord(tab({ run: { status: 'generating' } }), NOW), 'running');
  assert.equal(F.statusWord(tab({ run: { running: false, status: 'error' }, hung: true }), NOW), 'error');
  assert.equal(F.statusWord(tab({ run: { status: 'waiting' } }), NOW), 'waiting');
});

test('tabsList shows one line per tab with round, queue length and last-seen', () => {
  const out = F.tabsList([tab(), tab({ tabId: 2, label: 'gemini', site: 'Gemini', run: { running: false, status: 'stopped', round: 0 } })], NOW);
  assert.match(out, /\*\*chatgpt\*\* — ChatGPT · waiting · round 3\/10 · 2 queued · seen 2s ago/);
  assert.match(out, /\*\*gemini\*\* — Gemini · stopped · round 0\/10/);
  assert.match(out, /@chatgpt status/);
  assert.match(F.tabsList([], NOW), /No chat tabs are open/);
  assert.match(F.tabsList([tab({ cfg: L.sanitizeCfg({ queue: [{ id: 'a', text: 'x' }], maxRounds: 0 }) })], NOW), /round 3\/∞/);
});

test('statusDetail covers round, queue, next send, chat id, log and a hung warning', () => {
  const t = tab({ run: { sessionId: 'AAAAAA1', lastSessionId: 'ZZZZZZ9', message: 'about `to` run', log: [{ t: NOW, m: 'Round 3: sent #1' }] } });
  const out = F.statusDetail(t, NOW);
  assert.match(out, /Round: 3 of 10 · session #2/);
  assert.match(out, /next is #2, looping/);
  assert.match(out, /Next message in 5s/);
  assert.match(out, /Chat: `AAAAAA1` \(previous `ZZZZZZ9`\)/);
  assert.match(out, /Round 3: sent #1/);
  assert.doesNotMatch(out, /about `to`/, 'backticks in free text are neutralised');
  assert.match(F.statusDetail(tab({ hung: true }), NOW), /looks hung\*\*, try `refresh`/);
  assert.match(F.statusDetail(tab({ cfg: L.sanitizeCfg({ queue: [{ id: 'a', text: 'x' }], maxRounds: 0, cycle: false }) }), NOW), /unlimited[\s\S]*one pass/);
});

test('queueList numbers messages and marks the next one only once started', () => {
  const out = F.queueList(tab());
  assert.match(out, /1\. one/);
  assert.match(out, /2\. ▶ two/);
  const idle = F.queueList(tab({ run: { running: false, round: 0 } }));
  assert.doesNotMatch(idle, /▶/);
  assert.match(F.queueList(tab({ cfg: L.sanitizeCfg({}) })), /queue is empty/);
});

test('queueList truncates very long queues to fit one Zulip message', () => {
  const queue = Array.from({ length: 200 }, (_, i) => ({ id: `i${i}`, text: `message ${i} `.repeat(30) }));
  const out = F.queueList(tab({ cfg: L.sanitizeCfg({ queue }) }));
  assert.ok(out.length <= F.SAFE_LIMIT, String(out.length));
  assert.match(out, /… and \d+ more/);
});

test('showMessage fences the text so it cannot be rendered as markup', () => {
  const out = F.showMessage(tab({ cfg: L.sanitizeCfg({ queue: [{ id: 'a', text: 'ping @**all** ``` break' }] }) }), 1);
  assert.match(out, /^\*\*chatgpt\*\* message #1:\n`{4}\nping @\*\*all\*\* ``` break\n`{4}$/);
  assert.match(F.showMessage(tab(), 9), /no message #9 \(queue has 2\)/);
});

test('help lists every command family', () => {
  for (const word of ['tabs', 'status', 'queue', 'add', 'insert', 'edit', 'remove', 'move', 'replace', 'start', 'stop', 'refresh', 'newsession', 'set', '@label']) {
    assert.ok(F.HELP.includes(word), word);
  }
});
