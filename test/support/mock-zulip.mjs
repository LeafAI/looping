// A small in-memory Zulip server that speaks the subset of the REST API the
// extension uses: users/me, register, events (long poll), messages, subscriptions.
import { createServer } from 'node:http';

export async function startMockZulip({ email = 'bot@zulip.test', apiKey = 'test-key', subscribed = ['ops', 'alerts'] } = {}) {
  const state = {
    nextId: 100,
    nextEvent: 0,
    queues: new Map(),
    messages: [],
    waiters: [],
    requests: [],
    expireNext: false,
    uploads: [],
    maxUpload: 0,
  };
  const botUserId = 99;

  const json = (res, status, body, headers = {}) => {
    res.writeHead(status, { 'content-type': 'application/json', 'access-control-allow-origin': '*', ...headers });
    res.end(JSON.stringify(body));
  };
  const err = (res, status, code, msg, extra = {}) => json(res, status, { result: 'error', code, msg, ...extra });

  const readBody = (req) => new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => (data += c));
    req.on('end', () => resolve(new URLSearchParams(data)));
  });

  function deliver(message) {
    for (const q of state.queues.values()) {
      if (message.type === 'stream' && String(message.display_recipient) === q.channel) {
        q.events.push({ id: state.nextEvent++, type: 'message', message });
      }
    }
    const waiting = state.waiters.splice(0);
    waiting.forEach((w) => w());
  }

  const server = createServer(async (req, res) => {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' });
      return res.end();
    }
    const url = new URL(req.url, 'http://x');
    const expected = `Basic ${Buffer.from(`${email}:${apiKey}`).toString('base64')}`;
    state.requests.push({ method: req.method, path: url.pathname });
    if (req.headers.authorization !== expected) return err(res, 401, 'INVALID_API_KEY', 'Invalid API key');

    if (url.pathname === '/api/v1/users/me') return json(res, 200, { result: 'success', msg: '', user_id: botUserId, email, full_name: 'Looping Bot', is_bot: true });
    if (url.pathname === '/api/v1/users/me/subscriptions') return json(res, 200, { result: 'success', msg: '', subscriptions: subscribed.map((name) => ({ name })) });

    if (url.pathname === '/api/v1/register' && req.method === 'POST') {
      const body = await readBody(req);
      const narrow = JSON.parse(body.get('narrow') || '[]');
      const channel = narrow.find((n) => n[0] === 'stream' || n[0] === 'channel')?.[1];
      const id = `queue-${state.queues.size + 1}`;
      state.queues.set(id, { id, channel, events: [] });
      return json(res, 200, { result: 'success', msg: '', queue_id: id, last_event_id: -1, max_message_length: 10000, event_queue_longpoll_timeout_seconds: 90 });
    }

    if (url.pathname === '/api/v1/events' && req.method === 'GET') {
      const q = state.queues.get(url.searchParams.get('queue_id'));
      if (!q || state.expireNext) {
        state.expireNext = false;
        if (q) state.queues.delete(q.id);
        return err(res, 400, 'BAD_EVENT_QUEUE_ID', `Bad event queue ID: ${url.searchParams.get('queue_id')}`, { queue_id: url.searchParams.get('queue_id') });
      }
      const last = Number(url.searchParams.get('last_event_id'));
      const ready = () => q.events.filter((e) => e.id > last);
      if (!ready().length) {
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, 8000);
          state.waiters.push(() => { clearTimeout(timer); resolve(); });
          req.on('close', resolve);
        });
      }
      const events = ready();
      return json(res, 200, { result: 'success', msg: '', events: events.length ? events : [{ id: state.nextEvent++, type: 'heartbeat' }], queue_id: q.id });
    }

    if (url.pathname === '/api/v1/user_uploads' && req.method === 'POST') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const raw = Buffer.concat(chunks);
      const type = String(req.headers['content-type'] || '');
      const boundary = /boundary=(.+)$/.exec(type)?.[1];
      if (!boundary) return err(res, 400, 'BAD_REQUEST', 'Expected a multipart upload');
      const marker = Buffer.from(`--${boundary}`);
      const start = raw.indexOf(Buffer.from('\r\n\r\n'), raw.indexOf(marker)) + 4;
      const end = raw.lastIndexOf(Buffer.from(`\r\n--${boundary}`));
      const head = raw.subarray(raw.indexOf(marker), start).toString('latin1');
      const filename = /filename="([^"]+)"/.exec(head)?.[1] || 'file';
      const file = raw.subarray(start, end);
      if (state.maxUpload && file.length > state.maxUpload) return err(res, 413, 'BAD_REQUEST', 'File is larger than the limit');
      const id = state.uploads.length;
      state.uploads.push({ filename, bytes: file, contentType: /Content-Type: ([^\r\n]+)/i.exec(head)?.[1] });
      return json(res, 200, { result: 'success', msg: '', url: `/user_uploads/2/aa/${id}/${filename}`, uri: `/user_uploads/2/aa/${id}/${filename}`, filename });
    }

    if (url.pathname === '/api/v1/messages' && req.method === 'POST') {
      const body = await readBody(req);
      const message = {
        id: state.nextId++, type: 'stream', display_recipient: body.get('to'), subject: body.get('topic'),
        content: body.get('content'), sender_id: botUserId, sender_email: email, timestamp: Date.now(),
      };
      state.messages.push(message);
      deliver(message);
      return json(res, 200, { result: 'success', msg: '', id: message.id });
    }
    return err(res, 404, 'NOT_FOUND', `${req.method} ${url.pathname}`);
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  return {
    url: `http://127.0.0.1:${port}`,
    email,
    apiKey,
    messages: state.messages,
    uploads: state.uploads,
    setMaxUpload: (n) => { state.maxUpload = n; },
    requests: state.requests,
    // A human types into the command topic.
    say(channel, topic, content, from = { id: 7, email: 'me@zulip.test' }) {
      const message = { id: state.nextId++, type: 'stream', display_recipient: channel, subject: topic, content, sender_id: from.id, sender_email: from.email, timestamp: Date.now() };
      state.messages.push(message);
      deliver(message);
      return message;
    },
    expireQueues: () => { state.expireNext = true; state.waiters.splice(0).forEach((w) => w()); },
    posts: (channel, topic) => state.messages.filter((m) => m.sender_id === botUserId && m.display_recipient === channel && m.subject === topic),
    close: () => new Promise((r) => { state.waiters.splice(0).forEach((w) => w()); server.closeAllConnections?.(); server.close(r); }),
  };
}
