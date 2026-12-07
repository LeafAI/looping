import test from 'node:test';
import assert from 'node:assert/strict';
import { createEnv, ENGINE_SCRIPTS, CHAT_BODY, installChatPage, installThinkingUi, installGrokPicker, settle, waitFor } from './helpers.js';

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

test('start sends the first queued message immediately and enters generating', async () => {
  const { env, page } = await boot();
  assert.equal((await env.command('looping/start')).ok, true);
  await waitFor(() => env.run()?.round === 1, 'first send recorded');
  assert.deepEqual(page.userMessages(), ['first']);
  const run = env.run();
  assert.equal(run.round, 1);
  assert.equal(run.status, 'generating');
  assert.equal(run.index, 1);
  assert.ok(env.sent.some((m) => m.type === 'looping/badge' && m.kind === 'running'));
});

test('start with an empty queue is rejected', async () => {
  const env = createEnv({ body: CHAT_BODY, scripts: ENGINE_SCRIPTS });
  installChatPage(env);
  await waitFor(() => env.intervals.length >= 2, 'boot');
  const res = await env.command('looping/start');
  assert.equal(res.ok, false);
  assert.match(res.error, /empty/i);
});

test('the next message waits for the reply and for the configured interval', async () => {
  const { env, page } = await boot({ intervalSec: 30 });
  await env.command('looping/start');
  await waitFor(() => page.userMessages().length === 1, 'first send');

  env.advance(20000);
  await env.tick();
  assert.equal(page.userMessages().length, 1, 'still generating');

  page.finishReply();
  env.advance(1000);
  await env.tick();
  env.advance(28000);
  await env.tick();
  assert.equal(page.userMessages().length, 1, 'idle interval not yet elapsed');
  assert.equal(env.run().status, 'waiting');

  env.advance(3000);
  await env.tick();
  await waitFor(() => page.userMessages().length === 2, 'second send');
  assert.deepEqual(page.userMessages(), ['first', 'second']);
});

test('messages go out in FIFO order and the queue cycles', async () => {
  const { env, page } = await boot({ maxRounds: 5 });
  await env.command('looping/start');
  await drive(env, page, (r) => !r.running);
  assert.deepEqual(page.userMessages(), ['first', 'second', 'third', 'first', 'second']);
  const run = env.run();
  assert.equal(run.status, 'done');
  assert.equal(run.round, 5);
  assert.match(run.message, /max rounds/i);
  assert.ok(env.sent.some((m) => m.kind === 'done'));
});

test('a non-cycling queue stops after its last message', async () => {
  const { env, page } = await boot({ cycle: false, maxRounds: 0 });
  await env.command('looping/start');
  await drive(env, page, (r) => !r.running);
  assert.deepEqual(page.userMessages(), ['first', 'second', 'third']);
  assert.equal(env.run().message, 'Queue finished');
});

test('maxRounds of 0 never stops on its own', async () => {
  const { env, page } = await boot({ maxRounds: 0 });
  await env.command('looping/start');
  await drive(env, page, (r) => r.round >= 8);
  assert.equal(env.run().running, true);
});

test('context-full notice opens a new chat, then sends the new-session prompt, then continues', async () => {
  const { env, page } = await boot({ newSessionPrompt: 'handoff {{round}}', maxRounds: 0 });
  await env.command('looping/start');
  await drive(env, page, (r) => r.round >= 1);
  page.finishReply();
  page.showNotice('You\'ve reached the maximum length for this conversation.');
  await drive(env, page, (r) => r.sessions >= 2 && r.round >= 2);
  assert.equal(page.newChats, 1);
  const sent = page.userMessages();
  assert.match(sent[0], /^handoff 2$/, 'new-session prompt goes first in the new chat');
  assert.equal(sent[1], 'second', 'queue continues where it left off');
  assert.ok(logs(env).some((m) => /context full/.test(m)));
  assert.ok(logs(env).some((m) => /new-session prompt/.test(m)));
  assert.equal(env.run().round, 2, 'the new-session prompt does not count as a round');
});

test('autoNewChat off ignores context-full notices', async () => {
  const { env, page } = await boot({ autoNewChat: false, maxRounds: 0 });
  await env.command('looping/start');
  page.showNotice('maximum length for this conversation');
  await drive(env, page, (r) => r.round >= 3);
  assert.equal(page.newChats, 0);
  assert.equal(env.run().sessions, 1);
});

test('roundsPerSession rotates the chat proactively', async () => {
  const { env, page } = await boot({ roundsPerSession: 2, maxRounds: 0 });
  await env.command('looping/start');
  await drive(env, page, (r) => r.sessions >= 2 && r.round >= 3);
  assert.ok(page.newChats >= 1);
  assert.ok(logs(env).some((m) => /reached 2 rounds in this session/.test(m)));
  assert.equal(env.run().sessionRounds, env.run().round - 2);
});

test('an unsent draft is never overwritten; the engine waits and retries', async () => {
  const { env, page } = await boot();
  env.document.getElementById('prompt-textarea').value = 'half-typed thought';
  await env.command('looping/start');
  await settle(60);
  assert.deepEqual(page.userMessages(), []);
  assert.equal(env.document.getElementById('prompt-textarea').value, 'half-typed thought');
  assert.match(env.run().message, /unsent text/);
  env.document.getElementById('prompt-textarea').value = '';
  env.advance(5000);
  await env.tick();
  await waitFor(() => page.userMessages().length === 1, 'send after draft cleared');
});

test('repeated send failures end in an error state', async () => {
  const { env, page } = await boot({}, { page: { accept: false } });
  await env.command('looping/start');
  await drive(env, page, (r) => !r.running, { step: 4000, max: 60 });
  const run = env.run();
  assert.equal(run.status, 'error');
  assert.match(run.message, /Could not send/);
  assert.ok(env.sent.some((m) => m.kind === 'error'));
});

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

test('a missing composer is reported as such', async () => {
  const env = createEnv({ body: '<p>no chat here</p>', scripts: ENGINE_SCRIPTS });
  await env.setCfg({ queue: QUEUE, intervalSec: 5 });
  await waitFor(() => env.intervals.length >= 2, 'boot');
  await env.command('looping/start');
  for (let i = 0; i < 12 && env.run().running; i++) {
    env.advance(4000);
    await env.tick();
  }
  assert.equal(env.run().status, 'error');
  assert.match(env.run().message, /input not found/);
});

test('stop ends the loop and clears the badge', async () => {
  const { env, page } = await boot();
  await env.command('looping/start');
  await waitFor(() => page.userMessages().length === 1, 'send');
  assert.equal((await env.command('looping/stop')).ok, true);
  const run = env.run();
  assert.equal(run.running, false);
  assert.equal(run.status, 'stopped');
  env.advance(60000);
  await env.tick();
  assert.equal(page.userMessages().length, 1, 'nothing is sent after stop');
  assert.ok(env.sent.some((m) => m.kind === 'stopped'));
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

test('sendNow skips the remaining wait', async () => {
  const { env, page } = await boot({ intervalSec: 3600 });
  await env.command('looping/start');
  await waitFor(() => page.userMessages().length === 1, 'send');
  page.finishReply();
  env.advance(2000);
  await env.tick();
  assert.equal(page.userMessages().length, 1);
  assert.equal((await env.command('looping/sendNow')).ok, true);
  await waitFor(() => page.userMessages().length === 2, 'forced send');
});

test('sendNow and newChatNow require a running loop', async () => {
  const { env } = await boot();
  assert.equal((await env.command('looping/sendNow')).ok, false);
  assert.equal((await env.command('looping/newChatNow')).ok, false);
});

test('newChatNow starts a fresh chat on demand', async () => {
  const { env, page } = await boot({ maxRounds: 0 });
  await env.command('looping/start');
  await waitFor(() => page.userMessages().length === 1, 'send');
  page.finishReply();
  assert.equal((await env.command('looping/newChatNow')).ok, true);
  await drive(env, page, (r) => r.sessions >= 2);
  assert.equal(page.newChats, 1);
  assert.ok(logs(env).some((m) => /requested by user/.test(m)));
});

test('reset zeroes the counters without stopping', async () => {
  const { env, page } = await boot({ maxRounds: 0 });
  await env.command('looping/start');
  await drive(env, page, (r) => r.round >= 2);
  await env.command('looping/reset');
  const run = env.run();
  assert.equal(run.round, 0);
  assert.equal(run.index, 0);
  assert.equal(run.sessions, 1);
  assert.equal(run.running, true);
});

test('ping reports the provider and tab id', async () => {
  const { env } = await boot();
  const res = await env.command('looping/ping');
  assert.deepEqual({ ok: res.ok, name: res.name, tabId: res.tabId }, { ok: true, name: 'ChatGPT', tabId: 1 });
  assert.equal(await env.command('looping/unknown'), undefined);
});

test('the status overlay appears while running and hides after stop', async () => {
  const { env, page } = await boot();
  const host = () => env.document.getElementById(env.window.Looping.adapters.OVERLAY_ID);
  assert.equal(host(), null);
  await env.command('looping/start');
  await waitFor(() => page.userMessages().length === 1, 'send');
  await env.render();
  assert.ok(host());
  assert.notEqual(host().style.display, 'none');
  await env.command('looping/stop');
  await env.render();
  assert.equal(host().style.display, 'none');
});

test('an existing running loop resumes after a page reload', async () => {
  const env = createEnv({ body: CHAT_BODY, scripts: ENGINE_SCRIPTS });
  const page = installChatPage(env);
  await env.setCfg({ queue: QUEUE, intervalSec: 5, maxRounds: 0 });
  await env.chrome.storage.local.set({ 'run:1': { running: true, status: 'waiting', round: 3, index: 1, sessions: 1, log: [] } });
  await waitFor(() => env.intervals.length >= 2, 'boot');
  await env.tick();
  env.advance(6000);
  await env.tick();
  await waitFor(() => env.run().round === 4, 'resumed send recorded');
  assert.deepEqual(page.userMessages(), ['second']);
});

test('an engine without a resolvable tab id does not start', async () => {
  const env = createEnv({ body: CHAT_BODY });
  env.chrome.runtime.sendMessage = async () => ({ tabId: null });
  env.load('src/common.js', 'src/adapters.js', 'src/content.js');
  await settle(60);
  assert.equal(env.intervals.length, 0);
});

const ID_A = '11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ID_B = '22222222-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ID_C = '33333333-cccc-4ccc-8ccc-cccccccccccc';

test('first session: {{session}} and {{lastSession}} both point to the chat in the URL', async () => {
  const { env, page } = await boot(
    { queue: [{ id: 'a', text: 'now={{session}} last={{lastSession}}' }] },
    { url: `https://chatgpt.com/c/${ID_A}` },
  );
  await env.command('looping/start');
  await waitFor(() => page.userMessages().length === 1, 'first send');
  assert.deepEqual(page.userMessages(), [`now=${ID_A} last=${ID_A}`]);
  assert.equal(env.run().sessionId, ID_A);
  assert.equal(env.run().lastSessionId, ID_A);
});

test('a new chat moves the old id to {{lastSession}}; the new id appears after its first message', async () => {
  const { env, page } = await boot(
    {
      queue: [{ id: 'a', text: 'Q now={{session}} last={{lastSession}}' }],
      newSessionPrompt: 'P now=[{{session}}] last={{lastSession}}',
      maxRounds: 0,
    },
    { url: `https://chatgpt.com/c/${ID_A}` },
  );
  await env.command('looping/start');
  await drive(env, page, (r) => r.round >= 1);
  page.finishReply();
  page.assignIdOnFirstMessage = ID_B;
  await env.command('looping/newChatNow');
  await drive(env, page, (r) => r.sessions >= 2 && r.round >= 2);

  assert.equal(page.allSent[0], `Q now=${ID_A} last=${ID_A}`);
  assert.equal(page.allSent[1], `P now=[] last=${ID_A}`, 'new chat has no id yet when its first message is built');
  assert.equal(page.allSent[2], `Q now=${ID_B} last=${ID_A}`, 'queue message sees the id the first message created');
  assert.equal(env.run().sessionId, ID_B);
  assert.equal(env.run().lastSessionId, ID_A);
  assert.ok(logs(env).some((m) => m.includes(`Session ID ${ID_B}`)));
});

test('across several rotations lastSession is always the previous chat', async () => {
  const { env, page } = await boot(
    { queue: [{ id: 'a', text: 'now={{session}} last={{lastSession}}' }], roundsPerSession: 1, maxRounds: 0 },
    { url: `https://chatgpt.com/c/${ID_A}` },
  );
  const upcoming = [ID_B, ID_C];
  env.document
    .querySelector('[data-testid="create-new-chat-button"]')
    .addEventListener('click', () => {
      page.assignIdOnFirstMessage = upcoming.shift() || null;
    });
  await env.command('looping/start');
  await drive(env, page, (r) => r.round >= 3 && r.sessionId === ID_C);
  // A fresh chat has no id until its first message is sent, so each message
  // that opens a chat sees an empty {{session}} and the previous chat as
  // {{lastSession}}.
  assert.deepEqual(page.allSent.slice(0, 3), [
    `now=${ID_A} last=${ID_A}`,
    `now= last=${ID_A}`,
    `now= last=${ID_B}`,
  ]);
  assert.equal(env.run().sessionId, ID_C);
  assert.equal(env.run().lastSessionId, ID_B);
});

test('a chat that has no id yet leaves both variables empty rather than inventing one', async () => {
  const { env, page } = await boot({ queue: [{ id: 'a', text: '[{{session}}][{{lastSession}}]' }] }, { url: 'https://chatgpt.com/' });
  await env.command('looping/start');
  await waitFor(() => page.userMessages().length === 1, 'send');
  assert.deepEqual(page.userMessages(), ['[][]']);
});

test('the user switching chats mid-loop is picked up from the URL', async () => {
  const { env, page } = await boot(
    { queue: [{ id: 'a', text: 'now={{session}} last={{lastSession}}' }], maxRounds: 0 },
    { url: `https://chatgpt.com/c/${ID_A}` },
  );
  await env.command('looping/start');
  await drive(env, page, (r) => r.round >= 1);
  env.window.history.pushState({}, '', `/c/${ID_C}`);
  await drive(env, page, (r) => r.round >= 2);
  assert.equal(page.userMessages()[1], `now=${ID_C} last=${ID_A}`);
});

test('a custom session id pattern from the settings is honoured', async () => {
  const { env, page } = await boot(
    { queue: [{ id: 'a', text: 'id={{session}}' }], sessionIdPattern: '/room-(\\w+)' },
    { url: 'https://chatgpt.com/room-XYZ789' },
  );
  await env.command('looping/start');
  await waitFor(() => page.userMessages().length === 1, 'send');
  assert.deepEqual(page.userMessages(), ['id=XYZ789']);
});

test('reset makes lastSession point at the current chat again', async () => {
  const { env, page } = await boot(
    { queue: [{ id: 'a', text: 'x' }], maxRounds: 0 },
    { url: `https://chatgpt.com/c/${ID_A}` },
  );
  await env.command('looping/start');
  await drive(env, page, (r) => r.round >= 1);
  env.window.history.pushState({}, '', `/c/${ID_B}`);
  await drive(env, page, (r) => r.sessionId === ID_B);
  assert.equal(env.run().lastSessionId, ID_A);
  await env.command('looping/reset');
  assert.equal(env.run().lastSessionId, ID_B);
});

// A ChatGPT page whose message elements do not match the adapter's message
// selectors (as happened on the real site), with the site's own "Start new
// chat" button in the context-full notice.
const UNKNOWN_DOM = `
  <main id="thread"><div class="turn">earlier question</div><div class="turn">earlier answer</div></main>
  <div id="banner" role="alert">You've reached the maximum length for this conversation, but you can keep talking by starting a new chat.
    <button id="startnew">Start new chat</button></div>
  <form><textarea id="prompt-textarea"></textarea><button type="button" data-testid="send-button">Send</button></form>`;

function installFullChat(env, { startNewWorks = true } = {}) {
  const { document, window } = env;
  const page = { clicks: [], sent: [] };
  const box = () => document.getElementById('prompt-textarea');
  document.querySelector('[data-testid="send-button"]').addEventListener('click', () => {
    page.sent.push(box().value);
    box().value = '';
    const turn = document.createElement('div');
    turn.className = 'turn';
    turn.textContent = 'sent';
    document.getElementById('thread').append(turn);
    const stop = document.createElement('button');
    stop.setAttribute('data-testid', 'stop-button');
    document.body.append(stop);
  });
  document.getElementById('startnew').addEventListener('click', () => {
    page.clicks.push('startnew');
    if (!startNewWorks) return;
    window.history.pushState({}, '', '/');
    document.getElementById('thread').replaceChildren();
    document.getElementById('banner')?.remove();
  });
  page.finishReply = () => document.querySelector('[data-testid="stop-button"]')?.remove();
  return page;
}

async function driveFull(env, page, pred, max = 80) {
  for (let i = 0; i < max; i++) {
    if (pred(env.run())) return env.run();
    if (document_has_stop(env)) {
      env.advance(1000);
      await env.tick();
      page.finishReply();
    }
    env.advance(1000);
    await env.tick();
  }
  throw new Error(`condition not met; run=${JSON.stringify(env.run())}`);
}
const document_has_stop = (env) => env.document.querySelector('[data-testid="stop-button"]') !== null;

test('a full chat whose messages the selectors cannot see is NOT mistaken for an empty chat: the Start new chat button is clicked', async () => {
  const env = createEnv({ body: UNKNOWN_DOM, scripts: ENGINE_SCRIPTS, url: 'https://chatgpt.com/c/11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa' });
  const page = installFullChat(env);
  await env.setCfg({ queue: [{ id: 'a', text: 'next question' }], intervalSec: 5, maxRounds: 0, newSessionPrompt: 'handoff' });
  await waitFor(() => env.intervals.length >= 2, 'boot');
  await env.command('looping/start');
  await driveFull(env, page, (r) => r.sessions >= 2 && page.sent.length >= 2);
  assert.deepEqual(page.clicks, ['startnew'], 'the notice\'s own button is clicked exactly once');
  assert.equal(page.sent[0], 'handoff', 'the handoff is the first message of the new chat');
  assert.equal(page.sent[1], 'next question');
  assert.ok(!env.run().log.some((l) => /already on an empty chat/.test(l.m)), 'no false "empty chat" shortcut');
  assert.equal(env.window.location.pathname, '/');
});

test('while the context-full notice is still showing, the new chat is not declared ready', async () => {
  const env = createEnv({ body: UNKNOWN_DOM, scripts: ENGINE_SCRIPTS, url: 'https://chatgpt.com/c/11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa' });
  const page = installFullChat(env, { startNewWorks: false });
  await env.setCfg({ queue: [{ id: 'a', text: 'next question' }], intervalSec: 5, maxRounds: 0, newSessionPrompt: 'handoff' });
  await waitFor(() => env.intervals.length >= 2, 'boot');
  await env.command('looping/start');
  await driveFull(env, page, (r) => !r.running, 60);
  assert.equal(env.run().status, 'error');
  assert.match(env.run().message, /Could not open a new chat/);
  assert.deepEqual(page.sent, [], 'nothing is sent into the full chat');
});

test('a new chat that is ready but immediately full again is retried a few times, then reported', async () => {
  const env = createEnv({ body: CHAT_BODY, scripts: ENGINE_SCRIPTS });
  const page = installChatPage(env);
  await env.setCfg({ queue: [{ id: 'a', text: 'q' }], intervalSec: 5, maxRounds: 0, newSessionPrompt: 'handoff' });
  // The notice vanishes (so the chat looks ready) and the page then refuses
  // every message with a fresh notice, as a site that keeps rejecting us would.
  page.accept = false;
  const notice = () => {
    env.document.getElementById('notice')?.remove();
    page.showNotice('You\'ve reached the maximum length for this conversation.');
  };
  env.document.querySelector('[data-testid="send-button"]').addEventListener('click', () => setTimeout(notice, 0));
  await waitFor(() => env.intervals.length >= 2, 'boot');
  notice();
  await env.command('looping/start');
  await drive(env, page, (r) => !r.running, 400);
  const run = env.run();
  assert.equal(run.status, 'error');
  assert.ok(run.sessions <= 6, `bounded (sessions=${run.sessions})`);
  assert.equal(page.userMessages().length, 0, 'nothing was accepted by the page');
});

// The structure of the live ChatGPT page when the context window is full: one
// <aside role="status"> region contains the sidebar (with its own "New chat"
// link) AND the notice with its "New chat" button, and no message element
// matches the adapter's selectors.
const LIVE_DOM = `
  <aside role="status" aria-live="polite">
    <nav id="sidebar"><a id="sidebarnew" href="/c/6b113968-2084-83ee-9615-991d95738c50" aria-label="New chat">New chat</a>
      <a href="/c/other">Images</a><a href="/c/other2">Library</a></nav>
    <section id="thread-area">
      <div id="thread"><div class="turn">earlier</div></div>
      <div id="notice"><h3>Context window full</h3>
        <div>Start a new chat with an automatic summary of this conversation, or upgrade to continue here with more context available in every chat.</div>
        <button id="noticenew" type="button">New chat</button><button type="button">Get Business</button></div>
    </section>
  </aside>
  <form><textarea id="prompt-textarea"></textarea><button type="button" data-testid="send-button">Send</button></form>`;

function installLiveChat(env) {
  const { document, window } = env;
  const page = { clicks: [], sent: [] };
  const box = () => document.getElementById('prompt-textarea');
  const clear = () => { document.getElementById('notice')?.remove(); document.getElementById('thread').replaceChildren(); };
  document.getElementById('sidebarnew').addEventListener('click', (e) => { e.preventDefault(); page.clicks.push('sidebar'); window.history.pushState({}, '', '/'); clear(); });
  document.getElementById('noticenew')?.addEventListener('click', () => { page.clicks.push('notice'); window.history.pushState({}, '', '/'); clear(); });
  document.querySelector('[data-testid="send-button"]').addEventListener('click', () => {
    page.sent.push(box().value); box().value = '';
    const stop = document.createElement('button'); stop.setAttribute('data-testid', 'stop-button'); document.body.append(stop);
  });
  page.finishReply = () => document.querySelector('[data-testid="stop-button"]')?.remove();
  return page;
}

test('the notice\'s button is chosen even when the sidebar sits in the same status region, and the first message goes to the NEW chat', async () => {
  const env = createEnv({ body: LIVE_DOM, scripts: ENGINE_SCRIPTS, url: 'https://chatgpt.com/c/6b125bdf-b0a4-83ec-aab3-029e94c72a83' });
  const page = installLiveChat(env);
  await env.setCfg({ queue: [{ id: 'a', text: 'queued question' }], intervalSec: 5, maxRounds: 0, newSessionPrompt: 'handoff' });
  await waitFor(() => env.intervals.length >= 2, 'boot');
  await env.command('looping/start');
  await driveFull(env, page, () => page.sent.length >= 2);
  assert.deepEqual(page.clicks, ['notice'], 'only the notice button is used, never the sidebar link');
  assert.equal(env.window.location.pathname, '/', 'the page really moved to a new chat before anything was sent');
  assert.equal(page.sent[0], 'handoff', 'the first message goes into the new chat');
  assert.ok(env.run().log.some((l) => /Clicked the new-chat button/.test(l.m)));
  assert.ok(!env.run().log.some((l) => /already on an empty chat/.test(l.m)));
});

test('"Context window full" wording is recognised as a full chat', async () => {
  const env = createEnv({ body: LIVE_DOM, scripts: ENGINE_SCRIPTS });
  env.load('src/common.js', 'src/adapters.js');
  const A = env.window.Looping.adapters;
  const p = A.current();
  assert.match(A.detectFull(p, '', p.composer()), /Context window full/);
});

test('when only the sidebar link exists (no notice button), it is used as the fallback', async () => {
  const env = createEnv({ body: LIVE_DOM.replace(/<button id="noticenew"[^>]*>New chat<\/button>/, ''), scripts: ENGINE_SCRIPTS, url: 'https://chatgpt.com/c/6b125bdf-b0a4-83ec-aab3-029e94c72a83' });
  const page = installLiveChat(env);
  await env.setCfg({ queue: [{ id: 'a', text: 'queued question' }], intervalSec: 5, maxRounds: 0 });
  await waitFor(() => env.intervals.length >= 2, 'boot');
  await env.command('looping/start');
  await driveFull(env, page, () => page.sent.length >= 1);
  assert.deepEqual(page.clicks, ['sidebar']);
  assert.equal(page.sent[0], 'queued question');
});

// ---- Text the engine typed but the page never sent, found again later ----

async function bootPreamble({ prefill, lastSessionId = '6b13704f-24d8-83ee-a8a3-651d4cf1f4d8' }) {
  const env = createEnv({ body: CHAT_BODY, scripts: ENGINE_SCRIPTS, url: 'https://chatgpt.com/' });
  const page = installChatPage(env);
  const prompt = 'forked from previous session {{lastSession}} continue the work';
  await env.setCfg({ queue: [{ id: 'a', text: 'queued question' }], intervalSec: 5, maxRounds: 0, newSessionPrompt: prompt });
  await env.chrome.storage.local.set({
    'run:1': { running: true, status: 'waiting', round: 3, index: 0, sessions: 4, sessionRounds: 0, preambleDue: true, sessionId: '', lastSessionId, log: [] },
  });
  if (prefill !== undefined) env.document.getElementById('prompt-textarea').value = prefill;
  await waitFor(() => env.intervals.length >= 2, 'boot');
  return { env, page, prompt };
}

test('leftover engine text is recognised across a content-script reload (rendered with empty ids)', async () => {
  // What the engine typed before the reload: the preamble rendered while the new chat had no id yet.
  const typed = 'forked from previous session  continue the work';
  const { env, page } = await bootPreamble({ prefill: typed });
  for (let i = 0; i < 6; i++) { env.advance(6000); await env.tick(); }
  await waitFor(() => page.userMessages().length >= 1, 'preamble sent', 5000).catch(() => undefined);
  assert.equal(page.userMessages().length, 1, `the stuck text is sent instead of being treated as a user draft (run=${JSON.stringify(env.run().message)})`);
  assert.match(page.userMessages()[0], /forked from previous session/);
  assert.doesNotMatch(env.run().message, /unsent text/);
});

test('a real user draft is still never overwritten', async () => {
  const { env, page } = await bootPreamble({ prefill: 'my own half-written thought' });
  for (let i = 0; i < 6; i++) { env.advance(6000); await env.tick(); }
  assert.equal(page.userMessages().length, 0);
  assert.equal(env.document.getElementById('prompt-textarea').value, 'my own half-written thought');
  assert.match(env.run().message, /unsent text/);
});

test('leftover text whose id placeholder was rendered differently is still recognised as ours', async () => {
  const typed = 'forked from previous session 6b13704f-24d8-83ee-a8a3-651d4cf1f4d8 continue the work';
  const { env, page } = await bootPreamble({ prefill: typed });
  for (let i = 0; i < 6; i++) { env.advance(6000); await env.tick(); }
  await waitFor(() => page.userMessages().length >= 1, 'sent', 5000).catch(() => undefined);
  assert.equal(page.userMessages().length, 1);
});

// ---- The extension is reloaded while the page stays open ----

function spyConsole(env) {
  const calls = { warn: [], info: [] };
  env.window.console.warn = (...a) => calls.warn.push(a.map(String).join(' '));
  env.window.console.info = (...a) => calls.info.push(a.map(String).join(' '));
  return calls;
}

async function running() {
  const { env, page } = await boot({ maxRounds: 0 });
  const calls = spyConsole(env);
  await env.command('looping/start');
  await waitFor(() => env.run()?.round === 1, 'first send');
  return { env, page, calls };
}

test('after the extension is reloaded the orphaned script retires quietly instead of failing every second', async () => {
  const { env, calls } = await running();
  env.invalidate();
  for (let i = 0; i < 6; i++) {
    env.advance(1000);
    await env.tick().catch(() => undefined);
    await env.render().catch(() => undefined);
  }
  assert.deepEqual(calls.warn, [], `no repeated "tick failed" warnings: ${calls.warn.join(' | ')}`);
  assert.equal(calls.info.length, 1, 'one note that this script retired');
  assert.match(calls.info[0], /retired/);
});

test('a retired script removes its status pill and stops reacting to commands', async () => {
  const { env } = await running();
  await env.render();
  const host = () => env.document.getElementById(env.window.Looping.adapters.OVERLAY_ID);
  assert.ok(host(), 'the pill was showing');
  env.invalidate();
  env.advance(1000);
  await env.tick().catch(() => undefined);
  assert.equal(host(), null, 'a pill that no longer works is removed from the page');
  assert.equal(env.window.Looping.engineStarted, false, 'a replacement script may start');
  assert.equal(await env.command('looping/ping'), undefined, 'the command listener was detached');
});

test('retiring is idempotent and later timer calls do nothing', async () => {
  const { env, calls } = await running();
  env.invalidate();
  for (let i = 0; i < 4; i++) {
    env.advance(1000);
    await env.tick().catch(() => undefined);
  }
  const before = env.sent.length;
  for (let i = 0; i < 4; i++) {
    env.advance(1000);
    await env.tick().catch(() => undefined);
    await env.render().catch(() => undefined);
  }
  assert.equal(env.sent.length, before, 'no further messages are attempted');
  assert.equal(calls.info.length, 1);
});

test('an unrelated failure is still reported, not mistaken for a reload', async () => {
  const { env, calls } = await running();
  const original = env.chrome.storage.local.get;
  env.chrome.storage.local.get = async () => { throw new Error('disk on fire'); };
  env.advance(1000);
  await env.tick().catch(() => undefined);
  env.chrome.storage.local.get = original;
  assert.ok(calls.warn.some((w) => /disk on fire/.test(w)), `reported: ${calls.warn.join(' | ')}`);
  assert.equal(calls.info.length, 0, 'the script did not retire');
  env.advance(1000);
  await env.tick();
  assert.equal(env.window.Looping.engineStarted, true);
});

test('an engine that starts after the extension is already gone retires without a retry storm', async () => {
  const env = createEnv({ body: CHAT_BODY });
  const calls = spyConsole(env);
  let attempts = 0;
  env.chrome.runtime.sendMessage = async () => { attempts += 1; throw new Error('Extension context invalidated.'); };
  env.load('src/common.js', 'src/queue.js', 'src/adapters.js', 'src/content.js');
  await settle(60);
  assert.equal(attempts, 1, 'gives up at once instead of retrying five times');
  assert.equal(env.intervals.length, 0, 'no timers were started');
  assert.deepEqual(calls.warn, []);
});

test('a script injected after a reload starts normally on a page whose old script retired', async () => {
  const { env } = await running();
  env.invalidate();
  env.advance(1000);
  await env.tick().catch(() => undefined);
  assert.equal(env.window.Looping.engineStarted, false);
  env.chrome.runtime.id = 'test-extension-id';
  env.load('src/content.js');
  await waitFor(() => env.window.Looping.engineStarted === true, 'new engine started', 3000);
});

// ------------------------------------------------------------ thinking mode

async function bootThinking(cfg = {}, { withUi = true, ui: uiOpts } = {}) {
  const { env, page } = await boot(cfg);
  const ui = withUi ? installThinkingUi(env, uiOpts) : null;
  // A new chat on the real site starts with thinking off.
  env.document.querySelector('[data-testid="create-new-chat-button"]').addEventListener('click', () => ui && ui.reset());
  return { env, page, ui };
}

const thinkLogs = (env) => logs(env).filter((m) => m.startsWith('Think mode:'));

test('thinking mode is off by default: the picker is never touched', async () => {
  const { env, page, ui } = await bootThinking();
  await env.command('looping/start');
  await drive(env, page, (r) => r.round >= 2);
  assert.equal(ui.opened, 0);
  assert.equal(ui.thinking, false);
  assert.deepEqual(thinkLogs(env), []);
});

test('thinking mode is switched on before the first message is sent', async () => {
  const { env, page, ui } = await bootThinking({ thinkMode: true });
  await env.command('looping/start');
  await waitFor(() => page.userMessages().length === 1, 'first send');
  assert.equal(ui.thinking, true, 'on by the time the message went out');
  assert.equal(ui.level, 'Standard', 'level left alone without thinkMax');
  assert.deepEqual(page.userMessages(), ['first']);
  assert.match(thinkLogs(env)[0], /thinking turned on/);
});

test('thinkMax also raises the level to the highest one', async () => {
  const { env, page, ui } = await bootThinking({ thinkMode: true, thinkMax: true });
  await env.command('looping/start');
  await waitFor(() => page.userMessages().length === 1, 'first send');
  assert.equal(ui.thinking, true);
  assert.equal(ui.level, 'Heavy');
  assert.match(thinkLogs(env)[0], /Heavy/);
});

test('thinkMax without thinkMode does nothing', async () => {
  const { env, page, ui } = await bootThinking({ thinkMax: true });
  await env.command('looping/start');
  await waitFor(() => page.userMessages().length === 1, 'first send');
  assert.equal(ui.opened, 0);
});

test('thinking is applied once per session, not before every message', async () => {
  const { env, page, ui } = await bootThinking({ thinkMode: true, thinkMax: true, maxRounds: 0 });
  await env.command('looping/start');
  await drive(env, page, (r) => r.round >= 4);
  assert.equal(thinkLogs(env).length, 1);
  const opened = ui.opened;
  await drive(env, page, (r) => r.round >= 5);
  assert.equal(ui.opened, opened, 'the picker was not opened again');
});

test('a new chat starts with thinking off, so it is applied again in each session', async () => {
  const { env, page, ui } = await bootThinking({ thinkMode: true, thinkMax: true, roundsPerSession: 1, maxRounds: 0 });
  await env.command('looping/start');
  await drive(env, page, (r) => r.sessions >= 3 && r.round >= 3);
  assert.ok(thinkLogs(env).length >= 3, thinkLogs(env).join(' | '));
  assert.equal(ui.thinking, true);
  assert.equal(ui.level, 'Heavy');
});

test('a page without a thinking control never blocks the loop and is retried only a few times', async () => {
  const { env, page } = await bootThinking({ thinkMode: true, maxRounds: 0 }, { withUi: false });
  await env.command('looping/start');
  await drive(env, page, (r) => r.round >= 6);
  assert.equal(page.userMessages().length >= 6, true, 'every message still went out');
  const t = thinkLogs(env);
  assert.equal(t.length, 3);
  assert.match(t[0], /could not find the thinking control.*will retry/);
  assert.doesNotMatch(t[2], /will retry/);
});

test('an unsupported site is reported once and the loop carries on', async () => {
  const env = createEnv({ url: 'https://example.com/', body: '<main></main><form><textarea id="t"></textarea><button type="submit" aria-label="Send">s</button></form>', scripts: ENGINE_SCRIPTS });
  const box = env.document.getElementById('t');
  env.document.querySelector('button').addEventListener('click', () => { box.value = ''; });
  await env.setCfg({ queue: QUEUE, intervalSec: 5, maxRounds: 0, thinkMode: true });
  await waitFor(() => env.intervals.length >= 2, 'engine boot');
  await env.command('looping/start');
  await waitFor(() => env.run()?.round >= 1, 'first send');
  const t = thinkLogs(env);
  assert.equal(t.length, 1);
  assert.match(t[0], /not supported/);
});

test('Grok thinking mode switches the model menu to Heavy before the first message', async () => {
  const env = createEnv({
    url: 'https://grok.com/c/abc123def456',
    body: '<form><textarea id="prompt"></textarea><button type="submit" aria-label="Submit">Send</button></form>',
    scripts: ENGINE_SCRIPTS,
  });
  const box = env.document.getElementById('prompt');
  const sent = [];
  env.document.querySelector('form').addEventListener('submit', (e) => e.preventDefault());
  env.document.querySelector('button[type="submit"]').addEventListener('click', () => {
    sent.push(box.value);
    box.value = '';
  });
  const ui = installGrokPicker(env, { mode: 'Fast', locked: [] });
  await env.setCfg({ queue: QUEUE, intervalSec: 5, maxRounds: 1, thinkMode: true, thinkMax: true });
  await waitFor(() => env.intervals.length >= 2, 'engine boot');
  // Grok treats recent DOM changes as "still replying". The picker was just
  // inserted, so let that activity go quiet before starting.
  env.advance(3000);
  await env.command('looping/start');
  await waitFor(() => sent.length === 1, 'first send');
  assert.deepEqual(sent, ['first']);
  assert.equal(ui.mode, 'Heavy');
  assert.deepEqual(ui.picked, ['Heavy']);
  assert.match(thinkLogs(env)[0], /switched to Heavy/);
});
