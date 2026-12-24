'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  COMPACTION_SUMMARY_START,
  COMPACTION_SUMMARY_END,
  SUMMARY_SYSTEM_PROMPT,
  contextCheckinTokens,
  contextRequireCompactionTokens,
  parseBackgroundCompactionDecision,
  isCompactionRangeFresh,
  resolveSelectedCompactionRange,
  buildBackgroundCompactionCheckinPrompt,
} = require('../lib/compaction');

test('compaction thresholds compute 80% check-in and 125% required with window clamping', () => {
  assert.equal(contextCheckinTokens(200000), 160000);
  assert.equal(contextRequireCompactionTokens(200000, 1048576, 139264), 250000);
  // Clamps to windowSize - reserve when 125% would exceed safe capacity.
  assert.equal(contextRequireCompactionTokens(200000, 240000, 20000), 220000);
  // Never drops below softMax itself.
  assert.equal(contextRequireCompactionTokens(200000, 200000, 50000), 200000);
});

test('parseBackgroundCompactionDecision parses decline and sentinel-delimited summary', () => {
  const declined = parseBackgroundCompactionDecision('{"compress": false}');
  assert.deepEqual(declined, {
    compress: false,
    throughMessage: null,
    summary: '',
    truncated: false,
  });

  const raw = [
    '{"compress": true, "through_message": 6}',
    COMPACTION_SUMMARY_START,
    '## Goal',
    'User asked: "keep it fast & clean".',
    '',
    '```js',
    'const x = { a: 1 };',
    '```',
    COMPACTION_SUMMARY_END,
    'Trailing note ignored.',
  ].join('\n');

  const parsed = parseBackgroundCompactionDecision(raw);
  assert.equal(parsed.compress, true);
  assert.equal(parsed.throughMessage, 6);
  assert.equal(parsed.truncated, false);
  assert.equal(
    parsed.summary,
    '## Goal\nUser asked: "keep it fast & clean".\n\n```js\nconst x = { a: 1 };\n```',
  );
});

test('parseBackgroundCompactionDecision detects truncation via missing end marker or finishReason', () => {
  const missingEnd = [
    '{"compress": true, "through_message": 4}',
    COMPACTION_SUMMARY_START,
    'Partial summary that got cut off...',
  ].join('\n');

  const parsedMissingEnd = parseBackgroundCompactionDecision(missingEnd);
  assert.equal(parsedMissingEnd.compress, true);
  assert.equal(parsedMissingEnd.throughMessage, 4);
  assert.equal(parsedMissingEnd.summary, '');
  assert.equal(parsedMissingEnd.truncated, true);

  const completeButLength = [
    '{"compress": true, "through_message": 4}',
    COMPACTION_SUMMARY_START,
    'Summary text',
    COMPACTION_SUMMARY_END,
  ].join('\n');

  const parsedLength = parseBackgroundCompactionDecision(completeButLength, { finishReason: 'length' });
  assert.equal(parsedLength.compress, true);
  assert.equal(parsedLength.throughMessage, 4);
  assert.equal(parsedLength.summary, '');
  assert.equal(parsedLength.truncated, true);

  assert.equal(parseBackgroundCompactionDecision('not json at all'), null);
  assert.equal(parseBackgroundCompactionDecision('{"compress": "yes"}'), null);
});

test('resolveSelectedCompactionRange validates bounds and rejects stale ranges after mutation', () => {
  const messages = [
    { id: 'm1', role: 'user' },
    { id: 'm2', role: 'assistant' },
    { id: 'm3', role: 'user' },
    { id: 'm4', role: 'assistant' },
    { id: 'm5', role: 'user' },
    { id: 'm6', role: 'assistant' },
  ];
  const range = {
    start: 0,
    end: 4,
    startMessageId: 'm1',
    throughMessageId: 'm4',
    protectedStartId: 'm5',
    existingSummary: '',
  };

  assert.equal(isCompactionRangeFresh(messages, range), true);

  const selected = resolveSelectedCompactionRange(messages, range, 2);
  assert.equal(selected.end, 2);
  assert.equal(selected.throughMessageId, 'm2');

  // Out of bounds or non-integer
  assert.equal(resolveSelectedCompactionRange(messages, range, 0), null);
  assert.equal(resolveSelectedCompactionRange(messages, range, 5), null);
  assert.equal(resolveSelectedCompactionRange(messages, range, 2.5), null);

  // Stale after rewind/mutation
  const mutated = messages.slice(0, 3);
  assert.equal(isCompactionRangeFresh(mutated, range), false);
  assert.equal(resolveSelectedCompactionRange(mutated, range, 2), null);

  const shiftedStart = [
    { id: 'mX', role: 'user' },
    ...messages.slice(1),
  ];
  assert.equal(isCompactionRangeFresh(shiftedStart, range), false);
  assert.equal(resolveSelectedCompactionRange(shiftedStart, range, 2), null);
});

test('buildBackgroundCompactionCheckinPrompt includes markers and shared principles', () => {
  assert.ok(SUMMARY_SYSTEM_PROMPT.includes('crystallization, not cleanup'));

  const optionalPrompt = buildBackgroundCompactionCheckinPrompt({
    tokens: 165000,
    softMax: 200000,
    checkinAt: 160000,
    requireAt: 250000,
    required: false,
    range: { start: 0, end: 4 },
    messageLines: ['#1 user (~100 tok): hello'],
    upcomingUserLine: '#7 user (~20 tok): now refactor the parser',
  });
  assert.ok(optionalPrompt.includes(COMPACTION_SUMMARY_START));
  assert.ok(optionalPrompt.includes(COMPACTION_SUMMARY_END));
  assert.ok(optionalPrompt.includes('80% check-in threshold'));
  assert.ok(optionalPrompt.includes('last 2 turns uncompacted'));
  assert.ok(optionalPrompt.includes('Upcoming user message'));
  assert.ok(optionalPrompt.includes('#7 user (~20 tok): now refactor the parser'));
  assert.ok(optionalPrompt.includes('NOT eligible for compression'));
  assert.ok(!optionalPrompt.includes('Compaction is REQUIRED now'));

  const requiredPrompt = buildBackgroundCompactionCheckinPrompt({
    tokens: 260000,
    softMax: 200000,
    checkinAt: 160000,
    requireAt: 250000,
    required: true,
    range: { start: 0, end: 4 },
    messageLines: ['#1 user (~100 tok): hello'],
  });
  assert.ok(requiredPrompt.includes('Compaction is REQUIRED now'));
});
