(function (root) {
  'use strict';
  const L = root.Looping;
  if (!L || !L.bot || L.bot.createBot) return;
  const B = L.bot;

  const STATE_KEY = B.BOT_STATE_KEY;
  const CONFIG_KEY = B.BOT_CONFIG_KEY;
  const MAX_SEEN = 200;
  const POLL_ERROR_BACKOFF_MS = [2000, 5000, 15000, 30000, 60000];
  const SPLIT_MARK = '\n…(continued)';

  const sleep = (ms, signal) =>
    new Promise((resolve) => {
      const t = setTimeout(resolve, ms);
      if (signal) signal.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
    });

  // Splits a long reply on line boundaries so no message exceeds Zulip's limit.
  function splitReply(text, limit) {
    if (text.length <= limit) return [text];
    const parts = [];
    let current = '';
    for (const line of text.split('\n')) {
      if (current && current.length + line.length + 1 > limit) {
        parts.push(current);
        current = '';
      }
      current = current ? `${current}\n${line}` : line;
      while (current.length > limit) {
        parts.push(current.slice(0, limit));
        current = current.slice(limit);
      }
    }
    if (current) parts.push(current);
    return parts.map((p, i) => (i < parts.length - 1 ? p + SPLIT_MARK : p));
  }

  function createBot({ chromeApi, makeClient, registry, makeHandlers, now = Date.now, log = () => {} }) {
    const storage = chromeApi.storage.local;
    let runToken = 0;
    let controller = null;
    let current = null;

    async function readState() {
      const got = await storage.get(STATE_KEY);
      return { cursor: null, queueId: null, lastEventId: -1, selfId: null, seen: [], defaultTab: null, error: '', running: false, ...(got[STATE_KEY] || {}) };
    }

    const writeState = (patch) => readState().then((s) => storage.set({ [STATE_KEY]: { ...s, ...patch } }));

    async function readConfig() {
      const got = await storage.get(CONFIG_KEY);
      return B.sanitizeBotConfig(got[CONFIG_KEY] || {});
    }

    const store = {
      getDefaultTab: async () => (await readState()).defaultTab,
      setDefaultTab: (label) => writeState({ defaultTab: label }),
    };

    function authorised(cfg, msg, selfId) {
      if (msg.sender_id === selfId) return false;
      if (!cfg.allowedSenders.length) return true;
      return cfg.allowedSenders.includes(String(msg.sender_email || '').toLowerCase());
    }

    const inCommandTopic = (cfg, msg) =>
      msg.type === 'stream' &&
      String(msg.display_recipient).toLowerCase() === cfg.commandChannel.toLowerCase() &&
      String(msg.subject).toLowerCase() === cfg.commandTopic.toLowerCase();

    async function reply(client, cfg, text) {
      const max = cfg.maxMessageLength || 10000;
      const limit = Math.min(B.format.SAFE_LIMIT, Math.max(500, max - 100));
      for (const part of splitReply(text, limit)) {
        await client.sendChannel(cfg.commandChannel, cfg.commandTopic, part);
      }
    }

    async function runCommand(client, cfg, handlers, msg) {
      const parsed = B.parseCommand(msg.content);
      if (!parsed.ok) return reply(client, cfg, parsed.error);
      try {
        await reply(client, cfg, await handlers.handle(parsed));
      } catch (e) {
        log('command failed', e);
        await reply(client, cfg, `That did not work: ${e && e.message ? e.message : e}`);
      }
    }

    async function process(client, cfg, handlers, state, events) {
      let { lastEventId, seen } = state;
      for (const ev of events) {
        lastEventId = Math.max(lastEventId, ev.id);
        if (ev.type !== 'message' || !ev.message) continue;
        const msg = ev.message;
        if (seen.includes(msg.id) || !inCommandTopic(cfg, msg) || !authorised(cfg, msg, state.selfId)) continue;
        seen = [...seen, msg.id].slice(-MAX_SEEN);
        await writeState({ lastEventId, seen });
        await runCommand(client, cfg, handlers, msg);
      }
      await writeState({ lastEventId, seen });
      return { ...state, lastEventId, seen };
    }

    async function connect(client, cfg, state) {
      const me = await client.ownUser();
      const reg = await client.register(cfg.commandChannel);
      const next = { queueId: reg.queue_id, lastEventId: reg.last_event_id, selfId: me.user_id, cursor: B.cursorKey(cfg), error: '' };
      await writeState({ ...next, running: true });
      cfg.maxMessageLength = reg.max_message_length;
      cfg.longpoll = reg.event_queue_longpoll_timeout_seconds;
      return { ...state, ...next };
    }

    async function loop(token, signal) {
      const cfg = await readConfig();
      if (!B.isReady(cfg)) return writeState({ running: false, error: cfg.enabled ? B.validateBotConfig(cfg).join(' ') : '' });
      registry.setHangAfter(cfg.hangAfterSec);
      const client = makeClient(cfg);
      // The flag is read from storage on every use, so un-ticking "Allow
      // snapshots" takes effect on the very next command.
      const snapshots = {
        enabled: async () => (await readConfig()).allowSnapshots,
        upload: (shot) => client.uploadFile(shot.bytes, L.snapshot.fileName(cfg.commandTopic, '', now()), shot.type),
      };
      const handlers = makeHandlers({ registry, store, snapshots });
      let state = await readState();
      let attempt = 0;
      let announced = false;
      while (token === runToken) {
        try {
          if (!state.queueId || state.cursor !== B.cursorKey(cfg)) {
            state = await connect(client, cfg, state);
            if (!announced) {
              announced = true;
              await announce(client, cfg);
            }
          }
          const res = await client.events(state.queueId, state.lastEventId, { signal });
          attempt = 0;
          if (state.error) await writeState({ error: '' });
          state = await process(client, cfg, handlers, state, res.events || []);
        } catch (e) {
          if (token !== runToken || (e && e.name === 'AbortError')) break;
          state = await recover(e, state, attempt++, signal);
          if (state.fatal) break;
        }
      }
    }

    async function announce(client, cfg) {
      try {
        await client.sendChannel(cfg.commandChannel, cfg.commandTopic, 'Looping bot is online. Say `help` for the commands, or `tabs` to see your chat tabs.');
      } catch (e) {
        log('announce failed', e);
      }
    }

    async function recover(error, state, attempt, signal) {
      log('poll error', error);
      if (B.isFatalZulipError(error)) {
        await writeState({ running: false, error: `Zulip rejected the credentials: ${error.message}` });
        return { ...state, fatal: true };
      }
      if (error.code === 'BAD_EVENT_QUEUE_ID') {
        await writeState({ queueId: null, error: '' });
        return { ...state, queueId: null };
      }
      const wait = error.code === 'RATE_LIMIT_HIT' && error.retryAfter ? error.retryAfter * 1000 + 250 : POLL_ERROR_BACKOFF_MS[Math.min(attempt, POLL_ERROR_BACKOFF_MS.length - 1)];
      await writeState({ error: error.message });
      await sleep(wait, signal);
      return { ...state, error: error.message };
    }

    function stop() {
      runToken += 1;
      if (controller) controller.abort();
      controller = null;
      current = null;
    }

    // Idempotent: safe to call from every service worker wake-up.
    async function ensureRunning() {
      if (current) return false;
      const cfg = await readConfig();
      if (!B.isReady(cfg)) {
        await writeState({ running: false });
        return false;
      }
      runToken += 1;
      const token = runToken;
      controller = new AbortController();
      current = loop(token, controller.signal)
        .catch((e) => log('bot loop crashed', e))
        .finally(() => {
          if (token === runToken) current = null;
        });
      return true;
    }

    async function restart() {
      stop();
      await writeState({ queueId: null, running: false, error: '' });
      return ensureRunning();
    }

    return { ensureRunning, restart, stop, readState, readConfig, store, STATE_KEY, CONFIG_KEY, _isRunning: () => current !== null, _reply: reply };
  }

  Object.assign(B, { createBot, splitReply });
})(globalThis);
