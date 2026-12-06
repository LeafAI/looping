import test from 'node:test';
import assert from 'node:assert/strict';
import { loadLooping, plain, BOT_FILES } from './helpers.js';

const B = loadLooping(BOT_FILES).bot;
const parse = (t) => plain(B.parseCommand(t));

test('plain commands and their aliases', () => {
  for (const [input, type] of [['help', 'help'], ['?', 'help'], ['tabs', 'tabs'], ['list', 'tabs'], ['status', 'status'], ['st', 'status'], ['queue', 'queue'], ['ls', 'queue'], ['start', 'start'], ['resume', 'start'], ['stop', 'stop'], ['pause', 'stop'], ['send', 'send'], ['now', 'send'], ['newchat', 'newchat'], ['new-chat', 'newchat'], ['reset', 'reset'], ['refresh', 'refresh'], ['reload', 'refresh'], ['clear', 'clear']]) {
    const r = parse(input);
    assert.equal(r.ok, true, input);
    assert.equal(r.type, type, input);
    assert.equal(r.tab, null);
  }
});

test('commands are case-insensitive and tolerate a leading ! and a bot mention', () => {
  assert.equal(parse('STATUS').type, 'status');
  assert.equal(parse('!status').type, 'status');
  assert.equal(parse('@**Looping Bot** status').type, 'status');
  assert.equal(parse('@_**Looping Bot** queue').type, 'queue');
  assert.equal(parse('  \n status \n ').type, 'status');
});

test('an @label prefix selects the tab', () => {
  const r = parse('@work status');
  assert.deepEqual([r.type, r.tab], ['status', 'work']);
  const m = parse('@**Bot** @chatgpt-2 stop');
  assert.deepEqual([m.type, m.tab], ['stop', 'chatgpt-2']);
});

test('plain commands reject stray arguments', () => {
  assert.match(parse('stop now please').error, /takes no arguments/);
  assert.equal(parse('help me').ok, true);
});

test('add, insert, edit take their text verbatim, including newlines', () => {
  assert.deepEqual([parse('add Write the tests').type, parse('add Write the tests').text], ['add', 'Write the tests']);
  assert.equal(parse('add line one\nline two').text, 'line one\nline two');
  const ins = parse('insert 2 Review the diff');
  assert.deepEqual([ins.type, ins.position, ins.text], ['insert', 2, 'Review the diff']);
  const ed = parse('edit 3 New text here');
  assert.deepEqual([ed.type, ed.index, ed.text], ['edit', 3, 'New text here']);
  assert.equal(parse('add keeps {{session}} and `code`').text, 'keeps {{session}} and `code`');
});

test('add, insert and edit report usage errors', () => {
  assert.match(parse('add').error, /Usage: add/);
  assert.match(parse('insert').error, /Usage: insert/);
  assert.match(parse('insert x hello').error, /Position must be a number/);
  assert.match(parse('insert 2').error, /Usage: insert/);
  assert.match(parse('edit 2').error, /Usage: edit/);
  assert.match(parse('edit two hi').error, /Message number/);
});

test('remove, show and move parse numbers strictly', () => {
  assert.deepEqual([parse('remove 3').type, parse('remove 3').index], ['remove', 3]);
  assert.deepEqual([parse('rm 2').type, parse('rm 2').index], ['remove', 2]);
  assert.equal(parse('show 1').index, 1);
  const mv = parse('move 4 1');
  assert.deepEqual([mv.type, mv.from, mv.to], ['move', 4, 1]);
  for (const bad of ['remove', 'remove x', 'remove -1', 'remove 1.5', 'show', 'move 1', 'move 1 2 3', 'move a b']) {
    assert.equal(parse(bad).ok, false, bad);
  }
});

test('replace reads messages separated by --- lines', () => {
  const r = parse('replace\nfirst message\n---\nsecond\nmessage\n---\nthird');
  assert.deepEqual(r.texts, ['first message', 'second\nmessage', 'third']);
  assert.match(parse('replace').error, /Usage: replace/);
  assert.match(parse('replace\n---\n').error, /Usage: replace/);
});

test('set parses a key and value', () => {
  const r = parse('set interval 30');
  assert.deepEqual([r.type, r.key, r.value], ['set', 'interval', '30']);
  assert.equal(parse('config rounds 5').key, 'rounds');
  assert.equal(parse('set label my work').value, 'my work');
  assert.match(parse('set').error, /Usage: set/);
});

test('newsession without arguments keeps the queue', () => {
  const r = parse('newsession');
  assert.deepEqual([r.ok, r.type, r.clean, r.texts], [true, 'newsession', false, []]);
  assert.equal(parse('ns').type, 'newsession');
});

test('newsession clean can carry a replacement queue or none', () => {
  const none = parse('newsession clean');
  assert.deepEqual([none.clean, none.texts], [true, []]);
  const some = parse('newsession clean\nstep one\n---\nstep two');
  assert.deepEqual([some.clean, some.texts], [true, ['step one', 'step two']]);
  assert.equal(parse('newsession CLEAN\nonly one').texts[0], 'only one');
  assert.match(parse('newsession fresh').error, /Usage: newsession/);
  assert.equal(parse('newsession clean @work').ok, true);
});

test('use takes a label', () => {
  assert.equal(parse('use work').target, 'work');
  assert.equal(parse('use @work').target, 'work');
  assert.match(parse('use').error, /Usage: use/);
});

test('unknown and empty input produce helpful errors', () => {
  assert.match(parse('frobnicate').error, /Unknown command "frobnicate"/);
  assert.match(parse('').error, /help/);
  assert.match(parse('   ').error, /help/);
  assert.match(parse('123').error, /help/);
  assert.match(parse(null).error, /help/);
  assert.match(parse(undefined).error, /help/);
});

test('CRLF line endings are normalised', () => {
  assert.deepEqual(parse('replace\r\na\r\n---\r\nb').texts, ['a', 'b']);
});

test('snap parses with no selector, a selector, and the last-match form', () => {
  const plainSnap = parse('snap');
  assert.deepEqual([plainSnap.ok, plainSnap.type, plainSnap.selector, plainSnap.last], [true, 'snap', '', false]);
  assert.equal(parse('screenshot').type, 'snap');
  assert.equal(parse('shot').type, 'snap');
  const sel = parse('snap div.message > p:first-child');
  assert.deepEqual([sel.selector, sel.last], ['div.message > p:first-child', false]);
  const last = parse('snap last [data-message-author-role="assistant"]');
  assert.deepEqual([last.selector, last.last], ['[data-message-author-role="assistant"]', true]);
  assert.equal(parse('@work snap #prompt-textarea').tab, 'work');
  assert.equal(parse('SNAP LAST .x').last, true);
});

test('snap rejects a selector that is too long', () => {
  assert.match(parse('snap ' + 'a'.repeat(300)).error, /too long.*Usage: snap/);
});
