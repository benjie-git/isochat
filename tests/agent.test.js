'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const AGENT = require('../lib/agent');

test('AGENT.md cleanup strips HTML comments, normalizes newlines, and truncates', () => {
  assert.equal(AGENT.cleanAgentDoc('<!-- guidance -->\n# Persona\r\n\r\nBe direct.\n'), '# Persona\n\nBe direct.');
  assert.equal(AGENT.cleanAgentDoc('<!-- only a comment -->\n'), '');
  const long = AGENT.cleanAgentDoc('x'.repeat(AGENT.MAX_AGENT_DOC_CHARS + 50), 100);
  assert.match(long, /truncated at 100 characters/);
  assert.ok(long.length < 160);
});

test('AGENT.md defaults are comment-free and write composition preserves existing headers', () => {
  assert.equal(AGENT.DEFAULT_AGENT_DOC, '');
  assert.equal(AGENT.DEFAULT_MEMORY_DOC, '# Core Memories\n\n# Searchable Memories\n');
  assert.equal(AGENT.DEFAULT_MEMORY_DOC.includes('<!--'), false);

  const existing = '<!--\nCustom header\n-->\n\nOld persona\n';
  const composed = AGENT.composeAgentDoc('  You are a cuddly teddy bear.\r\nBe warm.\r\n', existing);
  assert.equal(composed, '<!--\nCustom header\n-->\n\nYou are a cuddly teddy bear.\nBe warm.\n');
  assert.equal(AGENT.cleanAgentDoc(composed), 'You are a cuddly teddy bear.\nBe warm.');

  assert.equal(AGENT.composeAgentDoc('Be concise.'), 'Be concise.\n');

  const replacedHeader = AGENT.composeAgentDoc('<!-- model supplied header -->\nBe playful.', existing);
  assert.equal((replacedHeader.match(/<!--/g) || []).length, 1);
  assert.match(replacedHeader, /^<!--\nCustom header\n-->\n\nBe playful\.\n$/);

  assert.equal(AGENT.composeAgentDoc('', existing), '<!--\nCustom header\n-->\n');
  assert.equal(AGENT.composeAgentDoc(''), '');
  assert.throws(
    () => AGENT.composeAgentDoc('x'.repeat(AGENT.MAX_AGENT_DOC_CHARS), existing),
    /limit is 32000 characters/,
  );
});

test('memory sections normalize and extract all Core Memories', () => {
  const doc = [
    '# Core Memories',
    '<!-- template note -->',
    '- Name: Benjie',
    '',
    '- Likes concise answers.',
    '<!-- hidden fact: secret -->',
    '# Searchable Memories',
    '## Food',
    '- Espresso in the morning (keywords: coffee, espresso, morning).',
    '- Prefers coffee with oat milk in the morning (keywords: coffee, oat, milk, morning).',
    '## Work',
    '- Building isochat iOS (keywords: isochat, ios, release).',
  ].join('\n') + '\n';
  assert.equal(AGENT.memoryCoreExcerpt(doc), '- Name: Benjie\n- Likes concise answers.');
  assert.equal(AGENT.memoryCoreExcerpt('# Memory\n- Orphaned fact\n'), '');
  assert.throws(() => AGENT.normalizeMemoryDocument('# Memory\n- Orphaned fact\n'), /must use "# Core Memories" and "# Searchable Memories"/);
  assert.equal(AGENT.memoryCoreExcerpt('<!-- only -->\n'), '');
  const longCore = ['# Core Memories'].concat(Array.from({ length: 40 }, (_, i) => `- Fact ${i}`), ['# Searchable Memories', '- Detail']).join('\n');
  const excerpt = AGENT.memoryCoreExcerpt(longCore);
  assert.ok(excerpt.split('\n').length <= AGENT.MAX_CORE_MEMORY_LINES + 1);
  assert.match(excerpt, /Core Memories truncated/);
});

test('memory read is section-aware and search returns contextual multi-term matches', () => {
  const doc = [
    '# Core Memories',
    '- Name: Benjie',
    '# Searchable Memories',
    '## Food',
    '- Espresso in the morning (keywords: coffee, espresso, morning).',
    '- Prefers coffee with oat milk in the morning (keywords: coffee, oat, milk, morning).',
    '## Work',
    '- Building isochat iOS (keywords: isochat, ios, release).',
  ].join('\n') + '\n';

  const searchableRead = AGENT.formatMemoryRead(doc);
  assert.match(searchableRead, /Searchable Memories/);
  assert.match(searchableRead, /Espresso in the morning/);
  assert.equal(searchableRead.includes('- Name: Benjie'), false);
  const coreRead = AGENT.formatMemoryRead(doc, { section: 'core' });
  assert.match(coreRead, /- Name: Benjie/);
  assert.equal(coreRead.includes('Espresso'), false);
  assert.match(AGENT.formatMemoryRead(doc, { section: 'searchable', offset: 8, limit: 1 }), /8\t- Espresso/);
  assert.match(AGENT.formatMemoryRead(doc, { section: 'searchable', offset: 8, limit: 1 }), /Use offset=9/);

  const search = AGENT.memorySearch(doc, 'coffee');
  assert.match(search, /Lines 8-9 \(Searchable Memories › Food\)/);
  assert.match(search, /8: - Espresso in the morning/);
  assert.match(search, /9: - Prefers coffee with oat milk/);
  assert.match(search, /9: - Prefers coffee with oat milk in the morning/);
  assert.match(AGENT.memorySearch(doc, 'espresso coffee'), /Espresso in the morning/);
  assert.equal(AGENT.memorySearch(doc, 'missing'), 'No matches for "missing" in MEMORY.md.');
});

test('memory_add supports sections, placement, duplicate rejection, and Core caps', () => {
  let doc = AGENT.DEFAULT_MEMORY_DOC;
  const coreResult = AGENT.memoryAdd(doc, { section: 'core', content: '- Name: Benjie' });
  doc = coreResult.content;
  assert.match(doc, /# Core Memories\n[\s\S]*- Name: Benjie\n/);

  const first = AGENT.memoryAdd(doc, { section: 'searchable', content: '## Food\n- Espresso in the morning (keywords: coffee, espresso, morning).' });
  doc = first.content;
  const second = AGENT.memoryAdd(doc, { section: 'searchable', content: '- Prefers coffee with oat milk in the morning (keywords: coffee, oat, milk, morning).' });
  doc = second.content;
  // Similar entries are placed next to each other automatically.
  assert.equal(second.autoPlaced, true);
  assert.match(doc, /Espresso in the morning[^\n]*\n- Prefers coffee with oat milk/);
  const third = AGENT.memoryAdd(doc, { section: 'searchable', content: '- Building isochat iOS (keywords: isochat, ios, release).' });
  doc = third.content;
  assert.equal(third.autoPlaced, false);
  const fourth = AGENT.memoryAdd(doc, { section: 'searchable', content: '- Deploys on Fridays (keywords: deploy, release).', after: '- Building isochat iOS (keywords: isochat, ios, release).' });
  doc = fourth.content;
  assert.match(doc, /- Building isochat iOS[^\n]*\n- Deploys on Fridays/);

  assert.throws(() => AGENT.memoryAdd(doc, { section: 'searchable', content: '- Prefers coffee with oat milk in the morning (keywords: coffee, oat, milk, morning).' }), /already contains/);
  assert.throws(() => AGENT.memoryAdd(doc, { content: '- Test', after: 'not a line' }), /after line was not found/);
  assert.throws(() => AGENT.memoryAdd(doc, { content: '# Bad heading' }), /top-level/);

  const coreAtLimit = ['# Core Memories'].concat(Array.from({ length: AGENT.MAX_CORE_MEMORY_LINES }, (_, i) => `- Core fact ${i}`), ['# Searchable Memories', '- Detail']).join('\n');
  assert.throws(() => AGENT.memoryAdd(coreAtLimit, { section: 'core', content: '- One too many' }), /Core Memories would have/);
  const longCore = ['# Core Memories', `- ${'x'.repeat(AGENT.MAX_CORE_MEMORY_CHARS)}`, '# Searchable Memories'].join('\n');
  assert.throws(() => AGENT.memoryAdd(longCore, { section: 'searchable', content: '- Detail' }), /Core Memories would have/);
});

test('memory replace/write normalize sections, preserve caps, and enforce limits', () => {
  const doc = '# Core Memories\n\n- Timezone: Pacific\n\n# Searchable Memories\n\n- Likes concise answers.\n';
  assert.throws(() => AGENT.memoryReplace(doc, '- ', '* '), /occurs/);
  assert.throws(() => AGENT.memoryReplace(doc, 'Nope', 'X'), /not found/);
  const replaced = AGENT.memoryReplace(doc, '- Timezone: Pacific', '- Timezone: Eastern', false);
  assert.match(replaced.content, /Timezone: Eastern/);
  assert.equal(replaced.count, 1);
  const written = AGENT.memoryWrite('# Core Memories\r\n\r\na\r\nb\r\n\r\n# Searchable Memories\r\n');
  assert.equal(written, '# Core Memories\n\na\nb\n\n# Searchable Memories\n');
  assert.throws(() => AGENT.memoryWrite('a\r\nb\r\n'), /must use "# Core Memories" and "# Searchable Memories"/);
  assert.throws(() => AGENT.memoryWrite(`# Searchable Memories\n${'x'.repeat(AGENT.MAX_MEMORY_BYTES + 1)}\n`), /limit is/);
  const tooMuchCore = `# Core Memories\n${Array.from({ length: 31 }, (_, i) => `- ${i}`).join('\n')}\n# Searchable Memories\n`;
  assert.throws(() => AGENT.memoryWrite(tooMuchCore), /Core Memories would have/);
});

test('memory cleanup policy triggers on size, age, additions, and hard pressure', () => {
  const now = Date.parse('2026-12-28T12:00:00Z');
  const small = '# Core Memories\n\n# Searchable Memories\n\n- One fact.\n';
  assert.equal(AGENT.shouldCleanupMemory({ content: small, additionsSinceCleanup: 20, lastCleanupAt: 0, now }).due, false);
  const medium = ['# Searchable Memories', ...Array.from({ length: 120 }, (_, i) => `- Fact number ${i} with some details (keywords: fact, detail).`)].join('\n');
  assert.equal(AGENT.shouldCleanupMemory({ content: medium, additionsSinceCleanup: 0, lastCleanupAt: now - 1000, now }).due, false);
  assert.equal(AGENT.shouldCleanupMemory({ content: medium, additionsSinceCleanup: AGENT.MEMORY_CLEANUP_ADDITIONS, lastCleanupAt: now - 1000, now }).due, true);
  assert.equal(AGENT.shouldCleanupMemory({ content: medium, additionsSinceCleanup: 0, lastCleanupAt: now - AGENT.MEMORY_CLEANUP_INTERVAL_MS - 1, now }).due, true);
  const huge = `# Searchable Memories\n${'x'.repeat(AGENT.MEMORY_CLEANUP_HARD_BYTES + 10)}\n`;
  assert.equal(AGENT.shouldCleanupMemory({ content: huge, additionsSinceCleanup: 0, lastCleanupAt: now - 1000, now }).due, false);
  assert.equal(AGENT.shouldCleanupMemory({ content: huge, additionsSinceCleanup: 0, lastCleanupAt: now - AGENT.MEMORY_CLEANUP_HARD_INTERVAL_MS - 1, now }).due, true);
});

test('cron expressions validate, expand macros, and find next local occurrences', () => {
  const daily = AGENT.parseCronExpression('0 8 * * *');
  assert.deepEqual(daily.minutes, [0]);
  assert.deepEqual(daily.hours, [8]);
  const after = new Date(2026, 0, 5, 9, 30, 0, 0).getTime();
  const next = new Date(AGENT.nextCronOccurrence(daily, after));
  assert.equal(next.getFullYear(), 2026);
  assert.equal(next.getMonth(), 0);
  assert.equal(next.getDate(), 6);
  assert.equal(next.getHours(), 8);
  assert.equal(next.getMinutes(), 0);

  const macro = AGENT.parseCronExpression('@weekly');
  assert.deepEqual(macro.daysOfWeek, [0]);
  const sundayNext = new Date(AGENT.nextCronOccurrence(macro, new Date(2026, 0, 5, 12, 0, 0).getTime()));
  assert.equal(sundayNext.getDay(), 0);

  const sunday7 = AGENT.parseCronExpression('0 9 * * 7');
  assert.deepEqual(sunday7.daysOfWeek, [0]);
  const weekdayRange = AGENT.parseCronExpression('0 9 * * 5-7');
  assert.deepEqual(weekdayRange.daysOfWeek, [0, 5, 6]);

  assert.throws(() => AGENT.parseCronExpression('60 * * * *'), /out of range/);
  assert.throws(() => AGENT.parseCronExpression('* * * *'), /5 fields/);
  assert.deepEqual(AGENT.parseCronExpression('0 8 * * MON-FRI').daysOfWeek, [1, 2, 3, 4, 5]);
  assert.throws(() => AGENT.parseCronExpression('0 8 * * FRI-MON'), /start is after end/);
});

test('cron job sanitization and session retention keep the newest sessions', () => {
  const now = Date.now();
  const job = AGENT.sanitizeCronJob({
    id: 'cron-1',
    name: 'Morning check',
    schedule: '0 8 * * *',
    prompt: 'Check releases',
    enabled: true,
    nextRunAt: now + 60000,
    lastStatus: 'bogus',
  });
  assert.equal(job.id, 'cron-1');
  assert.equal(job.enabled, true);
  assert.equal(job.lastStatus, undefined);
  assert.equal(AGENT.sanitizeCronJob({ ...job, schedule: 'nope' }), null);
  assert.equal(AGENT.sanitizeCronJobs([job, { ...job, id: '' }, { ...job, id: 'cron-1' }]).length, 1);

  const chats = [];
  for (let i = 0; i < 70; i += 1) {
    chats.push({ id: `cron-chat-${i}`, kind: 'cron', createdAt: now - i * 1000, updatedAt: now - i * 1000 });
  }
  chats.push({ id: 'regular-old', createdAt: 1, updatedAt: 1 });
  const remove = AGENT.selectCronSessionsToPrune(chats, { now, maxCount: 64, maxAgeDays: 30 });
  assert.equal(remove.length, 6);
  assert.ok(remove.includes('cron-chat-69'));
  assert.ok(!remove.includes('cron-chat-0'));
  assert.ok(!remove.includes('regular-old'));

  const old = [{ id: 'old-cron', kind: 'cron', createdAt: now - 31 * 86400000, updatedAt: now - 31 * 86400000 }];
  assert.deepEqual(AGENT.selectCronSessionsToPrune(old, { now }), ['old-cron']);
  assert.deepEqual(AGENT.selectCronSessionsToPrune(old, { now, protectedIds: ['old-cron'] }), []);
});

test('one-off jobs parse run_at, survive sanitization, and display as one-off', () => {
  const now = Date.parse('2027-01-15T08:00:00-08:00');
  const future = '2027-01-15T09:30:00-08:00';
  const parsed = AGENT.parseOneOffRunAt(future, now);
  assert.equal(parsed, Date.parse(future));
  assert.throws(() => AGENT.parseOneOffRunAt('2027-01-15', now), /ISO 8601 date-time/);
  assert.throws(() => AGENT.parseOneOffRunAt('2020-01-01T00:00:00Z', now), /future/);

  const runAt = now + 60 * 60 * 1000;
  const job = AGENT.sanitizeCronJob({
    id: 'cron-once',
    name: 'One-off reminder',
    oneShot: true,
    runAt,
    prompt: 'Remind me',
    enabled: true,
  });
  assert.ok(job);
  assert.equal(job.oneShot, true);
  assert.equal(job.schedule, '');
  assert.equal(job.runAt, runAt);
  assert.equal(job.nextRunAt, runAt);
  assert.match(AGENT.formatCronJob(job), /schedule: one-off at /);
  assert.equal(AGENT.sanitizeCronJob({ id: 'bad', name: 'Bad', oneShot: true, prompt: 'x' }), null);

  const disabled = AGENT.sanitizeCronJob({ ...job, enabled: false });
  assert.equal(disabled.nextRunAt, null);
  assert.equal(disabled.runAt, runAt);
});

test('memory prompt excerpt takes the first non-comment lines and skips HTML comments', () => {
  const content = [
    '# Memory',
    '<!-- hidden note -->',
    '',
    'Likes concise answers.',
    '<!--',
    'multi-line comment',
    'still hidden',
    '-->',
    'Prefers dark mode.',
  ].concat(Array.from({ length: 12 }, (_, i) => `Fact ${i + 1}.`)).join('\n');
  const excerpt = AGENT.memoryPromptExcerpt(content);
  const lines = excerpt.split('\n');
  assert.equal(lines.length, 10);
  assert.equal(lines[0], '# Memory');
  assert.equal(lines[1], 'Likes concise answers.');
  assert.equal(lines[2], 'Prefers dark mode.');
  assert.equal(lines[3], 'Fact 1.');
  assert.equal(excerpt.includes('hidden'), false);
  assert.equal(AGENT.memoryPromptExcerpt('<!-- only -->\n\n'), '');
  assert.ok(AGENT.memoryPromptExcerpt('x'.repeat(5000)).length <= AGENT.MEMORY_PROMPT_MAX_CHARS + 1);
});
