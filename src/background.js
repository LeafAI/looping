'use strict';

const CFG_PREFIX = 'cfg:';
const RUN_PREFIX = 'run:';

async function clearTabState(tabId) {
  await chrome.storage.local.remove([`${CFG_PREFIX}${tabId}`, `${RUN_PREFIX}${tabId}`]);
}

// Tab ids are only meaningful within one browser session, so stale per-tab
// state is dropped on startup.
async function clearAllTabState() {
  const all = await chrome.storage.local.get(null);
  const stale = Object.keys(all).filter((k) => k.startsWith(CFG_PREFIX) || k.startsWith(RUN_PREFIX));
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
