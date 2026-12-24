/*
 * Shared constants and validation helpers used by both the Electron main
 * process (CommonJS) and the renderer (classic script).
 */
(function (root) {
  'use strict';

  const DEFAULT_API_BASE = 'https://api.isoquant.ai/v1';

  const FALLBACK_MODELS = [
    {
      id: 'deepseek-v4.1-flash',
      name: 'DeepSeek V4.1 Flash',
      description: 'DeepSeek V4.1 Flash for reasoning, coding, and vision.',
      efforts: ['none', 'low', 'high', 'max'],
      context: 1048576,
      maxOutput: 393216,
    },
    {
      id: 'glm-5.3-flash',
      name: 'GLM-5.3-Flash',
      description: 'A multimodal model for coding, reasoning, and multi-step agent workflows.',
      efforts: ['low', 'high', 'max'],
      context: 1048576,
      maxOutput: 131072,
    },
  ];

  function parseLocalPort(value) {
    const raw = String(value ?? '').trim();
    if (!raw) return null;
    if (!/^\d+$/.test(raw)) {
      throw new Error('Local server port must be a whole number between 1 and 65535.');
    }
    const port = Number(raw);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error('Local server port must be between 1 and 65535.');
    }
    return port;
  }

  function normalizeLocalPort(value) {
    try {
      const port = parseLocalPort(value);
      return port === null ? '' : String(port);
    } catch {
      return '';
    }
  }

  function localApiBase(port) {
    return `http://127.0.0.1:${port}/v1`;
  }

  function normalizeApiBase(value) {
    let raw = String(value || '').trim() || DEFAULT_API_BASE;
    if (!/^https?:\/\//i.test(raw)) raw = `https://${raw}`;
    let url;
    try {
      url = new URL(raw);
    } catch {
      throw new Error('That API base URL is not valid.');
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      throw new Error('The API base URL must use http or https.');
    }
    const localHosts = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
    if (url.protocol === 'http:' && !localHosts.has(url.hostname)) {
      throw new Error('Use https for non-local API base URLs.');
    }
    url.hash = '';
    url.search = '';
    return url.toString().replace(/\/+$/, '');
  }

  const api = {
    DEFAULT_API_BASE,
    FALLBACK_MODELS,
    parseLocalPort,
    normalizeLocalPort,
    localApiBase,
    normalizeApiBase,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  if (root && typeof root === 'object') {
    root.ISOCHAT_SHARED = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : window);
