import test from 'node:test';
import assert from 'node:assert/strict';
import { loadLooping, BOT_FILES } from './helpers.js';

const B = loadLooping(BOT_FILES).bot;

function fakeFetch(handler) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url: String(url), init });
    const r = await handler(String(url), init, calls.length);
    return {
      ok: r.status === undefined || (r.status >= 200 && r.status < 300),
      status: r.status || 200,
      headers: { get: (k) => (r.headers || {})[k.toLowerCase()] ?? null },
      json: async () => {
        if (r.notJson) throw new Error('not json');
        return r.body;
      },
    };
  };
  return { impl, calls };
}

const client = (fetchImpl) => B.createZulipClient({ serverUrl: 'https://z.example.com/', email: 'bot@z.example.com', apiKey: 'sekret', fetchImpl });
const ok = (extra = {}) => ({ body: { result: 'success', msg: '', ...extra } });

test('requests carry Basic auth built from email and API key', async () => {
  const { impl, calls } = fakeFetch(() => ok({ user_id: 5 }));
  await client(impl).ownUser();
  assert.equal(calls[0].url, 'https://z.example.com/api/v1/users/me');
  assert.equal(calls[0].init.headers.Authorization, `Basic ${Buffer.from('bot@z.example.com:sekret').toString('base64')}`);
});

test('non-ASCII credentials are UTF-8 encoded before base64', async () => {
  const { impl, calls } = fakeFetch(() => ok());
  await B.createZulipClient({ serverUrl: 'https://z', email: 'bøt@z', apiKey: 'ключ', fetchImpl: impl }).ownUser();
  assert.equal(calls[0].init.headers.Authorization, `Basic ${Buffer.from('bøt@z:ключ').toString('base64')}`);
});

test('register asks only for message events from the command channel', async () => {
  const { impl, calls } = fakeFetch(() => ok({ queue_id: 'q1', last_event_id: -1 }));
  await client(impl).register('ops');
  const body = new URLSearchParams(calls[0].init.body);
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].url, 'https://z.example.com/api/v1/register');
  assert.deepEqual(JSON.parse(body.get('event_types')), ['message']);
  assert.deepEqual(JSON.parse(body.get('narrow')), [['stream', 'ops']]);
  assert.equal(body.get('apply_markdown'), 'false');
  assert.equal(calls[0].init.headers['Content-Type'], 'application/x-www-form-urlencoded');
});

test('events uses GET with queue_id and last_event_id in the query string', async () => {
  const { impl, calls } = fakeFetch(() => ok({ events: [] }));
  await client(impl).events('q 1', 7);
  const url = new URL(calls[0].url);
  assert.equal(calls[0].init.method, 'GET');
  assert.equal(url.pathname, '/api/v1/events');
  assert.equal(url.searchParams.get('queue_id'), 'q 1');
  assert.equal(url.searchParams.get('last_event_id'), '7');
  assert.equal(calls[0].init.body, undefined);
});

test('sendChannel posts a stream message with topic and content', async () => {
  const { impl, calls } = fakeFetch(() => ok({ id: 9 }));
  await client(impl).sendChannel('ops', 'cmd', 'hello **world**');
  const body = new URLSearchParams(calls[0].init.body);
  assert.deepEqual([body.get('type'), body.get('to'), body.get('topic'), body.get('content')], ['stream', 'ops', 'cmd', 'hello **world**']);
});

test('deleteQueue and subscriptions hit the documented endpoints', async () => {
  const { impl, calls } = fakeFetch(() => ok({ subscriptions: [] }));
  const c = client(impl);
  await c.deleteQueue('q9');
  await c.subscriptions();
  assert.equal(calls[0].init.method, 'DELETE');
  assert.equal(new URLSearchParams(calls[0].init.body).get('queue_id'), 'q9');
  assert.equal(calls[1].url, 'https://z.example.com/api/v1/users/me/subscriptions');
});

test('error responses become ZulipError with code, status and message', async () => {
  const { impl } = fakeFetch(() => ({ status: 401, body: { result: 'error', code: 'INVALID_API_KEY', msg: 'Invalid API key' } }));
  await assert.rejects(client(impl).ownUser(), (e) => e instanceof B.ZulipError && e.code === 'INVALID_API_KEY' && e.status === 401 && /Invalid API key/.test(e.message));
});

test('BAD_EVENT_QUEUE_ID, rate limits and non-JSON errors are classified', async () => {
  const bad = fakeFetch(() => ({ status: 400, body: { result: 'error', code: 'BAD_EVENT_QUEUE_ID', msg: 'Bad queue', queue_id: 'q1' } }));
  await assert.rejects(client(bad.impl).events('q1', 0), (e) => e.code === 'BAD_EVENT_QUEUE_ID' && e.queueId === 'q1');
  const limited = fakeFetch(() => ({ status: 429, body: { result: 'error', code: 'RATE_LIMIT_HIT', msg: 'slow down', 'retry-after': 2.5 } }));
  await assert.rejects(client(limited.impl).ownUser(), (e) => e.code === 'RATE_LIMIT_HIT' && e.retryAfter === 2.5);
  const headerOnly = fakeFetch(() => ({ status: 429, headers: { 'retry-after': '4' }, notJson: true }));
  await assert.rejects(client(headerOnly.impl).ownUser(), (e) => e.code === 'RATE_LIMIT_HIT' && e.retryAfter === 4);
  const html = fakeFetch(() => ({ status: 502, notJson: true }));
  await assert.rejects(client(html.impl).ownUser(), (e) => e.code === 'HTTP_ERROR' && /502/.test(e.message));
});

test('a result of "error" with HTTP 200 is still an error', async () => {
  const { impl } = fakeFetch(() => ({ body: { result: 'error', msg: 'odd' } }));
  await assert.rejects(client(impl).ownUser(), /odd/);
});

test('network failures become NETWORK errors; aborts pass through untouched', async () => {
  const net = async () => { throw new TypeError('fetch failed'); };
  await assert.rejects(client(net).ownUser(), (e) => e.code === 'NETWORK' && /Cannot reach/.test(e.message));
  const abort = async () => { throw Object.assign(new Error('aborted'), { name: 'AbortError' }); };
  await assert.rejects(client(abort).ownUser(), (e) => e.name === 'AbortError');
});

test('only authentication failures are fatal', () => {
  const E = B.ZulipError;
  assert.equal(B.isFatalZulipError(new E('x', { code: 'INVALID_API_KEY' })), true);
  assert.equal(B.isFatalZulipError(new E('x', { code: 'USER_DEACTIVATED' })), true);
  assert.equal(B.isFatalZulipError(new E('x', { status: 401 })), true);
  assert.equal(B.isFatalZulipError(new E('x', { code: 'NETWORK' })), false);
  assert.equal(B.isFatalZulipError(new E('x', { code: 'BAD_EVENT_QUEUE_ID', status: 400 })), false);
  assert.equal(B.isFatalZulipError(new Error('plain')), false);
});

test('uploadFile posts a multipart body with the file and returns its URL', async () => {
  let captured;
  const impl = async (url, init) => {
    captured = { url: String(url), init };
    return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ result: 'success', url: '/user_uploads/2/ab/shot.png', filename: 'shot.png' }) };
  };
  const out = await client(impl).uploadFile(new Uint8Array([137, 80, 78, 71]), 'shot.png', 'image/png');
  assert.deepEqual({ ...out }, { url: '/user_uploads/2/ab/shot.png', filename: 'shot.png' });
  assert.equal(captured.url, 'https://z.example.com/api/v1/user_uploads');
  assert.equal(captured.init.method, 'POST');
  assert.ok(captured.init.body instanceof FormData);
  const file = captured.init.body.get('file');
  assert.equal(file.name, 'shot.png');
  assert.equal(file.type, 'image/png');
  assert.equal(file.size, 4);
  assert.equal(captured.init.headers['Content-Type'], undefined, 'fetch must set the multipart boundary itself');
  assert.match(captured.init.headers.Authorization, /^Basic /);
});

test('uploadFile falls back to the legacy uri field and the given filename', async () => {
  const impl = async () => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => ({ result: 'success', uri: '/user_uploads/old.png' }) });
  const out = await client(impl).uploadFile(new Uint8Array(1), 'mine.png', 'image/png');
  assert.deepEqual({ ...out }, { url: '/user_uploads/old.png', filename: 'mine.png' });
});

test('uploadFile reports a too-large file, a rejected upload, a non-JSON error and a network failure', async () => {
  const big = async () => ({ ok: false, status: 413, headers: { get: () => null }, json: async () => { throw new Error('html'); } });
  await assert.rejects(client(big).uploadFile(new Uint8Array(1), 'a.png', 'image/png'), (e) => e.code === 'FILE_TOO_LARGE' && e.status === 413);
  const rej = async () => ({ ok: false, status: 400, headers: { get: () => null }, json: async () => ({ result: 'error', code: 'BAD_REQUEST', msg: 'File is larger than the limit' }) });
  await assert.rejects(client(rej).uploadFile(new Uint8Array(1), 'a.png', 'image/png'), /larger than the limit/);
  const html = async () => ({ ok: false, status: 502, headers: { get: () => null }, json: async () => { throw new Error('x'); } });
  await assert.rejects(client(html).uploadFile(new Uint8Array(1), 'a.png', 'image/png'), (e) => e.code === 'HTTP_ERROR' && /502/.test(e.message));
  const net = async () => { throw new TypeError('fetch failed'); };
  await assert.rejects(client(net).uploadFile(new Uint8Array(1), 'a.png', 'image/png'), (e) => e.code === 'NETWORK');
});
