import test from 'node:test';
import assert from 'node:assert/strict';
import { createEnv, ENGINE_SCRIPTS, CHAT_BODY, installChatPage, settle, waitFor } from './helpers.js';

const QUEUE = [{ id: 'a', text: 'first' }, { id: 'b', text: 'second' }, { id: 'c', text: 'third' }];

async function boot(cfg = {}, { url } = {}) {
  const env = createEnv({ body: CHAT_BODY, scripts: ENGINE_SCRIPTS, url });
  const page = installChatPage(env);
  await env.setCfg({ queue: QUEUE, intervalSec: 5, maxRounds: 0, ...cfg });
  await waitFor(() => env.intervals.length >= 2, 'engine boot');
  return { env, page };
}

async function drive(env, page, pred, { step = 1000, max = 300 } = {}) {
  for (let i = 0; i < max; i++) {
    if (pred(env.run())) return env.run();
    if (page.typing()) {
      env.advance(step);
      await env.tick();
      page.finishReply();
    }
    env.advance(step);
    await env.tick();
  }
  throw new Error(`condition not met; run=${JSON.stringify(env.run())}`);
}

const cfgOf = (env) => env.data['cfg:1'];
const op = (env, o) => env.command2('looping/queueOp', { op: o });

function withMessages(env) {
  const orig = env.command;
  env.command2 = (type, extra) =>
    new Promise((resolveCmd) => {
      const handled = env.messageListeners.some((l) => l({ type, ...extra }, {}, resolveCmd) === true);
      if (!handled) resolveCmd(undefined);
    });
  return orig;
}

test('queueOp edits the stored queue and reports the result', async () => {
  const { env } = await boot();
  withMessages(env);
  const res = await op(env, { type: 'add', text: 'fourth' });
  assert.equal(res.ok, true);
  assert.equal(res.queueLength, 4);
  assert.equal(cfgOf(env).queue[3].text, 'fourth');
  const set = await op(env, { type: 'set', key: 'interval', value: '42' });
  assert.equal(set.info.value, 42);
  assert.equal(cfgOf(env).intervalSec, 42);
});

test('queueOp refuses invalid operations without changing anything', async () => {
  const { env } = await boot();
  withMessages(env);
  const before = JSON.stringify(cfgOf(env));
  const res = await op(env, { type: 'remove', index: 99 });
  assert.equal(res.ok, false);
  assert.match(res.error, /Message number/);
  assert.equal(JSON.stringify(cfgOf(env)), before);
});

test('removing a message already sent does not skip or repeat the next one', async () => {
  const { env, page } = await boot();
  withMessages(env);
  await env.command('looping/start');
  await drive(env, page, (r) => r.round >= 2);
  assert.deepEqual(page.allSent, ['first', 'second']);
  await op(env, { type: 'remove', index: 1 });
  await drive(env, page, (r) => r.round >= 4);
  assert.deepEqual(page.allSent.slice(2, 4), ['third', 'second'], 'the queue is now second, third and carries on from third');
});

test('adding a message while running is picked up in order', async () => {
  const { env, page } = await boot({ cycle: false });
  withMessages(env);
  await env.command('looping/start');
  await drive(env, page, (r) => r.round >= 1);
  await op(env, { type: 'add', text: 'late addition' });
  await drive(env, page, (r) => !r.running);
  assert.deepEqual(page.allSent, ['first', 'second', 'third', 'late addition']);
});

test('queueOp does not interleave with a tick in progress', async () => {
  const { env, page } = await boot();
  withMessages(env);
  await env.command('looping/start');
  await waitFor(() => env.run()?.round === 1, 'first send');
  page.finishReply();
  env.advance(10000);
  const ticking = env.tick();
  const res = await op(env, { type: 'clear' });
  await ticking;
  assert.equal(res.ok, true);
  assert.deepEqual(cfgOf(env).queue, []);
});

test('newSession keeps the queue, resets the counters and opens a new chat', async () => {
  const { env, page } = await boot({ newSessionPrompt: '' });
  withMessages(env);
  await env.command('looping/start');
  await drive(env, page, (r) => r.round >= 3);
  const res = await env.command2('looping/newSession', { clean: false, texts: [] });
  assert.equal(res.ok, true);
  assert.equal(res.started, true);
  assert.equal(res.queueLength, 3);
  await drive(env, page, (r) => r.sessions >= 2 && r.round >= 1);
  assert.equal(page.newChats, 1);
  assert.equal(cfgOf(env).queue.length, 3, 'the queue is untouched');
  assert.equal(env.run().sessions, 2);
  assert.equal(page.allSent[3], 'first', 'the queue restarts from its first message');
});

test('newSession clean replaces the queue and starts again from its first message', async () => {
  const { env, page } = await boot();
  withMessages(env);
  await env.command('looping/start');
  await drive(env, page, (r) => r.round >= 2);
  const res = await env.command2('looping/newSession', { clean: true, texts: ['alpha', 'beta'] });
  assert.equal(res.ok, true);
  assert.equal(res.queueLength, 2);
  assert.deepEqual(cfgOf(env).queue.map((i) => i.text), ['alpha', 'beta']);
  await drive(env, page, (r) => r.round >= 2 && r.sessions >= 2);
  assert.equal(page.newChats, 1);
  assert.deepEqual(page.allSent.slice(2), ['alpha', 'beta']);
  assert.equal(env.run().round, 2, 'the round counter restarted');
});

test('newSession clean with no messages clears the queue, opens a chat and stays stopped', async () => {
  const { env, page } = await boot();
  withMessages(env);
  await env.command('looping/start');
  await drive(env, page, (r) => r.round >= 1);
  const res = await env.command2('looping/newSession', { clean: true, texts: [] });
  assert.equal(res.ok, true);
  assert.equal(res.started, false);
  assert.deepEqual(cfgOf(env).queue, []);
  assert.equal(env.run().running, false);
  assert.equal(page.newChats, 1);
  assert.ok(env.sent.some((m) => m.kind === 'stopped'));
});

test('newSession keeps the chat ids so {{lastSession}} survives the reset', async () => {
  const id = '11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const { env, page } = await boot({ queue: [{ id: 'a', text: 'last={{lastSession}}' }] }, { url: `https://chatgpt.com/c/${id}` });
  withMessages(env);
  await env.command('looping/start');
  await drive(env, page, (r) => r.round >= 1);
  await env.command2('looping/newSession', { clean: false, texts: [] });
  await drive(env, page, (r) => r.sessions >= 2 && r.round >= 1);
  assert.equal(page.allSent[1], `last=${id}`);
});

test('newSession rejects messages without clean, and bad messages', async () => {
  const { env } = await boot();
  withMessages(env);
  const r1 = await env.command2('looping/newSession', { clean: false, texts: ['x'] });
  assert.equal(r1.ok, false);
  assert.match(r1.error, /together with "clean"/);
  const r2 = await env.command2('looping/newSession', { clean: true, texts: ['x'.repeat(9000)] });
  assert.equal(r2.ok, false);
  assert.match(r2.error, /too long/);
  assert.equal(cfgOf(env).queue.length, 3, 'a rejected request changes nothing');
});

test('newSession works on a tab that was not running', async () => {
  const { env, page } = await boot();
  withMessages(env);
  const res = await env.command2('looping/newSession', { clean: true, texts: ['only'] });
  assert.equal(res.started, true);
  await drive(env, page, (r) => r.round >= 1 && r.sessions >= 2);
  assert.deepEqual(page.allSent, ['only']);
});

test('the engine writes a heartbeat while running, and not more often than needed', async () => {
  const { env } = await boot();
  withMessages(env);
  await env.command('looping/start');
  await waitFor(() => env.run()?.lastTickAt, 'heartbeat');
  const first = env.run().lastTickAt;
  env.advance(3000);
  await env.tick();
  assert.equal(env.run().lastTickAt, first, 'within the interval the stamp is not rewritten');
  env.advance(9000);
  await env.tick();
  assert.ok(env.run().lastTickAt > first);
});

test('stopped loops write no heartbeat', async () => {
  const { env } = await boot();
  await env.tick();
  assert.equal(env.run()?.lastTickAt ?? null, null);
});

// ---- snapshotRect: measure only, never touch the page ----

const rectMsg = (env, extra) => env.command2('looping/snapshotRect', extra);

function layout(env, boxes) {
  const { window } = env;
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1000 });
  Object.defineProperty(window, 'innerHeight', { configurable: true, value: 600 });
  window.Element.prototype.getBoundingClientRect = function () { return boxes[this.id] || { left: 0, top: 0, width: 0, height: 0 }; };
}

test('snapshotRect without a selector reports only the viewport', async () => {
  const { env } = await boot();
  withMessages(env);
  layout(env, {});
  const res = await rectMsg(env, {});
  assert.equal(res.ok, true);
  assert.deepEqual({ ...res.viewport }, { width: 1000, height: 600, dpr: 1 });
  assert.equal(res.rect, null);
});

test('snapshotRect finds the first or last match and clips it to the viewport', async () => {
  const { env } = await boot();
  withMessages(env);
  env.document.body.insertAdjacentHTML('beforeend', '<div class="m" id="m1">a</div><div class="m" id="m2">b</div>');
  layout(env, { m1: { left: 10, top: 10, width: 100, height: 50 }, m2: { left: 0, top: 550, width: 200, height: 100 } });
  const first = await rectMsg(env, { selector: '.m' });
  assert.deepEqual({ ...first.rect }, { x: 10, y: 10, width: 100, height: 50 });
  assert.equal(first.matches, 2);
  const last = await rectMsg(env, { selector: '.m', last: true });
  assert.deepEqual({ ...last.rect }, { x: 0, y: 550, width: 200, height: 50 });
  assert.equal(last.fraction, 0.5);
});

test('snapshotRect explains an off-screen element and never scrolls, focuses or clicks', async () => {
  const { env } = await boot();
  withMessages(env);
  env.document.body.insertAdjacentHTML('beforeend', '<button class="far" id="far">x</button>');
  layout(env, { far: { left: 0, top: 5000, width: 80, height: 30 } });
  const events = [];
  env.window.scrollTo = () => events.push('scrollTo');
  env.window.Element.prototype.scrollIntoView = () => events.push('scrollIntoView');
  env.window.HTMLElement.prototype.focus = () => events.push('focus');
  env.document.getElementById('far').addEventListener('click', () => events.push('click'));
  const res = await rectMsg(env, { selector: '.far' });
  assert.equal(res.ok, true);
  assert.equal(res.rect, null);
  assert.match(res.reason, /outside the visible area/);
  assert.deepEqual(events, [], 'the page was left exactly as it was');
});

test('snapshotRect rejects a missing element, an invalid selector and an over-long selector', async () => {
  const { env } = await boot();
  withMessages(env);
  layout(env, {});
  assert.match((await rectMsg(env, { selector: '.nothing-here' })).error, /No element matches/);
  assert.match((await rectMsg(env, { selector: 'div[' })).error, /not a valid CSS selector/);
  assert.match((await rectMsg(env, { selector: 'a'.repeat(500) })).error, /too long/);
});
