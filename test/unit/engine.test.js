import test from 'node:test';
import assert from 'node:assert/strict';
import { createEnv, ENGINE_SCRIPTS, CHAT_BODY, installChatPage, settle, waitFor } from './helpers.js';

const QUEUE = [{ id: 'a', text: 'first' }, { id: 'b', text: 'second' }, { id: 'c', text: 'third' }];

async function boot(cfg = {}, { page: pageOpts, url } = {}) {
  const env = createEnv({ body: CHAT_BODY, scripts: ENGINE_SCRIPTS, url });
  const page = installChatPage(env, pageOpts);
  await env.setCfg({ queue: QUEUE, intervalSec: 5, maxRounds: 10, ...cfg });
  await waitFor(() => env.intervals.length >= 2, 'engine boot');
  return { env, page };
}

// Advance fake time and tick until `pred` holds, finishing replies as they start.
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

const logs = (env) => env.run().log.map((l) => l.m);

test('text left behind by a rejected send is retried, not mistaken for a user draft', async () => {
  const { env, page } = await boot();
  page.accept = false;
  await env.command('looping/start');
  await waitFor(() => env.run().failures >= 1, 'first failure');
  assert.doesNotMatch(env.run().message, /unsent text/);
  page.accept = true;
  env.advance(4000);
  await env.tick();
  await waitFor(() => page.userMessages().length === 1, 'retry succeeds');
  assert.deepEqual(page.userMessages(), ['first']);
});

test('Stop pressed while a send is in flight is not overwritten when the send finishes', async () => {
  const { env, page } = await boot();
  await env.command('looping/start');
  await env.command('looping/stop');
  await settle(150);
  assert.equal(env.run().running, false);
  assert.equal(env.run().status, 'stopped');
  assert.ok(page.userMessages().length <= 1);
});

test('commands issued while a tick is running are applied in order, not lost', async () => {
  const { env, page } = await boot({ maxRounds: 0 });
  await env.command('looping/start');
  await waitFor(() => page.userMessages().length === 1, 'send');
  page.finishReply();
  env.advance(10000);
  const ticking = env.tick();
  const result = await env.command('looping/newChatNow');
  await ticking;
  assert.equal(result.ok, true);
  await drive(env, page, (r) => r.sessions >= 2);
  assert.equal(page.newChats, 1);
});
