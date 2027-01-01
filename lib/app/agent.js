'use strict';

// ---------------------------------------------------------------------
// Scheduled jobs viewer
// ---------------------------------------------------------------------
function formatCronLocalTime(ms) {
  const date = new Date(ms);
  if (!Number.isFinite(date.getTime())) return '';
  return date.toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

function toDateTimeLocalValue(ms) {
  const date = new Date(ms);
  if (!Number.isFinite(date.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function defaultOneOffDateTimeValue() {
  const date = new Date(Date.now() + 60 * 60 * 1000);
  date.setSeconds(0, 0);
  date.setMinutes(Math.ceil(date.getMinutes() / 5) * 5);
  return toDateTimeLocalValue(date.getTime());
}

function cronTimingSummary(job) {
  if (job.oneShot) return `One-off at ${formatCronLocalTime(job.runAt)}`;
  return `Schedule: ${job.schedule}`;
}

function sidebarJobsRowTitle() {
  const count = state.cronJobs.length;
  const upcoming = state.cronJobs
    .filter((job) => job && job.enabled !== false && Number.isFinite(job.nextRunAt))
    .sort((a, b) => a.nextRunAt - b.nextRunAt);
  let detail = 'No scheduled jobs yet';
  if (upcoming.length) detail = `Next run: ${formatCronLocalTime(upcoming[0].nextRunAt)}`;
  else if (count) detail = 'No enabled jobs scheduled';
  return `Manage scheduled jobs — ${detail}`;
}

function createSidebarJobsRow() {
  const row = document.createElement('button');
  row.type = 'button';
  row.className = 'sidebar-jobs-row';
  row.dataset.sidebarJobs = '1';
  row.title = sidebarJobsRowTitle();
  row.innerHTML = `<span class="btn-icon">${ICONS.clock}</span><span>Scheduled jobs</span>`;
  const badge = document.createElement('span');
  badge.className = 'sidebar-badge';
  const count = state.cronJobs.length;
  badge.hidden = count === 0;
  badge.textContent = String(count);
  row.appendChild(badge);
  return row;
}

function updateSidebarAgentUi() {
  const enabled = Boolean(state.settings.agentEnabled);
  const row = $('.sidebar-jobs-row', els.chatList);
  if (!enabled) {
    if (row) renderSidebar();
    return;
  }
  if (!row) {
    renderSidebar();
    return;
  }
  const count = state.cronJobs.length;
  const badge = $('.sidebar-badge', row);
  if (badge) {
    badge.hidden = count === 0;
    badge.textContent = String(count);
  }
  row.title = sidebarJobsRowTitle();
}

function updateCronJobCount() {
  updateSidebarAgentUi();
}

function renderCronList() {
  if (!els.cronList) return;
  els.cronList.textContent = '';
  const jobs = state.cronJobs.slice().sort((a, b) => {
    const aNext = a.enabled && Number.isFinite(a.nextRunAt) ? a.nextRunAt : Infinity;
    const bNext = b.enabled && Number.isFinite(b.nextRunAt) ? b.nextRunAt : Infinity;
    if (aNext !== bNext) return aNext - bNext;
    return String(a.name || '').localeCompare(String(b.name || ''));
  });
  if (!jobs.length) {
    const empty = document.createElement('p');
    empty.className = 'cron-empty';
    empty.textContent = 'No scheduled jobs yet. Create one here or ask the assistant to schedule something in chat.';
    els.cronList.appendChild(empty);
    return;
  }
  for (const job of jobs) {
    const card = document.createElement('div');
    card.className = 'cron-card';

    const main = document.createElement('div');
    main.className = 'cron-card-main';

    const top = document.createElement('div');
    top.className = 'cron-card-top';
    const name = document.createElement('span');
    name.className = 'cron-card-name';
    name.textContent = job.name || 'Scheduled job';
    const badge = document.createElement('span');
    const running = job.lastStatus === 'running';
    badge.className = `cron-badge${job.enabled && !running ? ' enabled' : ''}`;
    badge.textContent = running ? 'Running' : job.enabled ? 'Enabled' : 'Paused';
    top.append(name, badge);

    const timing = document.createElement('div');
    timing.className = 'cron-card-meta';
    const timingLabel = document.createElement('strong');
    timingLabel.textContent = 'Timing: ';
    timing.append(timingLabel, document.createTextNode(cronTimingSummary(job)));

    const next = document.createElement('div');
    next.className = 'cron-card-meta';
    const nextLabel = document.createElement('strong');
    nextLabel.textContent = 'Next run: ';
    const nextText = !job.enabled
      ? 'Paused'
      : job.oneShot
        ? formatCronLocalTime(job.runAt)
        : Number.isFinite(job.nextRunAt)
          ? formatCronLocalTime(job.nextRunAt)
          : 'Not scheduled';
    next.append(nextLabel, document.createTextNode(nextText));

    const last = document.createElement('div');
    last.className = 'cron-card-meta';
    const lastLabel = document.createElement('strong');
    lastLabel.textContent = 'Last run: ';
    let lastText = 'Never';
    if (job.lastRunAt) {
      lastText = `${formatCronLocalTime(job.lastRunAt)} — ${job.lastStatus || 'completed'}`;
      if (job.lastError) lastText += ` (${job.lastError})`;
    } else if (running) {
      lastText = 'Running now';
    }
    last.append(lastLabel, document.createTextNode(lastText));

    const prompt = document.createElement('div');
    prompt.className = 'cron-card-prompt';
    prompt.textContent = job.prompt || '';

    main.append(top, timing, next, last, prompt);

    const actions = document.createElement('div');
    actions.className = 'cron-card-actions';
    const runNow = document.createElement('button');
    runNow.type = 'button';
    runNow.className = 'btn btn-ghost btn-sm';
    runNow.dataset.cronAction = 'run';
    runNow.dataset.cronId = job.id;
    runNow.textContent = running ? 'Running…' : 'Run now';
    runNow.title = running
      ? `${job.name || 'Scheduled job'} is already running`
      : `Run ${job.name || 'scheduled job'} now`;
    runNow.disabled = running;
    actions.appendChild(runNow);
    const edit = document.createElement('button');
    edit.type = 'button';
    edit.className = 'btn btn-ghost btn-sm';
    edit.dataset.cronAction = 'edit';
    edit.dataset.cronId = job.id;
    edit.textContent = 'Edit';
    edit.title = `Edit ${job.name || 'scheduled job'}`;
    actions.appendChild(edit);

    card.append(main, actions);
    els.cronList.appendChild(card);
  }
}

function showCronEditorError(message) {
  if (!els.cronEditorError) return;
  els.cronEditorError.textContent = message || '';
  els.cronEditorError.hidden = !message;
}

function updateCronTimingFields() {
  const once = els.cronTimingTypeInput.value === 'once';
  els.cronScheduleField.hidden = once;
  els.cronRunAtField.hidden = !once;
}

function openCronEditor(job = null) {
  if (!els.cronEditor) return;
  els.cronListView.hidden = true;
  els.cronEditor.hidden = false;
  showCronEditorError('');
  const source = job || null;
  const oneShot = Boolean(source && source.oneShot);
  els.cronEditId.value = source ? source.id : '';
  els.cronNameInput.value = source ? source.name || '' : '';
  els.cronTimingTypeInput.value = oneShot ? 'once' : 'recurring';
  els.cronScheduleInput.value = source && !source.oneShot ? source.schedule || '' : '';
  els.cronRunAtInput.value = source && source.oneShot
    ? toDateTimeLocalValue(source.runAt)
    : defaultOneOffDateTimeValue();
  els.cronPromptInput.value = source ? source.prompt || '' : '';
  els.cronEnabledInput.checked = source ? source.enabled !== false : true;
  els.deleteCronBtn.hidden = !source;
  updateCronTimingFields();
  setTimeout(() => els.cronNameInput.focus(), 20);
}

function closeCronEditor() {
  showCronEditorError('');
  els.cronEditor.hidden = true;
  els.cronListView.hidden = false;
  renderCronList();
}

function openCronDialog() {
  if (!els.cronDialog) return;
  closeChatMenu();
  closeSidebar();
  closeCronEditor();
  updateCronJobCount();
  if (!els.cronDialog.open) els.cronDialog.showModal();
}

function closeCronDialog() {
  if (els.cronDialog && els.cronDialog.open) els.cronDialog.close();
}

function handleCronEditorSubmit(event) {
  event.preventDefault();
  showCronEditorError('');
  const name = clampText(els.cronNameInput.value, AGENT.MAX_CRON_NAME_CHARS);
  const prompt = els.cronPromptInput.value.trim();
  const timing = els.cronTimingTypeInput.value === 'once' ? 'once' : 'recurring';
  const enabled = els.cronEnabledInput.checked;
  const editId = els.cronEditId.value;
  const existing = editId ? state.cronJobs.find((job) => job.id === editId) : null;
  if (editId && !existing) {
    showCronEditorError('That scheduled job no longer exists.');
    return;
  }
  if (!name) {
    showCronEditorError('Give the job a name.');
    els.cronNameInput.focus();
    return;
  }
  if (!prompt) {
    showCronEditorError('Add a prompt describing what the job should do.');
    els.cronPromptInput.focus();
    return;
  }
  if (prompt.length > AGENT.MAX_CRON_PROMPT_CHARS) {
    showCronEditorError(`Keep the prompt under ${AGENT.MAX_CRON_PROMPT_CHARS} characters.`);
    els.cronPromptInput.focus();
    return;
  }
  if (!existing && state.cronJobs.length >= AGENT.MAX_CRON_JOBS) {
    showCronEditorError(`You can have up to ${AGENT.MAX_CRON_JOBS} scheduled jobs. Delete one first.`);
    return;
  }
  const now = Date.now();
  let timingFields;
  if (timing === 'once') {
    const raw = els.cronRunAtInput.value;
    if (!raw) {
      showCronEditorError('Choose when this one-off job should run.');
      els.cronRunAtInput.focus();
      return;
    }
    const runAt = new Date(raw).getTime();
    if (!Number.isFinite(runAt)) {
      showCronEditorError('Choose a valid date and time.');
      els.cronRunAtInput.focus();
      return;
    }
    if (runAt <= now) {
      showCronEditorError('The run time must be in the future.');
      els.cronRunAtInput.focus();
      return;
    }
    timingFields = { oneShot: true, schedule: '', runAt, nextRunAt: enabled ? runAt : null };
  } else {
    const schedule = els.cronScheduleInput.value.trim();
    if (!schedule) {
      showCronEditorError('Enter a cron schedule, for example 0 8 * * *.');
      els.cronScheduleInput.focus();
      return;
    }
    let parsed;
    try {
      parsed = AGENT.parseCronExpression(schedule);
    } catch (error) {
      showCronEditorError(error && error.message ? error.message : 'Invalid cron schedule.');
      els.cronScheduleInput.focus();
      return;
    }
    const nextRunAt = enabled ? AGENT.nextCronOccurrence(parsed, now) : null;
    if (enabled && !nextRunAt) {
      showCronEditorError('That schedule has no upcoming run.');
      els.cronScheduleInput.focus();
      return;
    }
    timingFields = { oneShot: false, schedule, nextRunAt };
  }

  const backup = existing ? { ...existing } : null;
  let created = null;
  if (existing) {
    Object.assign(existing, {
      name,
      prompt,
      enabled,
      updatedAt: now,
      ...timingFields,
    });
    if (!timingFields.oneShot) delete existing.runAt;
  } else {
    created = {
      id: uid('cron'),
      name,
      prompt,
      enabled,
      createdAt: now,
      updatedAt: now,
      ...timingFields,
    };
    state.cronJobs.push(created);
  }
  if (!saveCronJobs()) {
    if (existing && backup) {
      Object.keys(existing).forEach((key) => delete existing[key]);
      Object.assign(existing, backup);
    } else if (created) {
      state.cronJobs = state.cronJobs.filter((job) => job.id !== created.id);
    }
    showCronEditorError('Could not save the scheduled job. Try again.');
    return;
  }
  closeCronEditor();
  updateCronJobCount();
  toast(existing ? 'Scheduled job updated.' : 'Scheduled job created.');
}

function deleteCronFromViewer(id) {
  const job = state.cronJobs.find((item) => item.id === id);
  if (!job) return;
  if (!window.confirm(`Delete “${job.name || 'Scheduled job'}”? Future runs will stop; past sessions remain until retention removes them.`)) return;
  removeCronJobsByIds([id]);
  closeCronEditor();
  updateCronJobCount();
  toast('Scheduled job deleted.');
}

async function runCronJobFromViewer(id) {
  const job = state.cronJobs.find((item) => item.id === id);
  if (!job) {
    renderCronList();
    toast('That scheduled job no longer exists.', 'error');
    return;
  }
  if (job.lastStatus === 'running' || cronRunningJobs.has(job.id)) {
    renderCronList();
    toast(`“${job.name || 'Scheduled job'}” is already running.`, 'error');
    return;
  }
  const result = await startCronSession(job, { source: 'manual' });
  if (!result || !result.ok) {
    toast((result && result.error) || 'Could not start the scheduled session.', 'error');
    renderCronList();
    return;
  }
  updateCronJobCount();
  renderCronList();
  toast(result.oneShotRemoved
    ? `Started “${job.name || 'Scheduled job'}”. One-off job removed from schedule.`
    : `Started “${job.name || 'Scheduled job'}”.`);
}


// ---------------------------------------------------------------------
// Agent layer: AGENT.md persona, MEMORY.md tools, and the local cron engine
// ---------------------------------------------------------------------
function openNotificationChat(payload) {
  const chatId = typeof payload === 'string' ? payload : (payload && payload.chatId) || '';
  if (!chatId) return;
  const chat = state.chats.find((item) => item.id === chatId);
  if (!chat) {
    toast('That scheduled session is no longer available.', 'error');
    return;
  }
  openChat(chatId);
}

async function consumePendingNotification() {
  if (!bridge || typeof bridge.takePendingNotification !== 'function') return;
  try {
    const pending = await withTimeout(bridge.takePendingNotification(), 2000, null);
    if (pending && pending.chatId) openNotificationChat(pending.chatId);
  } catch {
    // No pending notification.
  }
}

function toolDefinitionsForChat(chat) {
  const isCronChat = Boolean(chat && chat.kind === 'cron');
  const isMaintenanceChat = Boolean(chat && chat.kind === 'memory-maintenance');
  const agentEnabled = Boolean(state.settings.agentEnabled);
  const maintenanceTools = new Set(['memory_read', 'memory_search', 'memory_replace', 'memory_write']);
  return (Array.isArray(state.toolDefinitions) ? state.toolDefinitions : []).filter((tool) => {
    const name = tool && tool.function && tool.function.name;
    if (!name) return false;
    if (isMaintenanceChat) return agentEnabled && maintenanceTools.has(name);
    if (name === 'notify_user') return isCronChat && agentEnabled;
    if (name.startsWith('persona_')) return !isCronChat && agentEnabled;
    if (name.startsWith('cron_')) return !isCronChat && agentEnabled;
    if (name.startsWith('memory_')) return agentEnabled;
    return true;
  });
}

function currentTimezoneSignature() {
  try {
    const now = new Date();
    const zone = (Intl.DateTimeFormat().resolvedOptions().timeZone || '').trim();
    return `${zone}|${now.getTimezoneOffset()}`;
  } catch {
    return String(new Date().getTimezoneOffset());
  }
}

function loadCronJobs() {
  try {
    state.cronJobs = AGENT.sanitizeCronJobs(JSON.parse(localStorage.getItem(CRON_JOBS_KEY) || '[]'));
  } catch {
    state.cronJobs = [];
  }
  try {
    cronTimezoneSignature = localStorage.getItem(CRON_TZ_KEY) || '';
  } catch {
    cronTimezoneSignature = '';
  }
}

function loadMemoryMeta() {
  const fallback = { lastCleanupAt: 0, additionsSinceCleanup: 0, lastError: '' };
  try {
    const raw = JSON.parse(localStorage.getItem(MEMORY_META_KEY) || 'null');
    if (!raw || typeof raw !== 'object') {
      state.memoryMeta = fallback;
      return;
    }
    state.memoryMeta = {
      lastCleanupAt: Number.isFinite(Number(raw.lastCleanupAt)) && Number(raw.lastCleanupAt) > 0 ? Math.floor(Number(raw.lastCleanupAt)) : 0,
      additionsSinceCleanup: Number.isFinite(Number(raw.additionsSinceCleanup)) && Number(raw.additionsSinceCleanup) > 0 ? Math.floor(Number(raw.additionsSinceCleanup)) : 0,
      lastAttemptAt: Number.isFinite(Number(raw.lastAttemptAt)) && Number(raw.lastAttemptAt) > 0 ? Math.floor(Number(raw.lastAttemptAt)) : 0,
      lastCleanupSize: Number.isFinite(Number(raw.lastCleanupSize)) && Number(raw.lastCleanupSize) > 0 ? Math.floor(Number(raw.lastCleanupSize)) : 0,
      lastError: typeof raw.lastError === 'string' ? raw.lastError.slice(0, 1000) : '',
    };
  } catch {
    state.memoryMeta = fallback;
  }
}

function saveMemoryMeta() {
  try {
    localStorage.setItem(MEMORY_META_KEY, JSON.stringify(state.memoryMeta || {}));
  } catch {
    // Cleanup bookkeeping is best-effort.
  }
}

function nextCronRunTime() {
  let next = null;
  for (const job of state.cronJobs) {
    if (!job || !job.enabled) continue;
    const at = Number(job.nextRunAt);
    if (!Number.isFinite(at) || at <= 0) continue;
    if (next === null || at < next) next = at;
  }
  return next;
}

function syncCronScheduleToNative() {
  if (!bridge || typeof bridge.syncCronSchedule !== 'function') return;
  const enabled = Boolean(state.settings && state.settings.agentEnabled);
  const nextRunAt = enabled ? nextCronRunTime() : null;
  try {
    Promise.resolve(bridge.syncCronSchedule({
      enabled,
      nextRunAt: nextRunAt === null ? null : Math.floor(nextRunAt),
    })).catch(() => {});
  } catch {
    // Native background scheduling is best-effort; the in-app engine still runs.
  }
}

function saveCronJobs() {
  try {
    localStorage.setItem(CRON_JOBS_KEY, JSON.stringify(state.cronJobs));
    syncCronScheduleToNative();
    return true;
  } catch {
    toast('Could not save cron jobs locally.', 'error');
    return false;
  }
}

function acquireCronLease(now) {
  try {
    const raw = JSON.parse(localStorage.getItem(CRON_LEASE_KEY) || 'null');
    if (raw && raw.owner && raw.owner !== cronEngineOwnerId && Number(raw.expiresAt) > now) return false;
    localStorage.setItem(CRON_LEASE_KEY, JSON.stringify({
      owner: cronEngineOwnerId,
      expiresAt: now + CRON_LEASE_MS,
    }));
    return true;
  } catch {
    return true;
  }
}

function releaseCronLease() {
  try {
    const raw = JSON.parse(localStorage.getItem(CRON_LEASE_KEY) || 'null');
    if (raw && raw.owner === cronEngineOwnerId) localStorage.removeItem(CRON_LEASE_KEY);
  } catch {
    // Ignore localStorage errors.
  }
}

// Remove jobs that will never run again (completed one-off jobs, or
// schedules with no future occurrence). Existing sessions are retained.
function removeCronJobsByIds(ids) {
  const removeSet = new Set((Array.isArray(ids) ? ids : [ids]).filter(Boolean));
  if (!removeSet.size) return [];
  const removed = state.cronJobs.filter((job) => removeSet.has(job.id));
  if (!removed.length) return [];
  state.cronJobs = state.cronJobs.filter((job) => !removeSet.has(job.id));
  for (const id of removeSet) {
    cronQueuedSet.delete(id);
    const queuedIndex = cronQueuedJobs.indexOf(id);
    if (queuedIndex !== -1) cronQueuedJobs.splice(queuedIndex, 1);
  }
  saveCronJobs();
  return removed;
}

async function refreshAgentContext() {
  if (!state.settings.agentEnabled) {
    state.memoryExcerpt = '';
    return;
  }
  if (!bridge || typeof bridge.readAgentDoc !== 'function') {
    state.memoryExcerpt = '';
    return;
  }
  try {
    const memoryResult = await withTimeout(bridge.readAgentDoc(AGENT.MEMORY_DOC_NAME), 2500, null);
    const memoryContent = memoryResult && memoryResult.ok && memoryResult.exists && typeof memoryResult.content === 'string'
      ? memoryResult.content
      : '';
    state.memoryExcerpt = memoryContent ? AGENT.memoryCoreExcerpt(memoryContent) : '';
  } catch {
    state.memoryExcerpt = '';
  }
}

async function ensureAgentDocsInWorkspace() {
  if (!state.settings.agentEnabled) return { ok: true };
  if (!bridge || typeof bridge.ensureAgentDocs !== 'function') {
    return { ok: false, error: 'Agent documents are unavailable.' };
  }
  try {
    const result = await withTimeout(bridge.ensureAgentDocs({
      memoryTemplate: AGENT.DEFAULT_MEMORY_DOC,
    }), 4000, null);
    if (!result || !result.ok) {
      return { ok: false, error: (result && result.error) || 'Could not prepare MEMORY.md.' };
    }
    return result;
  } catch (error) {
    return { ok: false, error: (error && error.message) || 'Could not prepare MEMORY.md.' };
  }
}

// ---------------------------------------------------------------------
// Memory editor (MEMORY.md)
// ---------------------------------------------------------------------
function showAgentDocsError(message) {
  if (!els.agentDocsError) return;
  els.agentDocsError.textContent = message || '';
  els.agentDocsError.hidden = !message;
}

function updateAgentDocMeta() {
  if (els.agentDocMemoryMeta) {
    try {
      const stats = AGENT.memoryStats(els.agentDocMemoryInput.value);
      els.agentDocMemoryMeta.textContent = `${stats.bytes.toLocaleString()} / ${AGENT.MAX_MEMORY_BYTES.toLocaleString()} bytes · Core ${stats.coreLines}/${AGENT.MAX_CORE_MEMORY_LINES} lines, ${stats.coreChars.toLocaleString()}/${AGENT.MAX_CORE_MEMORY_CHARS.toLocaleString()} characters`;
    } catch (error) {
      els.agentDocMemoryMeta.textContent = (error && error.message) || 'MEMORY.md must use the Core and Searchable headings.';
    }
  }
}

function closeAgentDocsDialog() {
  if (els.agentDocsDialog && els.agentDocsDialog.open) els.agentDocsDialog.close();
}

async function openAgentDocsDialog() {
  if (agentDocsLoading || !els.agentDocsDialog) return;
  if (!bridge || typeof bridge.readAgentDoc !== 'function' || typeof bridge.writeAgentDoc !== 'function') {
    toast('Memory is only available in the app.', 'error');
    return;
  }
  agentDocsLoading = true;
  if (els.openAgentDocsBtn) els.openAgentDocsBtn.disabled = true;
  try {
    const memoryResult = await withTimeout(bridge.readAgentDoc(AGENT.MEMORY_DOC_NAME), 2500, null);
    if (!els.settingsDialog.open) return;
    if (!memoryResult || !memoryResult.ok) {
      toast((memoryResult && memoryResult.error) || 'Could not read MEMORY.md.', 'error');
      return;
    }
    els.agentDocMemoryInput.value = memoryResult.exists && typeof memoryResult.content === 'string'
      ? memoryResult.content
      : AGENT.DEFAULT_MEMORY_DOC;
    agentDocsInitialMemory = els.agentDocMemoryInput.value;
    showAgentDocsError('');
    updateAgentDocMeta();
    if (!els.agentDocsDialog.open) els.agentDocsDialog.showModal();
    setTimeout(() => els.agentDocMemoryInput.focus(), 20);
  } catch (error) {
    toast((error && error.message) || 'Could not read MEMORY.md.', 'error');
  } finally {
    agentDocsLoading = false;
    if (els.openAgentDocsBtn) els.openAgentDocsBtn.disabled = false;
  }
}

async function handleAgentDocsSubmit(event) {
  event.preventDefault();
  showAgentDocsError('');
  const memoryValue = els.agentDocMemoryInput.value;
  if (memoryValue === agentDocsInitialMemory) {
    closeAgentDocsDialog();
    return;
  }
  let normalizedMemory = memoryValue;
  try {
    normalizedMemory = AGENT.memoryWrite(memoryValue);
  } catch (error) {
    showAgentDocsError((error && error.message) || 'MEMORY.md could not be saved.');
    els.agentDocMemoryInput.focus();
    return;
  }
  const previousLabel = els.saveAgentDocsBtn.textContent;
  els.saveAgentDocsBtn.disabled = true;
  els.saveAgentDocsBtn.textContent = 'Saving…';
  try {
    let result = null;
    try {
      result = await bridge.writeAgentDoc(AGENT.MEMORY_DOC_NAME, normalizedMemory);
    } catch (error) {
      result = { ok: false, error: error && error.message };
    }
    if (!result || !result.ok) {
      showAgentDocsError((result && result.error) || 'Could not save MEMORY.md.');
      els.agentDocMemoryInput.focus();
      return;
    }
    els.agentDocMemoryInput.value = normalizedMemory;
    agentDocsInitialMemory = normalizedMemory;
    updateAgentDocMeta();
    if (state.settings.agentEnabled) await refreshAgentContext();
    closeAgentDocsDialog();
    toast('Memory saved.');
  } finally {
    els.saveAgentDocsBtn.disabled = false;
    els.saveAgentDocsBtn.textContent = previousLabel || 'Save changes';
  }
}

function startCronEngine() {
  if (cronTimer) return;
  cronTimer = setInterval(() => {
    tickCronEngine().catch(() => {});
  }, CRON_TICK_MS);
}

function stopCronEngine() {
  if (cronTimer) clearInterval(cronTimer);
  cronTimer = null;
  cronQueuedJobs.length = 0;
  cronQueuedSet.clear();
  for (const chatId of Array.from(state.streams.keys())) {
    const chat = state.chats.find((c) => c.id === chatId);
    if (chat && chat.kind === 'cron') stopStream(chatId);
  }
  releaseCronLease();
  syncCronScheduleToNative();
}

async function prepareAgenticMode({ catchUp = false } = {}) {
  if (!state.settings.agentEnabled) return;
  const prepared = await ensureAgentDocsInWorkspace();
  if (!prepared.ok) toast(prepared.error || 'Could not prepare AGENT.md and MEMORY.md.', 'error');
  await refreshAgentContext();
  startCronEngine();
  syncCronScheduleToNative();
  scheduleMemoryCleanupCheck(3000);
  if (catchUp) await tickCronEngine({ catchUp: true });
}

async function tickCronEngine({ catchUp = false } = {}) {
  if (!state.settings.agentEnabled || !bridge) return;
  if (cronTickRunning) return;
  cronTickRunning = true;
  try {
    const now = Date.now();
    // Only one renderer (foreground or hidden background runner) may fire
    // jobs at a time; both web views share localStorage on the same origin.
    if (!acquireCronLease(now)) return;
    let changed = false;
    const tzSignature = currentTimezoneSignature();
    if (!cronTimezoneSignature) {
      cronTimezoneSignature = tzSignature;
      try { localStorage.setItem(CRON_TZ_KEY, tzSignature); } catch { /* ignore */ }
    } else if (cronTimezoneSignature !== tzSignature) {
      // The device time zone or DST offset changed: recompute future runs
      // so "every morning at 8" stays at 8 in the new local time.
      cronTimezoneSignature = tzSignature;
      try { localStorage.setItem(CRON_TZ_KEY, tzSignature); } catch { /* ignore */ }
      const removeIds = [];
      for (const job of state.cronJobs) {
        if (!job.enabled) { job.nextRunAt = null; continue; }
        if (job.oneShot) {
          if (!Number.isFinite(job.runAt) || job.runAt <= 0) removeIds.push(job.id);
          else job.nextRunAt = job.runAt;
          continue;
        }
        try {
          job.nextRunAt = AGENT.nextCronOccurrence(job.schedule, now);
        } catch {
          job.nextRunAt = null;
        }
        if (!job.nextRunAt) removeIds.push(job.id);
      }
      if (removeIds.length) removeCronJobsByIds(removeIds);
      changed = true;
    }
    const removeIds = [];
    for (const job of state.cronJobs) {
      if (!job.enabled) continue;
      if (job.oneShot) {
        if (!Number.isFinite(job.runAt) || job.runAt <= 0) {
          removeIds.push(job.id);
          continue;
        }
        if (!Number.isFinite(job.nextRunAt) || job.nextRunAt <= 0) {
          job.nextRunAt = job.runAt;
          changed = true;
        }
      } else if (!Number.isFinite(job.nextRunAt) || job.nextRunAt <= 0) {
        try {
          job.nextRunAt = AGENT.nextCronOccurrence(job.schedule, now);
        } catch {
          job.nextRunAt = null;
        }
        if (!job.nextRunAt) {
          removeIds.push(job.id);
          continue;
        }
        changed = true;
      }
      if (!job.enabled || !job.nextRunAt) continue;
      if (job.nextRunAt <= now && !cronRunningJobs.has(job.id) && !cronQueuedSet.has(job.id)) {
        // Catch up at most once per job: missed occurrences are coalesced
        // into a single run (one-off jobs run once and are then removed).
        cronQueuedSet.add(job.id);
        cronQueuedJobs.push(job.id);
      }
    }
    if (removeIds.length) removeCronJobsByIds(removeIds);
    if (changed) saveCronJobs();
    processCronQueue();
  } finally {
    cronTickRunning = false;
  }
}

function processCronQueue() {
  if (!state.settings.agentEnabled) return;
  while (cronRunningJobs.size < CRON_MAX_CONCURRENT && cronQueuedJobs.length) {
    const id = cronQueuedJobs.shift();
    cronQueuedSet.delete(id);
    const job = state.cronJobs.find((item) => item.id === id);
    if (!job || !job.enabled || cronRunningJobs.has(job.id)) continue;
    const now = Date.now();
    if (job.oneShot) {
      if (!Number.isFinite(job.runAt) || job.runAt <= 0) {
        removeCronJobsByIds([job.id]);
        continue;
      }
    } else if (Number.isFinite(job.nextRunAt) && job.nextRunAt <= now) {
      let next = null;
      try {
        next = AGENT.nextCronOccurrence(job.schedule, now);
      } catch {
        next = null;
      }
      if (!next) {
        removeCronJobsByIds([job.id]);
        continue;
      }
      job.nextRunAt = next;
    }
    job.updatedAt = now;
    saveCronJobs();
    const failScheduledStart = (message) => {
      job.lastRunAt = Date.now();
      job.lastStatus = 'error';
      job.lastError = message || 'Could not start the scheduled session.';
      job.updatedAt = Date.now();
      if (job.oneShot) {
        // Keep a failed one-off job so it can catch up once the blocker
        // (for example a missing API key) is fixed, but back off instead
        // of retrying on every tick.
        job.nextRunAt = Date.now() + 60 * 1000;
      }
      saveCronJobs();
      processCronQueue();
    };
    startCronSession(job, { source: 'schedule' }).then((result) => {
      if (!result || !result.ok) {
        failScheduledStart(result && result.error);
      }
    }).catch((error) => {
      failScheduledStart(error && error.message);
    });
  }
}

async function startCronSession(job, { source = 'schedule' } = {}) {
  if (!job || !state.settings.agentEnabled) {
    return { ok: false, error: 'Agentic Mode is disabled in Settings.' };
  }
  if (cronRunningJobs.has(job.id)) {
    return { ok: false, error: `Cron job "${job.name}" is already running.` };
  }
  if (cronRunningJobs.size >= CRON_MAX_CONCURRENT) {
    return { ok: false, error: `Too many scheduled sessions are already running (limit ${CRON_MAX_CONCURRENT}). Try again shortly.` };
  }
  if (!bridge) return { ok: false, error: 'Scheduled sessions need the isochat app.' };
  if (!canSendWithCurrentModel()) {
    return { ok: false, error: 'Add your Isoquant API key before scheduled jobs can run.' };
  }
  cronRunningJobs.add(job.id);
  try {
    await refreshAgentContext();
    if (!state.cronJobs.includes(job)) {
      cronRunningJobs.delete(job.id);
      return { ok: false, error: 'That cron job no longer exists.' };
    }
    const now = Date.now();
    const chat = {
      id: uid('chat'),
      title: clampText(job.name || 'Scheduled job', 80),
      createdAt: now,
      updatedAt: now,
      draft: '',
      kind: 'cron',
      cronJobId: job.id,
      cronJobName: job.name,
      cronRunId: uid('run'),
      memoryExcerpt: typeof state.memoryExcerpt === 'string' ? state.memoryExcerpt : '',
      messages: [],
    };
    const userMsg = createUserMessage(job.prompt, []);
    const assistantMsg = createAssistantMessage();
    chat.messages.push(userMsg, assistantMsg);
    state.chats.push(chat);
    job.lastRunAt = now;
    job.lastStatus = 'running';
    job.lastChatId = chat.id;
    delete job.lastError;
    job.updatedAt = now;
    saveChat(chat);
    saveCronJobs();
    renderSidebar();
    await beginCompletion(chat, assistantMsg);
    let oneShotRemoved = false;
    if (job.oneShot && state.cronJobs.includes(job)) {
      // One-off jobs are consumed once their session has started.
      removeCronJobsByIds([job.id]);
      oneShotRemoved = true;
    }
    return { ok: true, chatId: chat.id, chat, source, oneShotRemoved };
  } catch (error) {
    cronRunningJobs.delete(job.id);
    return { ok: false, error: (error && error.message) || 'Could not start the scheduled session.' };
  }
}

function completeCronRun(chat, status, errorMessage = '') {
  if (!chat || chat.kind !== 'cron' || !chat.cronJobId) return;
  const job = state.cronJobs.find((item) => item.id === chat.cronJobId);
  if (job && job.lastChatId === chat.id && job.lastStatus === 'running') {
    const finalStatus = status === 'error' ? 'error' : status === 'stopped' ? 'stopped' : 'done';
    job.lastStatus = finalStatus;
    if (finalStatus === 'error') job.lastError = errorMessage || 'Scheduled session failed.';
    else delete job.lastError;
    job.updatedAt = Date.now();
    saveCronJobs();
  }
  cronRunningJobs.delete(chat.cronJobId);
  if (els.cronDialog && els.cronDialog.open && !els.cronListView.hidden) renderCronList();
  processCronQueue();
  pruneCronSessions().catch(() => {});
}

function pruneCronSessions() {
  if (cronPruneInFlight) return cronPruneInFlight;
  cronPruneInFlight = (async () => {
    try {
      const protectedIds = [state.activeId, ...state.streams.keys()].filter(Boolean);
      const remove = AGENT.selectCronSessionsToPrune(state.chats, {
        now: Date.now(),
        protectedIds,
      });
      if (!remove.length) return;
      const removeSet = new Set(remove);
      state.chats = state.chats.filter((chat) => !removeSet.has(chat.id));
      if (removeSet.has(state.editingChatId)) state.editingChatId = null;
      for (const id of remove) await deleteChatRecord(id);
      renderSidebar();
    } catch {
      // Pruning is best-effort; try again after the next run.
    } finally {
      cronPruneInFlight = null;
    }
  })();
  return cronPruneInFlight;
}

function parseAgentToolArguments(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw !== 'string' || !raw.trim()) return {};
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Tool arguments must be a JSON object.');
  }
  return parsed;
}

function withAgentToolLock(fn) {
  const run = agentToolQueue.then(fn, fn);
  agentToolQueue = run.catch(() => {});
  return run;
}

async function executeAgentTool(name, rawArguments, chat) {
  const isSkill = name.startsWith('skill_');
  const isMemory = name.startsWith('memory_');
  const isCron = name.startsWith('cron_');
  const isNotify = name === 'notify_user';
  const isPersona = name.startsWith('persona_');
  if (!isSkill && !isMemory && !isCron && !isNotify && !isPersona) return null;
  const isCronChat = Boolean(chat && chat.kind === 'cron');
  const isMaintenanceChat = Boolean(chat && chat.kind === 'memory-maintenance');
  if (isSkill) {
    if (isMaintenanceChat) {
      return { ok: false, error: `${name} is not available in maintenance sessions.` };
    }
    try {
      const args = parseAgentToolArguments(rawArguments);
      return executeSkillTool(name, args, chat);
    } catch (error) {
      return { ok: false, error: (error && error.message) || 'Skill tool failed.' };
    }
  }
  if (!state.settings.agentEnabled) {
    return { ok: false, error: 'Agentic Mode is disabled in Settings.' };
  }
  if (isNotify && !isCronChat) {
    return { ok: false, error: 'notify_user is only available in scheduled cron sessions.' };
  }
  if (isCron && isCronChat) {
    return { ok: false, error: 'Cron management tools are not available in scheduled sessions.' };
  }
  if (isPersona && (isCronChat || isMaintenanceChat)) {
    return { ok: false, error: `${name} is not available in scheduled or maintenance sessions.` };
  }
  return withAgentToolLock(async () => {
    try {
      const args = parseAgentToolArguments(rawArguments);
      if (isNotify) {
        const title = clampText(args.title, 80) || 'isochat scheduled update';
        const body = clampText(args.body, 500);
        if (!body) return { ok: false, error: 'notify_user requires a non-empty body.' };
        if (!bridge || typeof bridge.notify !== 'function') {
          return { ok: false, error: 'Notifications are unavailable.' };
        }
        const result = await bridge.notify({ title, body, chatId: chat.id });
        if (!result || !result.ok) {
          return { ok: false, error: (result && result.error) || 'Could not show the notification.' };
        }
        return { ok: true, content: `Notification shown: ${title}` };
      }
      if (isMemory) return await executeMemoryTool(name, args);
      if (isPersona) return executePersonaTool(name, args, chat);
      return await executeCronTool(name, args);
    } catch (error) {
      return { ok: false, error: (error && error.message) || 'Agent tool failed.' };
    }
  });
}

function executeSkillTool(name, args, chat) {
  const appliedIds = new Set(appliedSkillIdsForChat(chat));
  const resolveSkill = (idArg, nameArg) => {
    if (typeof idArg === 'string' && idArg.trim()) {
      const byId = getSkillById(idArg.trim());
      if (!byId) return { error: `No skill found with id "${idArg.trim()}".` };
      return { skill: byId };
    }
    if (typeof nameArg === 'string' && nameArg.trim()) {
      const byName = findSkillByName(nameArg);
      if (!byName) return { error: `No skill found named "${nameArg.trim()}".` };
      return { skill: byName };
    }
    return { error: `Specify a skill id or name for ${name}.` };
  };

  if (name === 'skill_read') {
    const resolved = resolveSkill(args.id, args.name);
    if (resolved.error) return { ok: false, error: resolved.error };
    const skill = resolved.skill;
    const parts = [
      `Name: ${skill.name}`,
      `ID: ${skill.id}`,
      `Applied to this chat: ${appliedIds.has(skill.id) ? 'yes' : 'no'}`,
    ];
    if (skill.description) parts.push(`Description: ${skill.description}`);
    parts.push('', skill.instructions);
    return { ok: true, content: parts.join('\n') };
  }

  if (name === 'skill_apply') {
    const resolved = resolveSkill(args.id, args.name);
    if (resolved.error) return { ok: false, error: resolved.error };
    const skill = resolved.skill;
    if (!chat) return { ok: false, error: 'No active chat to apply a skill to.' };
    if (appliedIds.has(skill.id)) {
      return { ok: true, content: `Skill "${skill.name}" is already applied to this chat.` };
    }
    applySkillToChat(chat, skill.id);
    return { ok: true, content: `Applied skill "${skill.name}" (id: ${skill.id}) to this chat. Its instructions will persist for subsequent turns.` };
  }

  if (name === 'skill_unapply') {
    if (!chat) return { ok: false, error: 'No active chat.' };
    const hasId = typeof args.id === 'string' && args.id.trim().length > 0;
    const hasName = typeof args.name === 'string' && args.name.trim().length > 0;
    if (!hasId && !hasName) {
      const removed = unapplySkillFromChat(chat, null);
      if (!removed.length) return { ok: true, content: 'No skills were applied to this chat.' };
      return { ok: true, content: `Cleared ${removed.length} applied skill${removed.length === 1 ? '' : 's'} from this chat.` };
    }
    const resolved = resolveSkill(args.id, args.name);
    if (resolved.error) return { ok: false, error: resolved.error };
    const skill = resolved.skill;
    const removed = unapplySkillFromChat(chat, skill.id);
    if (!removed.length) {
      return { ok: true, content: `Skill "${skill.name}" was not applied to this chat.` };
    }
    return { ok: true, content: `Removed skill "${skill.name}" from this chat.` };
  }

  return { ok: false, error: `Unknown skill tool: ${name}` };
}

function executePersonaTool(name, args, chat) {
  const currentId = activePersonaId(chat);
  const resolveTarget = (idArg, nameArg) => {
    if (typeof idArg === 'string' && idArg.trim()) {
      const byId = getPersonaById(idArg.trim());
      if (!byId) return { error: `No persona found with id "${idArg.trim()}".` };
      return { persona: byId };
    }
    if (typeof nameArg === 'string' && nameArg.trim()) {
      const byName = findPersonaByName(nameArg);
      if (!byName) return { error: `No persona found named "${nameArg.trim()}".` };
      return { persona: byName };
    }
    const active = getPersonaById(currentId);
    if (!active) return { error: 'No persona is currently active for this chat. Specify an id or name, or use persona_add to create one.' };
    return { persona: active };
  };

  if (name === 'persona_list') {
    const lines = [
      `- No Persona (no custom persona instructions)${!currentId ? ' [ACTIVE]' : ''}`,
      ...state.personas.map((persona) => {
        const activeTag = persona.id === currentId ? ' [ACTIVE]' : '';
        const desc = persona.description ? ` — ${persona.description}` : '';
        return `- ${persona.name} (id: ${persona.id})${activeTag}${desc}`;
      }),
    ];
    return { ok: true, content: lines.join('\n') };
  }

  if (name === 'persona_read') {
    const resolved = resolveTarget(args.id, args.name);
    if (resolved.error) return { ok: false, error: resolved.error };
    const p = resolved.persona;
    const parts = [
      `Name: ${p.name}`,
      `ID: ${p.id}`,
      `Active in this chat: ${p.id === currentId ? 'yes' : 'no'}`,
    ];
    if (p.description) parts.push(`Description: ${p.description}`);
    parts.push('', p.instructions);
    return { ok: true, content: parts.join('\n') };
  }

  if (name === 'persona_add') {
    const personaName = clampText(args.name, MAX_PERSONA_NAME);
    const description = clampText(args.description, MAX_PERSONA_DESCRIPTION);
    const instructions = normalizeSkillText(args.instructions, MAX_PERSONA_INSTRUCTIONS);
    if (!personaName) return { ok: false, error: 'persona_add requires a non-empty name.' };
    if (!instructions) return { ok: false, error: 'persona_add requires non-empty instructions.' };
    const now = Date.now();
    const persona = {
      id: uid('persona'),
      name: personaName,
      description,
      instructions,
      createdAt: now,
      updatedAt: now,
    };
    state.personas.push(persona);
    if (!savePersonas()) {
      state.personas = state.personas.filter((p) => p.id !== persona.id);
      return { ok: false, error: 'Could not save the new persona.' };
    }
    const shouldActivate = args.activate !== false;
    if (shouldActivate) setActivePersona(persona.id, chat);
    else syncHeaderControls();
    if (els.personasDialog && els.personasDialog.open) renderPersonasList();
    return {
      ok: true,
      content: shouldActivate
        ? `Created persona "${persona.name}" (id: ${persona.id}) and activated it for this chat.`
        : `Created persona "${persona.name}" (id: ${persona.id}).`,
    };
  }

  if (name === 'persona_edit') {
    // Special case: id: "" with activate: true clears the active persona (switches to No Persona).
    if (args.id === '' && args.activate === true) {
      setActivePersona(null, chat);
      if (els.personasDialog && els.personasDialog.open) renderPersonasList();
      return { ok: true, content: 'Switched this chat to No Persona (no custom persona instructions).' };
    }
    const lookupById = typeof args.id === 'string' && args.id.trim();
    const resolved = resolveTarget(args.id, lookupById ? '' : args.name);
    if (resolved.error) return { ok: false, error: resolved.error };
    const persona = resolved.persona;
    let changed = false;
    const nextNameRaw = lookupById ? args.name : args.new_name;
    if (typeof nextNameRaw === 'string') {
      const nextName = clampText(nextNameRaw, MAX_PERSONA_NAME);
      if (!nextName) return { ok: false, error: 'Persona name cannot be empty.' };
      if (nextName !== persona.name) {
        persona.name = nextName;
        changed = true;
      }
    }
    if (typeof args.description === 'string') {
      const nextDesc = clampText(args.description, MAX_PERSONA_DESCRIPTION);
      if (nextDesc !== persona.description) {
        persona.description = nextDesc;
        changed = true;
      }
    }
    if (typeof args.instructions === 'string') {
      const nextInstr = normalizeSkillText(args.instructions, MAX_PERSONA_INSTRUCTIONS);
      if (!nextInstr) return { ok: false, error: 'Persona instructions cannot be empty.' };
      if (nextInstr !== persona.instructions) {
        persona.instructions = nextInstr;
        changed = true;
      }
    }
    if (changed) {
      persona.updatedAt = Date.now();
      if (!savePersonas()) return { ok: false, error: 'Could not save persona changes.' };
    }
    const activated = args.activate === true;
    if (activated) setActivePersona(persona.id, chat);
    else if (changed) syncHeaderControls();
    if (els.personasDialog && els.personasDialog.open) renderPersonasList();
    if (changed && activated) {
      return { ok: true, content: `Updated persona "${persona.name}" (id: ${persona.id}) and activated it for this chat.` };
    }
    if (changed) {
      return { ok: true, content: `Updated persona "${persona.name}" (id: ${persona.id}).` };
    }
    if (activated) {
      return { ok: true, content: `Switched this chat to persona "${persona.name}" (id: ${persona.id}).` };
    }
    return { ok: true, content: `No changes made to persona "${persona.name}" (id: ${persona.id}).` };
  }

  return { ok: false, error: `Unknown persona tool: ${name}` };
}

async function readMemoryDocForAgent() {
  if (!bridge || typeof bridge.readAgentDoc !== 'function') throw new Error('MEMORY.md is unavailable.');
  const result = await bridge.readAgentDoc(AGENT.MEMORY_DOC_NAME);
  if (!result || !result.ok) throw new Error((result && result.error) || 'Could not read MEMORY.md.');
  return result.exists && typeof result.content === 'string' ? result.content : '';
}

async function writeMemoryDocForAgent(content) {
  if (!bridge || typeof bridge.writeAgentDoc !== 'function') throw new Error('MEMORY.md is unavailable.');
  const result = await bridge.writeAgentDoc(AGENT.MEMORY_DOC_NAME, content);
  if (!result || !result.ok) throw new Error((result && result.error) || 'Could not write MEMORY.md.');
  return result;
}

function recordMemoryMutation(name) {
  if (!state.settings.agentEnabled || memoryCleanupRunning) return;
  const meta = state.memoryMeta || { lastCleanupAt: 0, additionsSinceCleanup: 0, lastError: '' };
  state.memoryMeta = meta;
  if (name === 'memory_add' || name === 'memory_write') {
    meta.additionsSinceCleanup = Math.max(0, Number(meta.additionsSinceCleanup) || 0) + 1;
  }
  saveMemoryMeta();
  scheduleMemoryCleanupCheck();
}

function scheduleMemoryCleanupCheck(delay = MEMORY_CLEANUP_DEBOUNCE_MS) {
  if (!state.settings.agentEnabled || !bridge) return;
  if (memoryCleanupTimer) clearTimeout(memoryCleanupTimer);
  const wait = Math.max(1000, Number(delay) || MEMORY_CLEANUP_DEBOUNCE_MS);
  memoryCleanupTimer = setTimeout(() => {
    memoryCleanupTimer = null;
    maybeStartMemoryCleanup().catch(() => {});
  }, wait);
}

function stopMemoryCleanup() {
  if (memoryCleanupTimer) clearTimeout(memoryCleanupTimer);
  memoryCleanupTimer = null;
  if (memoryCleanupChatId) {
    const stream = state.streams.get(memoryCleanupChatId);
    if (stream) {
      try {
        stopStream(stream, { discardQueued: true });
      } catch {
        // Fall through and reset local cleanup state.
      }
    }
    if (!stream || !state.streams.has(memoryCleanupChatId)) {
      memoryCleanupRunning = false;
      memoryCleanupChatId = null;
    }
  }
}

function completeMemoryMaintenance(chat, status, errorMessage = '') {
  if (!chat || chat.kind !== 'memory-maintenance' || memoryCleanupChatId !== chat.id) return;
  memoryCleanupRunning = false;
  memoryCleanupChatId = null;
  const meta = state.memoryMeta || { lastCleanupAt: 0, additionsSinceCleanup: 0, lastError: '' };
  state.memoryMeta = meta;
  if (status === 'done') {
    meta.lastCleanupAt = Date.now();
    meta.lastAttemptAt = meta.lastCleanupAt;
    meta.additionsSinceCleanup = 0;
    delete meta.lastError;
    saveMemoryMeta();
    readMemoryDocForAgent().then((content) => {
      if (!content) return;
      meta.lastCleanupSize = AGENT.memoryStats(content).bytes;
      saveMemoryMeta();
    }).catch(() => {});
  } else if (status === 'error') {
    meta.lastAttemptAt = Date.now();
    meta.lastError = String(errorMessage || 'Memory cleanup failed.').slice(0, 1000);
    saveMemoryMeta();
    if (state.settings.agentEnabled) scheduleMemoryCleanupCheck(MEMORY_CLEANUP_RETRY_MS);
  }
}

async function maybeStartMemoryCleanup({ force = false } = {}) {
  if (!state.settings.agentEnabled || !bridge || memoryCleanupRunning) {
    if (!state.settings.agentEnabled || !bridge) return { ok: false, error: 'Agentic Mode or memory storage is unavailable.' };
    return { ok: false, error: 'Memory cleanup is already running.' };
  }
  if (!canSendWithCurrentModel()) {
    return { ok: false, error: 'Add your Isoquant API key before memory cleanup can run.' };
  }
  const metaBefore = state.memoryMeta || { lastCleanupAt: 0, additionsSinceCleanup: 0, lastError: '' };
  state.memoryMeta = metaBefore;
  if (!force && metaBefore.lastError && Number(metaBefore.lastAttemptAt) > 0) {
    const elapsed = Date.now() - Number(metaBefore.lastAttemptAt);
    if (elapsed < MEMORY_CLEANUP_RETRY_MS) {
      scheduleMemoryCleanupCheck(MEMORY_CLEANUP_RETRY_MS - elapsed);
      return { ok: false, error: metaBefore.lastError };
    }
  }
  if (!force && state.streams.size > 0) {
    scheduleMemoryCleanupCheck(30000);
    return { ok: false, waiting: true };
  }
  memoryCleanupRunning = true;
  let streamStarted = false;
  try {
    let content = await readMemoryDocForAgent();
    if (!content || !content.trim()) return { ok: false, error: 'MEMORY.md is empty.' };
    const normalized = AGENT.normalizeMemoryDocument(content);
    if (normalized !== content) {
      content = normalized;
      try {
        await writeMemoryDocForAgent(content);
      } catch {
        // Continue with the normalized view; cleanup writes are validated again.
      }
    }
    const policy = force
      ? { due: true, reason: 'Manual memory cleanup.' }
      : AGENT.shouldCleanupMemory({
        content,
        additionsSinceCleanup: metaBefore.additionsSinceCleanup,
        lastCleanupAt: metaBefore.lastCleanupAt,
        now: Date.now(),
      });
    if (!policy.due) return { ok: false, error: policy.reason || 'Memory cleanup is not due.' };
    try {
      localStorage.setItem(MEMORY_BACKUP_KEY, JSON.stringify({ content, savedAt: Date.now() }));
    } catch {
      // A failed backup should not block cleanup; memory writes still enforce caps.
    }
    const now = Date.now();
    const chat = {
      id: uid('maint'),
      title: 'Memory cleanup',
      createdAt: now,
      updatedAt: now,
      draft: '',
      kind: 'memory-maintenance',
      memoryExcerpt: '',
      messages: [],
    };
    const userMsg = createUserMessage(AGENT.MEMORY_CLEANUP_PROMPT, []);
    const assistantMsg = createAssistantMessage();
    chat.messages.push(userMsg, assistantMsg);
    memoryCleanupChatId = chat.id;
    metaBefore.lastAttemptAt = now;
    delete metaBefore.lastError;
    saveMemoryMeta();
    await beginCompletion(chat, assistantMsg);
    if (!state.streams.has(chat.id) && memoryCleanupChatId === chat.id) {
      memoryCleanupChatId = null;
      return { ok: false, error: 'Could not start memory cleanup.' };
    }
    streamStarted = true;
    return { ok: true, started: true, chatId: chat.id, reason: policy.reason };
  } catch (error) {
    if (memoryCleanupChatId && state.streams.has(memoryCleanupChatId)) {
      streamStarted = true;
      // The stream will report its own failure through completeMemoryMaintenance.
      return { ok: false, error: (error && error.message) || 'Memory cleanup failed.' };
    }
    memoryCleanupRunning = false;
    memoryCleanupChatId = null;
    const meta = state.memoryMeta || { lastCleanupAt: 0, additionsSinceCleanup: 0, lastError: '' };
    state.memoryMeta = meta;
    meta.lastAttemptAt = Date.now();
    meta.lastError = String((error && error.message) || 'Memory cleanup failed.').slice(0, 1000);
    saveMemoryMeta();
    if (state.settings.agentEnabled) scheduleMemoryCleanupCheck(MEMORY_CLEANUP_RETRY_MS);
    return { ok: false, error: meta.lastError };
  } finally {
    if (!streamStarted) memoryCleanupRunning = false;
  }
}

async function executeMemoryTool(name, args) {
  if (name === 'memory_read') {
    const content = await readMemoryDocForAgent();
    return {
      ok: true,
      content: AGENT.formatMemoryRead(content, {
        section: typeof args.section === 'string' ? args.section : 'searchable',
        offset: args.offset,
        limit: args.limit,
      }),
    };
  }
  if (name === 'memory_search') {
    if (typeof args.query !== 'string' || !args.query.trim()) {
      return { ok: false, error: 'memory_search requires a query string.' };
    }
    const content = await readMemoryDocForAgent();
    return { ok: true, content: AGENT.memorySearch(content, args.query, args.max_results) };
  }
  if (name === 'memory_add') {
    if (typeof args.content !== 'string' || !args.content.trim()) {
      return { ok: false, error: 'memory_add requires non-empty content.' };
    }
    const section = args.section === 'core' ? 'core' : 'searchable';
    if (args.section !== undefined && args.section !== 'core' && args.section !== 'searchable') {
      return { ok: false, error: 'section must be "core" or "searchable".' };
    }
    const current = await readMemoryDocForAgent();
    const result = AGENT.memoryAdd(current, {
      section,
      content: args.content,
      after: typeof args.after === 'string' ? args.after : undefined,
    });
    await writeMemoryDocForAgent(result.content);
    recordMemoryMutation('memory_add');
    const stats = result.stats;
    const label = result.section === 'core' ? 'Core Memories' : 'Searchable Memories';
    let message = `Added ${result.linesAdded} line${result.linesAdded === 1 ? '' : 's'} to ${label}. MEMORY.md is ${stats.bytes}/${AGENT.MAX_MEMORY_BYTES} bytes; Core Memories is ${stats.coreLines}/${AGENT.MAX_CORE_MEMORY_LINES} lines and ${stats.coreChars}/${AGENT.MAX_CORE_MEMORY_CHARS} characters.`;
    if (result.autoPlaced && result.related) {
      message += ` Placed after a related entry: "${result.related.slice(0, 140)}".`;
    }
    if (stats.bytes >= AGENT.MEMORY_CLEANUP_HARD_BYTES) {
      message += ' MEMORY.md is approaching its size limit; consider consolidating or pruning old details with memory_replace or memory_write.';
    }
    return { ok: true, content: message };
  }
  if (name === 'memory_replace') {
    if (typeof args.old_string !== 'string' || !args.old_string) {
      return { ok: false, error: 'memory_replace requires old_string.' };
    }
    if (typeof args.new_string !== 'string') {
      return { ok: false, error: 'memory_replace requires new_string.' };
    }
    const current = await readMemoryDocForAgent();
    const result = AGENT.memoryReplace(current, args.old_string, args.new_string, args.replace_all === true);
    await writeMemoryDocForAgent(result.content);
    recordMemoryMutation('memory_replace');
    const stats = AGENT.memoryStats(result.content);
    return { ok: true, content: `Replaced ${result.count} occurrence${result.count === 1 ? '' : 's'} in MEMORY.md (${stats.bytes}/${AGENT.MAX_MEMORY_BYTES} bytes; Core Memories ${stats.coreLines}/${AGENT.MAX_CORE_MEMORY_LINES} lines, ${stats.coreChars}/${AGENT.MAX_CORE_MEMORY_CHARS} characters).` };
  }
  if (name === 'memory_write') {
    if (typeof args.content !== 'string') {
      return { ok: false, error: 'memory_write requires content.' };
    }
    const next = AGENT.memoryWrite(args.content);
    await writeMemoryDocForAgent(next);
    recordMemoryMutation('memory_write');
    const stats = AGENT.memoryStats(next);
    return { ok: true, content: `Updated MEMORY.md (${stats.bytes}/${AGENT.MAX_MEMORY_BYTES} bytes; Core Memories ${stats.coreLines}/${AGENT.MAX_CORE_MEMORY_LINES} lines, ${stats.coreChars}/${AGENT.MAX_CORE_MEMORY_CHARS} characters).` };
  }
  return { ok: false, error: `Unknown memory tool: ${name}` };
}

async function executeCronTool(name, args) {
  if (name === 'cron_list') {
    if (!state.cronJobs.length) return { ok: true, content: 'No cron jobs are configured.' };
    const lines = state.cronJobs.map((job) => AGENT.formatCronJob(job)).join('\n\n');
    return { ok: true, content: `${lines}\n\nSchedules use the device's current local time zone.` };
  }
  if (name === 'cron_create') {
    const nameValue = clampText(args.name, AGENT.MAX_CRON_NAME_CHARS);
    const scheduleProvided = args.schedule !== undefined && args.schedule !== null && args.schedule !== '';
    const runAtProvided = args.run_at !== undefined && args.run_at !== null && args.run_at !== '';
    const schedule = typeof args.schedule === 'string' ? args.schedule.trim() : '';
    const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : '';
    if (!nameValue) return { ok: false, error: 'cron_create requires a job name.' };
    if (scheduleProvided && runAtProvided) {
      return { ok: false, error: 'Provide either schedule (recurring) or run_at (one-off), not both.' };
    }
    if (!scheduleProvided && !runAtProvided) {
      return { ok: false, error: 'cron_create requires either schedule (recurring) or run_at (one-off).' };
    }
    if (!prompt) return { ok: false, error: 'cron_create requires a prompt.' };
    if (prompt.length > AGENT.MAX_CRON_PROMPT_CHARS) {
      return { ok: false, error: `Cron prompt is too long (max ${AGENT.MAX_CRON_PROMPT_CHARS} characters).` };
    }
    if (state.cronJobs.length >= AGENT.MAX_CRON_JOBS) {
      return { ok: false, error: `Too many cron jobs (limit ${AGENT.MAX_CRON_JOBS}). Delete one before creating another.` };
    }
    const enabled = args.enabled !== false;
    const now = Date.now();
    let oneShot = false;
    let runAt = null;
    let nextRunAt = null;
    if (runAtProvided) {
      try {
        runAt = AGENT.parseOneOffRunAt(args.run_at, now);
      } catch (error) {
        return { ok: false, error: error.message };
      }
      oneShot = true;
      nextRunAt = enabled ? runAt : null;
    } else {
      if (!schedule) return { ok: false, error: 'cron_create requires a non-empty schedule.' };
      let parsed;
      try {
        parsed = AGENT.parseCronExpression(schedule);
      } catch (error) {
        return { ok: false, error: error.message };
      }
      nextRunAt = enabled ? AGENT.nextCronOccurrence(parsed, now) : null;
      if (enabled && !nextRunAt) {
        return { ok: false, error: 'That schedule has no upcoming run in the next 10 years.' };
      }
    }
    const job = {
      id: uid('cron'),
      name: nameValue,
      oneShot,
      schedule: oneShot ? '' : schedule,
      prompt,
      enabled,
      createdAt: now,
      updatedAt: now,
      nextRunAt,
      ...(oneShot ? { runAt } : {}),
    };
    state.cronJobs.push(job);
    saveCronJobs();
    return { ok: true, content: `Created cron job.\n\n${AGENT.formatCronJob(job)}` };
  }
  if (name === 'cron_update') {
    const id = typeof args.id === 'string' ? args.id.trim() : '';
    const job = state.cronJobs.find((item) => item.id === id);
    if (!job) return { ok: false, error: `No cron job found with id "${id}". Use cron_list to see job ids.` };
    if (args.schedule !== undefined && args.run_at !== undefined) {
      return { ok: false, error: 'Set either schedule (recurring) or run_at (one-off), not both.' };
    }
    const candidate = { ...job };
    const now = Date.now();
    let timingChanged = false;
    let enabling = false;
    if (args.name !== undefined) {
      const nameValue = clampText(args.name, AGENT.MAX_CRON_NAME_CHARS);
      if (!nameValue) return { ok: false, error: 'Job name cannot be empty.' };
      candidate.name = nameValue;
    }
    if (args.run_at !== undefined) {
      let runAt;
      try {
        runAt = AGENT.parseOneOffRunAt(args.run_at, now);
      } catch (error) {
        return { ok: false, error: error.message };
      }
      candidate.oneShot = true;
      candidate.schedule = '';
      candidate.runAt = runAt;
      timingChanged = true;
    } else if (args.schedule !== undefined) {
      const schedule = typeof args.schedule === 'string' ? args.schedule.trim() : '';
      if (!schedule) return { ok: false, error: 'Schedule cannot be empty.' };
      try {
        AGENT.parseCronExpression(schedule);
      } catch (error) {
        return { ok: false, error: error.message };
      }
      candidate.oneShot = false;
      candidate.schedule = schedule;
      delete candidate.runAt;
      timingChanged = true;
    }
    if (args.prompt !== undefined) {
      const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : '';
      if (!prompt) return { ok: false, error: 'Prompt cannot be empty.' };
      if (prompt.length > AGENT.MAX_CRON_PROMPT_CHARS) {
        return { ok: false, error: `Cron prompt is too long (max ${AGENT.MAX_CRON_PROMPT_CHARS} characters).` };
      }
      candidate.prompt = prompt;
    }
    if (args.enabled !== undefined) {
      const nextEnabled = Boolean(args.enabled);
      if (nextEnabled && !candidate.enabled) enabling = true;
      candidate.enabled = nextEnabled;
    }
    if (!candidate.enabled) {
      candidate.nextRunAt = null;
    } else if (candidate.oneShot) {
      if (!Number.isFinite(candidate.runAt) || candidate.runAt <= 0) {
        return { ok: false, error: 'One-off job is missing a valid run time.' };
      }
      candidate.nextRunAt = candidate.runAt;
    } else if (timingChanged || enabling || !Number.isFinite(candidate.nextRunAt) || candidate.nextRunAt <= 0) {
      const next = AGENT.nextCronOccurrence(candidate.schedule, now);
      if (!next) return { ok: false, error: 'That schedule has no upcoming run in the next 10 years.' };
      candidate.nextRunAt = next;
    }
    candidate.updatedAt = now;
    Object.assign(job, candidate);
    saveCronJobs();
    return { ok: true, content: `Updated cron job.\n\n${AGENT.formatCronJob(job)}` };
  }
  if (name === 'cron_delete') {
    const id = typeof args.id === 'string' ? args.id.trim() : '';
    const index = state.cronJobs.findIndex((item) => item.id === id);
    if (index === -1) return { ok: false, error: `No cron job found with id "${id}". Use cron_list to see job ids.` };
    const [removed] = state.cronJobs.splice(index, 1);
    saveCronJobs();
    return { ok: true, content: `Deleted cron job "${removed.name}" (${removed.id}). Existing sessions are kept until retention removes them.` };
  }
  if (name === 'cron_run_now') {
    const id = typeof args.id === 'string' ? args.id.trim() : '';
    const job = state.cronJobs.find((item) => item.id === id);
    if (!job) return { ok: false, error: `No cron job found with id "${id}". Use cron_list to see job ids.` };
    if (cronRunningJobs.has(job.id)) {
      return { ok: false, error: `Cron job "${job.name}" is already running.` };
    }
    const result = await startCronSession(job, { source: 'manual' });
    if (!result.ok) return { ok: false, error: result.error };
    const consumed = result.oneShotRemoved ? ' The one-off job was removed from the schedule.' : '';
    return { ok: true, content: `Started a fresh scheduled session for "${job.name}" (chat ${result.chatId}). It runs in the background and appears under Job sessions in the sidebar.${consumed}` };
  }
  return { ok: false, error: `Unknown cron tool: ${name}` };
}

// Check API key status from the main process. One-time migration: older
// versions stored the key in localStorage; hand it to the main process
// and strip the plaintext copy once it is stored safely.
async function loadStoredApiKey() {
  let legacy = '';
  try {
    const raw = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}') || {};
    if (typeof raw.apiKey === 'string') legacy = raw.apiKey;
  } catch {
    legacy = '';
  }
  if (!bridge || typeof bridge.getKey !== 'function') return Boolean(legacy.trim());
  if (legacy && typeof bridge.setKey === 'function') {
    const stored = await bridge.setKey(legacy).catch(() => null);
    if (stored && stored.ok) {
      try {
        const raw = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}') || {};
        delete raw.apiKey;
        localStorage.setItem(SETTINGS_KEY, JSON.stringify(raw));
      } catch {
        // The stale copy disappears the next time settings are saved.
      }
    }
  }
  try {
    const result = await bridge.getKey();
    if (result && result.ok) return Boolean(result.hasKey);
    if (result && result.message) toast(result.message, 'error');
  } catch {
    // Ignore key status lookup errors.
  }
  return false;
}

async function loadStoredSearchKey() {
  if (!bridge || typeof bridge.getSearchKey !== 'function') return false;
  try {
    const result = await bridge.getSearchKey();
    if (result && result.ok) return Boolean(result.hasKey);
    if (result && result.message) toast(result.message, 'error');
  } catch {
    // Ignore key status lookup errors.
  }
  return false;
}

function ensureReasoningSupported() {
  const model = modelById(state.settings.model);
  const efforts = new Set(model ? model.efforts : ['none', 'low', 'high', 'max']);
  if (state.settings.reasoning !== 'auto' && !efforts.has(state.settings.reasoning)) {
    state.settings.reasoning = 'auto';
  }
}

function effectiveEffort(chat = null) {
  if (chat && chat.kind === 'memory-maintenance') {
    const model = modelById(state.settings.model);
    return model && Array.isArray(model.efforts) && model.efforts.includes('low') ? 'low' : null;
  }
  if (state.settings.reasoning === 'auto') return null;
  const model = modelById(state.settings.model);
  if (!model || !model.efforts.includes(state.settings.reasoning)) return null;
  return state.settings.reasoning;
}

