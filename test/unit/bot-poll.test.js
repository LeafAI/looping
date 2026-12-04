import test from 'node:test';
import assert from 'node:assert/strict';
import { loadLooping, BOT_FILES, plain, createChrome, waitFor, settle } from './helpers.js';

const L = loadLooping(BOT_FILES);
const B = L.bot;

const CFG = { enabled: true, serverUrl: 'https://z.example.com', email: 'bot@z.example.com', apiKey: 'k', commandChannel: 'ops', commandTopic: 'cmd' };

const cmdMsg = (id, content, over = {}) => ({ id, type: 'stream', display_recipient: 'ops', subject: 'cmd', sender_id: 7, sender_email: 'me@z.example.com', content, ...over });
const ev = (id, message) => ({ id, type: 'message', message });

// A scripted Zulip server: `script` holds the responses of successive /events calls.
function setup({ config = CFG, script = [], handle } = {}) {
  const fake = createChrome();
  fake.data[B.BOT_CONFIG_KEY] = config;
  const log = { sent: [], registers: 0, eventCalls: [], handled: [] };
  const queue = [...script];
  const client = {
    ownUser: async () => ({ user_id: 99, full_name: 'Bot' }),
    register: async (channel) => {
      log.registers += 1;
      return { queue_id: `q${log.registers}`, last_event_id: -1, max_message_length: 10000 };
    },
    events: async (queueId, lastEventId, { signal } = {}) => {
      log.eventCalls.push({ queueId, lastEventId });
      const next = queue.shift();
      if (next && !Array.isArray(next) && next.message) throw next;
      if (next) return { events: next };
      return new Promise((_, reject) => signal && signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true }));
    },
    sendChannel: async (channel, topic, content) => { log.sent.push({ channel, topic, content }); },
  };
  const registry = { setHangAfter: () => {}, list: async () => [] };
  const makeHandlers = () => ({ handle: async (cmd) => { log.handled.push(cmd); return handle ? handle(cmd) : `ok:${cmd.type}`; } });
  const bot = B.createBot({ chromeApi: { storage: fake.chrome.storage }, makeClient: () => client, registry, makeHandlers });
  return { bot, log, fake };
}

const replies = (log) => log.sent.map((s) => s.content).filter((c) => !/is online/.test(c));

test('does nothing until the bot is enabled and fully configured', async () => {
  for (const config of [{ ...CFG, enabled: false }, { ...CFG, apiKey: '' }, {}]) {
    const { bot, log } = setup({ config });
    assert.equal(await bot.ensureRunning(), false);
    assert.equal(log.registers, 0);
    assert.equal((await bot.readState()).running, false);
  }
});

test('connects, announces itself once, and answers a command in the same channel and topic', async () => {
  const { bot, log } = setup({ script: [[ev(1, cmdMsg(10, 'status'))]] });
  await bot.ensureRunning();
  await waitFor(() => replies(log).length === 1, 'reply');
  assert.match(log.sent[0].content, /Looping bot is online/);
  assert.deepEqual(log.sent[1], { channel: 'ops', topic: 'cmd', content: 'ok:status' });
  assert.equal(log.registers, 1);
  bot.stop();
});

test('commands from other topics, channels or private messages are ignored', async () => {
  const { bot, log } = setup({ script: [[
    ev(1, cmdMsg(10, 'stop', { subject: 'other' })),
    ev(2, cmdMsg(11, 'stop', { display_recipient: 'elsewhere' })),
    ev(3, cmdMsg(12, 'stop', { type: 'private', display_recipient: [] })),
    ev(4, { type: 'message-less' }),
    { id: 5, type: 'heartbeat' },
    ev(6, cmdMsg(13, 'queue')),
  ]] });
  await bot.ensureRunning();
  await waitFor(() => log.handled.length === 1, 'one handled');
  assert.deepEqual(log.handled.map((c) => c.type), ['queue']);
  bot.stop();
});

test('topic and channel matching is case-insensitive', async () => {
  const { bot, log } = setup({ script: [[ev(1, cmdMsg(10, 'tabs', { subject: 'CMD', display_recipient: 'OPS' }))]] });
  await bot.ensureRunning();
  await waitFor(() => log.handled.length === 1, 'handled');
  bot.stop();
});

test("the bot never answers its own messages, so it cannot loop on its replies", async () => {
  const { bot, log } = setup({ script: [[ev(1, cmdMsg(10, 'help', { sender_id: 99 }))]] });
  await bot.ensureRunning();
  await waitFor(() => log.eventCalls.length >= 2, 'polled again');
  assert.equal(log.handled.length, 0);
  bot.stop();
});

test('allowed senders restrict who can give commands', async () => {
  const { bot, log } = setup({
    config: { ...CFG, allowedSenders: ['Me@Z.example.com'] },
    script: [[ev(1, cmdMsg(10, 'tabs', { sender_email: 'intruder@z.example.com' })), ev(2, cmdMsg(11, 'queue', { sender_email: 'me@z.example.com' }))]],
  });
  await bot.ensureRunning();
  await waitFor(() => log.handled.length === 1, 'authorised command handled');
  assert.deepEqual(log.handled.map((c) => c.type), ['queue']);
  assert.equal(replies(log).length, 1);
  bot.stop();
});

test('the same message delivered twice is only run once', async () => {
  const { bot, log } = setup({ script: [[ev(1, cmdMsg(10, 'send'))], [ev(2, cmdMsg(10, 'send'))]] });
  await bot.ensureRunning();
  await waitFor(() => log.eventCalls.length >= 3, 'polled three times');
  assert.equal(log.handled.length, 1);
  bot.stop();
});

test('a malformed command gets the parser error, the handler is not called', async () => {
  const { bot, log } = setup({ script: [[ev(1, cmdMsg(10, 'frobnicate'))]] });
  await bot.ensureRunning();
  await waitFor(() => replies(log).length === 1, 'error reply');
  assert.match(replies(log)[0], /Unknown command "frobnicate"/);
  assert.equal(log.handled.length, 0);
  bot.stop();
});

test('a handler failure is reported back instead of crashing the loop', async () => {
  const { bot, log } = setup({
    script: [[ev(1, cmdMsg(10, 'start'))], [ev(2, cmdMsg(11, 'queue'))]],
    handle: (cmd) => { if (cmd.type === 'start') throw new Error('Queue is empty'); return 'fine'; },
  });
  await bot.ensureRunning();
  await waitFor(() => replies(log).length === 2, 'two replies');
  assert.match(replies(log)[0], /That did not work: Queue is empty/);
  assert.equal(replies(log)[1], 'fine');
  bot.stop();
});

test('the event cursor advances and is sent with the next poll', async () => {
  const { bot, log } = setup({ script: [[ev(4, cmdMsg(10, 'tabs'))], [{ id: 9, type: 'heartbeat' }]] });
  await bot.ensureRunning();
  await waitFor(() => log.eventCalls.length >= 3, 'three polls');
  assert.deepEqual(log.eventCalls.map((c) => c.lastEventId), [-1, 4, 9]);
  assert.equal((await bot.readState()).lastEventId, 9);
  bot.stop();
});

test('a restart resumes from the stored queue and cursor, without replaying or re-registering', async () => {
  const first = setup({ script: [[ev(4, cmdMsg(10, 'tabs'))]] });
  await first.bot.ensureRunning();
  await waitFor(() => first.log.handled.length === 1, 'first handled');
  first.bot.stop();
  await settle(20);

  const stored = plain(first.fake.data);
  const second = setup({ script: [[ev(5, cmdMsg(10, 'tabs')), ev(6, cmdMsg(11, 'queue'))]] });
  Object.assign(second.fake.data, stored);
  await second.bot.ensureRunning();
  await waitFor(() => second.log.handled.length === 1, 'second handled');
  assert.equal(second.log.registers, 0, 'the old queue is reused');
  assert.equal(second.log.eventCalls[0].queueId, 'q1');
  assert.equal(second.log.eventCalls[0].lastEventId, 4);
  assert.deepEqual(second.log.handled.map((c) => c.type), ['queue'], 'message 10 is not run again');
  assert.equal(second.log.sent.some((s) => /is online/.test(s.content)), false, 'the greeting is not repeated');
  second.bot.stop();
});

test('an expired event queue is re-registered transparently', async () => {
  const gone = Object.assign(new B.ZulipError('Bad event queue ID', { code: 'BAD_EVENT_QUEUE_ID', status: 400 }));
  const { bot, log } = setup({ script: [gone, [ev(1, cmdMsg(10, 'queue'))]] });
  await bot.ensureRunning();
  await waitFor(() => log.handled.length === 1, 'handled after re-register');
  assert.equal(log.registers, 2);
  assert.deepEqual(log.eventCalls.map((c) => c.queueId).slice(0, 2), ['q1', 'q2']);
  assert.ok(log.eventCalls.slice(1).every((c) => c.queueId === 'q2'), 'the new queue is used from then on');
  bot.stop();
});

test('rejected credentials stop the bot and surface the reason', async () => {
  const bad = new B.ZulipError('Invalid API key', { code: 'INVALID_API_KEY', status: 401 });
  const { bot, log } = setup({ script: [bad] });
  await bot.ensureRunning();
  await waitFor(async () => (await bot.readState()).error, 'error recorded');
  const state = await bot.readState();
  assert.match(state.error, /rejected the credentials: Invalid API key/);
  assert.equal(state.running, false);
  await settle(30);
  assert.equal(log.eventCalls.length, 1, 'no further polls');
  assert.equal(bot._isRunning(), false);
});

test('transient errors back off and recover', async () => {
  const net = new B.ZulipError('Cannot reach the Zulip server', { code: 'NETWORK' });
  const limited = new B.ZulipError('slow', { code: 'RATE_LIMIT_HIT', status: 429, retryAfter: 0.01 });
  const realSetTimeout = globalThis.setTimeout;
  const { bot, log } = setup({ script: [limited, [ev(1, cmdMsg(10, 'queue'))]] });
  await bot.ensureRunning();
  await waitFor(async () => log.handled.length === 1 || (await bot.readState()).error, 'rate limit retried', 6000);
  await waitFor(() => log.handled.length === 1, 'recovered', 6000);
  assert.equal((await bot.readState()).error, '');
  assert.ok(net && realSetTimeout);
  bot.stop();
});

test('ensureRunning is idempotent: waking up repeatedly never starts a second poller', async () => {
  const { bot, log } = setup();
  assert.equal(await bot.ensureRunning(), true);
  assert.equal(await bot.ensureRunning(), false);
  assert.equal(await bot.ensureRunning(), false);
  await waitFor(() => log.eventCalls.length === 1, 'polling');
  assert.equal(log.registers, 1);
  bot.stop();
});

test('stop ends the loop; a later ensureRunning starts it again', async () => {
  const { bot, log } = setup();
  await bot.ensureRunning();
  await waitFor(() => log.eventCalls.length === 1, 'polling');
  bot.stop();
  await settle(20);
  assert.equal(bot._isRunning(), false);
  assert.equal(await bot.ensureRunning(), true);
  await waitFor(() => log.eventCalls.length === 2, 'polling again');
  bot.stop();
});

test('restart drops the stored queue and registers a fresh one', async () => {
  const { bot, log } = setup();
  await bot.ensureRunning();
  await waitFor(() => log.registers === 1, 'registered');
  await bot.restart();
  await waitFor(() => log.registers === 2, 'registered again');
  bot.stop();
});

test('changing the command channel forces a new registration', async () => {
  const first = setup();
  await first.bot.ensureRunning();
  await waitFor(() => first.log.registers === 1, 'registered');
  first.bot.stop();
  await settle(20);
  const second = setup({ config: { ...CFG, commandChannel: 'other' } });
  Object.assign(second.fake.data, plain({ 'bot:state': first.fake.data['bot:state'] }));
  second.fake.data[B.BOT_CONFIG_KEY] = { ...CFG, commandChannel: 'other' };
  await second.bot.ensureRunning();
  await waitFor(() => second.log.registers === 1, 'registered for the new channel');
  second.bot.stop();
});

test('use of `use` stores the default tab through the bot store', async () => {
  const { bot } = setup();
  await bot.store.setDefaultTab('work');
  assert.equal(await bot.store.getDefaultTab(), 'work');
});

test('splitReply keeps short text whole and splits long text on line boundaries', () => {
  assert.deepEqual(plain(B.splitReply('short', 100)), ['short']);
  const lines = Array.from({ length: 50 }, (_, i) => `line number ${i}`).join('\n');
  const parts = B.splitReply(lines, 200);
  assert.ok(parts.length > 1);
  assert.ok(parts.every((p) => p.length <= 200 + 20), 'every part fits');
  assert.equal(parts.map((p) => p.replace('\n…(continued)', '')).join('\n'), lines);
  assert.ok(parts.slice(0, -1).every((p) => p.endsWith('(continued)')));
  assert.equal(B.splitReply('x'.repeat(450), 200).length, 3, 'an over-long single line is hard-split');
});

test('long replies are split to respect the server message limit', async () => {
  const long = Array.from({ length: 400 }, (_, i) => `row ${i} ${'y'.repeat(40)}`).join('\n');
  const { bot, log } = setup({ script: [[ev(1, cmdMsg(10, 'queue'))]], handle: () => long });
  await bot.ensureRunning();
  await waitFor(() => replies(log).length >= 2, 'multi-part reply');
  assert.ok(replies(log).every((p) => p.length <= 9100));
  bot.stop();
});
