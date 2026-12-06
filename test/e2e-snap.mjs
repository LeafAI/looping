// End-to-end test of the `snap` command: real browser, real screen capture, mock Zulip upload.
//   node test/e2e-snap.mjs [path-to-browser-binary]
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startMockZulip } from './support/mock-zulip.mjs';
import { launch, waitFor, sleep, findEngineTabs, storageSet } from './support/harness.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const browser = process.argv[2] || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const chatHtml = readFileSync(resolve(here, 'mock-chat.html'), 'utf8').replace(
  '<div id="log"></div>',
  // Inside #log (a scroll area) so flex layout cannot squeeze the boxes to nothing; "far" sits below the fold.
  '<div id="log"><div id="target" style="width:240px;height:90px;background:#16a34a;flex:none"></div><div id="far" style="margin-top:3000px;width:50px;height:50px;background:#000;flex:none"></div></div>',
);

let failed = false;
const check = (ok, msg) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${msg}`); if (!ok) failed = true; };

const pngSize = (bytes) => {
  const sig = [137, 80, 78, 71, 13, 10, 26, 10];
  if (!sig.every((b, i) => bytes[i] === b)) return null;
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
};

const zulip = await startMockZulip();
// The capture permission is optional in the shipped manifest and granted from the options page;
// a headless test cannot click that prompt, so the test copy declares it directly.
const env = await launch({ browser, chatHtml, extraHostPerms: ['<all_urls>'] });

const posts = () => zulip.posts('ops', 'commands');
async function ask(text, expect) {
  const before = posts().length;
  zulip.say('ops', 'commands', text);
  await waitFor(() => posts().length > before && (!expect || expect.test(posts().at(-1).content)), `reply to "${text}"`, 30000);
  return posts().at(-1).content;
}

try {
  const chat = await env.open(`${env.chatOrigin}/new?delay=1&limit=50`);
  const [tabId] = await waitFor(async () => { const t = await findEngineTabs(env.worker); return t.length && t; }, 'engine tab');
  const other = await env.open('about:blank');
  await sleep(500);
  const active = () => env.worker.eval(`chrome.tabs.get(${tabId}).then((t) => t.active)`);
  check((await active()) === false, 'precondition: the chat tab is in the background');

  const config = { enabled: true, serverUrl: zulip.url, email: zulip.email, apiKey: zulip.apiKey, commandChannel: 'ops', commandTopic: 'commands', allowSnapshots: false };
  await storageSet(env.worker, { 'bot:config': config });
  await waitFor(() => posts().some((m) => /online/.test(m.content)), 'bot online', 30000);

  const refused = await ask('snap', /off|Allow snapshots/);
  check(/Snapshots are switched off/.test(refused), 'snap is refused while "Allow snapshots" is off');
  check(zulip.uploads.length === 0 && (await active()) === false, 'a refused snap uploads nothing and does not switch tabs');

  await storageSet(env.worker, { 'bot:config': { ...config, allowSnapshots: true } });
  await sleep(1500);

  const view = await ask('snap', /Snapshot of/);
  check(/Snapshot of the visible area in \*\*chatgpt\*\*/.test(view), `snap replies with the tab and size (${view.split('\n')[0].slice(0, 90)})`);
  check((await active()) === true, 'the tab was brought to the front and stayed there');
  check(zulip.uploads.length === 1, 'the screenshot was uploaded');
  const first = zulip.uploads[0];
  const size1 = pngSize(first.bytes);
  check(Boolean(size1) && size1.width > 100 && size1.height > 100, `the upload is a real PNG (${size1 && `${size1.width}×${size1.height}`})`);
  check(/\]\(\/user_uploads\//.test(view), 'the reply links to the uploaded file');
  check(/^looping-.*-view-\d{8}-\d{6}\.png$/.test(first.filename), `a descriptive file name (${first.filename})`);

  await sleep(1200);
  const dpr = await chat.eval('devicePixelRatio');
  const elem = await ask('snap #target', /Snapshot of/);
  const size2 = pngSize(zulip.uploads.at(-1).bytes);
  check(/Snapshot of `#target`/.test(elem), 'an element snapshot names its selector');
  check(Boolean(size2) && size2.width === Math.round(240 * dpr) && size2.height === Math.round(90 * dpr), `cropped to exactly the element: 240×90 css px at dpr ${dpr} → ${size2 && `${size2.width}×${size2.height}`}`);

  // The crop must contain the element's own colour, not merely have its size.
  const green = await env.worker.eval(`(async () => {
    const blob = new Blob([new Uint8Array(${JSON.stringify(Array.from(zulip.uploads.at(-1).bytes))})], { type: 'image/png' });
    const bmp = await createImageBitmap(blob);
    const c = new OffscreenCanvas(bmp.width, bmp.height); const g = c.getContext('2d'); g.drawImage(bmp, 0, 0);
    const px = (x, y) => Array.from(g.getImageData(x, y, 1, 1).data).slice(0, 3);
    const mid = px(Math.floor(bmp.width / 2), Math.floor(bmp.height / 2)), corner = px(1, 1), far = px(bmp.width - 2, bmp.height - 2);
    return JSON.stringify({ mid, corner, far });
  })()`);
  const px = JSON.parse(green);
  const isGreen = (p) => p[0] < 60 && p[1] > 140 && p[2] < 100;
  check(isGreen(px.mid) && isGreen(px.corner) && isGreen(px.far), `the cropped pixels are the element's green (${JSON.stringify(px.mid)})`);

  await sleep(1200);
  const gone = await ask('snap #does-not-exist', /No element|did not work/);
  check(/No element matches/.test(gone), 'a selector that matches nothing is reported');
  const uploadsAfterMiss = zulip.uploads.length;

  await sleep(1200);
  const far = await ask('snap #far', /outside the visible area|did not work/);
  check(/outside the visible area/.test(far) && /not scrolled/.test(far), 'an element below the fold is reported, not scrolled to');
  const scrollY = await chat.eval('window.scrollY');
  check(scrollY === 0, `the page was not scrolled (scrollY=${scrollY})`);
  check(zulip.uploads.length === uploadsAfterMiss, 'nothing was uploaded for a snapshot that could not be taken');

  await sleep(1200);
  const bad = await ask('snap div[', /valid CSS selector|did not work/);
  check(/not a valid CSS selector/.test(bad), 'an invalid selector is reported');

  zulip.setMaxUpload(100);
  await sleep(1200);
  const big = await ask('snap', /larger than the limit|did not work/);
  check(/larger than the limit/.test(big), 'an upload the server refuses is reported to the user');
  zulip.setMaxUpload(0);

  other.close();
  chat.close();
} catch (e) {
  failed = true;
  console.error('ERROR', e.message);
  console.error('bot replies so far:\n' + posts().map((m) => '  > ' + m.content.replace(/\n/g, '\n    ').slice(0, 300)).join('\n'));
} finally {
  await env.cleanup();
  await zulip.close();
}
process.exit(failed ? 1 : 0);
