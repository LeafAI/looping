(function (root) {
  'use strict';
  const L = (root.Looping = root.Looping || {});
  if (L.SITES) return;

  // Every chat site the extension is injected into. adapters.js has the
  // per-site DOM selectors; this table only names the sites so the background
  // worker (which has no DOM) can describe and find tabs.
  const SITES = Object.freeze([
    { name: 'ChatGPT', hosts: ['chatgpt.com', 'chat.openai.com'] },
    { name: 'Gemini', hosts: ['gemini.google.com'] },
    { name: 'DeepSeek', hosts: ['chat.deepseek.com'] },
    { name: 'Claude', hosts: ['claude.ai'] },
    { name: 'Grok', hosts: ['grok.com'] },
    { name: 'Kimi', hosts: ['kimi.com', 'www.kimi.com'] },
    { name: 'Qwen', hosts: ['chat.qwen.ai'] },
    { name: 'Mistral', hosts: ['chat.mistral.ai'] },
    { name: 'Copilot', hosts: ['copilot.microsoft.com'] },
    { name: 'Perplexity', hosts: ['www.perplexity.ai'] },
    { name: 'Doubao', hosts: ['www.doubao.com'] },
  ]);

  function siteForUrl(url) {
    let host;
    try {
      host = new URL(url).hostname;
    } catch (_) {
      return null;
    }
    const hit = SITES.find((s) => s.hosts.includes(host));
    return hit ? hit.name : null;
  }

  const SITE_MATCH_PATTERNS = Object.freeze(SITES.flatMap((s) => s.hosts.map((h) => `https://${h}/*`)));

  Object.assign(L, { SITES, siteForUrl, SITE_MATCH_PATTERNS });
})(globalThis);
