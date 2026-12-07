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
    sessionIdPattern: '',
    label: '',
    thinkMode: false,
    thinkMax: false,
  });

  // Engine-owned, written only by the content script. One per tab.
  const DEFAULT_RUN = Object.freeze({
    running: false,
    status: 'stopped',
    message: '',
    round: 0,
    index: 0,
    lastIndex: 0,
    sessionId: '',
    lastSessionId: '',
    lastTickAt: null,
    sessionRounds: 0,
    emptyRotations: 0,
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
      sessionIdPattern: typeof r.sessionIdPattern === 'string' ? r.sessionIdPattern.trim() : '',
      label: typeof r.label === 'string' ? r.label.replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 24) : '',
      thinkMode: r.thinkMode === undefined ? DEFAULT_CFG.thinkMode : Boolean(r.thinkMode),
      thinkMax: r.thinkMax === undefined ? DEFAULT_CFG.thinkMax : Boolean(r.thinkMax),
    };
  }

  // A line containing only "---" separates messages.
  function parseQueueText(text) {
    return String(text || '')
      .split(/^[ \t]*---[ \t]*$/m)
      .map((s) => s.trim())
      .filter(Boolean);
  }

  // ------------------------------------------------------------- session id

  const SESSION_MARKERS = new Set(['c', 'chat', 'chats', 's', 'app', 'search', 'conversation', 'conversations', 'thread', 'threads', 't']);
  const SESSION_RESERVED = new Set(['new', 'download', 'settings', 'recent', 'library', 'history', 'explore', 'gems', 'share', 'shared', 'upload']);
  const SESSION_QUERY_KEYS = ['conversationId', 'conversation_id', 'chatId', 'chat_id', 'sessionId', 'session_id', 'conversation', 'session'];
  const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_.~-]{5,199}$/;
  const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
  const MAX_ID_LEN = 200;

  function safeDecode(part) {
    try {
      return decodeURIComponent(part);
    } catch (_) {
      return part;
    }
  }

  function compilePattern(pattern) {
    if (!pattern) return null;
    try {
      return new RegExp(pattern);
    } catch (_) {
      return null;
    }
  }

  function fromPath(pathname) {
    const parts = pathname.split('/').filter(Boolean).map(safeDecode);
    for (let i = parts.length - 2; i >= 0; i--) {
      const candidate = parts[i + 1];
      if (SESSION_MARKERS.has(parts[i].toLowerCase()) && SESSION_ID.test(candidate) && !SESSION_RESERVED.has(candidate.toLowerCase())) {
        return candidate;
      }
    }
    const uuids = pathname.match(UUID);
    return uuids ? uuids[uuids.length - 1] : '';
  }

  function fromQuery(searchParams) {
    for (const key of SESSION_QUERY_KEYS) {
      const value = searchParams.get(key);
      if (value && SESSION_ID.test(value)) return value;
    }
    return '';
  }

  // Returns the conversation id found in a chat URL, or '' when there is none
  // (for example a brand-new chat that has not received its first message).
  // A user-supplied regex, if valid, replaces the built-in rules: its first
  // capture group (or the whole match) is the id.
  function extractSessionId(url, pattern) {
    let parsed;
    try {
      parsed = new URL(url);
    } catch (_) {
      return '';
    }
    const custom = compilePattern(pattern);
    if (custom) {
      const m = custom.exec(parsed.pathname + parsed.search);
      const found = m ? (m[1] !== undefined ? m[1] : m[0]) : '';
      return found.trim().slice(0, MAX_ID_LEN);
    }
    return fromPath(parsed.pathname) || fromQuery(parsed.searchParams);
  }

  // Pure rule for how the stored ids change. `state` holds the current ids and
  // `urlId` is what the page URL says now. Returns only the fields to change.
  //   - first id ever seen: both session and lastSession point to it
  //   - the page moved to another chat: the old id becomes lastSession
  //   - a new chat was opened (opts.newChat): the id we leave becomes
  //     lastSession and the new one stays empty until the URL gets an id
  function sessionPatch(state, urlId, opts) {
    const current = (state && state.sessionId) || '';
    const last = (state && state.lastSessionId) || '';
    if (opts && opts.newChat) {
      if (urlId && urlId === current) return {};
      return { lastSessionId: current || last, sessionId: urlId || '' };
    }
    if (!urlId || urlId === current) return {};
    return { sessionId: urlId, lastSessionId: current || last || urlId };
  }

  // ------------------------------------------------- recognising our own text

  const PLACEHOLDER = /\{\{(?:round|index|date|time|session|lastSession)\}\}/g;
  const MIN_LITERAL_CHARS = 12;
  const MAX_VALUE_CHARS = 80;
  const stripSpace = (t) => String(t).replace(/\s+/g, '');
  const escapeRegex = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  // Builds a test for "is this text something the engine typed from one of
  // these templates?". A page can keep our unsent text (ChatGPT even restores
  // it as a draft in later new chats), and the variables inside it were filled
  // in with whatever values were current back then, so comparing against the
  // text we would type now fails. Whitespace is ignored and each variable may
  // be any short value. A template with too little fixed text is skipped, or
  // it would match a user's short draft.
  function ownTextMatcher(templates) {
    const patterns = [];
    for (const template of templates) {
      const parts = String(template).split(PLACEHOLDER).map(stripSpace);
      if (parts.join('').length < MIN_LITERAL_CHARS) continue;
      patterns.push(new RegExp(`^${parts.map(escapeRegex).join(`.{0,${MAX_VALUE_CHARS}}`)}$`));
    }
    return (text) => {
      const flat = stripSpace(text);
      return flat !== '' && patterns.some((p) => p.test(flat));
    };
  }

  function renderTemplate(text, run) {
    const now = new Date();
    return text
      .replaceAll('{{session}}', run.sessionId || '')
      .replaceAll('{{lastSession}}', run.lastSessionId || '')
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
    extractSessionId,
    sessionPatch,
    ownTextMatcher,
  });
})(globalThis);
