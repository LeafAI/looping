import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { runSource, settle, createChrome } from './helpers.js';

function setup(initial = {}) {
  const fake = createChrome();
  Object.assign(fake.data, initial);
  const badge = { texts: [], colors: [] };
  const handlers = { startup: [], removed: [] };
  const chrome = {
    ...fake.chrome,
    action: {
      setBadgeText: async (o) => badge.texts.push(o),
      setBadgeBackgroundColor: async (o) => badge.colors.push(o),
    },
    tabs: { onRemoved: { addListener: (fn) => handlers.removed.push(fn) } },
    runtime: {
      onStartup: { addListener: (fn) => handlers.startup.push(fn) },
      onMessage: { addListener: (fn) => (handlers.message = fn) },
    },
  };
  const context = vm.createContext({ chrome, console });
  runSource('src/background.js', context);
  const call = (msg, sender) =>
    new Promise((resolve) => {
      const async = handlers.message(msg, sender, resolve);
      if (!async) resolve('sync');
    });
  return { fake, badge, handlers, call };
}

test('whoami returns the sender tab id', async () => {
  const { call } = setup();
  assert.equal((await call({ type: 'looping/whoami' }, { tab: { id: 42 } })).tabId, 42);
  assert.equal((await call({ type: 'looping/whoami' }, {})).tabId, null);
});

test('badge message sets text and colour for the sender tab only', async () => {
  const { call, badge } = setup();
  assert.equal((await call({ type: 'looping/badge', kind: 'running' }, { tab: { id: 3 } })).ok, true);
  assert.equal(badge.texts[0].tabId, 3);
  assert.equal(badge.texts[0].text, 'ON');
  assert.equal(badge.colors[0].tabId, 3);
  await call({ type: 'looping/badge', kind: 'stopped' }, { tab: { id: 3 } });
  assert.equal(badge.texts[1].text, '');
  assert.equal(badge.colors.length, 1, 'no colour is set when the badge is cleared');
});

test('badge from a non-tab sender is ignored and unknown messages fall through', async () => {
  const { call, badge } = setup();
  assert.equal(await call({ type: 'looping/badge', kind: 'error' }, {}), 'sync');
  assert.equal(await call({ type: 'nope' }, { tab: { id: 1 } }), 'sync');
  assert.equal(await call(null, {}), 'sync');
  assert.equal(badge.texts.length, 0);
});

test("closing a tab removes only that tab's state", async () => {
  const { handlers, fake } = setup({ 'cfg:1': {}, 'run:1': {}, 'cfg:2': {}, defaults: {} });
  handlers.removed[0](1);
  await settle();
  assert.deepEqual(Object.keys(fake.data).sort(), ['cfg:2', 'defaults']);
});

test('browser startup clears stale per-tab state but keeps saved defaults', async () => {
  const { handlers, fake } = setup({ 'cfg:1': {}, 'run:2': {}, defaults: { queue: [] }, other: 1 });
  handlers.startup[0]();
  await settle();
  assert.deepEqual(Object.keys(fake.data).sort(), ['defaults', 'other']);
});
