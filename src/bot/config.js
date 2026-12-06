(function (root) {
  'use strict';
  const L = root.Looping;
  if (!L || (L.bot && L.bot.sanitizeBotConfig)) return;
  L.bot = L.bot || {};

  const DEFAULT_BOT_CONFIG = Object.freeze({
    enabled: false,
    serverUrl: '',
    email: '',
    apiKey: '',
    commandChannel: '',
    commandTopic: '',
    notifyChannel: '',
    notifyTopic: '',
    allowedSenders: [],
    notifyEveryRounds: 0,
    hangAfterSec: 180,
    allowSnapshots: false,
  });

  const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
  const MAX_NAME = 60;

  // The API key travels in every request, so plain http is only allowed for a
  // server on this machine (development).
  function normalizeServerUrl(input) {
    const text = String(input === undefined || input === null ? '' : input).trim();
    if (!text) return { error: 'Server URL is required.' };
    let url;
    try {
      url = new URL(/^[a-z]+:\/\//i.test(text) ? text : `https://${text}`);
    } catch (_) {
      return { error: 'Server URL is not a valid URL.' };
    }
    const local = LOCAL_HOSTS.has(url.hostname);
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) {
      return { error: 'Server URL must use https (http is only allowed for localhost).' };
    }
    return { origin: url.origin };
  }

  const str = (v) => (typeof v === 'string' ? v.trim() : '');

  function sanitizeBotConfig(raw) {
    const r = raw && typeof raw === 'object' ? raw : {};
    const url = r.serverUrl ? normalizeServerUrl(r.serverUrl) : {};
    const senders = Array.isArray(r.allowedSenders)
      ? r.allowedSenders
      : typeof r.allowedSenders === 'string'
        ? r.allowedSenders.split(/[\s,;]+/)
        : [];
    return {
      enabled: Boolean(r.enabled),
      serverUrl: url.origin || '',
      email: str(r.email),
      apiKey: str(r.apiKey),
      commandChannel: str(r.commandChannel).slice(0, MAX_NAME),
      commandTopic: str(r.commandTopic).slice(0, MAX_NAME),
      notifyChannel: str(r.notifyChannel).slice(0, MAX_NAME),
      notifyTopic: str(r.notifyTopic).slice(0, MAX_NAME),
      allowedSenders: [...new Set(senders.map((s) => String(s).trim().toLowerCase()).filter(Boolean))],
      notifyEveryRounds: L.clampInt(r.notifyEveryRounds, 0, 1000, DEFAULT_BOT_CONFIG.notifyEveryRounds),
      hangAfterSec: L.clampInt(r.hangAfterSec, 60, 86400, DEFAULT_BOT_CONFIG.hangAfterSec),
      allowSnapshots: Boolean(r.allowSnapshots),
    };
  }

  // Returns a list of human-readable problems; empty means the bot can run.
  function validateBotConfig(cfg) {
    const problems = [];
    if (!cfg.serverUrl) problems.push('Server URL is required (https).');
    if (!cfg.email) problems.push('Bot email is required.');
    if (!cfg.apiKey) problems.push('Bot API key is required.');
    if (!cfg.commandChannel) problems.push('Command channel is required.');
    if (!cfg.commandTopic) problems.push('Command topic is required.');
    if (Boolean(cfg.notifyChannel) !== Boolean(cfg.notifyTopic)) {
      problems.push('Set both the notification channel and topic, or neither.');
    }
    return problems;
  }

  const isReady = (cfg) => cfg.enabled && validateBotConfig(cfg).length === 0;

  // Identifies the server/account/channel a stored event cursor belongs to.
  const cursorKey = (cfg) => [cfg.serverUrl, cfg.email.toLowerCase(), cfg.commandChannel.toLowerCase()].join('|');

  Object.assign(L.bot, { BOT_CONFIG_KEY: 'bot:config', BOT_STATE_KEY: 'bot:state', DEFAULT_BOT_CONFIG, normalizeServerUrl, sanitizeBotConfig, validateBotConfig, isReady, cursorKey });
})(globalThis);
