/*
 * Pure text, attachment, message, turn, and chat sanitization helpers shared
 * between the renderer (classic script) and Node tests (CommonJS).
 */
(function (root) {
  'use strict';

  function uid(prefix = 'id') {
    return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 9)}`;
  }

  function escapeHtml(value) {
    return String(value).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  }

  function clampText(value, max) {
    const text = String(value || '').replace(/\s+/g, ' ').trim();
    if (text.length <= max) return text;
    return `${text.slice(0, max - 1).trimEnd()}…`;
  }

  function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10240 ? 1 : 0)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  const SAFE_IMAGE_DATA_URL_RE = /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/;
  const MAX_STORED_IMAGE_DATA_URL = 14 * 1024 * 1024;

  function isSafeImageDataUrl(value) {
    return typeof value === 'string' && value.length <= MAX_STORED_IMAGE_DATA_URL && SAFE_IMAGE_DATA_URL_RE.test(value);
  }

  function imageMimeFromDataUrl(value) {
    const match = typeof value === 'string' ? value.match(/^data:(image\/(?:png|jpeg|webp|gif));base64,/) : null;
    return match ? match[1] : '';
  }

  function attachmentImageList(att) {
    if (!att || att.kind !== 'image') return [];
    const rawImages = Array.isArray(att.images)
      ? att.images
      : isSafeImageDataUrl(att.dataUrl)
        ? [{ page: 1, dataUrl: att.dataUrl }]
        : [];
    const images = [];
    for (let i = 0; i < rawImages.length; i += 1) {
      const image = rawImages[i];
      if (!image || typeof image !== 'object' || !isSafeImageDataUrl(image.dataUrl)) continue;
      images.push({
        page: Math.max(1, Number(image.page) || i + 1),
        mime: imageMimeFromDataUrl(image.dataUrl),
        dataUrl: image.dataUrl,
      });
    }
    return images;
  }

  function sanitizeImageAttachment(raw) {
    if (!raw || typeof raw !== 'object' || raw.kind !== 'image') return null;
    const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.slice(0, 200) : 'image';
    if (raw.format === 'pdf' || Array.isArray(raw.images)) {
      const images = attachmentImageList(raw).slice(0, 20);
      if (!images.length) return null;
      const pages = Math.max(images.length, Number(raw.pages) || images.length);
      return {
        id: typeof raw.id === 'string' ? raw.id.slice(0, 160) : undefined,
        kind: 'image',
        format: 'pdf',
        name,
        mime: 'application/pdf',
        size: Number(raw.size) || 0,
        pages,
        renderedPages: images.length,
        truncated: Boolean(raw.truncated) || images.length < pages,
        images,
      };
    }
    if (!isSafeImageDataUrl(raw.dataUrl)) return null;
    return {
      id: typeof raw.id === 'string' ? raw.id.slice(0, 160) : undefined,
      kind: 'image',
      name,
      mime: imageMimeFromDataUrl(raw.dataUrl),
      size: Number(raw.size) || 0,
      dataUrl: raw.dataUrl,
    };
  }

  function sanitizeAttachments(raw) {
    if (!Array.isArray(raw)) return [];
    const out = [];
    for (const item of raw.slice(0, 20)) {
      if (!item || typeof item !== 'object') continue;
      if (item.kind === 'image') {
        const att = sanitizeImageAttachment(item);
        if (att) {
          if (!att.id) delete att.id;
          out.push(att);
        }
      } else if (item.kind === 'text' && typeof item.text === 'string' && item.text.length) {
        const att = {
          kind: 'text',
          name: typeof item.name === 'string' && item.name.trim() ? item.name.slice(0, 200) : 'file',
          text: item.text.slice(0, 400000),
          size: Number(item.size) || 0,
        };
        if (typeof item.id === 'string') att.id = item.id.slice(0, 160);
        if (item.format === 'pdf') att.format = 'pdf';
        if (typeof item.mime === 'string') att.mime = item.mime.slice(0, 100);
        if (Number(item.pages)) att.pages = Math.max(1, Number(item.pages));
        if (Number(item.extractedPages)) att.extractedPages = Math.max(0, Number(item.extractedPages));
        if (item.truncated === true) att.truncated = true;
        out.push(att);
      }
    }
    return out;
  }

  function hasAttachmentPayload(att) {
    if (!att || typeof att !== 'object') return false;
    if (att.kind === 'image') return attachmentImageList(att).length > 0;
    if (att.kind === 'text') return typeof att.text === 'string' && att.text.length > 0;
    return false;
  }

  function sanitizeToolCalls(raw) {
    if (!Array.isArray(raw)) return null;
    const calls = [];
    for (const item of raw.slice(0, 100)) {
      if (!item || typeof item !== 'object') continue;
      const name = typeof item.name === 'string' ? item.name.slice(0, 100) : '';
      if (!name) continue;
      let args = '';
      if (typeof item.arguments === 'string') args = item.arguments;
      else {
        try {
          args = JSON.stringify(item.arguments ?? {});
        } catch {
          args = '';
        }
      }
      const wasRunning = item.status === 'running';
      const isError = Boolean(item.isError) || wasRunning || item.status === 'error';
      let result = typeof item.result === 'string' ? item.result : '';
      if (wasRunning && !result) result = 'Interrupted when isochat closed.';
      const call = {
        id: typeof item.id === 'string' ? item.id.slice(0, 160) : '',
        name,
        arguments: args.slice(0, 20000),
        result: result.slice(0, 200000),
        status: isError ? 'error' : 'done',
        isError,
      };
      if (typeof item.displayTitle === 'string' && item.displayTitle.trim()) {
        call.displayTitle = item.displayTitle.trim().slice(0, 200);
      }
      if (Number.isFinite(item.reasoningAt) && item.reasoningAt >= 0) {
        call.reasoningAt = Math.min(100000000, Math.floor(item.reasoningAt));
      }
      if (typeof item.beforeText === 'string' && item.beforeText.trim()) {
        call.beforeText = item.beforeText.slice(0, 200000);
      }
      const attachments = sanitizeAttachments(item.attachments);
      if (attachments.length) call.attachments = attachments;
      calls.push(call);
    }
    return calls.length ? calls : null;
  }

  function sanitizeTurnUserContent(rawContent) {
    if (typeof rawContent === 'string') return rawContent.slice(0, 400000);
    if (!Array.isArray(rawContent)) return null;
    const parts = [];
    let imageCount = 0;
    for (const part of rawContent.slice(0, 32)) {
      if (!part || typeof part !== 'object') continue;
      if (part.type === 'text' && typeof part.text === 'string') {
        parts.push({ type: 'text', text: part.text.slice(0, 300000) });
      } else if (part.type === 'image_url' && part.image_url && isSafeImageDataUrl(part.image_url.url)) {
        parts.push({ type: 'image_url', image_url: { url: part.image_url.url } });
        imageCount += 1;
      }
    }
    if (!parts.length) return null;
    if (!imageCount) return parts.filter((part) => part.type === 'text').map((part) => part.text).join('\n');
    return parts;
  }

  function sanitizeTurns(raw) {
    if (!Array.isArray(raw)) return [];
    const turns = [];
    for (const item of raw.slice(0, 200)) {
      if (!item || typeof item !== 'object') continue;
      if (item.role === 'assistant') {
        const turn = {
          role: 'assistant',
          content: typeof item.content === 'string' ? item.content : '',
        };
        if (typeof item.reasoning_content === 'string' && item.reasoning_content) {
          turn.reasoning_content = item.reasoning_content.slice(0, 1000000);
        }
        if (Array.isArray(item.tool_calls) && item.tool_calls.length) {
          const calls = [];
          for (const call of item.tool_calls.slice(0, 50)) {
            if (!call || typeof call !== 'object') continue;
            const fn = call.function && typeof call.function === 'object' ? call.function : {};
            const name = typeof fn.name === 'string' ? fn.name.slice(0, 100) : '';
            if (!name) continue;
            calls.push({
              id: typeof call.id === 'string' && call.id ? call.id.slice(0, 160) : uid('call'),
              type: 'function',
              function: {
                name,
                arguments: typeof fn.arguments === 'string' ? fn.arguments.slice(0, 3000000) : JSON.stringify(fn.arguments ?? {}).slice(0, 3000000),
              },
            });
          }
          if (calls.length) turn.tool_calls = calls;
        }
        if (turn.content || turn.tool_calls) turns.push(turn);
      } else if (item.role === 'tool') {
        const id = typeof item.tool_call_id === 'string' ? item.tool_call_id.slice(0, 160) : '';
        if (!id) continue;
        turns.push({
          role: 'tool',
          tool_call_id: id,
          content: typeof item.content === 'string' ? item.content.slice(0, 200000) : '',
        });
      } else if (item.role === 'user') {
        const content = sanitizeTurnUserContent(item.content);
        if (content === null || content === '' || (Array.isArray(content) && !content.length)) continue;
        turns.push({ role: 'user', content });
      }
    }
    return repairTurnHistory(turns);
  }

  // Guarantee every assistant tool_calls message is followed by a matching
  // tool message for each call, so a reply interrupted mid-tool does not
  // leave future requests with an invalid history.
  function repairTurnHistory(turns) {
    const out = [];
    let pending = null;
    const flushMissing = () => {
      if (!pending) return;
      for (const id of pending) {
        out.push({ role: 'tool', tool_call_id: id, content: 'Error: Tool execution was interrupted when isochat closed.' });
      }
      pending = null;
    };
    for (const turn of turns) {
      if (turn.role === 'assistant') {
        flushMissing();
        out.push(turn);
        if (Array.isArray(turn.tool_calls) && turn.tool_calls.length) {
          pending = turn.tool_calls.map((call) => call.id);
          if (!pending.length) pending = null;
        }
      } else if (turn.role === 'tool') {
        if (!pending || !pending.includes(turn.tool_call_id)) continue;
        pending = pending.filter((id) => id !== turn.tool_call_id);
        out.push(turn);
        if (!pending.length) pending = null;
      } else if (turn.role === 'user') {
        flushMissing();
        out.push(turn);
      }
    }
    flushMissing();
    return out;
  }

  function sanitizeMessage(m, now) {
    const msg = {
      id: typeof m.id === 'string' ? m.id : uid('m'),
      role: m.role,
      content: typeof m.content === 'string' ? m.content : '',
      createdAt: Number(m.createdAt) || now,
    };
    if (typeof m.reasoning === 'string' && m.reasoning) msg.reasoning = m.reasoning;
    if (typeof m.model === 'string' && m.model) msg.model = m.model;
    if (typeof m.finishReason === 'string' && m.finishReason) msg.finishReason = m.finishReason;
    if (Array.isArray(m.attachments) && m.attachments.length) {
      const attachments = sanitizeAttachments(m.attachments);
      if (attachments.length) msg.attachments = attachments;
    }
    if (Array.isArray(m.toolCalls)) {
      const calls = sanitizeToolCalls(m.toolCalls);
      if (calls) msg.toolCalls = calls;
    }
    if (Array.isArray(m.turns)) {
      const turns = sanitizeTurns(m.turns);
      if (turns.length) msg.turns = turns;
    }
    if (Array.isArray(m.partialToolCalls)) {
      const partial = m.partialToolCalls
        .filter((call) => call && typeof call === 'object')
        .slice(0, 32)
        .map((call) => {
          const partial = {
            name: typeof call.name === 'string' ? call.name.slice(0, 200) : '',
            arguments: typeof call.arguments === 'string' ? call.arguments.slice(0, 500000) : '',
          };
          if (typeof call.displayTitle === 'string' && call.displayTitle.trim()) {
            partial.displayTitle = call.displayTitle.trim().slice(0, 200);
          }
          return partial;
        })
        .filter((call) => call.name || call.arguments);
      if (partial.length) msg.partialToolCalls = partial;
    }
    if (m.usage && typeof m.usage === 'object') {
      const promptTokens = Number(m.usage.prompt_tokens);
      const completionTokens = Number(m.usage.completion_tokens);
      const totalTokens = Number(m.usage.total_tokens);
      if ([promptTokens, completionTokens, totalTokens].some((n) => Number.isFinite(n) && n >= 0)) {
        msg.usage = {};
        if (Number.isFinite(promptTokens) && promptTokens >= 0) msg.usage.prompt_tokens = Math.floor(promptTokens);
        if (Number.isFinite(completionTokens) && completionTokens >= 0) msg.usage.completion_tokens = Math.floor(completionTokens);
        if (Number.isFinite(totalTokens) && totalTokens >= 0) msg.usage.total_tokens = Math.floor(totalTokens);
      }
    }
    if (m.toolLimit === true) msg.toolLimit = true;
    if (m.status === 'streaming') {
      if (msg.content || msg.reasoning || (msg.toolCalls && msg.toolCalls.length)) {
        msg.status = 'stopped';
      } else {
        msg.status = 'error';
        msg.error = { message: 'This response was interrupted when isochat closed.', status: 0, code: '', requestId: '' };
      }
    } else if (m.status === 'stopped') {
      msg.status = 'stopped';
    } else if (m.status === 'error' && m.error && typeof m.error === 'object') {
      msg.status = 'error';
      msg.error = {
        message: String(m.error.message || 'The request failed.'),
        status: Number(m.error.status) || 0,
        code: String(m.error.code || ''),
        requestId: String(m.error.requestId || ''),
      };
    } else {
      msg.status = 'done';
    }
    return msg;
  }

  function sanitizeMessageList(raw, now) {
    if (!Array.isArray(raw)) return [];
    return raw
      .filter((m) => m && typeof m === 'object' && (m.role === 'user' || m.role === 'assistant'))
      .map((m) => sanitizeMessage(m, now));
  }

  function sanitizeChat(raw) {
    if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string') return null;
    const now = Date.now();
    const messages = sanitizeMessageList(raw.messages, now);
    const rewindUndo = [];
    if (Array.isArray(raw.rewindUndo)) {
      for (const entry of raw.rewindUndo.slice(-100)) {
        if (!entry || typeof entry !== 'object' || !Array.isArray(entry.messages)) continue;
        const removed = sanitizeMessageList(entry.messages, now);
        if (removed.length) rewindUndo.push({ messages: removed });
      }
    }
    let compaction = null;
    if (raw.compaction && typeof raw.compaction === 'object'
      && typeof raw.compaction.summary === 'string' && raw.compaction.summary.trim()
      && typeof raw.compaction.throughMessageId === 'string'
      && messages.some((msg) => msg.id === raw.compaction.throughMessageId)) {
      compaction = {
        summary: raw.compaction.summary.slice(0, 400000),
        throughMessageId: raw.compaction.throughMessageId.slice(0, 160),
        createdAt: Number(raw.compaction.createdAt) || now,
        model: typeof raw.compaction.model === 'string' ? raw.compaction.model.slice(0, 120) : '',
      };
      if (Number(raw.compaction.messageCount) > 0) compaction.messageCount = Math.floor(Number(raw.compaction.messageCount));
      if (typeof raw.compaction.previousThroughMessageId === 'string'
        && raw.compaction.previousThroughMessageId
        && messages.some((msg) => msg.id === raw.compaction.previousThroughMessageId)) {
        compaction.previousThroughMessageId = raw.compaction.previousThroughMessageId.slice(0, 160);
      }
    }
    const isCron = raw.kind === 'cron';
    const appliedSkillIds = [];
    const seenSkillIds = new Set();
    const addAppliedSkillId = (value) => {
      if (typeof value !== 'string') return;
      const trimmed = value.trim().slice(0, 160);
      if (!trimmed || seenSkillIds.has(trimmed) || appliedSkillIds.length >= 32) return;
      seenSkillIds.add(trimmed);
      appliedSkillIds.push(trimmed);
    };
    if (Array.isArray(raw.appliedSkillIds)) {
      for (const item of raw.appliedSkillIds) addAppliedSkillId(item);
    }
    if (typeof raw.skillId === 'string') addAppliedSkillId(raw.skillId);
    return {
      id: raw.id,
      title: typeof raw.title === 'string' && raw.title.trim() ? raw.title : 'Untitled chat',
      createdAt: Number(raw.createdAt) || now,
      updatedAt: Number(raw.updatedAt) || Number(raw.createdAt) || now,
      draft: typeof raw.draft === 'string' ? raw.draft : '',
      ...(appliedSkillIds.length ? { appliedSkillIds } : {}),
      ...(typeof raw.personaId === 'string' && raw.personaId.trim() ? { personaId: raw.personaId.trim().slice(0, 160) } : {}),
      ...(typeof raw.memoryExcerpt === 'string' ? { memoryExcerpt: raw.memoryExcerpt.slice(0, 4000) } : {}),
      ...(isCron ? {
        kind: 'cron',
        ...(typeof raw.cronJobId === 'string' && raw.cronJobId.trim() ? { cronJobId: raw.cronJobId.trim().slice(0, 160) } : {}),
        ...(typeof raw.cronJobName === 'string' && raw.cronJobName.trim() ? { cronJobName: raw.cronJobName.trim().slice(0, 160) } : {}),
        ...(typeof raw.cronRunId === 'string' && raw.cronRunId.trim() ? { cronRunId: raw.cronRunId.trim().slice(0, 160) } : {}),
      } : {}),
      messages,
      ...(compaction ? { compaction } : {}),
      ...(rewindUndo.length ? { rewindUndo } : {}),
    };
  }


  const api = {
    uid,
    escapeHtml,
    clampText,
    formatBytes,
    SAFE_IMAGE_DATA_URL_RE,
    MAX_STORED_IMAGE_DATA_URL,
    isSafeImageDataUrl,
    imageMimeFromDataUrl,
    attachmentImageList,
    sanitizeImageAttachment,
    sanitizeAttachments,
    hasAttachmentPayload,
    sanitizeToolCalls,
    sanitizeTurnUserContent,
    sanitizeTurns,
    repairTurnHistory,
    sanitizeMessage,
    sanitizeMessageList,
    sanitizeChat,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  if (root && typeof root === 'object') {
    root.ISOCHAT_SANITIZE = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : window);
