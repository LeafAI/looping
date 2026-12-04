import test from 'node:test';
import assert from 'node:assert/strict';
import { createEnv, ENGINE_SCRIPTS, CHAT_BODY, installChatPage } from './helpers.js';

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
