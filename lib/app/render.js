'use strict';

// ---------------------------------------------------------------------
// Models
// ---------------------------------------------------------------------
function normalizeModels(rawData) {
  const fallbackById = new Map(FALLBACK_MODELS.map((m) => [m.id, m]));
  const seen = new Set();
  const models = [];
  for (const item of Array.isArray(rawData) ? rawData : []) {
    if (!item || typeof item.id !== 'string' || !item.id.trim() || seen.has(item.id)) continue;
    const isoquant = item.isoquant && typeof item.isoquant === 'object' ? item.isoquant : null;
    const apis = isoquant && isoquant.apis && typeof isoquant.apis === 'object' ? isoquant.apis : null;
    if (apis && !apis.chat_completions) continue;
    const fallback = fallbackById.get(item.id);
    const params = apis && apis.chat_completions && apis.chat_completions.supported_parameters;
    const effortValues = params && params.reasoning_effort && Array.isArray(params.reasoning_effort.values)
      ? params.reasoning_effort.values.filter((v) => typeof v === 'string')
      : null;
    const name = (isoquant && typeof isoquant.name === 'string' && isoquant.name.trim())
      || (typeof item.name === 'string' && item.name.trim())
      || (fallback && fallback.name)
      || item.id;
    const reportedMaxOutput = isoquant ? Number(isoquant.max_output_tokens || isoquant.max_completion_tokens) : 0;
    const maxOutput = Number.isFinite(reportedMaxOutput) && reportedMaxOutput > 0
      ? Math.floor(reportedMaxOutput)
      : (fallback ? fallback.maxOutput : DEFAULT_MAX_OUTPUT_TOKENS);
    models.push({
      id: item.id,
      name,
      description: (isoquant && typeof isoquant.description === 'string' && isoquant.description) || (fallback && fallback.description) || '',
      efforts: effortValues && effortValues.length ? effortValues : (fallback ? fallback.efforts : ['low', 'high', 'max']),
      context: (isoquant && Number(isoquant.context_length)) || (fallback && fallback.context) || null,
      maxOutput,
    });
    seen.add(item.id);
  }
  for (const fallback of FALLBACK_MODELS) {
    if (!seen.has(fallback.id)) models.push({ ...fallback });
  }
  return models.length ? models : FALLBACK_MODELS.map((m) => ({ ...m }));
}

function populateModelSelect(select, selectedId) {
  select.innerHTML = '';
  const header = document.createElement('option');
  header.value = '';
  header.textContent = 'Model';
  header.disabled = true;
  select.appendChild(header);
  for (const model of state.models) {
    const option = document.createElement('option');
    option.value = model.id;
    option.textContent = model.name;
    select.appendChild(option);
  }
  if (state.models.some((m) => m.id === selectedId)) select.value = selectedId;
  else if (state.models[0]) select.value = state.models[0].id;
}

function populateReasoningSelect(select, modelId, selectedEffort) {
  const model = modelById(modelId);
  const allowed = new Set(model ? model.efforts : ['low', 'high', 'max']);
  select.innerHTML = '';
  const header = document.createElement('option');
  header.value = '';
  header.textContent = 'Reasoning';
  header.disabled = true;
  select.appendChild(header);
  const values = ['auto', 'none', 'low', 'high', 'max'];
  for (const value of values) {
    if (value !== 'auto' && !allowed.has(value)) continue;
    const option = document.createElement('option');
    option.value = value;
    option.textContent = REASONING_SHORT_LABELS[value];
    select.appendChild(option);
  }
  if (selectedEffort === 'auto' || allowed.has(selectedEffort)) select.value = selectedEffort;
  else select.value = 'auto';
  return select.value;
}

function syncHeaderControls() {
  populateModelSelect(els.modelSelect, state.settings.model);
  const active = modelById(state.settings.model);
  els.modelSelect.title = active && active.description ? active.description : 'Choose a model served by Isoquant';
  populateReasoningSelect(els.reasoningSelect, state.settings.model, state.settings.reasoning);
  els.reasoningPicker.title = `Reasoning effort for ${active ? active.name : 'this model'}`;
  els.reasoningSelect.title = els.reasoningPicker.title;
  populatePersonaSelect(els.personaSelect, activePersonaId());
  const currentPersona = activePersona();
  const personaTitle = currentPersona
    ? `Persona: ${currentPersona.name}${currentPersona.description ? ` — ${currentPersona.description}` : ''}`
    : 'Choose a persona for this chat (currently No Persona)';
  if (els.personaPicker) {
    els.personaPicker.hidden = !state.settings.agentEnabled;
    els.personaPicker.title = personaTitle;
  }
  if (els.personaSelect) {
    els.personaSelect.title = personaTitle;
    els.personaSelect.disabled = !state.settings.agentEnabled || isReadOnlyChat();
  }
  if (!state.settings.agentEnabled && els.personasDialog && els.personasDialog.open) {
    closePersonasDialog();
  }
  els.workspaceBtn.hidden = !state.settings.fileEnabled;
  updateComposerMeta();
}

function contextWindowForActiveModel() {
  const model = modelById(state.settings.model) || state.models[0];
  const value = Number(model && model.context);
  return Number.isFinite(value) && value > 0 ? value : 1048576;
}

function maxOutputTokensForModel(model = modelById(state.settings.model) || state.models[0]) {
  const value = Number(model && model.maxOutput);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : DEFAULT_MAX_OUTPUT_TOKENS;
}

function effectiveSoftMaxTokens(windowSize = contextWindowForActiveModel()) {
  const soft = normalizeSoftMaxTokens(state.settings.softMaxTokens);
  const output = Math.min(maxOutputTokensForModel(), Math.max(2048, Math.floor(windowSize * 0.5)));
  const reserve = output + Math.min(8192, Math.floor(windowSize * 0.05));
  return Math.min(soft, Math.max(2048, windowSize - reserve));
}

function contextCheckinTokens(windowSize = contextWindowForActiveModel()) {
  return COMPACTION.contextCheckinTokens(effectiveSoftMaxTokens(windowSize));
}

function contextRequireCompactionTokens(windowSize = contextWindowForActiveModel()) {
  const softMax = effectiveSoftMaxTokens(windowSize);
  const output = Math.min(maxOutputTokensForModel(), Math.max(2048, Math.floor(windowSize * 0.5)));
  const reserve = output + Math.min(8192, Math.floor(windowSize * 0.05));
  return COMPACTION.contextRequireCompactionTokens(softMax, windowSize, reserve);
}

function updateComposerMeta() {
  const toolBits = [];
  if (state.settings.webEnabled) toolBits.push('Web');
  if (state.settings.fileEnabled) toolBits.push('Files');
  if (state.settings.agentEnabled) toolBits.push('Agent');
  const toolMeta = toolBits.length ? ` · Tools: ${toolBits.join(' + ')}` : '';
  const chat = activeChat();
  const windowSize = contextWindowForActiveModel();
  const softMax = effectiveSoftMaxTokens(windowSize);
  const checkinAt = contextCheckinTokens(windowSize);
  const requireAt = contextRequireCompactionTokens(windowSize);
  const tokens = chat ? estimateContextTokens(chat) : 0;
  const reduction = chat ? contextReductionTokens(chat) : 0;
  const compactionRecord = chat ? state.compactions.get(chat.id) || null : null;
  const compactionPhase = compactionRecord ? compactionRecord.phase : '';
  const compactionStatus = compactionPhase === 'checking'
    ? ' · checking context…'
    : compactionRecord
      ? ' · compacting…'
      : '';
  const reductionText = reduction > 0 ? ` (-${formatTokenCount(reduction)})` : '';
  const contextText = `${formatTokenCount(tokens)} / ${formatTokenCount(windowSize)}${reductionText}`;
  els.composerMeta.textContent = `${contextText}${compactionStatus}${toolMeta}`;
  els.composerMeta.classList.toggle('warn', Boolean(compactionRecord));
  if (chat) {
    const usageLines = `${formatTokenCount(tokens)} of ${formatTokenCount(windowSize)} token context is used.\n${reduction > 0 ? `${formatTokenCount(reduction)} tokens reduced during compaction.` : ''}`;
    const runningNote = compactionPhase === 'checking'
      ? ' Checking whether to compress older context in the background.'
      : compactionRecord
        ? ' Compaction is running in the background.'
        : '';
    const detailLine = `Background compaction check-in starts at ${formatTokenCount(checkinAt)} tokens (80% of the ${formatTokenCount(softMax)}-token soft max); the model decides whether and how much to compress. Compaction is required at ${formatTokenCount(requireAt)} tokens.${runningNote}`;
    els.composerMeta.title = `${usageLines}\n${detailLine}`;
  } else {
    els.composerMeta.title = 'Estimated context usage for the active chat.';
  }
}

function normalizeLocalModels(rawData, port) {
  const seen = new Set();
  const models = [];
  for (const item of Array.isArray(rawData) ? rawData : []) {
    const rawId = item && typeof item.id === 'string' && item.id.trim()
      ? item.id.trim()
      : item && typeof item.name === 'string' && item.name.trim()
        ? item.name.trim()
        : '';
    if (!rawId || seen.has(rawId)) continue;
    const displayName = (item && typeof item.name === 'string' && item.name.trim()) || rawId;
    const rawContext = Number(
      item.context_length
      || item.max_model_len
      || (item.meta && item.meta.n_ctx_train)
      || 0,
    );
    const rawMaxOut = Number(item.max_output_tokens || item.max_completion_tokens || 0);
    models.push({
      id: `local:${rawId}`,
      apiId: rawId,
      name: `${displayName} (Local)`,
      description: `Local model on 127.0.0.1:${port}`,
      efforts: ['low', 'high', 'max'],
      context: Number.isFinite(rawContext) && rawContext > 0 ? Math.floor(rawContext) : null,
      maxOutput: Number.isFinite(rawMaxOut) && rawMaxOut > 0 ? Math.floor(rawMaxOut) : DEFAULT_MAX_OUTPUT_TOKENS,
      isLocal: true,
      localPort: String(port),
    });
    seen.add(rawId);
  }
  return models;
}

function chatTargetForModel(modelId = state.settings.model) {
  const model = modelById(modelId);
  if (model && model.isLocal && model.localPort) {
    return {
      isLocal: true,
      localPort: model.localPort,
      apiModel: model.apiId || model.id,
      apiBase: '',
    };
  }
  return {
    isLocal: false,
    localPort: '',
    apiModel: model ? (model.apiId || model.id) : modelId,
    apiBase: state.settings.apiBase,
  };
}

function canSendWithCurrentModel() {
  return Boolean(state.settings.hasKey) || chatTargetForModel().isLocal;
}

let localModelsRefreshPromise = null;

function localModelsSignature(models) {
  return models.map((m) => `${m.id}\0${m.name}\0${m.localPort || ''}`).join('\n');
}

async function refreshLocalModels() {
  if (!bridge || typeof bridge.listLocalModels !== 'function') return;
  const localPort = normalizeLocalPort(state.settings.localPort);
  if (!localPort) return;
  if (localModelsRefreshPromise) return localModelsRefreshPromise;
  localModelsRefreshPromise = (async () => {
    let localResult = null;
    try {
      localResult = await bridge.listLocalModels(localPort);
    } catch {
      return;
    }
    if (normalizeLocalPort(state.settings.localPort) !== localPort) return;
    const nextLocal = localResult && localResult.ok && Array.isArray(localResult.data)
      ? normalizeLocalModels(localResult.data, localPort)
      : [];
    const prevLocal = state.models.filter((m) => m.isLocal);
    if (localModelsSignature(prevLocal) === localModelsSignature(nextLocal)) return;
    const remoteModels = state.models.filter((m) => !m.isLocal);
    const baseModels = remoteModels.length ? remoteModels : FALLBACK_MODELS.map((m) => ({ ...m }));
    state.models = baseModels.concat(nextLocal);
    let changed = false;
    if (!state.models.some((m) => m.id === state.settings.model)) {
      state.settings.model = state.models[0].id;
      changed = true;
    }
    const before = state.settings.reasoning;
    ensureReasoningSupported();
    if (before !== state.settings.reasoning) changed = true;
    if (changed) saveSettings();
    syncHeaderControls();
  })().finally(() => {
    localModelsRefreshPromise = null;
  });
  return localModelsRefreshPromise;
}

async function refreshModels() {
  if (!bridge) return;
  const localPort = normalizeLocalPort(state.settings.localPort);
  const [remoteOutcome, localOutcome] = await Promise.allSettled([
    bridge.listModels({ apiBase: state.settings.apiBase }),
    localPort && typeof bridge.listLocalModels === 'function'
      ? bridge.listLocalModels(localPort)
      : Promise.resolve({ ok: true, data: [], port: null }),
  ]);

  const remoteResult = remoteOutcome.status === 'fulfilled' ? remoteOutcome.value : null;
  const localResult = localOutcome.status === 'fulfilled' ? localOutcome.value : null;
  const remoteModels = remoteResult && remoteResult.ok && Array.isArray(remoteResult.data) && remoteResult.data.length
    ? normalizeModels(remoteResult.data)
    : state.models.filter((m) => !m.isLocal);
  const baseModels = remoteModels.length ? remoteModels : FALLBACK_MODELS.map((m) => ({ ...m }));
  const localModels = localPort && localResult && localResult.ok && Array.isArray(localResult.data)
    ? normalizeLocalModels(localResult.data, localPort)
    : [];

  state.models = baseModels.concat(localModels);
  let changed = false;
  if (!state.models.some((m) => m.id === state.settings.model)) {
    state.settings.model = state.models[0].id;
    changed = true;
  }
  const before = state.settings.reasoning;
  ensureReasoningSupported();
  if (before !== state.settings.reasoning) changed = true;
  if (changed) saveSettings();
  syncHeaderControls();
  queueAutoCompaction(activeChat());
  if (els.settingsDialog.open) {
    // Do not overwrite a draft the user is editing inside the modal.
  }
}


// ---------------------------------------------------------------------
// Markdown renderer (small, safe subset)
// ---------------------------------------------------------------------

// ---------------------------------------------------------------------
// Empty state & model header
// ---------------------------------------------------------------------
function updateEmptyState() {
  const hasKey = Boolean(state.settings.hasKey);
  els.setupCard.hidden = hasKey;
  els.emptySub.textContent = hasKey
    ? 'Pick a model, ask anything, or bring a file. Zero Data Retention servers.'
    : 'Add your Isoquant API key to start. Zero Data Retention servers.';
}

// ---------------------------------------------------------------------
// Rendering messages
// ---------------------------------------------------------------------
function errorPresentation(error) {
  const status = Number(error && error.status) || 0;
  const code = (error && error.code) || '';
  const raw = String((error && error.message) || '').trim();
  let title;
  let detail = '';
  if (code === 'incomplete_response') {
    title = 'The response was cut off.';
  } else if (code === 'empty_response') {
    title = 'Isoquant returned an empty response.';
    detail = '';
  } else {
    switch (status) {
      case 400: title = 'Isoquant couldn’t process that request.'; break;
      case 401: title = code === 'missing_api_key' ? 'Add your Isoquant API key to start.' : 'Your Isoquant API key wasn’t accepted.'; break;
      case 402: title = 'Your Isoquant account is out of credit.'; break;
      case 403: title = 'This API key doesn’t have access to that model.'; break;
      case 404: title = 'That model or endpoint wasn’t found.'; break;
      case 413: title = 'That request is too large.'; break;
      case 429: title = 'Isoquant is at capacity right now.'; break;
      case 500:
      case 502:
      case 503:
      case 504: title = 'Isoquant had a temporary problem.'; break;
      default: title = status ? 'Isoquant couldn’t complete the request.' : 'Couldn’t reach Isoquant.';
    }
    detail = raw && raw !== title ? raw : '';
  }
  return { title, detail, status, code };
}

function errorShowsSettings(error) {
  const status = Number(error && error.status) || 0;
  const code = (error && error.code) || '';
  return status === 401 || status === 402 || status === 403 || code === 'missing_api_key';
}

function errorCanRetry(error, isLast) {
  if (!isLast) return false;
  const p = errorPresentation(error);
  return !(p.status === 401 || p.status === 402 || p.status === 403);
}

function buildErrorCard(error, isLast, readOnly = false) {
  const p = errorPresentation(error);
  const card = document.createElement('div');
  card.className = 'error-card';

  const title = document.createElement('p');
  title.className = 'error-title';
  title.textContent = p.title;
  card.appendChild(title);

  if (p.detail) {
    const detail = document.createElement('p');
    detail.className = 'error-detail';
    detail.textContent = p.detail;
    card.appendChild(detail);
  }

  if (error && error.requestId) {
    const meta = document.createElement('div');
    meta.className = 'error-meta';
    meta.textContent = `Request ID: ${error.requestId}`;
    card.appendChild(meta);
  }

  const actions = [];
  if (!readOnly && errorCanRetry(error, isLast)) {
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.className = 'btn btn-secondary btn-sm btn-retry';
    retry.title = 'Try this request again';
    retry.innerHTML = `${ICONS.refresh}<span>Try again</span>`;
    actions.push(retry);
  }
  if (errorShowsSettings(error)) {
    const settings = document.createElement('button');
    settings.type = 'button';
    settings.className = `btn btn-sm ${actions.length ? 'btn-ghost' : 'btn-secondary'} btn-open-settings`;
    settings.textContent = p.code === 'missing_api_key' ? 'Add API key' : 'Open settings';
    settings.title = p.code === 'missing_api_key' ? 'Add your Isoquant API key' : 'Open settings';
    actions.push(settings);
  }
  if (actions.length) {
    const row = document.createElement('div');
    row.className = 'error-actions';
    row.append(...actions);
    card.appendChild(row);
  }
  return card;
}

function buildUserRow(msg) {
  const row = document.createElement('div');
  row.className = 'msg user';
  row.dataset.id = msg.id;
  const bubble = document.createElement('div');
  bubble.className = 'bubble';

  if (msg.content) {
    const text = document.createElement('div');
    text.className = 'user-text';
    text.textContent = msg.content;
    bubble.appendChild(text);
  }

  const attachments = (msg.attachments || []).filter((a) => hasAttachmentPayload(a));
  if (attachments.length) {
    const wrap = document.createElement('div');
    wrap.className = 'user-attachments';
    for (const att of attachments) {
      if (att.kind === 'image') {
        const images = attachmentImageList(att);
        if (!images.length) continue;
        const frame = document.createElement('div');
        frame.className = `user-image${att.format === 'pdf' ? ' user-pdf-scan' : ''}`;
        const img = document.createElement('img');
        img.src = images[0].dataUrl;
        img.alt = att.name || (att.format === 'pdf' ? 'Scanned PDF' : 'Attached image');
        img.loading = 'lazy';
        frame.appendChild(img);
        if (att.format === 'pdf' && (images.length > 1 || (Number(att.pages) || 1) > 1)) {
          const badge = document.createElement('span');
          badge.className = 'scan-badge';
          const totalPages = Math.max(images.length, Number(att.pages) || images.length);
          badge.textContent = images.length < totalPages
            ? `${images.length} of ${totalPages} pages`
            : `${images.length} ${images.length === 1 ? 'page' : 'pages'}`;
          frame.appendChild(badge);
        }
        wrap.appendChild(frame);
      } else {
        const chip = document.createElement('div');
        chip.className = 'user-file';
        chip.title = att.name || 'Attached file';
        chip.innerHTML = ICONS.file;
        const name = document.createElement('span');
        name.textContent = att.name || 'Attached file';
        chip.appendChild(name);
        if (att.format === 'pdf') {
          const pages = Math.max(1, Number(att.pages) || 1);
          const meta = document.createElement('small');
          meta.textContent = `PDF · ${pages} ${pages === 1 ? 'page' : 'pages'}`;
          chip.appendChild(meta);
        }
        wrap.appendChild(chip);
      }
    }
    bubble.appendChild(wrap);
  }
  row.appendChild(bubble);
  return row;
}

function parseToolArguments(raw) {
  if (raw && typeof raw === 'object') return raw;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return {};
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

const TOOL_TITLE_PARSE_LIMIT = 4096;

function parsePartialToolArguments(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const out = {};
  const pattern = /"((?:[^"\\]|\\.)+)"\s*:\s*(?:"((?:[^"\\]|\\.)*)"|(-?\d+(?:\.\d+)?)|(true|false))/g;
  let match;
  while ((match = pattern.exec(raw))) {
    try {
      const key = JSON.parse(`"${match[1]}"`);
      let value;
      if (match[2] !== undefined) value = JSON.parse(`"${match[2]}"`);
      else if (match[3] !== undefined) value = Number(match[3]);
      else value = match[4] === 'true';
      out[key] = value;
    } catch {
      // Ignore a malformed partial field and keep scanning.
    }
  }
  return Object.keys(out).length ? out : null;
}

function toolDisplayTitle(name, rawArgs, options) {
  const rawText = typeof rawArgs === 'string' ? rawArgs : '';
  // Titles only need the first few fields; avoid repeatedly scanning a
  // huge streaming `content` or `old_string` argument on every token.
  // Once arguments are complete, parse the full payload so summaries such
  // as file_write sizes reflect the entire content rather than a prefix.
  const complete = Boolean(options && options.complete);
  const bounded = !complete && rawText.length > TOOL_TITLE_PARSE_LIMIT
    ? rawText.slice(0, TOOL_TITLE_PARSE_LIMIT)
    : rawText;
  const parsed = parseToolArguments(bounded);
  const args = parsed && typeof parsed === 'object'
    ? parsed
    : parsePartialToolArguments(bounded) || {};
  const tool = typeof name === 'string' ? name : '';
  {
    const text = (key, max = 90) => {
      const value = args[key];
      return typeof value === 'string' ? clampText(value, max) : '';
    };
    const lineRange = (label) => {
      const rawOffset = Number(args.offset);
      const rawLimit = Number(args.limit);
      const hasOffset = Number.isFinite(rawOffset) && rawOffset > 1;
      const hasLimit = Number.isFinite(rawLimit) && rawLimit > 0;
      if (!hasOffset && !hasLimit) return label;
      const start = Math.max(1, Math.floor(rawOffset || 1));
      if (hasLimit) return `${label} · lines ${start}–${start + Math.floor(rawLimit) - 1}`;
      return `${label} · from line ${start}`;
    };
    switch (tool) {
      case 'file_list': {
        const path = text('path') || 'Workspace root';
        const depth = Number(args.depth);
        return Number.isFinite(depth) && depth > 0 ? `${path} · depth ${Math.floor(depth)}` : path;
      }
      case 'file_glob': {
        const pattern = text('pattern') || '(empty pattern)';
        const where = text('path');
        return `${pattern}${where ? ` in ${where}` : ''}`;
      }
      case 'file_read':
        return lineRange(text('path') || '(missing path)');
      case 'file_info':
        return text('path') || '(missing path)';
      case 'file_diff':
        return `${text('path_a') || '?'} ↔ ${text('path_b') || '?'}`;
      case 'file_check_syntax':
      case 'file_check': {
        const path = text('path') || '(missing path)';
        const language = text('language');
        return language ? `${path} · ${language}` : path;
      }
      case 'file_attach':
        return text('path') || '(missing path)';
      case 'file_search': {
        const pattern = text('pattern') || '(empty pattern)';
        const where = text('path');
        const include = text('include');
        return `${pattern}${where ? ` in ${where}` : ''}${include ? ` · ${include}` : ''}`;
      }
      case 'file_write': {
        const path = text('path') || '(missing path)';
        const size = typeof args.content === 'string' ? args.content.length : 0;
        return `${path} · ${formatBytes(size)}`;
      }
      case 'file_edit': {
        const path = text('path') || '(missing path)';
        const old = text('old_string', 50);
        const suffix = args.replace_all ? ' · replace all' : '';
        return `${path}${old ? ` · ${old}` : ''}${suffix}`;
      }
      case 'file_patch': {
        const path = text('path') || '(missing path)';
        const count = Array.isArray(args.edits) ? args.edits.length : 0;
        return `${path} · ${count} edit${count === 1 ? '' : 's'}`;
      }
      case 'file_move':
      case 'file_convert':
        return `${text('source') || '?'} → ${text('destination') || '?'}`;
      case 'web_search':
        return text('query') || '(empty query)';
      case 'web_fetch':
        return text('url') || '(missing URL)';
      case 'web_download':
        return `${text('url') || '?'} → ${text('path') || '?'}`;
      case 'time_now':
        return 'Current local time';
      case 'skill_read':
        return text('name') || text('id') || 'Read skill';
      case 'skill_apply':
        return text('name') || text('id') || 'Apply skill';
      case 'skill_unapply':
        return text('name') || text('id') || 'Clear applied skills';
      case 'memory_read': {
        const section = text('section') || 'searchable';
        const label = section === 'core' ? 'Core Memories' : section === 'all' ? 'All Memories' : 'Searchable Memories';
        return lineRange(label);
      }
      case 'memory_search':
        return text('query') || '(empty query)';
      case 'memory_add': {
        const section = text('section') === 'core' ? 'Core Memories' : 'Searchable Memories';
        const snippet = text('content', 90);
        return snippet ? `${section} · ${snippet}` : section;
      }
      case 'memory_replace':
        return text('old_string') || '(empty replacement)';
      case 'memory_write':
        return 'Rewrite MEMORY.md';
      case 'persona_list':
        return 'List personas';
      case 'persona_read':
        return text('name') || text('id') || 'Active persona';
      case 'persona_add':
        return text('name') || 'New persona';
      case 'persona_edit':
        return text('new_name') || text('name') || text('id') || 'Active persona';
      case 'cron_create': {
        const jobName = text('name');
        const timing = text('schedule') || text('run_at');
        return [jobName, timing].filter(Boolean).join(' · ') || text('prompt') || 'New scheduled job';
      }
      case 'cron_list':
        return 'All scheduled jobs';
      case 'cron_update': {
        const job = text('name') || text('id');
        const timing = text('schedule') || text('run_at');
        return [job, timing].filter(Boolean).join(' · ') || 'Update scheduled job';
      }
      case 'cron_delete':
        return text('name') || text('id') || 'Delete scheduled job';
      case 'cron_run_now':
        return text('name') || text('id') || 'Run scheduled job now';
      case 'notify_user':
        return text('title') || text('body') || 'Notification';
    }
    const preferred = ['title', 'name', 'query', 'path', 'url', 'pattern', 'content'];
    for (const key of preferred) {
      const value = text(key);
      if (value) return value;
    }
  }
  // While arguments are still streaming (or are not valid JSON), never
  // surface raw JSON as the collapsed tool-card title.
  if (tool) return clampText(tool.replace(/_/g, ' '), 110);
  return '';
}

function callDisplayTitle(call) {
  const stored = call && typeof call.displayTitle === 'string' ? call.displayTitle.trim() : '';
  if (stored) return stored;
  return toolDisplayTitle(call && call.name, call && call.arguments);
}

function formatToolArgs(raw) {
  const parsed = parseToolArguments(raw);
  if (parsed) {
    let text;
    try {
      text = JSON.stringify(parsed, null, 2);
    } catch {
      text = String(raw || '');
    }
    return text.length > 6000 ? `${text.slice(0, 6000)}\n…` : text;
  }
  const text = typeof raw === 'string' ? raw : '';
  return text.length > 6000 ? `${text.slice(0, 6000)}\n…` : text || '{}';
}

function previewToolResult(text) {
  const value = String(text || '');
  if (value.length <= 4000) return value;
  return `${value.slice(0, 4000)}\n… [${value.length - 4000} more characters]`;
}

function buildAttachmentImageParts(attachments) {
  const parts = [];
  for (const att of Array.isArray(attachments) ? attachments : []) {
    if (!att || att.kind !== 'image') continue;
    const images = attachmentImageList(att);
    if (!images.length) continue;
    const safeName = String(att.name || 'attachment').replace(/[<>\r\n"]/g, '_');
    if (att.format === 'pdf') {
      const pages = Math.max(images.length, Number(att.pages) || images.length);
      const note = att.truncated ? `, first ${images.length} page images included` : '';
      parts.push({
        type: 'text',
        text: `Attached scanned PDF (${pages} ${pages === 1 ? 'page' : 'pages'}${note}): ${safeName}`,
      });
      for (const image of images) {
        if (images.length > 1) parts.push({ type: 'text', text: `Page ${image.page}:` });
        parts.push({ type: 'image_url', image_url: { url: image.dataUrl } });
      }
    } else {
      parts.push({ type: 'text', text: `Attached image: ${safeName}` });
      parts.push({ type: 'image_url', image_url: { url: images[0].dataUrl } });
    }
  }
  return parts;
}

function buildAttachmentUserTurn(attachments) {
  const parts = buildAttachmentImageParts(attachments);
  return parts.length ? { role: 'user', content: parts } : null;
}

function pendingToolCallUiEntries(stream) {
  const entries = stream && Array.isArray(stream.pendingToolCalls) ? stream.pendingToolCalls : [];
  const out = [];
  const turnContent = stream && typeof stream.content === 'string'
    ? stream.content.slice(Number.isFinite(stream.turnStartContent) ? stream.turnStartContent : 0)
    : '';
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    if (!entry || typeof entry !== 'object') continue;
    const name = typeof entry.name === 'string' ? entry.name.trim() : '';
    const args = typeof entry.arguments === 'string' ? entry.arguments : '';
    if (!name && !args) continue;
    const displayTitle = typeof entry.displayTitle === 'string' && entry.displayTitle.trim()
      ? entry.displayTitle.trim()
      : name ? toolDisplayTitle(name, args) : '';
    const item = {
      id: entry.id ? `pending-${entry.id}` : `pending-${index}`,
      name: name || 'Tool call',
      displayTitle,
      arguments: args,
      result: '',
      status: 'preparing',
      isError: false,
      reasoningAt: stream.reasoning ? stream.reasoning.length : 0,
    };
    if (!out.length && turnContent.trim()) item.beforeText = turnContent;
    out.push(item);
  }
  return out;
}

function displayToolCallsForStream(stream) {
  const base = stream && stream.msg && Array.isArray(stream.msg.toolCalls) ? stream.msg.toolCalls : [];
  return base.concat(pendingToolCallUiEntries(stream));
}

function toolCardSignature(call) {
  const args = typeof call.arguments === 'string' ? call.arguments : '';
  const res = typeof call.result === 'string' ? call.result : '';
  return [
    call.id || '',
    call.name || '',
    callDisplayTitle(call),
    call.status || '',
    call.isError ? 1 : 0,
    args.length,
    args.slice(-48),
    res.length,
    res.slice(-48),
    (call.attachments || []).map((a) => attachmentImageList(a).length).join(','),
  ].join('\0');
}

function renderToolCardBody(card, call) {
  const body = $('.tool-card-body', card);
  if (!body || !call) return;
  body.innerHTML = '';
  const addSection = (label, text) => {
    const wrap = document.createElement('div');
    const k = document.createElement('div');
    k.className = 'tc-k';
    k.textContent = label;
    const pre = document.createElement('pre');
    pre.className = 'tc-pre';
    pre.textContent = text;
    wrap.append(k, pre);
    body.appendChild(wrap);
  };
  addSection('Arguments', formatToolArgs(call.arguments));
  if ((call.status !== 'running' && call.status !== 'preparing') || call.result) {
    addSection('Result', previewToolResult(call.result || '(no output)'));
  }
  const images = [];
  for (const att of call.attachments || []) {
    for (const image of attachmentImageList(att)) images.push(image);
  }
  if (images.length) {
    const wrap = document.createElement('div');
    wrap.className = 'tc-attachments';
    for (const image of images.slice(0, 20)) {
      const img = document.createElement('img');
      img.src = image.dataUrl;
      img.alt = 'Attached image preview';
      img.loading = 'lazy';
      wrap.appendChild(img);
    }
    body.appendChild(wrap);
  }
  card.dataset.bodySig = toolCardSignature(call);
}

function updateToolCard(card, call) {
  card._call = call;
  const sig = toolCardSignature(call);
  if (card.dataset.sig === sig) {
    if (card.open && card.dataset.bodySig !== sig) renderToolCardBody(card, call);
    return card;
  }

  const activeClass = call.status === 'running' || call.status === 'preparing' ? call.status : '';
  card.className = `tool-card ${activeClass}${call.isError ? ' error' : ''}`;
  card.dataset.callId = call.id || '';
  if (call.status === 'preparing') card.open = false;

  const nameEl = $('.tc-name', card);
  const titleEl = $('.tc-title', card);
  const statusEl = $('.tc-status', card);
  if (nameEl) nameEl.textContent = call.name;
  if (titleEl) titleEl.textContent = callDisplayTitle(call);
  if (statusEl) {
    const statusText = call.status === 'preparing'
      ? 'Preparing…'
      : call.status === 'running' ? 'Running…' : call.isError ? 'Failed' : '';
    statusEl.textContent = statusText;
    statusEl.hidden = !statusText;
  }

  // Collapsed card bodies are expensive to rebuild and invisible; defer
  // them until the user expands the card (or the card is already open).
  if (card.open) renderToolCardBody(card, call);
  card.dataset.sig = sig;
  return card;
}

function createCollapseBar(label, onCollapse) {
  const bar = document.createElement('button');
  bar.type = 'button';
  bar.className = 'collapse-bar';
  bar.title = label;
  bar.setAttribute('aria-label', label);
  bar.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    onCollapse();
  });
  return bar;
}

function createToolCard(call, isOpen) {
  const card = document.createElement('details');
  card.open = Boolean(isOpen);
  card.addEventListener('click', (event) => {
    if (card.classList.contains('preparing')) event.preventDefault();
  });
  card.addEventListener('toggle', () => {
    if (card.classList.contains('preparing') && card.open) {
      card.open = false;
    } else if (card.open && card._call) {
      renderToolCardBody(card, card._call);
    }
    if (typeof card._syncCollapseBarLabel === 'function') card._syncCollapseBarLabel();
  });

  const csum = document.createElement('summary');
  const nameEl = document.createElement('span');
  nameEl.className = 'tc-name';
  const titleEl = document.createElement('span');
  titleEl.className = 'tc-title';
  const statusEl = document.createElement('span');
  statusEl.className = 'tc-status';
  statusEl.hidden = true;
  csum.append(nameEl, titleEl, statusEl);
  card.appendChild(csum);
  const collapseBar = createCollapseBar('Collapse tool details', () => {
    if (!card.open && card.classList.contains('preparing')) return;
    card.open = !card.open;
  });
  card.appendChild(collapseBar);
  card._syncCollapseBarLabel = () => {
    const label = card.open ? 'Collapse tool details' : 'Expand tool details';
    collapseBar.title = label;
    collapseBar.setAttribute('aria-label', label);
  };
  card._syncCollapseBarLabel();

  const body = document.createElement('div');
  body.className = 'tool-card-body';
  card.appendChild(body);
  return updateToolCard(card, call);
}

function buildActivityBlocks(reasoningText, toolCalls, finalContent) {
  const text = typeof reasoningText === 'string' ? reasoningText : '';
  const calls = Array.isArray(toolCalls) ? toolCalls : [];
  const blocks = [];
  let current = null;
  const flush = () => {
    if (current && current.events.length) blocks.push(current);
    current = null;
  };
  const pushEvent = (event) => {
    if (event.kind === 'content') {
      flush();
      if (event.text) blocks.push({ kind: 'content', text: event.text, final: Boolean(event.final) });
      return;
    }
    if (event.kind === 'tools') {
      flush();
      blocks.push({ kind: 'tools', items: event.items });
      return;
    }
    if (!current) {
      current = { kind: 'reasoning', events: [], hasReasoning: true };
    }
    if (event.text) current.events.push(event);
  };

  let cursor = 0;
  let index = 0;
  while (index < calls.length) {
    const call = calls[index];
    const rawAnchor = Number.isFinite(call.reasoningAt) ? call.reasoningAt : text.length;
    const anchor = Math.max(cursor, Math.min(text.length, Math.floor(rawAnchor)));
    if (anchor > cursor) {
      pushEvent({ kind: 'reasoning', text: text.slice(cursor, anchor), start: cursor, end: anchor });
      cursor = anchor;
    }
    const group = [call];
    index += 1;
    while (index < calls.length) {
      const next = calls[index];
      if (typeof next.beforeText === 'string' && next.beforeText.trim()) break;
      const nextRaw = Number.isFinite(next.reasoningAt) ? next.reasoningAt : text.length;
      const nextAnchor = Math.max(cursor, Math.min(text.length, Math.floor(nextRaw)));
      if (nextAnchor !== anchor) break;
      group.push(next);
      index += 1;
    }
    const before = typeof group[0].beforeText === 'string' ? group[0].beforeText : '';
    if (before.trim()) pushEvent({ kind: 'content', text: before });
    pushEvent({ kind: 'tools', items: group });
  }
  if (cursor < text.length) {
    pushEvent({ kind: 'reasoning', text: text.slice(cursor), start: cursor, end: text.length });
  }
  if (finalContent) pushEvent({ kind: 'content', text: finalContent, final: true });
  flush();
  return blocks;
}

function updateReasoningDetailsOpen(details, open) {
  const next = Boolean(open);
  details._lastReportedOpen = next;
  if (details.open !== next) details.open = next;
  if (details._collapseBar) {
    const label = next ? 'Collapse reasoning' : 'Expand reasoning';
    details._collapseBar.title = label;
    details._collapseBar.setAttribute('aria-label', label);
  }
}

function createReasoningDetails(msg, chat) {
  const details = document.createElement('details');
  details.className = 'reasoning';
  details.hidden = true;
  const summary = document.createElement('summary');
  summary.innerHTML = `<span class="r-spark">${ICONS.sparkle}</span><span class="r-label">Reasoning</span><span class="r-chev">${ICONS.chevronRight}</span>`;
  details.appendChild(summary);
  const collapseBar = createCollapseBar('Expand reasoning', () => {
    const next = !details.open;
    if (next && typeof details._syncBody === 'function') details._syncBody();
    updateReasoningDetailsOpen(details, next);
    state.openReasoning.set(details.dataset.blockKey || msg.id, next);
    if (next) keepExpandedReasoningInView();
  });
  details._collapseBar = collapseBar;
  details.appendChild(collapseBar);
  const body = document.createElement('div');
  body.className = 'reasoning-body';
  details.appendChild(body);
  details._lastReportedOpen = false;

  summary.addEventListener('click', (event) => {
    event.preventDefault();
    const next = !details.open;
    if (next && typeof details._syncBody === 'function') details._syncBody();
    updateReasoningDetailsOpen(details, next);
    state.openReasoning.set(details.dataset.blockKey || msg.id, next);
    if (next) keepExpandedReasoningInView();
  });

  details.addEventListener('toggle', () => {
    if (details.open === details._lastReportedOpen) return;
    details._lastReportedOpen = details.open;
    const open = details.open;
    const blockKey = details.dataset.blockKey || msg.id;
    state.openReasoning.set(blockKey, open);
  });

  return details;
}

function renderToolListItems(list, items, existingCards) {
  for (let j = 0; j < items.length; j += 1) {
    const item = items[j];
    const callId = item.id || '';
    let card = callId ? existingCards.get(callId) || null : null;
    if (card) {
      existingCards.delete(callId);
      updateToolCard(card, item);
    } else {
      card = createToolCard(item, false);
    }
    if (list.children[j] !== card) {
      list.insertBefore(card, list.children[j] || null);
    }
  }
  while (list.children.length > items.length) {
    list.lastElementChild.remove();
  }
}

function renderReasoningDetailsBody(container, block) {
  const events = block.events;
  for (let i = 0; i < events.length; i += 1) {
    const event = events[i];
    const current = container.children[i] || null;
    let segment = current && current.classList.contains('reasoning-text') ? current : null;
    if (!segment) {
      segment = document.createElement('div');
      container.insertBefore(segment, current);
    }
    if (segment.className !== 'reasoning-text') segment.className = 'reasoning-text';
    if (segment.textContent !== event.text) segment.textContent = event.text;
  }
  while (container.children.length > events.length) {
    container.lastElementChild.remove();
  }
}

function renderAssistantActivity(container, blocks, options) {
  if (!container) return;
  const streaming = Boolean(options.streaming);
  const existingCards = new Map();
  $$('.tool-card', container).forEach((node) => {
    const id = node.dataset.callId;
    if (id && !existingCards.has(id)) existingCards.set(id, node);
  });

  let activeReasoningIndex = -1;
  if (streaming) {
    if (options.stream && options.stream.phase === 'continuing') {
      for (let i = blocks.length - 1; i >= 0; i -= 1) {
        if (blocks[i].kind === 'reasoning') {
          activeReasoningIndex = i;
          break;
        }
      }
    } else if (blocks.length && blocks[blocks.length - 1].kind === 'reasoning') {
      activeReasoningIndex = blocks.length - 1;
    }
  }

  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i];
    const current = container.children[i] || null;
    if (block.kind === 'reasoning') {
      const isActiveReasoning = streaming && i === activeReasoningIndex;
      let details = current && current.classList.contains('reasoning') ? current : null;
      if (!details) {
        details = createReasoningDetails(options.msg, options.chat);
        container.insertBefore(details, current);
      }
      details.hidden = false;
      const label = $('.r-label', details);
      if (label) {
        const labelText = isActiveReasoning
          ? options.stream && options.stream.phase === 'continuing' ? 'Continuing…' : 'Reasoning…'
          : 'Reasoning';
        if (label.textContent !== labelText) label.textContent = labelText;
      }
      if (details.classList.contains('streaming') !== isActiveReasoning) {
        details.classList.toggle('streaming', isActiveReasoning);
      }
      const firstEvent = Array.isArray(block.events) && block.events.length ? block.events[0] : null;
      const reasoningStart = firstEvent && Number.isFinite(firstEvent.start) ? Math.floor(firstEvent.start) : i;
      const blockKey = `${options.msg.id}:r:${reasoningStart}`;
      if (details.dataset.blockKey !== blockKey) details.dataset.blockKey = blockKey;
      let open = false;
      if (state.openReasoning.has(blockKey)) {
        open = Boolean(state.openReasoning.get(blockKey));
      } else {
        state.openReasoning.set(blockKey, false);
      }
      if (details._lastReportedOpen !== open || details.open !== open) {
        updateReasoningDetailsOpen(details, open);
      }
      const events = Array.isArray(block.events) ? block.events : [];
      const lastEvent = events.length ? events[events.length - 1] : null;
      const lastText = lastEvent && typeof lastEvent.text === 'string' ? lastEvent.text : '';
      const newlineCount = (lastText.match(/\n/g) || []).length;
      const lineKey = `${events.length}:${newlineCount}`;
      const bodyKey = `${options.msg.id}:${reasoningStart}:${lineKey}`;
      const syncBody = () => {
        renderReasoningDetailsBody($('.reasoning-body', details), block);
        details._bodyLineKey = lineKey;
        details.dataset.bodySig = bodyKey;
      };
      details._syncBody = syncBody;
      // While a block is collapsed and streaming, defer body updates until
      // the text reaches a new line (or the user opens the block).
      if (open || !streaming || details.dataset.bodySig !== bodyKey) syncBody();
    } else if (block.kind === 'tools') {
      let list = current && current.classList.contains('tool-list') ? current : null;
      if (!list) {
        list = document.createElement('div');
        list.className = 'tool-list';
        container.insertBefore(list, current);
      }
      list.hidden = false;
      renderToolListItems(list, block.items, existingCards);
    } else {
      let md = current && current.classList.contains('md') ? current : null;
      if (!md) {
        md = document.createElement('div');
        md.className = 'md';
        container.insertBefore(md, current);
      }
      md.hidden = false;
      if (md._sourceText !== block.text) {
        md.innerHTML = renderMarkdown(block.text);
        md._sourceText = block.text;
      }
      md.classList.toggle('streaming', streaming && Boolean(block.final));
    }
  }
  while (container.children.length > blocks.length) {
    container.lastElementChild.remove();
  }
}

function buildAssistantRow(msg, chat, isLast) {
  const stream = state.streams.get(chat.id) || null;
  const readOnly = isReadOnlyChat(chat);
  const isStreamingMsg = Boolean(stream && stream.msg.id === msg.id);
  const row = document.createElement('div');
  row.className = `msg assistant${msg.error && !msg.content ? ' error' : ''}${isLast ? ' is-latest' : ''}`;
  row.dataset.id = msg.id;

  const avatar = document.createElement('div');
  avatar.className = 'avatar';
  avatar.innerHTML = ICONS.mark;
  row.appendChild(avatar);

  const body = document.createElement('div');
  body.className = 'msg-body';

  const activity = document.createElement('div');
  activity.className = 'assistant-activity';
  body.appendChild(activity);

  const typing = document.createElement('div');
  typing.className = 'typing';
  typing.hidden = true;
  typing.innerHTML = '<span class="typing-dots"><i></i><i></i><i></i></span><span class="typing-label">Connecting…</span>';
  body.appendChild(typing);

  const note = document.createElement('div');
  note.className = 'msg-note';
  note.hidden = true;
  body.appendChild(note);

  if (isStreamingMsg) {
    const hasReasoning = Boolean(msg.reasoning);
    const pendingCalls = pendingToolCallUiEntries(stream);
    const toolCalls = displayToolCallsForStream(stream);
    const preparingCall = toolCalls.find((call) => call.status === 'preparing');
    const hasRunningTool = toolCalls.some((call) => call.status === 'running');
    const hasActiveTool = hasRunningTool || Boolean(preparingCall);
    const blocks = buildActivityBlocks(msg.reasoning || '', toolCalls, pendingCalls.length ? '' : (msg.content || ''));
    renderAssistantActivity(activity, blocks, {
      streaming: true,
      stream,
      msg,
      chat,
    });
    typing.hidden = hasReasoning || Boolean(msg.content) || hasActiveTool;
    $('.typing-label', typing).textContent = streamPhaseLabel(stream.phase);
  } else {
    const toolCalls = msg.toolCalls || [];
    const blocks = buildActivityBlocks(msg.reasoning || '', toolCalls, msg.content || '');
    renderAssistantActivity(activity, blocks, {
      streaming: false,
      msg,
      chat,
    });

    const hasToolCalls = Boolean(msg.toolCalls && msg.toolCalls.length);
    const addContinueButton = () => {
      if (!isLast || readOnly) return;
      const resume = document.createElement('button');
      resume.type = 'button';
      resume.className = 'btn btn-secondary btn-sm btn-continue';
      resume.textContent = 'Continue';
      resume.title = 'Continue generating from where the reply stopped';
      note.appendChild(resume);
    };
    if (msg.error) {
      note.hidden = false;
      note.classList.add('has-error');
      note.appendChild(buildErrorCard(msg.error, isLast, readOnly));
    } else if (msg.toolLimit || msg.finishReason === 'length') {
      note.hidden = false;
      note.classList.add('warn');
      note.innerHTML = ICONS.alert;
      const label = document.createElement('span');
      label.textContent = msg.toolLimit
        ? `Stopped after reaching the tool-call limit (${MAX_TOOL_ROUNDS} rounds).`
        : 'The reply hit the output limit and may be incomplete.';
      note.appendChild(label);
      addContinueButton();
    } else if (msg.status === 'stopped' && msg.content) {
      note.hidden = false;
      note.textContent = 'Generation stopped.';
      addContinueButton();
    } else if (!msg.content && hasToolCalls) {
      if (msg.status === 'stopped') {
        note.hidden = false;
        note.textContent = 'Generation stopped before a final text answer.';
        addContinueButton();
      }
    } else if (!msg.content) {
      note.hidden = false;
      note.textContent = msg.status === 'stopped' ? 'Generation stopped before any text arrived.' : 'No text was returned.';
      if (msg.status === 'stopped') addContinueButton();
    }
  }
  body.appendChild(note);

  const actions = document.createElement('div');
  actions.className = 'msg-actions';
  if (msg.content && !isStreamingMsg) {
    const copy = document.createElement('button');
    copy.type = 'button';
    copy.className = 'msg-action msg-copy';
    copy.title = 'Copy response to the clipboard';
    copy.innerHTML = `${ICONS.copy}<span>Copy</span>`;
    actions.appendChild(copy);
  }
  const canRewind = !readOnly && isLast && !isStreamingMsg
    && chat.messages.some((m, index) => index < chat.messages.length - 1 && m.role === 'user');
  if (canRewind) {
    const rewind = document.createElement('button');
    rewind.type = 'button';
    rewind.className = 'msg-action msg-rewind';
    rewind.title = 'Remove the last turn and edit the prompt';
    rewind.setAttribute('aria-label', 'Rewind the last prompt');
    rewind.innerHTML = `${ICONS.pencil}<span>Rewind</span>`;
    actions.appendChild(rewind);
  }
  body.appendChild(actions);

  row.appendChild(body);
  return row;
}

function buildPendingUserRow(item) {
  const row = buildUserRow({
    content: (item && item.text) || '',
    attachments: (item && item.attachments) || [],
  });
  row.classList.add('pending');
  row.dataset.pending = 'true';
  const bubble = $('.bubble', row);
  const label = document.createElement('span');
  label.className = 'pending-label';
  label.textContent = 'Queued · sends at next break';
  bubble.insertBefore(label, bubble.firstChild);
  return row;
}

function rewindUndoEntries(chat) {
  if (!chat || !Array.isArray(chat.rewindUndo)) return [];
  return chat.rewindUndo.filter((entry) => entry && Array.isArray(entry.messages) && entry.messages.length);
}

function clearRewindUndo(chat) {
  if (chat && Array.isArray(chat.rewindUndo) && chat.rewindUndo.length) delete chat.rewindUndo;
}

function buildRewindUndoRow() {
  const row = document.createElement('div');
  row.className = 'rewind-undo-row';
  const label = document.createElement('span');
  label.textContent = 'Turn rewound';
  const undo = document.createElement('button');
  undo.type = 'button';
  undo.className = 'btn btn-ghost btn-sm rewind-undo-btn';
  undo.dataset.undoRewind = 'true';
  undo.title = 'Restore the oldest rewound turn';
  undo.setAttribute('aria-label', 'Undo rewind and restore the oldest rewound turn');
  undo.innerHTML = `<span class="btn-icon">${ICONS.undo}</span><span>Undo Rewind</span>`;
  row.append(label, undo);
  return row;
}

function compactionExpansionKey(chat, compaction) {
  return `${chat.id}:${compaction.throughMessageId}`;
}

function collapsedThroughIndex(chat, compaction = getCompactionInfo(chat)) {
  if (!chat || !compaction || typeof compaction.previousThroughMessageId !== 'string' || !compaction.previousThroughMessageId) {
    return -1;
  }
  return chat.messages.findIndex((msg) => msg.id === compaction.previousThroughMessageId);
}

function firstSelectableMessageIndex(chat, compaction = getCompactionInfo(chat)) {
  if (!compaction) return 0;
  if (state.expandedCompactions.has(compactionExpansionKey(chat, compaction))) return 0;
  const collapsedIndex = collapsedThroughIndex(chat, compaction);
  return collapsedIndex >= 0 ? collapsedIndex + 1 : 0;
}

function compactedInitialMessageIndex(chat, compaction) {
  if (!compaction) return -1;
  if (state.expandedCompactions.has(compactionExpansionKey(chat, compaction))) return -1;
  const collapsedIndex = collapsedThroughIndex(chat, compaction);
  if (collapsedIndex < 0) return -1;
  const firstUserIndex = chat.messages.findIndex((msg) => msg.role === 'user');
  return firstUserIndex >= 0 && firstUserIndex <= collapsedIndex ? firstUserIndex : -1;
}

function hasEarlierMessages() {
  const chat = activeChat();
  if (!chat || renderWindowChatId !== chat.id) return false;
  return renderWindowStartIndex > firstSelectableMessageIndex(chat);
}

function buildCompactionMarker(chat, compaction, expanded, collapsedCount = 0) {
  const wrap = document.createElement('div');
  wrap.className = 'compaction-marker';
  const details = document.createElement('details');
  const summary = document.createElement('summary');
  const title = document.createElement('span');
  title.className = 'compaction-title';
  title.textContent = 'Earlier messages compacted';
  summary.append(title);
  if (collapsedCount > 0) {
    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'btn btn-ghost btn-sm compaction-toggle';
    toggle.dataset.toggleCompaction = 'true';
    toggle.title = expanded
      ? 'Hide older messages from previous compactions'
      : 'Show older messages from previous compactions';
    toggle.textContent = expanded
      ? 'Hide older messages'
      : `Show older messages (${collapsedCount})`;
    summary.append(toggle);
  }
  const body = document.createElement('div');
  body.className = 'compaction-marker-body';
  const text = document.createElement('div');
  text.className = 'compaction-summary-text';
  text.textContent = compaction.summary;
  body.append(text);
  details.append(summary, body);
  wrap.appendChild(details);
  return wrap;
}

function buildLoadEarlierControl(firstSelectable) {
  const wrap = document.createElement('div');
  wrap.className = 'load-earlier-row';
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'btn btn-ghost btn-sm load-earlier-btn';
  button.dataset.loadEarlier = 'true';
  const count = Math.max(0, renderWindowStartIndex - firstSelectable);
  button.textContent = count > 0 ? `Load earlier messages (${count})` : 'Load earlier messages';
  button.title = count > 0
    ? `Load ${count} earlier message${count === 1 ? '' : 's'}`
    : 'Load earlier messages';
  wrap.appendChild(button);
  return wrap;
}

function loadEarlierMessages() {
  const chat = activeChat();
  if (!chat || renderWindowChatId !== chat.id) return;
  const firstSelectable = firstSelectableMessageIndex(chat);
  if (renderWindowStartIndex <= firstSelectable) return;
  renderWindowStartIndex = Math.max(firstSelectable, renderWindowStartIndex - RENDER_PAGE_SIZE);
  renderMessages({ anchor: 'window' });
}

function toggleCompactionExpansion() {
  const chat = activeChat();
  if (!chat) return;
  const compaction = getCompactionInfo(chat);
  if (!compaction) return;
  const collapsedIndex = collapsedThroughIndex(chat, compaction);
  if (collapsedIndex === -1) return;
  const key = compactionExpansionKey(chat, compaction);
  if (state.expandedCompactions.has(key)) {
    state.expandedCompactions.delete(key);
    const firstSelectable = collapsedIndex + 1;
    renderWindowStartIndex = Math.max(firstSelectable, chat.messages.length - RENDER_PAGE_SIZE);
  } else {
    state.expandedCompactions.add(key);
    renderWindowStartIndex = Math.max(0, collapsedIndex + 1 - RENDER_PAGE_SIZE);
  }
  renderWindowChatId = chat.id;
  renderMessages({ anchor: 'top' });
}

function renderMessages({ anchor = 'bottom' } = {}) {
  const chat = activeChat();
  const undoEntries = isReadOnlyChat(chat) ? [] : rewindUndoEntries(chat);
  const wasPinned = pinnedToBottom;
  const previousTop = els.chatScroll.scrollTop;
  const previousHeight = els.chatScroll.scrollHeight;
  els.messages.innerHTML = '';

  if (!chat || (!chat.messages.length && !undoEntries.length)) {
    renderWindowChatId = null;
    renderWindowStartIndex = 0;
    els.emptyState.hidden = false;
    els.messages.hidden = true;
    pinnedToBottom = true;
    updateJumpButton();
    return;
  }

  els.emptyState.hidden = true;
  els.messages.hidden = false;
  const compaction = getCompactionInfo(chat);
  const compactionExpanded = Boolean(compaction && state.expandedCompactions.has(compactionExpansionKey(chat, compaction)));
  const collapsedIndex = collapsedThroughIndex(chat, compaction);
  const collapsedCount = collapsedIndex >= 0 ? collapsedIndex + 1 : 0;
  const compactThroughIndex = compaction
    ? chat.messages.findIndex((msg) => msg.id === compaction.throughMessageId)
    : -1;
  const firstSelectable = firstSelectableMessageIndex(chat, compaction);
  const pinnedInitial = compactedInitialMessageIndex(chat, compaction);
  const messageCount = chat.messages.length;
  if (renderWindowChatId !== chat.id) {
    renderWindowChatId = chat.id;
    renderWindowStartIndex = Math.max(firstSelectable, messageCount - RENDER_PAGE_SIZE);
  } else {
    if (renderWindowStartIndex < firstSelectable) {
      renderWindowStartIndex = Math.max(firstSelectable, messageCount - RENDER_PAGE_SIZE);
    }
    renderWindowStartIndex = Math.min(renderWindowStartIndex, Math.max(firstSelectable, messageCount - 1));
  }
  const followingLatest = anchor === 'bottom' || (anchor === 'preserve' && wasPinned);
  if (followingLatest && renderWindowStartIndex < messageCount - RENDER_PAGE_SIZE) {
    renderWindowStartIndex = Math.max(firstSelectable, messageCount - RENDER_PAGE_SIZE);
  }

  const fragment = document.createDocumentFragment();
  if (pinnedInitial >= 0) {
    const msg = chat.messages[pinnedInitial];
    const row = msg.role === 'user'
      ? buildUserRow(msg)
      : buildAssistantRow(msg, chat, pinnedInitial === messageCount - 1);
    fragment.appendChild(row);
  }
  const inlineMarkerIndex = compaction && collapsedCount === 0 && compactThroughIndex >= renderWindowStartIndex
    ? compactThroughIndex
    : -1;
  if (compaction && inlineMarkerIndex === -1) {
    fragment.appendChild(buildCompactionMarker(chat, compaction, compactionExpanded, collapsedCount));
  }
  if (renderWindowStartIndex > firstSelectable) {
    fragment.appendChild(buildLoadEarlierControl(firstSelectable));
  }
  for (let index = renderWindowStartIndex; index < messageCount; index += 1) {
    const msg = chat.messages[index];
    const isLast = index === messageCount - 1;
    const row = msg.role === 'user' ? buildUserRow(msg) : buildAssistantRow(msg, chat, isLast);
    fragment.appendChild(row);
    if (index === inlineMarkerIndex) {
      fragment.appendChild(buildCompactionMarker(chat, compaction, compactionExpanded, 0));
    }
  }
  if (undoEntries.length) fragment.appendChild(buildRewindUndoRow());
  const stream = state.streams.get(chat.id) || null;
  if (stream && Array.isArray(stream.queuedMessages)) {
    for (const item of stream.queuedMessages) {
      fragment.appendChild(buildPendingUserRow(item));
    }
  }
  els.messages.appendChild(fragment);

  if (anchor === 'top') {
    setChatScrollTop(0);
    pinnedToBottom = false;
  } else if (anchor === 'window') {
    const delta = els.chatScroll.scrollHeight - previousHeight;
    setChatScrollTop(Math.max(0, previousTop + delta));
    pinnedToBottom = false;
  } else if (anchor === 'bottom' || wasPinned) {
    scrollToBottom(true);
    if (anchor === 'bottom') settleScrollToBottom(chat.id);
  } else {
    setChatScrollTop(Math.min(previousTop, els.chatScroll.scrollHeight));
  }
  updateJumpButton();
}

function setChatScrollTop(value) {
  const previous = els.chatScroll.scrollTop;
  els.chatScroll.scrollTop = value;
  const next = els.chatScroll.scrollTop;
  if (next !== previous) {
    programmaticScrollTops.push(next);
    if (programmaticScrollTops.length > 8) programmaticScrollTops.shift();
  }
}

function settleScrollToBottom(chatId) {
  const run = ++scrollSettleRun;
  const align = () => {
    if (run !== scrollSettleRun) return;
    const chat = activeChat();
    if (!chat || chat.id !== chatId || !pinnedToBottom) return;
    setChatScrollTop(els.chatScroll.scrollHeight);
    updateJumpButton();
  };
  requestAnimationFrame(() => {
    align();
    requestAnimationFrame(() => {
      align();
      setTimeout(align, 90);
    });
  });
}

function isNearBottom() {
  return els.chatScroll.scrollHeight - els.chatScroll.scrollTop - els.chatScroll.clientHeight < 72;
}

function scrollToBottom(instant = false) {
  pinnedToBottom = true;
  upwardScrollIntent = false;
  if (instant) setChatScrollTop(els.chatScroll.scrollHeight);
  else els.chatScroll.scrollTo({ top: els.chatScroll.scrollHeight, behavior: 'smooth' });
  updateJumpButton();
}

// Expanding a streaming reasoning block grows the latest row. If we're at
// the bottom (even if a layout scroll event briefly unpinned us), keep
// following it through the expansion's layout passes.
function keepExpandedReasoningInView() {
  if (!pinnedToBottom && !isNearBottom()) return;
  const chat = activeChat();
  if (!chat) return;
  pinnedToBottom = true;
  upwardScrollIntent = false;
  setChatScrollTop(els.chatScroll.scrollHeight);
  settleScrollToBottom(chat.id);
}

function updateJumpButton() {
  const chat = activeChat();
  const show = Boolean(chat && chat.messages.length && !isNearBottom());
  els.jumpBtn.classList.toggle('show', show);
}

// ---------------------------------------------------------------------
// Streaming rendering
// ---------------------------------------------------------------------
function streamPhaseLabel(phase) {
  if (phase === 'connecting') return 'Connecting…';
  if (phase === 'compacting') return 'Compacting context…';
  if (phase === 'continuing') return 'Continuing…';
  if (phase === 'tools') return 'Using tools…';
  return 'Reasoning…';
}

function paintStream(stream) {
  const row = els.messages.querySelector(`.msg[data-id="${CSS.escape(stream.msg.id)}"]`);
  if (!row) return;

  const activity = $('.assistant-activity', row);
  const typing = $('.typing', row);
  const typingLabel = $('.typing-label', typing);

  const pendingCalls = pendingToolCallUiEntries(stream);
  const toolCalls = displayToolCallsForStream(stream);
  const hasReasoning = Boolean(stream.reasoning);
  const hasContent = Boolean(stream.content);
  const preparingCall = toolCalls.find((call) => call.status === 'preparing');
  const hasRunningTools = toolCalls.some((call) => call.status === 'running');
  const hasActiveTools = hasRunningTools || Boolean(preparingCall);

  const blocks = buildActivityBlocks(
    stream.reasoning,
    toolCalls,
    pendingCalls.length ? '' : (stream.content || ''),
  );
  // Capture whether we were following the bottom before this repaint
  // grows the latest row (for example, an expanded reasoning block).
  const wasAtBottom = pinnedToBottom || isNearBottom();
  renderAssistantActivity(activity, blocks, {
    streaming: true,
    stream,
    msg: stream.msg,
    chat: stream.chat,
  });
  // Do not move the transcript while a touch or pointer is interacting
  // with it; otherwise a streaming repaint can shift a summary out from
  // under a tap before the click fires.
  if (!transcriptInteractionActive() && wasAtBottom) {
    pinnedToBottom = true;
    upwardScrollIntent = false;
    setChatScrollTop(els.chatScroll.scrollHeight);
  }

  const nextTypingHidden = hasReasoning || hasContent || hasActiveTools;
  if (typing.hidden !== nextTypingHidden) typing.hidden = nextTypingHidden;
  const nextPhaseLabel = streamPhaseLabel(stream.phase);
  if (typingLabel.textContent !== nextPhaseLabel) typingLabel.textContent = nextPhaseLabel;

  updateJumpButton();
}

function scheduleDeferredPaintRetry() {
  if (deferredPaintTimer) return;
  deferredPaintTimer = setTimeout(() => {
    deferredPaintTimer = 0;
    if (transcriptInteractionActive() || transcriptScrolling()) {
      scheduleDeferredPaintRetry();
      return;
    }
    const chat = activeChat();
    const stream = chat ? state.streams.get(chat.id) : null;
    if (stream) schedulePaint(stream);
  }, 90);
}

function schedulePaint(stream) {
  if (stream.paintQueued || activeChat() !== stream.chat) return;
  stream.paintQueued = true;
  requestAnimationFrame(() => {
    stream.paintQueued = false;
    if (state.streams.get(stream.chat.id) !== stream || activeChat() !== stream.chat) return;
    // Let native momentum/touch scrolling run without streaming DOM
    // updates and layout reads competing on the main thread.
    if (transcriptInteractionActive() || transcriptScrolling()) {
      scheduleDeferredPaintRetry();
      return;
    }
    paintStream(stream);
  });
}

function extractText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part.text === 'string') return part.text;
        if (part && typeof part.content === 'string') return part.content;
        return '';
      })
      .join('');
  }
  return '';
}

function extractReasoning(obj) {
  if (!obj || typeof obj !== 'object') return '';
  for (const key of ['reasoning_content', 'reasoning', 'thinking']) {
    if (typeof obj[key] === 'string' && obj[key]) return obj[key];
  }
  return '';
}

function applyCompletionJson(stream, json) {
  if (!json || typeof json !== 'object') return;
  if (json.error) {
    stream.remoteError = {
      message: String(json.error.message || json.error || 'Isoquant reported an error.'),
      code: String(json.error.code || json.error.type || ''),
      status: 0,
    };
    return;
  }
  if (json.usage) {
    stream.usage = json.usage;
    const promptTokens = Number(json.usage.prompt_tokens);
    if (Number.isFinite(promptTokens) && promptTokens > 0 && stream.requestEstimateTokens > 0) {
      const ratio = promptTokens / stream.requestEstimateTokens;
      if (Number.isFinite(ratio) && ratio > 0.25 && ratio < 4) {
        tokenEstimateRatio = tokenEstimateRatio * 0.5 + ratio * 0.5;
      }
    }
    if (activeChat() === stream.chat) updateComposerMeta();
  }
  const choice = Array.isArray(json.choices) ? json.choices[0] : null;
  if (!choice) return;
  if (choice.finish_reason) stream.finishReason = choice.finish_reason;
  const obj = choice.delta || choice.message || {};
  const reasoning = extractReasoning(obj);
  if (reasoning) {
    stream.reasoning += reasoning;
    stream.msg.reasoning = stream.reasoning;
  }
  const text = extractText(obj.content);
  if (text) {
    stream.content += text;
    stream.msg.content = stream.content;
  }
  const toolCalls = Array.isArray(obj.tool_calls) ? obj.tool_calls : null;
  if (toolCalls) {
    for (const call of toolCalls) {
      if (!call || typeof call !== 'object') continue;
      let index = Number.isInteger(call.index) ? call.index : -1;
      if (index === -1) {
        const callId = typeof call.id === 'string' ? call.id : '';
        if (callId) {
          const existing = stream.pendingToolCalls.findIndex((item) => item && item.id === callId);
          index = existing !== -1 ? existing : stream.pendingToolCalls.length;
        } else {
          index = stream.pendingToolCalls.length ? stream.pendingToolCalls.length - 1 : 0;
        }
      }
      let entry = stream.pendingToolCalls[index];
      if (!entry) {
        entry = { id: '', name: '', arguments: '', displayTitle: '' };
        stream.pendingToolCalls[index] = entry;
      }
      if (typeof call.id === 'string' && call.id) entry.id = call.id;
      const fn = call.function && typeof call.function === 'object' ? call.function : call;
      if (typeof fn.name === 'string' && fn.name) {
        if (!entry.name) entry.name = fn.name;
        else if (entry.name !== fn.name && !entry.name.endsWith(fn.name)) entry.name += fn.name;
      }
      if (typeof fn.arguments === 'string') entry.arguments += fn.arguments;
      else if (fn.arguments && typeof fn.arguments === 'object') entry.arguments += JSON.stringify(fn.arguments);
      if (entry.name && !entry._titleCapped) {
        entry.displayTitle = toolDisplayTitle(entry.name, entry.arguments);
        if (entry.arguments.length >= TOOL_TITLE_PARSE_LIMIT) entry._titleCapped = true;
      }
    }
  }
}

function processSseBlock(stream, block) {
  const dataLines = [];
  for (const line of block.split('\n')) {
    if (line.startsWith(':')) continue;
    const match = line.match(/^data:\s?(.*)$/);
    if (match) dataLines.push(match[1]);
  }
  if (!dataLines.length) return;
  const payload = dataLines.join('\n').trim();
  if (!payload) return;
  if (payload === '[DONE]') {
    stream.sawDone = true;
    return;
  }
  let json;
  try {
    json = JSON.parse(payload);
  } catch {
    return;
  }
  applyCompletionJson(stream, json);
  stream.phase = 'streaming';
  schedulePaint(stream);
}

function feedSse(stream, chunk) {
  stream.sseBuffer = (stream.sseBuffer + chunk).replace(/\r\n/g, '\n');
  let boundary;
  while ((boundary = stream.sseBuffer.indexOf('\n\n')) !== -1) {
    const block = stream.sseBuffer.slice(0, boundary);
    stream.sseBuffer = stream.sseBuffer.slice(boundary + 2);
    if (block.trim()) processSseBlock(stream, block);
  }
}

