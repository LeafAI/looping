import test from 'node:test';
import assert from 'node:assert/strict';
import { loadLooping, BOT_FILES } from './helpers.js';

const L = loadLooping(BOT_FILES);
const B = L.bot;

const mkTab = (id, label, over = {}) => ({
  tabId: id, label, site: 'ChatGPT', url: 'https://chatgpt.com/', hung: false,
  cfg: L.sanitizeCfg({ queue: [{ id: 'a', text: 'one' }, { id: 'b', text: 'two' }], intervalSec: 7 }),
  run: { ...L.DEFAULT_RUN, ...(over.run || {}) },
});

function setup({ tabs, sendImpl, def = null } = {}) {
  const sent = [];
  const reloaded = [];
  let defaultTab = def;
  const base = {
    list: async () => tabs,
    resolve: (list, ref) => {
      const want = String(ref).toLowerCase();
      const hit = list.find((t) => t.label.toLowerCase() === want || String(t.tabId) === want);
      return hit ? { tab: hit } : { error: `No tab "${ref}".` };
    },
    send: async (tabId, message) => {
      sent.push({ tabId, message });
      return sendImpl ? sendImpl(tabId, message) : { ok: true, info: { index: 3, text: 'added text', previous: 'old', from: 1, to: 2, key: 'interval', value: 7, count: 2 }, queueLength: 3, started: true };
    },
    applyOffline: async (tabId, op) => { sent.push({ tabId, offline: op }); return { info: { index: 1, text: 'x', key: 'interval', value: 3 }, queueLength: 1 }; },
    reload: async (id) => { reloaded.push(id); return true; },
    setHangAfter: () => {},
  };
  const store = { getDefaultTab: async () => defaultTab, setDefaultTab: async (l) => { defaultTab = l; } };
  const handlers = B.createHandlers({ registry: base, store, pingWaitMs: 50, wait: async () => {} });
  return { handle: (text) => handlers.handle(B.parseCommand(text)), sent, reloaded, store, getDefault: () => defaultTab };
}

test('help and tabs need no tab', async () => {
  const { handle } = setup({ tabs: [mkTab(1, 'work'), mkTab(2, 'play')] });
  assert.match(await handle('help'), /Looping bot commands/);
  assert.match(await handle('tabs'), /\*\*work\*\*[\s\S]*\*\*play\*\*/);
});

test('with no tabs open, tab commands explain why', async () => {
  const { handle } = setup({ tabs: [] });
  assert.match(await handle('status'), /No chat tabs/);
  assert.match(await handle('tabs'), /No chat tabs/);
  assert.match(await handle('queue'), /No chat tabs/);
});

test('a single tab is addressed implicitly; several require a label', async () => {
  const one = setup({ tabs: [mkTab(1, 'work')] });
  assert.match(await one.handle('queue'), /\*\*work\*\* queue \(2\)/);
  const many = setup({ tabs: [mkTab(1, 'work'), mkTab(2, 'play')] });
  assert.match(await many.handle('queue'), /Several tabs are open \(work, play\)/);
  assert.match(await many.handle('@play queue'), /\*\*play\*\* queue/);
  assert.match(await many.handle('@nope queue'), /No tab "nope"/);
});

test('status with several tabs and no label lists them instead of failing', async () => {
  const many = setup({ tabs: [mkTab(1, 'work'), mkTab(2, 'play')] });
  assert.match(await many.handle('status'), /\*\*Chat tabs\*\*/);
  assert.match(await many.handle('@work status'), /\*\*work\*\* — ChatGPT/);
});

test('use sets a default tab for later commands', async () => {
  const s = setup({ tabs: [mkTab(1, 'work'), mkTab(2, 'play')] });
  assert.match(await s.handle('use play'), /now go to \*\*play\*\*/);
  assert.equal(s.getDefault(), 'play');
  assert.match(await s.handle('queue'), /\*\*play\*\* queue/);
  assert.match(await s.handle('@work queue'), /\*\*work\*\* queue/, 'an explicit label still wins');
  assert.match(await s.handle('status'), /\*\*play\*\* — ChatGPT/);
  assert.match(await s.handle('use ghost'), /No tab "ghost"/);
});

test('a stale default that no longer exists falls back to the only tab', async () => {
  const s = setup({ tabs: [mkTab(1, 'work')], def: 'gone' });
  assert.match(await s.handle('queue'), /\*\*work\*\* queue/);
});

test('queue edits go to the tab as queueOp messages and produce a confirmation', async () => {
  const s = setup({ tabs: [mkTab(4, 'work')] });
  assert.match(await s.handle('add do the thing'), /Added to \*\*work\*\* as #3: added text \(3 queued\)/);
  assert.deepEqual(JSON.parse(JSON.stringify(s.sent[0])), { tabId: 4, message: { type: 'looping/queueOp', op: { type: 'add', text: 'do the thing' } } });
  assert.match(await s.handle('insert 1 first'), /Inserted into \*\*work\*\* at #3/);
  assert.equal(s.sent[1].message.op.position, 1);
  assert.match(await s.handle('edit 2 changed'), /Updated #3/);
  assert.match(await s.handle('remove 1'), /Removed #3 from \*\*work\*\*/);
  assert.match(await s.handle('move 1 2'), /Moved #1 to #2/);
  assert.match(await s.handle('clear'), /Cleared the queue of \*\*work\*\*/);
  assert.match(await s.handle('replace\na\n---\nb'), /Replaced the queue of \*\*work\*\* with 2 message/);
  assert.deepEqual(JSON.parse(JSON.stringify(s.sent.at(-1).message.op.texts)), ['a', 'b']);
});

test('set confirms settings and label changes', async () => {
  const s = setup({ tabs: [mkTab(4, 'work')], sendImpl: async (_t, m) => ({ ok: true, info: { key: m.op.key, value: m.op.value }, queueLength: 1 }) });
  assert.match(await s.handle('set interval 30'), /Set `interval` of \*\*work\*\* to `30`/);
  assert.match(await s.handle('set label deep'), /now called \*\*deep\*\*/);
  assert.match(await s.handle('set label'), /label cleared/);
});

test('control commands reach the tab and confirm', async () => {
  const s = setup({ tabs: [mkTab(4, 'work', { run: { round: 6 } })] });
  assert.match(await s.handle('start'), /Started \*\*work\*\* \(2 message\(s\), every 7s\)/);
  assert.match(await s.handle('stop'), /Stopped \*\*work\*\* at round 6/);
  assert.match(await s.handle('send'), /Sending the next message/);
  assert.match(await s.handle('newchat'), /Opening a new chat/);
  assert.match(await s.handle('reset'), /Counters of \*\*work\*\* reset/);
  assert.deepEqual(s.sent.map((x) => x.message.type), ['looping/start', 'looping/stop', 'looping/sendNow', 'looping/newChatNow', 'looping/reset']);
});

test('engine refusals are returned as errors for the bot to report', async () => {
  const s = setup({ tabs: [mkTab(4, 'work')], sendImpl: async () => { throw new Error('Queue is empty'); } });
  await assert.rejects(s.handle('start'), /Queue is empty/);
});

test('a queue edit on an unreachable tab is applied directly with a note', async () => {
  const s = setup({ tabs: [mkTab(4, 'work')], sendImpl: async () => { throw Object.assign(new Error('hung'), { unreachable: true }); } });
  const out = await s.handle('add something');
  assert.match(out, /Added to \*\*work\*\*/);
  assert.match(out, /did not answer, so the change was saved directly/);
  assert.deepEqual(JSON.parse(JSON.stringify(s.sent.at(-1))), { tabId: 4, offline: { type: 'add', text: 'something' } });
});

test('a queue edit rejected by the engine is not retried offline', async () => {
  const s = setup({ tabs: [mkTab(4, 'work')], sendImpl: async () => { throw new Error('Message number must be a number from 1 to 2.'); } });
  await assert.rejects(s.handle('remove 9'), /Message number/);
  assert.ok(s.sent.every((x) => !x.offline));
});

test('newsession variants produce distinct confirmations and send the right payload', async () => {
  const s = setup({ tabs: [mkTab(4, 'work')], sendImpl: async () => ({ ok: true, started: true, queueLength: 2 }) });
  assert.match(await s.handle('newsession'), /Started a new session in \*\*work\*\*, keeping its 2 queued/);
  assert.match(await s.handle('newsession clean\nx\n---\ny'), /new session in \*\*work\*\* with a clean queue of 2/);
  assert.match(await s.handle('newsession clean'), /Cleared the queue of \*\*work\*\* and opened a new chat/);
  assert.deepEqual(JSON.parse(JSON.stringify(s.sent[1].message)), { type: 'looping/newSession', clean: true, texts: ['x', 'y'] });
  const empty = setup({ tabs: [mkTab(4, 'work')], sendImpl: async () => ({ ok: true, started: false, queueLength: 0 }) });
  assert.match(await empty.handle('newsession'), /queue is empty/);
});

test('refresh reloads the tab, waits for the engine and reports the loop resumed', async () => {
  const tabs = [mkTab(4, 'work', { run: { running: true, round: 5 } })];
  const s = setup({ tabs });
  assert.match(await s.handle('refresh'), /Reloaded \*\*work\*\*\. Looping is running again at round 5/);
  assert.deepEqual(s.reloaded, [4]);
  assert.ok(s.sent.some((x) => x.message.type === 'looping/ping'));
});

test('refresh tells the user when the loop did not come back or the engine is missing', async () => {
  // The tab list is read before and after the reload: running, then stopped.
  const listings = [
    [mkTab(4, 'work', { run: { running: true, round: 5 } })],
    [mkTab(4, 'work', { run: { running: false, round: 5 } })],
  ];
  let reads = 0;
  const registry = {
    list: async () => listings[Math.min(reads++, 1)],
    resolve: (list) => ({ tab: list[0] }),
    send: async () => ({ ok: true }),
    reload: async () => true,
    setHangAfter: () => {},
  };
  const store = { getDefaultTab: async () => null, setDefaultTab: async () => {} };
  const handlers = B.createHandlers({ registry, store, pingWaitMs: 50, wait: async () => {} });
  assert.match(await handlers.handle(B.parseCommand('refresh')), /no longer running; send `start` to resume/);

  const dead = setup({ tabs: [mkTab(4, 'work')], sendImpl: async () => { throw Object.assign(new Error('gone'), { unreachable: true }); } });
  assert.match(await dead.handle('refresh'), /Looping did not start on the page/);

  const idle = setup({ tabs: [mkTab(4, 'work', { run: { running: false } })] });
  assert.equal(await idle.handle('refresh'), 'Reloaded **work**.');
});

test('show returns the full message text', async () => {
  const s = setup({ tabs: [mkTab(4, 'work')] });
  assert.match(await s.handle('show 2'), /message #2:\n`{3}\ntwo\n`{3}/);
});

test('refresh replaces a stuck tab instead of reloading it, and reports the new state', async () => {
  const listings = [
    [mkTab(4, 'work', { run: { running: true, round: 5 } })],
    [mkTab(500, 'work', { run: { running: true, round: 5 } })],
  ];
  let reads = 0;
  const calls = [];
  const registry = {
    list: async () => listings[Math.min(reads++, 1)],
    resolve: (list) => ({ tab: list[0] }),
    send: async (id, m) => {
      calls.push([id, m.type]);
      if (id === 4) throw Object.assign(new Error('no answer'), { unreachable: true, hung: true });
      return { ok: true };
    },
    reload: async () => { calls.push(['reload']); return true; },
    replace: async (id, label) => { calls.push(['replace', id, label]); return 500; },
    setHangAfter: () => {},
  };
  const handlers = B.createHandlers({ registry, store: { getDefaultTab: async () => null, setDefaultTab: async () => {} }, pingWaitMs: 50, wait: async () => {} });
  const out = await handlers.handle(B.parseCommand('refresh'));
  assert.match(out, /\*\*work\*\* was stuck, so it was replaced with a fresh tab\. Looping is running again at round 5/);
  assert.deepEqual(calls.find((c) => c[0] === 'replace'), ['replace', 4, 'work']);
  assert.ok(!calls.some((c) => c[0] === 'reload'), 'a stuck tab is not reloaded');
  assert.ok(calls.some((c) => c[0] === 500 && c[1] === 'looping/ping'), 'the new tab is probed');
});

test('a tab that answers slowly but is not stuck is reloaded, not replaced', async () => {
  const calls = [];
  const tabs = [mkTab(4, 'work', { run: { running: true, round: 2 } })];
  const registry = {
    list: async () => tabs,
    resolve: (list) => ({ tab: list[0] }),
    send: async () => ({ ok: true }),
    reload: async () => { calls.push('reload'); return true; },
    replace: async () => { calls.push('replace'); return 9; },
    setHangAfter: () => {},
  };
  const handlers = B.createHandlers({ registry, store: { getDefaultTab: async () => null, setDefaultTab: async () => {} }, pingWaitMs: 50, wait: async () => {} });
  await handlers.handle(B.parseCommand('refresh'));
  assert.deepEqual(calls, ['reload']);
});

test('a missing engine (not hung) on a refresh is reloaded, not replaced', async () => {
  const calls = [];
  const registry = {
    list: async () => [mkTab(4, 'work')],
    resolve: (list) => ({ tab: list[0] }),
    send: async () => { throw Object.assign(new Error('no engine'), { unreachable: true }); },
    reload: async () => { calls.push('reload'); return true; },
    replace: async () => { calls.push('replace'); return 9; },
    setHangAfter: () => {},
  };
  const handlers = B.createHandlers({ registry, store: { getDefaultTab: async () => null, setDefaultTab: async () => {} }, pingWaitMs: 50, wait: async () => {} });
  const out = await handlers.handle(B.parseCommand('refresh'));
  assert.deepEqual(calls, ['reload']);
  assert.match(out, /Looping did not start on the page/);
});

// ---- snapshots ----

function snapSetup({ enabled = true, shot, uploadImpl, tabs } = {}) {
  const calls = { snapshot: [], upload: [] };
  const registry = {
    list: async () => tabs || [mkTab(4, 'work')],
    resolve: (list, ref) => { const hit = list.find((t) => t.label === String(ref)); return hit ? { tab: hit } : { error: `No tab "${ref}".` }; },
    send: async () => ({ ok: true }),
    snapshot: async (id, opts) => { calls.snapshot.push([id, opts]); return shot || { bytes: new Uint8Array([1, 2, 3]), type: 'image/png', width: 800, height: 600, matches: 0 }; },
    setHangAfter: () => {},
  };
  const snapshots = {
    enabled: async () => enabled,
    upload: async (s) => { calls.upload.push(s); return uploadImpl ? uploadImpl(s) : { url: '/user_uploads/x/shot.png', filename: 'shot.png' }; },
  };
  const handlers = B.createHandlers({ registry, store: { getDefaultTab: async () => null, setDefaultTab: async () => {} }, pingWaitMs: 50, wait: async () => {}, snapshots });
  return { handle: (t) => handlers.handle(B.parseCommand(t)), calls };
}

test('snap is refused with an explanation, and nothing is captured, while snapshots are off', async () => {
  const s = snapSetup({ enabled: false });
  const out = await s.handle('snap');
  assert.match(out, /Snapshots are switched off/);
  assert.match(out, /Allow snapshots/);
  assert.deepEqual(s.calls.snapshot, [], 'the tab is not even brought to the front');
  assert.deepEqual(s.calls.upload, []);
});

test('snap is refused when no snapshot capability is wired in at all', async () => {
  const registry = { list: async () => [mkTab(4, 'work')], resolve: (l) => ({ tab: l[0] }), setHangAfter: () => {} };
  const h = B.createHandlers({ registry, store: { getDefaultTab: async () => null, setDefaultTab: async () => {} } });
  assert.match(await h.handle(B.parseCommand('snap')), /Snapshots are switched off/);
});

test('snap captures the visible area, uploads it and replies with a link and the tab state', async () => {
  const s = snapSetup();
  const out = await s.handle('snap');
  assert.deepEqual(JSON.parse(JSON.stringify(s.calls.snapshot[0][1])), { selector: '', last: false });
  assert.equal(s.calls.upload.length, 1);
  assert.match(out, /Snapshot of the visible area in \*\*work\*\* \(800×600\)\. The tab is now in front\./);
  assert.match(out, /\[shot\.png\]\(\/user_uploads\/x\/shot\.png\)/);
});

test('snap with a selector describes the element, the match and a partial capture', async () => {
  const s = snapSetup({ shot: { bytes: new Uint8Array(1), type: 'image/png', width: 300, height: 90, matches: 5, fraction: 0.4 } });
  const out = await s.handle('snap last .msg > p');
  assert.deepEqual(JSON.parse(JSON.stringify(s.calls.snapshot[0][1])), { selector: '.msg > p', last: true });
  assert.match(out, /Snapshot of `\.msg > p` \(last of 5 matches\) in \*\*work\*\* \(300×90\)/);
  assert.match(out, /Only 40% of the element is on screen\./);
});

test('snap with one match and a fully visible element has no extra remarks', async () => {
  const s = snapSetup({ shot: { bytes: new Uint8Array(1), type: 'image/png', width: 10, height: 10, matches: 1, fraction: 1 } });
  const out = await s.handle('snap #prompt-textarea');
  assert.doesNotMatch(out, /matches\)/);
  assert.doesNotMatch(out, /Only \d+%/);
});

test('snap picks the tab with @label, and reports capture and upload failures to the bot', async () => {
  const two = snapSetup({ tabs: [mkTab(4, 'work'), mkTab(5, 'play')] });
  await two.handle('@play snap');
  assert.equal(two.calls.snapshot[0][0], 5);
  assert.match(await two.handle('snap'), /Several tabs are open/);

  const failing = snapSetup({ uploadImpl: async () => { throw new Error('File is larger than the limit'); } });
  await assert.rejects(failing.handle('snap'), /larger than the limit/);
});

test('a selector with backticks cannot break out of the reply formatting', async () => {
  const s = snapSetup({ shot: { bytes: new Uint8Array(1), type: 'image/png', width: 1, height: 1, matches: 1, fraction: 1 } });
  const out = await s.handle('snap a`b`c @**all**');
  assert.doesNotMatch(out.split('\n')[0], /a`b`c/);
});
