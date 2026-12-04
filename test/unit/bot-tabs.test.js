import test from 'node:test';
import assert from 'node:assert/strict';
import { loadLooping, BOT_FILES, plain, createChrome } from './helpers.js';

const L = loadLooping(BOT_FILES);
const B = L.bot;

test('assignLabels names tabs by site, numbering duplicates by tab id', () => {
  const out = plain(B.assignLabels([
    { tabId: 9, site: 'ChatGPT', cfgLabel: '' },
    { tabId: 3, site: 'ChatGPT', cfgLabel: '' },
    { tabId: 5, site: 'Gemini', cfgLabel: '' },
    { tabId: 7, site: 'Perplexity', cfgLabel: '' },
  ]));
  assert.deepEqual(out.map((e) => [e.tabId, e.label]), [[3, 'chatgpt'], [5, 'gemini'], [7, 'perplexity'], [9, 'chatgpt-2']]);
});

test('a user-chosen label wins and generated labels never collide with it', () => {
  const out = plain(B.assignLabels([
    { tabId: 1, site: 'ChatGPT', cfgLabel: '' },
    { tabId: 2, site: 'ChatGPT', cfgLabel: 'chatgpt' },
    { tabId: 3, site: 'ChatGPT', cfgLabel: '' },
  ]));
  const labels = out.map((e) => e.label);
  assert.equal(new Set(labels.map((l) => l.toLowerCase())).size, 3);
  assert.equal(out.find((e) => e.tabId === 2).label, 'chatgpt');
});

function setup({ tabs, stored = {}, sendMessage, now = () => 1_800_000_000_000 } = {}) {
  const fake = createChrome();
  Object.assign(fake.data, stored);
  const listeners = [];
  const chromeApi = {
    storage: fake.chrome.storage,
    tabs: {
      query: async () => tabs,
      sendMessage: sendMessage || (async () => ({ ok: true })),
      reload: async (id) => { chromeApi.tabs.reloaded = id; },
      onUpdated: { addListener: (fn) => listeners.push(fn), removeListener: (fn) => listeners.splice(listeners.indexOf(fn), 1) },
    },
  };
  return { registry: B.createTabRegistry({ chromeApi, now }), fake, chromeApi, listeners };
}

test('list returns only supported-site tabs with config, run state and labels', async () => {
  const { registry } = setup({
    tabs: [
      { id: 1, url: 'https://chatgpt.com/c/abc', title: 'a' },
      { id: 2, url: 'https://example.com/', title: 'b' },
      { id: 3, url: 'https://gemini.google.com/app' },
      { id: 4 },
    ],
    stored: { 'cfg:1': { queue: [{ id: 'q', text: 'hi' }], label: 'work' }, 'run:1': { running: true, round: 4 } },
  });
  const tabs = await registry.list();
  assert.deepEqual(plain(tabs.map((t) => [t.tabId, t.label, t.site])), [[1, 'work', 'ChatGPT'], [3, 'gemini', 'Gemini']]);
  assert.equal(tabs[0].cfg.queue.length, 1);
  assert.equal(tabs[0].run.round, 4);
  assert.equal(tabs[1].run.round, 0);
});

test('saved defaults apply to tabs that have no config of their own', async () => {
  const { registry } = setup({ tabs: [{ id: 1, url: 'https://chatgpt.com/' }], stored: { defaults: { queue: [{ id: 'd', text: 'from defaults' }] } } });
  assert.equal((await registry.list())[0].cfg.queue[0].text, 'from defaults');
});

test('a running tab is hung once its heartbeat is older than the threshold', async () => {
  const stored = { 'run:1': { running: true, lastTickAt: 1_800_000_000_000 - 200_000 }, 'run:2': { running: true, lastTickAt: 1_800_000_000_000 - 5000 }, 'run:3': { running: false, lastTickAt: 1_800_000_000_000 - 900_000 }, 'run:4': { running: true } };
  const tabs = [1, 2, 3, 4].map((id) => ({ id, url: 'https://chatgpt.com/' }));
  const { registry } = setup({ tabs, stored });
  assert.deepEqual(plain((await registry.list()).map((t) => t.hung)), [true, false, false, false]);
  registry.setHangAfter(600);
  assert.deepEqual(plain((await registry.list()).map((t) => t.hung)), [false, false, false, false]);
  registry.setHangAfter(60);
  assert.deepEqual(plain((await registry.list()).map((t) => t.hung)), [true, false, false, false]);
});

test('resolve finds a tab by label (any case) or id and explains misses', () => {
  const { registry } = setup({ tabs: [] });
  const tabs = [{ tabId: 4, label: 'work' }, { tabId: 8, label: 'gemini' }];
  assert.equal(registry.resolve(tabs, 'WORK').tab.tabId, 4);
  assert.equal(registry.resolve(tabs, '8').tab.label, 'gemini');
  assert.match(registry.resolve(tabs, 'nope').error, /No tab "nope"\. Known tabs: work, gemini/);
  assert.match(registry.resolve([], 'x').error, /No chat tabs/);
});

test('send returns the tab reply, surfaces engine refusals, and flags unreachable tabs', async () => {
  const ok = setup({ tabs: [], sendMessage: async () => ({ ok: true, n: 1 }) });
  assert.equal((await ok.registry.send(1, { type: 'x' })).n, 1);

  const refused = setup({ tabs: [], sendMessage: async () => ({ ok: false, error: 'Queue is empty' }) });
  await assert.rejects(refused.registry.send(1, {}), (e) => /Queue is empty/.test(e.message) && !e.unreachable);

  const noEngine = setup({ tabs: [], sendMessage: async () => { throw new Error('Could not establish connection. Receiving end does not exist.'); } });
  await assert.rejects(noEngine.registry.send(1, {}), (e) => e.unreachable && /not active on that tab/.test(e.message));

  const other = setup({ tabs: [], sendMessage: async () => { throw new Error('The tab was closed'); } });
  await assert.rejects(other.registry.send(1, {}), (e) => e.unreachable && /closed/.test(e.message));

  const empty = setup({ tabs: [], sendMessage: async () => undefined });
  await assert.rejects(empty.registry.send(1, {}), /did not accept/);
});

test('send times out on a tab that never answers', async () => {
  const { registry } = setup({ tabs: [], sendMessage: () => new Promise(() => {}) });
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms, ...a) => realSetTimeout(fn, ms > 1000 ? 5 : ms, ...a);
  try {
    await assert.rejects(registry.send(1, {}), (e) => e.unreachable && /did not answer in time/.test(e.message));
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
});

test('applyOffline edits the stored queue and re-aims the run pointers', async () => {
  const { registry, fake } = setup({
    tabs: [],
    stored: { 'cfg:1': { queue: [{ id: 'a', text: 'one' }, { id: 'b', text: 'two' }, { id: 'c', text: 'three' }] }, 'run:1': { running: true, index: 2, lastIndex: 1 } },
  });
  const res = await registry.applyOffline(1, { type: 'remove', index: 1 });
  assert.equal(res.queueLength, 2);
  assert.deepEqual(plain(fake.data['cfg:1'].queue).map((i) => i.text), ['two', 'three']);
  assert.equal(fake.data['run:1'].index, 1, 'still pointing at "three"');
  await assert.rejects(registry.applyOffline(1, { type: 'remove', index: 9 }), /Message number/);
});

test('reload resolves true once the tab reports it finished loading', async () => {
  const { registry, listeners, chromeApi } = setup({ tabs: [] });
  const p = registry.reload(7, 5000);
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(chromeApi.tabs.reloaded, 7);
  listeners[0](99, { status: 'complete' });
  listeners[0](7, { status: 'loading' });
  listeners[0](7, { status: 'complete' });
  assert.equal(await p, true);
  assert.equal(listeners.length, 0, 'listener is removed');
});

test('reload gives up after the timeout and reports false', async () => {
  const { registry, listeners } = setup({ tabs: [] });
  assert.equal(await registry.reload(7, 20), false);
  assert.equal(listeners.length, 0);
});

function replaceSetup({ oldTab, stored }) {
  const made = [];
  const removed = [];
  const s = setup({ tabs: [], stored });
  s.chromeApi.tabs.get = async () => oldTab;
  s.chromeApi.tabs.create = async (props) => { made.push(props); return { id: 500 }; };
  s.chromeApi.tabs.remove = async (id) => { removed.push(id); };
  return { ...s, made, removed };
}

test('replace opens a fresh tab in the same place, moves the state across and closes the old tab', async () => {
  const { registry, made, removed, fake } = replaceSetup({
    oldTab: { id: 4, url: 'https://chatgpt.com/c/abc', windowId: 2, index: 3, active: true, pinned: false },
    stored: {
      'cfg:4': { queue: [{ id: 'a', text: 'keep me' }], label: '' },
      'run:4': { running: true, round: 6, lastTickAt: 1 },
      'bot:notified': { 4: { running: true, hung: true, round: 6 }, 9: { running: false } },
    },
  });
  const id = await registry.replace(4, 'work');
  assert.equal(id, 500);
  assert.deepEqual(plain(made[0]), { url: 'https://chatgpt.com/c/abc', windowId: 2, index: 3, active: true, pinned: false });
  assert.deepEqual(removed, [4]);
  assert.equal(fake.data['cfg:500'].queue[0].text, 'keep me');
  assert.equal(fake.data['cfg:500'].label, 'work', 'the label is carried over so the user can still address it');
  assert.equal(fake.data['run:500'].round, 6);
  assert.equal(fake.data['run:500'].running, true);
  assert.ok(fake.data['run:500'].lastTickAt > 1, 'the heartbeat is refreshed so it is not instantly hung again');
  const notified = plain(fake.data['bot:notified']);
  assert.equal(notified['500'].hung, false);
  assert.equal(notified['4'], undefined, 'the old tab baseline is moved, not duplicated');
  assert.ok(notified['9'], 'other tabs are untouched');
});

test('replace keeps a label the user chose and works when there is no stored state', async () => {
  const kept = replaceSetup({ oldTab: { id: 4, url: 'https://chatgpt.com/', windowId: 1, index: 0 }, stored: { 'cfg:4': { queue: [], label: 'mine' } } });
  await kept.registry.replace(4, 'auto');
  assert.equal(kept.fake.data['cfg:500'].label, 'mine');
  const bare = replaceSetup({ oldTab: { id: 4, url: 'https://chatgpt.com/', windowId: 1, index: 0 }, stored: {} });
  assert.equal(await bare.registry.replace(4, 'x'), 500);
  assert.equal(bare.fake.data['cfg:500'], undefined);
});

test('replace refuses a tab whose URL cannot be read, and falls back to pendingUrl', async () => {
  const none = replaceSetup({ oldTab: { id: 4 }, stored: {} });
  await assert.rejects(none.registry.replace(4, 'x'), /Cannot read the URL/);
  assert.equal(none.made.length, 0, 'nothing is opened or closed');
  assert.deepEqual(none.removed, []);
  const pending = replaceSetup({ oldTab: { id: 4, pendingUrl: 'https://claude.ai/new', windowId: 1, index: 0 }, stored: {} });
  await pending.registry.replace(4, 'x');
  assert.equal(pending.made[0].url, 'https://claude.ai/new');
});

test('a timeout is flagged as hung, a missing receiver is not', async () => {
  const gone = setup({ tabs: [], sendMessage: async () => { throw new Error('Could not establish connection. Receiving end does not exist.'); } });
  await assert.rejects(gone.registry.send(1, {}), (e) => e.unreachable && !e.hung);
  const slow = setup({ tabs: [], sendMessage: () => new Promise(() => {}) });
  await assert.rejects(slow.registry.send(1, {}, { timeoutMs: 10 }), (e) => e.unreachable && e.hung);
});
