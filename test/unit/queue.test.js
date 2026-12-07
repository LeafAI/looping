import test from 'node:test';
import assert from 'node:assert/strict';
import { loadLooping, plain } from './helpers.js';

const L = loadLooping(['src/common.js', 'src/queue.js']);
const q = (...texts) => texts.map((text, i) => ({ id: `id${i}`, text }));
const cfgOf = (queue, extra = {}) => ({ ...L.sanitizeCfg({ queue }), ...extra });
const texts = (cfg) => plain(cfg.queue).map((i) => i.text);

test('add appends by default and inserts at a position', () => {
  const base = cfgOf(q('a', 'b'));
  const end = L.applyQueueOp(base, {}, { type: 'add', text: ' c ' });
  assert.deepEqual(texts(end.cfg), ['a', 'b', 'c']);
  assert.equal(end.info.index, 3);
  const mid = L.applyQueueOp(base, {}, { type: 'add', text: 'x', position: 2 });
  assert.deepEqual(texts(mid.cfg), ['a', 'x', 'b']);
  const first = L.applyQueueOp(base, {}, { type: 'add', text: 'x', position: 1 });
  assert.deepEqual(texts(first.cfg), ['x', 'a', 'b']);
  assert.equal(L.applyQueueOp(base, {}, { type: 'add', text: 'x', position: 3 }).ok, true);
});

test('add rejects empty text, bad positions, oversize text and a full queue', () => {
  const base = cfgOf(q('a'));
  assert.match(L.applyQueueOp(base, {}, { type: 'add', text: '   ' }).error, /empty/);
  assert.match(L.applyQueueOp(base, {}, { type: 'add', text: 'x', position: 5 }).error, /Position/);
  assert.match(L.applyQueueOp(base, {}, { type: 'add', text: 'x', position: 0 }).error, /Position/);
  assert.match(L.applyQueueOp(base, {}, { type: 'add', text: 'x'.repeat(L.MAX_TEXT + 1) }).error, /too long/);
  const full = cfgOf(Array.from({ length: L.MAX_QUEUE }, (_, i) => ({ id: `i${i}`, text: `m${i}` })));
  assert.match(L.applyQueueOp(full, {}, { type: 'add', text: 'x' }).error, /full/);
});

test('remove, edit and move validate the message number', () => {
  const base = cfgOf(q('a', 'b', 'c'));
  assert.deepEqual(texts(L.applyQueueOp(base, {}, { type: 'remove', index: 2 }).cfg), ['a', 'c']);
  assert.deepEqual(texts(L.applyQueueOp(base, {}, { type: 'edit', index: 3, text: 'C!' }).cfg), ['a', 'b', 'C!']);
  assert.equal(L.applyQueueOp(base, {}, { type: 'edit', index: 3, text: 'C!' }).info.previous, 'c');
  assert.deepEqual(texts(L.applyQueueOp(base, {}, { type: 'move', from: 1, to: 3 }).cfg), ['b', 'c', 'a']);
  assert.deepEqual(texts(L.applyQueueOp(base, {}, { type: 'move', from: 3, to: 1 }).cfg), ['c', 'a', 'b']);
  for (const bad of [0, 4, 1.5, 'x', undefined]) {
    assert.equal(L.applyQueueOp(base, {}, { type: 'remove', index: bad }).ok, false, String(bad));
  }
  assert.match(L.applyQueueOp(cfgOf([]), {}, { type: 'remove', index: 1 }).error, /empty/);
  assert.equal(L.applyQueueOp(base, {}, { type: 'edit', index: 1, text: '  ' }).ok, false);
  assert.equal(L.applyQueueOp(base, {}, { type: 'move', from: 1, to: 9 }).ok, false);
  assert.equal(L.applyQueueOp(base, {}, { type: 'move', from: 9, to: 1 }).ok, false);
});

test('operations never mutate their inputs', () => {
  const base = cfgOf(q('a', 'b'));
  const snapshot = JSON.stringify(base);
  for (const op of [{ type: 'add', text: 'c' }, { type: 'remove', index: 1 }, { type: 'edit', index: 1, text: 'z' }, { type: 'move', from: 1, to: 2 }, { type: 'clear' }, { type: 'set', key: 'interval', value: '9' }]) {
    L.applyQueueOp(base, { index: 1 }, op);
  }
  assert.equal(JSON.stringify(base), snapshot);
});

test('replace and clear reset the run pointers; replace validates every message', () => {
  const base = cfgOf(q('a', 'b'));
  const run = { index: 1, lastIndex: 1 };
  const rep = L.applyQueueOp(base, run, { type: 'replace', texts: ['x', 'y', 'z'] });
  assert.deepEqual(texts(rep.cfg), ['x', 'y', 'z']);
  assert.deepEqual(plain(rep.runPatch), { index: 0, lastIndex: 0 });
  assert.equal(rep.info.count, 3);
  const clr = L.applyQueueOp(base, run, { type: 'clear' });
  assert.deepEqual(texts(clr.cfg), []);
  assert.deepEqual(plain(clr.runPatch), { index: 0, lastIndex: 0 });
  assert.equal(L.applyQueueOp(base, run, { type: 'replace', texts: ['ok', ' '] }).ok, false);
  assert.equal(L.applyQueueOp(base, run, { type: 'replace', texts: Array(L.MAX_QUEUE + 1).fill('m') }).ok, false);
  assert.deepEqual(texts(L.applyQueueOp(base, run, { type: 'replace' }).cfg), []);
});

test('removing a message before the next one keeps the pointer on the same message', () => {
  const base = cfgOf(q('a', 'b', 'c', 'd'));
  const res = L.applyQueueOp(base, { index: 2, lastIndex: 1 }, { type: 'remove', index: 1 });
  assert.deepEqual(texts(res.cfg), ['b', 'c', 'd']);
  assert.equal(res.runPatch.index, 1, 'still pointing at "c"');
  assert.equal(res.runPatch.lastIndex, 0, 'still pointing at "b"');
});

test('removing the next message makes the following one next; removing the last wraps', () => {
  const base = cfgOf(q('a', 'b', 'c'));
  assert.equal(L.applyQueueOp(base, { index: 1, lastIndex: 0 }, { type: 'remove', index: 2 }).runPatch.index, 1);
  const wrap = L.applyQueueOp(base, { index: 2, lastIndex: 1 }, { type: 'remove', index: 3 });
  assert.equal(wrap.runPatch.index, 0, 'wraps to the first message');
});

test('inserting before the pointer and moving messages keep it on the same message', () => {
  const base = cfgOf(q('a', 'b', 'c'));
  assert.equal(L.applyQueueOp(base, { index: 1, lastIndex: 0 }, { type: 'add', text: 'x', position: 1 }).runPatch.index, 2);
  assert.equal(L.applyQueueOp(base, { index: 0, lastIndex: 0 }, { type: 'move', from: 1, to: 3 }).runPatch.index, 2);
  const edited = L.applyQueueOp(base, { index: 1, lastIndex: 0 }, { type: 'edit', index: 2, text: 'B2' });
  assert.equal(edited.runPatch.index, 1, 'editing keeps the id so the pointer holds');
});

test('a run pointer past the end of the queue is wrapped safely', () => {
  const base = cfgOf(q('a', 'b'));
  const res = L.applyQueueOp(base, { index: 7, lastIndex: 9 }, { type: 'add', text: 'c' });
  assert.ok(res.runPatch.index >= 0 && res.runPatch.index < 3);
  assert.ok(res.runPatch.lastIndex >= 0 && res.runPatch.lastIndex < 3);
});

test('set validates each setting by type and range', () => {
  const base = cfgOf(q('a'));
  const set = (key, value) => L.applyQueueOp(base, {}, { type: 'set', key, value });
  assert.equal(set('interval', '30').cfg.intervalSec, 30);
  assert.equal(set('rounds', '0').cfg.maxRounds, 0);
  assert.equal(set('persession', '5').cfg.roundsPerSession, 5);
  assert.equal(set('cycle', 'off').cfg.cycle, false);
  assert.equal(set('newchat', 'YES').cfg.autoNewChat, true);
  assert.equal(set('label', 'work').cfg.label, 'work');
  assert.equal(set('label', '').cfg.label, '');
  assert.equal(set('think', 'on').cfg.thinkMode, true);
  assert.equal(set('thinkmax', 'yes').cfg.thinkMax, true);
  assert.equal(set('think', 'off').cfg.thinkMode, false);
  for (const [k, v] of [['interval', '0'], ['interval', 'abc'], ['interval', '1.5'], ['rounds', '-1'], ['cycle', 'maybe'], ['think', 'sometimes'], ['label', 'has space'], ['label', 'x'.repeat(30)], ['nope', '1']]) {
    assert.equal(set(k, v).ok, false, `${k}=${v}`);
  }
  assert.match(set('nope', '1').error, /interval/);
  assert.deepEqual(plain(set('interval', '9').runPatch), {});
});

test('unknown operations are rejected', () => {
  assert.match(L.applyQueueOp(cfgOf([]), {}, { type: 'explode' }).error, /Unknown queue operation/);
  assert.equal(L.applyQueueOp(cfgOf([]), {}, null).ok, false);
});

test('label is sanitised in the config', () => {
  assert.equal(L.sanitizeCfg({ label: ' my tab!? ' }).label, 'mytab');
  assert.equal(L.sanitizeCfg({ label: 5 }).label, '');
  assert.equal(L.sanitizeCfg({ label: 'a'.repeat(40) }).label.length, 24);
});
