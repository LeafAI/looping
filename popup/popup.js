'use strict';

const L = globalThis.Looping;
const $ = (id) => document.getElementById(id);

const SETTINGS = {
  intervalSec: { el: 'intervalSec', type: 'number' },
  maxRounds: { el: 'maxRounds', type: 'number' },
  roundsPerSession: { el: 'roundsPerSession', type: 'number' },
  cycle: { el: 'cycle', type: 'bool' },
  autoNewChat: { el: 'autoNewChat', type: 'bool' },
  thinkMode: { el: 'thinkMode', type: 'bool' },
  thinkMax: { el: 'thinkMax', type: 'bool' },
  newSessionPrompt: { el: 'newSessionPrompt', type: 'text' },
  extraFullPatterns: { el: 'extraFullPatterns', type: 'text' },
  sessionIdPattern: { el: 'sessionIdPattern', type: 'text' },
  label: { el: 'label', type: 'text' },
};

const STATUS_LABEL = {
  stopped: 'Stopped',
  waiting: 'Waiting',
  sending: 'Sending…',
  generating: 'Waiting for reply',
  'new-chat': 'Opening new chat',
  error: 'Error',
  done: 'Finished',
};

let tabId = null;
let tab = null;
let cfg = L.sanitizeCfg({});
let run = { ...L.DEFAULT_RUN };
let saveTimer = null;
let active = false;

// ---------------------------------------------------------------- storage

async function readCfg() {
  const got = await chrome.storage.local.get([L.cfgKey(tabId), L.DEFAULTS_KEY]);
  return L.sanitizeCfg(got[L.cfgKey(tabId)] || got[L.DEFAULTS_KEY] || {});
}

async function readRun() {
  const got = await chrome.storage.local.get(L.runKey(tabId));
  return { ...L.DEFAULT_RUN, ...(got[L.runKey(tabId)] || {}) };
}

function scheduleSave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(flushSave, 250);
}

async function flushSave() {
  clearTimeout(saveTimer);
  saveTimer = null;
  cfg = L.sanitizeCfg(cfg);
  await chrome.storage.local.set({ [L.cfgKey(tabId)]: cfg });
}

// Immutable updates: always produce a new cfg and persist it.
function updateCfg(patch) {
  cfg = { ...cfg, ...patch };
  scheduleSave();
}

// --------------------------------------------------------------- messaging

async function send(type) {
  await flushSave();
  try {
    const res = await chrome.tabs.sendMessage(tabId, { type });
    if (res && res.ok === false) throw new Error(res.error);
    return res;
  } catch (e) {
    showToast(e.message || String(e));
    throw e;
  }
}

function showToast(text) {
  $('statusDetail').textContent = text;
}

async function ping() {
  try {
    const res = await chrome.tabs.sendMessage(tabId, { type: 'looping/ping' });
    return res && res.ok ? res : null;
  } catch (_) {
    return null;
  }
}

async function inject() {
  await chrome.scripting.executeScript({
    target: { tabId },
    files: ['src/common.js', 'src/queue.js', 'src/snapshot.js', 'src/adapters.js', 'src/content.js'],
  });
  for (let i = 0; i < 20; i++) {
    const res = await ping();
    if (res) return res;
    await new Promise((r) => setTimeout(r, 200));
  }
  return null;
}

// ------------------------------------------------------------------ render

function fmtCountdown() {
  if (!run.running) return '–';
  if (run.status !== 'waiting' || !run.nextAt) return '…';
  const s = Math.max(0, Math.ceil((run.nextAt - Date.now()) / 1000));
  return s >= 60 ? `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s` : `${s}s`;
}

function renderStatus() {
  const card = $('statusCard');
  card.className = `card status ${run.status}`;
  $('statusText').textContent = STATUS_LABEL[run.status] || run.status;
  if (run.message) $('statusDetail').textContent = run.message;
  else if (run.running && run.status === 'waiting') $('statusDetail').textContent = 'Next message goes out after the countdown.';
  else if (!run.running && run.status === 'stopped') $('statusDetail').textContent = '';
  const max = cfg.maxRounds > 0 ? cfg.maxRounds : '∞';
  $('cRound').textContent = `${run.round}/${max}`;
  $('cSession').textContent = String(run.sessions);
  $('cNext').textContent = fmtCountdown();
  $('btnStart').hidden = run.running;
  $('btnStop').hidden = !run.running;
  $('btnSendNow').hidden = !run.running;
  $('btnNewChat').hidden = !run.running;
  $('btnStart').disabled = !active;
}

function renderSessionIds() {
  const shown = Boolean(run.sessionId || run.lastSessionId);
  $('sessionIds').hidden = !shown;
  $('idCurrent').textContent = run.sessionId || '(new chat — no ID yet)';
  $('idLast').textContent = run.lastSessionId || '–';
  $('idCurrent').title = run.sessionId;
  $('idLast').title = run.lastSessionId;
}

// The popup is opened by a click, which is what grants "activeTab", so a
// snapshot of the tab the user is looking at needs no extra permission.
async function downloadSnapshot() {
  const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*$/, '').replace('T', '-');
  const link = document.createElement('a');
  link.href = dataUrl;
  link.download = `looping-snapshot-${stamp}.png`;
  document.body.append(link);
  link.click();
  link.remove();
  showToast('Snapshot saved to your downloads.');
}

function renderLog() {
  const list = $('log');
  list.replaceChildren(
    ...run.log
      .slice()
      .reverse()
      .map((entry) => {
        const li = document.createElement('li');
        const time = document.createElement('time');
        time.textContent = new Date(entry.t).toTimeString().slice(0, 8);
        li.append(time, document.createTextNode(entry.m));
        return li;
      }),
  );
}

function moveItem(index, delta) {
  const to = index + delta;
  if (to < 0 || to >= cfg.queue.length) return;
  const queue = cfg.queue.slice();
  [queue[index], queue[to]] = [queue[to], queue[index]];
  updateCfg({ queue });
  renderQueue(true);
}

function removeItem(index) {
  updateCfg({ queue: cfg.queue.filter((_, i) => i !== index) });
  renderQueue(true);
}

function editItem(index, text) {
  if (!text.trim()) return;
  updateCfg({ queue: cfg.queue.map((item, i) => (i === index ? { ...item, text } : item)) });
}

function iconButton(label, title, onClick) {
  const b = document.createElement('button');
  b.textContent = label;
  b.title = title;
  b.addEventListener('click', onClick);
  return b;
}

function queueItem(item, index) {
  const li = document.createElement('li');
  const hasNext = run.running || run.round > 0;
  if (hasNext && index === run.index % Math.max(1, cfg.queue.length)) li.classList.add('next');
  if (hasNext && run.round > 0 && index === run.lastIndex) li.classList.add('last');

  const n = document.createElement('span');
  n.className = 'n';
  n.textContent = `${index + 1}.`;

  const t = document.createElement('div');
  t.className = 't';
  t.contentEditable = 'plaintext-only';
  t.textContent = item.text;
  t.title = 'Click to edit';
  t.addEventListener('blur', () => {
    const text = t.innerText.replace(/\n+$/, '');
    if (text.trim()) editItem(index, text);
    else t.textContent = item.text;
  });

  const act = document.createElement('div');
  act.className = 'act';
  act.append(
    iconButton('↑', 'Move up', () => moveItem(index, -1)),
    iconButton('↓', 'Move down', () => moveItem(index, 1)),
    iconButton('✕', 'Remove', () => removeItem(index)),
  );
  li.append(n, t, act);
  return li;
}

function renderQueue(force) {
  const list = $('queue');
  if (!force && list.contains(document.activeElement)) return;
  $('qCount').textContent = cfg.queue.length ? `(${cfg.queue.length})` : '';
  if (!cfg.queue.length) {
    const li = document.createElement('li');
    li.className = 'empty';
    li.textContent = 'Queue is empty. Add a message below.';
    list.replaceChildren(li);
    return;
  }
  list.replaceChildren(...cfg.queue.map(queueItem));
}

function renderSettings() {
  for (const [key, spec] of Object.entries(SETTINGS)) {
    const el = $(spec.el);
    if (spec.type === 'bool') el.checked = cfg[key];
    else el.value = cfg[key];
  }
  syncThinkUi();
}

// The level only means something while thinking mode is on.
function syncThinkUi() {
  $('thinkMax').disabled = !cfg.thinkMode;
  $('thinkMaxRow').classList.toggle('off', !cfg.thinkMode);
}

function renderAll() {
  renderQueue();
  renderStatus();
  renderSessionIds();
  renderLog();
}

// ---------------------------------------------------------------- handlers

function addMessage(text) {
  const trimmed = text.trim();
  if (!trimmed) return;
  updateCfg({ queue: [...cfg.queue, { id: L.uid(), text: trimmed }] });
  renderQueue(true);
}

function bindSettings() {
  for (const [key, spec] of Object.entries(SETTINGS)) {
    const el = $(spec.el);
    el.addEventListener('input', () => {
      const value = spec.type === 'bool' ? el.checked : spec.type === 'number' ? el.value : el.value;
      if (spec.type === 'number' && el.value === '') return;
      updateCfg({ [key]: value });
      syncThinkUi();
    });
    el.addEventListener('change', () => {
      cfg = L.sanitizeCfg(cfg);
      renderSettings();
      renderStatus();
    });
  }
}

function bindQueueEditor() {
  $('btnAdd').addEventListener('click', () => {
    addMessage($('newMsg').value);
    $('newMsg').value = '';
    $('newMsg').focus();
  });
  $('newMsg').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) $('btnAdd').click();
  });
  $('btnBulk').addEventListener('click', () => {
    $('bulkText').value = cfg.queue.map((i) => i.text).join('\n---\n');
    $('bulk').hidden = false;
    $('adder').hidden = true;
  });
  $('bulkCancel').addEventListener('click', () => {
    $('bulk').hidden = true;
    $('adder').hidden = false;
  });
  $('bulkApply').addEventListener('click', () => {
    const texts = L.parseQueueText($('bulkText').value);
    const byText = new Map(cfg.queue.map((i) => [i.text, i.id]));
    updateCfg({ queue: texts.map((text) => ({ id: byText.get(text) || L.uid(), text })) });
    $('bulk').hidden = true;
    $('adder').hidden = false;
    renderQueue(true);
  });
}

function bindCommands() {
  $('btnStart').addEventListener('click', async () => {
    try {
      if (!cfg.queue.length) {
        const pending = $('newMsg').value.trim();
        if (!pending) throw new Error('Add at least one message to the queue first.');
        addMessage(pending);
        $('newMsg').value = '';
      }
      await send('looping/start');
    } catch (_) {
      /* surfaced by send()/toast */
    }
  });
  $('btnStop').addEventListener('click', () => send('looping/stop').catch(() => undefined));
  $('btnSendNow').addEventListener('click', () => send('looping/sendNow').catch(() => undefined));
  $('btnNewChat').addEventListener('click', () => send('looping/newChatNow').catch(() => undefined));
  $('btnReset').addEventListener('click', async () => {
    if (!active) {
      run = { ...L.DEFAULT_RUN };
      await chrome.storage.local.set({ [L.runKey(tabId)]: run });
      renderAll();
      return;
    }
    send('looping/reset').catch(() => undefined);
  });
  $('btnSnap').addEventListener('click', () => downloadSnapshot().catch((e) => showToast(e.message || String(e))));
  $('btnBot').addEventListener('click', () => chrome.runtime.openOptionsPage());
  $('btnDefaults').addEventListener('click', async () => {
    await flushSave();
    await chrome.storage.local.set({ [L.DEFAULTS_KEY]: cfg });
    showToast('Saved as defaults for new tabs.');
  });
  $('btnInject').addEventListener('click', async () => {
    const res = await inject().catch((e) => {
      showToast(`Cannot enable on this page: ${e.message}`);
      return null;
    });
    if (res) {
      active = true;
      $('injectCard').hidden = true;
      $('site').textContent = res.name;
      renderStatus();
    } else {
      showToast('Could not enable Looping on this page.');
    }
  });
}

// -------------------------------------------------------------------- init

async function init() {
  [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || tab.id === undefined) {
    document.body.textContent = 'No active tab.';
    return;
  }
  tabId = tab.id;
  const url = tab.url || '';
  const supported = /^https?:/.test(url);

  cfg = await readCfg();
  run = await readRun();
  renderSettings();
  bindSettings();
  bindQueueEditor();
  bindCommands();

  const info = supported ? await ping() : null;
  active = Boolean(info);
  if (info) {
    $('site').textContent = info.name;
  } else {
    $('injectCard').hidden = false;
    $('site').textContent = supported ? new URL(url).hostname : '';
    $('injectText').textContent = supported
      ? 'Looping is not active on this page yet (not a built-in site, or the tab was opened before install — reload it).'
      : 'Looping only works on http(s) chat pages.';
    $('btnInject').hidden = !supported;
  }
  renderAll();

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes[L.runKey(tabId)]) {
      run = { ...L.DEFAULT_RUN, ...(changes[L.runKey(tabId)].newValue || {}) };
      renderAll();
    }
  });
  setInterval(() => {
    $('cNext').textContent = fmtCountdown();
  }, 500);
}

init().catch((e) => {
  document.body.textContent = `Looping failed to start: ${e.message}`;
});
