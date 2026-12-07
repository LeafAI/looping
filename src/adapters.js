(function (root) {
  'use strict';
  const L = root.Looping;
  if (!L || L.adapters) return;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const OVERLAY_ID = 'looping-overlay-host';

  // ---------------------------------------------------------------- helpers

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    if (!(el.offsetWidth || el.offsetHeight || el.getClientRects().length)) return false;
    return getComputedStyle(el).visibility !== 'hidden';
  }

  function queryAll(selectors, scope) {
    const out = [];
    for (const sel of selectors) {
      try {
        out.push(...(scope || document).querySelectorAll(sel));
      } catch (_) {
        /* invalid selector for this engine: skip */
      }
    }
    return out;
  }

  function firstVisible(selectors, scope) {
    for (const sel of selectors) {
      let list;
      try {
        list = (scope || document).querySelectorAll(sel);
      } catch (_) {
        continue;
      }
      for (const el of list) if (isVisible(el)) return el;
    }
    return null;
  }

  function isTextControl(el) {
    return el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement;
  }

  function readText(el) {
    if (!el) return '';
    return isTextControl(el) ? el.value : el.innerText || el.textContent || '';
  }

  const norm = (s) => String(s).replace(/\s+/g, ' ').trim();

  function isEnabled(btn) {
    return !btn.disabled && btn.getAttribute('aria-disabled') !== 'true';
  }

  // -------------------------------------------------------------- providers

  const COMMON_STOP = [
    'button[data-testid*="stop" i]',
    'button[aria-label*="stop" i]',
    '[role="button"][aria-label*="stop" i]',
    'button[title*="stop" i]',
    'button[aria-label*="停止"]',
    'button[aria-label*="终止"]',
  ];

  const NEW_CHAT_TEXT = /^(start (a )?new (chat|conversation)|new (chat|conversation)|开始新(的)?(对话|会话)|新对话|新建对话|开启新对话|新会话|新建会话)$/i;

  // Selectors drift as sites ship UI changes; everything site-specific lives
  // in this table so it is the only thing to patch.
  const PROVIDERS = [
    {
      id: 'chatgpt',
      name: 'ChatGPT',
      hosts: ['chatgpt.com', 'chat.openai.com'],
      composer: ['#prompt-textarea', 'div.ProseMirror[contenteditable="true"]', 'textarea[name="prompt-textarea"]'],
      send: [
        'button[data-testid="send-button"]',
        'button#composer-submit-button',
        'button[aria-label="Send prompt"]',
        'button[aria-label*="Send" i]',
      ],
      stop: ['button[data-testid="stop-button"]', 'button[aria-label="Stop streaming"]'],
      newChat: ['a[data-testid="create-new-chat-button"]', 'button[data-testid="create-new-chat-button"]'],
      newChatUrl: '/',
      messages: ['[data-message-author-role]', 'article[data-testid^="conversation-turn"]'],
      activity: false,
      // Thinking mode lives in the model picker (and, in some versions, the
      // composer's "+" menu). `pill` means the composer shows a chip while it
      // is on. See "thinking" below for how each field is used.
      think: {
        pill: true,
        control: /^(extended )?think(ing)?\b|^reasoning\b|^思考/i,
        menus: [
          'button[data-testid="model-switcher-dropdown-button"]',
          'button[aria-label^="Model selector" i]',
          'button[data-testid="composer-plus-btn"]',
          'button[aria-label*="Add files and more" i]',
        ],
        enableItem: /^(?!.*\b(time|effort|level|duration)\b).*\b(think(ing)?( longer)?|reasoning)\b|^(深度)?思考$/i,
        levelItem: /\b(time|effort|level)\b|思考(时长|强度|程度|时间)/i,
        levels: true,
      },
    },
    {
      id: 'gemini',
      name: 'Gemini',
      hosts: ['gemini.google.com'],
      composer: ['rich-textarea .ql-editor', 'div.ql-editor[contenteditable="true"]', 'div[contenteditable="true"][role="textbox"]'],
      send: ['button.send-button', 'button[aria-label*="Send message" i]', 'button[aria-label*="Send" i]'],
      stop: ['button.stop', 'button[aria-label*="Stop" i]'],
      newChat: ['a[href="/app"]', '[data-test-id="new-chat-button"] a', 'side-nav-action-button a'],
      newChatUrl: '/app',
      messages: ['user-query', 'model-response'],
      activity: false,
    },
    {
      id: 'deepseek',
      name: 'DeepSeek',
      hosts: ['chat.deepseek.com'],
      composer: ['textarea#chat-input', 'textarea[placeholder]', 'textarea'],
      send: ['div[role="button"][aria-disabled="false"]'],
      stop: [],
      newChat: [],
      newChatUrl: '/',
      messages: [],
      activity: true,
      // DeepSeek has an on/off "DeepThink" button and no levels.
      think: { control: /^(deep ?think|深度思考)/i, levels: false },
    },
    {
      id: 'claude',
      name: 'Claude',
      hosts: ['claude.ai'],
      composer: ['div.ProseMirror[contenteditable="true"]', 'div[contenteditable="true"][role="textbox"]'],
      send: ['button[aria-label="Send message"]', 'button[aria-label*="Send" i]'],
      stop: ['button[aria-label="Stop response"]'],
      newChat: ['a[href="/new"]'],
      newChatUrl: '/new',
      messages: ['[data-testid="user-message"]', '.font-claude-message', '.font-claude-response'],
      activity: false,
    },
    {
      id: 'grok',
      name: 'Grok',
      hosts: ['grok.com'],
      composer: ['div.tiptap.ProseMirror[contenteditable="true"]', 'textarea', 'div[contenteditable="true"]'],
      send: ['button[type="submit"]', 'button[aria-label*="Submit" i]', 'button[aria-label*="Send" i]'],
      stop: [],
      newChat: [],
      newChatUrl: '/',
      messages: [],
      activity: true,
      // Grok has no thinking switch: the model picker's tiers are the levels.
      // Fast, Build and Auto do not count as thinking (Auto only sometimes
      // routes to a thinking model). Expert is the lowest tier that thinks
      // and Heavy the highest. A row the account cannot use says
      // "Requires SuperGrok" and is skipped. Names match the start of the
      // label, so a subtitle ("Thinks hard") can share the line.
      think: {
        menus: ['#model-select-trigger', 'button[aria-label^="Model:" i]'],
        order: [/^fast\b/i, /^build\b/i, /^auto\b/i, /^expert\b/i, /^heavy\b/i],
        thinkAt: 3,
        locked: /requires|upgrade|subscribe/i,
        levels: true,
      },
    },
    {
      id: 'kimi',
      name: 'Kimi',
      hosts: ['kimi.com', 'www.kimi.com'],
      composer: ['div.chat-input-editor[contenteditable="true"]', 'div[contenteditable="true"]', 'textarea'],
      send: ['div.send-button', 'button[aria-label*="Send" i]'],
      stop: [],
      newChat: [],
      newChatUrl: '/',
      messages: [],
      activity: true,
    },
  ];

  const GENERIC = {
    id: 'generic',
    name: 'Generic chat page',
    hosts: [],
    composer: null,
    send: null,
    stop: [],
    newChat: [],
    newChatUrl: '/',
    messages: [],
    activity: true,
  };

  function genericComposer() {
    const cands = queryAll(['textarea', '[contenteditable="true"]', '[role="textbox"]', 'input[type="text"]']).filter(
      (el) => isVisible(el) && !el.closest('#' + OVERLAY_ID) && el.getBoundingClientRect().width > 120,
    );
    cands.sort((a, b) => b.getBoundingClientRect().bottom - a.getBoundingClientRect().bottom);
    return cands[0] || null;
  }

  function genericSendButton(composer) {
    let scope = composer && (composer.closest('form') || composer.parentElement);
    for (let i = 0; scope && i < 4; i++, scope = scope.parentElement) {
      const buttons = queryAll(['button', '[role="button"]'], scope).filter(isVisible);
      const hit = buttons.find((b) => {
        const label = `${b.getAttribute('aria-label') || ''} ${b.title || ''} ${b.getAttribute('data-testid') || ''}`;
        return /send|submit|发送|发出/i.test(label) || b.type === 'submit';
      });
      if (hit) return hit;
    }
    return null;
  }

  function pickProvider() {
    const host = location.hostname;
    return PROVIDERS.find((p) => p.hosts.includes(host)) || GENERIC;
  }

  // Binds a provider definition to concrete DOM queries.
  function bind(def) {
    const stopSelectors = def.stop.concat(COMMON_STOP);
    const bound = {
      id: def.id,
      name: def.name,
      activity: def.activity,
      messageSelectors: def.messages,
      think: def.think || null,
      thinkingOn: () => thinkingState(bound),
      composer: () => (def.composer ? firstVisible(def.composer) : genericComposer()),
      sendButton: (composer) => {
        if (!def.send) return genericSendButton(composer);
        const el = firstVisible(def.send);
        return el && isEnabled(el) ? el : null;
      },
      stopButton: () => firstVisible(stopSelectors),
      messageCount: () => queryAll(def.messages).length,
      newChatUrl: () => new URL(def.newChatUrl, location.origin).href,
      // The button inside the context-full notice is tried first: it is the one
      // the site itself offers for this situation, and it keeps working when the
      // sidebar link's markup changes.
      startNewChat: () => {
        const el = findNewChatByText(true) || firstVisible(def.newChat) || findNewChatByText(false);
        if (!el) return 'navigate';
        el.click();
        return 'clicked';
      },
      fullNotice: (extraText) => detectFull(bound, extraText, firstVisible(def.composer || [])),
    };
    return bound;
  }

  const labelOf = (n) => (n.getAttribute('aria-label') || n.innerText || '').replace(/\s+/g, ' ').trim();

  const NOTICE_BOX_MAX = 700;

  // The smallest ancestor that holds both this button and a context-full
  // message, with the size of its text. Null when there is none nearby.
  function noticeAround(button) {
    let box = button.parentElement;
    for (let depth = 0; box && depth < 8; depth++, box = box.parentElement) {
      const text = (box.innerText || '').replace(/\s+/g, ' ');
      if (text.length > NOTICE_BOX_MAX) return null;
      if (FULL_PATTERNS.some((p) => p.test(text))) return { box, size: text.length };
    }
    return null;
  }

  // Of all the new-chat buttons, the one inside a context-full notice. A
  // sidebar link can share a page-level region with the notice, so "has the
  // notice somewhere around it" is not enough: the button whose own enclosing
  // region is the smallest is the one that belongs to the notice.
  function newChatInNotice(nodes) {
    let best = null;
    for (const n of nodes) {
      const near = noticeAround(n);
      if (near && (!best || near.size < best.size)) best = { node: n, size: near.size };
    }
    return best && best.node;
  }

  function findNewChatByText(inNotice) {
    const nodes = queryAll(['a', 'button', '[role="button"]'])
      .filter((n) => isVisible(n) && !n.closest('#' + OVERLAY_ID))
      .filter((n) => {
        const label = labelOf(n);
        return label.length < 40 && NEW_CHAT_TEXT.test(label);
      });
    return (inNotice ? newChatInNotice(nodes) : nodes[0]) || null;
  }

  // ---------------------------------------------------- context-full detection

  const FULL_PATTERNS = [
    /maximum length for this conversation/i,
    /conversation (is|has become|has gotten) too long/i,
    /conversation (has )?reached (its|the) (maximum|max|length)/i,
    /(context|conversation) (window|length|limit) (has been |was |is )?(reached|exceeded|full)/i,
    /(reached|hit|exceeded) (the |its |your )?(conversation |chat )?length limit/i,
    /start a new (chat|conversation) to continue/i,
    /continue (this )?(in|with) a new (chat|conversation)/i,
    /对话(已)?(过长|达到.{0,6}上限)/,
    /上下文(长度)?(已)?(超|达)/,
    /长度(已)?(超出|超过|达到).{0,4}(限制|上限)/,
    /请(开启|新建|开始)新(的)?(对话|会话)/,
  ];

  const NOTICE_SELECTOR = [
    '[role="alert"]',
    '[role="status"]',
    '[aria-live]',
    '[data-testid*="error" i]',
    '[data-testid*="limit" i]',
    '[data-testid*="toast" i]',
    '[class*="toast" i]',
    '[class*="error" i]',
    '[class*="banner" i]',
    '[class*="notice" i]',
    '[class*="warning" i]',
  ].join(',');

  function compileExtra(text) {
    return String(text || '')
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean)
      .map((line) => {
        try {
          return new RegExp(line, 'i');
        } catch (_) {
          return new RegExp(line.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
        }
      });
  }

  // Reads an area's visible text with any chat messages inside it removed, so
  // a wrapper that also contains the thread cannot trigger on quoted phrases.
  function textWithoutMessages(area, provider) {
    if (!provider.messageSelectors.length || !queryAll(provider.messageSelectors, area).length) {
      return (area.innerText || '').trim();
    }
    const copy = area.cloneNode(true);
    queryAll(provider.messageSelectors, copy).forEach((n) => n.remove());
    return (copy.innerText || copy.textContent || '').trim();
  }

  // Only looks at notice-like UI and the area around the composer, never at
  // conversation messages, so a chat that merely *discusses* the phrase does
  // not trigger a false positive.
  function detectFull(provider, extraText, composer) {
    const pats = FULL_PATTERNS.concat(compileExtra(extraText));
    const test = (text) => pats.some((p) => p.test(text));
    const inMessage = (el) => provider.messageSelectors.some((sel) => el.closest(sel));

    const nodes = Array.from(document.querySelectorAll(NOTICE_SELECTOR)).slice(0, 300);
    for (const el of nodes) {
      if (el.closest('#' + OVERLAY_ID) || inMessage(el) || !isVisible(el)) continue;
      const text = (el.innerText || '').trim();
      if (text && text.length < 500 && test(text)) return text.slice(0, 120);
    }

    if (composer) {
      const area = (composer.closest('form') || composer).parentElement;
      const text = area && isVisible(area) && !inMessage(area) ? textWithoutMessages(area, provider) : '';
      if (text && text.length < 1200 && test(text)) return text.slice(0, 120);
    } else {
      const tail = (document.body.innerText || '').slice(-1000);
      if (test(tail)) return tail.slice(-120).trim();
    }
    return null;
  }

  // ----------------------------------------------------------------- sending

  function selectAll(el) {
    const sel = getSelection();
    const range = document.createRange();
    range.selectNodeContents(el);
    sel.removeAllRanges();
    sel.addRange(range);
  }

  function insertByExec(el, text) {
    document.execCommand('insertText', false, text);
  }

  function insertByPaste(el, text) {
    const dt = new DataTransfer();
    dt.setData('text/plain', text);
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  }

  const holdsText = (el, text) => norm(readText(el)).includes(norm(text).slice(0, 40));

  async function setComposerText(el, text) {
    el.focus();
    if (isTextControl(el)) {
      const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, text);
      el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      await sleep(120);
      return holdsText(el, text);
    }
    const strategies = text.includes('\n') ? [insertByPaste, insertByExec] : [insertByExec, insertByPaste];
    for (const insert of strategies) {
      selectAll(el);
      document.execCommand('delete');
      insert(el, text);
      await sleep(180);
      if (holdsText(el, text)) return true;
    }
    return false;
  }

  function pressEnter(el) {
    const init = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true };
    el.dispatchEvent(new KeyboardEvent('keydown', init));
    el.dispatchEvent(new KeyboardEvent('keypress', init));
    el.dispatchEvent(new KeyboardEvent('keyup', init));
  }

  // Returns true when sent, 'draft' when the user has unsent text we refuse to
  // overwrite, 'no-composer', or false when the page did not accept the message.
  async function sendMessage(provider, text, opts) {
    const composer = provider.composer();
    if (!composer) return 'no-composer';
    if (readText(composer).trim() && !(opts && opts.force)) return 'draft';
    if (!(await setComposerText(composer, text))) return false;

    let button = null;
    for (let i = 0; i < 30 && !button; i++) {
      button = provider.sendButton(composer);
      if (!button) await sleep(100);
    }
    if (button) button.click();
    else pressEnter(composer);

    for (let i = 0; i < 40; i++) {
      await sleep(150);
      if (provider.stopButton()) return true;
      const current = provider.composer();
      if (!current || !readText(current).trim()) return true;
    }
    return false;
  }

  // ----------------------------------------------------------------- thinking
  //
  // Optional: turn the site's thinking / reasoning mode on and raise it to the
  // highest level the site offers. This works from visible labels and ARIA
  // state, never from generated class names, because those change the most.
  //
  // A provider's `think` entry says how:
  //   control     label of the composer button that shows or switches thinking
  //   pill        true when `control` is a chip that only exists while it is on
  //               (so it can be read but not clicked); false for a real toggle
  //   menus       selectors of buttons that open a menu holding the options
  //   enableItem  label of the menu item that turns thinking on
  //   levelItem   label of a menu item that opens the level choices
  //   levels      whether the site has levels at all
  // A site whose model picker is the only control (Grok) sets `order` instead
  // of control / enableItem / levelItem:
  //   order       tier names, lowest to highest; each regex matches the
  //               start of the row label, so a subtitle may follow it
  //   thinkAt     index in `order` of the lowest tier that thinks
  //   locked      matches rows the account may not use
  // The picker button's own label ("Model: Fast") names the current tier, so
  // the menu is only opened when a change is needed.

  const MENU_ITEMS = '[role="menuitem"],[role="menuitemradio"],[role="menuitemcheckbox"],[role="option"],[role="radio"]';
  const CONTROLS = ['button', '[role="button"]', '[role="switch"]', '[role="checkbox"]'];
  const ON_CLASS = /(^|[\s_-])(selected|active|checked|pressed)($|[\s_-])/i;

  // Lowest to highest; a label ranks as the highest group it mentions.
  const LEVELS = [
    /\b(minimal|none)\b/i,
    /\b(light|low)\b|轻度/i,
    /\b(standard|medium|normal|default|balanced)\b|标准|普通|均衡/i,
    /\b(high|extended|extra)\b|延长|加长|深入/i,
    /\b(heavy|max|maximum|highest|ultra|xhigh|extreme)\b|最高|最大|极致|重度|超强/i,
  ];

  function levelRank(label) {
    let rank = -1;
    LEVELS.forEach((re, i) => {
      if (re.test(label)) rank = i;
    });
    return rank;
  }

  // First line of an element's text: a menu row is "Title" plus a description.
  function titleOf(el) {
    const first = String(el.innerText || el.textContent || '').split('\n').map(norm).find(Boolean);
    return first || norm(el.getAttribute('aria-label') || '');
  }

  function isChecked(el) {
    const state = (el.getAttribute('data-state') || '').toLowerCase();
    return (
      ['aria-checked', 'aria-pressed', 'aria-selected'].some((a) => el.getAttribute(a) === 'true') ||
      ['checked', 'on', 'active'].includes(state)
    );
  }

  const isOn = (el) => isChecked(el) || ON_CLASS.test(el.getAttribute('class') || '');

  // Rejects chat messages, our own overlay and anything inside a menu.
  function findControl(provider, pattern) {
    const hits = queryAll(CONTROLS).filter((el) => {
      if (!isVisible(el) || el.closest('#' + OVERLAY_ID) || el.matches(MENU_ITEMS)) return false;
      if (el.closest('[role="menu"],[role="listbox"]')) return false;
      if (provider.messageSelectors.some((sel) => el.closest(sel))) return false;
      return [titleOf(el), norm(el.getAttribute('aria-label') || '')].some((n) => n && n.length < 40 && pattern.test(n));
    });
    hits.sort((a, b) => b.getBoundingClientRect().bottom - a.getBoundingClientRect().bottom);
    return hits[0] || null;
  }

  // Without touching the page: true / false when it can be told, else null.
  function thinkingState(provider) {
    const spec = provider.think;
    if (!spec) return null;
    if (spec.order) {
      const tier = currentTier(spec);
      return tier ? tier.rank >= spec.thinkAt : null;
    }
    const control = findControl(provider, spec.control);
    if (!control) return null;
    return spec.pill ? true : isOn(control);
  }

  const visibleItems = () => queryAll([MENU_ITEMS]).filter((el) => isVisible(el) && !el.closest('#' + OVERLAY_ID));
  const rankedItems = () => visibleItems().filter((el) => levelRank(titleOf(el)) >= 0);

  // Polls with a fixed number of sleeps (not a clock) so it is easy to test.
  async function until(fn, ms = 1500, step = 80) {
    for (let i = 0, n = Math.ceil(ms / step); i <= n; i++) {
      const v = fn();
      if (v && (!Array.isArray(v) || v.length)) return v;
      if (i < n) await sleep(step);
    }
    return null;
  }

  // Menu triggers built on Radix (ChatGPT) open on pointerdown, not on click.
  function press(el) {
    const Pointer = typeof PointerEvent === 'function' ? PointerEvent : MouseEvent;
    const init = { bubbles: true, cancelable: true, button: 0, buttons: 1, pointerType: 'mouse', isPrimary: true };
    el.dispatchEvent(new Pointer('pointerdown', init));
    el.dispatchEvent(new MouseEvent('mousedown', init));
    el.dispatchEvent(new Pointer('pointerup', { ...init, buttons: 0 }));
    el.dispatchEvent(new MouseEvent('mouseup', { ...init, buttons: 0 }));
    el.click();
  }

  async function dismissMenus() {
    for (let i = 0; i < 3 && visibleItems().length; i++) {
      const target = document.activeElement || document.body;
      for (const type of ['keydown', 'keyup']) {
        target.dispatchEvent(new KeyboardEvent(type, { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true }));
      }
      await sleep(120);
    }
  }

  async function openMenu(trigger) {
    await dismissMenus();
    press(trigger);
    return (await until(visibleItems)) || [];
  }

  // Returns a short description of what happened, or null when it could not.
  async function enableThinking(provider, spec) {
    const control = findControl(provider, spec.control);
    if (control && spec.pill) return 'already on';
    if (control) {
      if (isOn(control)) return 'already on';
      control.click();
      await sleep(300);
      const after = findControl(provider, spec.control);
      return after && isOn(after) ? 'turned on' : null;
    }
    for (const selector of spec.menus || []) {
      const trigger = firstVisible([selector]);
      if (!trigger || !(await openMenu(trigger)).length) continue;
      const item = visibleItems().find((el) => spec.enableItem.test(titleOf(el)));
      if (!item) {
        await dismissMenus();
        continue;
      }
      const already = isChecked(item);
      if (!already) item.click();
      await sleep(300);
      await dismissMenus();
      return already ? 'already on' : 'turned on';
    }
    return null;
  }

  // Clicks the highest-ranked option of whichever menu is open.
  async function pickHighest() {
    const items = rankedItems();
    if (!items.length) return null;
    const best = items.reduce((a, b) => (levelRank(titleOf(b)) > levelRank(titleOf(a)) ? b : a));
    const name = titleOf(best);
    const already = isChecked(best);
    if (!already) best.click();
    await sleep(300);
    await dismissMenus();
    return already ? `"${name}" (already set)` : `"${name}"`;
  }

  async function raiseLevel(spec) {
    for (const selector of spec.menus || []) {
      const trigger = firstVisible([selector]);
      if (!trigger || !(await openMenu(trigger)).length) continue;
      if (!rankedItems().length && spec.levelItem) {
        const opener = visibleItems().find((el) => spec.levelItem.test(titleOf(el)));
        if (opener) {
          opener.click();
          await until(rankedItems);
        }
      }
      const done = await pickHighest();
      if (done) return done;
      await dismissMenus();
    }
    return null;
  }

  // "Expert Thinks hard" is Expert. "Heavy Team of Experts" is Heavy,
  // because the pattern has to match the start of the label, not a later word.
  function tierRank(spec, label) {
    const text = norm(label).replace(/^[^A-Za-z]+/, '');
    if (!text) return -1;
    return spec.order.findIndex((re) => re.test(text));
  }

  function tierWord(label) {
    const text = norm(label).replace(/^[^A-Za-z]+/, '');
    return text.split(/[^A-Za-z]+/)[0] || norm(label);
  }

  function currentTier(spec) {
    const trigger = firstVisible(spec.menus || []);
    if (!trigger) return null;
    const raws = [norm(trigger.getAttribute('aria-label') || ''), titleOf(trigger)].filter(Boolean);
    for (const raw of raws) {
      const label = raw.replace(/^[^:：]{1,20}[:：]\s*/, '');
      const rank = tierRank(spec, label);
      if (rank >= 0) return { trigger, label: tierWord(label), rank };
    }
    const fallback = (raws[0] || '').replace(/^[^:：]{1,20}[:：]\s*/, '');
    return { trigger, label: fallback, rank: -1 };
  }

  // Thinking mode by model tier: the lowest usable tier that thinks, or with
  // `max` the highest usable one. A tier the account is locked out of is never
  // clicked, and `final` tells the caller that retrying cannot help.
  async function applyTier(spec, max) {
    const current = currentTier(spec);
    if (!current) return { ok: false, detail: 'could not find the model picker' };
    if (current.rank >= spec.thinkAt && (!max || current.rank === spec.order.length - 1)) {
      return { ok: true, detail: `thinking already on (${current.label})` };
    }
    if (!(await openMenu(current.trigger)).length) return { ok: false, detail: 'could not open the model picker' };
    const rows = visibleItems()
      .map((el) => {
        const title = titleOf(el);
        let rank = tierRank(spec, title);
        let name = tierWord(title);
        if (rank < 0) {
          const aria = norm(el.getAttribute('aria-label') || '').replace(/^[^:：]{1,20}[:：]\s*/, '');
          rank = tierRank(spec, aria);
          if (rank >= 0) name = tierWord(aria);
        }
        return { el, name, rank, locked: Boolean(spec.locked && spec.locked.test(el.textContent || '')) };
      })
      .filter((row) => row.rank >= spec.thinkAt);
    const usable = rows.filter((row) => !row.locked);
    if (!usable.length) {
      await dismissMenus();
      const locked = rows.filter((row) => row.locked);
      return {
        ok: false,
        final: locked.length > 0,
        detail: locked.length ? `${locked.map((r) => r.name).join(', ')} need a paid plan on this account` : 'no thinking tier in the model picker',
      };
    }
    const best = usable.reduce((a, b) => ((max ? b.rank > a.rank : b.rank < a.rank) ? b : a));
    if (best.rank <= current.rank) {
      await dismissMenus();
      return { ok: true, detail: `already at the highest available tier (${current.label})` };
    }
    if (!isChecked(best.el)) best.el.click();
    await sleep(400);
    await dismissMenus();
    const after = currentTier(spec);
    if (after && after.rank === best.rank) return { ok: true, detail: `switched to ${best.name}` };
    return { ok: false, detail: `selected ${best.name} but the picker shows ${after ? after.label : 'nothing'}` };
  }

  // Never throws for a page it does not understand: the caller keeps looping
  // and just reports `detail`. `want.max` also asks for the highest level.
  async function applyThinking(provider, want) {
    const spec = provider.think;
    if (!spec) return { ok: false, unsupported: true, detail: `not supported on ${provider.name}` };
    if (spec.order) return applyTier(spec, Boolean(want && want.max));
    const enabled = await enableThinking(provider, spec);
    if (!enabled) {
      await dismissMenus();
      return { ok: false, detail: 'could not find the thinking control' };
    }
    const detail = `thinking ${enabled}`;
    if (!(want && want.max)) return { ok: true, detail };
    if (!spec.levels) return { ok: true, detail: `${detail}; no levels on ${provider.name}` };
    const level = await raiseLevel(spec);
    if (!level) return { ok: false, detail: `${detail}; could not find the level control` };
    return { ok: true, detail: `${detail}, level ${level}` };
  }

  L.adapters = {
    OVERLAY_ID,
    current: () => bind(pickProvider()),
    detectFull,
    applyThinking,
    thinkingState,
    levelRank,
    sendMessage,
    readText,
    sleep,
  };
})(globalThis);
