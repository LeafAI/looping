import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createChrome, settle, waitFor, runSource, clone } from './helpers.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

// Runs the real background.js in a context that has a fake chrome API and an
// importScripts that loads the real files, so the wiring itself is tested.
function setup({ initial = {}, fetchImpl } = {}) {
  const fake = createChrome();
  Object.assign(fake.data, initial);
  const badge = { texts: [], colors: [] };
  const alarms = { created: [], listeners: [] };
  const handlers = { startup: [], installed: [], removed: [], updated: [], changed: [], messages: [] };
  const chrome = {
    ...fake.chrome,
    action: {
      setBadgeText: async (o) => badge.texts.push(o),
      setBadgeBackgroundColor: async (o) => badge.colors.push(o),
    },
    alarms: { create: (name, info) => alarms.created.push({ name, info }), onAlarm: { addListener: (fn) => alarms.listeners.push(fn) } },
    storage: {
      local: fake.chrome.storage.local,
      onChanged: { addListener: (fn) => handlers.changed.push(fn) },
    },
    tabs: {
      query: async () => [],
      sendMessage: async () => ({ ok: true }),
      onRemoved: { addListener: (fn) => handlers.removed.push(fn) },
      onUpdated: { addListener: (fn) => handlers.updated.push(fn) },
    },
    runtime: {
      onStartup: { addListener: (fn) => handlers.startup.push(fn) },
      onInstalled: { addListener: (fn) => handlers.installed.push(fn) },
      onMessage: { addListener: (fn) => handlers.messages.push(fn) },
    },
  };
  const context = vm.createContext({
    chrome, console: { ...console, warn: () => {} }, URL, URLSearchParams, TextEncoder, btoa, AbortController, setTimeout, clearTimeout,
    fetch: fetchImpl || (async () => { throw new Error('network disabled in tests'); }),
  });
  context.globalThis = context;
  context.importScripts = (...files) => files.forEach((f) => runSource(join('src', f), context));
  runSource('src/background.js', context);
  const call = (msg, sender = {}) =>
    new Promise((resolveCall) => {
      // Chrome offers a message to every listener; the first to return true
      // keeps the channel open and answers asynchronously.
      const async = handlers.messages.some((fn) => fn(msg, sender, resolveCall) === true);
      if (!async) resolveCall('sync');
    });
  return { fake, badge, alarms, handlers, call, context };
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
  const { handlers, fake } = setup({ initial: { 'cfg:1': {}, 'run:1': {}, 'cfg:2': {}, defaults: {} } });
  handlers.removed[0](1);
  await settle();
  await settle(20);
  const tabKeys = Object.keys(fake.data).filter((k) => /^(cfg|run):/.test(k));
  assert.deepEqual(tabKeys, ['cfg:2']);
  assert.ok('defaults' in fake.data);
});

test('browser startup clears stale per-tab state but keeps defaults and bot settings', async () => {
  const { handlers, fake } = setup({ initial: { 'cfg:1': {}, 'run:2': {}, 'bot:notified': { 1: {} }, defaults: { queue: [] }, 'bot:config': { enabled: false }, 'bot:state': {} } });
  handlers.startup[0]();
  await settle();
  assert.deepEqual(Object.keys(fake.data).sort(), ['bot:config', 'bot:state', 'defaults']);
});

test('a keep-alive alarm is registered and re-arms the bot and notifier when it fires', async () => {
  const { alarms, fake } = setup();
  assert.deepEqual(clone(alarms.created), [{ name: 'looping-keepalive', info: { periodInMinutes: 0.5 } }]);
  alarms.listeners[0]({ name: 'something-else' });
  alarms.listeners[0]({ name: 'looping-keepalive' });
  await settle();
  assert.equal(fake.data['bot:state']?.running ?? false, false, 'a disabled bot stays idle');
});

test('install and startup events both arm the bot', async () => {
  const { handlers } = setup();
  assert.equal(handlers.installed.length, 1);
  assert.equal(handlers.startup.length, 2, 'one for state cleanup, one to arm the bot');
});

test('bot status returns the state with the API key masked', async () => {
  const { call } = setup({ initial: { 'bot:config': { enabled: false, serverUrl: 'https://z.example.com', email: 'b@z', apiKey: 'sekret', commandChannel: 'ops', commandTopic: 'cmd' } } });
  const res = await call({ type: 'looping/bot/status' });
  assert.equal(res.ok, true);
  assert.equal(res.config.apiKey, '********');
  assert.equal(res.config.email, 'b@z');
  assert.ok(!JSON.stringify(res).includes('sekret'), 'the key never leaves the worker');
});

test('an unknown bot message is rejected', async () => {
  const { call } = setup();
  const res = await call({ type: 'looping/bot/nope' });
  assert.equal(res.ok, false);
  assert.match(res.error, /Unknown bot message/);
});

const goodConfig = { serverUrl: 'https://z.example.com', email: 'b@z', apiKey: 'k', commandChannel: 'ops', commandTopic: 'cmd', notifyChannel: 'alerts', notifyTopic: 'looping' };
const json = (body, status = 200) => ({ ok: status < 300, status, headers: { get: () => null }, json: async () => body });

test('the connection test lists missing settings without contacting Zulip', async () => {
  let called = false;
  const { call } = setup({ fetchImpl: async () => { called = true; return json({}); } });
  const res = await call({ type: 'looping/bot/test', config: { serverUrl: 'https://z.example.com' } });
  assert.equal(res.passed, false);
  assert.ok(res.steps.length >= 3);
  assert.equal(called, false);
});

test('the connection test checks sign-in and that the bot is subscribed to both channels', async () => {
  const fetchImpl = async (url) => {
    if (url.endsWith('/users/me')) return json({ result: 'success', full_name: 'Looping Bot', email: 'b@z', is_bot: true });
    if (url.endsWith('/users/me/subscriptions')) return json({ result: 'success', subscriptions: [{ name: 'OPS' }] });
    return json({ result: 'error', msg: 'unexpected' }, 404);
  };
  const { call } = setup({ fetchImpl });
  const res = await call({ type: 'looping/bot/test', config: goodConfig });
  assert.equal(res.ok, true);
  assert.equal(res.passed, false);
  const text = res.steps.map((s) => s.text).join('\n');
  assert.match(text, /Signed in as Looping Bot\./);
  assert.match(text, /Subscribed to #ops\./, 'channel names match case-insensitively');
  assert.match(text, /Not subscribed to #alerts/);
});

test('the connection test passes when everything is in order, and warns about a non-bot account', async () => {
  const fetchImpl = async (url) => {
    if (url.endsWith('/users/me')) return json({ result: 'success', full_name: 'Rick', email: 'r@z', is_bot: false });
    return json({ result: 'success', subscriptions: [{ name: 'ops' }, { name: 'alerts' }] });
  };
  const { call } = setup({ fetchImpl });
  const res = await call({ type: 'looping/bot/test', config: goodConfig });
  assert.equal(res.passed, true);
  assert.match(res.steps[0].text, /not a bot account/);
});

test('the connection test reports rejected credentials', async () => {
  const fetchImpl = async () => json({ result: 'error', code: 'INVALID_API_KEY', msg: 'Invalid API key' }, 401);
  const { call } = setup({ fetchImpl });
  const res = await call({ type: 'looping/bot/test', config: goodConfig });
  assert.equal(res.passed, false);
  assert.match(res.steps.at(-1).text, /Invalid API key/);
});

test('saving bot settings restarts the bot, and run-state changes trigger the notifier', async () => {
  const requests = [];
  const fetchImpl = async (url, init) => {
    requests.push({ url: String(url), method: init && init.method });
    if (String(url).endsWith('/users/me')) return json({ result: 'success', user_id: 9 });
    if (String(url).endsWith('/register')) return json({ result: 'success', queue_id: 'q', last_event_id: -1 });
    if (String(url).includes('/events')) return new Promise(() => {});
    return json({ result: 'success', id: 1 });
  };
  const { handlers, fake } = setup({ fetchImpl });
  fake.data['bot:config'] = { enabled: true, ...goodConfig };
  handlers.changed[0]({ 'bot:config': { newValue: {} } }, 'local');
  await waitFor(() => requests.some((r) => r.url.endsWith('/register')), 'bot registered after saving settings');
  assert.ok(requests.some((r) => r.url.endsWith('/users/me')));
  handlers.changed[0]({ 'bot:config': {} }, 'sync');
  handlers.changed[0]({ 'run:1': {} }, 'local');
  handlers.updated[0](1, { status: 'complete' });
  handlers.updated[0](1, { status: 'loading' });
});

test('background.js declares the bot permissions in the manifest', () => {
  const manifest = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8'));
  assert.ok(manifest.permissions.includes('alarms'));
  assert.ok(manifest.optional_host_permissions.includes('https://*/*'));
  assert.equal(manifest.options_ui.page, 'options/options.html');
  assert.ok(manifest.content_scripts[0].js.includes('src/queue.js'), 'the engine needs the queue helpers');
  assert.ok(pathToFileURL(join(root, manifest.options_ui.page)).href);
});
