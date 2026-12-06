'use strict';

importScripts(
  'common.js',
  'queue.js',
  'sites.js',
  'snapshot.js',
  'bot/config.js',
  'bot/zulip.js',
  'bot/parse.js',
  'bot/format.js',
  'bot/tabs.js',
  'bot/handlers.js',
  'bot/bot.js',
  'bot/notify.js',
);

const CFG_PREFIX = 'cfg:';
const RUN_PREFIX = 'run:';

async function clearTabState(tabId) {
  await chrome.storage.local.remove([`${CFG_PREFIX}${tabId}`, `${RUN_PREFIX}${tabId}`]);
}

// Tab ids are only meaningful within one browser session, so stale per-tab
// state is dropped on startup.
async function clearAllTabState() {
  const all = await chrome.storage.local.get(null);
  const stale = Object.keys(all).filter((k) => k.startsWith(CFG_PREFIX) || k.startsWith(RUN_PREFIX) || k === 'bot:notified');
  if (stale.length) await chrome.storage.local.remove(stale);
}

chrome.runtime.onStartup.addListener(() => {
  clearAllTabState().catch((e) => console.warn('Looping: startup cleanup failed', e));
});

chrome.tabs.onRemoved.addListener((tabId) => {
  clearTabState(tabId).catch((e) => console.warn('Looping: tab cleanup failed', e));
});

const BADGES = {
  running: { text: 'ON', color: '#16a34a' },
  error: { text: '!', color: '#dc2626' },
  done: { text: '✓', color: '#2563eb' },
  stopped: { text: '', color: '#6b7280' },
};

async function setBadge(tabId, kind) {
  const badge = BADGES[kind] || BADGES.stopped;
  await chrome.action.setBadgeText({ tabId, text: badge.text });
  if (badge.text) await chrome.action.setBadgeBackgroundColor({ tabId, color: badge.color });
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const tabId = sender.tab && sender.tab.id;
  if (!msg || typeof msg.type !== 'string') return false;

  if (msg.type === 'looping/whoami') {
    sendResponse({ tabId: tabId === undefined ? null : tabId });
    return false;
  }
  if (msg.type === 'looping/badge' && tabId !== undefined) {
    setBadge(tabId, msg.kind).then(
      () => sendResponse({ ok: true }),
      (e) => sendResponse({ ok: false, error: String(e) }),
    );
    return true;
  }
  return false;
});

// ---------------------------------------------------------------- Zulip bot

const KEEPALIVE_ALARM = 'looping-keepalive';
const NOTIFY_PREFIXES = ['run:', 'bot:config'];

const botLog = (...args) => console.warn('Looping bot:', ...args);
const registry = Looping.bot.createTabRegistry({ chromeApi: chrome });
const makeClient = (cfg) => Looping.bot.createZulipClient({ serverUrl: cfg.serverUrl, email: cfg.email, apiKey: cfg.apiKey });
const bot = Looping.bot.createBot({
  chromeApi: chrome,
  makeClient,
  registry,
  makeHandlers: (deps) => Looping.bot.createHandlers(deps),
  log: botLog,
});
const notifier = Looping.bot.createNotifier({ chromeApi: chrome, makeClient, registry, log: botLog });

// The service worker is killed after ~30s idle. A long poll is a pending
// fetch, and an alarm wakes the worker again, so the poller is re-armed from
// every wake-up path instead of being assumed to still be running.
function armBot() {
  bot.ensureRunning().catch((e) => botLog('could not start', e));
}

chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== KEEPALIVE_ALARM) return;
  armBot();
  notifier.schedule();
});

chrome.runtime.onInstalled.addListener(armBot);
chrome.runtime.onStartup.addListener(armBot);

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  const keys = Object.keys(changes);
  if (keys.includes('bot:config')) {
    bot.restart().catch((e) => botLog('restart failed', e));
  }
  if (keys.some((k) => NOTIFY_PREFIXES.some((p) => k.startsWith(p)))) notifier.schedule();
});

chrome.tabs.onUpdated.addListener((_id, info) => {
  if (info.status === 'complete') notifier.schedule();
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || typeof msg.type !== 'string' || !msg.type.startsWith('looping/bot/')) return false;
  const run = async () => {
    if (msg.type === 'looping/bot/test') return botSelfTest(msg.config);
    if (msg.type === 'looping/bot/status') return { state: await bot.readState(), config: redact(await bot.readConfig()) };
    throw new Error(`Unknown bot message ${msg.type}`);
  };
  run().then(
    (data) => sendResponse({ ok: true, ...data }),
    (e) => sendResponse({ ok: false, error: e && e.message ? e.message : String(e) }),
  );
  return true;
});

const redact = (cfg) => ({ ...cfg, apiKey: cfg.apiKey ? '********' : '' });

// Checks credentials and whether the bot can actually see the command channel,
// without touching the running poller.
async function botSelfTest(rawConfig) {
  const B = Looping.bot;
  const cfg = B.sanitizeBotConfig({ ...rawConfig, enabled: true });
  const problems = B.validateBotConfig(cfg);
  if (problems.length) return { passed: false, steps: problems.map((p) => ({ ok: false, text: p })) };
  const client = makeClient(cfg);
  const steps = [];
  try {
    const me = await client.ownUser();
    steps.push({ ok: true, text: `Signed in as ${me.full_name || me.email}${me.is_bot ? '' : ' (this is not a bot account; a bot account is recommended)'}.` });
    const subs = (await client.subscriptions()).subscriptions || [];
    const names = new Set(subs.map((s) => String(s.name).toLowerCase()));
    for (const channel of [...new Set([cfg.commandChannel, cfg.notifyChannel].filter(Boolean))]) {
      steps.push(names.has(channel.toLowerCase())
        ? { ok: true, text: `Subscribed to #${channel}.` }
        : { ok: false, text: `Not subscribed to #${channel}. Subscribe the bot to it, otherwise it cannot see messages there.` });
    }
  } catch (e) {
    steps.push({ ok: false, text: e.message });
  }
  return { passed: steps.every((s) => s.ok), steps };
}

armBot();
