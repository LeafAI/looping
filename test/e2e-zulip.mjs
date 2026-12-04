// End-to-end test of the Zulip bot: a real browser with the extension, a mock
// Zulip server, and the mock chat page.
//   node test/e2e-zulip.mjs [path-to-browser-binary]
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startMockZulip } from './support/mock-zulip.mjs';
import { launch, waitFor, sleep, findEngineTabs, storageGet, storageSet, tabMessage } from './support/harness.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const browser = process.argv[2] || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const chatHtml = readFileSync(resolve(here, 'mock-chat.html'));

let failed = false;
const check = (ok, msg) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${msg}`); if (!ok) failed = true; };

const zulip = await startMockZulip();
const env = await launch({ browser, chatHtml });

const lastReply = (channel = 'ops', topic = 'commands') => zulip.posts(channel, topic).at(-1)?.content || '';
async function ask(text, { channel = 'ops', topic = 'commands', expect } = {}) {
  const before = zulip.posts(channel, topic).length;
  zulip.say('ops', 'commands', text);
  globalThis.__snap = async () => { globalThis.__lastState = await storageGet(env.worker, 'bot:state'); };
  await waitFor(() => zulip.posts(channel, topic).length > before && (!expect || expect.test(lastReply(channel, topic))), `reply to "${text.split('\n')[0]}"`, 25000).catch(async (e) => {
    await globalThis.__snap?.();
    console.error('  bot:state =', JSON.stringify(globalThis.__lastState || null));
    console.error(`  (replies since "${text.split('\n')[0]}": ${JSON.stringify(zulip.posts(channel, topic).slice(before).map((m) => m.content.slice(0, 120)))})`);
    throw e;
  });
  return lastReply(channel, topic);
}

try {
  const pageUrl = `${env.chatOrigin}/new?delay=1&limit=50`;
  const chat = await env.open(pageUrl);
  await waitFor(() => chat.eval('document.readyState === "complete"'), 'chat page load');
  const [tabId] = await waitFor(async () => { const t = await findEngineTabs(env.worker); return t.length && t; }, 'engine tab');
  check(Boolean(tabId), 'engine is running in the chat tab');

  const config = {
    enabled: true, serverUrl: zulip.url, email: zulip.email, apiKey: zulip.apiKey,
    commandChannel: 'ops', commandTopic: 'commands', notifyChannel: 'alerts', notifyTopic: 'looping', hangAfterSec: 60, notifyEveryRounds: 0,
  };
  await storageSet(env.worker, { 'bot:config': config });
  await waitFor(() => zulip.posts('ops', 'commands').some((m) => /Looping bot is online/.test(m.content)), 'bot announces itself', 25000);
  check(true, 'bot connected and announced itself in the command topic');

  check(/Looping bot commands/.test(await ask('help')), 'help lists the commands');
  check(/\*\*chatgpt\*\*/.test(await ask('tabs')), 'tabs lists the chat tab by label');

  const added = await ask('add first remote message {{round}}', { expect: /Added to/ });
  check(/Added to \*\*chatgpt\*\* as #1/.test(added), 'add puts a message in the queue');
  await ask('add second remote message', { expect: /Added to/ });
  await ask('insert 1 inserted at the front', { expect: /Inserted/ });
  const queue = await ask('queue', { expect: /queue \(3\)/ });
  check(/1\. inserted at the front[\s\S]*2\. first remote[\s\S]*3\. second remote/.test(queue), 'queue shows the edited order');
  const cfgNow = await storageGet(env.worker, `cfg:${tabId}`);
  check(cfgNow.queue.map((i) => i.text).join('|') === 'inserted at the front|first remote message {{round}}|second remote message', 'the tab\'s stored queue matches what the bot said');

  await ask('move 3 1', { expect: /Moved/ });
  await ask('edit 2 inserted (edited)', { expect: /Updated/ });
  await ask('remove 3', { expect: /Removed/ });
  const afterEdit = await storageGet(env.worker, `cfg:${tabId}`);
  check(afterEdit.queue.map((i) => i.text).join('|') === 'second remote message|inserted (edited)', 'move, edit and remove apply to the real queue');

  check(/Set `interval` of \*\*chatgpt\*\* to `2`/.test(await ask('set interval 2')), 'set changes a setting');
  check(/Set `rounds`/.test(await ask('set rounds 3')), 'set rounds');
  check(/must be a whole number/.test(await ask('set interval abc')), 'an invalid setting value is rejected with an explanation');
  check(/Unknown command/.test(await ask('frobnicate')), 'unknown commands are answered, not ignored');

  check(/Started \*\*chatgpt\*\*/.test(await ask('start')), 'start begins the loop');
  await waitFor(async () => (await storageGet(env.worker, `run:${tabId}`))?.round >= 1, 'first round sent', 30000);
  const status = await ask('status', { expect: /Round:/ });
  check(/Round: \d+ of 3/.test(status), 'status reports the round');
  const sent = await chat.eval('Array.from(document.querySelectorAll(".user")).map(e => e.textContent)');
  check(sent[0] === 'second remote message', `the first message sent is the head of the remote-edited queue (${JSON.stringify(sent)})`);

  await waitFor(() => zulip.posts('alerts', 'looping').some((m) => /started/.test(m.content)), 'start notification', 30000);
  check(true, 'a start notification went to the separate notification channel and topic');
  check(zulip.posts('ops', 'commands').every((m) => !/\*\*chatgpt\*\* \(ChatGPT\) started/.test(m.content)), 'notifications do not leak into the command topic');

  await waitFor(async () => !(await storageGet(env.worker, `run:${tabId}`))?.running, 'loop finished', 90000);
  await waitFor(() => zulip.posts('alerts', 'looping').some((m) => /finished/.test(m.content)), 'finish notification', 30000);
  check(true, 'a finish notification was sent when the max rounds were reached');

  // New session with a clean queue, in the same tab.
  const tabsBefore = (await env.cdpList()).filter((t) => t.type === 'page' && t.url.startsWith(env.chatOrigin)).length;
  const reply = await ask('newsession clean\nbrand new one\n---\nbrand new two', { expect: /new session|clean/i });
  check(/clean queue of 2/.test(reply), 'newsession clean confirms the replacement queue');
  await waitFor(async () => (await storageGet(env.worker, `run:${tabId}`))?.round >= 1, 'round in the new session', 40000);
  const q2 = await storageGet(env.worker, `cfg:${tabId}`);
  check(q2.queue.map((i) => i.text).join('|') === 'brand new one|brand new two', 'the queue was replaced');
  const tabsAfter = (await env.cdpList()).filter((t) => t.type === 'page' && t.url.startsWith(env.chatOrigin)).length;
  check(tabsAfter === tabsBefore, 'the new session reused the same tab');
  const run2 = await storageGet(env.worker, `run:${tabId}`);
  check(run2.sessions >= 2 && run2.round >= 1 && run2.round <= 3, `counters restarted in the new session (round=${run2.round}, sessions=${run2.sessions})`);
  await ask('stop', { expect: /Stopped/ });

  // Hang recovery: stop answering on the page, remote edits still work and refresh restores it.
  await ask('start', { expect: /Started/ });
  await waitFor(async () => (await storageGet(env.worker, `run:${tabId}`))?.running, 'running again', 20000);
  await chat.eval('window.__loopingWasHere = true; 0');
  const refreshed = await ask('refresh', { expect: /Reloaded/ });
  check(/Reloaded \*\*chatgpt\*\*/.test(refreshed), `refresh reloads the tab (${refreshed.replace(/\n/g, ' ')})`);
  const survived = await chat.eval('window.__loopingWasHere === true').catch(() => false);
  check(survived === false, 'the page really was reloaded');
  await waitFor(async () => (await findEngineTabs(env.worker)).includes(tabId), 'engine back after reload', 30000);
  check(true, 'the engine restarted on the reloaded page');
  await ask('stop', { expect: /Stopped/ });

  // A genuinely hung page: the main thread spins, so the content script cannot
  // answer either. Remote edits must still apply, and refresh must recover it.
  const baseline = await storageGet(env.worker, `cfg:${tabId}`);
  chat.eval('setTimeout(() => { for (;;) {} }, 0); 0').catch(() => undefined);
  await sleep(500);
  const hungReply = await ask('add edited while the page is hung', { expect: /Added|did not|No tab|Several|No chat/ });
  check(/Added to \*\*chatgpt\*\*/.test(hungReply) && /saved directly/.test(hungReply), `a queue edit still works on a hung tab (${hungReply.replace(/\n/g, ' ').slice(0, 110)})`);
  const afterHung = await storageGet(env.worker, `cfg:${tabId}`);
  check(afterHung.queue.length === baseline.queue.length + 1 && afterHung.queue.at(-1).text === 'edited while the page is hung', 'the offline edit really landed in the stored queue');
  const hungStatus = await ask('refresh', { expect: /replaced|Reloaded/ });
  check(/stuck, so it was replaced with a fresh tab/.test(hungStatus), `refresh replaces a tab whose page is hung (${hungStatus.replace(/\n/g, ' ').slice(0, 100)})`);
  const newTabId = await waitFor(async () => (await findEngineTabs(env.worker)).find((id) => id !== tabId), 'engine in the replacement tab', 40000);
  check(Boolean(newTabId), 'the replacement tab runs the engine');
  const migrated = await storageGet(env.worker, `cfg:${newTabId}`);
  check(migrated && migrated.queue.at(-1).text === 'edited while the page is hung', 'the replacement tab inherited the queue, including the offline edit');
  const survivors = (await env.cdpList()).filter((t) => t.type === 'page' && t.url.startsWith(env.chatOrigin));
  check(survivors.length === 1, `only one chat tab remains (${survivors.length})`);
  const label = await ask('tabs', { expect: /chatgpt/ });
  check(/\*\*chatgpt\*\*/.test(label), 'the replacement keeps its label');

  // Authorization: a different sender is ignored when allowedSenders is set.
  await storageSet(env.worker, { 'bot:config': { ...config, allowedSenders: ['me@zulip.test'] } });
  await sleep(1500);
  const count = zulip.posts('ops', 'commands').length;
  zulip.say('ops', 'commands', 'tabs', { id: 8, email: 'stranger@zulip.test' });
  await sleep(2500);
  check(zulip.posts('ops', 'commands').length === count, 'a sender outside allowedSenders gets no reply');
  zulip.say('ops', 'commands', 'help');
  await waitFor(() => zulip.posts('ops', 'commands').length > count, 'allowed sender answered', 20000);
  check(true, 'an allowed sender still gets answers');

  // Queue expiry is handled.
  zulip.expireQueues();
  await sleep(1500);
  zulip.say('ops', 'commands', 'help');
  const n = zulip.posts('ops', 'commands').length;
  await waitFor(() => zulip.posts('ops', 'commands').length > n, 'answers after the event queue expired', 30000);
  check(true, 'the bot re-registered after its event queue expired and kept answering');

  chat.close();
} catch (e) {
  failed = true;
  console.error('ERROR', e.message);
  console.error('bot replies so far:\n' + zulip.posts('ops', 'commands').map((m) => '  > ' + m.content.replace(/\n/g, '\n    ')).join('\n'));
} finally {
  await env.cleanup();
  await zulip.close();
}
process.exit(failed ? 1 : 0);
