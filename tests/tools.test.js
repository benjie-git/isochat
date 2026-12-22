'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Workspace } = require('../lib/workspace');
const { getToolDefinitions, executeTool, _internal } = require('../lib/tools');

test('tool definitions respect file and web toggles', () => {
  const all = getToolDefinitions({ allowFiles: true, allowWeb: true }).map((tool) => tool.function.name);
  assert.deepEqual(all, ['list_files', 'read_file', 'attach_file', 'search_files', 'write_file', 'edit_file', 'web_search', 'fetch_url']);

  const webOnly = getToolDefinitions({ allowFiles: false, allowWeb: true }).map((tool) => tool.function.name);
  assert.deepEqual(webOnly, ['web_search', 'fetch_url']);

  const filesOnly = getToolDefinitions({ allowFiles: true, allowWeb: false }).map((tool) => tool.function.name);
  assert.deepEqual(filesOnly, ['list_files', 'read_file', 'attach_file', 'search_files', 'write_file', 'edit_file']);

  const none = getToolDefinitions({ allowFiles: false, allowWeb: false }).map((tool) => tool.function.name);
  assert.deepEqual(none, []);
});

test('executeTool dispatches file tools and enforces permission groups', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'isochat-tools-'));
  try {
    const workspace = new Workspace(path.join(base, 'workspace'));
    await workspace.init();

    const written = await executeTool('write_file', { path: 'a.txt', content: 'hello world\n' }, { workspace });
    assert.equal(written.ok, true);
    assert.match(written.content, /^Created a\.txt/);
    assert.match(written.content, /File link: \[a\.txt\]\(file:\/\/[^)]*\/a\.txt\)/);

    const read = await executeTool('read_file', { path: 'a.txt' }, { workspace });
    assert.equal(read.ok, true);
    assert.match(read.content, /hello world/);

    const blocked = await executeTool('write_file', { path: 'b.txt', content: 'x' }, { workspace, allowFiles: false });
    assert.equal(blocked.ok, false);
    assert.match(blocked.error, /disabled/);

    const blockedRead = await executeTool('read_file', { path: 'a.txt' }, { workspace, allowFiles: false });
    assert.equal(blockedRead.ok, false);
    assert.match(blockedRead.error, /disabled/);

    const attachedText = await executeTool('attach_file', { path: 'a.txt' }, { workspace });
    assert.equal(attachedText.ok, true);
    assert.match(attachedText.content, /hello world/);
    assert.equal(attachedText.attachments, undefined);

    const blockedAttach = await executeTool('attach_file', { path: 'a.txt' }, { workspace, allowFiles: false });
    assert.equal(blockedAttach.ok, false);
    assert.match(blockedAttach.error, /disabled/);

    const unknown = await executeTool('run_shell', '{}', { workspace });
    assert.equal(unknown.ok, false);
    assert.match(unknown.error, /Unknown tool/);

    const badArgs = await executeTool('read_file', 'not json', { workspace });
    assert.equal(badArgs.ok, false);
    assert.match(badArgs.error, /not valid JSON/);

    const missing = await executeTool('read_file', { path: 'missing.txt' }, { workspace });
    assert.equal(missing.ok, false);
    assert.match(missing.error, /not found/i);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('private and local addresses are blocked for fetch_url', async () => {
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

test('htmlToText removes markup and scripts and keeps block breaks', () => {
  const text = _internal.htmlToText('<html><head><title>T</title><style>x{}</style></head><body><h1>Hi &amp; bye</h1><script>alert(1)</script><p>One</p><p>Two</p></body></html>');
  assert.match(text, /Hi & bye/);
  assert.match(text, /One\n\nTwo/);
  assert.doesNotMatch(text, /alert|style|script/);
});
