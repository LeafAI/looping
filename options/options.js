'use strict';

const L = globalThis.Looping;
const B = L.bot;
const $ = (id) => document.getElementById(id);
const FIELDS = ['serverUrl', 'email', 'apiKey', 'commandChannel', 'commandTopic', 'notifyChannel', 'notifyTopic', 'notifyEveryRounds', 'hangAfterSec'];
const MASK = '********';
let storedKey = '';

function readForm() {
  const raw = { enabled: $('enabled').checked, allowSnapshots: $('allowSnapshots').checked, allowedSenders: $('allowedSenders').value };
  for (const f of FIELDS) raw[f] = $(f).value;
  if (raw.apiKey === MASK) raw.apiKey = storedKey;
  return raw;
}

function fillForm(cfg) {
  storedKey = cfg.apiKey;
  $('enabled').checked = cfg.enabled;
  $('allowSnapshots').checked = cfg.allowSnapshots;
  for (const f of FIELDS) $(f).value = cfg[f];
  $('apiKey').value = cfg.apiKey ? MASK : '';
  $('allowedSenders').value = cfg.allowedSenders.join('\n');
}

function say(text, bad) {
  $('msg').textContent = text;
  $('msg').style.color = bad ? 'var(--bad)' : '';
}

function showSteps(steps) {
  $('steps').replaceChildren(
    ...steps.map((s) => {
      const li = document.createElement('li');
      li.className = s.ok ? 'ok' : 'bad';
      li.textContent = s.text;
      return li;
    }),
  );
}

async function ensureHostPermission(serverUrl) {
  const origin = B.normalizeServerUrl(serverUrl).origin;
  if (!origin) return { ok: false, error: B.normalizeServerUrl(serverUrl).error };
  const pattern = `${origin}/*`;
  if (await chrome.permissions.contains({ origins: [pattern] })) return { ok: true };
  const granted = await chrome.permissions.request({ origins: [pattern] });
  return granted ? { ok: true } : { ok: false, error: `Permission to contact ${origin} was not granted.` };
}

// Screen capture is gated by the browser behind <all_urls>. It is asked for only
// when snapshots are switched on, and from a click, which the browser requires.
async function ensureCapturePermission() {
  if (await chrome.permissions.contains({ origins: ['<all_urls>'] })) return { ok: true };
  const granted = await chrome.permissions.request({ origins: ['<all_urls>'] });
  return granted ? { ok: true } : { ok: false, error: 'Snapshots need permission to capture tabs; it was not granted, so they stay off.' };
}

async function save() {
  const cfg = B.sanitizeBotConfig(readForm());
  const problems = cfg.enabled ? B.validateBotConfig(cfg) : [];
  if (problems.length) {
    showSteps(problems.map((text) => ({ ok: false, text })));
    return say('Not saved.', true);
  }
  if (cfg.serverUrl) {
    const perm = await ensureHostPermission(cfg.serverUrl);
    if (!perm.ok) {
      showSteps([{ ok: false, text: perm.error }]);
      return say('Not saved.', true);
    }
  }
  let snapshotNote = null;
  if (cfg.allowSnapshots) {
    const cap = await ensureCapturePermission();
    if (!cap.ok) {
      cfg.allowSnapshots = false;
      snapshotNote = { ok: false, text: cap.error };
    }
  }
  await chrome.storage.local.set({ [B.BOT_CONFIG_KEY]: cfg });
  fillForm(cfg);
  showSteps(snapshotNote ? [snapshotNote] : []);
  say(snapshotNote ? 'Saved, but snapshots stay off.' : cfg.enabled ? 'Saved. The bot is starting.' : 'Saved. The bot is off.', Boolean(snapshotNote));
  refreshState();
}

async function test() {
  const raw = readForm();
  if (raw.serverUrl) {
    const perm = await ensureHostPermission(raw.serverUrl);
    if (!perm.ok) return showSteps([{ ok: false, text: perm.error }]);
  }
  say('Testing…');
  const res = await chrome.runtime.sendMessage({ type: 'looping/bot/test', config: raw });
  if (!res || res.ok === false) {
    showSteps([{ ok: false, text: (res && res.error) || 'The extension did not answer.' }]);
    return say('Test failed.', true);
  }
  showSteps(res.steps);
  say(res.passed ? 'All checks passed.' : 'Some checks failed.', !res.passed);
}

async function refreshState() {
  const res = await chrome.runtime.sendMessage({ type: 'looping/bot/status' }).catch(() => null);
  const el = $('state');
  if (!res || !res.ok) {
    el.textContent = '';
    return;
  }
  const { state, config } = res;
  if (!config.enabled) el.textContent = 'The bot is off.';
  else if (state.error) el.textContent = `Problem: ${state.error}`;
  else el.textContent = state.queueId ? 'Connected and listening for commands.' : 'Connecting…';
  el.className = `state ${config.enabled && !state.error && state.queueId ? 'ok' : state.error ? 'bad' : ''}`;
}

async function init() {
  const got = await chrome.storage.local.get(B.BOT_CONFIG_KEY);
  fillForm(B.sanitizeBotConfig(got[B.BOT_CONFIG_KEY] || {}));
  $('save').addEventListener('click', () => save().catch((e) => say(e.message, true)));
  $('test').addEventListener('click', () => test().catch((e) => say(e.message, true)));
  refreshState();
  setInterval(refreshState, 3000);
}

init();
