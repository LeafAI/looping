// Starts a real Chromium-family browser with the extension loaded and gives
// tests a way to drive it over the DevTools protocol.
import { spawn } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function waitFor(fn, what, ms = 20000) {
  const end = Date.now() + ms;
  for (;;) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (_) { /* retry */ }
    if (Date.now() > end) throw new Error(`timeout: ${what}`);
    await sleep(200);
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
  const send = (method, params = {}) => new Promise((resolveSend, reject) => {
    const n = ++id;
    pending.set(n, { resolve: resolveSend, reject });
    ws.send(JSON.stringify({ id: n, method, params }));
  });
  return new Promise((r) => (ws.onopen = () => r({
    send,
    eval: async (expression) => {
      const res = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || 'eval failed');
      return res.result.value;
    },
    close: () => ws.close(),
  })));
}

export async function launch({ browser, chatHtml, mockOrigins = [], extraHostPerms = [], extraPerms = [] }) {
  const work = mkdtempSync(join(tmpdir(), 'looping-e2e-'));
  const extDir = join(work, 'ext');
  for (const p of ['manifest.json', 'src', 'popup', 'options', 'icons']) cpSync(join(root, p), join(extDir, p), { recursive: true });

  const manifest = JSON.parse(readFileSync(join(extDir, 'manifest.json'), 'utf8'));
  // Test copy only: let the engine run on the local mock chat server, and
  // pre-grant the mock Zulip origin so no permission prompt blocks the test.
  manifest.content_scripts[0].matches.push('http://127.0.0.1/*');
  manifest.host_permissions.push('http://127.0.0.1/*', ...extraHostPerms);
  manifest.permissions.push(...extraPerms);
  writeFileSync(join(extDir, 'manifest.json'), JSON.stringify(manifest));
  // The mock chat server is on 127.0.0.1, which sites.js would not recognise.
  const sitesPath = join(extDir, 'src/sites.js');
  writeFileSync(sitesPath, readFileSync(sitesPath, 'utf8').replace("{ name: 'ChatGPT', hosts: ['chatgpt.com', 'chat.openai.com'] },", "{ name: 'ChatGPT', hosts: ['chatgpt.com', 'chat.openai.com', '127.0.0.1'] },"));

  const server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' }).end(chatHtml);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const chatOrigin = `http://127.0.0.1:${server.address().port}`;

  const port = 9300 + Math.floor(Math.random() * 500);
  const proc = spawn(browser, [
    `--remote-debugging-port=${port}`, `--user-data-dir=${join(work, 'profile')}`,
    '--enable-unsafe-extension-debugging', '--remote-allow-origins=*', '--use-mock-keychain', '--password-store=basic',
    '--no-first-run', '--no-default-browser-check', '--headless=new', 'about:blank',
  ], { stdio: 'ignore' });

  const cdpList = async () => (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const version = await waitFor(async () => (await fetch(`http://127.0.0.1:${port}/json/version`)).json(), 'browser debug endpoint');
  const browserCdp = await connect(version.webSocketDebuggerUrl);
  const loaded = await browserCdp.send('Extensions.loadUnpacked', { path: extDir });
  const sw = await waitFor(async () => (await cdpList()).find((t) => t.type === 'service_worker' && t.url.endsWith('/src/background.js')), 'extension service worker');
  const worker = await connect(sw.webSocketDebuggerUrl);
  const extId = loaded.id;

  const open = async (url) => {
    const t = await fetch(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(url)}`, { method: 'PUT' }).then((r) => r.json());
    return connect(t.webSocketDebuggerUrl);
  };

  async function cleanup() {
    proc.kill('SIGKILL');
    server.closeAllConnections?.();
    server.close();
    await sleep(200);
    rmSync(work, { recursive: true, force: true });
  }

  return { worker, extId, chatOrigin, open, cdpList, cleanup, port };
}

// Finds the ids of tabs whose content script answers, optionally filtered by url prefix.
export const findEngineTabs = (worker) =>
  worker.eval(`(async () => {
    const out = [];
    for (const t of await chrome.tabs.query({})) {
      try { const r = await chrome.tabs.sendMessage(t.id, {type: 'looping/ping'}); if (r && r.ok) out.push(t.id); } catch (_) {}
    }
    return out;
  })()`);

export const storageGet = (worker, key) => worker.eval(`chrome.storage.local.get(${JSON.stringify(key)}).then(r => r[${JSON.stringify(key)}] ?? null)`);
export const storageSet = (worker, obj) => worker.eval(`chrome.storage.local.set(${JSON.stringify(obj)}).then(() => true)`);
export const tabMessage = (worker, tabId, message) => worker.eval(`chrome.tabs.sendMessage(${tabId}, ${JSON.stringify(message)})`);
