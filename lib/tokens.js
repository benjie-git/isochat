/*
 * Pure token formatting and estimation helpers shared between the renderer
 * (classic script) and Node tests (CommonJS).
 */
(function (root) {
  'use strict';

  const IMAGE_TOKEN_ESTIMATE = 1600;

  function formatTokenCount(value) {
    const n = Math.max(0, Number(value) || 0);
    if (n >= 1000000) {
      const v = n / 1000000;
      const text = v >= 10 ? v.toFixed(0) : v.toFixed(1);
      return `${text.replace(/\.0$/, '')}M`;
    }
    if (n >= 1000) {
      const v = n / 1000;
      const text = v >= 100 ? v.toFixed(0) : v.toFixed(1);
      return `${text.replace(/\.0$/, '')}k`;
    }
    return String(Math.round(n));
  }

  function estimateTextTokens(text) {
    if (!text) return 0;
    const str = String(text);
    let ascii = 0;
    let other = 0;
    for (let i = 0; i < str.length; i += 1) {
      if (str.charCodeAt(i) < 128) ascii += 1;
      else other += 1;
    }
    return Math.ceil(ascii / 4 + other * 0.9) + 1;
  }

  function estimateContentTokens(content) {
    if (typeof content === 'string') return estimateTextTokens(content);
    if (!Array.isArray(content)) return 0;
    let total = 0;
    for (const part of content) {
      if (typeof part === 'string') total += estimateTextTokens(part);
      else if (part && typeof part === 'object') {
        if (part.type === 'image_url') total += IMAGE_TOKEN_ESTIMATE;
        else if (typeof part.text === 'string') total += estimateTextTokens(part.text);
        else if (typeof part.content === 'string') total += estimateTextTokens(part.content);
      }
    }
    return total;
  }

  function estimateMessageTokens(msg) {
    if (!msg || typeof msg !== 'object') return 0;
    let total = 4 + estimateContentTokens(msg.content);
    if (Array.isArray(msg.tool_calls)) {
      for (const call of msg.tool_calls) {
        if (!call || typeof call !== 'object') continue;
        const fn = call.function && typeof call.function === 'object' ? call.function : {};
        total += 8 + estimateTextTokens(`${call.id || ''} ${fn.name || ''} ${fn.arguments || ''}`);
      }
    }
    if (Array.isArray(msg.partialToolCalls)) {
      for (const call of msg.partialToolCalls) {
        if (!call || typeof call !== 'object') continue;
        total += 8 + estimateTextTokens(`${call.name || ''} ${call.arguments || ''}`);
      }
    }
    return total;
  }

  function estimateRequestTokens(messages, toolDefinitions = null) {
    let total = 0;
    for (const msg of messages || []) total += estimateMessageTokens(msg);
    if (Array.isArray(toolDefinitions) && toolDefinitions.length) {
      total += 16 + estimateTextTokens(JSON.stringify(toolDefinitions));
    }
    return Math.ceil(total);
  }

  const api = {
    IMAGE_TOKEN_ESTIMATE,
    formatTokenCount,
    estimateTextTokens,
    estimateContentTokens,
    estimateMessageTokens,
    estimateRequestTokens,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  if (root && typeof root === 'object') {
    root.ISOCHAT_TOKENS = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : window);
