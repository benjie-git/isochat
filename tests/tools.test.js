'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const dns = require('node:dns').promises;
const { Workspace, MAX_DOWNLOAD_BYTES } = require('../lib/workspace');
const { getToolDefinitions, executeTool, _internal } = require('../lib/tools');

test('tool definitions respect file and web toggles', () => {
  const all = getToolDefinitions({ allowFiles: true, allowWeb: true }).map((tool) => tool.function.name);
  assert.deepEqual(all, [
    'file_list', 'file_glob', 'file_read', 'file_info', 'file_diff', 'file_check_syntax', 'file_attach', 'file_search',
    'file_write', 'file_edit', 'file_patch', 'file_move', 'file_convert',
    'web_search', 'web_fetch', 'web_download',
    'time_now',
    'skill_read', 'skill_apply', 'skill_unapply',
  ]);

  const webOnly = getToolDefinitions({ allowFiles: false, allowWeb: true }).map((tool) => tool.function.name);
  assert.deepEqual(webOnly, ['web_search', 'web_fetch', 'time_now', 'skill_read', 'skill_apply', 'skill_unapply']);

  const filesOnly = getToolDefinitions({ allowFiles: true, allowWeb: false }).map((tool) => tool.function.name);
  assert.deepEqual(filesOnly, [
    'file_list', 'file_glob', 'file_read', 'file_info', 'file_diff', 'file_check_syntax', 'file_attach', 'file_search',
    'file_write', 'file_edit', 'file_patch', 'file_move', 'file_convert',
    'time_now',
    'skill_read', 'skill_apply', 'skill_unapply',
  ]);

  const none = getToolDefinitions({ allowFiles: false, allowWeb: false }).map((tool) => tool.function.name);
  assert.deepEqual(none, ['time_now', 'skill_read', 'skill_apply', 'skill_unapply']);

  const withAgent = getToolDefinitions({ allowFiles: false, allowWeb: false, allowAgent: true }).map((tool) => tool.function.name);
  assert.deepEqual(withAgent, [
    'time_now',
    'skill_read', 'skill_apply', 'skill_unapply',
    'memory_read', 'memory_search', 'memory_add', 'memory_replace', 'memory_write',
    'persona_list', 'persona_read', 'persona_add', 'persona_edit',
    'cron_create', 'cron_list', 'cron_update', 'cron_delete', 'cron_run_now', 'notify_user',
  ]);
});

test('time_now returns local time, timezone, offset, locale, and UTC timestamp', async () => {
  const result = await executeTool('time_now', '{}', {});
  assert.equal(result.ok, true, result.error);
  assert.match(result.content, /^Current local time: .+/m);
  assert.match(result.content, /^Time zone: .+/m);
  assert.match(result.content, /^UTC offset: UTC[+-]\d{2}:\d{2}$/m);
  assert.match(result.content, /^Locale: .+/m);
  assert.match(result.content, /^UTC time \(ISO 8601\): \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/m);

  const blocked = await executeTool('time_now', '{}', { allowFiles: false, allowWeb: false });
  assert.equal(blocked.ok, true, blocked.error);
});

test('executeTool dispatches file tools and enforces permission groups', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'isochat-tools-'));
  try {
    const workspace = new Workspace(path.join(base, 'workspace'));
    await workspace.init();

    const written = await executeTool('file_write', { path: 'a.txt', content: 'hello world\n' }, { workspace });
    assert.equal(written.ok, true);
    assert.match(written.content, /^Created a\.txt/);
    assert.match(written.content, /File link: \[a\.txt\]\(file:\/\/[^)]*\/a\.txt\)/);

    const read = await executeTool('file_read', { path: 'a.txt' }, { workspace });
    assert.equal(read.ok, true);
    assert.match(read.content, /hello world/);

    const info = await executeTool('file_info', { path: 'a.txt' }, { workspace });
    assert.equal(info.ok, true, info.error);
    assert.match(info.content, /^a\.txt: file, 12 bytes, 1 line, UTF-8 text, file type: .+text.*, modified /i);

    const diff = await executeTool('file_diff', { path_a: 'a.txt', path_b: 'a.txt' }, { workspace });
    assert.equal(diff.ok, true, diff.error);
    assert.match(diff.content, /No differences between a\.txt and a\.txt\./);

    const moved = await executeTool('file_move', { source: 'a.txt', destination: 'notes/b.txt' }, { workspace });
    assert.equal(moved.ok, true);
    assert.match(moved.content, /^Moved a\.txt to notes\/b\.txt/);
    assert.match(moved.content, /File link: \[b\.txt\]\(file:\/\/[^)]*\/notes\/b\.txt\)/);
    assert.equal((await executeTool('file_read', { path: 'notes/b.txt' }, { workspace })).content, '1\thello world');

    const blockedMove = await executeTool('file_move', { source: 'notes/b.txt', destination: 'c.txt' }, { workspace, allowFiles: false });
    assert.equal(blockedMove.ok, false);
    assert.match(blockedMove.error, /disabled/);

    const blocked = await executeTool('file_write', { path: 'b.txt', content: 'x' }, { workspace, allowFiles: false });
    assert.equal(blocked.ok, false);
    assert.match(blocked.error, /disabled/);

    const blockedRead = await executeTool('file_read', { path: 'a.txt' }, { workspace, allowFiles: false });
    assert.equal(blockedRead.ok, false);
    assert.match(blockedRead.error, /disabled/);

    const attachedText = await executeTool('file_attach', { path: 'notes/b.txt' }, { workspace });
    assert.equal(attachedText.ok, true);
    assert.match(attachedText.content, /hello world/);
    assert.equal(attachedText.attachments, undefined);

    const blockedAttach = await executeTool('file_attach', { path: 'notes/b.txt' }, { workspace, allowFiles: false });
    assert.equal(blockedAttach.ok, false);
    assert.match(blockedAttach.error, /disabled/);

    const unknown = await executeTool('run_shell', '{}', { workspace });
    assert.equal(unknown.ok, false);
    assert.match(unknown.error, /Unknown tool/);

    const badArgs = await executeTool('file_read', 'not json', { workspace });
    assert.equal(badArgs.ok, false);
    assert.match(badArgs.error, /not valid JSON/);

    const missing = await executeTool('file_read', { path: 'missing.txt' }, { workspace });
    assert.equal(missing.ok, false);
    assert.match(missing.error, /not found/i);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('file_patch applies multiple edits through executeTool and respects file access', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'isochat-patch-tool-'));
  try {
    const workspace = new Workspace(path.join(base, 'workspace'));
    await workspace.init();
    await workspace.writeFile({ path: 'notes/app.js', content: 'const a = 1;\nconst b = 2;\nconst c = 3;\n' });

    const patched = await executeTool('file_patch', {
      path: 'notes/app.js',
      edits: [
        { old_string: 'const a = 1;', new_string: 'const a = 10;' },
        { old_string: 'const c = 3;', new_string: 'const c = 30;' },
      ],
    }, { workspace });
    assert.equal(patched.ok, true, patched.error);
    assert.match(patched.content, /^Patched notes\/app\.js: applied 2 edits \(2 replacements, line count unchanged\)\./);
    assert.match(patched.content, /File link: \[app\.js\]\(file:\/\/[^)]*\/notes\/app\.js\)/);
    assert.equal(fs.readFileSync(path.join(base, 'workspace/notes/app.js'), 'utf8'), 'const a = 10;\nconst b = 2;\nconst c = 30;\n');

    const blocked = await executeTool('file_patch', {
      path: 'notes/app.js',
      edits: [{ old_string: 'const b = 2;', new_string: 'const b = 20;' }],
    }, { workspace, allowFiles: false });
    assert.equal(blocked.ok, false);
    assert.match(blocked.error, /disabled/);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('web_download saves arbitrary content, follows safe redirects, and enforces overwrite and URL safety', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'isochat-download-'));
  const workspace = new Workspace(path.join(base, 'workspace'));
  const outside = path.join(base, 'outside');
  const originalLookup = dns.lookup;
  const originalFetch = global.fetch;
  const calls = [];
  let mode = 'normal';
  dns.lookup = async () => [{ address: '93.184.216.34', family: 4 }];
  global.fetch = async (url) => {
    calls.push(String(url));
    if (mode === 'private-redirect') {
      return new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/secret' } });
    }
    if (mode === 'too-large') {
      return new Response('x', { status: 200, headers: { 'content-length': String(MAX_DOWNLOAD_BYTES + 1) } });
    }
    if (mode === 'error') {
      return new Response('nope', { status: 404, statusText: 'Not Found' });
    }
    const target = String(url);
    if (target === 'https://example.com/redirect') {
      return new Response(null, { status: 302, headers: { location: 'https://cdn.example.com/clip.mp4' } });
    }
    if (target === 'https://cdn.example.com/clip.mp4') {
      const video = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0xff]);
      return new Response(video, { status: 200, headers: { 'content-type': 'video/mp4', 'content-length': String(video.length) } });
    }
    if (target === 'https://example.com/text.txt') {
      return new Response('hello text\n', { status: 200, headers: { 'content-type': 'text/plain; charset=utf-8' } });
    }
    return new Response('not found', { status: 404, statusText: 'Not Found' });
  };
  try {
    await workspace.init();
    fs.mkdirSync(outside);
    const videoPath = path.join(base, 'workspace/media/clip.mp4');
    const video = await executeTool('web_download', { url: 'https://example.com/redirect', path: 'media/clip.mp4' }, { workspace });
    assert.equal(video.ok, true, video.error);
    assert.match(video.content, /^Downloaded https:\/\/cdn\.example\.com\/clip\.mp4 \(video\/mp4\) to media\/clip\.mp4 \(9 bytes\)\./);
    assert.match(video.content, /File link: \[clip\.mp4\]\(file:\/\/[^)]*\/media\/clip\.mp4\)/);
    assert.deepEqual(fs.readFileSync(videoPath), Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0xff]));
    assert.deepEqual(calls, ['https://example.com/redirect', 'https://cdn.example.com/clip.mp4']);

    const textPath = path.join(base, 'workspace/notes/readme.txt');
    const text = await executeTool('web_download', { url: 'https://example.com/text.txt', path: 'notes/readme.txt' }, { workspace });
    assert.equal(text.ok, true, text.error);
    assert.match(text.content, /text\/plain/);
    assert.equal(fs.readFileSync(textPath, 'utf8'), 'hello text\n');

    const callsBeforeConflict = calls.length;
    const conflict = await executeTool('web_download', { url: 'https://example.com/text.txt', path: 'notes/readme.txt' }, { workspace });
    assert.equal(conflict.ok, false);
    assert.match(conflict.error, /already exists/);
    assert.equal(calls.length, callsBeforeConflict);

    const overwritten = await executeTool('web_download', { url: 'https://example.com/text.txt', path: 'notes/readme.txt', overwrite: true }, { workspace });
    assert.equal(overwritten.ok, true, overwritten.error);
    assert.match(overwritten.content, /replaced existing file/);

    const callsBeforePrivate = calls.length;
    const privateUrl = await executeTool('web_download', { url: 'http://127.0.0.1/secret', path: 'private.bin' }, { workspace });
    assert.equal(privateUrl.ok, false);
    assert.match(privateUrl.error, /blocked|private|local/i);
    assert.equal(calls.length, callsBeforePrivate);

    mode = 'private-redirect';
    const privateRedirect = await executeTool('web_download', { url: 'https://example.com/private-redirect', path: 'private-redirect.bin' }, { workspace });
    assert.equal(privateRedirect.ok, false);
    assert.match(privateRedirect.error, /blocked|private|local/i);

    mode = 'too-large';
    const tooLarge = await executeTool('web_download', { url: 'https://example.com/huge', path: 'huge.bin' }, { workspace });
    assert.equal(tooLarge.ok, false);
    assert.match(tooLarge.error, /too large|limit/i);
    assert.equal(fs.existsSync(path.join(base, 'workspace/huge.bin')), false);

    mode = 'error';
    const httpError = await executeTool('web_download', { url: 'https://example.com/missing', path: 'missing.bin' }, { workspace });
    assert.equal(httpError.ok, false);
    assert.match(httpError.error, /HTTP 404/);

    mode = 'normal';
    const callsBeforeTraversal = calls.length;
    const traversal = await executeTool('web_download', { url: 'https://example.com/text.txt', path: '../outside/escape.txt' }, { workspace });
    assert.equal(traversal.ok, false);
    assert.match(traversal.error, /relative|escapes|outside/i);
    assert.equal(calls.length, callsBeforeTraversal);
    assert.equal(fs.existsSync(path.join(outside, 'escape.txt')), false);

    const noFiles = await executeTool('web_download', { url: 'https://example.com/text.txt', path: 'x.txt' }, {
      workspace,
      allowFiles: false,
      allowWeb: true,
    });
    assert.equal(noFiles.ok, false);
    assert.match(noFiles.error, /File access is disabled/);

    const noWeb = await executeTool('web_download', { url: 'https://example.com/text.txt', path: 'x.txt' }, {
      workspace,
      allowFiles: true,
      allowWeb: false,
    });
    assert.equal(noWeb.ok, false);
    assert.match(noWeb.error, /Web search is disabled/);
  } finally {
    dns.lookup = originalLookup;
    global.fetch = originalFetch;
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('web_fetch retries one 429 after Retry-After and reports persistent throttling', async () => {
  const originalLookup = dns.lookup;
  const originalFetch = global.fetch;
  let calls = 0;
  dns.lookup = async () => [{ address: '93.184.216.34', family: 4 }];
  global.fetch = async () => {
    calls += 1;
    if (calls === 1) {
      return new Response('slow down', { status: 429, headers: { 'retry-after': '0' } });
    }
    return new Response('<title>OK</title><body>Hello again</body>', {
      status: 200,
      headers: { 'content-type': 'text/html' },
    });
  };
  try {
    const result = await executeTool('web_fetch', { url: 'https://example.com/page' }, { workspace: null });
    assert.equal(result.ok, true, result.error);
    assert.match(result.content, /Hello again/);
    assert.equal(calls, 2);

    calls = 0;
    global.fetch = async () => {
      calls += 1;
      return new Response('slow down', { status: 429, headers: { 'retry-after': '0' } });
    };
    const throttled = await executeTool('web_fetch', { url: 'https://example.com/again' }, { workspace: null });
    assert.equal(throttled.ok, false);
    assert.match(throttled.error, /temporarily limiting automated requests/i);
    assert.equal(calls, 2);
  } finally {
    dns.lookup = originalLookup;
    global.fetch = originalFetch;
  }
});

test('web_fetch explains Cloudflare challenges and suggests looking up an API', async () => {
  const originalLookup = dns.lookup;
  const originalFetch = global.fetch;
  dns.lookup = async () => [{ address: '93.184.216.34', family: 4 }];
  global.fetch = async () => new Response('<title>Just a moment...</title>', {
    status: 403,
    headers: { 'content-type': 'text/html', 'cf-mitigated': 'challenge' },
  });
  try {
    const result = await executeTool('web_fetch', { url: 'https://example.com/blocked' }, { workspace: null });
    assert.equal(result.ok, false);
    assert.match(result.error, /Cloudflare browser challenge/i);
    assert.match(result.error, /web_search.*public API/i);
    assert.match(result.error, /otherwise use another source/i);
  } finally {
    dns.lookup = originalLookup;
    global.fetch = originalFetch;
  }
});

test('private and local addresses are blocked for web_fetch', async () => {
  const blocked = [
    'http://localhost/',
    'http://127.0.0.1/',
    'http://10.0.0.1/',
    'http://172.16.0.1/',
    'http://192.168.1.1/',
    'http://169.254.169.254/latest/meta-data/',
    'http://[::1]/',
    'http://[fd00::1]/',
    'http://[fe80::1]/',
    'http://[::ffff:127.0.0.1]/',
    'file:///etc/passwd',
    'http://user:pass@example.com/',
    'http://example.local/',
    'http://metadata.google.internal/',
  ];
  for (const url of blocked) {
    await assert.rejects(_internal.assertSafeUrl(url), /blocked|allowed|Invalid|credentials/i, url);
  }
  assert.equal(_internal.isPrivateAddress('8.8.8.8'), false);
  assert.equal(_internal.isPrivateAddress('93.184.216.34'), false);
  assert.equal(_internal.isPrivateAddress('2606:4700:4700::1111'), false);
  assert.equal(_internal.isPrivateAddress('127.0.0.1'), true);
  assert.equal(_internal.isPrivateAddress('192.168.0.1'), true);
  assert.equal(_internal.isPrivateAddress('::ffff:10.0.0.1'), true);
  assert.equal(_internal.isPrivateAddress('0:0:0:0:0:0:0:1'), true);
  assert.equal(_internal.isPrivateAddress('0:0:0:0:0:ffff:7f00:1'), true);
  assert.equal(_internal.isPrivateAddress('::ffff:0:127.0.0.1'), true);
  assert.equal(_internal.isPrivateAddress('fe80::1%en0'), true);
  assert.equal(_internal.isPrivateAddress('0100::1'), true);
});

test('DuckDuckGo HTML parsers extract results and unwrap redirect links', () => {
  const lite = `
    <a rel="nofollow" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fpage%3Fa%3D1&amp;rut=abc" class='result-link'>Example <b>Title</b></a>
    <td class='result-snippet'>A short <b>snippet</b> &amp; more.</td>
    <a href="//duckduckgo.com/y.js?ad_domain=ads.com" class='result-link'>Ad</a>
    <td class='result-snippet'>Ad snippet</td>
  `;
  const results = _internal.parseDuckDuckGoLite(lite);
  assert.equal(results.length, 1);
  assert.deepEqual(results[0], {
    url: 'https://example.com/page?a=1',
    title: 'Example Title',
    snippet: 'A short snippet & more.',
  });

  const html = `
    <a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.org%2F">Example Org</a>
    <a class="result__snippet" href="#">Org snippet</a>
  `;
  const parsed = _internal.parseDuckDuckGoHtml(html);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].url, 'https://example.org/');
  assert.equal(parsed[0].title, 'Example Org');
  assert.equal(parsed[0].snippet, 'Org snippet');
});

test('Bing RSS parser extracts search results', () => {
  const xml = `<?xml version="1.0"?><rss><channel><item><title>Example &amp; Title</title><link>https://example.com/a?b=1&amp;c=2</link><description>Hello &lt;b&gt;world&lt;/b&gt;</description></item><item><title>Second</title><link>https://example.org/</link><description>More</description></item></channel></rss>`;
  const results = _internal.parseBingRss(xml);
  assert.equal(results.length, 2);
  assert.deepEqual(results[0], {
    title: 'Example & Title',
    url: 'https://example.com/a?b=1&c=2',
    snippet: 'Hello world',
  });
});

test('Brave Search parser extracts results and strips HTML', () => {
  const results = _internal.parseBraveSearch({
    web: {
      results: [
        {
          title: 'Swift <strong>Programming</strong>',
          url: 'https://www.swift.org/',
          description: 'The <strong>Swift</strong> language &amp; ecosystem.',
        },
        {
          title: 'Extra snippets only',
          url: 'https://example.org/',
          description: '',
          extra_snippets: ['First part', 'Second part'],
        },
        { title: '', url: 'https://ignored.example/', description: 'No title' },
        { title: 'Bad URL', url: 'file:///etc/passwd', description: 'Ignored' },
      ],
    },
  });
  assert.deepEqual(results, [
    {
      title: 'Swift Programming',
      url: 'https://www.swift.org/',
      snippet: 'The Swift language & ecosystem.',
    },
    {
      title: 'Extra snippets only',
      url: 'https://example.org/',
      snippet: 'First part Second part',
    },
  ]);
});

test('web_search uses the Brave Search API when a key is provided', async () => {
  const originalLookup = dns.lookup;
  const originalFetch = globalThis.fetch;
  let seenUrl = '';
  let seenToken = '';
  dns.lookup = async () => [{ address: '93.184.216.34', family: 4 }];
  globalThis.fetch = async (url, options = {}) => {
    seenUrl = String(url);
    seenToken = options.headers && options.headers['X-Subscription-Token'];
    return new Response(JSON.stringify({
      web: {
        results: [
          { title: 'Swift Programming', url: 'https://www.swift.org/', description: 'Swift language' },
        ],
      },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  try {
    const result = await executeTool('web_search', { query: 'swift ios', max_results: 3 }, {
      allowFiles: true,
      allowWeb: true,
      searchApiKey: 'brave-test-key',
    });
    assert.equal(result.ok, true, result.error);
    assert.match(result.content, /1\. Swift Programming\n   https:\/\/www\.swift\.org\/\n   Swift language/);
    const requested = new URL(seenUrl);
    assert.equal(requested.origin + requested.pathname, 'https://api.search.brave.com/res/v1/web/search');
    assert.equal(requested.searchParams.get('q'), 'swift ios');
    assert.equal(requested.searchParams.get('count'), '3');
    assert.equal(seenToken, 'brave-test-key');
  } finally {
    dns.lookup = originalLookup;
    globalThis.fetch = originalFetch;
  }
});

test('web_search spaces concurrent Brave requests and retries per-second 429s', async () => {
  const originalLookup = dns.lookup;
  const originalFetch = globalThis.fetch;
  const requestTimes = [];
  let attempts = 0;
  dns.lookup = async () => [{ address: '93.184.216.34', family: 4 }];
  globalThis.fetch = async () => {
    attempts += 1;
    requestTimes.push(Date.now());
    if (attempts === 1) {
      return new Response(JSON.stringify({ error: { code: 'RATE_LIMITED', status: 429 } }), {
        status: 429,
        headers: {
          'content-type': 'application/json',
          'x-ratelimit-limit': '1, 0',
          'x-ratelimit-policy': '1;w=1, 0;w=2592000',
          'x-ratelimit-reset': '0.01, 1000',
        },
      });
    }
    return new Response(JSON.stringify({
      web: { results: [{ title: 'Result', url: 'https://example.com/', description: 'ok' }] },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const context = { allowFiles: false, allowWeb: true, searchApiKey: 'brave-test-key' };
  try {
    const [first, second] = await Promise.all([
      executeTool('web_search', { query: 'first' }, context),
      executeTool('web_search', { query: 'second' }, context),
    ]);
    assert.equal(first.ok, true, first.error);
    assert.equal(second.ok, true, second.error);
    assert.equal(attempts, 3);
    for (let i = 1; i < requestTimes.length; i += 1) {
      assert.ok(requestTimes[i] - requestTimes[i - 1] >= 1000, `requests were only ${requestTimes[i] - requestTimes[i - 1]}ms apart`);
    }
  } finally {
    dns.lookup = originalLookup;
    globalThis.fetch = originalFetch;
  }
});

test('web_search does not retry a Brave monthly quota 429', async () => {
  const originalLookup = dns.lookup;
  const originalFetch = globalThis.fetch;
  let attempts = 0;
  dns.lookup = async () => [{ address: '93.184.216.34', family: 4 }];
  globalThis.fetch = async () => {
    attempts += 1;
    return new Response(JSON.stringify({ error: { code: 'QUOTA_LIMITED', status: 429 } }), {
      status: 429,
      headers: { 'content-type': 'application/json' },
    });
  };
  try {
    const result = await executeTool('web_search', { query: 'quota' }, {
      allowFiles: false,
      allowWeb: true,
      searchApiKey: 'brave-test-key',
    });
    assert.equal(result.ok, false);
    assert.match(result.error, /monthly quota reached/i);
    assert.equal(attempts, 1);
  } finally {
    dns.lookup = originalLookup;
    globalThis.fetch = originalFetch;
  }
});

test('htmlToText removes markup and scripts and keeps block breaks', () => {
  const text = _internal.htmlToText('<html><head><title>T</title><style>x{}</style></head><body><h1>Hi &amp; bye</h1><script>alert(1)</script><p>One</p><p>Two</p></body></html>');
  assert.match(text, /Hi & bye/);
  assert.match(text, /One\n\nTwo/);
  assert.doesNotMatch(text, /alert|style|script/);
});

test('concurrent file mutations are serialized across sessions', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'isochat-concurrent-'));
  try {
    const workspace = new Workspace(path.join(base, 'workspace'));
    await workspace.init();
    await executeTool('file_write', { path: 'shared.txt', content: 'alpha\nbeta\ngamma\n' }, { workspace });
    const [first, second] = await Promise.all([
      executeTool('file_edit', { path: 'shared.txt', old_string: 'alpha', new_string: 'ALPHA' }, { workspace }),
      executeTool('file_edit', { path: 'shared.txt', old_string: 'gamma', new_string: 'GAMMA' }, { workspace }),
    ]);
    assert.equal(first.ok, true, first.error);
    assert.equal(second.ok, true, second.error);
    const read = await executeTool('file_read', { path: 'shared.txt' }, { workspace });
    assert.equal(read.ok, true, read.error);
    assert.match(read.content, /ALPHA/);
    assert.match(read.content, /GAMMA/);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('temporary atomic-write files stay hidden from list and search', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'isochat-temp-'));
  try {
    const workspace = new Workspace(path.join(base, 'workspace'));
    await workspace.init();
    await executeTool('file_write', { path: 'visible.txt', content: 'visible\n' }, { workspace });
    fs.writeFileSync(path.join(workspace.root, '.isochat-1-abc.tmp'), 'temporary-secret\n');
    const listed = await executeTool('file_list', {}, { workspace });
    assert.equal(listed.ok, true, listed.error);
    assert.match(listed.content, /visible\.txt/);
    assert.doesNotMatch(listed.content, /\.isochat-|temporary/);
    const searched = await executeTool('file_search', { pattern: 'temporary-secret' }, { workspace });
    assert.equal(searched.ok, true, searched.error);
    assert.match(searched.content, /No matches/);
    const globbed = await executeTool('file_glob', { pattern: '**/*.txt' }, { workspace });
    assert.equal(globbed.ok, true, globbed.error);
    assert.equal(globbed.content, 'visible.txt');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
