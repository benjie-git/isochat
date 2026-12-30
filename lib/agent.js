/*
 * Pure helpers for the optional agent layer: AGENT.md persona cleanup,
 * MEMORY.md formatting/search/edit operations, cron expression validation and
 * local-time next-run calculation, cron job sanitization, and cron session
 * retention. Shared by the renderer (classic script) and Node tests.
 */
(function (root) {
  'use strict';

  const AGENT_DOC_NAME = 'AGENT.md';
  const MEMORY_DOC_NAME = 'MEMORY.md';
  const MAX_AGENT_DOC_CHARS = 32000;
  const MAX_MEMORY_BYTES = 64 * 1024;
  const MAX_CORE_MEMORY_CHARS = 2000;
  const MAX_CORE_MEMORY_LINES = 30;
  const MAX_MEMORY_READ_LIMIT = 2000;
  const DEFAULT_MEMORY_READ_LIMIT = 60;
  const MAX_MEMORY_SEARCH_RESULTS = 20;
  const DEFAULT_MEMORY_SEARCH_RESULTS = 10;
  const MAX_MEMORY_SEARCH_CHARS = 8000;
  // Kept for the legacy first-lines helper; core memory now uses the limits above.
  const MEMORY_PROMPT_MAX_LINES = 10;
  const MEMORY_PROMPT_MAX_CHARS = 4000;
  const CORE_MEMORY_HEADING = '# Core Memories';
  const SEARCHABLE_MEMORY_HEADING = '# Searchable Memories';
  const MEMORY_CLEANUP_ADDITIONS = 8;
  const MEMORY_CLEANUP_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;
  const MEMORY_CLEANUP_MIN_BYTES = 16 * 1024;
  const MEMORY_CLEANUP_MIN_ENTRIES = 60;
  const MEMORY_CLEANUP_HARD_BYTES = 48 * 1024;
  const MEMORY_CLEANUP_HARD_INTERVAL_MS = 24 * 60 * 60 * 1000;
  const MEMORY_CLEANUP_PROMPT = 'Review and consolidate MEMORY.md now. Use only the memory tools. Preserve every unique fact, make no new memories, and make no changes if nothing improves.';
  const MEMORY_CLEANUP_INSTRUCTIONS = [
    '# Memory maintenance session',
    'You are tidying MEMORY.md, the agent\'s long-term memory. Use only memory_read, memory_search, memory_replace, and memory_write.',
    'Consolidate near-duplicates, merge closely related entries so they are easier to find, and curate Core Memories to include only high-level durable facts. Move details down into the appropriate Searchable Memories topic.',
    'Do not invent facts. Do not drop unique information. Resolve contradictions by keeping the latest information and noting uncertainty when needed. Keep keywords on searchable entries useful and concise, such as "(keywords: alpha, beta)".',
    `Core Memories must stay within ${MAX_CORE_MEMORY_LINES} non-empty lines and ${MAX_CORE_MEMORY_CHARS} characters. Keep the two sections ("# Core Memories" and "# Searchable Memories") and the total file under ${MAX_MEMORY_BYTES} bytes.`,
    'Make no changes if the file is already concise and well organized. Do not call notify_user, cron tools, file tools, or web tools. Finish with a brief summary of what changed.',
  ].join(' ');
  const MAX_CRON_JOBS = 50;
  const MAX_CRON_NAME_CHARS = 80;
  const MAX_CRON_PROMPT_CHARS = 8000;
  const CRON_SESSION_MAX_COUNT = 64;
  const CRON_SESSION_MAX_AGE_DAYS = 30;

  const DEFAULT_AGENT_DOC = '';

  const DEFAULT_MEMORY_DOC = [
    CORE_MEMORY_HEADING,
    '',
    SEARCHABLE_MEMORY_HEADING,
    '',
  ].join('\n');

  const MONTH_NAMES = {
    JAN: 1, FEB: 2, MAR: 3, APR: 4, MAY: 5, JUN: 6,
    JUL: 7, AUG: 8, SEP: 9, OCT: 10, NOV: 11, DEC: 12,
  };
  const DOW_NAMES = { SUN: 0, MON: 1, TUE: 2, WED: 3, THU: 4, FRI: 5, SAT: 6 };
  const CRON_MACROS = {
    '@yearly': '0 0 1 1 *',
    '@annually': '0 0 1 1 *',
    '@monthly': '0 0 1 * *',
    '@weekly': '0 0 * * 0',
    '@daily': '0 0 * * *',
    '@midnight': '0 0 * * *',
    '@hourly': '0 * * * *',
  };

  function byteLength(text) {
    const value = String(text || '');
    if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(value).length;
    if (typeof Buffer !== 'undefined') return Buffer.byteLength(value, 'utf8');
    return value.length;
  }

  function stripHtmlComments(text) {
    return String(text || '').replace(/<!--[\s\S]*?-->/g, '');
  }

  function cleanAgentDoc(text, maxChars = MAX_AGENT_DOC_CHARS) {
    const cleaned = stripHtmlComments(String(text || '').replace(/\r\n?/g, '\n')).trim();
    if (cleaned.length <= maxChars) return cleaned;
    return `${cleaned.slice(0, maxChars).trimEnd()}\n[AGENT.md truncated at ${maxChars} characters.]`;
  }

  function leadingHtmlComment(text) {
    const match = String(text || '').replace(/\r\n?/g, '\n').match(/^\s*(<!--[\s\S]*?-->)/);
    return match ? match[1] : '';
  }

  // Build the on-disk AGENT.md content for update_persona. The model sees the
  // cleaned persona text from the system prompt, so preserve an existing
  // header comment if the file has one, but do not add comments to new files.
  function composeAgentDoc(content, existingDoc = '') {
    if (typeof content !== 'string') throw new Error('AGENT.md content must be a string.');
    const normalized = content.replace(/\r\n?/g, '\n').trim();
    const existingHeader = leadingHtmlComment(existingDoc);
    const contentHeader = leadingHtmlComment(normalized);
    const header = existingHeader || contentHeader;
    const body = contentHeader
      ? normalized.slice(normalized.indexOf(contentHeader) + contentHeader.length).trim()
      : normalized;
    const finalContent = body
      ? `${header ? `${header}\n\n` : ''}${body}\n`
      : header ? `${header}\n` : '';
    if (finalContent.length > MAX_AGENT_DOC_CHARS) {
      throw new Error(`AGENT.md would be ${finalContent.length} characters; the limit is ${MAX_AGENT_DOC_CHARS} characters.`);
    }
    return finalContent;
  }

  function stripHtmlCommentsPreservingLines(text) {
    return String(text || '').replace(/<!--[\s\S]*?(?:-->|$)/g, (match) => match.replace(/[^\n]/g, ''));
  }

  function trimBlankEdges(lines) {
    const out = Array.isArray(lines) ? lines.slice() : [];
    while (out.length && !String(out[0]).trim()) out.shift();
    while (out.length && !String(out[out.length - 1]).trim()) out.pop();
    return out;
  }

  function splitTopLevelSections(lines) {
    const sections = [];
    const preamble = [];
    let current = null;
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (/^#\s+\S/.test(line)) {
        current = {
          index: i,
          headingLine: line,
          title: line.replace(/^#\s+/, '').trim(),
          lines: [],
        };
        sections.push(current);
      } else if (current) {
        current.lines.push(line);
      } else {
        preamble.push(line);
      }
    }
    return { preamble, sections };
  }

  function buildMemoryDocument(coreLines, searchLines) {
    const core = trimBlankEdges(coreLines);
    const search = trimBlankEdges(searchLines);
    const parts = [CORE_MEMORY_HEADING];
    if (core.length) parts.push('', ...core);
    parts.push('', SEARCHABLE_MEMORY_HEADING);
    if (search.length) parts.push('', ...search);
    return `${parts.join('\n')}\n`;
  }

  // Normalize MEMORY.md into the two canonical sections. Non-empty files
  // without at least one of the required section headings are rejected rather
  // than migrated.
  function normalizeMemoryDocument(text) {
    const raw = normalizeMemoryText(text);
    const lines = splitMemoryLines(raw);
    const { preamble, sections } = splitTopLevelSections(lines);
    const isCore = (section) => /^core memories$/i.test(section.title);
    const isSearchable = (section) => /^searchable memories$/i.test(section.title);
    const coreSections = sections.filter(isCore);
    const searchSections = sections.filter(isSearchable);
    const otherSections = sections.filter((section) => !isCore(section) && !isSearchable(section));
    const preambleTrim = trimBlankEdges(preamble);
    if (!coreSections.length && !searchSections.length) {
      if (!raw.trim()) return buildMemoryDocument([], []);
      throw new Error('MEMORY.md must use "# Core Memories" and "# Searchable Memories" sections. Restore those headings or rewrite the file with memory_write.');
    }
    const coreLines = [];
    for (const section of coreSections) {
      if (coreLines.length && section.lines.some((line) => line.trim())) coreLines.push('');
      coreLines.push(...section.lines);
    }
    const searchLines = [];
    for (const section of searchSections) {
      if (searchLines.length && section.lines.some((line) => line.trim())) searchLines.push('');
      searchLines.push(...section.lines);
    }
    const extras = [];
    if (preambleTrim.some((line) => line.trim())) extras.push(...preambleTrim);
    for (const section of otherSections) {
      if (extras.length) extras.push('');
      extras.push(section.headingLine, ...trimBlankEdges(section.lines));
    }
    if (extras.length) {
      if (searchLines.some((line) => line.trim())) searchLines.push('');
      searchLines.push(...extras);
    }
    return buildMemoryDocument(coreLines, searchLines);
  }

  function memorySectionLines(text, sectionName) {
    const normalized = normalizeMemoryDocument(text);
    const lines = splitMemoryLines(normalized);
    const { sections } = splitTopLevelSections(lines);
    const wanted = sectionName === 'core'
      ? (section) => /^core memories$/i.test(section.title)
      : (section) => /^searchable memories$/i.test(section.title);
    const section = sections.find(wanted);
    return { normalized, lines, sections, sectionLines: section ? trimBlankEdges(section.lines) : [] };
  }

  function memoryCoreExcerpt(text) {
    let sectionLines;
    try {
      ({ sectionLines } = memorySectionLines(text, 'core'));
    } catch {
      return '';
    }
    const visible = splitMemoryLines(stripHtmlCommentsPreservingLines(trimBlankEdges(sectionLines).join('\n')))
      .map((line) => line.replace(/\s+$/, ''))
      .filter((line) => line.trim());
    let kept = visible.slice(0, MAX_CORE_MEMORY_LINES);
    let truncated = visible.length > kept.length;
    let excerpt = kept.join('\n');
    if (excerpt.length > MAX_CORE_MEMORY_CHARS) {
      excerpt = excerpt.slice(0, MAX_CORE_MEMORY_CHARS).trimEnd();
      truncated = true;
    }
    if (truncated) excerpt = `${excerpt}${excerpt ? '\n' : ''}[Core Memories truncated; keep Core within ${MAX_CORE_MEMORY_LINES} lines / ${MAX_CORE_MEMORY_CHARS} characters.]`;
    return excerpt;
  }

  // Legacy helper retained for old tests/callers: first non-comment lines.
  function memoryPromptExcerpt(text, maxLines = MEMORY_PROMPT_MAX_LINES) {
    const lines = normalizeMemoryText(text).split('\n');
    const kept = [];
    let inComment = false;
    const limit = Math.max(1, Math.trunc(Number(maxLines) || MEMORY_PROMPT_MAX_LINES));
    for (const line of lines) {
      let rest = line;
      let visible = '';
      while (rest.length) {
        if (inComment) {
          const end = rest.indexOf('-->');
          if (end === -1) rest = '';
          else { inComment = false; rest = rest.slice(end + 3); }
        } else {
          const start = rest.indexOf('<!--');
          if (start === -1) { visible += rest; rest = ''; }
          else { visible += rest.slice(0, start); inComment = true; rest = rest.slice(start + 4); }
        }
      }
      const cleaned = visible.replace(/\s+$/, '');
      if (!cleaned.trim()) continue;
      kept.push(cleaned);
      if (kept.length >= limit) break;
    }
    let excerpt = kept.join('\n');
    if (excerpt.length > MEMORY_PROMPT_MAX_CHARS) {
      excerpt = `${excerpt.slice(0, MEMORY_PROMPT_MAX_CHARS).trimEnd()}…`;
    }
    return excerpt;
  }

  function normalizeMemoryText(text) {
    return String(text ?? '').replace(/\r\n?/g, '\n');
  }

  function splitMemoryLines(text) {
    const clean = normalizeMemoryText(text);
    if (!clean) return [];
    const lines = clean.split('\n');
    if (clean.endsWith('\n')) lines.pop();
    return lines;
  }

  function visibleSectionLines(sectionLines) {
    return trimBlankEdges(splitMemoryLines(stripHtmlCommentsPreservingLines(sectionLines.join('\n'))))
      .map((line) => line.replace(/\s+$/, ''))
      .filter((line) => line.trim());
  }

  function memoryCoreBudget(text) {
    const { normalized, sectionLines } = memorySectionLines(text, 'core');
    const visible = visibleSectionLines(sectionLines);
    return {
      lines: visible.length,
      chars: visible.join('\n').length,
      maxLines: MAX_CORE_MEMORY_LINES,
      maxChars: MAX_CORE_MEMORY_CHARS,
      normalized,
    };
  }

  function memoryStats(text) {
    const normalized = normalizeMemoryDocument(text);
    const visible = splitMemoryLines(stripHtmlCommentsPreservingLines(normalized));
    const { sections: visibleSections } = splitTopLevelSections(visible);
    const visibleFor = (match) => {
      const found = visibleSections.find(match);
      if (!found) return [];
      const next = visibleSections.find((item) => item.index > found.index);
      const end = next ? next.index : visible.length;
      return visible.slice(found.index + 1, end).map((line) => line.replace(/\s+$/, '')).filter((line) => line.trim());
    };
    const coreVisible = visibleFor((section) => /^core memories$/i.test(section.title));
    const searchVisible = visibleFor((section) => /^searchable memories$/i.test(section.title));
    const searchableEntries = searchVisible.filter((line) => !/^#{1,6}\s+/.test(line)).length;
    return {
      bytes: byteLength(normalized),
      coreLines: coreVisible.length,
      coreChars: coreVisible.join('\n').length,
      searchableEntries,
      searchableLines: searchVisible.length,
    };
  }

  function assertMemorySize(text) {
    const bytes = byteLength(text);
    if (bytes > MAX_MEMORY_BYTES) {
      throw new Error(`MEMORY.md would be ${bytes} bytes; the limit is ${MAX_MEMORY_BYTES} bytes. Keep memory concise and remove old details first.`);
    }
  }

  function assertCoreBudget(text) {
    const budget = memoryCoreBudget(text);
    if (budget.lines > MAX_CORE_MEMORY_LINES || budget.chars > MAX_CORE_MEMORY_CHARS) {
      throw new Error(`Core Memories would have ${budget.lines} non-empty lines and ${budget.chars} characters; the limit is ${MAX_CORE_MEMORY_LINES} lines and ${MAX_CORE_MEMORY_CHARS} characters. Move details to Searchable Memories or merge and prune Core entries.`);
    }
  }

  function assertMemoryValid(text) {
    assertMemorySize(text);
    assertCoreBudget(text);
  }

  function memorySectionRange(lines, sectionName) {
    const key = ['core', 'searchable', 'all'].includes(sectionName) ? sectionName : 'searchable';
    if (key === 'all') {
      if (!lines.length) return null;
      return { start: 0, end: lines.length - 1, label: 'all sections', key };
    }
    const { sections } = splitTopLevelSections(lines);
    const section = sections.find((item) => (key === 'core'
      ? /^core memories$/i.test(item.title)
      : /^searchable memories$/i.test(item.title)));
    if (!section) return null;
    const next = sections.find((item) => item.index > section.index);
    let start = section.index + 1;
    let end = (next ? next.index : lines.length) - 1;
    while (start <= end && !lines[start].trim()) start += 1;
    while (end >= start && !lines[end].trim()) end -= 1;
    return {
      start,
      end,
      label: key === 'core' ? 'Core Memories' : 'Searchable Memories',
      key,
    };
  }

  function formatMemoryRead(content, { section = 'searchable', offset, limit = DEFAULT_MEMORY_READ_LIMIT } = {}) {
    const normalized = normalizeMemoryDocument(content);
    const lines = splitMemoryLines(normalized);
    const range = memorySectionRange(lines, section);
    if (!range || range.start > range.end) {
      const label = section === 'core' ? 'Core Memories' : section === 'all' ? 'MEMORY.md' : 'Searchable Memories';
      return `(${label} is empty)`;
    }
    const total = lines.length;
    let count = Number(limit);
    if (!Number.isFinite(count)) count = DEFAULT_MEMORY_READ_LIMIT;
    count = Math.min(Math.max(Math.trunc(count), 1), MAX_MEMORY_READ_LIMIT);
    let startIdx = range.start;
    if (offset !== undefined && offset !== null) {
      const requested = Number(offset);
      if (Number.isFinite(requested)) {
        startIdx = Math.trunc(requested) - 1;
        if (startIdx < range.start) startIdx = range.start;
      }
    }
    if (startIdx > range.end) {
      return `${range.label} spans lines ${range.start + 1}-${range.end + 1} of MEMORY.md; offset ${startIdx + 1} is past the end.`;
    }
    const endIdx = Math.min(range.end, startIdx + count - 1);
    const width = String(endIdx + 1).length;
    const out = [`MEMORY.md — ${range.label} (lines ${startIdx + 1}-${endIdx + 1} of ${total}):`];
    for (let i = startIdx; i <= endIdx; i += 1) {
      out.push(`${String(i + 1).padStart(width, ' ')}\t${lines[i]}`);
    }
    if (endIdx < range.end) {
      out.push(`[Showing lines ${startIdx + 1}-${endIdx + 1} of ${range.label} (${range.start + 1}-${range.end + 1}). Use offset=${endIdx + 2} with section="${range.key === 'all' ? 'all' : range.key}" to read more.]`);
    }
    return out.join('\n');
  }

  function searchMemoryBlocks(content) {
    const normalized = normalizeMemoryDocument(content);
    const rawLines = splitMemoryLines(normalized);
    const visible = splitMemoryLines(stripHtmlCommentsPreservingLines(normalized));
    const { sections } = splitTopLevelSections(visible);
    const blocks = [];
    for (let s = 0; s < sections.length; s += 1) {
      const section = sections[s];
      const sectionEnd = s + 1 < sections.length ? sections[s + 1].index : visible.length;
      let block = { section: section.title, heading: '', lines: [] };
      const pushBlock = () => {
        if (block.lines.length) blocks.push(block);
      };
      for (let i = section.index + 1; i < sectionEnd; i += 1) {
        const trimmed = visible[i].trim();
        if (!trimmed) continue;
        const heading = /^(#{1,6})\s+(.+?)\s*$/.exec(trimmed);
        if (heading) {
          pushBlock();
          block = { section: section.title, heading: `${heading[1]} ${heading[2]}`, lines: [] };
          continue;
        }
        block.lines.push({ index: i, number: i + 1, text: rawLines[i].trim() });
      }
      pushBlock();
    }
    return { normalized, blocks };
  }

  function memorySearch(content, query, maxResults = DEFAULT_MEMORY_SEARCH_RESULTS) {
    const needle = String(query ?? '').trim();
    if (!needle) throw new Error('query is required.');
    const phrase = needle.toLowerCase();
    const terms = phrase.split(/\s+/).filter(Boolean);
    let limit = Number(maxResults);
    if (!Number.isFinite(limit)) limit = DEFAULT_MEMORY_SEARCH_RESULTS;
    limit = Math.min(Math.max(Math.trunc(limit), 1), MAX_MEMORY_SEARCH_RESULTS);
    const { blocks } = searchMemoryBlocks(content);
    const candidates = [];
    for (const block of blocks) {
      const headingText = `${block.section} ${block.heading}`.toLowerCase();
      block.lines.forEach((line, pos) => {
        const haystack = `${headingText} ${line.text.toLowerCase()}`;
        candidates.push({ block, line, pos, haystack, exact: haystack.includes(phrase), terms: terms.every((term) => haystack.includes(term)) });
      });
    }
    let matches = candidates.filter((entry) => entry.exact);
    if (!matches.length) matches = candidates.filter((entry) => entry.terms);
    if (!matches.length) return `No matches for "${needle}" in MEMORY.md.`;
    let truncated = false;
    if (matches.length > limit) {
      matches = matches.slice(0, limit);
      truncated = true;
    }
    const results = [];
    let chars = 0;
    const seen = new Set();
    for (const match of matches) {
      const block = match.block;
      const pos = match.pos;
      const from = Math.max(0, pos - 2);
      const to = Math.min(block.lines.length - 1, pos + 2);
      const key = `${block.section}|${block.heading}|${from}|${to}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const windowLines = block.lines.slice(from, to + 1);
      const header = `Lines ${windowLines[0].number}-${windowLines[windowLines.length - 1].number} (${block.section}${block.heading ? ` › ${block.heading.replace(/^#+\s*/, '')}` : ''}):`;
      const body = windowLines.map((line) => `${line.number}: ${line.text.length > 300 ? `${line.text.slice(0, 300)}…` : line.text}`);
      const entry = `${header}\n${body.join('\n')}`;
      if (chars + entry.length + 1 > MAX_MEMORY_SEARCH_CHARS) {
        truncated = true;
        break;
      }
      results.push(entry);
      chars += entry.length + 1;
    }
    if (!results.length) return `No matches for "${needle}" in MEMORY.md.`;
    let out = results.join('\n\n');
    if (truncated) out += '\n[Search results truncated. Use a narrower query or read MEMORY.md with offset/limit.]';
    return out;
  }

  const MEMORY_STOPWORDS = new Set([
    'the', 'and', 'for', 'with', 'that', 'this', 'from', 'are', 'was', 'were', 'has', 'have',
    'had', 'not', 'but', 'you', 'your', 'their', 'they', 'them', 'will', 'would', 'can', 'could',
    'should', 'into', 'about', 'also', 'than', 'then', 'when', 'where', 'what', 'which', 'who',
    'how', 'why', 'its', 'it\'s', 'user', 'users', 'prefers', 'prefer', 'like', 'likes', 'keywords',
    'keyword', 'memory', 'memories', 'because', 'more', 'most', 'some', 'any', 'all', 'use', 'used',
  ]);

  function memoryTokens(text) {
    const words = String(text || '').toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
    return new Set(words.filter((word) => word.length >= 3 && !MEMORY_STOPWORDS.has(word)));
  }

  function findRelatedMemoryLine(text, lines) {
    const wanted = memoryTokens(text);
    if (wanted.size < 2) return null;
    let best = null;
    for (const line of lines) {
      const trimmed = String(line || '').trim();
      if (!trimmed || /^#{1,6}\s+/.test(trimmed)) continue;
      const tokens = memoryTokens(trimmed);
      if (!tokens.size) continue;
      let shared = 0;
      for (const token of wanted) if (tokens.has(token)) shared += 1;
      const overlap = shared / Math.min(wanted.size, tokens.size);
      if (shared < 2 || overlap < 0.45) continue;
      if (!best || overlap > best.overlap) best = { line: trimmed, overlap };
    }
    return best;
  }

  function memoryAdd(current, { section = 'searchable', content, after } = {}) {
    const sectionName = section === 'core' ? 'core' : 'searchable';
    const addition = normalizeMemoryText(content).trim();
    if (!addition) throw new Error('content is required.');
    const additionLines = addition.split('\n').map((line) => line.replace(/\s+$/, '')).filter((line) => line.trim());
    if (!additionLines.length) throw new Error('content is required.');
    if (additionLines.some((line) => /^#\s+/.test(line.trim()))) {
      throw new Error('Do not add top-level (#) headings through memory_add; use ## topic headings or memory_write to restructure the file.');
    }
    const base = normalizeMemoryDocument(current == null || current === '' ? DEFAULT_MEMORY_DOC : current);
    const core = memorySectionLines(base, 'core');
    const search = memorySectionLines(base, 'searchable');
    const target = sectionName === 'core' ? core.sectionLines.slice() : search.sectionLines.slice();
    const other = sectionName === 'core' ? search.sectionLines : core.sectionLines;
    const duplicate = (lines) => additionLines.find((line) => lines.some((existing) => existing.trim().toLowerCase() === line.trim().toLowerCase()));
    const dupTarget = duplicate(target);
    if (dupTarget) throw new Error(`MEMORY.md already contains that entry in ${sectionName === 'core' ? 'Core Memories' : 'Searchable Memories'}: "${dupTarget.trim()}". Update it with memory_replace instead of adding a duplicate.`);
    const dupOther = duplicate(other);
    if (dupOther) throw new Error(`MEMORY.md already contains that entry in the other section: "${dupOther.trim()}". Move or update it instead of duplicating it.`);

    let anchorIndex = -1;
    let anchorLine = '';
    let autoPlaced = false;
    let related = null;
    if (after !== undefined && after !== null && String(after).trim()) {
      const wantedAfter = String(after).trim();
      const matches = [];
      target.forEach((line, index) => {
        if (line.trim() === wantedAfter) matches.push(index);
      });
      if (!matches.length) {
        throw new Error(`after line was not found in ${sectionName === 'core' ? 'Core Memories' : 'Searchable Memories'}. Read the nearby lines with memory_read first and copy one exactly (without line numbers).`);
      }
      if (matches.length > 1) {
        throw new Error(`after line occurs ${matches.length} times in ${sectionName === 'core' ? 'Core Memories' : 'Searchable Memories'}. Include more text so it identifies one line.`);
      }
      anchorIndex = matches[0];
      anchorLine = target[anchorIndex].trim();
    } else if (sectionName === 'searchable') {
      related = findRelatedMemoryLine(addition, target);
      if (related) {
        anchorIndex = target.findIndex((line) => line.trim() === related.line);
        anchorLine = related.line;
        autoPlaced = true;
      }
    }
    if (anchorIndex === -1) {
      target.push(...additionLines);
    } else {
      target.splice(anchorIndex + 1, 0, ...additionLines);
    }
    const next = sectionName === 'core' ? buildMemoryDocument(target, search.sectionLines) : buildMemoryDocument(core.sectionLines, target);
    assertMemoryValid(next);
    return {
      content: next,
      section: sectionName,
      linesAdded: additionLines.length,
      anchorLine: anchorLine || null,
      autoPlaced,
      related: autoPlaced ? related.line : null,
      stats: memoryStats(next),
    };
  }

  function memoryReplace(current, oldString, newString, replaceAll = false) {
    if (typeof oldString !== 'string' || !oldString) throw new Error('old_string must be a non-empty string.');
    if (typeof newString !== 'string') throw new Error('new_string must be a string.');
    const normalizedOld = normalizeMemoryText(oldString);
    const normalizedNew = normalizeMemoryText(newString);
    if (normalizedOld === normalizedNew) throw new Error('old_string and new_string are identical; nothing to change.');
    const base = normalizeMemoryText(current ?? '');
    const first = base.indexOf(normalizedOld);
    if (first === -1) throw new Error('old_string was not found in MEMORY.md. Read memory_read first and copy the exact text.');
    const count = base.split(normalizedOld).length - 1;
    if (count > 1 && !replaceAll) {
      throw new Error(`old_string occurs ${count} times in MEMORY.md. Include more surrounding text or set replace_all to true.`);
    }
    const replaced = replaceAll ? base.split(normalizedOld).join(normalizedNew) : base.slice(0, first) + normalizedNew + base.slice(first + normalizedOld.length);
    const next = normalizeMemoryDocument(replaced);
    assertMemoryValid(next);
    return { content: next, count: replaceAll ? count : 1 };
  }

  function memoryWrite(content) {
    const next = normalizeMemoryDocument(content);
    assertMemoryValid(next);
    return next;
  }

  function shouldCleanupMemory({ content, additionsSinceCleanup = 0, lastCleanupAt = 0, now = Date.now() } = {}) {
    const stats = memoryStats(content || '');
    const sinceLast = Number(lastCleanupAt) > 0 ? Math.max(0, Number(now) - Number(lastCleanupAt)) : Infinity;
    if (stats.bytes >= MEMORY_CLEANUP_HARD_BYTES && sinceLast >= MEMORY_CLEANUP_HARD_INTERVAL_MS) {
      return { due: true, reason: 'Memory is approaching the size limit.' };
    }
    const enoughContent = stats.bytes >= MEMORY_CLEANUP_MIN_BYTES || stats.searchableEntries >= MEMORY_CLEANUP_MIN_ENTRIES;
    if (enoughContent && (sinceLast >= MEMORY_CLEANUP_INTERVAL_MS || Number(additionsSinceCleanup) >= MEMORY_CLEANUP_ADDITIONS)) {
      return {
        due: true,
        reason: Number(additionsSinceCleanup) >= MEMORY_CLEANUP_ADDITIONS
          ? 'Many memories have been added since the last cleanup.'
          : 'Periodic memory cleanup is due.',
      };
    }
    return { due: false, reason: '' };
  }

  function parseCronAtom(token, aliases) {
    const upper = String(token || '').trim().toUpperCase();
    if (aliases && Object.prototype.hasOwnProperty.call(aliases, upper)) return aliases[upper];
    if (!/^\d+$/.test(upper)) throw new Error(`Invalid cron value: ${token}`);
    return Number.parseInt(upper, 10);
  }

  function expandCronField(raw, min, max, aliases, allowSeven = false) {
    const field = String(raw || '').trim();
    if (!field) throw new Error('Cron fields cannot be empty.');
    const values = new Set();
    for (const part of field.split(',')) {
      const piece = part.trim();
      if (!piece) throw new Error(`Invalid cron field: ${field}`);
      const pieces = piece.split('/');
      if (pieces.length > 2) throw new Error(`Invalid cron step: ${piece}`);
      const base = pieces[0];
      let step = 1;
      if (pieces.length === 2) {
        if (!/^\d+$/.test(pieces[1]) || Number(pieces[1]) <= 0) {
          throw new Error(`Invalid cron step: ${piece}`);
        }
        step = Number(pieces[1]);
      }
      let start;
      let end;
      if (base === '*') {
        start = min;
        end = max;
      } else if (base.includes('-')) {
        const range = base.split('-');
        if (range.length !== 2) throw new Error(`Invalid cron range: ${base}`);
        start = parseCronAtom(range[0], aliases);
        end = parseCronAtom(range[1], aliases);
        if (start < min || start > max || end < min || end > max) {
          throw new Error(`Cron value out of range (${min}-${max}): ${base}`);
        }
        if (start > end) throw new Error(`Invalid cron range (start is after end): ${base}`);
      } else {
        start = parseCronAtom(base, aliases);
        if (start < min || start > max) {
          throw new Error(`Cron value out of range (${min}-${max}): ${base}`);
        }
        end = pieces.length === 2 ? max : start;
      }
      for (let value = start; value <= end; value += step) {
        if (allowSeven && value === 7) values.add(0);
        else values.add(value);
      }
    }
    if (!values.size) throw new Error(`Invalid cron field: ${field}`);
    return Array.from(values).sort((a, b) => a - b);
  }

  function parseCronExpression(expression) {
    if (typeof expression !== 'string' || !expression.trim()) {
      throw new Error('schedule is required.');
    }
    let raw = expression.trim().toLowerCase();
    if (Object.prototype.hasOwnProperty.call(CRON_MACROS, raw)) raw = CRON_MACROS[raw];
    const fields = raw.split(/\s+/);
    if (fields.length !== 5) {
      throw new Error('Cron schedule must have 5 fields: minute hour day-of-month month day-of-week.');
    }
    const minutes = expandCronField(fields[0], 0, 59);
    const hours = expandCronField(fields[1], 0, 23);
    const daysOfMonth = expandCronField(fields[2], 1, 31);
    const months = expandCronField(fields[3], 1, 12, MONTH_NAMES);
    const daysOfWeek = expandCronField(fields[4], 0, 7, DOW_NAMES, true);
    return {
      expression: expression.trim(),
      fields,
      minutes,
      hours,
      daysOfMonth,
      months,
      daysOfWeek,
      domWildcard: fields[2] === '*',
      dowWildcard: fields[4] === '*',
    };
  }

  function cronDayMatches(parsed, year, monthIndex, dayOfMonth) {
    if (!parsed.months.includes(monthIndex + 1)) return false;
    const date = new Date(year, monthIndex, dayOfMonth, 12, 0, 0, 0);
    const domMatches = parsed.daysOfMonth.includes(dayOfMonth);
    const dowMatches = parsed.daysOfWeek.includes(date.getDay());
    if (parsed.domWildcard && parsed.dowWildcard) return true;
    if (parsed.domWildcard) return dowMatches;
    if (parsed.dowWildcard) return domMatches;
    return domMatches || dowMatches;
  }

  // Returns the next matching local-time instant strictly after afterMs, or
  // null if no occurrence exists within the next 10 years. Uses the device's
  // current local time zone and skips nonexistent local times on DST changes.
  function nextCronOccurrence(expressionOrParsed, afterMs = Date.now()) {
    const parsed = typeof expressionOrParsed === 'string'
      ? parseCronExpression(expressionOrParsed)
      : expressionOrParsed;
    if (!parsed || !Array.isArray(parsed.minutes) || !Array.isArray(parsed.hours)) {
      throw new Error('Invalid parsed cron schedule.');
    }
    const after = Number(afterMs);
    if (!Number.isFinite(after)) throw new Error('Invalid time for cron calculation.');
    const start = new Date(after);
    const cursor = new Date(start.getFullYear(), start.getMonth(), start.getDate(), 12, 0, 0, 0);
    const maxDays = 366 * 10;
    for (let dayOffset = 0; dayOffset < maxDays; dayOffset += 1) {
      const year = cursor.getFullYear();
      const month = cursor.getMonth();
      const day = cursor.getDate();
      if (cronDayMatches(parsed, year, month, day)) {
        for (const hour of parsed.hours) {
          for (const minute of parsed.minutes) {
            const candidate = new Date(year, month, day, hour, minute, 0, 0);
            if (candidate.getTime() <= after) continue;
            // Guard against DST shifts moving the candidate to another wall time.
            if (candidate.getFullYear() !== year || candidate.getMonth() !== month
              || candidate.getDate() !== day || candidate.getHours() !== hour
              || candidate.getMinutes() !== minute) {
              continue;
            }
            return candidate.getTime();
          }
        }
      }
      cursor.setDate(cursor.getDate() + 1);
      cursor.setHours(12, 0, 0, 0);
    }
    return null;
  }

  // Parse an ISO 8601 date-time for a one-off job. A missing timezone offset
  // is interpreted in the device's current local time zone, matching cron.
  function parseOneOffRunAt(value, now = Date.now()) {
    if (typeof value !== 'string' || !value.trim()) {
      throw new Error('run_at must be an ISO 8601 date-time string, such as 2026-12-29T09:00:00-08:00.');
    }
    const text = value.trim();
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:?\d{2})?$/i.test(text)) {
      throw new Error('run_at must be an ISO 8601 date-time with a time, such as 2026-12-29T09:00:00-08:00.');
    }
    const ms = Date.parse(text);
    if (!Number.isFinite(ms)) throw new Error('run_at is not a valid date and time.');
    if (ms <= Number(now)) throw new Error('run_at must be in the future.');
    return Math.floor(ms);
  }

  function sanitizeCronJob(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim().slice(0, 160) : '';
    const name = typeof raw.name === 'string' ? raw.name.trim().slice(0, MAX_CRON_NAME_CHARS) : '';
    const prompt = typeof raw.prompt === 'string' ? raw.prompt.trim().slice(0, MAX_CRON_PROMPT_CHARS) : '';
    const oneShot = raw.oneShot === true;
    const schedule = typeof raw.schedule === 'string' ? raw.schedule.trim().slice(0, 200) : '';
    if (!id || !name || !prompt) return null;
    let runAt = null;
    if (oneShot) {
      const rawRunAt = Number(raw.runAt);
      if (!Number.isFinite(rawRunAt) || rawRunAt <= 0) return null;
      runAt = Math.floor(rawRunAt);
    } else {
      if (!schedule) return null;
      try {
        parseCronExpression(schedule);
      } catch {
        return null;
      }
    }
    const now = Date.now();
    const createdAt = Number.isFinite(Number(raw.createdAt)) && Number(raw.createdAt) > 0 ? Math.floor(Number(raw.createdAt)) : now;
    const updatedAt = Number.isFinite(Number(raw.updatedAt)) && Number(raw.updatedAt) > 0 ? Math.floor(Number(raw.updatedAt)) : createdAt;
    const storedNext = Number(raw.nextRunAt);
    const nextRunAt = raw.enabled !== false
      ? (oneShot
        ? runAt
        : (Number.isFinite(storedNext) && storedNext > 0 ? Math.floor(storedNext) : null))
      : null;
    const lastRunAt = Number.isFinite(Number(raw.lastRunAt)) && Number(raw.lastRunAt) > 0 ? Math.floor(Number(raw.lastRunAt)) : null;
    const statuses = new Set(['running', 'done', 'error', 'stopped']);
    const job = {
      id,
      name,
      oneShot,
      schedule: oneShot ? '' : schedule,
      prompt,
      enabled: raw.enabled !== false,
      createdAt,
      updatedAt,
      nextRunAt,
    };
    if (oneShot) job.runAt = runAt;
    if (lastRunAt) job.lastRunAt = lastRunAt;
    if (statuses.has(raw.lastStatus)) job.lastStatus = raw.lastStatus;
    if (typeof raw.lastError === 'string' && raw.lastError) job.lastError = raw.lastError.slice(0, 1000);
    if (typeof raw.lastChatId === 'string' && raw.lastChatId) job.lastChatId = raw.lastChatId.slice(0, 160);
    return job;
  }

  function sanitizeCronJobs(raw) {
    if (!Array.isArray(raw)) return [];
    const seen = new Set();
    const jobs = [];
    for (const item of raw.slice(0, MAX_CRON_JOBS)) {
      const job = sanitizeCronJob(item);
      if (!job || seen.has(job.id)) continue;
      seen.add(job.id);
      jobs.push(job);
    }
    return jobs;
  }

  function selectCronSessionsToPrune(chats, {
    now = Date.now(),
    maxCount = CRON_SESSION_MAX_COUNT,
    maxAgeDays = CRON_SESSION_MAX_AGE_DAYS,
    protectedIds = [],
  } = {}) {
    const protectedSet = new Set(Array.isArray(protectedIds) ? protectedIds : []);
    const cronChats = (Array.isArray(chats) ? chats : [])
      .filter((chat) => chat && chat.kind === 'cron')
      .sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0));
    const cutoff = now - maxAgeDays * 24 * 60 * 60 * 1000;
    const remove = [];
    cronChats.forEach((chat, index) => {
      if (protectedSet.has(chat.id)) return;
      const updatedAt = Number(chat.updatedAt) || Number(chat.createdAt) || 0;
      if (index >= maxCount || updatedAt < cutoff) remove.push(chat.id);
    });
    return remove;
  }

  function formatCronJob(job) {
    const next = job.enabled && job.nextRunAt ? new Date(job.nextRunAt).toLocaleString() : 'not scheduled';
    const scheduleText = job.oneShot
      ? `one-off at ${new Date(job.runAt).toLocaleString()} [${new Date(job.runAt).toISOString()}]`
      : job.schedule;
    const lines = [
      `${job.name} (${job.id})`,
      `  schedule: ${scheduleText} — ${job.enabled ? 'enabled' : 'paused'}`,
      `  next run: ${next}${job.enabled && job.nextRunAt ? ` [${new Date(job.nextRunAt).toISOString()}]` : ''}`,
    ];
    if (job.lastRunAt) {
      const status = job.lastStatus || 'done';
      const detail = job.lastError ? `: ${job.lastError}` : '';
      lines.push(`  last run: ${new Date(job.lastRunAt).toLocaleString()} — ${status}${detail}`);
    }
    if (job.lastChatId) lines.push(`  last session: ${job.lastChatId}`);
    return lines.join('\n');
  }

  const api = {
    AGENT_DOC_NAME,
    MEMORY_DOC_NAME,
    MAX_AGENT_DOC_CHARS,
    MAX_MEMORY_BYTES,
    MAX_CORE_MEMORY_CHARS,
    MAX_CORE_MEMORY_LINES,
    MAX_MEMORY_READ_LIMIT,
    MEMORY_PROMPT_MAX_LINES,
    MEMORY_PROMPT_MAX_CHARS,
    CORE_MEMORY_HEADING,
    SEARCHABLE_MEMORY_HEADING,
    MEMORY_CLEANUP_ADDITIONS,
    MEMORY_CLEANUP_INTERVAL_MS,
    MEMORY_CLEANUP_MIN_BYTES,
    MEMORY_CLEANUP_MIN_ENTRIES,
    MEMORY_CLEANUP_HARD_BYTES,
    MEMORY_CLEANUP_HARD_INTERVAL_MS,
    MEMORY_CLEANUP_PROMPT,
    MEMORY_CLEANUP_INSTRUCTIONS,
    memoryPromptExcerpt,
    memoryCoreExcerpt,
    DEFAULT_MEMORY_READ_LIMIT,
    MAX_MEMORY_SEARCH_RESULTS,
    DEFAULT_MEMORY_SEARCH_RESULTS,
    MAX_CRON_JOBS,
    MAX_CRON_NAME_CHARS,
    MAX_CRON_PROMPT_CHARS,
    CRON_SESSION_MAX_COUNT,
    CRON_SESSION_MAX_AGE_DAYS,
    DEFAULT_AGENT_DOC,
    DEFAULT_MEMORY_DOC,
    byteLength,
    stripHtmlComments,
    cleanAgentDoc,
    composeAgentDoc,
    normalizeMemoryText,
    normalizeMemoryDocument,
    memoryStats,
    memoryCoreBudget,
    formatMemoryRead,
    memorySearch,
    memoryAdd,
    memoryReplace,
    memoryWrite,
    shouldCleanupMemory,
    parseCronExpression,
    nextCronOccurrence,
    parseOneOffRunAt,
    sanitizeCronJob,
    sanitizeCronJobs,
    selectCronSessionsToPrune,
    formatCronJob,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  if (root && typeof root === 'object') {
    root.ISOCHAT_AGENT = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : window);
