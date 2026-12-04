(function (root) {
  'use strict';
  const L = root.Looping;
  if (!L || !L.bot || L.bot.createTabRegistry) return;

  const LABEL_ROOT = { ChatGPT: 'chatgpt', Gemini: 'gemini', DeepSeek: 'deepseek', Claude: 'claude', Grok: 'grok', Kimi: 'kimi' };
  const SEND_TIMEOUT_MS = 8000;

  function baseLabel(site) {
    return LABEL_ROOT[site] || String(site || 'chat').toLowerCase().replace(/[^a-z0-9]/g, '') || 'chat';
  }

  // Gives every tab a short stable name: a label the user chose, or a
  // generated one such as "chatgpt-2". Generated labels avoid every chosen
  // label so an explicit name always wins.
  function assignLabels(entries) {
    const taken = new Set(entries.map((e) => e.cfgLabel.toLowerCase()).filter(Boolean));
    const counts = {};
    return [...entries]
      .sort((a, b) => a.tabId - b.tabId)
      .map((e) => {
        if (e.cfgLabel) return { ...e, label: e.cfgLabel };
        const base = baseLabel(e.site);
        let n = (counts[base] || 0) + 1;
        let label = n === 1 ? base : `${base}-${n}`;
        while (taken.has(label.toLowerCase())) label = `${base}-${++n}`;
        counts[base] = n;
        taken.add(label.toLowerCase());
        return { ...e, label };
      });
  }

  function createTabRegistry({ chromeApi, now = Date.now }) {
    const api = chromeApi;

    async function list() {
      const [tabs, stored] = await Promise.all([api.tabs.query({}), api.storage.local.get(null)]);
      const entries = tabs
        .filter((t) => t.id !== undefined && L.siteForUrl(t.url || ''))
        .map((t) => ({
          tabId: t.id,
          url: t.url,
          title: t.title || '',
          site: L.siteForUrl(t.url),
          cfg: L.sanitizeCfg(stored[L.cfgKey(t.id)] || stored[L.DEFAULTS_KEY] || {}),
          run: { ...L.DEFAULT_RUN, ...(stored[L.runKey(t.id)] || {}) },
        }))
        .map((e) => ({ ...e, cfgLabel: e.cfg.label }));
      const t = now();
      return assignLabels(entries).map((e) => ({
        ...e,
        hung: Boolean(e.run.running && e.run.lastTickAt && t - e.run.lastTickAt > (list.hangAfterMs || 180000)),
      }));
    }

    function resolve(tabs, ref) {
      if (!tabs.length) return { error: 'No chat tabs are open.' };
      const want = String(ref || '').trim().toLowerCase();
      const hit = tabs.find((t) => t.label.toLowerCase() === want) || tabs.find((t) => String(t.tabId) === want);
      if (hit) return { tab: hit };
      return { error: `No tab "${ref}". Known tabs: ${tabs.map((t) => t.label).join(', ')}.` };
    }

    function withTimeout(promise, ms) {
      let timer;
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(Object.assign(new Error('The tab did not answer in time (the page may be hung).'), { hung: true })), ms);
      });
      return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
    }

    // Errors flagged `unreachable` mean the page never ran the command (hung
    // or no engine), as opposed to the engine refusing it.
    const unreachable = (message) => Object.assign(new Error(message), { unreachable: true });

    async function send(tabId, message, { timeoutMs = SEND_TIMEOUT_MS } = {}) {
      let res;
      try {
        res = await withTimeout(api.tabs.sendMessage(tabId, message), timeoutMs);
      } catch (e) {
        const text = e && e.message ? e.message : String(e);
        if (/Receiving end does not exist|Could not establish connection/i.test(text)) {
          throw unreachable('Looping is not active on that tab. Reload the page, or open the popup and click "Enable on this tab".');
        }
        throw Object.assign(unreachable(text), { hung: Boolean(e && e.hung) });
      }
      if (!res || res.ok === false) throw new Error((res && res.error) || 'The tab did not accept the command.');
      return res;
    }

    // Edits the stored queue directly. Used when the page cannot answer, so a
    // hung tab can still be fixed remotely; the engine reads storage on every tick.
    async function applyOffline(tabId, op) {
      const stored = await api.storage.local.get([L.cfgKey(tabId), L.runKey(tabId), L.DEFAULTS_KEY]);
      const cfg = L.sanitizeCfg(stored[L.cfgKey(tabId)] || stored[L.DEFAULTS_KEY] || {});
      const run = { ...L.DEFAULT_RUN, ...(stored[L.runKey(tabId)] || {}) };
      const res = L.applyQueueOp(cfg, run, op);
      if (!res.ok) throw new Error(res.error);
      const next = L.sanitizeCfg(res.cfg);
      const writes = { [L.cfgKey(tabId)]: next };
      if (Object.keys(res.runPatch).length) writes[L.runKey(tabId)] = { ...run, ...res.runPatch };
      await api.storage.local.set(writes);
      return { info: res.info, queueLength: next.queue.length };
    }

    // Reloads a tab and resolves when it has finished loading (or times out).
    async function reload(tabId, timeoutMs = 45000) {
      await api.tabs.reload(tabId, { bypassCache: true });
      const done = await new Promise((resolveDone) => {
        let finished = false;
        const finish = (v) => {
          if (finished) return;
          finished = true;
          api.tabs.onUpdated.removeListener(onUpdated);
          clearTimeout(timer);
          resolveDone(v);
        };
        const onUpdated = (id, info) => {
          if (id === tabId && info.status === 'complete') finish(true);
        };
        const timer = setTimeout(() => finish(false), timeoutMs);
        api.tabs.onUpdated.addListener(onUpdated);
      });
      return done;
    }

    // A tab id keys the queue, run state and notification baseline, so a
    // replacement tab must inherit all three or the loop would lose its queue.
    async function migrateState(oldId, newId, label) {
      const keys = [L.cfgKey(oldId), L.runKey(oldId), 'bot:notified'];
      const got = await api.storage.local.get(keys);
      const writes = {};
      if (got[keys[0]]) writes[L.cfgKey(newId)] = { ...got[keys[0]], label: got[keys[0]].label || label || '' };
      if (got[keys[1]]) writes[L.runKey(newId)] = { ...got[keys[1]], lastTickAt: now() };
      const notified = got['bot:notified'];
      if (notified && notified[String(oldId)]) {
        const { [String(oldId)]: moved, ...rest } = notified;
        writes['bot:notified'] = { ...rest, [String(newId)]: { ...moved, hung: false } };
      }
      if (Object.keys(writes).length) await api.storage.local.set(writes);
    }

    // For a page whose renderer is stuck: reload() cannot recover it, and
    // discard() refuses the active tab, so open a fresh tab in the same place
    // and close the stuck one. Returns the new tab id.
    async function replace(tabId, label) {
      const old = await api.tabs.get(tabId);
      const url = old.url || old.pendingUrl;
      if (!url) throw new Error('Cannot read the URL of that tab, so it cannot be replaced.');
      const created = await api.tabs.create({ url, windowId: old.windowId, index: old.index, active: Boolean(old.active), pinned: Boolean(old.pinned) });
      await migrateState(tabId, created.id, label);
      await api.tabs.remove(tabId).catch(() => undefined);
      return created.id;
    }

    return { list, resolve, send, applyOffline, reload, replace, setHangAfter: (sec) => { list.hangAfterMs = sec * 1000; } };
  }

  Object.assign(L.bot, { createTabRegistry, assignLabels });
})(globalThis);
