(function (root) {
  'use strict';
  const L = root.Looping;
  if (!L || L.applyQueueOp) return;

  const MAX_QUEUE = 200;
  const MAX_TEXT = 8000;

  const bool = (v) => {
    const s = String(v).trim().toLowerCase();
    if (['on', 'true', 'yes', '1', 'y'].includes(s)) return true;
    if (['off', 'false', 'no', '0', 'n'].includes(s)) return false;
    return null;
  };

  // Remote-settable options. `key` is the cfg field, `type` drives validation.
  const SETTINGS = {
    interval: { key: 'intervalSec', type: 'int', min: 1, max: 86400 },
    rounds: { key: 'maxRounds', type: 'int', min: 0, max: 100000 },
    persession: { key: 'roundsPerSession', type: 'int', min: 0, max: 100000 },
    cycle: { key: 'cycle', type: 'bool' },
    newchat: { key: 'autoNewChat', type: 'bool' },
    label: { key: 'label', type: 'label' },
    think: { key: 'thinkMode', type: 'bool' },
    thinkmax: { key: 'thinkMax', type: 'bool' },
  };

  const fail = (error) => ({ ok: false, error });

  function cleanText(text) {
    const t = String(text === undefined || text === null ? '' : text).trim();
    if (!t) return { error: 'The message is empty.' };
    if (t.length > MAX_TEXT) return { error: `The message is too long (${t.length} > ${MAX_TEXT} characters).` };
    return { text: t };
  }

  function position(value, max, what) {
    const n = Number(value);
    if (!Number.isInteger(n) || n < 1 || n > max) {
      return { error: max ? `${what} must be a number from 1 to ${max}.` : 'The queue is empty.' };
    }
    return { n };
  }

  // The run keeps `index` (next message to send) and `lastIndex` as positions.
  // After the queue changes they must keep pointing at the same messages, or
  // removing an item before the pointer would silently skip or repeat one.
  function repoint(oldQueue, run, newQueue) {
    const n = newQueue.length;
    if (!n) return { index: 0, lastIndex: 0 };
    const oldLen = oldQueue.length;
    const oldNext = oldLen ? (run.index || 0) % oldLen : 0;
    const nextId = oldQueue[oldNext] && oldQueue[oldNext].id;
    let index = newQueue.findIndex((i) => i.id === nextId);
    if (index < 0) index = Math.min(oldNext, n) % n;
    const oldLast = run.lastIndex || 0;
    const lastId = oldQueue[oldLast] && oldQueue[oldLast].id;
    let lastIndex = newQueue.findIndex((i) => i.id === lastId);
    if (lastIndex < 0) lastIndex = Math.min(oldLast, n - 1);
    return { index, lastIndex };
  }

  const withQueue = (cfg, queue) => ({ ...cfg, queue });

  function opAdd(cfg, op) {
    const t = cleanText(op.text);
    if (t.error) return fail(t.error);
    if (cfg.queue.length >= MAX_QUEUE) return fail(`The queue is full (${MAX_QUEUE} messages).`);
    const item = { id: L.uid(), text: t.text };
    let n = cfg.queue.length + 1;
    if (op.position !== undefined) {
      const at = position(op.position, cfg.queue.length + 1, 'Position');
      if (at.error) return fail(at.error);
      n = at.n;
    }
    const queue = [...cfg.queue.slice(0, n - 1), item, ...cfg.queue.slice(n - 1)];
    return { queue, info: { index: n, text: item.text } };
  }

  function opRemove(cfg, op) {
    const at = position(op.index, cfg.queue.length, 'Message number');
    if (at.error) return fail(at.error);
    return { queue: cfg.queue.filter((_, i) => i !== at.n - 1), info: { index: at.n, text: cfg.queue[at.n - 1].text } };
  }

  function opEdit(cfg, op) {
    const at = position(op.index, cfg.queue.length, 'Message number');
    if (at.error) return fail(at.error);
    const t = cleanText(op.text);
    if (t.error) return fail(t.error);
    const queue = cfg.queue.map((item, i) => (i === at.n - 1 ? { ...item, text: t.text } : item));
    return { queue, info: { index: at.n, text: t.text, previous: cfg.queue[at.n - 1].text } };
  }

  function opMove(cfg, op) {
    const len = cfg.queue.length;
    const from = position(op.from, len, 'From');
    if (from.error) return fail(from.error);
    const to = position(op.to, len, 'To');
    if (to.error) return fail(to.error);
    const queue = cfg.queue.slice();
    const [item] = queue.splice(from.n - 1, 1);
    queue.splice(to.n - 1, 0, item);
    return { queue, info: { from: from.n, to: to.n, text: item.text } };
  }

  function opReplace(cfg, op) {
    const texts = Array.isArray(op.texts) ? op.texts : [];
    if (texts.length > MAX_QUEUE) return fail(`Too many messages (${texts.length} > ${MAX_QUEUE}).`);
    const queue = [];
    for (const raw of texts) {
      const t = cleanText(raw);
      if (t.error) return fail(t.error);
      queue.push({ id: L.uid(), text: t.text });
    }
    return { queue, info: { count: queue.length } };
  }

  const QUEUE_OPS = {
    add: opAdd,
    remove: opRemove,
    edit: opEdit,
    move: opMove,
    replace: opReplace,
    clear: () => ({ queue: [], info: { count: 0 } }),
  };

  function opSet(cfg, op) {
    const spec = SETTINGS[String(op.key || '').toLowerCase()];
    if (!spec) return fail(`Unknown setting "${op.key}". Use: ${Object.keys(SETTINGS).join(', ')}.`);
    let value;
    if (spec.type === 'int') {
      const n = Number(String(op.value).trim());
      if (!Number.isInteger(n) || n < spec.min || n > spec.max) return fail(`${op.key} must be a whole number from ${spec.min} to ${spec.max}.`);
      value = n;
    } else if (spec.type === 'bool') {
      value = bool(op.value);
      if (value === null) return fail(`${op.key} must be on or off.`);
    } else {
      value = String(op.value === undefined ? '' : op.value).trim();
      if (value && !/^[A-Za-z0-9_.-]{1,24}$/.test(value)) return fail('A label may only use letters, digits, "_", "." and "-" (up to 24 characters).');
    }
    return { cfg: { ...cfg, [spec.key]: value }, info: { key: String(op.key).toLowerCase(), value } };
  }

  // Pure: returns { ok, cfg, runPatch, info } or { ok: false, error }.
  function applyQueueOp(cfg, run, op) {
    const type = op && op.type;
    if (type === 'set') {
      const res = opSet(cfg, op);
      return res.error ? fail(res.error) : { ok: true, cfg: res.cfg, runPatch: {}, info: res.info };
    }
    const handler = QUEUE_OPS[type];
    if (!handler) return fail(`Unknown queue operation "${type}".`);
    const res = handler(cfg, op);
    if (res.ok === false) return res;
    const runPatch = type === 'replace' || type === 'clear' ? { index: 0, lastIndex: 0 } : repoint(cfg.queue, run || {}, res.queue);
    return { ok: true, cfg: withQueue(cfg, res.queue), runPatch, info: res.info };
  }

  Object.assign(L, { applyQueueOp, SETTING_KEYS: Object.keys(SETTINGS), MAX_QUEUE, MAX_TEXT });
})(globalThis);
