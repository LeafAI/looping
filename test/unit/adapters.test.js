import test from 'node:test';
import assert from 'node:assert/strict';
import { createEnv, ENGINE_SCRIPTS, CHAT_BODY, installChatPage, installThinkingUi, installGrokPicker } from './helpers.js';

const adapters = (env) => {
  env.load('src/common.js', 'src/adapters.js');
  return env.window.Looping.adapters;
};

test('current() picks the provider by hostname and falls back to generic', () => {
  const names = {
    'https://chatgpt.com/': 'ChatGPT',
    'https://chat.openai.com/': 'ChatGPT',
    'https://gemini.google.com/app': 'Gemini',
    'https://chat.deepseek.com/': 'DeepSeek',
    'https://claude.ai/new': 'Claude',
    'https://grok.com/': 'Grok',
    'https://www.kimi.com/': 'Kimi',
    'https://example.com/chat': 'Generic chat page',
  };
  for (const [url, name] of Object.entries(names)) {
    assert.equal(adapters(createEnv({ url })).current().name, name, url);
  }
});

test('composer, send and stop buttons are found with the ChatGPT selectors', () => {
  const env = createEnv({ body: CHAT_BODY });
  const p = adapters(env).current();
  assert.equal(p.composer().id, 'prompt-textarea');
  assert.ok(p.sendButton(p.composer()));
  assert.equal(p.stopButton(), null);
  env.document.body.insertAdjacentHTML('beforeend', '<button data-testid="stop-button">x</button>');
  assert.ok(p.stopButton());
});

test('a disabled send button is not returned', () => {
  const env = createEnv({ body: CHAT_BODY });
  const p = adapters(env).current();
  env.document.querySelector('[data-testid="send-button"]').disabled = true;
  assert.equal(p.sendButton(p.composer()), null);
});

test('hidden elements are ignored when locating the composer', () => {
  const env = createEnv({ body: CHAT_BODY });
  env.document.getElementById('prompt-textarea').style.display = 'none';
  assert.equal(adapters(env).current().composer(), null);
});

test('generic mode finds the lowest textarea and a send-like button', () => {
  const env = createEnv({
    url: 'https://example.com/',
    body: '<textarea id="top"></textarea><form><textarea id="bottom"></textarea><button aria-label="Send now">s</button></form>',
  });
  const p = adapters(env).current();
  const box = p.composer();
  assert.ok(box);
  assert.equal(p.sendButton(box).getAttribute('aria-label'), 'Send now');
});

test('generic mode returns null without a composer or send button', () => {
  const env = createEnv({ url: 'https://example.com/', body: '<p>nothing</p>' });
  const p = adapters(env).current();
  assert.equal(p.composer(), null);
  assert.equal(p.sendButton(null), null);
});

test('new-chat navigation uses the provider URL; click is preferred when a button exists', () => {
  const env = createEnv({ body: CHAT_BODY });
  const p = adapters(env).current();
  assert.equal(p.newChatUrl(), 'https://chatgpt.com/');
  assert.equal(p.startNewChat(), 'clicked');
  const bare = createEnv({ body: '<p>none</p>' });
  assert.equal(adapters(bare).current().startNewChat(), 'navigate');
});

test('new-chat button is also found by its visible text', () => {
  const env = createEnv({ url: 'https://chat.deepseek.com/', body: '<button>New chat</button><button>Other</button>' });
  assert.equal(adapters(env).current().startNewChat(), 'clicked');
  const zh = createEnv({ url: 'https://chat.deepseek.com/', body: '<div role="button">开启新对话</div>' });
  assert.equal(adapters(zh).current().startNewChat(), 'clicked');
});

test('detectFull recognises notices near the composer and in alert regions', () => {
  const env = createEnv({ body: CHAT_BODY });
  const a = adapters(env);
  const p = a.current();
  assert.equal(a.detectFull(p, '', p.composer()), null);
  env.document.body.insertAdjacentHTML('beforeend', '<div role="alert">You\'ve reached the maximum length for this conversation.</div>');
  assert.match(a.detectFull(p, '', p.composer()), /maximum length/);
});

test('detectFull also matches Chinese notices and user-supplied patterns', () => {
  const env = createEnv({ body: CHAT_BODY });
  const a = adapters(env);
  const p = a.current();
  env.document.body.insertAdjacentHTML('beforeend', '<div role="alert">对话过长，请开启新对话</div>');
  assert.ok(a.detectFull(p, '', p.composer()));
  const clean = createEnv({ body: CHAT_BODY + '<div role="alert">Quota Exhausted 42</div>' });
  const a2 = adapters(clean);
  const p2 = a2.current();
  assert.equal(a2.detectFull(p2, '', p2.composer()), null);
  assert.ok(a2.detectFull(p2, 'quota exhausted \\d+', p2.composer()), 'extra regex');
  assert.ok(a2.detectFull(p2, '(unbalanced[', p2.composer()) === null, 'invalid regex is escaped, not thrown');
});

test('detectFull ignores the phrase when it only appears inside a chat message', () => {
  const env = createEnv({
    body: CHAT_BODY.replace('<main id="thread"></main>',
      '<main id="thread"><div data-message-author-role="assistant"><div role="alert">maximum length for this conversation</div></div></main>'),
  });
  const a = adapters(env);
  const p = a.current();
  assert.equal(a.detectFull(p, '', p.composer()), null);
});

test('detectFull ignores hidden notices and falls back to page tail without a composer', () => {
  const env = createEnv({ body: '<div role="alert" style="display:none">maximum length for this conversation</div>' });
  const a = adapters(env);
  assert.equal(a.detectFull(a.current(), '', null), null);
  env.document.body.insertAdjacentHTML('beforeend', '<p>Conversation is too long.</p>');
  assert.ok(a.detectFull(a.current(), '', null));
});

test('sendMessage types into a textarea and clicks send', async () => {
  const env = createEnv({ body: CHAT_BODY });
  const page = installChatPage(env);
  const a = adapters(env);
  assert.equal(await a.sendMessage(a.current(), 'hello world', {}), true);
  assert.deepEqual(page.userMessages(), ['hello world']);
});

test('sendMessage refuses to overwrite a draft unless forced', async () => {
  const env = createEnv({ body: CHAT_BODY });
  const page = installChatPage(env);
  env.document.getElementById('prompt-textarea').value = 'my own draft';
  const a = adapters(env);
  assert.equal(await a.sendMessage(a.current(), 'queued', {}), 'draft');
  assert.deepEqual(page.userMessages(), []);
  assert.equal(await a.sendMessage(a.current(), 'queued', { force: true }), true);
  assert.deepEqual(page.userMessages(), ['queued']);
});

test('sendMessage reports a missing composer', async () => {
  const env = createEnv({ body: '<p>none</p>' });
  const a = adapters(env);
  assert.equal(await a.sendMessage(a.current(), 'x', {}), 'no-composer');
});

test('sendMessage reports failure when the page never accepts the message', async () => {
  const env = createEnv({ body: CHAT_BODY });
  installChatPage(env, { accept: false });
  const a = adapters(env);
  assert.equal(await a.sendMessage(a.current(), 'stuck', {}), false);
});

test('sendMessage presses Enter when no send button exists', async () => {
  const env = createEnv({ url: 'https://example.com/', body: '<textarea id="t"></textarea>' });
  const box = env.document.getElementById('t');
  box.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') box.value = '';
  });
  const a = adapters(env);
  assert.equal(await a.sendMessage(a.current(), 'via enter', {}), true);
});

test('sendMessage works on a contenteditable composer', async () => {
  const env = createEnv({
    url: 'https://claude.ai/new',
    body: '<div class="ProseMirror" contenteditable="true" id="ce"></div><button aria-label="Send message">s</button>',
  });
  const ce = env.document.getElementById('ce');
  env.document.execCommand = (cmd, _ui, value) => {
    if (cmd === 'insertText') ce.textContent = (ce.textContent || '') + value;
    if (cmd === 'delete') ce.textContent = '';
    return true;
  };
  env.document.querySelector('button').addEventListener('click', () => { ce.textContent = ''; });
  const a = adapters(env);
  assert.equal(await a.sendMessage(a.current(), 'rich text', {}), true);
});

test('ENGINE_SCRIPTS are all loadable together', () => {
  assert.doesNotThrow(() => createEnv({ body: CHAT_BODY, scripts: ENGINE_SCRIPTS }));
});

// ----------------------------------------------------------------- thinking

const DEEPSEEK_BODY = `
  <textarea id="chat-input"></textarea>
  <div id="think" role="button" class="ds-toggle-button"><span>DeepThink</span></div>
  <div id="search" role="button" class="ds-toggle-button"><span>Search</span></div>`;

// DeepSeek's toggle shows its state through a class, like the real button.
function deepseekPage(extraClass = '') {
  const env = createEnv({ url: 'https://chat.deepseek.com/', body: DEEPSEEK_BODY });
  const btn = env.document.getElementById('think');
  if (extraClass) btn.className += ` ${extraClass}`;
  const page = { clicks: 0, btn };
  btn.addEventListener('click', () => {
    page.clicks += 1;
    btn.classList.toggle('ds-toggle-button--selected');
  });
  return { env, page };
}

test('levelRank orders level names from lowest to highest', () => {
  const { levelRank } = adapters(createEnv());
  const order = ['Minimal', 'Light', 'Standard', 'Extended', 'Heavy'].map(levelRank);
  assert.deepEqual([...order].sort((a, b) => a - b), order, 'ascending');
  assert.equal(new Set(order).size, order.length, 'all distinct');
  assert.ok(levelRank('Max') > levelRank('High'));
  assert.ok(levelRank('最高') > levelRank('标准'));
  assert.equal(levelRank('Auto'), -1);
  assert.equal(levelRank('Pro'), -1);
});

test('DeepSeek: thinkingOn reads the DeepThink toggle and ignores other toggles', () => {
  const off = deepseekPage();
  assert.equal(adapters(off.env).current().thinkingOn(), false);
  const on = deepseekPage('ds-toggle-button--selected');
  assert.equal(adapters(on.env).current().thinkingOn(), true);
  const unselected = deepseekPage('ds-toggle-button--unselected');
  assert.equal(adapters(unselected.env).current().thinkingOn(), false, 'unselected is not selected');
  const bare = createEnv({ url: 'https://chat.deepseek.com/', body: '<textarea></textarea>' });
  assert.equal(adapters(bare).current().thinkingOn(), null, 'no control: unknown');
});

test('DeepSeek: applyThinking switches DeepThink on exactly once', async () => {
  const { env, page } = deepseekPage();
  const a = adapters(env);
  const res = await a.applyThinking(a.current(), { max: false });
  assert.equal(res.ok, true);
  assert.match(res.detail, /turned on/);
  assert.equal(page.clicks, 1);
  assert.equal(a.current().thinkingOn(), true);
  const again = await a.applyThinking(a.current(), { max: false });
  assert.match(again.detail, /already on/);
  assert.equal(page.clicks, 1, 'an enabled toggle is never clicked again');
});

test('DeepSeek: the highest level is a no-op because the site has no levels', async () => {
  const { env, page } = deepseekPage('ds-toggle-button--selected');
  const a = adapters(env);
  const res = await a.applyThinking(a.current(), { max: true });
  assert.equal(res.ok, true);
  assert.match(res.detail, /no levels/);
  assert.equal(page.clicks, 0);
});

test('DeepSeek: a toggle whose state never changes is reported, not clicked repeatedly', async () => {
  const { env, page } = deepseekPage();
  page.btn.replaceWith(page.btn.cloneNode(true));
  const a = adapters(env);
  const res = await a.applyThinking(a.current(), {});
  assert.equal(res.ok, false);
});

test('applyThinking reports an unsupported site and a missing control without throwing', async () => {
  const generic = createEnv({ url: 'https://example.com/', body: '<textarea></textarea>' });
  const g = adapters(generic);
  const res = await g.applyThinking(g.current(), {});
  assert.equal(res.ok, false);
  assert.equal(res.unsupported, true);
  const none = createEnv({ url: 'https://chat.deepseek.com/', body: '<textarea></textarea>' });
  const n = adapters(none);
  const missing = await n.applyThinking(n.current(), {});
  assert.equal(missing.ok, false);
  assert.match(missing.detail, /could not find/);
});

test('ChatGPT: picks Thinking from the picker, then the highest level, and closes the menu', async () => {
  const env = createEnv({ body: CHAT_BODY });
  const ui = installThinkingUi(env);
  const a = adapters(env);
  assert.equal(a.current().thinkingOn(), null, 'no chip yet');
  const res = await a.applyThinking(a.current(), { max: true });
  assert.equal(res.ok, true, res.detail);
  assert.equal(ui.thinking, true);
  assert.equal(ui.level, 'Heavy', 'Heavy outranks Extended, Standard and Light');
  assert.match(res.detail, /Heavy/);
  assert.equal(ui.open, false, 'menu left closed');
  assert.equal(a.current().thinkingOn(), true, 'the chip is now visible');
});

test('ChatGPT: without the level option only thinking is switched on', async () => {
  const env = createEnv({ body: CHAT_BODY });
  const ui = installThinkingUi(env);
  const a = adapters(env);
  const res = await a.applyThinking(a.current(), { max: false });
  assert.equal(res.ok, true);
  assert.equal(ui.thinking, true);
  assert.equal(ui.level, 'Standard', 'level untouched');
  assert.deepEqual(ui.picked, ['Thinking']);
});

test('ChatGPT: a menu that does not open from a bare click still works (pointer events)', async () => {
  const env = createEnv({ body: CHAT_BODY });
  const ui = installThinkingUi(env);
  env.document.querySelector('[data-testid="model-switcher-dropdown-button"]').click();
  assert.equal(ui.open, false, 'the fake picker really ignores plain clicks');
  const a = adapters(env);
  assert.equal((await a.applyThinking(a.current(), {})).ok, true);
});

test('ChatGPT: levels behind a Thinking time submenu are reached', async () => {
  const env = createEnv({ body: CHAT_BODY });
  const ui = installThinkingUi(env, { submenu: true });
  const a = adapters(env);
  const res = await a.applyThinking(a.current(), { max: true });
  assert.equal(res.ok, true, res.detail);
  assert.equal(ui.level, 'Heavy');
  assert.ok(ui.picked.includes('Thinking time'));
});

test('ChatGPT: already thinking at the highest level changes nothing', async () => {
  const env = createEnv({ body: CHAT_BODY });
  const ui = installThinkingUi(env, { thinking: true, level: 'Heavy' });
  const a = adapters(env);
  const res = await a.applyThinking(a.current(), { max: true });
  assert.equal(res.ok, true);
  assert.match(res.detail, /already/);
  assert.deepEqual(ui.picked, [], 'no menu row was clicked');
  assert.equal(ui.open, false);
});

test('ChatGPT: a lower level is raised when thinking is already on', async () => {
  const env = createEnv({ body: CHAT_BODY });
  const ui = installThinkingUi(env, { thinking: true, level: 'Light' });
  const a = adapters(env);
  await a.applyThinking(a.current(), { max: true });
  assert.equal(ui.level, 'Heavy');
  assert.deepEqual(ui.picked, ['Heavy']);
});

test('ChatGPT: the highest level offered is used on plans with fewer levels', async () => {
  const env = createEnv({ body: CHAT_BODY });
  const ui = installThinkingUi(env, { levels: ['Standard', 'Extended'] });
  const a = adapters(env);
  await a.applyThinking(a.current(), { max: true });
  assert.equal(ui.level, 'Extended');
});

test('ChatGPT: thinking is on but no level control exists is reported as a failure', async () => {
  const env = createEnv({ body: CHAT_BODY });
  installThinkingUi(env, { levels: [] });
  const a = adapters(env);
  const res = await a.applyThinking(a.current(), { max: true });
  assert.equal(res.ok, false);
  assert.match(res.detail, /thinking turned on.*level control/);
});

test('ChatGPT: a Thinking button inside a chat message is not mistaken for the chip', () => {
  const env = createEnv({
    body: CHAT_BODY.replace('<main id="thread"></main>', '<main id="thread"><div data-message-author-role="assistant"><button>Thinking</button></div></main>'),
  });
  assert.equal(adapters(env).current().thinkingOn(), null);
});

// -------------------------------------------------------------------- grok

function grokEnv() {
  return createEnv({ url: 'https://grok.com/', body: '<textarea></textarea>' });
}

test('Grok: thinkingOn reads the model menu and treats only Expert and Heavy as on', () => {
  const cases = [
    ['Fast', false],
    ['Build', false],
    ['Auto', false],
    ['Expert', true],
    ['Heavy', true],
  ];
  for (const [mode, on] of cases) {
    const env = grokEnv();
    installGrokPicker(env, { mode, locked: [] });
    assert.equal(adapters(env).current().thinkingOn(), on, mode);
  }
  assert.equal(adapters(grokEnv()).current().thinkingOn(), null, 'no picker');
});

test('Grok: a subtitle on the same line still selects Expert, and Heavy is left alone without thinkMax', async () => {
  const env = grokEnv();
  const ui = installGrokPicker(env, { mode: 'Fast', locked: [] });
  const expert = [...env.document.querySelectorAll('[role="menuitemradio"]')];
  // Menu is closed until opened, so the rows appear on pointerdown. Check the
  // live label shape by opening once through the adapter instead.
  const a = adapters(env);
  const res = await a.applyThinking(a.current(), { max: false });
  assert.equal(res.ok, true, res.detail);
  assert.match(res.detail, /switched to Expert/);
  assert.equal(ui.mode, 'Expert');
  assert.deepEqual(ui.picked, ['Expert']);
  assert.equal(expert.length, 0, 'rows are not in the DOM until the menu opens');
  const again = await a.applyThinking(a.current(), { max: false });
  assert.match(again.detail, /already on \(Expert\)/);
  assert.equal(ui.opened, 1, 'an Expert chat does not reopen the menu');
});

test('Grok: thinkMax picks Heavy, and Expert when Heavy requires a paid plan', async () => {
  const full = grokEnv();
  const fullUi = installGrokPicker(full, { mode: 'Fast', locked: [] });
  const a = adapters(full);
  const res = await a.applyThinking(a.current(), { max: true });
  assert.equal(res.ok, true, res.detail);
  assert.equal(fullUi.mode, 'Heavy');
  assert.deepEqual(fullUi.picked, ['Heavy']);

  const limited = grokEnv();
  const limitedUi = installGrokPicker(limited, { mode: 'Fast', locked: ['Heavy'] });
  const b = adapters(limited);
  const res2 = await b.applyThinking(b.current(), { max: true });
  assert.equal(res2.ok, true, res2.detail);
  assert.match(res2.detail, /switched to Expert/);
  assert.equal(limitedUi.mode, 'Expert');
  assert.deepEqual(limitedUi.picked, ['Expert']);
});

test('Grok: Build is recognised as not thinking and stepped up to Expert', async () => {
  const env = grokEnv();
  const ui = installGrokPicker(env, { mode: 'Build', locked: [] });
  const a = adapters(env);
  assert.equal(a.current().thinkingOn(), false);
  const res = await a.applyThinking(a.current(), {});
  assert.equal(res.ok, true, res.detail);
  assert.equal(ui.mode, 'Expert');
  assert.deepEqual(ui.picked, ['Expert']);
});

test('Grok: already at Heavy, or at Expert with Heavy locked, does not click a row', async () => {
  const heavy = grokEnv();
  const heavyUi = installGrokPicker(heavy, { mode: 'Heavy', locked: [] });
  const h = adapters(heavy);
  const atTop = await h.applyThinking(h.current(), { max: true });
  assert.match(atTop.detail, /already on \(Heavy\)/);
  assert.equal(heavyUi.opened, 0);

  const capped = grokEnv();
  const cappedUi = installGrokPicker(capped, { mode: 'Expert', locked: ['Heavy'] });
  const c = adapters(capped);
  const res = await c.applyThinking(c.current(), { max: true });
  assert.equal(res.ok, true, res.detail);
  assert.match(res.detail, /highest available tier \(Expert\)/);
  assert.equal(cappedUi.mode, 'Expert');
  assert.deepEqual(cappedUi.picked, []);
});

test('Grok: a free account whose thinking tiers are locked is final and never clicked', async () => {
  const env = grokEnv();
  const ui = installGrokPicker(env);
  const a = adapters(env);
  const res = await a.applyThinking(a.current(), { max: true });
  assert.equal(res.ok, false);
  assert.equal(res.final, true);
  assert.match(res.detail, /Expert, Heavy need a paid plan/);
  assert.equal(ui.mode, 'Fast');
  assert.deepEqual(ui.picked, []);
  assert.equal(ui.opened, 1);
});

test('Grok: the menu is found from the Model: aria-label when the id is gone', async () => {
  const env = grokEnv();
  const ui = installGrokPicker(env, { mode: 'Auto', locked: [] });
  env.document.getElementById('model-select-trigger').removeAttribute('id');
  const a = adapters(env);
  const res = await a.applyThinking(a.current(), { max: false });
  assert.equal(res.ok, true, res.detail);
  assert.equal(ui.mode, 'Expert');
});

test('Grok: a picker that will not open, or a choice that does not stick, is reported', async () => {
  const shut = grokEnv();
  const trigger = shut.document.createElement('button');
  trigger.id = 'model-select-trigger';
  trigger.type = 'button';
  trigger.setAttribute('aria-label', 'Model: Fast');
  trigger.textContent = 'Fast';
  shut.document.body.append(trigger);
  const s = adapters(shut);
  const closed = await s.applyThinking(s.current(), {});
  assert.equal(closed.ok, false);
  assert.match(closed.detail, /could not open the model picker/);

  const stuck = grokEnv();
  installGrokPicker(stuck, { mode: 'Fast', locked: [], stick: false });
  const t = adapters(stuck);
  const res = await t.applyThinking(t.current(), {});
  assert.equal(res.ok, false);
  assert.match(res.detail, /selected Expert but the picker shows Fast/);
});
