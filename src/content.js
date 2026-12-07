(function (root) {
  'use strict';
  const L = root.Looping;
  if (!L || !L.adapters || L.engineStarted) return;
  L.engineStarted = true;

  const A = L.adapters;
  const TICK_MS = 1000;
  const AWAIT_REPLY_MS = 8000;
  const QUIET_MS = 2500;
  const DRAFT_RETRY_MS = 3000;
  const SEND_RETRY_MS = 3000;
  const MAX_FAILURES = 8;
  const NEW_CHAT_SETTLE_MS = 1500;
  const NEW_CHAT_NAV_MS = 8000;
  const NEW_CHAT_TIMEOUT_MS = 25000;
  const MAX_LOG = 40;
  const MAX_EMPTY_ROTATIONS = 3;
  const HEARTBEAT_MS = 10000;
  const MAX_THINK_TRIES = 3;

  let tabId = null;
  let provider = A.current();
  let busyAt = Date.now();
  let holdUntil = 0;
  let lastMutationAt = 0;
  let ticking = false;
  let lastSig = '';
  let reloadedDuringNewChat = false;
  let lastTyped = '';
  let thinkKey = '';
  let thinkTries = 0;
  let thinkDone = false;
  let retired = false;
  let overlay = null;
  const timers = [];
  let onMessageListener = null;

  const observer = new MutationObserver((records) => {
    for (const r of records) {
      const t = r.target.nodeType === 1 ? r.target : r.target.parentElement;
      if (t && t.closest && t.closest('#' + A.OVERLAY_ID)) continue;
      lastMutationAt = Date.now();
      return;
    }
  });
  observer.observe(document.documentElement, { subtree: true, childList: true, characterData: true });

  // --------------------------------------------------- extension reload guard
  //
  // When the extension is reloaded, updated or disabled, this script keeps
  // running in every open page but can no longer reach chrome.*: "Extension
  // context invalidated". Its timers would then fail and log once a second
  // for as long as the tab lives, and its status pill would stay on screen
  // doing nothing. The replacement script is injected into new loads only, so
  // an orphan must retire itself rather than wait to be cleaned up.

  const isInvalidated = (e) => /Extension context invalidated/i.test(e && e.message ? e.message : String(e || ''));

  function contextAlive() {
    try {
      return Boolean(chrome.runtime && chrome.runtime.id);
    } catch (_) {
      return false;
    }
  }

  // Stops everything this script started. Safe to call more than once.
  function retire(reason) {
    if (retired) return;
    retired = true;
    timers.splice(0).forEach(clearInterval);
    observer.disconnect();
    try {
      if (onMessageListener && chrome.runtime && chrome.runtime.onMessage) chrome.runtime.onMessage.removeListener(onMessageListener);
    } catch (_) {
      /* the API is already gone, which is why we are here */
    }
    if (overlay) overlay.host.remove();
    overlay = null;
    L.engineStarted = false;
    console.info(`Looping: this page's script was retired (${reason}). Reload the page to start it again.`);
  }

  // Runs one periodic job, retiring instead of reporting when the extension is gone.
  function guarded(job, label) {
    return async () => {
      if (retired) return;
      if (!contextAlive()) return retire('extension reloaded');
      try {
        await job();
      } catch (e) {
        if (isInvalidated(e) || !contextAlive()) return retire('extension reloaded');
        console.warn(`Looping: ${label} failed`, e);
      }
    };
  }

  // ---------------------------------------------------------------- storage

  const store = {
    async get(key, fallback) {
      const got = await chrome.storage.local.get(key);
      return got[key] === undefined ? fallback : got[key];
    },
    set: (key, value) => chrome.storage.local.set({ [key]: value }),
  };

  async function loadCfg() {
    const defaults = await store.get(L.DEFAULTS_KEY, {});
    return L.sanitizeCfg(await store.get(L.cfgKey(tabId), defaults));
  }

  const loadRun = async () => ({ ...L.DEFAULT_RUN, ...(await store.get(L.runKey(tabId), {})) });

  // Immutable update: every change is a fresh object persisted in one write.
  async function patchRun(run, patch, logMsg) {
    const log = logMsg
      ? [...run.log, { t: Date.now(), m: logMsg }].slice(-MAX_LOG)
      : run.log;
    const next = { ...run, ...patch, log };
    await store.set(L.runKey(tabId), next);
    return next;
  }

  const badge = (kind) => {
    if (retired || !contextAlive()) return Promise.resolve();
    try {
      return chrome.runtime.sendMessage({ type: 'looping/badge', kind }).catch(() => undefined);
    } catch (_) {
      return Promise.resolve();
    }
  };

  // ----------------------------------------------------------------- engine

  function isGenerating() {
    if (provider.stopButton()) return true;
    return provider.activity && Date.now() - lastMutationAt < QUIET_MS;
  }

  function nextIndex(cfg, index) {
    const n = cfg.queue.length;
    return n ? (index + 1) % n : 0;
  }

  async function fail(run, message) {
    const next = await patchRun(run, { running: false, status: 'error', message, nextAt: null }, `Error: ${message}`);
    badge('error');
    return next;
  }

  function sessionFull(cfg, run) {
    return cfg.roundsPerSession > 0 && run.sessionRounds >= cfg.roundsPerSession;
  }

  async function beginNewChat(run, reason) {
    return patchRun(
      run,
      { pendingNewChat: true, status: 'new-chat', message: reason, newChatAt: null, newChatNavTried: false, nextAt: null },
      `New chat: ${reason}`,
    );
  }

  // A new chat is only "ready" when the old one is demonstrably gone: either
  // the context-full notice has disappeared, or the URL moved to a chat that
  // shows no notice. Counting message elements is not trusted on its own,
  // because a site's markup can stop matching the adapter's selectors and an
  // empty count would then wrongly look like a fresh chat.
  function oldChatGone(run, cfg) {
    if (!provider.composer()) return false;
    if (provider.fullNotice(cfg.extraFullPatterns)) return false;
    const moved = reloadedDuringNewChat || location.href !== run.newChatFromHref;
    const hasMsgSel = provider.messageSelectors.length > 0;
    const empty = hasMsgSel && provider.messageCount() === 0;
    return moved || empty;
  }

  async function stepNewChat(run, cfg) {
    const now = Date.now();

    if (!run.newChatAt) {
      let next = await patchRun(run, { newChatAt: now, newChatFromHref: location.href });
      const how = provider.startNewChat();
      if (how === 'navigate') {
        next = await patchRun(next, { newChatNavTried: true }, 'No new-chat button found, navigating');
        location.href = provider.newChatUrl();
      } else {
        next = await patchRun(next, {}, 'Clicked the new-chat button');
      }
      return next;
    }

    const elapsed = now - run.newChatAt;
    if (elapsed >= NEW_CHAT_SETTLE_MS && oldChatGone(run, cfg)) return finishNewChat(run, cfg, 'new chat ready');
    if (elapsed > NEW_CHAT_TIMEOUT_MS) return fail(run, 'Could not open a new chat (timed out)');
    if (elapsed > NEW_CHAT_NAV_MS && !run.newChatNavTried) {
      const target = provider.newChatUrl();
      const next = await patchRun(run, { newChatNavTried: true }, 'New chat did not open, navigating');
      if (target !== location.href) location.href = target;
      return next;
    }
    return run;
  }

  async function finishNewChat(run, cfg, why) {
    reloadedDuringNewChat = false;
    if (run.emptyRotations >= MAX_EMPTY_ROTATIONS) {
      return fail({ ...run, emptyRotations: 0 }, 'The chat still looks full after several new chats; stopping. Check the site and restart.');
    }
    const ids = L.sessionPatch(run, L.extractSessionId(location.href, cfg.sessionIdPattern), { newChat: true });
    busyAt = Date.now() - cfg.intervalSec * 1000;
    holdUntil = Date.now() + 1500;
    return patchRun(
      run,
      {
        ...ids,
        pendingNewChat: false,
        newChatAt: null,
        newChatFromHref: null,
        newChatNavTried: false,
        sessionRounds: 0,
        sessions: run.sessions + 1,
        emptyRotations: run.sessionRounds === 0 ? (run.emptyRotations || 0) + 1 : 0,
        preambleDue: Boolean(cfg.newSessionPrompt.trim()),
        failures: 0,
        sawGenerating: false,
        sentAt: null,
        status: 'waiting',
        message: '',
      },
      `Session ${run.sessions + 1} started (${why})`,
    );
  }

  // Keeps sessionId / lastSessionId in step with the page URL.
  function syncSession(run, cfg) {
    const patch = L.sessionPatch(run, L.extractSessionId(location.href, cfg.sessionIdPattern));
    if (!Object.keys(patch).length) return Promise.resolve(run);
    return patchRun(run, patch, `Session ID ${patch.sessionId}`);
  }

  const squash = (t) => String(t).replace(/\s+/g, ' ').trim();

  // True when the composer still holds the text we typed on a previous attempt
  // that the page never accepted, as opposed to a draft the user is writing.
  function ownLeftover(composer, cfg) {
    if (!composer) return false;
    const current = squash(A.readText(composer));
    if (current === '') return false;
    if (lastTyped && current === squash(lastTyped)) return true;
    const templates = [cfg.newSessionPrompt, ...cfg.queue.map((i) => i.text)].filter(Boolean);
    return L.ownTextMatcher(templates)(current);
  }

  // Optional thinking mode. It is applied before a send, once per chat session
  // and again if the page is seen to have switched it off, with a few attempts
  // at most. A site whose controls it cannot find never blocks the loop: the
  // outcome goes to the log and the message is sent anyway.
  async function ensureThinking(run, cfg) {
    if (!cfg.thinkMode) return run;
    const key = String(run.sessions);
    if (key !== thinkKey) {
      thinkKey = key;
      thinkTries = 0;
      thinkDone = false;
    }
    if (thinkTries >= MAX_THINK_TRIES) return run;
    if (thinkDone && provider.thinkingOn() !== false) return run;
    thinkTries += 1;
    let res;
    try {
      res = await A.applyThinking(provider, { max: cfg.thinkMax });
    } catch (e) {
      if (isInvalidated(e) || !contextAlive()) throw e;
      res = { ok: false, detail: `failed (${e.message || e})` };
    }
    thinkDone = res.ok;
    if (res.unsupported || res.final) thinkTries = MAX_THINK_TRIES;
    const retry = !res.ok && thinkTries < MAX_THINK_TRIES ? ' (will retry)' : '';
    return patchRun(run, {}, `Think mode: ${res.detail}${retry}`);
  }

  async function trySend(run, cfg, trigger) {
    const preamble = run.preambleDue;
    const index = run.index % cfg.queue.length;
    const text = L.renderTemplate(preamble ? cfg.newSessionPrompt : cfg.queue[index].text, run);

    const composer = provider.composer();
    if (cfg.autoNewChat && !preamble) {
      const hit = A.detectFull(provider, cfg.extraFullPatterns, composer);
      if (hit) return beginNewChat(run, `context full — "${hit}"`);
    }

    run = await ensureThinking(run, cfg);
    let working = await patchRun(run, { status: 'sending', message: '', nextAt: null });
    // The page may have re-rendered the composer while its menus were used.
    const leftover = ownLeftover(provider.composer(), cfg);
    lastTyped = text;
    const result = await A.sendMessage(provider, text, { force: trigger === 'manual-force' || leftover });

    if (result === 'draft') {
      holdUntil = Date.now() + DRAFT_RETRY_MS;
      return patchRun(working, { status: 'waiting', message: 'Composer has unsent text — waiting' });
    }

    if (result !== true) {
      const failures = working.failures + 1;
      holdUntil = Date.now() + SEND_RETRY_MS;
      if (cfg.autoNewChat) {
        const hit = A.detectFull(provider, cfg.extraFullPatterns, provider.composer());
        if (hit) return beginNewChat({ ...working, failures: 0 }, `context full — "${hit}"`);
      }
      const reason = result === 'no-composer' ? 'chat input not found' : 'message was not accepted';
      if (failures >= MAX_FAILURES) return fail(working, `Could not send: ${reason}`);
      return patchRun(working, { status: 'waiting', failures, message: `Retrying: ${reason}` }, `Send failed: ${reason}`);
    }

    if (preamble) {
      return patchRun(
        working,
        { preambleDue: false, sentAt: Date.now(), sawGenerating: false, failures: 0, status: 'generating', message: '' },
        'Sent new-session prompt',
      );
    }

    const round = run.round + 1;
    const atEnd = !cfg.cycle && index === cfg.queue.length - 1;
    const hitMax = cfg.maxRounds > 0 && round >= cfg.maxRounds;
    const done = atEnd || hitMax;
    working = await patchRun(
      working,
      {
        round,
        sessionRounds: run.sessionRounds + 1,
        lastIndex: index,
        index: nextIndex(cfg, index),
        sentAt: Date.now(),
        sawGenerating: false,
        failures: 0,
        status: done ? 'done' : 'generating',
        running: !done,
        message: done ? (hitMax ? `Reached max rounds (${cfg.maxRounds})` : 'Queue finished') : '',
      },
      `Round ${round}: sent #${index + 1}`,
    );
    if (done) badge('done');
    return working;
  }

  // Ticks and user commands all read-modify-write the same stored run state,
  // so they must never interleave: a send can take seconds, and a stale
  // snapshot written back afterwards would undo a Stop or New chat click.
  let queue = Promise.resolve();
  function exclusive(fn) {
    const result = queue.then(fn);
    queue = result.catch(() => undefined);
    return result;
  }

  function tick() {
    if (ticking || tabId === null) return Promise.resolve();
    ticking = true;
    return exclusive(runTick);
  }

  async function runTick() {
    try {
      let run = await loadRun();
      if (!run.running) return;
      const cfg = await loadCfg();
      if (!cfg.queue.length) {
        await fail(run, 'Queue is empty');
        return;
      }
      provider = A.current();
      const now = Date.now();
      if (!run.lastTickAt || now - run.lastTickAt >= HEARTBEAT_MS) run = await patchRun(run, { lastTickAt: now });

      if (!run.pendingNewChat) run = await syncSession(run, cfg);
      if (run.pendingNewChat) {
        run = await stepNewChat(run, cfg);
        return;
      }

      const generating = isGenerating();
      if (generating) {
        busyAt = now;
        if (!run.sawGenerating && run.sentAt) run = await patchRun(run, { sawGenerating: true });
      }
      const awaitingReply = run.sentAt && !run.sawGenerating && now - run.sentAt < AWAIT_REPLY_MS;
      if (generating || awaitingReply) {
        if (run.status !== 'generating') await patchRun(run, { status: 'generating', nextAt: null, message: '' });
        return;
      }

      const dueAt = Math.max(busyAt + cfg.intervalSec * 1000, holdUntil);
      if (now < dueAt) {
        if (run.status !== 'waiting' || run.nextAt !== dueAt) {
          await patchRun(run, { status: 'waiting', nextAt: dueAt }, run.status === 'generating' ? 'Reply finished, waiting' : '');
        }
        return;
      }

      if (!run.preambleDue && sessionFull(cfg, run) && cfg.autoNewChat) {
        await beginNewChat(run, `reached ${cfg.roundsPerSession} rounds in this session`);
        return;
      }
      await trySend(run, cfg, 'auto');
    } catch (e) {
      if (isInvalidated(e) || !contextAlive()) retire('extension reloaded');
      else console.warn('Looping: tick failed', e);
    } finally {
      ticking = false;
      if (!retired) render();
    }
  }

  // --------------------------------------------------------------- commands

  async function start() {
    const cfg = await loadCfg();
    if (!cfg.queue.length) throw new Error('Queue is empty');
    busyAt = Date.now() - cfg.intervalSec * 1000;
    holdUntil = 0;
    const ids = L.sessionPatch(L.DEFAULT_RUN, L.extractSessionId(location.href, cfg.sessionIdPattern));
    const run = { ...L.DEFAULT_RUN, ...ids, running: true, status: 'waiting', nextAt: Date.now() };
    await patchRun(run, {}, `Started (${provider.name})`);
    badge('running');
    tick();
  }

  async function stop(reason) {
    const run = await loadRun();
    await patchRun(run, { running: false, status: 'stopped', nextAt: null, pendingNewChat: false, newChatAt: null, message: '' }, reason || 'Stopped');
    badge('stopped');
  }

  async function sendNow() {
    const run = await loadRun();
    if (!run.running) throw new Error('Not running');
    busyAt = Date.now() - 86400000;
    holdUntil = 0;
    await patchRun(run, { sentAt: null, sawGenerating: false }, 'Send now');
    tick();
  }

  async function newChatNow() {
    const run = await loadRun();
    if (!run.running) throw new Error('Not running');
    await beginNewChat(run, 'requested by user');
    tick();
  }

  // Applies one queue/settings edit inside the engine so it is serialized with
  // ticks; the run pointers are re-aimed so no queued message is skipped.
  async function queueOp(msg) {
    const [cfg, run] = await Promise.all([loadCfg(), loadRun()]);
    const res = L.applyQueueOp(cfg, run, msg.op);
    if (!res.ok) throw new Error(res.error);
    const next = L.sanitizeCfg(res.cfg);
    await store.set(L.cfgKey(tabId), next);
    if (Object.keys(res.runPatch).length) await patchRun(run, res.runPatch);
    return { info: res.info, queueLength: next.queue.length };
  }

  function openFreshChat() {
    if (provider.startNewChat() === 'navigate') setTimeout(() => (location.href = provider.newChatUrl()), 300);
  }

  // Fresh counters and a new chat in this same tab. With `clean` the queue is
  // replaced by `texts` (empty means cleared); without it the queue is kept.
  async function newSession(msg) {
    const clean = Boolean(msg.clean);
    const texts = Array.isArray(msg.texts) ? msg.texts : [];
    if (!clean && texts.length) throw new Error('Messages can only be supplied together with "clean".');
    let cfg = await loadCfg();
    if (clean) {
      const replaced = L.applyQueueOp(cfg, {}, { type: 'replace', texts });
      if (!replaced.ok) throw new Error(replaced.error);
      cfg = L.sanitizeCfg(replaced.cfg);
      await store.set(L.cfgKey(tabId), cfg);
    }
    const prev = await loadRun();
    const base = { ...L.DEFAULT_RUN, sessions: prev.sessions, sessionId: prev.sessionId, lastSessionId: prev.lastSessionId, log: prev.log };
    if (!cfg.queue.length) {
      await patchRun(base, {}, 'New session: queue is empty, chat opened');
      badge('stopped');
      openFreshChat();
      return { started: false, queueLength: 0 };
    }
    busyAt = Date.now() - cfg.intervalSec * 1000;
    holdUntil = 0;
    const run = await patchRun({ ...base, running: true, status: 'waiting' }, {}, `New session requested (${cfg.queue.length} messages)`);
    await beginNewChat(run, clean ? 'new session with a clean queue' : 'new session');
    badge('running');
    tick();
    return { started: true, queueLength: cfg.queue.length };
  }

  // Reports where an element (or the whole view) is, in viewport CSS pixels.
  // This only measures: it never scrolls, focuses or clicks, so the page the
  // user is looking at is left exactly as it is.
  async function snapshotRect(msg) {
    const viewport = { width: window.innerWidth, height: window.innerHeight, dpr: window.devicePixelRatio || 1 };
    if (!msg.selector) return { viewport, rect: null, matches: 0 };
    const checked = L.snapshot.validateSelector(msg.selector);
    if (checked.error) throw new Error(checked.error);
    let nodes;
    try {
      nodes = Array.from(document.querySelectorAll(checked.selector));
    } catch (_) {
      throw new Error('That is not a valid CSS selector.');
    }
    if (!nodes.length) throw new Error('No element matches that selector on the page.');
    const node = msg.last ? nodes[nodes.length - 1] : nodes[0];
    const box = node.getBoundingClientRect();
    const seen = L.snapshot.visibleRect({ left: box.left, top: box.top, width: box.width, height: box.height }, viewport);
    return { viewport, matches: nodes.length, rect: seen.ok ? seen.rect : null, fraction: seen.ok ? seen.fraction : 0, reason: seen.ok ? '' : seen.reason };
  }

  async function resetRun() {
    const run = await loadRun();
    await patchRun(run, { round: 0, index: 0, sessionRounds: 0, sessions: 1, lastSessionId: run.sessionId, failures: 0, status: run.running ? run.status : 'stopped', message: '' }, 'Counters reset');
  }

  const handlers = {
    'looping/ping': async () => ({ provider: provider.id, name: provider.name, tabId }),
    'looping/start': () => exclusive(start),
    'looping/stop': () => exclusive(() => stop('Stopped by user')),
    'looping/sendNow': () => exclusive(sendNow),
    'looping/newChatNow': () => exclusive(newChatNow),
    'looping/reset': () => exclusive(resetRun),
    'looping/snapshotRect': (msg) => snapshotRect(msg),
    'looping/queueOp': (msg) => exclusive(() => queueOp(msg)),
    'looping/newSession': (msg) => exclusive(() => newSession(msg)),
  };

  onMessageListener = (msg, _sender, sendResponse) => {
    if (retired) return false;
    const handler = msg && handlers[msg.type];
    if (!handler) return false;
    handler(msg).then(
      (data) => sendResponse({ ok: true, ...(data || {}) }),
      (e) => sendResponse({ ok: false, error: e.message || String(e) }),
    );
    return true;
  };
  chrome.runtime.onMessage.addListener(onMessageListener);

  // ---------------------------------------------------------------- overlay

  function ensureOverlay() {
    if (overlay) return overlay;
    if (retired) return null;
    const host = document.createElement('div');
    host.id = A.OVERLAY_ID;
    host.style.cssText = 'all:initial;position:fixed;right:12px;bottom:12px;z-index:2147483647;';
    const shadow = host.attachShadow({ mode: 'closed' });
    shadow.innerHTML = `
      <style>
        .box{font:12px/1.4 system-ui,sans-serif;background:#111827;color:#f9fafb;border-radius:10px;padding:8px 10px;
             box-shadow:0 4px 16px rgba(0,0,0,.35);display:flex;gap:8px;align-items:center;max-width:340px}
        .dot{width:8px;height:8px;border-radius:50%;flex:none;background:#9ca3af}
        .dot.waiting{background:#f59e0b}.dot.generating,.dot.sending{background:#22c55e}
        .dot.new-chat{background:#38bdf8}.dot.error{background:#ef4444}.dot.done{background:#60a5fa}
        .txt{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
        button{all:unset;cursor:pointer;color:#fca5a5;font-weight:600;padding:2px 6px;border-radius:6px}
        button:hover{background:#374151}
      </style>
      <div class="box"><span class="dot"></span><span class="txt"></span><button>Stop</button></div>`;
    shadow.querySelector('button').addEventListener('click', () => exclusive(() => stop('Stopped from page overlay')));
    document.documentElement.appendChild(host);
    overlay = {
      host,
      dot: shadow.querySelector('.dot'),
      txt: shadow.querySelector('.txt'),
      btn: shadow.querySelector('button'),
    };
    return overlay;
  }

  function describe(run, cfg) {
    const max = cfg.maxRounds > 0 ? cfg.maxRounds : '∞';
    const head = `Looping ${run.round}/${max}`;
    switch (run.status) {
      case 'waiting': {
        const sec = run.nextAt ? Math.max(0, Math.ceil((run.nextAt - Date.now()) / 1000)) : 0;
        return `${head} · ${run.message || `next in ${sec}s`}`;
      }
      case 'generating':
        return `${head} · waiting for reply`;
      case 'sending':
        return `${head} · sending`;
      case 'new-chat':
        return `${head} · opening new chat`;
      case 'error':
        return `${head} · ${run.message}`;
      case 'done':
        return `${head} · ${run.message || 'done'}`;
      default:
        return head;
    }
  }

  async function render() {
    if (tabId === null) return;
    try {
      const run = await loadRun();
      const visible = run.running || run.status === 'error' || run.status === 'done';
      if (!visible) {
        if (overlay) overlay.host.style.display = 'none';
        return;
      }
      const cfg = await loadCfg();
      const o = ensureOverlay();
      if (!o) return;
      o.host.style.display = '';
      const text = describe(run, cfg);
      const sig = `${run.status}|${text}`;
      if (sig === lastSig) return;
      lastSig = sig;
      o.txt.textContent = text;
      o.txt.title = text;
      o.dot.className = `dot ${run.status}`;
      o.btn.style.display = run.running ? '' : 'none';
    } catch (e) {
      if (isInvalidated(e) || !contextAlive()) retire('extension reloaded');
      else console.warn('Looping: render failed', e);
    }
  }

  // ------------------------------------------------------------------- boot

  async function resolveTabId() {
    for (let i = 0; i < 5; i++) {
      try {
        const res = await chrome.runtime.sendMessage({ type: 'looping/whoami' });
        if (res && res.tabId !== null && res.tabId !== undefined) return res.tabId;
      } catch (e) {
        if (isInvalidated(e)) return null;
        /* otherwise the service worker is just waking up */
      }
      await A.sleep(400);
    }
    return null;
  }

  async function boot() {
    tabId = await resolveTabId();
    if (tabId === null) {
      retire(contextAlive() ? 'tab id unavailable' : 'extension reloaded');
      return;
    }
    const run = await loadRun();
    reloadedDuringNewChat = Boolean(run.running && run.pendingNewChat && run.newChatAt);
    if (run.running) {
      busyAt = Date.now();
      badge('running');
    }
    timers.push(setInterval(guarded(tick, 'tick'), TICK_MS), setInterval(guarded(render, 'render'), 500));
    tick();
  }

  boot().catch((e) => (isInvalidated(e) || !contextAlive() ? retire('extension reloaded') : console.warn('Looping: start failed', e)));
})(globalThis);
