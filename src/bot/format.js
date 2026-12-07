(function (root) {
  'use strict';
  const L = root.Looping;
  if (!L || !L.bot || L.bot.format) return;

  // Zulip's limit is read from the server (max_message_length, default 10000).
  const SAFE_LIMIT = 9000;
  const PREVIEW = 120;

  const oneLine = (text, max = PREVIEW) => {
    const t = String(text).replace(/\s+/g, ' ').trim();
    return t.length > max ? `${t.slice(0, max - 1)}…` : t;
  };

  // Message text goes inside a fenced block, so it can never be interpreted as
  // Zulip markup (mentions, links) and cannot break out of the fence.
  const safeInline = (text, max) => oneLine(text, max).replaceAll('`', "'");

  const STATUS_ICON = {
    running: '🟢', generating: '🟢', sending: '🟢', waiting: '🟡', 'new-chat': '🔵',
    stopped: '⚪', done: '✅', error: '🔴', hung: '🟠',
  };

  function ago(ms) {
    const s = Math.max(0, Math.round(ms / 1000));
    if (s < 60) return `${s}s`;
    if (s < 3600) return `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s`;
    return `${Math.floor(s / 3600)}h${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}m`;
  }

  function statusWord(state, now) {
    const run = state.run;
    if (!run.running) return run.status === 'stopped' ? 'stopped' : run.status;
    if (state.hung) return 'hung';
    return run.status === 'generating' || run.status === 'sending' ? 'running' : run.status;
  }

  function tabLine(t, now) {
    const word = statusWord(t, now);
    const max = t.cfg.maxRounds > 0 ? t.cfg.maxRounds : '∞';
    const idle = t.run.lastTickAt && t.run.running ? ` · seen ${ago(now - t.run.lastTickAt)} ago` : '';
    return `${STATUS_ICON[word] || '⚪'} **${t.label}** — ${t.site} · ${word} · round ${t.run.round}/${max} · ${t.cfg.queue.length} queued${idle}`;
  }

  function tabsList(tabs, now) {
    if (!tabs.length) return 'No chat tabs are open. Open a supported chat site (ChatGPT, Gemini, …) and enable Looping on it.';
    return ['**Chat tabs**', ...tabs.map((t) => `- ${tabLine(t, now)}`), '', 'Address one with `@label command`, e.g. `@' + tabs[0].label + ' status`.'].join('\n');
  }

  function statusDetail(t, now) {
    const run = t.run;
    const max = t.cfg.maxRounds > 0 ? t.cfg.maxRounds : 'unlimited';
    const lines = [
      `**${t.label}** — ${t.site} ${STATUS_ICON[statusWord(t, now)] || ''} **${statusWord(t, now)}**`,
      `- Round: ${run.round} of ${max} · session #${run.sessions} (${run.sessionRounds} rounds in it)`,
      `- Queue: ${t.cfg.queue.length} message(s), next is #${t.cfg.queue.length ? (run.index % t.cfg.queue.length) + 1 : 0}${t.cfg.cycle ? ', looping' : ', one pass'}`,
      `- Wait between rounds: ${t.cfg.intervalSec}s`,
    ];
    if (run.message) lines.push(`- Note: ${safeInline(run.message, 200)}`);
    if (run.status === 'waiting' && run.nextAt) lines.push(`- Next message in ${ago(Math.max(0, run.nextAt - now))}`);
    if (run.sessionId) lines.push(`- Chat: \`${safeInline(run.sessionId, 80)}\`${run.lastSessionId && run.lastSessionId !== run.sessionId ? ` (previous \`${safeInline(run.lastSessionId, 80)}\`)` : ''}`);
    if (run.running && run.lastTickAt) lines.push(`- Engine last seen ${ago(now - run.lastTickAt)} ago${t.hung ? ' — **looks hung**, try `refresh`' : ''}`);
    if (t.url) lines.push(`- Page: ${safeInline(t.url, 100)}`);
    const recent = (run.log || []).slice(-4);
    if (recent.length) lines.push('- Recent:', ...recent.map((e) => `  - ${new Date(e.t).toISOString().slice(11, 19)} ${safeInline(e.m, 120)}`));
    return lines.join('\n');
  }

  function queueList(t) {
    const q = t.cfg.queue;
    if (!q.length) return `**${t.label}** queue is empty. Add messages with \`add <text>\`.`;
    const next = t.run.index % q.length;
    const rows = q.map((item, i) => `${i + 1}. ${i === next && (t.run.running || t.run.round > 0) ? '▶ ' : ''}${safeInline(item.text)}`);
    const head = `**${t.label}** queue (${q.length})`;
    let body = rows.join('\n');
    if (head.length + body.length > SAFE_LIMIT) {
      const kept = [];
      let size = head.length;
      for (const r of rows) {
        if (size + r.length + 30 > SAFE_LIMIT) break;
        kept.push(r);
        size += r.length + 1;
      }
      body = `${kept.join('\n')}\n… and ${rows.length - kept.length} more`;
    }
    return `${head}\n${body}`;
  }

  function showMessage(t, index) {
    const item = t.cfg.queue[index - 1];
    if (!item) return `**${t.label}** has no message #${index} (queue has ${t.cfg.queue.length}).`;
    return `**${t.label}** message #${index}:\n${fence(item.text)}`;
  }

  // Uses a fence longer than any backtick run in the text so it cannot be closed early.
  function fence(text) {
    const longest = Math.max(2, ...(String(text).match(/`+/g) || []).map((s) => s.length));
    const ticks = '`'.repeat(longest + 1);
    return `${ticks}\n${text}\n${ticks}`;
  }

  const HELP = [
    '**Looping bot commands** (prefix with `@label` to pick a tab, e.g. `@work status`)',
    '',
    '**Look**',
    '- `tabs` — list chat tabs and their state',
    '- `status` — state of a tab · `queue` — its queue · `show <n>` — one full message',
    '',
    '**Queue**',
    '- `add <text>` · `insert <n> <text>` · `edit <n> <text>` · `remove <n>` · `move <from> <to>` · `clear`',
    '- `replace` + messages on the next lines, separated by a line containing only `---`',
    '',
    '**Control**',
    '- `start` · `stop` · `send` (send the next message now) · `newchat` · `reset` (zero the counters)',
    '- `refresh` — reload the tab (for a hung page) and keep looping',
    '- `snap` — bring the tab to the front and post a screenshot of what is visible; `snap <css selector>` crops to one element (`snap last <selector>` takes the last match). Needs "Allow snapshots" in the settings',
    '- `newsession [clean]` — fresh chat in the same tab; with `clean` the queue is replaced by the messages that follow (same `---` format; none = empty queue)',
    '- `set <interval|rounds|persession|cycle|newchat|label|think|thinkmax> <value>`',
    '',
    '**Which tab?** With one tab no prefix is needed. With several, use `@label command`, or `use <label>` to set a default for this channel.',
  ].join('\n');

  Object.assign(L.bot, {
    format: { oneLine, safeInline, ago, statusWord, tabsList, statusDetail, queueList, showMessage, fence, HELP, SAFE_LIMIT },
  });
})(globalThis);
