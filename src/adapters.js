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

  L.adapters = {
    OVERLAY_ID,
    current: () => bind(pickProvider()),
    detectFull,
    sendMessage,
    readText,
    sleep,
  };
})(globalThis);
