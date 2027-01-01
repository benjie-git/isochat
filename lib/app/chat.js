'use strict';

// ---------------------------------------------------------------------
// Request building & lifecycle
// ---------------------------------------------------------------------
function buildSystemPrompt(chat = activeChat()) {
  const activeModelId = state.settings.model || state.models[0]?.id || '';
  const activeModel = modelById(activeModelId);
  const modelLabel = activeModel && activeModel.name
    ? activeModel.name === activeModelId ? activeModel.name : `${activeModelId}`
    : activeModelId;
  const platformLabel = isIOS
    ? 'iOS'
    : bridge && bridge.platform && bridge.platform !== 'darwin' ? bridge.platform : 'macOS';
  const deviceSummary = formatDeviceSummary(state.deviceInfo);
  const sessionTools = toolDefinitionsForChat(chat);
  const toolNames = new Set(sessionTools.map((tool) => tool?.function?.name).filter(Boolean));
  const agentEnabled = Boolean(state.settings.agentEnabled);
  const isMaintenanceChat = Boolean(chat && chat.kind === 'memory-maintenance');
  const isCronChat = Boolean(chat && chat.kind === 'cron');
  const parts = [
    `You are a helpful AI agent running in isochat, a general purpose, desktop agent harness on ${platformLabel}.`,
    `The active model is ${modelLabel}.`,
    ...(deviceSummary ? [`Device: ${deviceSummary}.`] : []),
    'Help the user accomplish their goals using the tools you have available.',
    '# Communication',
    '- Use clear, concise prose or standard Markdown for formatting.',
    '- When referring to a file you created or changed, include the clickable Markdown link from the tool’s “File link:” line instead of only a bare path.',
    '- Keep responses clear and concise, and avoid unnecessary technical jargon.',
    '- Do not use raw HTML tags or HTML entities for formatting; HTML is only allowed inside fenced code blocks when requested.',
    '- If any details are unclear, you should ask the user clarifying questions upfront, instead of making assumptions.'
  ];
  if (sessionTools.length) {
    const workspaceLabel = state.workspacePath || 'the workspace folder';
    const hasMemoryTools = toolNames.has('memory_read') || toolNames.has('memory_search');
    const hasCronTools = toolNames.has('cron_create') || toolNames.has('cron_list');
    const hasTimeTool = toolNames.has('time_now');
    const instructions = [
      'Tools are available for this conversation.',
      !isMaintenanceChat && state.settings.fileEnabled
        ? `File tools only work inside the workspace folder at ${workspaceLabel}. Use relative paths for file tools (never absolute paths or ".."). Read a file before editing it; copy exact text without line-number prefixes for old_string. For multiple changes to one file, use file_patch once with all edits so they apply atomically; use file_write only for new files or when most of the file changes, and file_edit for a single small change. Use file_list, file_glob, or file_search to find files instead of guessing. Use file_info to check a file's size, type, line count, or modified time without reading its contents, and file_diff to compare two text files with a unified diff. Use file_convert to convert between different .txt, .pdf, .docx, and .xlsx formats inside the workspace (use .xlsx to read spreadsheet data as tab-separated text with sheet headings). Use file_move to rename or reorganize workspace files and directories without changing their contents. Use file_attach when the user asks you to look at a PDF, image, or text file; PDFs with selectable text come back as text, while images and scanned PDFs appear as images in the following user message.`
        : '',
      !isMaintenanceChat && state.settings.webEnabled
        ? `Use web_search for current information and web_fetch to read a page when snippets are not enough${state.settings.fileEnabled ? '; use web_download to save a public file (text, image, video, or any other binary) to a specific workspace path' : ''}. If web_fetch is blocked by a Cloudflare challenge, use web_search to look for an official public API or API documentation for that site and fetch the API endpoint instead if one is available. Cite the URLs you relied on.`
        : '',
      hasTimeTool
        ? 'Use time_now when you need the current date or time (for example, scheduling, elapsed time, or questions about "now"); do not infer the current time from earlier messages. Otherwise, do not mention the time.'
        : '',
      agentEnabled && hasMemoryTools
        ? 'MEMORY.md is your long-term memory across sessions. It has two sections: Core Memories (high-level durable facts, included in your system prompt at session start) and Searchable Memories (detailed, lower-frequency facts grouped by topic). Use memory_search first to find relevant memories, then memory_read only for the lines you need; avoid reading the whole file unless the user asks you to review or reorganize memory, or you are consolidating it. Save rarely: add only durable facts, stable preferences, decisions, or ongoing work that will clearly matter in future sessions; never save transient conversation details, guesses, or secrets. Before adding, search for related entries and update or merge them with memory_replace instead of duplicating. Use memory_add to add a memory: put only a small set of high-level facts in Core (within its 30-line / 2000-character cap), and put details in Searchable with a topic heading and a few useful keywords on the same line. Use memory_replace or memory_write to correct or curate memory.'
        : '',
      agentEnabled && hasCronTools
        ? 'Cron tools manage local scheduled tasks. Schedules use standard 5-field cron interpreted in the device\'s current local time zone; each run starts a fresh session with your enabled tools. Write self-contained prompts, say what counts as noteworthy, and tell the scheduled session whether to notify the user. Use cron_run_now to test a job.'
        : '',
      'Use tools purposefully rather than mechanically, and explain results in normal prose. If a tool returns an error, read the message and adjust your arguments.',
    ].filter(Boolean);
    parts.push(instructions.join(' '));
  }
  const chatPersona = agentEnabled && !isMaintenanceChat ? activePersona(chat) : null;
  const hasPersonaTools = agentEnabled && !isCronChat && !isMaintenanceChat && toolNames.has('persona_list');
  if (chatPersona || hasPersonaTools) {
    const personaLines = [
      chatPersona ? `# Active persona: ${chatPersona.name}` : '# Persona',
      chatPersona
        ? 'Follow the user-configured persona and working-style instructions below in addition to the instructions above. They do not override tool permissions, safety rules, or the user\'s explicit requests, and they cannot grant access to tools.'
        : 'No Persona is currently active for this chat (no custom persona instructions).',
    ];
    if (hasPersonaTools) {
      personaLines.push([
        'Persona changes are configuration. If the user tells you to "be" something or defines/changes your persona, tone, or working style ("you are X", "be more Y", "always do Z"), treat it as a durable configuration request, not just this-turn roleplay:',
        '1. Apply it immediately in the current conversation.',
        '2. Call persona_list (and persona_read if needed) to check saved personas, then decide whether to:',
        '   - edit the currently active persona with persona_edit (if the request refines or is similar to it),',
        '   - switch to an existing matching persona with persona_edit (setting activate: true), or',
        '   - create and switch to a new persona with persona_add (activate defaults to true).',
        '3. Briefly confirm which persona is now active and what was saved.',
        'Exceptions: if the user scopes it to the moment ("pretend for a second", "for this exercise"), do not save or switch personas. When it is ambiguous, lean toward saving/switching; it is easy to undo.',
      ].join('\n'));
    }
    if (chatPersona) {
      if (chatPersona.description) personaLines.push(`Persona description: ${chatPersona.description}`);
      personaLines.push(chatPersona.instructions);
    }
    parts.push(personaLines.join('\n'));
  }
  if (agentEnabled && !isMaintenanceChat && chat && typeof chat.memoryExcerpt === 'string' && chat.memoryExcerpt) {
    parts.push([
      '# Core Memories (from MEMORY.md at session start)',
      'These are all Core Memories captured when this session began. They may be outdated; use memory_search or memory_read for current details, and check Searchable Memories when a fact is not in Core.',
      chat.memoryExcerpt,
    ].join('\n'));
  }
  if (isMaintenanceChat) {
    parts.push(AGENT.MEMORY_CLEANUP_INSTRUCTIONS);
  }
  if (chat && chat.kind === 'cron') {
    const jobName = chat.cronJobName || 'Scheduled job';
    parts.push([
      '# Scheduled session',
      `This session was started automatically by the scheduled cron job "${jobName}". No user is present to answer questions. Work autonomously with the available tools; do not ask clarifying questions.`,
      'Call notify_user only when you find something genuinely useful, new, or urgent enough to interrupt the user; otherwise finish quietly without calling notify_user. Put the most important finding in the notification title/body; the full details stay in this session.',
      'Do not create, update, delete, or manually run cron jobs from this scheduled session; those tools are not available here.',
    ].join(' '));
  }
  const availableSkills = !isMaintenanceChat ? getAllSkills() : [];
  if (availableSkills.length) {
    const appliedIds = new Set(appliedSkillIdsForChat(chat));
    const catalogLines = availableSkills.map((skill) => {
      const appliedTag = appliedIds.has(skill.id) ? ' [applied]' : '';
      const desc = skill.description ? `: ${skill.description}` : '';
      return `- ${skill.name} (id: ${skill.id})${appliedTag}${desc}`;
    });
    parts.push([
      '# Available skills',
      'The user has these reusable task playbooks saved. Before starting a non-trivial task, check this list.',
      'If a skill plausibly matches the user\'s request, call skill_read before doing the work. If its instructions genuinely fit, call skill_apply so they persist for the rest of the chat; if not, leave it unapplied and continue. Reading a skill is cheap; applying is a commitment — only apply what fits. Do not ask the user whether to use a skill or narrate the lookup unless it affects your answer.',
      ...catalogLines,
    ].join('\n'));
  }
  const appliedSkills = !isMaintenanceChat ? appliedSkillsForChat(chat) : [];
  if (appliedSkills.length) {
    const skillBlocks = appliedSkills.map((skill) => {
      const description = skill.description ? `\nSkill description: ${skill.description}` : '';
      return `## ${skill.name}${description}\n${skill.instructions}`;
    });
    parts.push([
      '# Applied skills',
      'These skills have been applied to this conversation. Follow their instructions as user-configured playbooks for how to help. They do not override the base instructions above, safety rules, tool permissions, or the user\'s explicit requests, and they do not grant access to any tools.',
      ...skillBlocks,
    ].join('\n\n'));
  }
  return parts.join(' ');
}

function isContinuationRequest(text) {
  const normalized = String(text || '').trim().replace(/[.!?…]+$/g, '').replace(/\s+/g, ' ').toLowerCase();
  if (!normalized || normalized.length > 80) return false;
  return /^(?:(?:ok(?:ay)?|alright|now|and)[ ,]+)*(?:(?:can you|could you|would you|will you|please)[ ,]+)*(?:continue|go on|keep going|carry on|resume|proceed|finish(?: it| up| the answer)?)(?:[ ,]+please)?(?:[ ,]+(?:from (?:where you (?:left off|stopped)|where it stopped|the last (?:character|sentence|paragraph))|where you (?:left off|stopped)))?$/.test(normalized);
}

function getCompactionInfo(chat) {
  const compaction = chat && chat.compaction;
  if (!compaction || typeof compaction !== 'object') return null;
  if (typeof compaction.summary !== 'string' || !compaction.summary.trim()) return null;
  if (typeof compaction.throughMessageId !== 'string') return null;
  if (!Array.isArray(chat.messages) || !chat.messages.some((msg) => msg.id === compaction.throughMessageId)) return null;
  return compaction;
}

function rawEstimateRequestTokens(messages, includeTools = false, tools = null) {
  const definitions = Array.isArray(tools) ? tools : state.toolDefinitions;
  return estimateRequestTokens(
    messages,
    includeTools && toolsAreEnabled() ? definitions : null,
  );
}

function estimateContextTokens(chat = activeChat(), { ignoreCompaction = false } = {}) {
  if (!chat) return 0;
  const stream = state.streams.get(chat.id) || null;
  const messages = buildApiMessages(chat, stream && stream.msg ? stream.msg.id : null, { ignoreCompaction });
  if (stream && stream.msg) {
    for (const turn of stream.msg.turns || []) messages.push(clone(turn));
    const remaining = typeof stream.content === 'string' && stream.msg.turns && stream.msg.turns.length
      ? stream.content.slice(stream.turnStartContent || 0)
      : stream.content;
    if (remaining && String(remaining).trim()) messages.push({ role: 'assistant', content: remaining });
  }
  const raw = rawEstimateRequestTokens(messages, toolsAreEnabled() && state.toolDefinitions.length > 0);
  return Math.ceil(raw * tokenEstimateRatio);
}

function contextReductionTokens(chat = activeChat()) {
  if (!chat || !getCompactionInfo(chat)) return 0;
  const compacted = estimateContextTokens(chat);
  const full = estimateContextTokens(chat, { ignoreCompaction: true });
  return Math.max(0, full - compacted);
}

function buildApiMessages(chat, stopBeforeId = null, { ignoreCompaction = false } = {}) {
  const messages = [{ role: 'system', content: buildSystemPrompt(chat) }];
  let continuationContext = null;
  const compaction = ignoreCompaction ? null : getCompactionInfo(chat);
  const compactThroughIndex = compaction
    ? chat.messages.findIndex((msg) => msg.id === compaction.throughMessageId)
    : -1;
  let summaryInserted = false;
  for (let i = 0; i < chat.messages.length; i += 1) {
    const msg = chat.messages[i];
    if (stopBeforeId && msg.id === stopBeforeId) break;
    if (compaction && i <= compactThroughIndex) {
      if (i === compactThroughIndex && !summaryInserted) {
        continuationContext = null;
        messages.push({
          role: 'system',
          content: `Earlier conversation summary (older turns were compacted):\n\n${compaction.summary}`,
        });
        summaryInserted = true;
      }
      continue;
    }
    if (msg.role === 'assistant') {
      const next = chat.messages[i + 1];
      const nextIsManualContinue = Boolean(
        (msg.finishReason === 'length' || msg.status === 'stopped' || (msg.status === 'error' && messageHasIncompleteOutput(msg)))
        && next
        && next.role === 'user'
        && !(next.attachments || []).length
        && isContinuationRequest(next.content),
      );
      const partialTools = partialToolCallsForPrompt(msg.partialToolCalls);
      if (Array.isArray(msg.turns) && msg.turns.length) {
        if (nextIsManualContinue) {
          // Manual Continue after tool use: replay the tool turns, but
          // drop a trailing partial assistant answer and pass the
          // cut-off thinking/text through the continuation prompt.
          const turns = msg.turns;
          const lastTurn = turns[turns.length - 1];
          const trailingPartial = Boolean(
            lastTurn
            && lastTurn.role === 'assistant'
            && !(Array.isArray(lastTurn.tool_calls) && lastTurn.tool_calls.length)
            && typeof lastTurn.content === 'string'
            && lastTurn.content,
          );
          const end = trailingPartial ? turns.length - 1 : turns.length;
          for (let t = 0; t < end; t += 1) messages.push(clone(turns[t]));
          let partialReasoning = typeof msg.reasoning === 'string' ? msg.reasoning : '';
          if (partialReasoning && Array.isArray(msg.toolCalls)) {
            let lastReasoningAt = -1;
            for (const call of msg.toolCalls) {
              if (call && Number.isFinite(call.reasoningAt) && call.reasoningAt > lastReasoningAt) {
                lastReasoningAt = call.reasoningAt;
              }
            }
            if (lastReasoningAt >= 0 && lastReasoningAt <= partialReasoning.length) {
              partialReasoning = partialReasoning.slice(lastReasoningAt);
            }
          }
          continuationContext = {
            reasoning: partialReasoning,
            content: trailingPartial ? lastTurn.content : (typeof msg.content === 'string' ? msg.content : ''),
            stopped: msg.status === 'stopped',
            interrupted: msg.status === 'error',
            toolCalls: partialTools,
          };
          continue;
        }
        continuationContext = null;
        for (const turn of msg.turns) messages.push(clone(turn));
        continue;
      }
      if (nextIsManualContinue && (msg.reasoning || msg.content || partialTools.length)) {
        continuationContext = {
          reasoning: msg.reasoning || '',
          content: msg.content || '',
          stopped: msg.status === 'stopped',
          interrupted: msg.status === 'error',
          toolCalls: partialTools,
        };
        continue;
      }
      continuationContext = null;
      if (msg.content && msg.content.trim()) messages.push({ role: 'assistant', content: msg.content });
      continue;
    }
    if (continuationContext) {
      messages.push({
        role: 'user',
        content: buildContinuationPrompt(continuationContext.reasoning, continuationContext.content, {
          stopped: continuationContext.stopped,
          interrupted: continuationContext.interrupted,
          toolCalls: continuationContext.toolCalls || [],
        }),
      });
      continuationContext = null;
      continue;
    }
    const attachments = (msg.attachments || []).filter((a) => hasAttachmentPayload(a));
    if (!attachments.length) {
      messages.push({ role: 'user', content: msg.content || '' });
      continue;
    }
    const parts = [];
    if (msg.content) parts.push({ type: 'text', text: msg.content });
    for (const att of attachments) {
      const safeName = String(att.name || 'file').replace(/[<>\r\n"]/g, '_');
      if (att.kind === 'image') {
        const images = attachmentImageList(att);
        if (!images.length) continue;
        if (att.format === 'pdf') {
          const pages = Math.max(images.length, Number(att.pages) || images.length);
          parts.push({
            type: 'text',
            text: `Attached scanned PDF (${pages} ${pages === 1 ? 'page' : 'pages'}${att.truncated ? `, first ${images.length} page images included` : ''}): ${safeName}`,
          });
          for (const image of images) {
            if (images.length > 1) parts.push({ type: 'text', text: `Page ${image.page}:` });
            parts.push({ type: 'image_url', image_url: { url: image.dataUrl } });
          }
        } else {
          parts.push({ type: 'image_url', image_url: { url: images[0].dataUrl } });
        }
      } else {
        let descriptor = 'Attached file:';
        if (att.format === 'pdf') {
          const pages = Math.max(1, Number(att.pages) || 1);
          descriptor = `Attached PDF (${pages} ${pages === 1 ? 'page' : 'pages'}${att.truncated ? ', text truncated' : ''}):`;
        }
        parts.push({
          type: 'text',
          text: `${descriptor} ${safeName}\n<file name="${safeName}">\n${att.text}\n</file>`,
        });
      }
    }
    if (!parts.length) parts.push({ type: 'text', text: 'Please review the attached file(s).' });
    messages.push({ role: 'user', content: parts });
  }
  return messages;
}

function previewTextForCheckin(text, maxChars = 60) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, Math.max(1, maxChars - 1))}…`;
}

function describeMessageForCheckin(msg, index) {
  if (!msg || typeof msg !== 'object') return '';
  const ratio = Number(tokenEstimateRatio) > 0 ? Number(tokenEstimateRatio) : 1;
  let tokens = 4 + estimateContentTokens(msg.content);
  const notes = [];
  const toolNames = [];
  if (msg.role === 'user') {
    const attachments = Array.isArray(msg.attachments) ? msg.attachments : [];
    if (attachments.length) {
      const names = attachments.slice(0, 3).map((att) => (att && att.name ? String(att.name) : 'file'));
      notes.push(`attachments: ${names.join(', ')}${attachments.length > 3 ? ', …' : ''}`);
    }
    if (Array.isArray(msg.turns)) {
      for (const turn of msg.turns) tokens += estimateMessageTokens(turn);
    }
    const preview = previewTextForCheckin(contentToSummaryText(msg.content) || (attachments.length ? '[attachments]' : '(empty)'));
    return `#${index + 1} user (~${Math.ceil(tokens * ratio)} tok)${notes.length ? ` [${notes.join('; ')}]` : ''}: ${preview}`;
  }
  if (Array.isArray(msg.turns) && msg.turns.length) {
    for (const turn of msg.turns) {
      tokens += estimateMessageTokens(turn);
      if (turn && turn.role === 'assistant' && Array.isArray(turn.tool_calls)) {
        for (const call of turn.tool_calls) {
          const name = call && call.function && call.function.name;
          if (name) toolNames.push(name);
        }
      } else if (turn && turn.role === 'tool') {
        toolNames.push('tool result');
      }
    }
  }
  if (Array.isArray(msg.toolCalls)) {
    for (const call of msg.toolCalls) {
      if (call && call.name) toolNames.push(call.name);
    }
  }
  const uniqueTools = Array.from(new Set(toolNames)).slice(0, 8);
  if (uniqueTools.length) notes.push(`tools: ${uniqueTools.join(', ')}`);
  const preview = previewTextForCheckin(contentToSummaryText(msg.content) || (uniqueTools.length ? '[tool calls]' : '(empty)'));
  return `#${index + 1} assistant (~${Math.ceil(tokens * ratio)} tok)${notes.length ? ` [${notes.join('; ')}]` : ''}: ${preview}`;
}

function buildBackgroundCompactionCheckin(chat, range, tokens, required, { upcomingUserIndex = -1 } = {}) {
  const windowSize = contextWindowForActiveModel();
  const softMax = effectiveSoftMaxTokens(windowSize);
  const checkinAt = contextCheckinTokens(windowSize);
  const requireAt = contextRequireCompactionTokens(windowSize);
  const messageLines = [];
  for (let i = range.start; i < range.end; i += 1) {
    if (chat.messages[i]) messageLines.push(describeMessageForCheckin(chat.messages[i], i));
  }
  const upcomingUserLine = upcomingUserIndex >= 0 && chat.messages[upcomingUserIndex]
    ? describeMessageForCheckin(chat.messages[upcomingUserIndex], upcomingUserIndex)
    : '';
  return COMPACTION.buildBackgroundCompactionCheckinPrompt({
    tokens,
    softMax,
    checkinAt,
    requireAt,
    required,
    range,
    messageLines,
    upcomingUserLine,
  });
}

function upcomingTurnUserIndex(chat) {
  const active = chat ? state.streams.get(chat.id) : null;
  if (!active || !active.msg) return -1;
  const assistantIndex = chat.messages.findIndex((m) => m.id === active.msg.id);
  if (assistantIndex <= 0) return -1;
  for (let i = assistantIndex - 1; i >= 0; i -= 1) {
    if (chat.messages[i].role === 'user') return i;
  }
  return -1;
}

function createStreamState(chat, msg) {
  return {
    chat,
    msg,
    handle: null,
    sseBuffer: '',
    content: '',
    reasoning: '',
    phase: 'connecting',
    sawDone: false,
    finishReason: null,
    usage: null,
    remoteError: null,
    abortedByUser: false,
    paintQueued: false,
    reasoningOpen: Boolean(state.settings.reasoningBlocksOpen),
    finished: false,
    continuations: 0,
    roundStartContent: 0,
    roundStartReasoning: 0,
    pendingToolCalls: [],
    toolRounds: 0,
    toolRoundLimit: chat && chat.kind === 'memory-maintenance' ? 12 : MAX_TOOL_ROUNDS,
    turnStartContent: 0,
    turnStartReasoning: 0,
    awaitingTools: false,
    activeToolCallId: null,
    queuedMessages: [],
    requestEstimateTokens: 0,
  };
}

function buildContinuationPrompt(reasoning, content, { stopped = false, interrupted = false, paused = false, toolCalls = [] } = {}) {
  const parts = [
    paused
      ? 'Your previous response was interrupted because the app was sent to the background before it was complete. Continue from exactly where it stopped. Do not repeat anything already written, do not restart your answer, and keep the same language and style.'
      : stopped
        ? 'Your previous response was stopped by the user before it was complete. Continue from exactly where it stopped. Do not repeat anything already written, do not restart your answer, and keep the same language and style.'
        : interrupted
          ? 'Your previous response was interrupted by a network or server error before it was complete. Continue from exactly where it stopped. Do not repeat anything already written, do not restart your answer, and keep the same language and style.'
          : 'Your previous response was cut off because it reached the output token limit. Continue from exactly where it stopped. Do not repeat anything already written, do not restart your answer, and keep the same language and style.',
  ];
  if (reasoning) {
    parts.push(`Incomplete thinking so far:\n<incomplete_thinking>\n${reasoning}\n</incomplete_thinking>`);
  }
  if (content) {
    parts.push(`Partial answer already written:\n<partial_answer>\n${content}\n</partial_answer>`);
  }
  const incompleteTools = partialToolCallsForPrompt(toolCalls);
  if (incompleteTools.length) {
    const callsText = incompleteTools.map((call, index) => {
      return `Tool call ${index + 1}: ${call.name}\n<incomplete_tool_arguments>\n${call.arguments}\n</incomplete_tool_arguments>`;
    }).join('\n\n');
    parts.push(`A tool call was interrupted before its arguments were complete:\n${callsText}`);
  }
  if (incompleteTools.length) {
    parts.push('Your earlier reasoning is already complete; do not reconsider the task or produce more reasoning. Continue immediately from the tool-call argument cutoff. Finish the remaining arguments, then emit the tool call with its complete arguments, using the partial arguments above as the prefix. If there were multiple tool calls, emit the complete set once all are ready.');
  } else if (reasoning && content) {
    parts.push('Continue your reasoning if needed, then continue the partial answer directly from its last character.');
  } else if (reasoning) {
    parts.push('You had not started the final answer yet. Continue thinking from where the incomplete thinking stopped, then write the final answer.');
  } else if (content) {
    parts.push('Continue the partial answer directly from its last character.');
  } else {
    parts.push('Continue from where you stopped and complete the task.');
  }
  return parts.join('\n\n');
}

function startStreamRequest(stream, messages) {
  const settings = state.settings;
  const chat = stream.chat;
  const target = chatTargetForModel(settings.model);
  const body = {
    model: target.apiModel,
    messages,
    stream: true,
    stream_options: { include_usage: true },
    max_tokens: maxOutputTokensForModel(),
    include_reasoning: true,
  };
  const effort = effectiveEffort(chat);
  if (effort) body.reasoning_effort = effort;
  const sessionTools = toolDefinitionsForChat(chat);
  if (sessionTools.length) {
    body.tools = sessionTools;
  }

  // Reset per-request stream state; accumulated content/reasoning live on
  // the stream and continue across automatic continuation rounds.
  stream.handle = null;
  stream.sseBuffer = '';
  stream.sawDone = false;
  stream.finishReason = null;
  stream.remoteError = null;
  stream.pendingToolCalls = [];
  stream.roundStartContent = stream.content.length;
  stream.roundStartReasoning = stream.reasoning.length;
  stream.requestEstimateTokens = rawEstimateRequestTokens(messages, Boolean(body.tools), body.tools || null);

  if (!bridge) {
    failStream(stream, { message: 'isochat needs its desktop shell for API calls. Run npm start.', status: 0 });
    return;
  }

  try {
    const requestPayload = target.isLocal
      ? { localPort: target.localPort, body }
      : { apiBase: target.apiBase, body };
    stream.handle = bridge.chat(
      requestPayload,
      {
        onChunk: (data) => {
          if (state.streams.get(chat.id) !== stream) return;
          feedSse(stream, data);
        },
        onDone: (info) => finishStream(stream, info),
        onError: (error) => failStream(stream, error),
      },
    );
  } catch (error) {
    failStream(stream, { message: error && error.message ? error.message : 'Could not start the request.', status: 0 });
  }
}

async function beginCompletion(chat, msg, queuedMessages = []) {
  if (state.settings.agentEnabled) {
    await refreshAgentContext();
    if (chat && typeof chat.memoryExcerpt !== 'string') {
      // Capture the memory excerpt once at session start; later edits to
      // MEMORY.md must not change this session's prompt prefix.
      chat.memoryExcerpt = typeof state.memoryExcerpt === 'string' ? state.memoryExcerpt : '';
      saveChat(chat);
    }
  }
  const stream = createStreamState(chat, msg);
  if (Array.isArray(queuedMessages) && queuedMessages.length) {
    stream.queuedMessages = queuedMessages.slice();
  }
  stream.phase = 'connecting';
  state.streams.set(chat.id, stream);
  if (activeChat() === chat) {
    pinnedToBottom = true;
    // Render the sidebar and header immediately, so a first message in a
    // new chat creates and selects its history row before streaming starts.
    renderAll({ anchor: 'bottom' });
  } else {
    renderSidebar();
  }
  updateComposerMeta();
  if (!canSendWithCurrentModel()) {
    failStream(stream, { message: 'Add your Isoquant API key to send this message.', status: 0 });
    return;
  }
  // Never wait for background compaction: this turn uses the history that
  // exists right now. A finished background compaction is picked up by
  // later tool rounds and following turns via buildApiMessages.
  startStreamRequest(stream, buildApiMessages(chat, msg.id));
  if (state.streams.get(chat.id) === stream) {
    maybeAutoCompact(chat, { atTurnStart: true }).catch(() => false);
  }
}

function rememberStreamReasoningOpen(stream) {
  if (!stream || !stream.msg) return;
  const key = `${stream.msg.id}:r:0`;
  // Preserve any open/closed state the user chose during streaming;
  // only seed the default when no choice has been recorded yet.
  if (!state.openReasoning.has(key)) {
    state.openReasoning.set(key, Boolean(stream.reasoningOpen));
  }
}

// ---------------------------------------------------------------------
// Context compaction
// ---------------------------------------------------------------------
function compactionEligibleRange(chat) {
  if (!chat || !Array.isArray(chat.messages) || !chat.messages.length) return null;
  const messages = chat.messages;
  const userIndices = [];
  for (let i = 0; i < messages.length; i += 1) {
    if (messages[i].role === 'user') userIndices.push(i);
  }
  if (!userIndices.length) return null;
  const lastUserIndex = userIndices[userIndices.length - 1];
  // Only the active turn (if any) or the latest completed turn is always
  // protected. The previous completed turn stays eligible at turn start so
  // the check-in can consider it using the upcoming user message; the
  // prompt still nudges toward leaving the last 2 turns uncompacted unless
  // the second-to-last turn is a good candidate (for example, very long).
  const protectedStartIndex = lastUserIndex;
  const existing = getCompactionInfo(chat);
  const throughIndex = existing ? messages.findIndex((msg) => msg.id === existing.throughMessageId) : -1;
  const start = throughIndex + 1;
  const end = protectedStartIndex;
  if (end <= start) return null;
  return {
    start,
    end,
    startMessageId: messages[start].id,
    existingSummary: existing ? existing.summary : '',
    throughMessageId: messages[end - 1].id,
    protectedStartId: messages[protectedStartIndex].id,
  };
}

function contentToSummaryText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const part of content) {
    if (typeof part === 'string') parts.push(part);
    else if (part && typeof part === 'object') {
      if (part.type === 'text' && typeof part.text === 'string') parts.push(part.text);
      else if (part.type === 'image_url') parts.push('[image attachment]');
    }
  }
  return parts.join('\n');
}

function attachmentToSummaryText(att) {
  if (!att || typeof att !== 'object') return '';
  const name = String(att.name || 'file');
  if (att.kind === 'image') {
    const pages = Number(att.pages) || 0;
    return `[Image attachment: ${name}${att.format === 'pdf' ? ` (PDF${pages ? `, ${pages} pages` : ''})` : ''}; image content omitted from summary input]`;
  }
  const text = typeof att.text === 'string' ? att.text : '';
  const safeName = name.replace(/[<>\r\n"]/g, '_');
  if (!text) return `[Attached file: ${name}; no text content]`;
  return `[Attached file: ${name}]\n<file name="${safeName}">\n${text}\n</file>`;
}

function serializeChatMessagesForSummary(chat, start, end) {
  const blocks = [];
  for (let i = start; i < end; i += 1) {
    const msg = chat.messages[i];
    if (!msg) continue;
    if (msg.role === 'user') {
      const parts = ['### User'];
      const text = contentToSummaryText(msg.content);
      if (text.trim()) parts.push(text);
      for (const att of msg.attachments || []) {
        const attachmentText = attachmentToSummaryText(att);
        if (attachmentText) parts.push(attachmentText);
      }
      if (parts.length > 1) blocks.push(parts.join('\n\n'));
      continue;
    }
    const parts = ['### Assistant'];
    if (Array.isArray(msg.turns) && msg.turns.length) {
      for (const turn of msg.turns) {
        if (!turn || typeof turn !== 'object') continue;
        if (turn.role === 'assistant') {
          const text = contentToSummaryText(turn.content);
          if (text.trim()) parts.push(text);
          for (const call of turn.tool_calls || []) {
            const fn = call && call.function && typeof call.function === 'object' ? call.function : {};
            if (fn.name) parts.push(`[Tool call: ${fn.name}]\n${fn.arguments || ''}`);
          }
        } else if (turn.role === 'tool') {
          parts.push(`[Tool result]\n${turn.content || ''}`);
        } else if (turn.role === 'user') {
          const text = contentToSummaryText(turn.content);
          if (text.trim()) parts.push(`[Tool attachment turn]\n${text}`);
        }
      }
    } else {
      const text = contentToSummaryText(msg.content);
      if (text.trim()) parts.push(text);
    }
    if (parts.length > 1) blocks.push(parts.join('\n\n'));
  }
  return blocks.join('\n\n');
}

function splitSummaryChunks(text, maxTokens) {
  const pieces = String(text || '').split(/\n{2,}/);
  const chunks = [];
  const maxChars = Math.max(4000, Math.floor(maxTokens * 2));
  let current = '';
  const flush = () => {
    if (current.trim()) chunks.push(current.trim());
    current = '';
  };
  const append = (piece) => {
    const clean = String(piece || '').trim();
    if (!clean) return;
    if (estimateTextTokens(clean) > maxTokens) {
      flush();
      for (let i = 0; i < clean.length; i += maxChars) {
        const slice = clean.slice(i, i + maxChars).trim();
        if (slice) chunks.push(slice);
      }
      return;
    }
    const next = current ? `${current}\n\n${clean}` : clean;
    if (current && estimateTextTokens(next) > maxTokens) {
      flush();
      current = clean;
    } else {
      current = next;
    }
  };
  for (const piece of pieces) append(piece);
  flush();
  return chunks;
}

function runBackgroundSummaryRequest(body, onHandle) {
  return new Promise((resolve, reject) => {
    if (!bridge || typeof bridge.chat !== 'function') {
      reject(new Error('isochat needs its desktop shell for API calls.'));
      return;
    }
    let buffer = '';
    let text = '';
    let usage = null;
    let finishReason = null;
    let remoteError = '';
    let done = false;
    let handle = null;
    const finish = () => {
      if (done) return;
      done = true;
      if (remoteError) {
        reject(new Error(remoteError));
        return;
      }
      const summary = text.trim();
      if (!summary) {
        reject(new Error('The summarizer returned an empty summary.'));
        return;
      }
      resolve({ text: summary, usage, finishReason });
    };
    const processBlock = (block) => {
      if (done) return;
      const dataLines = [];
      for (const line of block.split('\n')) {
        if (line.startsWith(':')) continue;
        const match = line.match(/^data:\s?(.*)$/);
        if (match) dataLines.push(match[1]);
      }
      if (!dataLines.length) return;
      const payload = dataLines.join('\n').trim();
      if (!payload || payload === '[DONE]') return;
      let json;
      try {
        json = JSON.parse(payload);
      } catch {
        return;
      }
      if (json.error) {
        remoteError = String(json.error.message || json.error || 'The summarizer reported an error.');
        return;
      }
      if (json.usage) usage = json.usage;
      const choice = Array.isArray(json.choices) ? json.choices[0] : null;
      if (!choice) return;
      if (typeof choice.finish_reason === 'string' && choice.finish_reason) {
        finishReason = choice.finish_reason;
      }
      const obj = choice.delta || choice.message || {};
      const piece = extractText(obj.content);
      if (piece) text += piece;
    };
    try {
      const target = chatTargetForModel(body && body.model ? body.model : state.settings.model);
      const requestBody = body ? { ...body, model: target.apiModel } : body;
      const requestPayload = target.isLocal
        ? { localPort: target.localPort, body: requestBody }
        : { apiBase: target.apiBase, body: requestBody };
      handle = bridge.chat(
        requestPayload,
        {
          onChunk: (chunk) => {
            if (done) return;
            buffer = (buffer + chunk).replace(/\r\n/g, '\n');
            let boundary;
            while ((boundary = buffer.indexOf('\n\n')) !== -1) {
              const block = buffer.slice(0, boundary);
              buffer = buffer.slice(boundary + 2);
              if (block.trim()) processBlock(block);
            }
          },
          onDone: () => {
            if (done) return;
            if (buffer.trim()) processBlock(buffer);
            buffer = '';
            finish();
          },
          onError: (error) => {
            if (done) return;
            done = true;
            reject(new Error(error && error.message ? error.message : 'Compaction request failed.'));
          },
        },
      );
      if (typeof onHandle === 'function') {
        onHandle(() => {
          try {
            if (handle && typeof handle.cancel === 'function') handle.cancel();
          } catch {
            // Ignore cancellation races.
          }
        });
      }
    } catch (error) {
      if (!done) {
        done = true;
        reject(error instanceof Error ? error : new Error('Could not start compaction.'));
      }
    }
  });
}

async function applyCompaction(chat, range, summary, modelId) {
  if (!chat || !state.chats.includes(chat) || !range) return false;
  const cleanSummary = String(summary || '').trim().slice(0, 400000);
  if (!cleanSummary) return false;
  const throughIndex = chat.messages.findIndex((msg) => msg.id === range.throughMessageId);
  const protectedIndex = chat.messages.findIndex((msg) => msg.id === range.protectedStartId);
  if (throughIndex < 0 || protectedIndex < 0 || throughIndex >= protectedIndex) return false;
  const existing = getCompactionInfo(chat);
  const expectedStart = existing
    ? chat.messages.findIndex((msg) => msg.id === existing.throughMessageId) + 1
    : 0;
  if (expectedStart !== range.start) return false;
  const messageCount = Math.max(1, throughIndex - range.start + 1);
  chat.compaction = {
    summary: cleanSummary,
    throughMessageId: range.throughMessageId,
    ...(existing && existing.throughMessageId ? { previousThroughMessageId: existing.throughMessageId } : {}),
    createdAt: Date.now(),
    model: modelId,
    messageCount,
  };
  chat.updatedAt = Date.now();
  await saveChat(chat);
  if (activeChat() === chat) renderAll({ anchor: 'preserve' });
  updateComposerMeta();
  return true;
}

function createCompactionRecord(chat, phase = 'compacting') {
  const record = {
    chatId: chat.id,
    phase,
    cancelled: false,
    cancelRequest: null,
    promise: null,
    cancel() {
      record.cancelled = true;
      if (typeof record.cancelRequest === 'function') record.cancelRequest();
    },
  };
  state.compactions.set(chat.id, record);
  updateComposerMeta();
  if (activeChat() === chat) updateComposerState();
  return record;
}

function setCompactionPhase(chat, record, phase) {
  if (!record || record.phase === phase) return;
  record.phase = phase;
  if (state.compactions.get(chat.id) === record) updateComposerMeta();
}

function finishCompactionRecord(chat, record) {
  if (state.compactions.get(chat.id) === record) state.compactions.delete(chat.id);
  if (state.chats.includes(chat)) {
    updateComposerMeta();
    if (activeChat() === chat) updateComposerState();
  }
}

async function summarizeChatRange(chat, range, record, modelId) {
  const transcript = serializeChatMessagesForSummary(chat, range.start, range.end);
  if (!transcript.trim()) return '';
  const windowSize = contextWindowForActiveModel();
  const chunkLimit = Math.min(SUMMARY_CHUNK_TOKENS, Math.max(8000, Math.floor(windowSize * 0.25)));
  const chunks = splitSummaryChunks(transcript, chunkLimit);
  let summary = (range.existingSummary || '').trim();
  for (let index = 0; index < chunks.length; index += 1) {
    if (record.cancelled) throw new Error('Compaction cancelled.');
    const promptParts = [];
    if (summary) {
      promptParts.push(`Existing summary to preserve and merge:\n<existing_summary>\n${summary}\n</existing_summary>`);
    }
    promptParts.push(`Conversation segment ${index + 1} of ${chunks.length}:\n<transcript>\n${chunks[index]}\n</transcript>`);
    promptParts.push(summary
      ? 'Return one unified, updated summary that incorporates this segment. Keep every still-relevant detail from the existing summary.'
      : 'Return a summary of this conversation segment.');
    const messages = [
      { role: 'system', content: SUMMARY_SYSTEM_PROMPT },
      { role: 'user', content: promptParts.join('\n\n') },
    ];
    const body = {
      model: modelId,
      messages,
      stream: true,
      stream_options: { include_usage: true },
      max_tokens: Math.min(SUMMARY_MAX_TOKENS, MAX_TOKENS),
      reasoning_effort: 'low',
    };
    const result = await runBackgroundSummaryRequest(body, (cancel) => {
      record.cancelRequest = cancel;
    });
    if (record.cancelled) throw new Error('Compaction cancelled.');
    summary = result.text.trim().slice(0, SUMMARY_MAX_CHARS);
  }
  return summary.trim();
}

async function runCompaction(chat, { manual = false } = {}) {
  return maybeAutoCompact(chat, { manual, forceRequired: true });
}

function maybeAutoCompact(chat, { manual = false, forceRequired = false, atTurnStart = false } = {}) {
  if (!chat || !state.chats.includes(chat)) return Promise.resolve(false);
  const activeStream = state.streams.get(chat.id) || null;
  const isFreshTurnStart = (stream) => Boolean(
    stream
    && !stream.content
    && !stream.reasoning
    && !stream.awaitingTools
    && !stream.toolRounds
    && !(stream.msg && ((stream.msg.turns && stream.msg.turns.length) || (stream.msg.toolCalls && stream.msg.toolCalls.length))),
  );
  // Automatic compaction may start after a turn ends or at the very
  // beginning of a new turn (before any response output), but never in
  // the middle of a turn or at tool-call breaks.
  if (!manual && activeStream && !(atTurnStart && isFreshTurnStart(activeStream))) {
    return Promise.resolve(false);
  }
  const existing = state.compactions.get(chat.id);
  if (existing && existing.promise) {
    const pending = existing.promise.catch(() => false);
    if (!atTurnStart) return pending;
    // If an end-of-turn check-in is still running when the next turn
    // starts, wait for it and only retry at turn start if context is
    // still over the check-in threshold.
    return pending.then(() => {
      if (!state.chats.includes(chat)) return false;
      const streamNow = state.streams.get(chat.id) || null;
      if (!isFreshTurnStart(streamNow)) return false;
      const windowSize = contextWindowForActiveModel();
      if (estimateContextTokens(chat) < contextCheckinTokens(windowSize)) return true;
      return maybeAutoCompact(chat, { atTurnStart: true });
    });
  }
  if (!canSendWithCurrentModel() || !bridge) {
    if (manual) toast('Add your Isoquant API key first.', 'error');
    return Promise.resolve(false);
  }
  const windowSize = contextWindowForActiveModel();
  const tokens = estimateContextTokens(chat);
  const requireAt = contextRequireCompactionTokens(windowSize);
  if (!forceRequired && tokens < contextCheckinTokens(windowSize)) return Promise.resolve(false);
  const range = compactionEligibleRange(chat);
  if (!range) {
    if (manual) toast('Nothing older than the latest turn is available to compact.');
    return Promise.resolve(false);
  }
  const upcomingUserIndex = atTurnStart ? upcomingTurnUserIndex(chat) : -1;
  const required = forceRequired || tokens >= requireAt;
  const modelId = state.settings.model;
  const record = createCompactionRecord(chat, manual ? 'compacting' : 'checking');
  record.promise = (async () => {
    let selectedRange = null;
    let applied = false;
    try {
      try {
        const messages = buildApiMessages(chat);
        messages.push({
          role: 'user',
          content: buildBackgroundCompactionCheckin(chat, range, tokens, required, { upcomingUserIndex }),
        });
        const body = {
          model: modelId,
          messages,
          stream: true,
          stream_options: { include_usage: true },
          max_tokens: Math.min(SUMMARY_MAX_TOKENS, MAX_TOKENS),
          reasoning_effort: 'low',
        };
        if (toolsAreEnabled() && state.toolDefinitions.length) {
          body.tools = state.toolDefinitions;
          body.tool_choice = 'none';
        }
        const result = await runBackgroundSummaryRequest(body, (cancel) => {
          record.cancelRequest = cancel;
        });
        if (record.cancelled || !state.chats.includes(chat)) return false;
        const decision = COMPACTION.parseBackgroundCompactionDecision(result.text, {
          finishReason: result.finishReason,
        });
        const rangeFresh = COMPACTION.isCompactionRangeFresh(chat.messages, range);
        if (decision && decision.compress === true && rangeFresh) {
          selectedRange = COMPACTION.resolveSelectedCompactionRange(
            chat.messages,
            range,
            decision.throughMessage,
          );
        }
        if (decision && decision.compress === true && selectedRange && decision.summary && !decision.truncated) {
          setCompactionPhase(chat, record, 'compacting');
          applied = await applyCompaction(chat, selectedRange, decision.summary, modelId);
          if (applied) {
            // At or above the required threshold, verify context actually
            // dropped below the required limit; if not, summarize the
            // remaining eligible range as a fallback.
            if (!required || estimateContextTokens(chat) < requireAt) {
              if (manual && activeChat() === chat) toast('Older context compacted.');
              return true;
            }
            const remaining = compactionEligibleRange(chat);
            if (!remaining) {
              if (manual && activeChat() === chat) toast('Older context compacted.');
              return true;
            }
            selectedRange = remaining;
          }
        } else if (decision && decision.compress === false && !required) {
          return false;
        } else if (!rangeFresh && !required) {
          return false;
        }
        // Compaction is required, or the model chose to compress but
        // returned an incomplete/truncated summary or invalid cutoff.
        // Fall back to the background summarizer.
      } catch (error) {
        if (record.cancelled) return false;
        if (!required && !manual) {
          // Keep optional background check-in failures quiet to avoid toast spam.
          return false;
        }
      }
      if (record.cancelled || !state.chats.includes(chat)) return false;
      const fallbackRange = (selectedRange && COMPACTION.isCompactionRangeFresh(chat.messages, selectedRange))
        ? selectedRange
        : compactionEligibleRange(chat);
      if (!fallbackRange) {
        if (applied && manual && activeChat() === chat) toast('Older context compacted.');
        return applied;
      }
      setCompactionPhase(chat, record, 'compacting');
      const summary = await summarizeChatRange(chat, fallbackRange, record, modelId);
      if (record.cancelled || !state.chats.includes(chat)) return false;
      if (!summary) {
        if (applied && manual && activeChat() === chat) toast('Older context compacted.');
        return applied;
      }
      const fallbackApplied = await applyCompaction(chat, fallbackRange, summary, modelId);
      if (fallbackApplied || applied) {
        if (manual && activeChat() === chat) toast('Older context compacted.');
        return true;
      }
      if (manual && activeChat() === chat) toast('Compaction skipped because the chat changed.', 'error');
      return false;
    } catch (error) {
      if (!record.cancelled && state.chats.includes(chat) && manual) {
        const detail = error && error.message ? error.message : 'Could not compact context.';
        if (detail !== 'Compaction cancelled.') toast(`Context compaction failed: ${detail}`, 'error');
      }
      return applied;
    } finally {
      finishCompactionRecord(chat, record);
    }
  })();
  return record.promise.catch(() => false);
}

function queueAutoCompaction(chat) {
  if (!chat || chat.kind === 'memory-maintenance') return;
  setTimeout(() => {
    if (state.chats.includes(chat)) maybeAutoCompact(chat);
  }, 0);
}

function cancelCompaction(chatId) {
  const record = state.compactions.get(chatId);
  if (!record) return;
  record.cancel();
  state.compactions.delete(chatId);
  updateComposerMeta();
}

function createUserMessage(text, attachments) {
  const msg = {
    id: uid('m'),
    role: 'user',
    content: text,
    createdAt: Date.now(),
  };
  if (attachments && attachments.length) msg.attachments = attachments;
  return msg;
}

function createAssistantMessage() {
  return {
    id: uid('m'),
    role: 'assistant',
    content: '',
    model: state.settings.model,
    createdAt: Date.now(),
    status: 'streaming',
  };
}

function takeQueuedMessages(stream) {
  if (!stream || !Array.isArray(stream.queuedMessages) || !stream.queuedMessages.length) return [];
  return stream.queuedMessages.splice(0);
}

function startQueuedTurn(chat, queued) {
  if (!chat || !Array.isArray(queued) || !queued.length) return;
  if (!state.chats.includes(chat)) return;
  const item = queued.shift();
  if (!canSendWithCurrentModel()) {
    if (activeChat() === chat) {
      const texts = [item.text, ...queued.map((q) => q.text)].filter(Boolean);
      if (texts.length) els.input.value = texts.join('\n');
      const allAttachments = [item, ...queued].flatMap((q) => (q.attachments || []).map((a) => ({ ...a })));
      if (allAttachments.length) state.pendingAttachments = allAttachments.slice(0, MAX_ATTACHMENTS);
      autoGrow();
      renderTray();
      updateComposerState();
    }
    openSettings({ focusKey: true });
    toast('Add your Isoquant API key to send the queued message.');
    return;
  }
  const userMsg = createUserMessage(item.text || '', item.attachments || []);
  const assistantMsg = createAssistantMessage();
  chat.messages.push(userMsg, assistantMsg);
  clearRewindUndo(chat);
  chat.updatedAt = Date.now();
  saveChat(chat);
  beginCompletion(chat, assistantMsg, queued);
}

function refreshSidebarAfterStream() {
  if (state.editingChatId === null) renderSidebar();
}

function appendFinalAssistantTurn(stream) {
  const msg = stream.msg;
  if (!Array.isArray(msg.turns) || !msg.turns.length) return;
  const remaining = stream.content.slice(stream.turnStartContent);
  if (!remaining) return;
  msg.turns.push({ role: 'assistant', content: remaining });
  stream.turnStartContent = stream.content.length;
}

function buildStreamMessages(stream) {
  const msg = stream.msg;
  const turns = Array.isArray(msg.turns) ? msg.turns : [];
  if (Array.isArray(stream.continuationBase)) {
    const messages = stream.continuationBase.map((turn) => clone(turn));
    const start = Number.isFinite(stream.turnBaseCount) ? stream.turnBaseCount : turns.length;
    for (let i = start; i < turns.length; i += 1) messages.push(clone(turns[i]));
    return messages;
  }
  const messages = buildApiMessages(stream.chat, msg.id);
  for (const turn of turns) messages.push(clone(turn));
  return messages;
}

function normalizePendingToolCalls(stream) {
  const list = [];
  for (const entry of stream.pendingToolCalls || []) {
    if (!entry || typeof entry !== 'object') continue;
    const name = typeof entry.name === 'string' ? entry.name.trim() : '';
    if (!name) continue;
    let args = entry.arguments;
    if (typeof args !== 'string') {
      try {
        args = JSON.stringify(args ?? {});
      } catch {
        args = '{}';
      }
    }
    const completeArgs = args || '{}';
    list.push({
      id: typeof entry.id === 'string' ? entry.id.trim() : '',
      name,
      displayTitle: toolDisplayTitle(name, completeArgs, { complete: true }),
      arguments: completeArgs,
    });
  }
  return list;
}

function partialToolCallsForPrompt(entries) {
  const out = [];
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (!entry || typeof entry !== 'object') continue;
    const name = typeof entry.name === 'string' ? entry.name.trim() : '';
    const args = typeof entry.arguments === 'string' ? entry.arguments : '';
    if (!name && !args) continue;
    const displayTitle = typeof entry.displayTitle === 'string' && entry.displayTitle.trim()
      ? entry.displayTitle.trim()
      : toolDisplayTitle(name || 'unknown_tool', args);
    out.push({ name: name || 'unknown_tool', displayTitle, arguments: args });
  }
  return out;
}

function messageHasIncompleteOutput(msg) {
  if (!msg || msg.role !== 'assistant') return false;
  return Boolean(
    (typeof msg.reasoning === 'string' && msg.reasoning)
    || (typeof msg.content === 'string' && msg.content)
    || partialToolCallsForPrompt(msg.partialToolCalls).length
    || (Array.isArray(msg.turns) && msg.turns.length),
  );
}

function usedToolCallIds(msg) {
  const used = new Set();
  for (const turn of msg.turns || []) {
    if (turn && turn.role === 'assistant' && Array.isArray(turn.tool_calls)) {
      for (const call of turn.tool_calls) {
        if (call && call.id) used.add(call.id);
      }
    }
  }
  return used;
}

async function runToolRound(stream, pending) {
  const msg = stream.msg;
  const wasActive = activeChat() === stream.chat;
  stream.awaitingTools = true;
  stream.phase = 'tools';
  stream.pendingToolCalls = [];

  if (!Array.isArray(msg.turns)) msg.turns = [];
  if (!Array.isArray(msg.toolCalls)) msg.toolCalls = [];

  const usedIds = usedToolCallIds(msg);
  const turnCalls = pending.map((call) => {
    let id = call.id;
    if (!id || usedIds.has(id)) {
      do {
        id = `call_${uid('t')}`;
      } while (usedIds.has(id));
    }
    usedIds.add(id);
    const displayTitle = toolDisplayTitle(call.name, call.arguments, { complete: true });
    return { id, name: call.name, displayTitle, arguments: call.arguments };
  });

  const turnContent = stream.content.slice(stream.turnStartContent);
  const reasoningStart = Number.isFinite(stream.turnStartReasoning) ? stream.turnStartReasoning : 0;
  const turnReasoning = stream.reasoning.slice(reasoningStart);
  msg.turns.push({
    role: 'assistant',
    content: turnContent || '',
    // Reasoning models need the reasoning_content from this round passed
    // back alongside the tool calls, or the next request loses the plan
    // that produced them.
    reasoning_content: turnReasoning,
    tool_calls: turnCalls.map((call) => ({
      id: call.id,
      type: 'function',
      function: { name: call.name, arguments: call.arguments },
    })),
  });

  const interstitialText = turnContent.trim() ? turnContent : '';
  if (interstitialText) {
    stream.content = stream.content.slice(0, stream.turnStartContent);
    msg.content = stream.content;
  }

  const uiEntries = turnCalls.map((call, index) => {
    const entry = {
      id: call.id,
      name: call.name,
      displayTitle: callDisplayTitle(call),
      arguments: call.arguments.length > 20000 ? `${call.arguments.slice(0, 20000)}…` : call.arguments,
      result: '',
      status: 'running',
      isError: false,
      reasoningAt: stream.reasoning.length,
    };
    if (index === 0 && interstitialText) entry.beforeText = interstitialText;
    msg.toolCalls.push(entry);
    return { call, entry };
  });

  const toolRoundLimit = Number.isFinite(stream.toolRoundLimit) ? stream.toolRoundLimit : MAX_TOOL_ROUNDS;
  const limitReached = stream.toolRounds >= toolRoundLimit;
  if (limitReached) msg.toolLimit = true;
  if (wasActive) schedulePaint(stream);
  const roundAttachments = [];

  for (const { call, entry } of uiEntries) {
    let ok = false;
    let resultText = '';
    let toolAttachments = [];
    if (limitReached) {
      resultText = `Error: Tool call limit reached (${toolRoundLimit} rounds). The tool was not executed.`;
    } else if (stream.abortedByUser) {
      resultText = 'Error: Tool call stopped by the user.';
    } else if (!bridge || typeof bridge.executeTool !== 'function') {
      resultText = 'Error: Tool execution is only available in the desktop app.';
    } else {
      stream.activeToolCallId = call.id;
      let outcome = null;
      try {
        const agentOutcome = await executeAgentTool(call.name, call.arguments, stream.chat);
        if (agentOutcome) {
          outcome = agentOutcome;
        } else if (isIOS && call.name === 'file_check_syntax') {
          outcome = await runIOSSyntaxTool(call.arguments);
        } else {
          outcome = await bridge.executeTool({
            callId: call.id,
            name: call.name,
            arguments: call.arguments,
            allowFiles: state.settings.fileEnabled,
            allowWeb: state.settings.webEnabled,
          });
        }
      } catch (error) {
        outcome = { ok: false, error: error && error.message ? error.message : 'Tool execution failed.' };
      }
      stream.activeToolCallId = null;
      if (stream.abortedByUser) {
        resultText = 'Error: Tool call stopped by the user.';
      } else if (!outcome || !outcome.ok) {
        resultText = `Error: ${(outcome && outcome.error) || 'Tool failed.'}`;
      } else {
        ok = true;
        resultText = String(outcome.content ?? '');
        try {
          toolAttachments = await prepareToolAttachments(outcome.attachments);
        } catch {
          toolAttachments = [];
        }
      }
    }

    let truncated = false;
    if (resultText.length > MAX_TOOL_RESULT_CHARS) {
      resultText = resultText.slice(0, MAX_TOOL_RESULT_CHARS);
      truncated = true;
    }
    const modelContent = truncated
      ? `${resultText}\n[Tool result truncated at ${MAX_TOOL_RESULT_CHARS} characters.]`
      : resultText;
    entry.result = resultText.length > 8000 ? `${resultText.slice(0, 8000)}\n… [truncated]` : resultText;
    entry.status = ok ? 'done' : 'error';
    entry.isError = !ok;
    if (ok && toolAttachments.length) {
      entry.attachments = toolAttachments;
      roundAttachments.push(...toolAttachments);
    }
    msg.turns.push({ role: 'tool', tool_call_id: call.id, content: modelContent });
    if (wasActive) schedulePaint(stream);
  }

  // All tool results must directly follow the assistant tool_calls turn.
  // Add one synthetic user turn containing any requested images after
  // every tool result has been appended.
  if (roundAttachments.length && !stream.abortedByUser && !limitReached) {
    const imageTurn = buildAttachmentUserTurn(roundAttachments);
    if (imageTurn) msg.turns.push(imageTurn);
  }

  stream.toolRounds += 1;
  stream.turnStartContent = stream.content.length;
  stream.turnStartReasoning = stream.reasoning.length;
  stream.awaitingTools = false;
  stream.activeToolCallId = null;
  stream.chat.updatedAt = Date.now();
  saveChat(stream.chat);
  if (wasActive) updateComposerMeta();

  if (stream.abortedByUser) {
    stream.finished = false;
    stream.pendingToolCalls = [];
    if (wasActive) schedulePaint(stream);
    finishStream(stream, { aborted: true });
    return;
  }
  if (limitReached) {
    stream.finished = false;
    stream.pendingToolCalls = [];
    finishStream(stream, {});
    return;
  }
  // A message queued by the user interrupts here, after the tool results
  // have returned and before the next model request.
  const queued = takeQueuedMessages(stream);
  if (queued.length) {
    msg.content = stream.content;
    if (stream.reasoning) msg.reasoning = stream.reasoning;
    if (stream.usage) msg.usage = stream.usage;
    delete msg.finishReason;
    delete msg.error;
    msg.status = 'done';
    appendFinalAssistantTurn(stream);
    stream.chat.updatedAt = Date.now();
    rememberStreamReasoningOpen(stream);
    state.streams.delete(stream.chat.id);
    saveChat(stream.chat);
    refreshSidebarAfterStream();
    if (wasActive) {
      renderMessages({ anchor: 'preserve' });
      updateComposerState();
      updateJumpButton();
    }
    startQueuedTurn(stream.chat, queued);
    queueAutoCompaction(stream.chat);
    return;
  }
  stream.finished = false;
  stream.pendingToolCalls = [];
  stream.phase = 'connecting';
  if (wasActive) schedulePaint(stream);
  startStreamRequest(stream, buildStreamMessages(stream));
}

function finishStream(stream, info = {}) {
  if (stream.finished || state.streams.get(stream.chat.id) !== stream) return;
  stream.finished = true;

  // Flush a trailing event that did not end with a blank line, or a plain JSON body.
  const leftover = stream.sseBuffer.trim();
  if (leftover) {
    if (/^data:/m.test(leftover)) {
      processSseBlock(stream, leftover);
    } else {
      try {
        applyCompletionJson(stream, JSON.parse(leftover));
      } catch {
        // Incomplete trailing bytes; the finish checks below decide what to show.
      }
    }
    stream.sseBuffer = '';
  }

  const aborted = Boolean(info.aborted || stream.abortedByUser);
  const backgroundPaused = aborted && Boolean(info.backgroundPaused);

  if (stream.remoteError) {
    stream.finished = false;
    failStream(stream, stream.remoteError);
    return;
  }

  const msg = stream.msg;
  const wasActive = activeChat() === stream.chat;
  msg.content = stream.content;
  if (stream.reasoning) msg.reasoning = stream.reasoning;
  if (stream.usage) msg.usage = stream.usage;

  const hasToolActivity = Boolean((msg.toolCalls && msg.toolCalls.length) || (msg.turns && msg.turns.length));

  // If the output limit cut off this round mid-thinking or mid-answer,
  // send the incomplete output back and continue in the same message.
  // A queued user message takes priority over continuing at this break.
  const hasQueuedMessage = Array.isArray(stream.queuedMessages) && stream.queuedMessages.length > 0;
  const pendingToolDrafts = partialToolCallsForPrompt(stream.pendingToolCalls);
  const roundGrew = stream.content.length > stream.roundStartContent
    || stream.reasoning.length > stream.roundStartReasoning
    || pendingToolDrafts.length > 0;
  if (!aborted && !hasQueuedMessage && stream.finishReason === 'length'
    && stream.continuations < MAX_CONTINUATIONS && roundGrew) {
    stream.continuations += 1;
    stream.phase = 'continuing';
    stream.finished = false;
    msg.status = 'streaming';
    delete msg.error;
    delete msg.finishReason;
    saveChat(stream.chat);
    if (wasActive) schedulePaint(stream);
    const messages = buildStreamMessages(stream);
    const partialReasoning = stream.reasoning.slice(stream.turnStartReasoning);
    const partialContent = stream.content.slice(stream.turnStartContent);
    messages.push({
      role: 'user',
      content: buildContinuationPrompt(partialReasoning, partialContent, { toolCalls: pendingToolDrafts }),
    });
    startStreamRequest(stream, messages);
    return;
  }

  // If the model asked for tools, execute them and feed the results back
  // in another request within the same assistant message.
  const pendingTools = normalizePendingToolCalls(stream);
  const wantsTools = !aborted && pendingTools.length > 0
    && (stream.finishReason === 'tool_calls' || stream.finishReason === 'stop' || !stream.finishReason);
  if (wantsTools) {
    runToolRound(stream, pendingTools).catch((error) => {
      stream.awaitingTools = false;
      stream.activeToolCallId = null;
      stream.finished = false;
      failStream(stream, { message: error && error.message ? error.message : 'Tool execution failed.', status: 0, code: 'tool_error' });
    });
    return;
  }

  if (pendingToolDrafts.length) msg.partialToolCalls = pendingToolDrafts;
  else delete msg.partialToolCalls;
  if (stream.finishReason) msg.finishReason = stream.finishReason;
  let error = null;
  if (!aborted) {
    if (!stream.sawDone && !stream.finishReason && !msg.content && !msg.reasoning) {
      error = { message: 'The connection closed before Isoquant sent a response.', status: 0, code: 'incomplete_response', requestId: info.requestId || '' };
    } else if (!stream.sawDone && !stream.finishReason) {
      error = { message: 'The connection closed before the response finished.', status: 0, code: 'incomplete_response', requestId: info.requestId || '' };
    } else if (!msg.content && !msg.reasoning && !hasToolActivity) {
      error = { message: 'Isoquant returned an empty response.', status: 0, code: 'empty_response', requestId: info.requestId || '' };
    }
  }

  appendFinalAssistantTurn(stream);
  if (error) {
    msg.status = 'error';
    msg.error = error;
  } else {
    msg.status = aborted ? 'stopped' : 'done';
    delete msg.error;
  }
  const queued = takeQueuedMessages(stream);
  stream.chat.updatedAt = Date.now();
  rememberStreamReasoningOpen(stream);
  state.streams.delete(stream.chat.id);
  saveChat(stream.chat);
  refreshSidebarAfterStream();
  if (stream.chat.kind === 'cron') {
    completeCronRun(stream.chat, error ? 'error' : aborted ? 'stopped' : 'done', error ? error.message : '');
  } else if (stream.chat.kind === 'memory-maintenance') {
    completeMemoryMaintenance(stream.chat, error ? 'error' : aborted ? 'stopped' : 'done', error ? error.message : '');
  }
  if (wasActive) {
    renderMessages({ anchor: 'preserve' });
    updateComposerState();
    updateJumpButton();
  }
  updateComposerMeta();
  if (backgroundPaused) {
    rememberBackgroundResume(stream.chat, msg, queued);
  } else if (queued.length) {
    startQueuedTurn(stream.chat, queued);
    if (!aborted) queueAutoCompaction(stream.chat);
  } else if (!aborted) {
    queueAutoCompaction(stream.chat);
  }
}

function rememberBackgroundResume(chat, msg, queuedMessages) {
  if (!chat || !msg || chat.kind) return;
  pendingBackgroundResumes.set(chat.id, {
    msgId: msg.id,
    queuedMessages: Array.isArray(queuedMessages) ? queuedMessages.slice() : [],
  });
  if (appForeground && !document.hidden) scheduleBackgroundResume(0);
}

function scheduleBackgroundResume(delay = 0) {
  if (backgroundResumeScheduled) return;
  backgroundResumeScheduled = true;
  setTimeout(() => {
    backgroundResumeScheduled = false;
    resumeBackgroundPausedSessions();
  }, Math.max(0, delay));
}

function resumeBackgroundPausedSessions() {
  if (!appForeground || document.hidden || !pendingBackgroundResumes.size) return;
  for (const [chatId, entry] of Array.from(pendingBackgroundResumes.entries())) {
    pendingBackgroundResumes.delete(chatId);
    const chat = state.chats.find((item) => item.id === chatId);
    if (!chat || chat.kind || state.streams.has(chatId)) continue;
    if (!canSendWithCurrentModel()) {
      if (activeChat() === chat) toast('Add your Isoquant API key to continue.', 'error');
      continue;
    }
    const index = chat.messages.findIndex((m) => m.id === entry.msgId && m.role === 'assistant');
    if (index === -1 || index !== chat.messages.length - 1) continue;
    const msg = chat.messages[index];
    if (msg.status !== 'stopped') continue;
    continueMessage(msg.id, {
      chat,
      autoResume: true,
      fromBackground: true,
      queuedMessages: entry.queuedMessages,
    });
  }
}

function failStream(stream, errorInfo) {
  if (stream.finished || state.streams.get(stream.chat.id) !== stream) return;
  if (stream.abortedByUser) {
    finishStream(stream, { aborted: true });
    return;
  }
  stream.finished = true;
  const msg = stream.msg;
  const wasActive = activeChat() === stream.chat;
  msg.content = stream.content;
  if (stream.reasoning) msg.reasoning = stream.reasoning;
  if (stream.finishReason) msg.finishReason = stream.finishReason;
  if (stream.usage) msg.usage = stream.usage;
  const pendingToolDrafts = partialToolCallsForPrompt(stream.pendingToolCalls);
  if (pendingToolDrafts.length) msg.partialToolCalls = pendingToolDrafts;
  else delete msg.partialToolCalls;
  msg.status = 'error';
  msg.error = {
    message: String((errorInfo && errorInfo.message) || 'Something went wrong.'),
    status: Number(errorInfo && errorInfo.status) || 0,
    code: String((errorInfo && errorInfo.code) || ''),
    requestId: String((errorInfo && errorInfo.requestId) || ''),
  };
  appendFinalAssistantTurn(stream);
  const queued = takeQueuedMessages(stream);
  stream.chat.updatedAt = Date.now();
  rememberStreamReasoningOpen(stream);
  state.streams.delete(stream.chat.id);
  saveChat(stream.chat);
  refreshSidebarAfterStream();
  if (stream.chat.kind === 'cron') {
    completeCronRun(stream.chat, 'error', (errorInfo && errorInfo.message) || 'Scheduled session failed.');
  } else if (stream.chat.kind === 'memory-maintenance') {
    completeMemoryMaintenance(stream.chat, 'error', (errorInfo && errorInfo.message) || 'Memory cleanup failed.');
  }
  if (wasActive) {
    renderMessages({ anchor: 'preserve' });
    updateComposerState();
    updateJumpButton();
  }
  updateComposerMeta();
  if (queued.length) startQueuedTurn(stream.chat, queued);
  else queueAutoCompaction(stream.chat);
}

function stopStream(stream, { discardQueued = false } = {}) {
  if (!stream) return;
  if (discardQueued) stream.queuedMessages = [];
  if (stream.awaitingTools) {
    stream.abortedByUser = true;
    if (stream.activeToolCallId && bridge && typeof bridge.cancelTool === 'function') {
      try {
        bridge.cancelTool(stream.activeToolCallId);
      } catch {
        // The tool may already have finished.
      }
    }
    return;
  }
  if (stream.finished) return;
  stream.abortedByUser = true;
  if (stream.handle) {
    try {
      stream.handle.cancel();
    } catch {
      // The main process may already have finished.
    }
  }
  finishStream(stream, { aborted: true });
}

function stopStreaming(chatId = state.activeId, options) {
  const stream = chatId ? state.streams.get(chatId) || null : null;
  if (stream) stopStream(stream, options);
}

const REWIND_FILE_MUTATION_TOOLS = new Set(['file_write', 'file_edit', 'file_patch']);

function messageHasFileMutationCalls(msg) {
  if (!msg || msg.role !== 'assistant') return false;
  for (const call of Array.isArray(msg.toolCalls) ? msg.toolCalls : []) {
    if (call && REWIND_FILE_MUTATION_TOOLS.has(call.name)) return true;
  }
  for (const turn of Array.isArray(msg.turns) ? msg.turns : []) {
    if (!turn || turn.role !== 'assistant' || !Array.isArray(turn.tool_calls)) continue;
    for (const call of turn.tool_calls) {
      const name = call && call.function && call.function.name;
      if (REWIND_FILE_MUTATION_TOOLS.has(name)) return true;
    }
  }
  return false;
}

function sameAttachmentList(left, right) {
  if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
  return left.every((item, index) => {
    const other = right[index];
    if (!item || !other || item.kind !== other.kind || item.name !== other.name) return false;
    if (item.id && other.id) return item.id === other.id;
    return (Number(item.size) || 0) === (Number(other.size) || 0);
  });
}

function rewindMessage(msgId) {
  if (isReadOnlyChat()) return;
  if (activeStream()) {
    toast('Stop the current response before rewinding.', 'error');
    return;
  }
  const chat = activeChat();
  if (!chat) return;
  const index = chat.messages.findIndex((m) => m.id === msgId && m.role === 'assistant');
  if (index === -1 || index !== chat.messages.length - 1) return;
  let userIndex = -1;
  for (let i = index - 1; i >= 0; i -= 1) {
    if (chat.messages[i].role === 'user') {
      userIndex = i;
      break;
    }
  }
  if (userIndex === -1) return;
  const removed = chat.messages.slice(userIndex);
  if (removed.some(messageHasFileMutationCalls)) {
    const confirmed = window.confirm(
      'This turn used file tools. Rewinding won’t undo file changes, so the model may be briefly confused.\n\nRewind anyway?',
    );
    if (!confirmed) return;
  }
  const userMsg = removed[0];
  const text = typeof userMsg.content === 'string' ? userMsg.content : '';
  const attachments = Array.isArray(userMsg.attachments)
    ? userMsg.attachments.map((a) => ({ ...a }))
    : [];
  chat.messages.splice(userIndex);
  if (!Array.isArray(chat.rewindUndo)) chat.rewindUndo = [];
  chat.rewindUndo.push({ messages: removed });
  if (chat.compaction) {
    const throughIndex = chat.messages.findIndex((m) => m.id === chat.compaction.throughMessageId);
    if (throughIndex === -1 || throughIndex >= chat.messages.length - 1) delete chat.compaction;
  }
  chat.updatedAt = Date.now();
  chat.draft = text;
  cancelChatDraftSave();
  state.pendingAttachments = attachments;
  saveChat(chat);
  renderAll({ anchor: 'bottom' });
  renderTray();
  updateComposerState();
  focusComposerAtEnd();
}

function undoRewind() {
  if (isReadOnlyChat()) return;
  if (activeStream()) {
    toast('Stop the current response before undoing a rewind.', 'error');
    return;
  }
  const chat = activeChat();
  if (!chat) return;
  const stack = Array.isArray(chat.rewindUndo) ? chat.rewindUndo.slice() : [];
  while (stack.length) {
    const last = stack[stack.length - 1];
    if (last && Array.isArray(last.messages) && last.messages.length) break;
    stack.pop();
  }
  if (!stack.length) {
    clearRewindUndo(chat);
    saveChat(chat);
    renderAll({ anchor: 'bottom' });
    return;
  }
  const entry = stack.pop();
  const restored = entry.messages;
  chat.messages.push(...restored);
  const firstUser = restored.find((m) => m && m.role === 'user');
  if (firstUser) {
    const restoredText = typeof firstUser.content === 'string' ? firstUser.content : '';
    const restoredAttachments = Array.isArray(firstUser.attachments) ? firstUser.attachments : [];
    if (chat.draft === restoredText) {
      chat.draft = '';
      cancelChatDraftSave();
    }
    if (restoredAttachments.length && sameAttachmentList(state.pendingAttachments, restoredAttachments)) {
      state.pendingAttachments = [];
    }
  }
  if (stack.length) chat.rewindUndo = stack;
  else delete chat.rewindUndo;
  chat.updatedAt = Date.now();
  saveChat(chat);
  pinnedToBottom = true;
  renderAll({ anchor: 'bottom' });
  renderTray();
  updateComposerState();
}

function retryMessage(msgId) {
  if (isReadOnlyChat()) return;
  if (activeStream()) return;
  const chat = activeChat();
  if (!chat) return;
  const msg = chat.messages.find((m) => m.id === msgId);
  if (!msg || msg.role !== 'assistant') return;
  if (!canSendWithCurrentModel()) {
    openSettings({ focusKey: true });
    toast('Add your Isoquant API key first.');
    return;
  }
  if (msg.error && messageHasIncompleteOutput(msg)) {
    // A retryable failure after partial output continues from that output
    // (including incomplete thinking or tool drafts) instead of restarting.
    startContinuationTurn(chat);
    return;
  }
  delete msg.error;
  msg.content = '';
  delete msg.reasoning;
  delete msg.finishReason;
  delete msg.usage;
  delete msg.turns;
  delete msg.toolCalls;
  delete msg.partialToolCalls;
  delete msg.toolLimit;
  msg.status = 'streaming';
  msg.model = state.settings.model;
  clearRewindUndo(chat);
  saveChat(chat);
  beginCompletion(chat, msg);
}

function continueMessage(msgId, options = {}) {
  const explicitChat = options && options.chat ? options.chat : null;
  if (!explicitChat && activeStream()) {
    toast('Stop the current response before continuing.', 'error');
    return;
  }
  if (explicitChat && state.streams.has(explicitChat.id)) return;
  const chat = explicitChat || activeChat();
  if (!chat) return;
  if (isReadOnlyChat(chat)) {
    if (!explicitChat) toast('Scheduled sessions are read-only.', 'error');
    return;
  }
  const index = chat.messages.findIndex((m) => m.id === msgId && m.role === 'assistant');
  if (index === -1 || index !== chat.messages.length - 1) return;
  const msg = chat.messages[index];
  if (!(msg.toolLimit || msg.finishReason === 'length' || msg.status === 'stopped')) return;
  if (!canSendWithCurrentModel()) {
    if (!options.autoResume) {
      openSettings({ focusKey: true });
      toast('Add your Isoquant API key first.');
    } else if (activeChat() === chat) {
      toast('Add your Isoquant API key to continue.', 'error');
    }
    return;
  }
  if (!bridge) {
    if (!options.autoResume) toast('isochat needs its desktop shell for API calls. Run npm start.', 'error');
    return;
  }
  const partialTools = partialToolCallsForPrompt(msg.partialToolCalls);
  const fullContent = typeof msg.content === 'string' ? msg.content : '';
  const fullReasoning = typeof msg.reasoning === 'string' ? msg.reasoning : '';
  let partialContent = fullContent;
  let partialReasoning = fullReasoning;
  let reasoningStart = 0;

  if (Array.isArray(msg.turns) && msg.turns.length) {
    const turns = msg.turns;
    const lastTurn = turns[turns.length - 1];
    const trailingPartial = Boolean(
      lastTurn
      && lastTurn.role === 'assistant'
      && !(Array.isArray(lastTurn.tool_calls) && lastTurn.tool_calls.length)
      && typeof lastTurn.content === 'string'
      && lastTurn.content,
    );
    if (trailingPartial) {
      partialContent = lastTurn.content;
      turns.pop();
    }
  }
  if (partialReasoning && Array.isArray(msg.toolCalls)) {
    let lastReasoningAt = -1;
    for (const call of msg.toolCalls) {
      if (call && Number.isFinite(call.reasoningAt) && call.reasoningAt > lastReasoningAt) {
        lastReasoningAt = call.reasoningAt;
      }
    }
    if (lastReasoningAt >= 0 && lastReasoningAt <= partialReasoning.length) {
      reasoningStart = lastReasoningAt;
      partialReasoning = partialReasoning.slice(lastReasoningAt);
    }
  }

  const messages = buildApiMessages(chat, msg.id);
  for (const turn of msg.turns || []) messages.push(clone(turn));
  messages.push({
    role: 'user',
    content: buildContinuationPrompt(partialReasoning, partialContent, {
      stopped: msg.status === 'stopped' && !options.fromBackground,
      interrupted: msg.status === 'error',
      paused: Boolean(options.fromBackground),
      toolCalls: partialTools,
    }),
  });

  const stream = createStreamState(chat, msg);
  if (Array.isArray(options.queuedMessages) && options.queuedMessages.length) {
    stream.queuedMessages = options.queuedMessages.slice();
  }
  stream.content = fullContent;
  stream.reasoning = fullReasoning;
  stream.phase = 'continuing';
  stream.turnStartContent = 0;
  stream.turnStartReasoning = reasoningStart;
  stream.roundStartContent = fullContent.length;
  stream.roundStartReasoning = fullReasoning.length;
  stream.continuationBase = messages.map((turn) => clone(turn));
  stream.turnBaseCount = Array.isArray(msg.turns) ? msg.turns.length : 0;

  delete msg.error;
  delete msg.finishReason;
  delete msg.toolLimit;
  delete msg.partialToolCalls;
  delete msg.usage;
  msg.status = 'streaming';
  msg.model = state.settings.model;
  clearRewindUndo(chat);
  chat.updatedAt = Date.now();
  saveChat(chat);

  state.streams.set(chat.id, stream);
  if (activeChat() === chat) {
    pinnedToBottom = true;
    renderAll({ anchor: 'bottom' });
  } else {
    renderSidebar();
  }
  updateComposerMeta();
  startStreamRequest(stream, messages);
}

function startContinuationTurn(chat) {
  if (isReadOnlyChat(chat)) return;
  chat.messages.push(createUserMessage('Continue', []), createAssistantMessage());
  clearRewindUndo(chat);
  chat.updatedAt = Date.now();
  saveChat(chat);
  beginCompletion(chat, chat.messages[chat.messages.length - 1]);
}

// ---------------------------------------------------------------------
// Sending messages
// ---------------------------------------------------------------------
function deriveTitle(text, attachments) {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean) return clampText(clean, 48);
  const first = attachments[0];
  if (first) {
    const prefix = first.kind === 'image'
      ? first.format === 'pdf' ? 'PDF' : 'Image'
      : first.format === 'pdf' ? 'PDF' : 'File';
    return clampText(`${prefix}: ${first.name}`, 48);
  }
  return 'New chat';
}

function sendMessage() {
  if (isReadOnlyChat()) return;
  const text = els.input.value.trim();
  const attachments = state.pendingAttachments.map((a) => ({ ...a }));
  if (!text && !attachments.length) return;

  if (!canSendWithCurrentModel()) {
    openSettings({ focusKey: true });
    toast('Add your Isoquant API key first.');
    return;
  }
  if (!bridge) {
    toast('isochat needs its desktop shell for API calls. Run npm start.', 'error');
    return;
  }

  const streaming = activeStream();
  if (streaming) {
    if (!Array.isArray(streaming.queuedMessages)) streaming.queuedMessages = [];
    streaming.queuedMessages.push({ text, attachments });
    const queuedChat = activeChat();
    cancelChatDraftSave();
    if (queuedChat) {
      queuedChat.draft = '';
      clearRewindUndo(queuedChat);
      saveChat(queuedChat);
    }
    els.input.value = '';
    autoGrow();
    state.pendingAttachments = [];
    renderTray();
    pinnedToBottom = true;
    renderMessages({ anchor: 'bottom' });
    updateComposerState();
    toast('Message queued — it will be sent at the next break.');
    return;
  }

  const wasNewChat = !activeChat();
  let chat = activeChat();
  if (!chat) {
    const newChatPersona = getPersonaById(state.newChatPersonaId);
    chat = {
      id: uid('chat'),
      title: deriveTitle(text, attachments),
      createdAt: Date.now(),
      updatedAt: Date.now(),
      draft: '',
      ...(newChatPersona ? { personaId: newChatPersona.id } : {}),
      messages: [],
    };
    state.chats.push(chat);
    state.activeId = chat.id;
    saveActiveChatPreference(chat.id);
  }

  const userMsg = createUserMessage(text, attachments);
  const userCount = chat.messages.filter((m) => m.role === 'user').length;
  chat.messages.push(userMsg);
  clearRewindUndo(chat);
  if (userCount === 0) chat.title = deriveTitle(text, attachments);
  chat.updatedAt = Date.now();

  const assistantMsg = createAssistantMessage();
  chat.messages.push(assistantMsg);

  cancelChatDraftSave();
  chat.draft = '';
  if (wasNewChat) {
    state.newChatDraft = '';
    state.newChatPersonaId = null;
    saveNewChatDraft();
  }
  els.input.value = '';
  autoGrow();
  state.pendingAttachments = [];
  renderTray();
  updateComposerState();

  saveChat(chat);
  beginCompletion(chat, assistantMsg);
}

