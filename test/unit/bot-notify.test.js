import test from 'node:test';
import assert from 'node:assert/strict';
import { loadLooping, BOT_FILES, plain, createChrome } from './helpers.js';

const L = loadLooping(BOT_FILES);
const B = L.bot;
const OPTS = { everyRounds: 0, hangAfterMs: 180000 };

const tab = (run = {}, extra = {}) => ({
  tabId: 1, label: 'work', site: 'ChatGPT', hung: false,
  cfg: L.sanitizeCfg({ queue: [{ id: 'a', text: 'x' }], maxRounds: 10 }),
  run: { ...L.DEFAULT_RUN, ...run },
  ...extra,
});
const step = (prev, t, opts = OPTS) => plain(B.diffTab(prev, t, opts));
const kinds = (r) => r.events.map((e) => e.kind);

test('the first sighting records a baseline and announces nothing', () => {
  const r = step(null, tab({ running: true, status: 'generating', round: 4 }));
  assert.deepEqual(kinds(r), []);
  assert.equal(r.state.round, 4);
  assert.equal(r.state.notifiedRound, 4);
});

test('starting, finishing, stopping and failing each produce one event', () => {
  const idle = step(null, tab()).state;
  const started = step(idle, tab({ running: true, status: 'waiting' }));
  assert.deepEqual(kinds(started), ['started']);
  assert.match(started.events[0].text, /\*\*work\*\* \(ChatGPT\) started — 1 message\(s\), up to 10 rounds/);

  const done = step(started.state, tab({ running: false, status: 'done', round: 10, message: 'Reached max rounds (10)' }));
  assert.deepEqual(kinds(done), ['done']);
  assert.match(done.events[0].text, /finished: Reached max rounds \(10\) \(round 10\)/);

  const stopped = step(started.state, tab({ running: false, status: 'stopped', round: 3 }));
  assert.deepEqual(kinds(stopped), ['stopped']);

  const failed = step(started.state, tab({ running: false, status: 'error', message: 'Could not send: `x`', round: 2 }));
  assert.deepEqual(kinds(failed), ['error']);
  assert.match(failed.events[0].text, /@work status/);
  assert.doesNotMatch(failed.events[0].text, /`x`/);
});

test('an unchanged state produces nothing, so repeated checks never repeat a notification', () => {
  const t = tab({ running: true, status: 'generating', round: 2 });
  const base = step(null, t).state;
  assert.deepEqual(kinds(step(base, t)), []);
  const done = tab({ running: false, status: 'done', round: 5 });
  const afterDone = step(step(base, done).state, done);
  assert.deepEqual(kinds(afterDone), []);
});

test('a changed error message is announced again, an identical one is not', () => {
  const e1 = tab({ running: false, status: 'error', message: 'A' });
  const base = step(null, e1).state;
  assert.deepEqual(kinds(step(base, e1)), []);
  assert.deepEqual(kinds(step(base, tab({ running: false, status: 'error', message: 'B' }))), ['error']);
});

test('opening a new chat session is announced with the previous chat id', () => {
  const base = step(null, tab({ running: true, sessions: 1, round: 5 })).state;
  const r = step(base, tab({ running: true, sessions: 2, round: 5, lastSessionId: 'AAAAAA1' }));
  assert.deepEqual(kinds(r), ['session']);
  assert.match(r.events[0].text, /session #2 \(round 5\)\. Previous chat: `AAAAAA1`/);
});

test('hung and recovered transitions are announced once each', () => {
  const run = { running: true, status: 'waiting', round: 3 };
  const base = step(null, tab(run)).state;
  const hung = step(base, tab(run, { hung: true }));
  assert.deepEqual(kinds(hung), ['hung']);
  assert.match(hung.events[0].text, /@work refresh/);
  assert.deepEqual(kinds(step(hung.state, tab(run, { hung: true }))), []);
  assert.deepEqual(kinds(step(hung.state, tab(run))), ['recovered']);
});

test('progress notes fire every N rounds and only while running', () => {
  const opts = { everyRounds: 5, hangAfterMs: 1 };
  let state = step(null, tab({ running: true, round: 0 }), opts).state;
  for (const round of [1, 2, 3, 4]) {
    const r = step(state, tab({ running: true, round }), opts);
    assert.deepEqual(kinds(r), []);
    state = r.state;
  }
  const five = step(state, tab({ running: true, round: 5 }), opts);
  assert.deepEqual(kinds(five), ['progress']);
  assert.match(five.events[0].text, /round 5\/10/);
  assert.deepEqual(kinds(step(five.state, tab({ running: true, round: 7 }), opts)), []);
  assert.deepEqual(kinds(step(five.state, tab({ running: true, round: 10 }), opts)), ['progress']);
  assert.deepEqual(kinds(step(state, tab({ running: false, status: 'stopped', round: 9 }), opts)), ['stopped']);
});

function setup({ tabsNow, cfg, notified = {}, sendFails = false }) {
  const fake = createChrome();
  fake.data[B.BOT_CONFIG_KEY] = cfg;
  fake.data['bot:notified'] = notified;
  const posts = [];
  const current = { tabs: tabsNow };
  const registry = { list: async () => current.tabs, setHangAfter: () => {} };
  const makeClient = () => ({
    sendChannel: async (channel, topic, content) => {
      if (sendFails) throw new Error('boom');
      posts.push({ channel, topic, content });
    },
  });
  const notifier = B.createNotifier({ chromeApi: { storage: fake.chrome.storage }, makeClient, registry });
  return { notifier, posts, fake, current };
}

const cfg = (over = {}) => ({ enabled: true, serverUrl: 'https://z.example.com', email: 'b@z', apiKey: 'k', commandChannel: 'ops', commandTopic: 'cmd', notifyChannel: 'alerts', notifyTopic: 'looping', ...over });

test('check posts to the separate notification channel and topic', async () => {
  const { notifier, posts, current } = setup({ tabsNow: [tab({ running: false, status: 'stopped' })], cfg: cfg() });
  assert.deepEqual(plain(await notifier.check()), { sent: 0 });
  current.tabs = [tab({ running: true, status: 'waiting' })];
  assert.equal((await notifier.check()).sent, 1);
  assert.deepEqual([posts[0].channel, posts[0].topic], ['alerts', 'looping']);
  assert.match(posts[0].content, /started/);
  assert.equal((await notifier.check()).sent, 0, 'baseline advanced, nothing repeats');
});

test('several events in one check are sent as a single message', async () => {
  const { notifier, posts, current } = setup({
    tabsNow: [tab({ running: false }), tab({}, { tabId: 2, label: 'play' })],
    cfg: cfg(),
  });
  await notifier.check();
  current.tabs = [tab({ running: true, status: 'waiting' }), tab({ running: true, status: 'waiting' }, { tabId: 2, label: 'play' })];
  await notifier.check();
  assert.equal(posts.length, 1);
  assert.equal(posts[0].content.split('\n').length, 2);
});

test('nothing is sent when notifications or the bot are off', async () => {
  for (const c of [cfg({ notifyChannel: '', notifyTopic: '' }), cfg({ enabled: false }), cfg({ apiKey: '' })]) {
    const { notifier, posts, current } = setup({ tabsNow: [tab({ running: false })], cfg: c });
    await notifier.check();
    current.tabs = [tab({ running: true })];
    assert.equal((await notifier.check()).sent, 0);
    assert.equal(posts.length, 0);
  }
});

test('a tab that closes while running is reported once and then forgotten', async () => {
  const { notifier, posts, current, fake } = setup({ tabsNow: [tab({ running: true, round: 6 })], cfg: cfg() });
  await notifier.check();
  current.tabs = [];
  assert.equal((await notifier.check()).sent, 1);
  assert.match(posts[0].content, /Tab 1 closed while it was running \(round 6\)/);
  assert.deepEqual(plain(fake.data['bot:notified']), {});
  assert.equal((await notifier.check()).sent, 0);
});

test('a failed post keeps the old baseline so the event is retried', async () => {
  const s = setup({ tabsNow: [tab({ running: false })], cfg: cfg(), sendFails: true });
  await s.notifier.check();
  s.current.tabs = [tab({ running: true, status: 'waiting' })];
  const first = await s.notifier.check();
  assert.equal(first.sent, 0);
  assert.match(first.error, /boom/);
  const baseline = plain(s.fake.data['bot:notified']);
  assert.equal(baseline['1'].running, false, 'the baseline was not advanced');
});

test('schedule serialises checks so concurrent triggers never double-send', async () => {
  const { notifier, posts, current } = setup({ tabsNow: [tab({ running: false })], cfg: cfg() });
  await notifier.check();
  current.tabs = [tab({ running: true, status: 'waiting' })];
  await Promise.all([notifier.schedule(), notifier.schedule(), notifier.schedule()]);
  assert.equal(posts.length, 1);
});

test('post falls back to the command channel when no notification channel is set', async () => {
  const { notifier, posts } = setup({ tabsNow: [], cfg: cfg({ notifyChannel: '', notifyTopic: '' }) });
  await notifier.post(B.sanitizeBotConfig(cfg({ notifyChannel: '', notifyTopic: '' })), 'hi');
  assert.deepEqual([posts[0].channel, posts[0].topic], ['ops', 'cmd']);
});
