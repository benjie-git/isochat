'use strict';

const dns = require('node:dns').promises;
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const { Readable } = require('node:stream');

const MAX_REDIRECTS = 5;
const NATIVE_FETCH = globalThis.fetch;
const MAX_429_RETRIES = 1;
const DEFAULT_429_WAIT_MS = 1000;
const MAX_429_WAIT_MS = 3000;

function combineSignals(outerSignal, timeoutMs) {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const onAbort = () => controller.abort();
  if (outerSignal) {
    if (outerSignal.aborted) controller.abort();
    else outerSignal.addEventListener('abort', onAbort, { once: true });
  }
  return {
    signal: controller.signal,
    timedOut: () => timedOut,
    cleanup() {
      clearTimeout(timer);
      if (outerSignal) outerSignal.removeEventListener('abort', onAbort);
    },
  };
}

function isPrivateIPv4(ip) {
  const parts = ip.split('.').map((part) => Number(part));
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return true;
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0 && parts[2] === 0) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a >= 224) return true;
  return false;
}

function parseIPv6Groups(ip) {
  const withoutZone = String(ip || '').split('%')[0].toLowerCase();
  if (!withoutZone) return null;
  const doubleColonParts = withoutZone.split('::');
  if (doubleColonParts.length > 2) return null;

  const parseHalf = (half) => {
    if (!half) return [];
    const tokens = half.split(':');
    const out = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i];
      if (token.includes('.')) {
        if (i !== tokens.length - 1) return null;
        const octets = token.split('.').map((p) => Number(p));
        if (octets.length !== 4 || octets.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) return null;
        out.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(token)) return null;
        out.push(Number.parseInt(token, 16));
      }
    }
    return out;
  };

  if (doubleColonParts.length === 1) {
    const groups = parseHalf(doubleColonParts[0]);
    return groups && groups.length === 8 ? groups : null;
  }
  const left = parseHalf(doubleColonParts[0]);
  const right = parseHalf(doubleColonParts[1]);
  if (!left || !right) return null;
  const missing = 8 - left.length - right.length;
  if (missing < 1) return null;
  return [...left, ...new Array(missing).fill(0), ...right];
}

function isPrivateIPv6(ip) {
  const groups = parseIPv6Groups(ip);
  if (!groups) return true;
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups;
  const allZeroPrefix6 = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0;
  // :: (unspecified) and ::1 (loopback)
  if (allZeroPrefix6 && g6 === 0 && (g7 === 0 || g7 === 1)) return true;
  // ::/96 IPv4-compatible
  if (allZeroPrefix6) {
    return isPrivateIPv4(`${g6 >> 8}.${g6 & 255}.${g7 >> 8}.${g7 & 255}`);
  }
  // ::ffff:0:0/96 IPv4-mapped
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    return isPrivateIPv4(`${g6 >> 8}.${g6 & 255}.${g7 >> 8}.${g7 & 255}`);
  }
  // ::ffff:0:0:0/96 IPv4-translated
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) {
    return isPrivateIPv4(`${g6 >> 8}.${g6 & 255}.${g7 >> 8}.${g7 & 255}`);
  }
  if ((g0 & 0xfe00) === 0xfc00) return true; // unique local fc00::/7
  if ((g0 & 0xffc0) === 0xfe80) return true; // link local fe80::/10
  if ((g0 & 0xffc0) === 0xfec0) return true; // deprecated site-local fec0::/10
  if ((g0 & 0xff00) === 0xff00) return true; // multicast ff00::/8
  if (g0 === 0x0064 && g1 === 0xff9b && ((g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) || g2 === 0x0001)) return true; // NAT64
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return true; // discard 0100::/64
  if (g0 === 0x2001 && g1 === 0x0db8) return true; // documentation 2001:db8::/32
  return false;
}

function isPrivateAddress(address) {
  const bare = String(address || '').split('%')[0];
  const family = net.isIP(bare);
  if (family === 4) return isPrivateIPv4(bare);
  if (family === 6) return isPrivateIPv6(address);
  return true;
}

async function resolveSafeUrl(rawUrl) {
  let url;
  try {
    url = new URL(String(rawUrl || '').trim());
  } catch {
    throw new Error('Invalid URL.');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('Only http:// and https:// URLs are allowed.');
  }
  if (url.username || url.password) {
    throw new Error('URLs with embedded credentials are not allowed.');
  }
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  const bareHost = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  if (!bareHost) throw new Error('URL has no hostname.');
  if (bareHost === 'localhost' || bareHost.endsWith('.localhost') || bareHost.endsWith('.local') || bareHost.endsWith('.internal') || bareHost.endsWith('.home.arpa') || bareHost === 'metadata.google.internal') {
    throw new Error('Local and private network addresses are blocked.');
  }
  const ipFamily = net.isIP(bareHost.split('%')[0]);
  if (ipFamily) {
    if (isPrivateAddress(bareHost)) throw new Error('Local and private network addresses are blocked.');
    return { url, addresses: [{ address: bareHost, family: ipFamily }] };
  }
  let addresses;
  try {
    addresses = await dns.lookup(bareHost, { all: true, verbatim: true });
  } catch (error) {
    throw new Error(`Could not resolve host ${bareHost}: ${error.message || 'DNS failure'}`);
  }
  if (!addresses.length) throw new Error(`Could not resolve host ${bareHost}.`);
  if (addresses.some((entry) => isPrivateAddress(entry.address))) {
    throw new Error('Host resolves to a local or private network address; blocked.');
  }
  return { url, addresses };
}

async function assertSafeUrl(rawUrl) {
  const { url } = await resolveSafeUrl(rawUrl);
  return url;
}

function decompressionStreamFor(encoding) {
  const normalized = String(encoding || '').trim().toLowerCase();
  if (!normalized || normalized === 'identity') return null;
  if (normalized === 'gzip' || normalized === 'x-gzip') return new DecompressionStream('gzip');
  if (normalized === 'deflate') return new DecompressionStream('deflate');
  throw new Error(`Unsupported content encoding: ${normalized}.`);
}

async function readResponseText(res, maxBytes) {
  if (!res.body) return { text: '', truncated: false };
  const encoding = res.headers && typeof res.headers.get === 'function' ? res.headers.get('content-encoding') : '';
  const decoder = decompressionStreamFor(encoding);
  const body = decoder ? res.body.pipeThrough(decoder) : res.body;
  const reader = body.getReader();
  const chunks = [];
  let total = 0;
  let truncated = false;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      chunks.push(value.subarray(0, Math.max(0, maxBytes - (total - value.byteLength))));
      truncated = true;
      try {
        await reader.cancel();
      } catch {
        // Ignore cancellation failure.
      }
      break;
    }
    chunks.push(value);
  }
  const buf = Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)));
  const text = new TextDecoder('utf-8').decode(buf);
  return { text, truncated };
}

function requestPinned(url, addresses, { headers, signal } = {}) {
  if (typeof globalThis.fetch === 'function' && globalThis.fetch !== NATIVE_FETCH) {
    return globalThis.fetch(url, { headers, redirect: 'manual', signal });
  }
  const pinned = addresses[0];
  const transport = url.protocol === 'https:' ? https : http;
  const host = url.hostname.replace(/^\[|\]$/g, '');
  return new Promise((resolve, reject) => {
    const req = transport.request(
      {
        protocol: url.protocol,
        hostname: host,
        port: url.port || undefined,
        path: `${url.pathname}${url.search}`,
        method: 'GET',
        headers,
        signal,
        servername: url.protocol === 'https:' && !net.isIP(host) ? host : undefined,
        lookup(_hostname, options, callback) {
          const cb = typeof options === 'function' ? options : callback;
          if (typeof options === 'object' && options && options.all) {
            cb(null, [{ address: pinned.address, family: pinned.family }]);
          } else {
            cb(null, pinned.address, pinned.family);
          }
        },
      },
      (incoming) => {
        const status = incoming.statusCode || 0;
        const responseHeaders = new Headers();
        for (const [key, value] of Object.entries(incoming.headers || {})) {
          if (Array.isArray(value)) {
            for (const item of value) responseHeaders.append(key, item);
          } else if (value !== undefined) {
            responseHeaders.set(key, String(value));
          }
        }
        resolve({
          ok: status >= 200 && status < 300,
          status,
          statusText: incoming.statusMessage || '',
          headers: responseHeaders,
          body: Readable.toWeb(incoming),
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

function parseRetryAfterMs(value) {
  const raw = String(value || '').trim();
  if (!raw) return null;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds * 1000);
  const date = Date.parse(raw);
  if (Number.isFinite(date)) return Math.max(0, date - Date.now());
  return null;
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

async function fetchPublicResponse(rawUrl, { signal, timeoutMs, timeoutLabel, headers, retry429 = true } = {}) {
  const combined = combineSignals(signal, timeoutMs);
  let requestHeaders = headers && typeof headers === 'object' ? { ...headers } : headers;
  try {
    let resolved = await resolveSafeUrl(rawUrl);
    let res = null;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      let response;
      let retries = 0;
      for (;;) {
        try {
          response = await requestPinned(resolved.url, resolved.addresses, {
            headers: requestHeaders,
            signal: combined.signal,
          });
        } catch (error) {
          if (combined.timedOut()) throw new Error(`${timeoutLabel} timed out after ${timeoutMs / 1000}s.`);
          if (signal && signal.aborted) throw new Error('Aborted.');
          throw new Error(`Network error: ${error.message || error}`);
        }
        if (response.status !== 429 || !retry429 || retries >= MAX_429_RETRIES) break;
        const retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'));
        const waitMs = Math.min(retryAfterMs === null ? DEFAULT_429_WAIT_MS : retryAfterMs, MAX_429_WAIT_MS);
        try {
          await response.body?.cancel();
        } catch {
          // Ignore cancellation failure on the throttled response.
        }
        retries += 1;
        try {
          await sleepWithSignal(waitMs, combined.signal);
        } catch {
          if (combined.timedOut()) throw new Error(`${timeoutLabel} timed out after ${timeoutMs / 1000}s.`);
          if (signal && signal.aborted) throw new Error('Aborted.');
          throw new Error(`${timeoutLabel} failed.`);
        }
      }
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get('location');
        if (!location) throw new Error(`HTTP ${response.status} redirect without a Location header.`);
        if (hop === MAX_REDIRECTS) throw new Error(`Too many redirects (max ${MAX_REDIRECTS}).`);
        let next;
        try {
          next = new URL(location, resolved.url);
        } catch {
          throw new Error('Redirect returned an invalid URL.');
        }
        try {
          await response.body?.cancel();
        } catch {
          // Ignore cancellation failure on redirect responses.
        }
        if (next.origin !== resolved.url.origin && requestHeaders && typeof requestHeaders === 'object') {
          requestHeaders = Object.fromEntries(
            Object.entries(requestHeaders).filter(([key]) => !['authorization', 'x-subscription-token'].includes(key.toLowerCase())),
          );
        }
        resolved = await resolveSafeUrl(next.toString());
        continue;
      }
      res = response;
      break;
    }
    if (!res) throw new Error(`${timeoutLabel} failed.`);
    return { res, url: resolved.url, combined };
  } catch (error) {
    combined.cleanup();
    throw error;
  }
}

module.exports = {
  MAX_REDIRECTS,
  combineSignals,
  isPrivateIPv4,
  parseIPv6Groups,
  isPrivateIPv6,
  isPrivateAddress,
  resolveSafeUrl,
  assertSafeUrl,
  readResponseText,
  requestPinned,
  fetchPublicResponse,
  parseRetryAfterMs,
};
