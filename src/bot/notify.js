(function (root) {
  'use strict';
  const L = root.Looping;
  if (!L || !L.bot || L.bot.createNotifier) return;
  const B = L.bot;
  const NOTIFY_KEY = 'bot:notified';

  const label = (tab) => `**${tab.label}** (${tab.site})`;

  // Pure: compares what was last announced for a tab with what it is now and
  // returns the events worth telling the user about, plus the new baseline.
  // `prev` is null the first time a tab is seen: that records a baseline and
  // announces nothing, so enabling the bot never floods the channel.
  function diffTab(prev, tab, opts) {
    const run = tab.run;
    const state = {
      status: run.status,
      running: Boolean(run.running),
      sessions: run.sessions,
      round: run.round,
      hung: Boolean(tab.hung),
      message: run.message || '',
      notifiedRound: prev ? prev.notifiedRound : run.round,
    };
    if (!prev) return { events: [], state };
    const events = [];
    const max = tab.cfg.maxRounds > 0 ? tab.cfg.maxRounds : '∞';

    if (!prev.running && state.running) events.push({ kind: 'started', text: `▶ ${label(tab)} started — ${tab.cfg.queue.length} message(s), up to ${max} rounds.` });
    if (state.status === 'done' && prev.status !== 'done') {
      events.push({ kind: 'done', text: `✅ ${label(tab)} finished: ${run.message || 'done'} (round ${run.round}).` });
    } else if (state.status === 'error' && (prev.status !== 'error' || prev.message !== state.message)) {
      events.push({ kind: 'error', text: `🔴 ${label(tab)} stopped with an error at round ${run.round}: ${B.format.safeInline(run.message, 200)}\nSay \`@${tab.label} status\`, fix the cause, then \`@${tab.label} start\`.` });
    } else if (prev.running && !state.running && state.status === 'stopped') {
      events.push({ kind: 'stopped', text: `⏹ ${label(tab)} stopped at round ${run.round}.` });
    }
    if (state.sessions > prev.sessions && state.running) {
      events.push({ kind: 'session', text: `🔵 ${label(tab)} opened chat session #${state.sessions} (round ${run.round}).${run.lastSessionId ? ` Previous chat: \`${B.format.safeInline(run.lastSessionId, 80)}\`` : ''}` });
    }
    if (!prev.hung && state.hung) events.push({ kind: 'hung', text: `🟠 ${label(tab)} looks hung — its engine has not responded for over ${B.format.ago(opts.hangAfterMs)}. Say \`@${tab.label} refresh\` to reload it and keep looping.` });
    if (prev.hung && !state.hung && state.running) events.push({ kind: 'recovered', text: `🟢 ${label(tab)} is responding again.` });

    if (opts.everyRounds > 0 && state.running && state.round >= prev.notifiedRound + opts.everyRounds) {
      state.notifiedRound = state.round;
      events.push({ kind: 'progress', text: `… ${label(tab)} reached round ${state.round}/${max}.` });
    }
    if (!state.running) state.notifiedRound = state.round;
    return { events, state };
  }

  function createNotifier({ chromeApi, makeClient, registry, now = Date.now, log = () => {} }) {
    const storage = chromeApi.storage.local;
    let busy = Promise.resolve();

    async function readConfig() {
      const got = await storage.get(B.BOT_CONFIG_KEY);
      return B.sanitizeBotConfig(got[B.BOT_CONFIG_KEY] || {});
    }

    async function post(cfg, text) {
      const channel = cfg.notifyChannel || cfg.commandChannel;
      const topic = cfg.notifyChannel ? cfg.notifyTopic : cfg.commandTopic;
      await makeClient(cfg).sendChannel(channel, topic, text);
    }

    async function check() {
      const cfg = await readConfig();
      if (!B.isReady(cfg) || !cfg.notifyChannel) return { sent: 0 };
      registry.setHangAfter(cfg.hangAfterSec);
      const tabs = await registry.list();
      const got = await storage.get(NOTIFY_KEY);
      const known = got[NOTIFY_KEY] || {};
      const next = {};
      const lines = [];
      for (const tab of tabs) {
        const key = String(tab.tabId);
        const { events, state } = diffTab(known[key] || null, tab, { everyRounds: cfg.notifyEveryRounds, hangAfterMs: cfg.hangAfterSec * 1000 });
        next[key] = state;
        lines.push(...events.map((e) => e.text));
      }
      // Tabs that disappeared while running are worth a line, then forgotten.
      for (const [key, prev] of Object.entries(known)) {
        if (!next[key] && prev.running) lines.push(`⚠ Tab ${key} closed while it was running (round ${prev.round}).`);
      }
      if (lines.length) {
        try {
          await post(cfg, lines.join('\n'));
        } catch (e) {
          log('notify failed', e);
          return { sent: 0, error: e.message };
        }
      }
      await storage.set({ [NOTIFY_KEY]: next });
      return { sent: lines.length };
    }

    // Serialised so two storage events in quick succession cannot both see the
    // same baseline and send duplicate notifications.
    function schedule() {
      busy = busy.then(check).catch((e) => log('notifier crashed', e));
      return busy;
    }

    return { check, schedule, post, NOTIFY_KEY };
  }

  Object.assign(B, { createNotifier, diffTab });
})(globalThis);
