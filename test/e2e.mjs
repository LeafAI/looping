// End-to-end smoke test: loads the extension into a real Chromium-family
// browser and drives it against test/mock-chat.html over CDP.
//   node test/e2e.mjs [path-to-browser-binary]
import { spawn } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const browser = process.argv[2] || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const work = mkdtempSync(join(tmpdir(), 'looping-e2e-'));
const extDir = join(work, 'ext');
for (const p of ['manifest.json', 'src', 'popup', 'options', 'icons']) cpSync(join(root, p), join(extDir, p), { recursive: true });

// Test copy only: let the content script run on the local mock server.
const manifest = JSON.parse(readFileSync(join(extDir, 'manifest.json'), 'utf8'));
manifest.content_scripts[0].matches.push('http://127.0.0.1/*');
manifest.host_permissions.push('http://127.0.0.1/*');
writeFileSync(join(extDir, 'manifest.json'), JSON.stringify(manifest));

const html = readFileSync(join(root, 'test/mock-chat.html'));
const server = createServer((_, res) => res.writeHead(200, { 'content-type': 'text/html' }).end(html));
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const pageUrl = `http://127.0.0.1:${server.address().port}/new?delay=1&limit=3`;

const port = 9300 + Math.floor(Math.random() * 500);
const proc = spawn(browser, [
  `--remote-debugging-port=${port}`, `--user-data-dir=${join(work, 'profile')}`,
  '--enable-unsafe-extension-debugging', '--remote-allow-origins=*', '--use-mock-keychain', '--password-store=basic',
  '--no-first-run', '--no-default-browser-check', '--headless=new', 'about:blank',
], { stdio: 'ignore' });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cdpList = async () => (await fetch(`http://127.0.0.1:${port}/json/list`)).json();

async function waitFor(fn, what, ms = 20000) {
  const end = Date.now() + ms;
  for (;;) {
    try { const v = await fn(); if (v) return v; } catch (_) { /* retry */ }
    if (Date.now() > end) throw new Error(`timeout: ${what}`);
    await sleep(250);
  }
}

function connect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  let id = 0;
  const pending = new Map();
  ws.onmessage = (m) => {
    const d = JSON.parse(m.data);
    const p = d.id && pending.get(d.id);
    if (p) { pending.delete(d.id); d.error ? p.reject(new Error(d.error.message)) : p.resolve(d.result); }
  };
  const opened = new Promise((r) => (ws.onopen = r));
  return opened.then(() => ({
    send: (method, params = {}) => new Promise((resolve, reject) => {
      const n = ++id;
      pending.set(n, { resolve, reject });
      ws.send(JSON.stringify({ id: n, method, params }));
    }),
    eval: async (expression) => {
      const n = ++id;
      const res = await new Promise((resolve, reject) => {
        pending.set(n, { resolve, reject });
        ws.send(JSON.stringify({ id: n, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }));
      });
      if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || 'eval failed');
      return res.result.value;
    },
    close: () => ws.close(),
  }));
}

let failed = false;
const check = (ok, msg) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${msg}`); if (!ok) failed = true; };

try {
  const version = await waitFor(async () => (await fetch(`http://127.0.0.1:${port}/json/version`)).json(), 'browser debug endpoint');
  const browserCdp = await connect(version.webSocketDebuggerUrl);
  const loaded = await browserCdp.send('Extensions.loadUnpacked', { path: extDir });
  console.log('loaded extension id:', loaded.id);
  const sw = await waitFor(async () => (await cdpList()).find((t) => t.type === 'service_worker' && t.url.endsWith('/src/background.js')), 'extension service worker');
  const bg = await connect(sw.webSocketDebuggerUrl);

  const created = await fetch(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(pageUrl)}`, { method: 'PUT' }).then((r) => r.json());
  const page = await connect(created.webSocketDebuggerUrl);
  await waitFor(() => page.eval('document.readyState === "complete"'), 'page load');
  await sleep(1500);

  const findTab = () => bg.eval(`(async () => {
    for (const t of await chrome.tabs.query({})) {
      try { const r = await chrome.tabs.sendMessage(t.id, {type: 'looping/ping'}); if (r && r.ok) return t.id; } catch (_) {}
    }
    return null;
  })()`);
  let tabId = await waitFor(findTab, 'tab with content script', 6000).catch(() => null);
  for (let attempt = 0; tabId === null && attempt < 4; attempt++) {
    console.log('note: content script missing after first load, reloading page once');
    await page.eval('location.reload()');
    await sleep(1500);
    tabId = await waitFor(findTab, 'tab with content script', 6000).catch(() => null);
  }
  if (tabId === null) throw new Error('content script never attached');
  const cfg = { queue: [{ id: 'a', text: 'first question [{{session}}|{{lastSession}}]' }, { id: 'b', text: 'second question' }, { id: 'c', text: 'third question' }],
    intervalSec: 2, maxRounds: 7, cycle: true, autoNewChat: true, roundsPerSession: 0, newSessionPrompt: 'Context handoff for round {{round}}' };
  await bg.eval(`chrome.storage.local.set({['cfg:${tabId}']: ${JSON.stringify(cfg)}})`);

  const ping = await waitFor(() => bg.eval(`chrome.tabs.sendMessage(${tabId}, {type:'looping/ping'})`), 'content script ready');
  check(ping.ok && ping.provider === 'generic', `content script alive (provider=${ping.provider})`);

  const started = await bg.eval(`chrome.tabs.sendMessage(${tabId}, {type:'looping/start'})`);
  check(started.ok, 'start accepted');

  globalThis.__dump = async () => JSON.stringify(await getRun(), null, 1) + '\n' + await page.eval('document.body.innerText.slice(0,600)');
  const getRun = () => bg.eval(`chrome.storage.local.get('run:${tabId}').then(r => r['run:${tabId}'])`);
  const final = await waitFor(async () => { const r = await getRun(); return r && !r.running && r; }, 'loop finished', 150000);
  const sent = await page.eval('Array.from(document.querySelectorAll(".user")).map(e => e.textContent)');
  const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;
  const pageId = (await page.eval('location.pathname')).match(UUID)?.[0];

  console.log('final run state:', JSON.stringify({ status: final.status, round: final.round, sessions: final.sessions, message: final.message }));
  console.log('last log lines:\n  ' + final.log.slice(-12).map((l) => l.m).join('\n  '));
  check(final.status === 'done' && final.round === 7, `stopped at max rounds (round=${final.round}, status=${final.status})`);
  check(final.sessions >= 2, `opened new chat session(s) when context full (sessions=${final.sessions})`);
  check(final.log.some((l) => /context full/.test(l.m)), 'context-full detected from page notice');
  check(final.log.some((l) => /new-session prompt/.test(l.m)), 'new-session prompt sent in fresh chat');
  check(final.log.some((l) => /Clicked the new-chat button/.test(l.m)), 'the notice\'s Start new chat button was clicked');
  check(!final.log.some((l) => /already on an empty chat/.test(l.m)), 'a full chat was never mistaken for an empty one');
  check(final.sessionId === pageId && Boolean(pageId), `session id taken from the URL (${final.sessionId})`);
  check(UUID.test(final.lastSessionId) && final.lastSessionId !== final.sessionId, `last session id is the previous chat (${final.lastSessionId})`);
  check(sent.every((t) => !/\{\{/.test(t)), 'no unreplaced {{variables}} reach the chat');
  check(sent.length > 0, `current page shows user messages: ${JSON.stringify(sent)}`);
  // Popup UI smoke test, opened as a tab so it can be driven over CDP.
  const extId = new URL(sw.url).host;
  const pop = await fetch(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(`chrome-extension://${extId}/popup/popup.html`)}`, { method: 'PUT' }).then((r) => r.json());
  const popup = await connect(pop.webSocketDebuggerUrl);
  await waitFor(() => popup.eval('document.getElementById("statusText").textContent.length > 0'), 'popup render');
  await popup.eval('document.getElementById("newMsg").value = "hello from popup"; document.getElementById("btnAdd").click(); 0');
  await sleep(600);
  const items = await popup.eval('Array.from(document.querySelectorAll("#queue .t")).map(e => e.textContent)');
  check(items.length === 1 && items[0] === 'hello from popup', `popup adds queue item (${JSON.stringify(items)})`);
  await popup.eval('document.getElementById("btnBulk").click(); document.getElementById("bulkText").value = "a\\n---\\nb\\nb2\\n---\\nc"; document.getElementById("bulkApply").click(); 0');
  const bulk = await popup.eval('Array.from(document.querySelectorAll("#queue .t")).map(e => e.textContent)');
  check(bulk.length === 3 && bulk[1] === 'b\nb2', `popup bulk edit parses --- separated messages (${JSON.stringify(bulk)})`);
  popup.close(); page.close(); bg.close();
} catch (e) {
  failed = true;
  console.error('ERROR', e.message);
  if (globalThis.__dump) console.error(await globalThis.__dump().catch(String));
} finally {
  proc.kill('SIGKILL');
  server.close();
  rmSync(work, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
