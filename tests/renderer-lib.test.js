'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  escapeHtml,
  clampText,
  formatBytes,
  isSafeImageDataUrl,
  sanitizeAttachments,
  repairTurnHistory,
  sanitizeChat,
} = require('../lib/sanitize');
const {
  formatTokenCount,
  estimateTextTokens,
  estimateContentTokens,
  estimateMessageTokens,
  estimateRequestTokens,
} = require('../lib/tokens');
const {
  renderInline,
  renderMarkdown,
} = require('../lib/markdown');

test('sanitize helpers escape HTML, clamp text, format bytes, and validate image data URLs', () => {
  assert.equal(escapeHtml('<script>"a" & \'b\'</script>'), '&lt;script&gt;&quot;a&quot; &amp; &#39;b&#39;&lt;/script&gt;');
  assert.equal(clampText('  hello   world  ', 8), 'hello w…');
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(512), '512 B');
  assert.equal(formatBytes(2048), '2.0 KB');
  assert.equal(formatBytes(2 * 1024 * 1024), '2.0 MB');

  assert.equal(isSafeImageDataUrl('data:image/png;base64,iVBORw0KGgo='), true);
  assert.equal(isSafeImageDataUrl('data:image/svg+xml;base64,PHN2Zz4='), false);
  assert.equal(isSafeImageDataUrl('javascript:alert(1)'), false);

  const atts = sanitizeAttachments([
    { kind: 'image', name: 'bad.svg', dataUrl: 'data:image/svg+xml;base64,PHN2Zz4=' },
    { kind: 'image', name: 'ok.png', dataUrl: 'data:image/png;base64,iVBORw0KGgo=', size: 10 },
    { kind: 'text', name: 'note.txt', text: 'hello', size: 5 },
  ]);
  assert.equal(atts.length, 2);
  assert.equal(atts[0].name, 'ok.png');
  assert.equal(atts[1].name, 'note.txt');
});

test('repairTurnHistory drops orphan tool results and closes unresolved tool calls', () => {
  const repaired = repairTurnHistory([
    { role: 'tool', tool_call_id: 'orphan', content: 'x' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'file_read', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: 'ok' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'c2', type: 'function', function: { name: 'file_read', arguments: '{}' } }] },
  ]);
  assert.equal(repaired.length, 4);
  assert.equal(repaired[0].role, 'assistant');
  assert.equal(repaired[1].role, 'tool');
  assert.equal(repaired[1].tool_call_id, 'c1');
  assert.equal(repaired[2].role, 'assistant');
  assert.equal(repaired[3].role, 'tool');
  assert.equal(repaired[3].tool_call_id, 'c2');
});

test('sanitizeChat preserves cron session metadata and drops it from regular chats', () => {
  const cron = sanitizeChat({
    id: 'cron-chat',
    title: 'Morning check',
    kind: 'cron',
    cronJobId: 'cron-1',
    cronJobName: 'Morning check',
    cronRunId: 'run-1',
    messages: [],
  });
  assert.equal(cron.kind, 'cron');
  assert.equal(cron.cronJobId, 'cron-1');
  assert.equal(cron.cronJobName, 'Morning check');
  assert.equal(cron.cronRunId, 'run-1');

  const regular = sanitizeChat({
    id: 'regular',
    title: 'Chat',
    kind: 'cron',
    cronJobId: 'kept-only-if-cron',
    messages: [],
  });
  assert.equal(regular.kind, 'cron');
  const plain = sanitizeChat({ id: 'plain', title: 'Plain', messages: [] });
  assert.equal(plain.kind, undefined);
  assert.equal(plain.cronJobId, undefined);
});

test('sanitizeChat preserves reasoning_content on assistant tool turns', () => {
  const chat = sanitizeChat({
    id: 'c1',
    title: 'Story',
    messages: [
      { id: 'm1', role: 'user', content: 'write a story' },
      {
        id: 'm2',
        role: 'assistant',
        content: '',
        status: 'done',
        turns: [
          {
            role: 'assistant',
            content: '',
            reasoning_content: 'Plan: the story is about a lighthouse.',
            tool_calls: [{ id: 'c1', type: 'function', function: { name: 'file_list', arguments: '{}' } }],
          },
          { role: 'tool', tool_call_id: 'c1', content: 'story.md' },
        ],
      },
    ],
  });
  const turns = chat.messages[1].turns;
  assert.equal(turns[0].reasoning_content, 'Plan: the story is about a lighthouse.');
  assert.equal(turns[1].role, 'tool');
});

test('sanitizeChat normalizes chat records and drops invalid fields', () => {
  const chat = sanitizeChat({
    id: 'c1',
    title: 'My Chat',
    messages: [
      { id: 'm1', role: 'user', content: 'hi' },
      { id: 'm2', role: 'assistant', content: 'hello', status: 'done' },
      { id: 'm3', role: 'invalid', content: 'nope' },
    ],
  });
  assert.equal(chat.id, 'c1');
  assert.equal(chat.title, 'My Chat');
  assert.equal(chat.messages.length, 2);
});

test('token helpers format counts and estimate text, image, and request tokens', () => {
  assert.equal(formatTokenCount(500), '500');
  assert.equal(formatTokenCount(43200), '43.2k');
  assert.equal(formatTokenCount(1000000), '1M');

  assert.equal(estimateTextTokens(''), 0);
  assert.ok(estimateTextTokens('hello world') > 0);
  assert.equal(estimateContentTokens([{ type: 'image_url', image_url: { url: 'x' } }]), 1600);
  assert.ok(estimateMessageTokens({ role: 'user', content: 'hello' }) > 4);
  const withTools = estimateRequestTokens([{ role: 'user', content: 'hi' }], [{ type: 'function', function: { name: 'file_read' } }]);
  const withoutTools = estimateRequestTokens([{ role: 'user', content: 'hi' }]);
  assert.ok(withTools > withoutTools);
});

test('markdown renderer escapes raw HTML and blocks javascript: links', () => {
  const inline = renderInline('Click [bad](javascript:alert(1)) and [ok](https://example.com) <img src=x onerror=alert(1)>');
  assert.ok(!inline.includes('javascript:'));
  assert.ok(!inline.includes('<img'));
  assert.ok(inline.includes('href="https://example.com"'));

  const fileLink = renderInline('Open [**index.html**](file:///tmp/site/index.html).');
  assert.ok(fileLink.includes('href="file:///tmp/site/index.html"'));
  assert.ok(fileLink.includes('<strong>index.html</strong>'));

  const html = renderMarkdown('# Title\n\n- item 1\n- item 2\n\n```js\nconst x = 1 < 2;\n```', { copyIcon: '<svg></svg>' });
  assert.ok(html.includes('<h1>Title</h1>'));
  assert.ok(html.includes('<ul><li>item 1</li><li>item 2</li></ul>'));
  assert.ok(html.includes('&lt; 2'));
});

test('sanitizeChat preserves tool display titles', () => {
  const chat = sanitizeChat({
    id: 'c-titles',
    title: 'Titles',
    messages: [
      { id: 'u1', role: 'user', content: 'hi' },
      {
        id: 'a1',
        role: 'assistant',
        content: '',
        status: 'done',
        toolCalls: [
          { id: 'call1', name: 'notify_user', displayTitle: 'Release found', arguments: '{"title":"Release found"}', result: 'ok', status: 'done' },
        ],
        partialToolCalls: [
          { name: 'file_read', displayTitle: 'notes.md', arguments: '{"path":"notes.md"}' },
        ],
      },
    ],
  });
  const msg = chat.messages[1];
  assert.equal(msg.toolCalls[0].displayTitle, 'Release found');
  assert.equal(msg.partialToolCalls[0].displayTitle, 'notes.md');
});

test('sanitizeChat preserves the stored memory excerpt verbatim', () => {
  const chat = sanitizeChat({
    id: 'chat-memory',
    title: 'Memory test',
    createdAt: 1000,
    updatedAt: 2000,
    memoryExcerpt: '# Memory\nLikes tea.',
    messages: [],
  });
  assert.equal(chat.memoryExcerpt, '# Memory\nLikes tea.');
  const empty = sanitizeChat({ id: 'chat-empty-memory', title: 'Empty', memoryExcerpt: '', messages: [] });
  assert.equal(empty.memoryExcerpt, '');
  const missing = sanitizeChat({ id: 'chat-no-memory', title: 'None', messages: [] });
  assert.equal(Object.prototype.hasOwnProperty.call(missing, 'memoryExcerpt'), false);
});

test('sanitizeChat migrates legacy skillId and deduplicates appliedSkillIds', () => {
  const migrated = sanitizeChat({
    id: 'chat-legacy-skill',
    title: 'Legacy',
    skillId: 'skill-website-builder',
    messages: [],
  });
  assert.deepEqual(migrated.appliedSkillIds, ['skill-website-builder']);
  assert.equal('skillId' in migrated, false);

  const combined = sanitizeChat({
    id: 'chat-applied-skills',
    title: 'Applied',
    appliedSkillIds: ['skill-a', '  skill-b  ', '', null, 42, 'skill-a'],
    skillId: 'skill-b',
    messages: [],
  });
  assert.deepEqual(combined.appliedSkillIds, ['skill-a', 'skill-b']);

  const none = sanitizeChat({ id: 'chat-no-skills', title: 'None', appliedSkillIds: ['', null], messages: [] });
  assert.equal('appliedSkillIds' in none, false);
});
