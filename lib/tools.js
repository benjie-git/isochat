'use strict';

const dns = require('node:dns').promises;
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const path = require('node:path');
const { Readable } = require('node:stream');
const { pathToFileURL } = require('node:url');
const { WorkspaceError, MAX_DOWNLOAD_BYTES, MAX_TEXT_BYTES } = require('./workspace');
const { extractPdf, MAX_PDF_BYTES } = require('./pdf');
const { checkSyntax, formatSyntaxResult } = require('./syntax');

const USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const SEARCH_TIMEOUT_MS = 15000;
const FETCH_TIMEOUT_MS = 20000;
const DOWNLOAD_TIMEOUT_MS = 5 * 60 * 1000;
const MAX_FETCH_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_CHARS = 12000;
const MAX_MAX_CHARS = 30000;
const MAX_REDIRECTS = 5;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_ATTACH_TEXT_BYTES = 256 * 1024;

const TOOLS = [
  {
    group: 'read',
    definition: {
      type: 'function',
      function: {
        name: 'list_files',
        description:
          'List files and directories inside the workspace. Paths are relative to the workspace root. The .git directory is skipped and symlinks are not followed.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Relative directory path. Omit or use "" for the workspace root.' },
            depth: { type: 'integer', description: 'How many directory levels to show (1-6, default 2).' },
          },
          additionalProperties: false,
        },
      },
    },
  },
  {
    group: 'read',
    definition: {
      type: 'function',
      function: {
        name: 'read_file',
        description:
          'Read a UTF-8 text file from the workspace. Returns line-numbered content (line number, tab, text). The line-number prefix is not part of the file; never include it in edit_file old_string. Large files are streamed in chunks: use offset and limit to page through lines, and each response is capped at 2 MB of returned line content.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Relative path to the file.' },
            offset: { type: 'integer', description: '1-based first line to return (default 1).' },
            limit: { type: 'integer', description: 'Maximum number of lines to return (default 2000, max 5000). The returned chunk is also capped at 2 MB.' },
          },
          required: ['path'],
          additionalProperties: false,
        },
      },
    },
  },
  {
    group: 'read',
    definition: {
      type: 'function',
      function: {
        name: 'check_syntax',
        description:
          'Check the syntax of a UTF-8 file in the workspace without executing it. Supports JavaScript/JSX, TypeScript/TSX, JSON/JSONC, HTML/HTML5 (including html-validate rules plus inline script JavaScript and style CSS syntax), CSS, Python, YAML, XML/SVG, and CSV/TSV. Returns diagnostics with file, line, column, and severity. Use this after writing or editing code or structured data to catch syntax errors before replying. Files are limited to 5 MB. This checks syntax only, not runtime behavior, imports, or tests.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Relative path to the file to check.' },
            language: {
              type: 'string',
              description:
                'Optional language override, usually inferred from the file extension. Supported: javascript, jsx, typescript, tsx, json, jsonc, html, css, python, yaml, xml, svg, csv, tsv.',
            },
          },
          required: ['path'],
          additionalProperties: false,
        },
      },
    },
  },
  {
    group: 'read',
    definition: {
      type: 'function',
      function: {
        name: 'attach_file',
        description:
          'Attach a file from the workspace to this conversation so you can view it. PDFs with selectable text are returned as text; scanned/image-only PDFs are rendered as page images. Images (PNG, JPEG, WebP, GIF) and plain text files are also supported. Image files and rendered PDF page images are provided in the next user message.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Relative path to a PDF, image, or UTF-8 text file in the workspace.' },
          },
          required: ['path'],
          additionalProperties: false,
        },
      },
    },
  },
  {
    group: 'read',
    definition: {
      type: 'function',
      function: {
        name: 'search_files',
        description:
          'Search text files in the workspace with a JavaScript regular expression. Returns matching lines as path:line: text. Skips binary files, symlinks, and .git.',
        parameters: {
          type: 'object',
          properties: {
            pattern: { type: 'string', description: 'Regular expression to search for on each line.' },
            path: { type: 'string', description: 'Optional relative directory or file to limit the search.' },
            include: { type: 'string', description: 'Optional filename glob filter such as "*.md" or "src/**/*.js".' },
          },
          required: ['pattern'],
          additionalProperties: false,
        },
      },
    },
  },
  {
    group: 'write',
    definition: {
      type: 'function',
      function: {
        name: 'write_file',
        description:
          'Create a new text file or completely replace an existing file in the workspace. For existing files, use patch_file when several separated sections change or edit_file for one small change; only rewrite the whole file when most of it changes or the file is small. After a successful write, include a Markdown file:// link to the file in your reply so the user can open it; the workspace absolute path is in the system prompt.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Relative path to the file.' },
            content: { type: 'string', description: 'Full file content to write.' },
          },
          required: ['path', 'content'],
          additionalProperties: false,
        },
      },
    },
  },
  {
    group: 'write',
    definition: {
      type: 'function',
      function: {
        name: 'edit_file',
        description:
          'Replace one exact text string in a workspace file. old_string must match the file exactly; it must be unique unless replace_all is true. Read the file first and copy its text without line-number prefixes. For multiple changes to the same file, use patch_file once instead of calling edit_file repeatedly. Large files are streamed and rewritten atomically; the edited file may be up to 50 MB. After a successful edit, include a Markdown file:// link to the file in your reply so the user can open it; the workspace absolute path is in the system prompt.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Relative path to the file.' },
            old_string: { type: 'string', description: 'Exact existing text to replace.' },
            new_string: { type: 'string', description: 'Replacement text.' },
            replace_all: { type: 'boolean', description: 'Replace every occurrence instead of requiring a unique match.' },
          },
          required: ['path', 'old_string', 'new_string'],
          additionalProperties: false,
        },
      },
    },
  },
  {
    group: 'write',
    definition: {
      type: 'function',
      function: {
        name: 'patch_file',
        description:
          'Apply multiple exact text replacements to one workspace file in a single atomic operation. Use this for multi-section edits to an existing file instead of repeated edit_file calls or rewriting the whole file with write_file. Each edit is matched against the original file text, so earlier edits do not shift later matches. Edits must be disjoint and non-overlapping; if any edit is missing, ambiguous, or overlaps another, the file is left unchanged. old_string must match exactly and be unique unless replace_all is true for that edit. Read the file first and copy its text without line-number prefixes. Supports up to 100 edits and an edited file up to 50 MB. After a successful patch, include a Markdown file:// link to the file in your reply so the user can open it; the workspace absolute path is in the system prompt.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Relative path to the file.' },
            edits: {
              type: 'array',
              minItems: 1,
              maxItems: 100,
              description: 'Non-overlapping exact replacements to apply against the original file.',
              items: {
                type: 'object',
                properties: {
                  old_string: { type: 'string', description: 'Exact existing text to replace.' },
                  new_string: { type: 'string', description: 'Replacement text.' },
                  replace_all: { type: 'boolean', description: 'Replace every occurrence instead of requiring a unique match.' },
                },
                required: ['old_string', 'new_string'],
                additionalProperties: false,
              },
            },
          },
          required: ['path', 'edits'],
          additionalProperties: false,
        },
      },
    },
  },
  {
    group: 'write',
    definition: {
      type: 'function',
      function: {
        name: 'move_file',
        description:
          'Move or rename a file inside the workspace to a new relative path. Creates missing parent directories. Only regular files can be moved: directories, symlinks, and hard-linked files are refused. Fails if the destination already exists unless overwrite is true. To delete a file, move it into a Trash folder at the workspace root (for example, Trash/<filename>) and choose a unique name rather than overwriting; there is no separate delete tool. After a successful move, include a Markdown file:// link to the new path in your reply; the workspace absolute path is in the system prompt.',
        parameters: {
          type: 'object',
          properties: {
            source: { type: 'string', description: 'Relative path of the existing file to move.' },
            destination: { type: 'string', description: 'New relative path for the file.' },
            overwrite: { type: 'boolean', description: 'Replace an existing file at the destination (default false).' },
          },
          required: ['source', 'destination'],
          additionalProperties: false,
        },
      },
    },
  },
  {
    group: 'web',
    definition: {
      type: 'function',
      function: {
        name: 'web_search',
        description:
          'Search the web and return titles, URLs, and snippets. Use fetch_url to read a result page when needed.',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'Search query.' },
            max_results: { type: 'integer', description: 'Maximum number of results to return (1-10, default 5).' },
          },
          required: ['query'],
          additionalProperties: false,
        },
      },
    },
  },
  {
    group: 'web',
    definition: {
      type: 'function',
      function: {
        name: 'fetch_url',
        description:
          'Fetch a public web page and return its readable text with HTML stripped. Redirects are followed up to 5 hops; private and local network addresses are blocked.',
        parameters: {
          type: 'object',
          properties: {
            url: { type: 'string', description: 'http:// or https:// URL to fetch.' },
            max_chars: { type: 'integer', description: 'Maximum characters of text to return (default 12000, max 30000).' },
          },
          required: ['url'],
          additionalProperties: false,
        },
      },
    },
  },
  {
    groups: ['web', 'write'],
    definition: {
      type: 'function',
      function: {
        name: 'web_download',
        description:
          'Download a file from a public http:// or https:// URL and save it inside the workspace at a specific relative path. Supports any content type: text, images, video, audio, PDFs, archives, and other binary files up to 500 MB. Redirects are followed up to 5 hops; private and local network addresses are blocked. Requires both web and file access. Fails if the destination already exists unless overwrite is true. After a successful download, include a Markdown file:// link to the saved file in your reply.',
        parameters: {
          type: 'object',
          properties: {
            url: { type: 'string', description: 'http:// or https:// URL of the file to download.' },
            path: { type: 'string', description: 'Relative path in the workspace where the downloaded file should be saved.' },
            overwrite: { type: 'boolean', description: 'Replace an existing file at the destination (default false).' },
          },
          required: ['url', 'path'],
          additionalProperties: false,
        },
      },
    },
  },
];

function toolGroups(tool) {
  return Array.isArray(tool.groups) ? tool.groups : [tool.group];
}

function toolAllowed(tool, { allowFiles = true, allowWeb = true } = {}) {
  const groups = toolGroups(tool);
  if ((groups.includes('read') || groups.includes('write')) && !allowFiles) return false;
  if (groups.includes('web') && !allowWeb) return false;
  return true;
}

function getToolDefinitions({ allowFiles = true, allowWeb = true } = {}) {
  return TOOLS.filter((tool) => toolAllowed(tool, { allowFiles, allowWeb })).map((tool) => tool.definition);
}

function findTool(name) {
  return TOOLS.find((tool) => tool.definition.function.name === name) || null;
}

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
// URL safety
// ---------------------------------------------------------------------------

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

async function readResponseText(res, maxBytes) {
  if (!res.body) return { text: '', truncated: false };
  const reader = res.body.getReader();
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
      `${name} is not a supported attachment. attach_file supports PDFs, images (PNG, JPEG, WebP, GIF), and UTF-8 text files.`,
    );
  }
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch {
    throw new Error(
      `${name} is not a supported attachment. attach_file supports PDFs, images (PNG, JPEG, WebP, GIF), and UTF-8 text files.`,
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

async function webSearch({ query, max_results: maxResultsRaw } = {}, signal) {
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
  };
  try {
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
        return results
          .map((result, index) => `${index + 1}. ${result.title}\n   ${result.url}${result.snippet ? `\n   ${result.snippet}` : ''}`)
          .join('\n\n');
      }
    }
    if (lastError) throw new Error(`Web search failed: ${lastError.message || lastError}`);
    return `No search results found for "${cleanQuery}".`;
  } finally {
    combined.cleanup();
  }
}

const NATIVE_FETCH = globalThis.fetch;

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

async function fetchPublicResponse(rawUrl, { signal, timeoutMs, timeoutLabel, headers } = {}) {
  const combined = combineSignals(signal, timeoutMs);
  try {
    let resolved = await resolveSafeUrl(rawUrl);
    let res = null;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      let response;
      try {
        response = await requestPinned(resolved.url, resolved.addresses, {
          headers,
          signal: combined.signal,
        });
      } catch (error) {
        if (combined.timedOut()) throw new Error(`${timeoutLabel} timed out after ${timeoutMs / 1000}s.`);
        if (signal && signal.aborted) throw new Error('Aborted.');
        throw new Error(`Network error: ${error.message || error}`);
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
    },
  });
  try {
    if (!res.ok) {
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
      saved = await workspace.writeStream({
        path: relPath,
        source: responseChunkIterable(res),
        maxBytes: MAX_DOWNLOAD_BYTES,
        overwrite: overwriteAllowed,
      });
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

function withFileLinkReminder(content, relPath, workspace) {
  if (!workspace || typeof workspace.root !== 'string' || typeof relPath !== 'string') return content;
  const cleaned = relPath.trim().replace(/^\.\//, '');
  if (!cleaned || cleaned.includes('\0') || cleaned.includes('\\') || cleaned.startsWith('/')) return content;
  const normalized = path.posix.normalize(cleaned);
  if (normalized === '.' || normalized === '..' || normalized.startsWith('../')) return content;
  const url = pathToFileURL(path.join(workspace.root, ...normalized.split('/'))).href
    .replace(/[()]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
  const label = path.posix.basename(normalized).replace(/[\[\]]/g, '') || 'file';
  return `${content}\nFile link: [${label}](${url}) — include a Markdown link like this to the file in your reply so the user can open it.`;
}

async function executeTool(name, rawArguments, context = {}) {
  const tool = findTool(name);
  if (!tool) return { ok: false, error: `Unknown tool: ${name}` };
  const { workspace, signal, allowFiles = true, allowWeb = true } = context;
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
      case 'list_files':
        return { ok: true, content: await workspace.listFiles({ path: args.path || '', depth: args.depth }) };
      case 'read_file':
        return { ok: true, content: await workspace.readFile({ path: args.path, offset: args.offset, limit: args.limit }) };
      case 'check_syntax': {
        if (typeof args.path !== 'string' || !args.path.trim()) return { ok: false, error: 'check_syntax requires a file path.' };
        const { rel, content } = await workspace.readTextFile({ path: args.path, maxBytes: MAX_TEXT_BYTES });
        const result = checkSyntax({ path: rel, content, language: args.language });
        return { ok: true, content: formatSyntaxResult(rel, result) };
      }
      case 'attach_file':
        return await attachFile(args, { workspace, signal });
      case 'search_files':
        return { ok: true, content: await workspace.searchFiles({ pattern: args.pattern, path: args.path || '', include: args.include || '' }) };
      case 'write_file':
        return {
          ok: true,
          content: withFileLinkReminder(
            await workspace.writeFile({ path: args.path, content: args.content }),
            args.path,
            workspace,
          ),
        };
      case 'edit_file':
        return {
          ok: true,
          content: withFileLinkReminder(
            await workspace.editFile({
              path: args.path,
              old_string: args.old_string,
              new_string: args.new_string,
              replace_all: args.replace_all === true,
            }),
            args.path,
            workspace,
          ),
        };
      case 'patch_file':
        return {
          ok: true,
          content: withFileLinkReminder(
            await workspace.patchFile({
              path: args.path,
              edits: args.edits,
            }),
            args.path,
            workspace,
          ),
        };
      case 'move_file':
        return {
          ok: true,
          content: withFileLinkReminder(
            await workspace.moveFile({
              source: args.source,
              destination: args.destination,
              overwrite: args.overwrite === true,
            }),
            args.destination,
            workspace,
          ),
        };
      case 'web_search':
        return { ok: true, content: await webSearch(args, signal) };
      case 'fetch_url':
        return { ok: true, content: await fetchUrl(args, signal) };
      case 'web_download':
        return { ok: true, content: await webDownload(args, { workspace, signal }) };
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
    parseDuckDuckGoLite,
    parseDuckDuckGoHtml,
    htmlToText,
    isPrivateAddress,
    assertSafeUrl,
    detectImageMime,
  },
};
