(function (root) {
  'use strict';
  const L = (root.Looping = root.Looping || {});
  if (L.DEFAULT_CFG) return;

  // User-owned, editable from the popup. One per tab.
  const DEFAULT_CFG = Object.freeze({
    queue: [],
    intervalSec: 10,
    maxRounds: 10,
    cycle: true,
    autoNewChat: true,
    roundsPerSession: 0,
    newSessionPrompt: '',
    extraFullPatterns: '',
  });

  // Engine-owned, written only by the content script. One per tab.
  const DEFAULT_RUN = Object.freeze({
    running: false,
    status: 'stopped',
    message: '',
    round: 0,
    index: 0,
    lastIndex: 0,
    sessionRounds: 0,
    sessions: 1,
    nextAt: null,
    sentAt: null,
    sawGenerating: false,
    pendingNewChat: false,
    preambleDue: false,
    newChatAt: null,
    newChatFromHref: null,
    newChatNavTried: false,
    failures: 0,
    log: [],
  });

  const DEFAULTS_KEY = 'defaults';
  const cfgKey = (tabId) => `cfg:${tabId}`;
  const runKey = (tabId) => `run:${tabId}`;

  function clampInt(value, min, max, fallback) {
    const n = Math.floor(Number(value));
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
  }

  function uid() {
    return Math.random().toString(36).slice(2, 9);
  }

  function sanitizeCfg(raw) {
    const r = raw && typeof raw === 'object' ? raw : {};
    const queue = Array.isArray(r.queue)
      ? r.queue
          .filter((i) => i && typeof i.text === 'string' && i.text.trim())
          .map((i) => ({ id: typeof i.id === 'string' && i.id ? i.id : uid(), text: i.text }))
      : [];
    return {
      queue,
      intervalSec: clampInt(r.intervalSec, 1, 86400, DEFAULT_CFG.intervalSec),
      maxRounds: clampInt(r.maxRounds, 0, 100000, DEFAULT_CFG.maxRounds),
      cycle: r.cycle === undefined ? DEFAULT_CFG.cycle : Boolean(r.cycle),
      autoNewChat: r.autoNewChat === undefined ? DEFAULT_CFG.autoNewChat : Boolean(r.autoNewChat),
      roundsPerSession: clampInt(r.roundsPerSession, 0, 100000, DEFAULT_CFG.roundsPerSession),
      newSessionPrompt: typeof r.newSessionPrompt === 'string' ? r.newSessionPrompt : '',
      extraFullPatterns: typeof r.extraFullPatterns === 'string' ? r.extraFullPatterns : '',
    };
  }

  // A line containing only "---" separates messages.
  function parseQueueText(text) {
    return String(text || '')
      .split(/^[ \t]*---[ \t]*$/m)
      .map((s) => s.trim())
      .filter(Boolean);
  }

  function renderTemplate(text, run) {
    const now = new Date();
    return text
      .replaceAll('{{round}}', String(run.round + 1))
      .replaceAll('{{index}}', String((run.index || 0) + 1))
      .replaceAll('{{date}}', now.toISOString().slice(0, 10))
      .replaceAll('{{time}}', now.toTimeString().slice(0, 8));
  }

  Object.assign(L, {
    DEFAULT_CFG,
    DEFAULT_RUN,
    DEFAULTS_KEY,
    cfgKey,
    runKey,
    clampInt,
    uid,
    sanitizeCfg,
    parseQueueText,
    renderTemplate,
  });
})(globalThis);
