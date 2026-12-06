(function (root) {
  'use strict';
  const L = root.Looping;
  if (!L || !L.bot || L.bot.createZulipClient) return;

  const DEFAULT_LONGPOLL_S = 90;

  class ZulipError extends Error {
    constructor(message, { code, status, retryAfter, queueId } = {}) {
      super(message);
      this.name = 'ZulipError';
      this.code = code || 'ERROR';
      this.status = status || 0;
      this.retryAfter = retryAfter || 0;
      this.queueId = queueId || null;
    }
  }

  const FATAL_CODES = new Set(['INVALID_API_KEY', 'USER_DEACTIVATED', 'REALM_DEACTIVATED', 'UNAUTHORIZED']);

  // Authentication problems will not fix themselves, so the poller stops on them.
  const isFatal = (error) =>
    error instanceof ZulipError && (FATAL_CODES.has(error.code) || error.status === 401 || error.status === 403);

  function basicAuth(email, apiKey) {
    const bytes = new TextEncoder().encode(`${email}:${apiKey}`);
    let binary = '';
    for (const b of bytes) binary += String.fromCharCode(b);
    return `Basic ${btoa(binary)}`;
  }

  function createZulipClient({ serverUrl, email, apiKey, fetchImpl }) {
    const doFetch = fetchImpl || ((...args) => root.fetch(...args));
    const base = `${serverUrl.replace(/\/+$/, '')}/api/v1`;
    const auth = basicAuth(email, apiKey);

    async function call(method, path, params, { signal } = {}) {
      const query = new URLSearchParams();
      for (const [k, v] of Object.entries(params || {})) {
        if (v !== undefined && v !== null) query.set(k, typeof v === 'string' ? v : JSON.stringify(v));
      }
      const get = method === 'GET';
      const url = `${base}${path}${get && [...query].length ? `?${query}` : ''}`;
      const init = { method, headers: { Authorization: auth }, signal };
      if (!get) {
        init.headers['Content-Type'] = 'application/x-www-form-urlencoded';
        init.body = query.toString();
      }
      let res;
      try {
        res = await doFetch(url, init);
      } catch (e) {
        if (e && e.name === 'AbortError') throw e;
        throw new ZulipError(`Cannot reach the Zulip server: ${e && e.message ? e.message : e}`, { code: 'NETWORK' });
      }
      let body = null;
      try {
        body = await res.json();
      } catch (_) {
        /* non-JSON error page from a proxy */
      }
      if (res.ok && body && body.result === 'success') return body;
      const retryHeader = Number(res.headers && res.headers.get && res.headers.get('retry-after'));
      throw new ZulipError((body && body.msg) || `Zulip returned HTTP ${res.status}`, {
        code: body && body.code ? body.code : res.status === 429 ? 'RATE_LIMIT_HIT' : 'HTTP_ERROR',
        status: res.status,
        retryAfter: (body && body['retry-after']) || (Number.isFinite(retryHeader) ? retryHeader : 0),
        queueId: body && body.queue_id,
      });
    }

    return {
      ownUser: () => call('GET', '/users/me'),

      // Only message events from the command channel are requested, so the
      // bot never sees (or has to filter) anything else. "stream" is used
      // rather than "channel" because it works on every Zulip version.
      register: (channel) =>
        call('POST', '/register', {
          event_types: ['message'],
          narrow: [['stream', channel]],
          idle_queue_timeout: 3600,
          apply_markdown: false,
          client_capabilities: { notification_settings_null: true },
        }),

      events: (queueId, lastEventId, { signal } = {}) =>
        call('GET', '/events', { queue_id: queueId, last_event_id: lastEventId }, { signal }),

      sendChannel: (channel, topic, content) =>
        call('POST', '/messages', { type: 'stream', to: channel, topic, content }),

      // Uploads one file and returns the URL Zulip stored it under. The file
      // goes in a multipart body, so the form Content-Type header (with its
      // boundary) is left for fetch to set.
      uploadFile: async (bytes, filename, mimeType) => {
        const form = new FormData();
        form.append('file', new Blob([bytes], { type: mimeType }), filename);
        let res;
        try {
          res = await doFetch(`${base}/user_uploads`, { method: 'POST', headers: { Authorization: auth }, body: form });
        } catch (e) {
          throw new ZulipError(`Cannot reach the Zulip server: ${e && e.message ? e.message : e}`, { code: 'NETWORK' });
        }
        let body = null;
        try {
          body = await res.json();
        } catch (_) {
          /* non-JSON error page */
        }
        if (res.ok && body && body.result === 'success') return { url: body.url || body.uri, filename: body.filename || filename };
        throw new ZulipError((body && body.msg) || `Zulip returned HTTP ${res.status} for the upload`, {
          code: body && body.code ? body.code : res.status === 413 ? 'FILE_TOO_LARGE' : 'HTTP_ERROR',
          status: res.status,
        });
      },

      subscriptions: () => call('GET', '/users/me/subscriptions'),

      deleteQueue: (queueId) => call('DELETE', '/events', { queue_id: queueId }),
    };
  }

  Object.assign(L.bot, { createZulipClient, ZulipError, isFatalZulipError: isFatal, DEFAULT_LONGPOLL_S });
})(globalThis);
