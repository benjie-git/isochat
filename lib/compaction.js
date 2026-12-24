/*
 * Pure compaction helpers shared between the renderer (classic script) and
 * Node tests (CommonJS).
 */
(function (root) {
  'use strict';

  const CONTEXT_CHECKIN_RATIO = 0.8;
  const CONTEXT_REQUIRE_COMPACTION_RATIO = 1.25;
  const COMPACTION_SUMMARY_START = '<<<ISOCHAT_COMPACTION_SUMMARY_START>>>';
  const COMPACTION_SUMMARY_END = '<<<ISOCHAT_COMPACTION_SUMMARY_END>>>';

  const COMPACTION_PRINCIPLES = [
    'Compression is crystallization, not cleanup: your summary becomes the authoritative record of the compressed turns.',
    'Preserve the user’s goals, intent, constraints, preferences, and acceptance criteria (quote short user messages when exact wording matters), decisions and rationale, important facts, file paths, code changes and signatures, tool calls and their outcomes, errors and resolutions, open tasks, and unresolved questions.',
    'Strip noise: failed attempts, verbose tool output, repetition, and dead ends that no longer matter. Do not invent details, do not answer the conversation, and do not include meta commentary.',
    'If an earlier summary appears in the conversation or is supplied, merge it with the new turns into one unified summary without losing still-relevant details. Aim for a summary substantially shorter than the removed text (roughly 10–25% of its length).',
  ].join(' ');

  const SUMMARY_SYSTEM_PROMPT = [
    'You are compressing earlier conversation turns for another AI assistant that will continue the conversation.',
    'Write a dense, accurate summary in plain text or Markdown.',
    COMPACTION_PRINCIPLES,
  ].join(' ');

  function contextCheckinTokens(softMax) {
    return Math.max(1, Math.floor(Number(softMax || 0) * CONTEXT_CHECKIN_RATIO));
  }

  function contextRequireCompactionTokens(softMax, windowSize, reserve) {
    const soft = Math.max(1, Math.floor(Number(softMax || 0)));
    const maxSafe = Math.max(soft, Math.floor(Number(windowSize || 0) - Number(reserve || 0)));
    return Math.min(Math.ceil(soft * CONTEXT_REQUIRE_COMPACTION_RATIO), maxSafe);
  }

  function extractFirstJsonObject(text) {
    const str = String(text || '');
    const start = str.indexOf('{');
    if (start === -1) return null;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < str.length; i += 1) {
      const ch = str[i];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === '{') {
        depth += 1;
      } else if (ch === '}') {
        depth -= 1;
        if (depth === 0) return str.slice(start, i + 1);
      }
    }
    return null;
  }

  function parseBackgroundCompactionDecision(text, { finishReason = null } = {}) {
    const raw = String(text || '').trim();
    if (!raw) return null;
    const jsonSlice = extractFirstJsonObject(raw);
    if (!jsonSlice) return null;
    let parsed;
    try {
      parsed = JSON.parse(jsonSlice);
    } catch {
      return null;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    if (typeof parsed.compress !== 'boolean') return null;

    if (parsed.compress === false) {
      return {
        compress: false,
        throughMessage: null,
        summary: '',
        truncated: false,
      };
    }

    const throughRaw = parsed.through_message ?? parsed.throughMessage;
    const throughNumber = Number(throughRaw);
    const throughMessage = Number.isInteger(throughNumber) ? throughNumber : null;

    if (finishReason === 'length') {
      return {
        compress: true,
        throughMessage,
        summary: '',
        truncated: true,
      };
    }

    const lines = raw.replace(/\r\n/g, '\n').split('\n');
    let startLine = -1;
    let endLine = -1;
    for (let i = 0; i < lines.length; i += 1) {
      const trimmed = lines[i].trim();
      if (startLine === -1) {
        if (trimmed === COMPACTION_SUMMARY_START) startLine = i;
      } else if (trimmed === COMPACTION_SUMMARY_END) {
        endLine = i;
        break;
      }
    }

    if (startLine === -1 || endLine === -1 || endLine <= startLine + 1) {
      return {
        compress: true,
        throughMessage,
        summary: '',
        truncated: startLine !== -1 && endLine === -1,
      };
    }

    const summary = lines.slice(startLine + 1, endLine).join('\n').trim();
    return {
      compress: true,
      throughMessage,
      summary,
      truncated: false,
    };
  }

  function isCompactionRangeFresh(messages, range) {
    if (!Array.isArray(messages) || !range || typeof range !== 'object') return false;
    if (!Number.isInteger(range.start) || !Number.isInteger(range.end)) return false;
    if (range.start < 0 || range.end <= range.start || range.end > messages.length) return false;
    if (range.startMessageId && (!messages[range.start] || messages[range.start].id !== range.startMessageId)) {
      return false;
    }
    if (!messages[range.end - 1] || messages[range.end - 1].id !== range.throughMessageId) return false;
    const protectedIndex = messages.findIndex((msg) => msg && msg.id === range.protectedStartId);
    if (protectedIndex < range.end) return false;
    return true;
  }

  function resolveSelectedCompactionRange(messages, range, throughMessage) {
    if (!isCompactionRangeFresh(messages, range)) return null;
    if (!Number.isInteger(throughMessage)) return null;
    const throughIndex = throughMessage - 1;
    if (throughIndex < range.start || throughIndex >= range.end || throughIndex >= messages.length) return null;
    const target = messages[throughIndex];
    if (!target || typeof target.id !== 'string') return null;
    return {
      ...range,
      end: throughIndex + 1,
      throughMessageId: target.id,
    };
  }

  function buildBackgroundCompactionCheckinPrompt({
    tokens,
    softMax,
    checkinAt,
    requireAt,
    required,
    range,
    messageLines,
    upcomingUserLine = '',
  }) {
    const pct = softMax > 0 ? Math.round((tokens / softMax) * 100) : 0;
    const lines = [
      '<compaction_check_in>',
      'You are a background compaction session for isochat. The main assistant is unaware of this check-in and will not see it. Decide whether older conversation context should be compressed now, and how much.',
      `Estimated context use: ${tokens} tokens (${pct}% of the ${softMax}-token soft max; check-in starts at ${checkinAt} tokens; compaction is required at ${requireAt} tokens).`,
    ];
    if (required) {
      lines.push(`Compaction is REQUIRED now (${requireAt}+ tokens). You MUST set "compress": true and compress enough older messages to bring context back below the soft max.`);
    } else {
      lines.push('You are at or above the 80% check-in threshold. Compress when older work is concluded, implementation is finished and verified, exploration is exhausted, or older turns are no longer needed verbatim. Do not compress if the raw context is still needed for edits or precise references, work is in progress, or exact errors, code, or file contents are needed imminently. If compression is not needed now, decline; you will be checked again next turn.');
    }
    if (upcomingUserLine) {
      lines.push('Upcoming user message (no response yet; protected and NOT eligible for compression — use it only to judge whether earlier turns are finished and ready to compact, and do not include it in the summary):');
      lines.push(upcomingUserLine);
    }
    lines.push('Uncompressed older messages eligible for compression (the most recent turn is always protected):');
    for (const line of messageLines || []) {
      if (line) lines.push(line);
    }
    lines.push(`Valid through_message values: ${range.start + 1} through ${range.end} (oldest to newest).`);
    lines.push('Prefer leaving the last 2 turns uncompacted so recent context stays visible, unless you really think the second-to-last turn should be compacted (for example, if it is very long).');
    lines.push(`When compressing, choose through_message as the last message to fold into the summary (every uncompressed message up to and including it is replaced; newer messages stay untouched). ${COMPACTION_PRINCIPLES}`);
    lines.push('Do not call tools. Do not mention this check-in or internal mechanics.');
    lines.push('Output format:');
    lines.push('Line 1: a compact JSON object with no markdown fence and NO summary field.');
    lines.push('If compressing, immediately follow with the summary delimited by exact marker lines:');
    lines.push('{"compress": true, "through_message": <integer>}');
    lines.push(COMPACTION_SUMMARY_START);
    lines.push('<raw Markdown summary>');
    lines.push(COMPACTION_SUMMARY_END);
    lines.push('If declining (only when not required), output only:');
    lines.push('{"compress": false}');
    lines.push('</compaction_check_in>');
    return lines.join('\n');
  }

  const api = {
    CONTEXT_CHECKIN_RATIO,
    CONTEXT_REQUIRE_COMPACTION_RATIO,
    COMPACTION_SUMMARY_START,
    COMPACTION_SUMMARY_END,
    COMPACTION_PRINCIPLES,
    SUMMARY_SYSTEM_PROMPT,
    contextCheckinTokens,
    contextRequireCompactionTokens,
    extractFirstJsonObject,
    parseBackgroundCompactionDecision,
    isCompactionRangeFresh,
    resolveSelectedCompactionRange,
    buildBackgroundCompactionCheckinPrompt,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  if (root && typeof root === 'object') {
    root.ISOCHAT_COMPACTION = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : window);
