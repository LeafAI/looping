(function (root) {
  'use strict';
  const L = root.Looping;
  if (!L || !L.bot || L.bot.createHandlers) return;
  const F = L.bot.format;

  const ALIVE_WAIT_MS = 20000;
  const STUCK_PROBE_MS = 4000;
  const OFFLINE_NOTE = '\n_The tab did not answer, so the change was saved directly. It applies once the page recovers; try `refresh`._';

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const name = (t) => `**${t.label}**`;
  const snippet = (text) => F.safeInline(text, 100);

  function createHandlers({ registry, store, pingWaitMs = ALIVE_WAIT_MS, wait = sleep, snapshots }) {
    async function listTabs() {
      return registry.list();
    }

    // Which tab does this command act on? Explicit "@label", else the default
    // set with `use`, else the only tab open.
    async function pickTab(command, tabs) {
      if (command.tab) return registry.resolve(tabs, command.tab);
      if (!tabs.length) return { error: 'No chat tabs are open.' };
      const def = await store.getDefaultTab();
      const chosen = def && registry.resolve(tabs, def).tab;
      if (chosen) return { tab: chosen };
      if (tabs.length === 1) return { tab: tabs[0] };
      return { error: `Several tabs are open (${tabs.map((t) => t.label).join(', ')}). Use \`@label command\`, or \`use <label>\` to pick a default.` };
    }

    async function applyOp(tab, op) {
      try {
        const res = await registry.send(tab.tabId, { type: 'looping/queueOp', op });
        return { ...res, offline: false };
      } catch (e) {
        if (!e.unreachable) throw e;
        return { ...(await registry.applyOffline(tab.tabId, op)), offline: true };
      }
    }

    const QUEUE_COMMANDS = {
      add: (c) => ({ type: 'add', text: c.text }),
      insert: (c) => ({ type: 'add', text: c.text, position: c.position }),
      remove: (c) => ({ type: 'remove', index: c.index }),
      edit: (c) => ({ type: 'edit', index: c.index, text: c.text }),
      move: (c) => ({ type: 'move', from: c.from, to: c.to }),
      clear: () => ({ type: 'clear' }),
      replace: (c) => ({ type: 'replace', texts: c.texts }),
      set: (c) => ({ type: 'set', key: c.key, value: c.value }),
    };

    const QUEUE_REPLIES = {
      add: (t, r) => `Added to ${name(t)} as #${r.info.index}: ${snippet(r.info.text)} (${r.queueLength} queued)`,
      insert: (t, r) => `Inserted into ${name(t)} at #${r.info.index}: ${snippet(r.info.text)} (${r.queueLength} queued)`,
      remove: (t, r) => `Removed #${r.info.index} from ${name(t)}: ${snippet(r.info.text)} (${r.queueLength} left)`,
      edit: (t, r) => `Updated #${r.info.index} in ${name(t)}: ${snippet(r.info.text)}`,
      move: (t, r) => `Moved #${r.info.from} to #${r.info.to} in ${name(t)}: ${snippet(r.info.text)}`,
      clear: (t) => `Cleared the queue of ${name(t)}.`,
      replace: (t, r) => `Replaced the queue of ${name(t)} with ${r.info.count} message(s).`,
      set: (t, r) =>
        r.info.key === 'label'
          ? r.info.value ? `Tab ${name(t)} is now called **${r.info.value}**.` : `Tab ${name(t)} label cleared; it gets an automatic name.`
          : `Set \`${r.info.key}\` of ${name(t)} to \`${r.info.value}\`.`,
    };

    async function queueCommand(command, tab) {
      const res = await applyOp(tab, QUEUE_COMMANDS[command.type](command));
      return QUEUE_REPLIES[command.type](tab, res) + (res.offline ? OFFLINE_NOTE : '');
    }

    async function awaitAlive(tabId) {
      const end = Date.now() + pingWaitMs;
      while (Date.now() < end) {
        try {
          await registry.send(tabId, { type: 'looping/ping' });
          return true;
        } catch (_) {
          await wait(500);
        }
      }
      return false;
    }

    // A page that answers but has no engine just needs a reload. A page whose
    // renderer is stuck cannot be reloaded, so it is replaced by a fresh tab.
    async function isStuck(tabId) {
      try {
        await registry.send(tabId, { type: 'looping/ping' }, { timeoutMs: STUCK_PROBE_MS });
        return false;
      } catch (e) {
        return Boolean(e.hung);
      }
    }

    async function refresh(tab) {
      const wasRunning = tab.run.running;
      const stuck = await isStuck(tab.tabId);
      let tabId = tab.tabId;
      let loaded = true;
      if (stuck) tabId = await registry.replace(tab.tabId, tab.label);
      else loaded = await registry.reload(tab.tabId);
      const how = stuck ? 'The page was stuck, so it was replaced with a fresh tab' : `Reloaded ${name(tab)}`;
      if (!(await awaitAlive(tabId))) {
        return `${how}${loaded ? '' : ' (it was slow to load)'}, but Looping did not start on the page. Open the popup on that tab and click "Enable on this tab".`;
      }
      const fresh = (await listTabs()).find((t) => t.tabId === tabId);
      const label = fresh ? name(fresh) : name(tab);
      const lead = stuck ? `${name(tab)} was stuck, so it was replaced with a fresh tab.` : `Reloaded ${label}.`;
      if (wasRunning && fresh && fresh.run.running) return `${lead} Looping is running again at round ${fresh.run.round}.`;
      return `${lead}${wasRunning ? ' It is no longer running; send `start` to resume.' : ''}`;
    }

    // Needs the opt-in, a way to upload, and the tab to come to the front.
    async function snap(command, tab) {
      if (!snapshots || !(await snapshots.enabled())) {
        return 'Snapshots are switched off. Tick "Allow snapshots" in the Zulip bot settings to use them. A snapshot can show everything visible in the tab, so it is opt-in.';
      }
      const shot = await registry.snapshot(tab.tabId, { selector: command.selector, last: command.last });
      const upload = await snapshots.upload(shot);
      const what = command.selector ? `\`${F.safeInline(command.selector, 80)}\`${shot.matches > 1 ? ` (${command.last ? 'last' : 'first'} of ${shot.matches} matches)` : ''}` : 'the visible area';
      const partial = command.selector && shot.fraction && shot.fraction < 0.98 ? ` Only ${Math.round(shot.fraction * 100)}% of the element is on screen.` : '';
      return `Snapshot of ${what} in ${name(tab)} (${shot.width}×${shot.height}). The tab is now in front.${partial}\n[${upload.filename}](${upload.url})`;
    }

    async function newSession(command, tab) {
      const res = await registry.send(tab.tabId, { type: 'looping/newSession', clean: command.clean, texts: command.texts });
      if (command.clean && command.texts.length) return `Started a new session in ${name(tab)} with a clean queue of ${command.texts.length} message(s).`;
      if (command.clean) return `Cleared the queue of ${name(tab)} and opened a new chat. Add messages and send \`start\`.`;
      return res.started
        ? `Started a new session in ${name(tab)}, keeping its ${res.queueLength} queued message(s).`
        : `Opened a new chat in ${name(tab)}, but its queue is empty. Add messages and send \`start\`.`;
    }

    const CONTROL = {
      start: async (tab) => {
        await registry.send(tab.tabId, { type: 'looping/start' });
        return `Started ${name(tab)} (${tab.cfg.queue.length} message(s), every ${tab.cfg.intervalSec}s).`;
      },
      stop: async (tab) => {
        await registry.send(tab.tabId, { type: 'looping/stop' });
        return `Stopped ${name(tab)} at round ${tab.run.round}.`;
      },
      send: async (tab) => {
        await registry.send(tab.tabId, { type: 'looping/sendNow' });
        return `Sending the next message in ${name(tab)} now.`;
      },
      newchat: async (tab) => {
        await registry.send(tab.tabId, { type: 'looping/newChatNow' });
        return `Opening a new chat in ${name(tab)}.`;
      },
      reset: async (tab) => {
        await registry.send(tab.tabId, { type: 'looping/reset' });
        return `Counters of ${name(tab)} reset.`;
      },
    };

    async function handle(command) {
      const now = Date.now();
      if (command.type === 'help') return F.HELP;
      const tabs = await listTabs();
      if (command.type === 'tabs') return F.tabsList(tabs, now);
      if (command.type === 'use') {
        const hit = registry.resolve(tabs, command.target);
        if (hit.error) return hit.error;
        await store.setDefaultTab(hit.tab.label);
        return `Commands without \`@label\` now go to ${name(hit.tab)}.`;
      }
      if (command.type === 'status' && !command.tab && tabs.length > 1 && !(await store.getDefaultTab())) {
        return F.tabsList(tabs, now);
      }
      const picked = await pickTab(command, tabs);
      if (picked.error) return picked.error;
      const tab = picked.tab;
      if (command.type === 'status') return F.statusDetail(tab, now);
      if (command.type === 'queue') return F.queueList(tab);
      if (command.type === 'show') return F.showMessage(tab, command.index);
      if (QUEUE_COMMANDS[command.type]) return queueCommand(command, tab);
      if (command.type === 'refresh') return refresh(tab);
      if (command.type === 'newsession') return newSession(command, tab);
      if (command.type === 'snap') return snap(command, tab);
      if (CONTROL[command.type]) return CONTROL[command.type](tab);
      return `Unsupported command "${command.type}".`;
    }

    return { handle };
  }

  Object.assign(L.bot, { createHandlers });
})(globalThis);
