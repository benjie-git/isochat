'use strict';

// ---------------------------------------------------------------------
// Settings modal
// ---------------------------------------------------------------------
function showSettingsError(message) {
  els.settingsError.textContent = message;
  els.settingsError.hidden = false;
}

function clearSettingsError() {
  els.settingsError.hidden = true;
  els.settingsError.textContent = '';
}

function setKeyVisibility(visible) {
  els.apiKeyInput.type = visible ? 'text' : 'password';
  els.toggleKeyBtn.innerHTML = visible ? ICONS.eyeOff : ICONS.eye;
  els.toggleKeyBtn.setAttribute('aria-label', visible ? 'Hide API key' : 'Show API key');
  els.toggleKeyBtn.title = visible ? 'Hide API key' : 'Show API key';
}

function setSearchKeyVisibility(visible) {
  els.searchKeyInput.type = visible ? 'text' : 'password';
  els.toggleSearchKeyBtn.innerHTML = visible ? ICONS.eyeOff : ICONS.eye;
  els.toggleSearchKeyBtn.setAttribute('aria-label', visible ? 'Hide Brave Search API key' : 'Show Brave Search API key');
  els.toggleSearchKeyBtn.title = visible ? 'Hide Brave Search API key' : 'Show Brave Search API key';
}

function updateToolSettingsUI() {
  if (els.agentDocsRow) els.agentDocsRow.hidden = !els.agentEnabledInput.checked;
  updateSidebarAgentUi();
}

let workspaceCheckSeq = 0;
let workspaceCheckTimer = null;

function setWorkspaceHint(message, kind) {
  if (!els.workspaceHint) return;
  if (!message) {
    els.workspaceHint.hidden = true;
    els.workspaceHint.textContent = '';
    els.workspaceHint.className = 'workspace-hint';
    return;
  }
  els.workspaceHint.hidden = false;
  els.workspaceHint.textContent = message;
  els.workspaceHint.className = `workspace-hint ${kind === 'error' ? 'is-error' : 'is-warning'}`;
}

async function runWorkspaceCheck() {
  clearTimeout(workspaceCheckTimer);
  workspaceCheckTimer = null;
  const seq = ++workspaceCheckSeq;
  if (!bridge || typeof bridge.checkWorkspace !== 'function') {
    setWorkspaceHint('', null);
    return;
  }
  const raw = els.workspacePathInput.value.trim() || DEFAULT_WORKSPACE_LABEL;
  let result = null;
  try {
    result = await bridge.checkWorkspace(raw);
  } catch {
    result = null;
  }
  if (seq !== workspaceCheckSeq) return;
  if (!result) {
    setWorkspaceHint('', null);
    return;
  }
  if (!result.ok) {
    setWorkspaceHint(result.error || 'That workspace folder is not valid.', 'error');
    return;
  }
  if (result.warning) {
    setWorkspaceHint(result.warning, 'warning');
    return;
  }
  setWorkspaceHint('', null);
}

function scheduleWorkspaceCheck() {
  clearTimeout(workspaceCheckTimer);
  workspaceCheckTimer = setTimeout(() => {
    workspaceCheckTimer = null;
    runWorkspaceCheck();
  }, 180);
}

function openSettings({ focusKey = false } = {}) {
  closeChatMenu();
  clearSettingsError();
  setKeyVisibility(false);
  setSearchKeyVisibility(false);
  els.apiKeyInput.value = '';
  els.apiKeyInput.placeholder = state.settings.hasKey
    ? 'Saved in secure storage (leave blank to keep)'
    : 'Paste your API key';
  els.searchKeyInput.value = '';
  els.searchKeyInput.placeholder = state.settings.hasSearchKey
    ? 'Saved in secure storage (leave blank to keep)'
    : 'Paste your Brave Search API key';
  els.clearSearchKeyBtn.hidden = !state.settings.hasSearchKey;
  const base = state.settings.apiBase === DEFAULT_API_BASE ? '' : state.settings.apiBase;
  els.apiBaseInput.value = base;
  els.localPortInput.value = state.settings.localPort || '';
  els.softMaxInput.value = String(normalizeSoftMaxTokens(state.settings.softMaxTokens));
  els.advancedDetails.open = base !== '' || Boolean(state.settings.localPort);
  els.webEnabledInput.checked = state.settings.webEnabled;
  els.fileEnabledInput.checked = state.settings.fileEnabled;
  els.agentEnabledInput.checked = state.settings.agentEnabled;
  els.workspacePathInput.value = compactWorkspacePath(state.workspacePath);
  setWorkspaceHint('', null);
  runWorkspaceCheck();
  updateToolSettingsUI();
  els.clearChatsBtn.disabled = state.chats.length === 0;
  els.settingsDialog.showModal();
  setTimeout(() => {
    if (focusKey || !state.settings.hasKey) els.apiKeyInput.focus();
    else els.webEnabledInput.focus();
  }, 20);
}

function closeSettings() {
  if (workspaceCheckTimer) {
    clearTimeout(workspaceCheckTimer);
    workspaceCheckTimer = null;
  }
  workspaceCheckSeq += 1;
  if (els.settingsDialog.open) els.settingsDialog.close();
}

async function handleSettingsSubmit(event) {
  event.preventDefault();
  clearSettingsError();

  const apiKey = els.apiKeyInput.value.trim();
  const searchKey = els.searchKeyInput.value.trim();
  const webEnabled = els.webEnabledInput.checked;
  const fileEnabled = els.fileEnabledInput.checked;
  const agentEnabled = els.agentEnabledInput.checked;
  const rawWorkspace = els.workspacePathInput.value.trim() || DEFAULT_WORKSPACE_LABEL;
  const rawBase = els.apiBaseInput.value.trim();
  const rawLocalPort = els.localPortInput.value.trim();
  const rawSoftMax = els.softMaxInput.value.trim();
  let softMaxTokens = DEFAULT_SOFT_MAX_TOKENS;
  let apiBase = DEFAULT_API_BASE;
  let localPort = '';

  if (rawLocalPort) {
    const normalized = normalizeLocalPort(rawLocalPort);
    if (!normalized) {
      showSettingsError('Local server port must be a whole number between 1 and 65535.');
      els.advancedDetails.open = true;
      els.localPortInput.focus();
      return;
    }
    localPort = normalized;
  }

  if (rawSoftMax) {
    const parsedSoftMax = Number(rawSoftMax);
    if (!Number.isFinite(parsedSoftMax) || parsedSoftMax < MIN_SOFT_MAX_TOKENS || parsedSoftMax > 100000000) {
      showSettingsError(`Soft max context must be between ${MIN_SOFT_MAX_TOKENS.toLocaleString()} and 100,000,000 tokens.`);
      els.advancedDetails.open = true;
      els.softMaxInput.focus();
      return;
    }
    softMaxTokens = Math.floor(parsedSoftMax);
  }

  if (rawBase) {
    let parsed;
    try {
      parsed = new URL(rawBase);
    } catch {
      showSettingsError('Enter a valid API base URL, such as https://api.isoquant.ai/v1.');
      els.advancedDetails.open = true;
      els.apiBaseInput.focus();
      return;
    }
    const localHosts = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
    if (!['https:', 'http:'].includes(parsed.protocol)) {
      showSettingsError('The API base URL must start with https:// (or http:// for localhost).');
      els.advancedDetails.open = true;
      els.apiBaseInput.focus();
      return;
    }
    if (parsed.protocol === 'http:' && !localHosts.has(parsed.hostname)) {
      showSettingsError('Use https:// for non-local API base URLs.');
      els.advancedDetails.open = true;
      els.apiBaseInput.focus();
      return;
    }
    apiBase = rawBase.replace(/\/+$/, '');
  }

  const before = state.settings;
  const wasAgentEnabled = Boolean(before.agentEnabled);
  const keyEntered = apiKey.length > 0;
  const connectionChanged = keyEntered || apiBase !== before.apiBase || localPort !== before.localPort;
  if (bridge && typeof bridge.setWorkspace === 'function') {
    if (typeof bridge.checkWorkspace === 'function') {
      let checked = null;
      try {
        checked = await bridge.checkWorkspace(rawWorkspace);
      } catch {
        checked = null;
      }
      if (checked && !checked.ok) {
        const errorMessage = checked.error || 'That workspace folder is not valid.';
        showSettingsError(errorMessage);
        setWorkspaceHint(errorMessage, 'error');
        els.advancedDetails.open = true;
        els.workspacePathInput.focus();
        return;
      }
      const workspaceChanged = rawWorkspace !== compactWorkspacePath(state.workspacePath);
      if (checked && checked.warning && workspaceChanged) {
        setWorkspaceHint(checked.warning, 'warning');
        if (!window.confirm(`This workspace folder gives broad file access:\n\n${checked.warning}\n\nUse this folder anyway?`)) {
          els.workspacePathInput.focus();
          return;
        }
      }
    }
    let savedWorkspace = null;
    try {
      savedWorkspace = await bridge.setWorkspace(rawWorkspace);
    } catch {
      savedWorkspace = null;
    }
    if (!savedWorkspace || !savedWorkspace.ok) {
      const errorMessage = (savedWorkspace && savedWorkspace.error) || 'That workspace folder is not valid.';
      showSettingsError(errorMessage);
      setWorkspaceHint(errorMessage, 'error');
      els.advancedDetails.open = true;
      els.workspacePathInput.focus();
      return;
    }
    state.workspacePath = savedWorkspace.workspace;
    if (savedWorkspace.warning) setWorkspaceHint(savedWorkspace.warning, 'warning');
  }
  let hasKey = before.hasKey;
  if (keyEntered && bridge && typeof bridge.setKey === 'function') {
    let stored = null;
    try {
      stored = await bridge.setKey(apiKey);
    } catch {
      stored = null;
    }
    if (!stored || !stored.ok) {
      showSettingsError((stored && stored.message) || 'The API key could not be saved to secure storage. Try again.');
      return;
    }
    hasKey = Boolean(stored.hasKey);
    if (!stored.encrypted) {
      toast('OS secure storage is unavailable; the API key was saved in a user-only file.', 'error');
    }
  }
  let hasSearchKey = before.hasSearchKey;
  if (searchKey && bridge && typeof bridge.setSearchKey === 'function') {
    let stored = null;
    try {
      stored = await bridge.setSearchKey(searchKey);
    } catch {
      stored = null;
    }
    if (!stored || !stored.ok) {
      showSettingsError((stored && stored.message) || 'The Brave Search API key could not be saved to secure storage. Try again.');
      return;
    }
    hasSearchKey = Boolean(stored.hasKey);
    if (!stored.encrypted) {
      toast('OS secure storage is unavailable; the Brave Search API key was saved in a user-only file.', 'error');
    }
  }
  state.settings = { ...state.settings, hasKey, hasSearchKey, apiBase, localPort, softMaxTokens, webEnabled, fileEnabled, agentEnabled };
  saveSettings();
  await refreshToolCatalog();
  if (agentEnabled) {
    await prepareAgenticMode({ catchUp: true });
    if (!wasAgentEnabled && bridge && typeof bridge.requestNotifications === 'function') {
      try {
        const permission = await bridge.requestNotifications();
        if (permission && permission.granted === false) {
          toast('Notifications are off. Scheduled sessions can still run, but notify_user will not reach you until notifications are allowed in system settings.', 'error');
        }
      } catch {
        // Notification permission is optional for scheduling.
      }
    }
  } else {
    stopCronEngine();
    stopMemoryCleanup();
    state.agentDoc = '';
    state.memoryExcerpt = '';
  }
  closeSettings();
  updateSidebarAgentUi();
  syncHeaderControls();
  updateEmptyState();
  updateComposerState();
  if (connectionChanged) refreshModels();
  queueAutoCompaction(activeChat());
  toast('Settings saved.');
}

async function clearAllChats() {
  if (!state.chats.length) return;
  if (!window.confirm('Delete all chats stored on this device? This can’t be undone.')) return;
  for (const record of Array.from(state.compactions.values())) record.cancel();
  state.compactions.clear();
  state.expandedCompactions.clear();
  state.openReasoning.clear();
  for (const stream of Array.from(state.streams.values())) stopStream(stream, { discardQueued: true });
  cancelChatDraftSave();
  state.chats = [];
  state.activeId = null;
  saveActiveChatPreference(null);
  state.editingChatId = null;
  state.newChatDraft = '';
  saveNewChatDraft();
  await clearChatRecords();
  els.clearChatsBtn.disabled = true;
  pinnedToBottom = true;
  renderAll({ anchor: 'bottom' });
  toast('All chats deleted.');
}

// ---------------------------------------------------------------------
// App version and update checks
// ---------------------------------------------------------------------
let appVersion = '';
let pendingReleaseUrl = '';
let updateCheckInFlight = false;
let promptedRelease = '';

function formatVersion(version) {
  const raw = String(version || '').trim();
  if (!raw) return '';
  return /^v/i.test(raw) ? raw : `v${raw}`;
}

function setAppVersion(version) {
  if (!version) return;
  appVersion = String(version);
  if (els.settingsVersion) els.settingsVersion.textContent = formatVersion(appVersion);
}

function normalizeDeviceInfo(info) {
  const source = info && typeof info === 'object' ? info : {};
  const width = Math.round(Number(source?.screen?.width));
  const height = Math.round(Number(source?.screen?.height));
  const scale = Number(source?.screen?.scale);
  let screen = Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0
    ? { width, height, scale: Number.isFinite(scale) && scale > 0 ? scale : 1 }
    : null;
  if (!screen) {
    const fallbackWidth = Math.round(Number(window.screen && window.screen.width));
    const fallbackHeight = Math.round(Number(window.screen && window.screen.height));
    const fallbackScale = Number(window.devicePixelRatio) || 1;
    if (Number.isFinite(fallbackWidth) && fallbackWidth > 0 && Number.isFinite(fallbackHeight) && fallbackHeight > 0) {
      screen = { width: fallbackWidth, height: fallbackHeight, scale: fallbackScale };
    }
  }
  let fallbackLocale = '';
  try {
    fallbackLocale = Intl.DateTimeFormat().resolvedOptions().locale || navigator.language || '';
  } catch {
    fallbackLocale = navigator.language || '';
  }
  const locale = String((typeof source.locale === 'string' && source.locale.trim()) || fallbackLocale || '')
    .trim()
    .replace(/_/g, '-');
  return {
    os: typeof source.os === 'string' ? source.os.trim() : '',
    device: typeof source.device === 'string' ? source.device.trim() : '',
    locale,
    screen,
  };
}

function formatDisplayScale(scale) {
  const value = Number(scale);
  if (!Number.isFinite(value) || value <= 0) return '';
  return Number.isInteger(value) ? `${value}` : value.toFixed(2).replace(/0+$/, '').replace(/\.$/, '');
}

function formatDeviceSummary(info) {
  if (!info) return '';
  const parts = [];
  if (info.os) parts.push(info.os);
  if (info.device) parts.push(info.device);
  if (info.locale) parts.push(`locale ${info.locale}`);
  if (info.screen) {
    const scale = formatDisplayScale(info.screen.scale);
    parts.push(`primary display ${info.screen.width}×${info.screen.height} pt${scale ? ` @${scale}x` : ''}`);
  }
  return parts.join(', ');
}

async function loadAppInfo() {
  if (!bridge || typeof bridge.appInfo !== 'function') {
    state.deviceInfo = normalizeDeviceInfo(null);
    return;
  }
  try {
    const info = await bridge.appInfo();
    if (info && info.version) setAppVersion(info.version);
    state.deviceInfo = normalizeDeviceInfo(info);
  } catch {
    // The version/device details are a nicety; the app still works without them.
    if (!state.deviceInfo) state.deviceInfo = normalizeDeviceInfo(null);
  }
}

function closeUpdateDialog() {
  if (els.updateDialog.open) els.updateDialog.close();
}

function showUpdateDialog(result) {
  pendingReleaseUrl = result.releaseUrl || '';
  if (!pendingReleaseUrl) return;
  els.updateLatestVersion.textContent = formatVersion(result.latestVersion);
  els.updateCurrentVersion.textContent = formatVersion(result.currentVersion || appVersion);
  if (!els.updateDialog.open) els.updateDialog.showModal();
}

async function runUpdateCheck({ manual = false } = {}) {
  if (!bridge || typeof bridge.checkForUpdate !== 'function') {
    if (manual) toast('Update checks are only available in the desktop app.', 'error');
    return;
  }
  if (updateCheckInFlight) return;
  updateCheckInFlight = true;
  if (manual) {
    els.checkUpdatesBtn.disabled = true;
    els.checkUpdatesBtn.textContent = 'Checking…';
  }
  let result = null;
  try {
    result = await bridge.checkForUpdate();
  } catch {
    result = null;
  }
  updateCheckInFlight = false;
  if (manual) {
    els.checkUpdatesBtn.disabled = false;
    els.checkUpdatesBtn.textContent = 'Check for updates';
  }
  if (!result || !result.ok) {
    if (manual) toast((result && result.error) || 'Could not check for updates.', 'error');
    return;
  }
  if (result.currentVersion) setAppVersion(result.currentVersion);
  if (result.updateAvailable && result.releaseUrl) {
    const key = `${result.latestVersion}|${result.releaseUrl}`;
    // One automatic notice per release per launch; a manual check can open it again.
    if (!manual && promptedRelease === key) return;
    promptedRelease = key;
    showUpdateDialog(result);
    return;
  }
  if (manual) {
    toast(`isochat ${formatVersion(appVersion)} is up to date.`);
  }
}

// ---------------------------------------------------------------------
// Toasts
// ---------------------------------------------------------------------
function toast(message, tone = 'default') {
  const node = document.createElement('div');
  node.className = `toast${tone === 'error' ? ' error' : ''}`;
  node.textContent = message;
  els.toastHost.appendChild(node);
  while (els.toastHost.children.length > 3) els.toastHost.firstElementChild.remove();
  setTimeout(() => {
    node.classList.add('out');
    setTimeout(() => node.remove(), 220);
  }, 3200);
}

function legacyCopy(text) {
  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.style.position = 'fixed';
  area.style.left = '-9999px';
  area.style.top = '0';
  document.body.appendChild(area);
  area.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }
  area.remove();
  return ok;
}

async function copyText(text, button) {
  let ok = false;
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      ok = true;
    }
  } catch {
    ok = false;
  }
  if (!ok) ok = legacyCopy(text);
  if (!ok) {
    toast('Could not copy to the clipboard.', 'error');
    return;
  }
  if (button) {
    const original = button.innerHTML;
    button.innerHTML = `${ICONS.check}<span>Copied</span>`;
    setTimeout(() => {
      if (button.isConnected) button.innerHTML = original;
    }, 1400);
  }
}

