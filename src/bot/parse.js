(function (root) {
  'use strict';
  const L = root.Looping;
  if (!L || !L.bot || L.bot.parseCommand) return;

  const ALIASES = {
    '?': 'help', h: 'help', commands: 'help',
    t: 'tabs', list: 'tabs',
    s: 'status', st: 'status',
    q: 'queue', ls: 'queue',
    rm: 'remove', delete: 'remove', del: 'remove',
    mv: 'move',
    pause: 'stop',
    run: 'start', resume: 'start',
    now: 'send', 'send-now': 'send',
    'new-chat': 'newchat',
    'new-session': 'newsession', ns: 'newsession',
    reload: 'refresh',
    screenshot: 'snap', shot: 'snap', snapshot: 'snap',
    config: 'set',
  };

  const MENTION = /^@_?\*\*[^*\n]+\*\*[ \t]*/;
  const TAB_REF = /^@([A-Za-z0-9_.-]+)[ \t]*/;
  const COMMAND = /^([A-Za-z?][A-Za-z-]*)/;

  const fail = (error) => ({ ok: false, error });
  const ok = (command) => ({ ok: true, ...command });

  function splitFirstToken(rest) {
    const m = /^(\S+)[ \t]*([\s\S]*)$/.exec(rest);
    return m ? { token: m[1], rest: m[2] } : { token: '', rest: '' };
  }

  function number(token, what) {
    return /^\d{1,6}$/.test(token) ? { n: Number(token) } : { error: `${what} must be a number, got "${token || ''}".` };
  }

  const PLAIN = new Set(['help', 'tabs', 'status', 'queue', 'start', 'stop', 'send', 'newchat', 'reset', 'refresh', 'clear']);

  const BUILDERS = {
    snap(rest) {
      const text = rest.trim();
      if (!text) return ok({ type: 'snap', selector: '', last: false });
      const last = /^last\s+/i.test(text);
      const checked = L.snapshot.validateSelector(last ? text.replace(/^last\s+/i, '') : text);
      return checked.error ? fail(`${checked.error} Usage: snap [last] [css selector]`) : ok({ type: 'snap', selector: checked.selector, last });
    },
    use(rest) {
      const tab = rest.trim().replace(/^@/, '');
      return tab ? ok({ type: 'use', target: tab }) : fail('Usage: use <tab label or id>');
    },
    show(rest) {
      const n = number(rest.trim(), 'Message number');
      return n.error ? fail(n.error) : ok({ type: 'show', index: n.n });
    },
    add(rest) {
      return rest.trim() ? ok({ type: 'add', text: rest.trim() }) : fail('Usage: add <message text>');
    },
    insert(rest) {
      const { token, rest: text } = splitFirstToken(rest);
      const n = number(token, 'Position');
      if (n.error) return fail(`${n.error} Usage: insert <position> <message text>`);
      return text.trim() ? ok({ type: 'insert', position: n.n, text: text.trim() }) : fail('Usage: insert <position> <message text>');
    },
    remove(rest) {
      const n = number(rest.trim(), 'Message number');
      return n.error ? fail(`${n.error} Usage: remove <number>`) : ok({ type: 'remove', index: n.n });
    },
    edit(rest) {
      const { token, rest: text } = splitFirstToken(rest);
      const n = number(token, 'Message number');
      if (n.error) return fail(`${n.error} Usage: edit <number> <new text>`);
      return text.trim() ? ok({ type: 'edit', index: n.n, text: text.trim() }) : fail('Usage: edit <number> <new text>');
    },
    move(rest) {
      const parts = rest.trim().split(/\s+/);
      const from = number(parts[0], 'From');
      const to = number(parts[1], 'To');
      if (from.error || to.error || parts.length !== 2) return fail('Usage: move <from> <to>');
      return ok({ type: 'move', from: from.n, to: to.n });
    },
    replace(rest) {
      const texts = L.parseQueueText(rest);
      return texts.length ? ok({ type: 'replace', texts }) : fail('Usage: replace, then the messages on the following lines, separated by a line containing only ---');
    },
    set(rest) {
      const { token, rest: value } = splitFirstToken(rest);
      return token ? ok({ type: 'set', key: token.toLowerCase(), value: value.trim() }) : fail(`Usage: set <${L.SETTING_KEYS.join('|')}> <value>`);
    },
    newsession(rest) {
      const first = /^(\S+)/.exec(rest.trim());
      const clean = Boolean(first) && first[1].toLowerCase() === 'clean';
      if (first && !clean) return fail('Usage: newsession [clean], optionally followed by the new queue (messages separated by a line containing only ---). "clean" replaces the queue; without it the queue is kept.');
      const body = clean ? rest.trim().slice(first[1].length) : '';
      return ok({ type: 'newsession', clean, texts: L.parseQueueText(body) });
    },
  };

  // Turns a Zulip message body into a command object, or an { ok: false,
  // error } the bot can send back. `tab` is the optional "@label" prefix.
  function parseCommand(raw) {
    let text = String(raw === undefined || raw === null ? '' : raw).replace(/\r\n?/g, '\n').trim();
    text = text.replace(MENTION, '').replace(/^!/, '').trimStart();
    let tab = null;
    const ref = TAB_REF.exec(text);
    if (ref) {
      tab = ref[1];
      text = text.slice(ref[0].length);
    }
    const m = COMMAND.exec(text);
    if (!m) return fail('Say `help` to see the commands.');
    const word = m[1].toLowerCase();
    const name = ALIASES[word] || word;
    const rest = text.slice(m[0].length).replace(/^[ \t]+/, '').replace(/^\n/, '');
    let parsed;
    if (PLAIN.has(name)) parsed = rest.trim() && name !== 'help' ? fail(`"${name}" takes no arguments. Say \`help\` for usage.`) : ok({ type: name });
    else if (BUILDERS[name]) parsed = BUILDERS[name](rest);
    else parsed = fail(`Unknown command "${word}". Say \`help\` to see the commands.`);
    return parsed.ok ? { ...parsed, tab } : parsed;
  }

  Object.assign(L.bot, { parseCommand });
})(globalThis);
