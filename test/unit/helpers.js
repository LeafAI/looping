import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { JSDOM, VirtualConsole } from 'jsdom';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

export function loadLooping(files, extra = {}) {
  const context = vm.createContext({ URL, URLSearchParams, TextEncoder, btoa, atob, Uint8Array, FormData, Blob, AbortController, setTimeout, clearTimeout, console, ...extra });
  context.globalThis = context;
  for (const f of files) runSource(f, context);
  return context.Looping;
}

export const BOT_FILES = [
  'src/common.js', 'src/queue.js', 'src/sites.js', 'src/snapshot.js', 'src/bot/config.js', 'src/bot/zulip.js', 'src/bot/parse.js',
  'src/bot/format.js', 'src/bot/tabs.js', 'src/bot/handlers.js', 'src/bot/bot.js', 'src/bot/notify.js',
];

export const plain = (v) => JSON.parse(JSON.stringify(v));

export function runSource(file, context) {
  const path = join(root, file);
  // A file:// URL filename lets Node attribute coverage to the real source file.
  new vm.Script(readFileSync(path, 'utf8'), { filename: pathToFileURL(path).href }).runInContext(context);
}

export const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

export function createChrome({ tabId = 1 } = {}) {
  const data = {};
  const messageListeners = [];
  const sent = [];
  const pick = (keys) => {
    if (keys === null || keys === undefined) return { ...data };
    const list = Array.isArray(keys) ? keys : [keys];
    return Object.fromEntries(list.filter((k) => k in data).map((k) => [k, clone(data[k])]));
  };
  const chrome = {
    storage: {
      local: {
        get: async (keys) => {
          if (chrome.runtime.id === undefined) throw new Error('Extension context invalidated.');
          return pick(keys);
        },
        set: async (obj) => {
          if (chrome.runtime.id === undefined) throw new Error('Extension context invalidated.');
          for (const [k, v] of Object.entries(obj)) data[k] = clone(v);
        },
        remove: async (keys) => {
          for (const k of Array.isArray(keys) ? keys : [keys]) delete data[k];
        },
      },
    },
    runtime: {
      id: 'test-extension-id',
      sendMessage: async (msg) => {
        if (chrome.runtime.id === undefined) throw new Error('Extension context invalidated.');
        sent.push(msg);
        return msg.type === 'looping/whoami' ? { tabId } : { ok: true };
      },
      onMessage: {
        addListener: (fn) => messageListeners.push(fn),
        removeListener: (fn) => {
          const i = messageListeners.indexOf(fn);
          if (i >= 0) messageListeners.splice(i, 1);
        },
      },
    },
  };
  const invalidate = () => { chrome.runtime.id = undefined; };
  return { chrome, data, sent, messageListeners, invalidate };
}

export const settle = (ms = 15) => new Promise((r) => setTimeout(r, ms));

export async function waitFor(fn, what = 'condition', ms = 4000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timeout waiting for ${what}`);
    await settle(5);
  }
}

// jsdom has no layout: stub the geometry the adapters rely on for visibility.
function stubLayout(window) {
  const hidden = (el) => el.hidden || el.style.display === 'none';
  Object.defineProperty(window.HTMLElement.prototype, 'offsetWidth', {
    configurable: true,
    get() {
      return hidden(this) ? 0 : 100;
    },
  });
  // jsdom has no innerText; mimic the browser's rule of skipping hidden content.
  const visibleText = (node) => {
    if (node.nodeType === 3) return node.textContent;
    if (node.nodeType !== 1 || hidden(node)) return '';
    return [...node.childNodes].map(visibleText).join('');
  };
  Object.defineProperty(window.HTMLElement.prototype, 'innerText', {
    configurable: true,
    get() {
      return visibleText(this);
    },
  });
  window.HTMLElement.prototype.getClientRects = function () {
    return hidden(this) ? [] : [{}];
  };
  window.Element.prototype.getBoundingClientRect = () => ({ width: 300, height: 40, top: 0, left: 0, right: 300, bottom: 100 });
}

export function createEnv({ url = 'https://chatgpt.com/c/abc', body = '', tabId = 1, scripts = [] } = {}) {
  const dom = new JSDOM(`<!doctype html><html><body>${body}</body></html>`, {
    url,
    runScripts: 'outside-only',
    pretendToVisual: true,
    virtualConsole: new VirtualConsole(),
  });
  const { window } = dom;
  const context = dom.getInternalVMContext();
  stubLayout(window);

  const fake = createChrome({ tabId });
  window.chrome = fake.chrome;

  const intervals = [];
  window.setInterval = (fn, ms) => intervals.push({ fn, ms });
  // Timeouts (used by sleep()) fire on the next macrotask instead of waiting.
  window.setTimeout = (fn) => setTimeout(fn, 0);

  const env = {
    window,
    document: window.document,
    context,
    now: 1_800_000_000_000,
    ...fake,
    intervals,
    advance(ms) {
      env.now += ms;
    },
    async tick() {
      const entry = intervals.find((i) => i.ms === 1000);
      if (!entry) throw new Error('engine tick was never scheduled');
      await entry.fn();
      await settle();
    },
    async render() {
      await intervals.find((i) => i.ms === 500).fn();
      await settle();
    },
    command(type) {
      return new Promise((resolveCmd) => {
        const handled = fake.messageListeners.some((l) => l({ type }, {}, resolveCmd) === true);
        if (!handled) resolveCmd(undefined);
      });
    },
    run: () => clone(fake.data[`run:${tabId}`]),
    setCfg: (cfg) => fake.chrome.storage.local.set({ [`cfg:${tabId}`]: cfg }),
    load: (...files) => files.forEach((f) => runSource(f, context)),
  };
  window.Date.now = () => env.now;
  env.load(...scripts);
  return env;
}

export const ENGINE_SCRIPTS = ['src/common.js', 'src/queue.js', 'src/snapshot.js', 'src/adapters.js', 'src/content.js'];

// Minimal ChatGPT-shaped page. `accept` decides whether the send button works.
export const CHAT_BODY = `
  <main id="thread"></main>
  <form>
    <textarea id="prompt-textarea"></textarea>
    <button type="button" data-testid="send-button">Send</button>
  </form>
  <a data-testid="create-new-chat-button" href="#new">New chat</a>`;

export function installChatPage(env, { accept = true } = {}) {
  const { document } = env;
  const thread = document.getElementById('thread');
  const box = document.getElementById('prompt-textarea');
  const page = {
    accept,
    newChats: 0,
    allSent: [],
    userMessages: () => [...document.querySelectorAll('[data-message-author-role="user"]')].map((e) => e.textContent),
    typing: () => document.querySelector('[data-testid="stop-button"]') !== null,
    finishReply() {
      document.querySelector('[data-testid="stop-button"]')?.remove();
      const bot = document.createElement('div');
      bot.setAttribute('data-message-author-role', 'assistant');
      bot.textContent = 'ok';
      thread.append(bot);
    },
    showNotice(text) {
      const n = document.createElement('div');
      n.setAttribute('role', 'alert');
      n.id = 'notice';
      n.textContent = text;
      document.body.append(n);
    },
  };
  document.querySelector('[data-testid="send-button"]').addEventListener('click', () => {
    if (!page.accept) return;
    const msg = document.createElement('div');
    msg.setAttribute('data-message-author-role', 'user');
    msg.textContent = box.value;
    page.allSent.push(box.value);
    thread.append(msg);
    box.value = '';
    const stop = document.createElement('button');
    stop.setAttribute('data-testid', 'stop-button');
    document.body.append(stop);
  });
  // Like the real site: a new chat starts at "/" and only gets its /c/<id>
  // URL once the first message has been sent.
  page.openedPath = null;
  page.assignIdOnFirstMessage = null;
  document.querySelector('[data-testid="send-button"]').addEventListener('click', () => {
    if (page.accept && page.assignIdOnFirstMessage) {
      env.window.history.pushState({}, '', `/c/${page.assignIdOnFirstMessage}`);
      page.assignIdOnFirstMessage = null;
    }
  });
  document.querySelector('[data-testid="create-new-chat-button"]').addEventListener('click', (e) => {
    e.preventDefault();
    env.window.history.pushState({}, '', page.openedPath || '/');
    page.newChats += 1;
    thread.replaceChildren();
    document.getElementById('notice')?.remove();
    document.querySelector('[data-testid="stop-button"]')?.remove();
  });
  return page;
}

// A ChatGPT-shaped model picker. Like the Radix menus the real site uses it
// opens on pointerdown only (a bare click does nothing), closes on Escape, and
// shows a Thinking chip next to the composer while thinking is on.
//   levels   the level rows that appear once thinking is on
//   submenu  levels sit behind a Thinking time row instead of in the menu
export function installThinkingUi(env, { levels = ['Light', 'Standard', 'Extended', 'Heavy'], submenu = false, thinking = false, level = 'Standard' } = {}) {
  const { document } = env;
  const ui = { open: false, sub: false, thinking, level, opened: 0, picked: [] };
  const picker = document.createElement('button');
  picker.setAttribute('data-testid', 'model-switcher-dropdown-button');
  picker.textContent = 'ChatGPT';
  const chip = document.createElement('button');
  chip.id = 'think-chip';
  chip.textContent = 'Thinking';
  const menu = document.createElement('div');
  menu.setAttribute('role', 'menu');
  document.querySelector('form').append(picker);
  document.body.append(menu);

  const row = (text, onClick, checked) => {
    const el = document.createElement('div');
    el.setAttribute('role', 'menuitem');
    el.textContent = text;
    if (checked) el.setAttribute('aria-checked', 'true');
    el.addEventListener('click', () => {
      ui.picked.push(text);
      onClick();
    });
    menu.append(el);
  };
  const render = () => {
    menu.replaceChildren();
    if (ui.thinking) document.querySelector('form').append(chip);
    else chip.remove();
    if (!ui.open) return;
    const close = () => { ui.open = false; ui.sub = false; render(); };
    row('Auto', close);
    row('Thinking', () => { ui.thinking = true; close(); }, ui.thinking);
    if (!ui.thinking) return;
    if (submenu && !ui.sub) return row('Thinking time', () => { ui.sub = true; render(); });
    for (const name of levels) row(name, () => { ui.level = name; close(); }, ui.level === name);
  };
  picker.addEventListener('pointerdown', () => {
    ui.open = !ui.open;
    ui.sub = false;
    if (ui.open) ui.opened += 1;
    render();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { ui.open = false; ui.sub = false; render(); }
  });
  // A fresh chat starts with thinking off again, as on the real site.
  ui.reset = () => { ui.thinking = false; ui.level = 'Standard'; ui.open = false; render(); };
  render();
  return ui;
}

// grok.com model menu. The trigger is #model-select-trigger and its
// aria-label is "Model: <tier>". Each row is one line of "Name subtitle",
// the way the live menu reads when the subtitle is inline, and a locked tier
// also says "Requires SuperGrok". Opens on pointerdown, closes on Escape or
// on a choice. `stick: false` accepts the click but leaves the trigger unchanged.
export function installGrokPicker(env, {
  mode = 'Fast',
  locked = ['Auto', 'Expert', 'Heavy'],
  stick = true,
  modes = [
    ['Fast', 'Quick responses'],
    ['Build', 'Build apps and sites'],
    ['Auto', 'Chooses Fast or Expert'],
    ['Expert', 'Thinks hard \u00b7 Grok 4.7'],
    ['Heavy', 'Team of Experts \u00b7 Grok 4.7'],
  ],
} = {}) {
  const { document } = env;
  const ui = { mode, open: false, opened: 0, picked: [] };
  const trigger = document.createElement('button');
  trigger.id = 'model-select-trigger';
  trigger.type = 'button';
  const menu = document.createElement('div');
  menu.setAttribute('role', 'menu');
  document.body.append(trigger, menu);

  const paintTrigger = () => {
    trigger.textContent = ui.mode;
    trigger.setAttribute('aria-label', `Model: ${ui.mode}`);
  };
  const render = () => {
    menu.replaceChildren();
    if (!ui.open) return;
    for (const [name, subtitle] of modes) {
      const el = document.createElement('div');
      el.setAttribute('role', 'menuitemradio');
      const lockedRow = locked.includes(name);
      el.textContent = lockedRow ? `${name} ${subtitle} Requires SuperGrok` : `${name} ${subtitle}`;
      if (ui.mode === name) el.setAttribute('aria-checked', 'true');
      el.addEventListener('click', () => {
        if (lockedRow) return;
        ui.picked.push(name);
        if (!stick) return;
        ui.mode = name;
        ui.open = false;
        paintTrigger();
        render();
      });
      menu.append(el);
    }
  };
  trigger.addEventListener('pointerdown', () => {
    ui.open = !ui.open;
    if (ui.open) ui.opened += 1;
    render();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && ui.open) {
      ui.open = false;
      render();
    }
  });
  paintTrigger();
  render();
  return ui;
}
