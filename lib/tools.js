'use strict';

const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { WorkspaceError, MAX_DOWNLOAD_BYTES, MAX_TEXT_BYTES } = require('./workspace');
const { extractPdf, MAX_PDF_BYTES } = require('./pdf');
const { checkSyntax, formatSyntaxResult } = require('./syntax');
const { toolGroups, toolAllowed, getToolDefinitions, findTool } = require('./tool-definitions');
const {
  combineSignals,
  isPrivateAddress,
  assertSafeUrl,
  readResponseText,
  fetchPublicResponse,
} = require('./safe-url');

let APP_VERSION = 'unknown';
try {
  APP_VERSION = require('../package.json').version || APP_VERSION;
} catch {
  // Keep the fallback when package.json is unavailable.
}
const USER_AGENT = `isochat/${APP_VERSION} (+https://github.com/benjie-git/isochat)`;
const ACCEPT_ENCODING = 'gzip, deflate';
const SEARCH_TIMEOUT_MS = 15000;
const FETCH_TIMEOUT_MS = 20000;
const DOWNLOAD_TIMEOUT_MS = 5 * 60 * 1000;
const MAX_FETCH_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_CHARS = 12000;
const MAX_MAX_CHARS = 30000;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_ATTACH_TEXT_BYTES = 256 * 1024;

// Brave Search applies a per-subscription rate limit over a 1-second sliding
// window (the free plan is 1 request/second). Space requests in-process and
// adapt to the plan limit advertised in X-RateLimit-Policy/Limit.
const BRAVE_WINDOW_MS = 1000;
const BRAVE_WINDOW_MARGIN_MS = 120;
const BRAVE_MAX_RETRIES = 3;
const BRAVE_DEFAULT_RATE_LIMIT = 1;

let braveRateLimit = BRAVE_DEFAULT_RATE_LIMIT;
let braveRequestStarts = [];
let braveSlotChain = Promise.resolve();

function updateBraveRateLimit(headers) {
  if (!headers || typeof headers.get !== 'function') return;
  let limit = 0;
  const policy = headers.get('x-ratelimit-policy');
  if (policy) {
    const perSecond = [];
    for (const part of String(policy).split(',')) {
      const match = /^\s*(\d+)\s*;\s*w=(\d+)\s*$/i.exec(part);
      if (match && Number(match[2]) === 1 && Number(match[1]) > 0) {
        perSecond.push(Number(match[1]));
      }
    }
    if (perSecond.length) limit = Math.min(...perSecond);
  }
  if (!limit) {
    const raw = headers.get('x-ratelimit-limit');
    if (raw) {
      const values = String(raw).split(',').map((part) => Number.parseInt(part.trim(), 10)).filter((n) => Number.isFinite(n) && n > 0);
      if (values.length) limit = values[0];
    }
  }
  if (limit > 0) {
    braveRateLimit = Math.min(Math.max(limit, 1), 100);
  }
}

function sleepWithSignal(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      reject(new Error('Aborted.'));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('Aborted.'));
    };
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, Math.max(0, ms));
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function reserveBraveRequestSlot(signal) {
  const previous = braveSlotChain;
  let release;
  braveSlotChain = new Promise((resolve) => { release = resolve; });
  try {
    await previous;
    for (;;) {
      if (signal && signal.aborted) throw new Error('Aborted.');
      const now = Date.now();
      const cutoff = now - (BRAVE_WINDOW_MS + BRAVE_WINDOW_MARGIN_MS);
      braveRequestStarts = braveRequestStarts.filter((start) => start > cutoff);
      if (braveRequestStarts.length < braveRateLimit) {
        braveRequestStarts.push(now);
        return;
      }
      const waitUntil = braveRequestStarts[0] + BRAVE_WINDOW_MS + BRAVE_WINDOW_MARGIN_MS;
      await sleepWithSignal(Math.max(20, waitUntil - now), signal);
    }
  } finally {
    release();
  }
}

function parseBraveErrorCode(text) {
  try {
    const json = JSON.parse(String(text || ''));
    return typeof json?.error?.code === 'string' ? json.error.code : '';
  } catch {
    return '';
  }
}

function parseBraveResetMs(headers) {
  if (!headers || typeof headers.get !== 'function') return 0;
  const raw = headers.get('x-ratelimit-reset');
  if (!raw) return 0;
  const value = Number.parseFloat(String(raw).split(',')[0].trim());
  return Number.isFinite(value) && value > 0 ? Math.ceil(value * 1000) : 0;
}


// ---------------------------------------------------------------------------
// HTML helpers
// ---------------------------------------------------------------------------

const NAMED_ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  mdash: '—',
  ndash: '–',
  hellip: '…',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  copy: '©',
  reg: '®',
  trade: '™',
  middot: '·',
  bull: '•',
};

function decodeEntities(text) {
  return String(text || '').replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]+);/gi, (match, entity) => {
    if (entity[0] === '#') {
      const code = entity[1] === 'x' || entity[1] === 'X'
        ? Number.parseInt(entity.slice(2), 16)
        : Number.parseInt(entity.slice(1), 10);
      if (Number.isFinite(code) && code > 0 && code <= 0x10ffff) {
        try {
          return String.fromCodePoint(code);
        } catch {
          return match;
        }
      }
      return match;
    }
    const mapped = NAMED_ENTITIES[entity.toLowerCase()];
    return mapped === undefined ? match : mapped;
  });
}

function stripTags(html) {
  return decodeEntities(String(html || '').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
}

function htmlToText(html) {
  let text = String(html || '');
  text = text.replace(/<!--[\s\S]*?-->/g, ' ');
  text = text.replace(/<(script|style|noscript|template|svg)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ');
  text = text.replace(/<\/?(?:p|div|section|article|main|header|footer|nav|aside|ul|ol|li|table|thead|tbody|tr|td|th|h[1-6]|blockquote|pre|br|hr)\b[^>]*>/gi, '\n');
  text = text.replace(/<[^>]*>/g, ' ');
  text = decodeEntities(text);
  text = text.replace(/\r/g, '');
  text = text.replace(/[ \t\f\v]+/g, ' ');
  text = text.replace(/\n\s*\n\s*\n+/g, '\n\n');
  text = text.split('\n').map((line) => line.trim()).join('\n');
  return text.trim();
}


// ---------------------------------------------------------------------------
// Attachment tools
// ---------------------------------------------------------------------------

function detectImageMime(buffer) {
  if (buffer.length >= 8 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47
    && buffer[4] === 0x0d && buffer[5] === 0x0a && buffer[6] === 0x1a && buffer[7] === 0x0a) {
    return 'image/png';
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg';
  }
  if (buffer.length >= 6) {
    const header = buffer.subarray(0, 6).toString('ascii');
    if (header === 'GIF87a' || header === 'GIF89a') return 'image/gif';
  }
  if (buffer.length >= 12 && buffer.subarray(0, 4).toString('ascii') === 'RIFF'
    && buffer.subarray(8, 12).toString('ascii') === 'WEBP') {
    return 'image/webp';
  }
  return '';
}

function isPdfBytes(buffer) {
  return buffer.length >= 5 && buffer.subarray(0, 5).toString('ascii') === '%PDF-';
}

function safeAttachmentName(name) {
  return String(name || 'file').replace(/[<>\r\n"]/g, '_');
}

async function attachFile(args, { workspace, signal }) {
  if (!workspace) throw new Error('Workspace is not available.');
  if (typeof args.path !== 'string' || !args.path.trim()) {
    throw new Error('path is required.');
  }
  const requestedPath = args.path.trim();
  const buffer = await workspace.readBytes({ path: requestedPath, maxBytes: MAX_PDF_BYTES });
  const name = path.posix.basename(requestedPath);
  const safeName = safeAttachmentName(name);

  if (isPdfBytes(buffer) || name.toLowerCase().endsWith('.pdf')) {
    const result = await extractPdf(buffer, { signal });
    if (result.kind === 'text') {
      const pages = Math.max(1, Number(result.pages) || 1);
      return {
        ok: true,
        content: `Attached PDF (${pages} ${pages === 1 ? 'page' : 'pages'}${result.truncated ? ', text truncated' : ''}): ${name}\n<file name="${safeName}">\n${result.text}\n</file>`,
      };
    }
    const pages = Math.max(1, Number(result.pages) || 1);
    const truncated = Boolean(result.truncated) || result.renderedPages < pages;
    return {
      ok: true,
      content: `Attached scanned PDF: ${name} (${pages} ${pages === 1 ? 'page' : 'pages'}${truncated ? `, first ${result.renderedPages} page images included` : ''}). The page images follow in the next user message.`,
      attachments: [
        {
          kind: 'image',
          format: 'pdf',
          name,
          mime: 'application/pdf',
          size: buffer.length,
          pages,
          renderedPages: result.renderedPages,
          truncated,
          images: result.images,
        },
      ],
    };
  }

  const imageMime = detectImageMime(buffer);
  if (imageMime) {
    if (buffer.length > MAX_IMAGE_BYTES) {
      throw new Error(`${name} is larger than 8 MB.`);
    }
    return {
      ok: true,
      content: `Attached image: ${name} (${imageMime}). The image follows in the next user message.`,
      attachments: [
        {
          kind: 'image',
          name,
          mime: imageMime,
          size: buffer.length,
          dataUrl: `data:${imageMime};base64,${buffer.toString('base64')}`,
        },
      ],
    };
  }

  if (buffer.length > MAX_ATTACH_TEXT_BYTES) {
    throw new Error(`${name} is too large to attach as text (limit 256 KB).`);
  }
  if (buffer.includes(0)) {
    throw new Error(
      `${name} is not a supported attachment. file_attach supports PDFs, images (PNG, JPEG, WebP, GIF), and UTF-8 text files.`,
    );
  }
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch {
    throw new Error(
      `${name} is not a supported attachment. file_attach supports PDFs, images (PNG, JPEG, WebP, GIF), and UTF-8 text files.`,
    );
  }
  if (!text.trim()) throw new Error(`${name} is empty.`);
  return {
    ok: true,
    content: `Attached file: ${name}\n<file name="${safeName}">\n${text}\n</file>`,
  };
}

// ---------------------------------------------------------------------------
// Web tools
// ---------------------------------------------------------------------------

function unwrapDuckDuckGoHref(rawHref) {
  const decoded = decodeEntities(String(rawHref || '').trim());
  let href = decoded;
  if (href.startsWith('//')) href = `https:${href}`;
  try {
    const url = new URL(href, 'https://duckduckgo.com');
    if (url.hostname.endsWith('duckduckgo.com')) {
      if (url.pathname === '/l/') {
        const target = url.searchParams.get('uddg');
        if (target) return target;
      }
      if (url.pathname === '/y.js' || url.pathname === '/settings') return '';
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
    return url.toString();
  } catch {
    return '';
  }
}

function parseDuckDuckGoLite(html) {
  const links = [];
  const linkRe = /<a\b([^>]*\bclass=['"]result-link['"][^>]*)>([\s\S]*?)<\/a>/gi;
  let match;
  while ((match = linkRe.exec(html))) {
    const attrs = match[1];
    const hrefMatch = attrs.match(/\bhref=['"]([^'"]+)['"]/i);
    const url = hrefMatch ? unwrapDuckDuckGoHref(hrefMatch[1]) : '';
    const title = stripTags(match[2]);
    if (url && title) links.push({ url, title });
  }
  const snippets = [];
  const snippetRe = /<td\b[^>]*\bclass=['"]result-snippet['"][^>]*>([\s\S]*?)<\/td>/gi;
  while ((match = snippetRe.exec(html))) {
    snippets.push(stripTags(match[1]));
  }
  return links.map((link, index) => ({ ...link, snippet: snippets[index] || '' }));
}

function parseDuckDuckGoHtml(html) {
  const links = [];
  const linkRe = /<a\b([^>]*\bclass=['"][^'"]*\bresult__a\b[^'"]*['"][^>]*)>([\s\S]*?)<\/a>/gi;
  let match;
  while ((match = linkRe.exec(html))) {
    const attrs = match[1];
    const hrefMatch = attrs.match(/\bhref=['"]([^'"]+)['"]/i);
    const url = hrefMatch ? unwrapDuckDuckGoHref(hrefMatch[1]) : '';
    const title = stripTags(match[2]);
    if (url && title) links.push({ url, title });
  }
  const snippets = [];
  const snippetRe = /<(?:a|div|span)\b[^>]*\bclass=['"][^'"]*\bresult__snippet\b[^'"]*['"][^>]*>([\s\S]*?)<\/(?:a|div|span)>/gi;
  while ((match = snippetRe.exec(html))) {
    snippets.push(stripTags(match[1]));
  }
  return links.map((link, index) => ({ ...link, snippet: snippets[index] || '' }));
}

function parseBingRss(xml) {
  const results = [];
  const itemRe = /<item\b[^>]*>([\s\S]*?)<\/item>/gi;
  let match;
  while ((match = itemRe.exec(xml))) {
    const block = match[1];
    const pick = (tag) => {
      const tagMatch = block.match(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i'));
      if (!tagMatch) return '';
      return tagMatch[1].replace(/^<!\[CDATA\[([\s\S]*?)\]\]>$/i, '$1');
    };
    const title = stripTags(decodeEntities(pick('title')));
    const url = decodeEntities(pick('link').trim());
    const snippet = stripTags(decodeEntities(pick('description')));
    if (!title || !url) continue;
    if (!/^https?:\/\//i.test(url)) continue;
    results.push({ title, url, snippet });
  }
  return results;
}

function parseBraveSearch(json) {
  const items = json && typeof json === 'object' && json.web && Array.isArray(json.web.results)
    ? json.web.results
    : [];
  const results = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const title = stripTags(item.title);
    const url = typeof item.url === 'string' ? item.url.trim() : '';
    if (!title || !/^https?:\/\//i.test(url)) continue;
    const extras = Array.isArray(item.extra_snippets)
      ? item.extra_snippets.map((part) => stripTags(part)).filter(Boolean)
      : [];
    const description = stripTags(item.description);
    const snippet = description || extras.join(' ');
    results.push({ title, url, snippet });
  }
  return results;
}

function formatSearchResults(results) {
  return results
    .map((result, index) => `${index + 1}. ${result.title}\n   ${result.url}${result.snippet ? `\n   ${result.snippet}` : ''}`)
    .join('\n\n');
}

async function webSearch({ query, max_results: maxResultsRaw } = {}, signal, searchApiKey = '') {
  const cleanQuery = typeof query === 'string' ? query.trim() : '';
  if (!cleanQuery) throw new Error('Search query is required.');
  if (cleanQuery.length > 500) throw new Error('Search query is too long (max 500 characters).');
  let maxResults = Number.parseInt(maxResultsRaw, 10);
  if (!Number.isFinite(maxResults)) maxResults = 5;
  maxResults = Math.min(Math.max(maxResults, 1), 10);

  const combined = combineSignals(signal, SEARCH_TIMEOUT_MS);
  const headers = {
    'User-Agent': USER_AGENT,
    Accept: 'application/rss+xml,application/xml,text/xml,text/html;q=0.9,*/*;q=0.5',
    'Accept-Language': 'en-US,en;q=0.9',
    'Accept-Encoding': ACCEPT_ENCODING,
  };
  try {
    const braveKey = typeof searchApiKey === 'string' ? searchApiKey.trim() : '';
    if (braveKey) {
      const url = new URL('https://api.search.brave.com/res/v1/web/search');
      url.searchParams.set('q', cleanQuery);
      url.searchParams.set('count', String(maxResults));
      let attempt = 0;
      for (;;) {
        try {
          await reserveBraveRequestSlot(combined.signal);
        } catch (error) {
          if (combined.timedOut()) throw new Error(`Web search timed out after ${SEARCH_TIMEOUT_MS / 1000}s.`);
          if (signal && signal.aborted) throw new Error('Aborted.');
          throw new Error(`Web search failed: ${error.message || error}`);
        }
        let response;
        try {
          const fetched = await fetchPublicResponse(url.toString(), {
            signal: combined.signal,
            timeoutMs: SEARCH_TIMEOUT_MS,
            timeoutLabel: 'Web search',
            retry429: false,
            headers: {
              'User-Agent': USER_AGENT,
              Accept: 'application/json',
              'Accept-Language': 'en-US,en;q=0.9',
              'Accept-Encoding': ACCEPT_ENCODING,
              'X-Subscription-Token': braveKey,
            },
          });
          response = fetched.res;
        } catch (error) {
          if (combined.timedOut()) throw new Error(`Web search timed out after ${SEARCH_TIMEOUT_MS / 1000}s.`);
          if (signal && signal.aborted) throw new Error('Aborted.');
          throw new Error(`Web search failed: ${error.message || error}`);
        }
        updateBraveRateLimit(response.headers);
        if (response.status === 429) {
          let errorText = '';
          try {
            errorText = (await readResponseText(response, 4096)).text;
          } catch {
            // Ignore unreadable error bodies.
          }
          const code = parseBraveErrorCode(errorText);
          if (code === 'QUOTA_LIMITED') {
            throw new Error('Brave Search monthly quota reached. Try again next month or upgrade the plan.');
          }
          if (code === 'CREDIT_EXHAUSTED' || code === 'USAGE_LIMIT_EXCEEDED') {
            throw new Error('Brave Search billing or usage limit reached. Check the Brave Search API plan.');
          }
          if (attempt >= BRAVE_MAX_RETRIES) {
            throw new Error('Brave Search rate limit reached. Try again shortly.');
          }
          const resetMs = parseBraveResetMs(response.headers);
          const delayMs = Math.max(1000, resetMs || 1000 * (2 ** attempt)) + BRAVE_WINDOW_MARGIN_MS;
          try {
            await sleepWithSignal(delayMs, combined.signal);
          } catch {
            if (combined.timedOut()) throw new Error(`Web search timed out after ${SEARCH_TIMEOUT_MS / 1000}s.`);
            throw new Error('Aborted.');
          }
          attempt += 1;
          continue;
        }
        if (!response.ok) {
          const status = response.status;
          try {
            await response.body?.cancel();
          } catch {
            // Ignore cancellation failure on error responses.
          }
          if (status === 401 || status === 403) {
            throw new Error('Brave Search rejected the API key. Check the Brave Search API key in Settings.');
          }
          throw new Error(`Brave Search returned HTTP ${status}.`);
        }
        const { text } = await readResponseText(response, MAX_FETCH_BYTES);
        let json;
        try {
          json = JSON.parse(text);
        } catch {
          throw new Error('Brave Search returned an invalid response.');
        }
        const results = parseBraveSearch(json).slice(0, maxResults);
        if (!results.length) return `No search results found for "${cleanQuery}".`;
        return formatSearchResults(results);
      }
    }

    const encoded = encodeURIComponent(cleanQuery);
    const endpoints = [
      { url: `https://www.bing.com/search?format=rss&count=10&q=${encoded}`, parse: parseBingRss },
      { url: `https://lite.duckduckgo.com/lite/?q=${encoded}`, parse: parseDuckDuckGoLite },
      { url: `https://html.duckduckgo.com/html/?q=${encoded}`, parse: parseDuckDuckGoHtml },
    ];
    let lastError = null;
    for (const endpoint of endpoints) {
      let res;
      try {
        res = await fetch(endpoint.url, { headers, signal: combined.signal, redirect: 'follow' });
      } catch (error) {
        if (combined.timedOut()) throw new Error(`Web search timed out after ${SEARCH_TIMEOUT_MS / 1000}s.`);
        if (signal && signal.aborted) throw new Error('Aborted.');
        lastError = error;
        continue;
      }
      if (!res.ok) {
        lastError = new Error(`Search provider returned HTTP ${res.status}.`);
        continue;
      }
      const body = await res.text();
      const results = endpoint.parse(body).slice(0, maxResults);
      if (results.length) {
        return formatSearchResults(results);
      }
    }
    if (lastError) throw new Error(`Web search failed: ${lastError.message || lastError}`);
    return `No search results found for "${cleanQuery}".`;
  } finally {
    combined.cleanup();
  }
}


async function* responseChunkIterable(res) {
  if (!res.body) return;
  const reader = res.body.getReader();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      if (value && value.byteLength) yield value;
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // Ignore cancellation failure.
    }
  }
}

async function fetchUrl({ url: rawUrl, max_chars: maxCharsRaw } = {}, signal) {
  let maxChars = Number.parseInt(maxCharsRaw, 10);
  if (!Number.isFinite(maxChars)) maxChars = DEFAULT_MAX_CHARS;
  maxChars = Math.min(Math.max(maxChars, 500), MAX_MAX_CHARS);

  const { res, url: current, combined } = await fetchPublicResponse(rawUrl, {
    signal,
    timeoutMs: FETCH_TIMEOUT_MS,
    timeoutLabel: 'Fetch',
    headers: {
      'User-Agent': USER_AGENT,
      Accept: 'text/html,application/xhtml+xml,text/plain,application/json,application/xml;q=0.9,*/*;q=0.5',
      'Accept-Language': 'en-US,en;q=0.9',
      'Accept-Encoding': ACCEPT_ENCODING,
    },
  });
  try {
    if (!res.ok) {
      if (res.status === 429) {
        throw new Error('The site is temporarily limiting automated requests (HTTP 429). Try again shortly.');
      }
      if (res.status === 403 && /challenge/i.test(res.headers.get('cf-mitigated') || '')) {
        try {
          await res.body?.cancel();
        } catch {
          // Ignore cancellation failure on the blocked response.
        }
        throw new Error('The site blocked automated access with a Cloudflare browser challenge (HTTP 403). Use web_search to look for an official public API or API documentation for this site, then fetch that endpoint instead if one is available; otherwise use another source.');
      }
      throw new Error(`The page returned HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ''}.`);
    }
    const contentType = String(res.headers.get('content-type') || '').toLowerCase();
    const isText = !contentType || contentType.startsWith('text/') || contentType.includes('json') || contentType.includes('xml') || contentType.includes('xhtml');
    if (!isText) {
      throw new Error(`Unsupported content type: ${contentType.split(';')[0]}. Only text and HTML pages can be read.`);
    }
    const { text: rawText, truncated: bytesTruncated } = await readResponseText(res, MAX_FETCH_BYTES);
    const looksHtml = contentType.includes('html') || /<html[\s>]|<body[\s>]|<title[\s>]/i.test(rawText.slice(0, 4000));
    let title = '';
    let text;
    if (looksHtml) {
      const titleMatch = rawText.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
      title = titleMatch ? stripTags(titleMatch[1]) : '';
      text = htmlToText(rawText);
    } else {
      text = rawText.trim();
    }
    if (!text) return `${current.toString()}\n\n(No readable text found on the page.)`;
    let clipped = text.length > maxChars;
    if (clipped) text = text.slice(0, maxChars);
    const header = `${title ? `${title}\n` : ''}URL: ${current.toString()}`;
    const notes = [];
    if (clipped) notes.push(`[Truncated to ${maxChars} characters.]`);
    if (bytesTruncated) notes.push('[Response body truncated at 2 MB.]');
    return `${header}\n\n${text}${notes.length ? `\n\n${notes.join(' ')}` : ''}`;
  } finally {
    combined.cleanup();
  }
}

async function webDownload({ url: rawUrl, path: relPath, overwrite = false } = {}, { workspace, signal } = {}) {
  if (!workspace) throw new Error('Workspace is not available.');
  if (typeof relPath !== 'string' || !relPath.trim()) throw new Error('path is required.');
  const overwriteAllowed = overwrite === true;
  const preflight = await workspace.resolveForWrite(relPath);
  if (preflight.exists && !overwriteAllowed) {
    throw new WorkspaceError(`${preflight.rel} already exists. Choose a different path or set overwrite to true.`, 'already_exists');
  }

  const { res, url: finalUrl, combined } = await fetchPublicResponse(rawUrl, {
    signal,
    timeoutMs: DOWNLOAD_TIMEOUT_MS,
    timeoutLabel: 'Download',
    headers: {
      'User-Agent': USER_AGENT,
      Accept: '*/*',
      'Accept-Language': 'en-US,en;q=0.9',
    },
  });
  try {
    if (!res.ok) {
      try {
        await res.body?.cancel();
      } catch {
        // Ignore cancellation failure on error responses.
      }
      if (res.status === 429) {
        throw new Error('The server is temporarily limiting requests (HTTP 429). Try again shortly.');
      }
      throw new Error(`The server returned HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ''}.`);
    }
    const declaredLength = Number.parseInt(res.headers.get('content-length') || '', 10);
    if (Number.isFinite(declaredLength) && declaredLength > MAX_DOWNLOAD_BYTES) {
      try {
        await res.body?.cancel();
      } catch {
        // Ignore cancellation failure when rejecting an oversized response.
      }
      throw new Error(`File is too large (${declaredLength} bytes; download limit is ${MAX_DOWNLOAD_BYTES} bytes).`);
    }
    const contentType = String(res.headers.get('content-type') || '').split(';')[0].trim();
    let saved;
    try {
      saved = await withWorkspaceWriteLock(workspace, () => workspace.writeStream({
        path: relPath,
        source: responseChunkIterable(res),
        maxBytes: MAX_DOWNLOAD_BYTES,
        overwrite: overwriteAllowed,
      }));
    } catch (error) {
      if (combined.timedOut()) throw new Error(`Download timed out after ${DOWNLOAD_TIMEOUT_MS / 1000}s.`);
      throw error;
    }
    return withFileLinkReminder(
      `Downloaded ${finalUrl}${contentType ? ` (${contentType})` : ''} to ${saved.rel} (${saved.bytes} bytes${saved.replaced ? ', replaced existing file' : ''}).`,
      saved.rel,
      workspace,
    );
  } finally {
    combined.cleanup();
  }
}

// ---------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------

function withWorkspaceWriteLock(workspace, fn) {
  if (workspace && typeof workspace.withWriteLock === 'function') return workspace.withWriteLock(fn);
  return fn();
}

function withFileLinkReminder(content, relPath, workspace, { htmlPage = false } = {}) {
  if (!workspace || typeof workspace.root !== 'string' || typeof relPath !== 'string') return content;
  const cleaned = relPath.trim().replace(/^\.\//, '');
  if (!cleaned || cleaned.includes('\0') || cleaned.includes('\\') || cleaned.startsWith('/')) return content;
  const normalized = path.posix.normalize(cleaned);
  if (normalized === '.' || normalized === '..' || normalized.startsWith('../')) return content;
  const url = pathToFileURL(path.join(workspace.root, ...normalized.split('/'))).href
    .replace(/[()]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
  const label = path.posix.basename(normalized).replace(/[\[\]]/g, '') || 'file';
  if (htmlPage) {
    return `${content}\nFile link: [${label}](${url}) — HTML page. If this is the site’s starting page, include this link in your reply.`;
  }
  return `${content}\nFile link: [${label}](${url}) — include this clickable link when mentioning the file.`;
}

function getCurrentTime() {
  const now = new Date();
  let resolved = {};
  try {
    resolved = Intl.DateTimeFormat().resolvedOptions();
  } catch {
    // Fall back to neutral defaults below.
  }
  const timeZone = resolved.timeZone || 'UTC';
  const locale = resolved.locale || 'en-US';
  let localTime = now.toString();
  try {
    localTime = new Intl.DateTimeFormat(locale, {
      weekday: 'short',
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      timeZoneName: 'short',
      timeZone,
    }).format(now);
  } catch {
    // Keep the Date.toString() fallback.
  }
  const offsetMinutes = -now.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? '+' : '-';
  const absoluteMinutes = Math.abs(offsetMinutes);
  const offset = `UTC${sign}${String(Math.floor(absoluteMinutes / 60)).padStart(2, '0')}:${String(absoluteMinutes % 60).padStart(2, '0')}`;
  return [
    `Current local time: ${localTime}`,
    `Time zone: ${timeZone}`,
    `UTC offset: ${offset}`,
    `Locale: ${locale}`,
    `UTC time (ISO 8601): ${now.toISOString()}`,
  ].join('\n');
}

async function executeTool(name, rawArguments, context = {}) {
  const tool = findTool(name);
  if (!tool) return { ok: false, error: `Unknown tool: ${name}` };
  const { workspace, signal, allowFiles = true, allowWeb = true, searchApiKey = '' } = context;
  const groups = toolGroups(tool);
  if ((groups.includes('read') || groups.includes('write')) && !allowFiles) {
    return { ok: false, error: 'File access is disabled in Settings.' };
  }
  if (groups.includes('web') && !allowWeb) {
    return { ok: false, error: 'Web search is disabled in Settings.' };
  }

  let args = rawArguments;
  if (typeof args === 'string') {
    try {
      args = JSON.parse(args);
    } catch {
      return { ok: false, error: 'Tool arguments were not valid JSON.' };
    }
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) args = {};

  try {
    switch (name) {
      case 'file_list':
        return { ok: true, content: await workspace.listFiles({ path: args.path || '', depth: args.depth }) };
      case 'file_glob':
        return { ok: true, content: await workspace.globFiles({ pattern: args.pattern, path: args.path || '' }) };
      case 'file_read':
        return { ok: true, content: await workspace.readFile({ path: args.path, offset: args.offset, limit: args.limit }) };
      case 'file_info':
        return { ok: true, content: await workspace.fileInfo({ path: args.path }) };
      case 'file_diff':
        return { ok: true, content: await workspace.fileDiff({ path_a: args.path_a, path_b: args.path_b }) };
      case 'file_check_syntax': {
        if (typeof args.path !== 'string' || !args.path.trim()) return { ok: false, error: 'file_check_syntax requires a file path.' };
        const { rel, content } = await workspace.readTextFile({ path: args.path, maxBytes: MAX_TEXT_BYTES });
        const result = checkSyntax({ path: rel, content, language: args.language });
        const formatted = formatSyntaxResult(rel, result);
        return {
          ok: true,
          content: result.language === 'html'
            ? withFileLinkReminder(formatted, rel, workspace, { htmlPage: true })
            : formatted,
        };
      }
      case 'file_attach':
        return await attachFile(args, { workspace, signal });
      case 'file_search':
        return { ok: true, content: await workspace.searchFiles({ pattern: args.pattern, path: args.path || '', include: args.include || '' }) };
      case 'file_write':
        return {
          ok: true,
          content: withFileLinkReminder(
            await withWorkspaceWriteLock(workspace, () => workspace.writeFile({ path: args.path, content: args.content })),
            args.path,
            workspace,
          ),
        };
      case 'file_edit':
        return {
          ok: true,
          content: withFileLinkReminder(
            await withWorkspaceWriteLock(workspace, () => workspace.editFile({
              path: args.path,
              old_string: args.old_string,
              new_string: args.new_string,
              replace_all: args.replace_all === true,
            })),
            args.path,
            workspace,
          ),
        };
      case 'file_patch':
        return {
          ok: true,
          content: withFileLinkReminder(
            await withWorkspaceWriteLock(workspace, () => workspace.patchFile({
              path: args.path,
              edits: args.edits,
            })),
            args.path,
            workspace,
          ),
        };
      case 'file_move':
        return {
          ok: true,
          content: withFileLinkReminder(
            await withWorkspaceWriteLock(workspace, () => workspace.moveFile({
              source: args.source,
              destination: args.destination,
              overwrite: args.overwrite === true,
            })),
            args.destination,
            workspace,
          ),
        };
      case 'file_convert':
        return {
          ok: true,
          content: withFileLinkReminder(
            await withWorkspaceWriteLock(workspace, () => workspace.convertFile({
              source: args.source,
              destination: args.destination,
              overwrite: args.overwrite === true,
              signal,
            })),
            args.destination,
            workspace,
          ),
        };
      case 'web_search':
        return { ok: true, content: await webSearch(args, signal, searchApiKey) };
      case 'web_fetch':
        return { ok: true, content: await fetchUrl(args, signal) };
      case 'web_download':
        return { ok: true, content: await webDownload(args, { workspace, signal }) };
      case 'time_now':
        return { ok: true, content: getCurrentTime() };
      default:
        return { ok: false, error: `Unknown tool: ${name}` };
    }
  } catch (error) {
    if (error instanceof WorkspaceError) return { ok: false, error: error.message };
    if (signal && signal.aborted) return { ok: false, error: 'Tool call was stopped by the user.' };
    return { ok: false, error: error && error.message ? error.message : 'Tool failed.' };
  }
}

module.exports = {
  getToolDefinitions,
  executeTool,
  // Exported for tests.
  _internal: {
    parseBingRss,
    parseBraveSearch,
    parseDuckDuckGoLite,
    parseDuckDuckGoHtml,
    htmlToText,
    isPrivateAddress,
    assertSafeUrl,
    detectImageMime,
  },
};
