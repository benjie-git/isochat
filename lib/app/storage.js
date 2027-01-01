'use strict';

// ---------------------------------------------------------------------
// Settings persistence (localStorage)
// ---------------------------------------------------------------------
function normalizeSoftMaxTokens(value) {
  const n = Math.floor(Number(value));
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_SOFT_MAX_TOKENS;
  return Math.max(MIN_SOFT_MAX_TOKENS, Math.min(100000000, n));
}

function loadSettings() {
  let raw = {};
  try {
    raw = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}') || {};
  } catch {
    raw = {};
  }
  const known = new Set(FALLBACK_MODELS.flatMap((m) => m.efforts));
  // The API key is never read from localStorage; the main process keeps
  // it in safeStorage and it is loaded separately at boot.
  return {
    hasKey: false,
    hasSearchKey: false,
    model: typeof raw.model === 'string' && raw.model ? raw.model : FALLBACK_MODELS[0].id,
    reasoning: typeof raw.reasoning === 'string' && (raw.reasoning === 'auto' || known.has(raw.reasoning)) ? raw.reasoning : 'auto',
    apiBase: typeof raw.apiBase === 'string' && raw.apiBase.trim() ? raw.apiBase.trim() : DEFAULT_API_BASE,
    localPort: normalizeLocalPort(raw.localPort),
    softMaxTokens: raw.softMaxTokens === undefined ? DEFAULT_SOFT_MAX_TOKENS : normalizeSoftMaxTokens(raw.softMaxTokens),
    reasoningBlocksOpen: raw.reasoningBlocksOpen === true,
    webEnabled: raw.webEnabled !== false,
    fileEnabled: raw.fileEnabled !== false,
    agentEnabled: raw.agentEnabled === true,
  };
}

function saveSettings() {
  try {
    // Everything except the API key; the key lives in the main process
    // (safeStorage) and must not reach localStorage.
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({
      model: state.settings.model,
      reasoning: state.settings.reasoning,
      apiBase: state.settings.apiBase,
      localPort: state.settings.localPort,
      softMaxTokens: state.settings.softMaxTokens,
      reasoningBlocksOpen: Boolean(state.settings.reasoningBlocksOpen),
      webEnabled: state.settings.webEnabled,
      fileEnabled: state.settings.fileEnabled,
      agentEnabled: state.settings.agentEnabled,
    }));
  } catch {
    toast('Could not save settings locally.', 'error');
  }
}

function compactWorkspacePath(value) {
  const text = String(value || '').trim();
  if (!text) return DEFAULT_WORKSPACE_LABEL;
  return text.replace(/^\/Users\/[^/]+/, '~');
}

function toolsAreEnabled() {
  return Boolean(state.settings.webEnabled || state.settings.fileEnabled || state.toolDefinitions.length);
}

async function refreshWorkspacePath() {
  if (!bridge || typeof bridge.getWorkspace !== 'function') return;
  try {
    const result = await bridge.getWorkspace();
    if (result && result.ok && typeof result.workspace === 'string') state.workspacePath = result.workspace;
  } catch {
    // Keep the last known path.
  }
}

async function refreshToolCatalog() {
  if (!bridge || typeof bridge.listTools !== 'function') {
    state.toolDefinitions = [];
    return;
  }
  try {
    const result = await bridge.listTools({
      allowFiles: state.settings.fileEnabled,
      allowWeb: state.settings.webEnabled,
      allowAgent: state.settings.agentEnabled,
    });
    if (result && result.ok) {
      state.toolDefinitions = Array.isArray(result.definitions) ? result.definitions : [];
      if (typeof result.workspace === 'string') state.workspacePath = result.workspace;
    } else {
      state.toolDefinitions = [];
    }
  } catch {
    state.toolDefinitions = [];
  }
}


// ---------------------------------------------------------------------
// Chat persistence (IndexedDB)
// ---------------------------------------------------------------------
let dbPromise = null;

function openDb() {
  return new Promise((resolve, reject) => {
    if (!window.indexedDB) {
      reject(new Error('IndexedDB is unavailable.'));
      return;
    }
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains(STORE)) database.createObjectStore(STORE, { keyPath: 'id' });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('Could not open local history.'));
  });
}

function getDb() {
  if (!dbPromise) dbPromise = openDb();
  return dbPromise;
}

async function idbRequest(mode, operation) {
  const database = await getDb();
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(STORE, mode);
    let request;
    try {
      request = operation(transaction.objectStore(STORE));
    } catch (error) {
      reject(error);
      return;
    }
    transaction.oncomplete = () => resolve(request ? request.result : undefined);
    transaction.onerror = () => reject(transaction.error || request?.error || new Error('Local history error.'));
    transaction.onabort = () => reject(transaction.error || new Error('Local history transaction aborted.'));
  });
}

function warnStorage() {
  if (state.storageWarned) return;
  state.storageWarned = true;
  toast('Could not save chat history on this device.', 'error');
}

function saveChat(chat) {
  if (!chat || chat.kind === 'memory-maintenance') return Promise.resolve();
  return idbRequest('readwrite', (store) => store.put(chat)).catch(warnStorage);
}

// Per-chat drafts are saved with the chat record, debounced so typing
// does not rewrite large chats (with attachments) on every keystroke.
let draftSaveTimer = null;
let draftSaveChat = null;

function cancelChatDraftSave() {
  if (draftSaveTimer) clearTimeout(draftSaveTimer);
  draftSaveTimer = null;
  draftSaveChat = null;
}

function flushChatDraftSave() {
  const chat = draftSaveChat;
  cancelChatDraftSave();
  if (chat && state.chats.includes(chat)) saveChat(chat);
}

function scheduleChatDraftSave(chat) {
  if (draftSaveChat && draftSaveChat !== chat) flushChatDraftSave();
  draftSaveChat = chat;
  if (draftSaveTimer) clearTimeout(draftSaveTimer);
  draftSaveTimer = setTimeout(() => {
    const pending = draftSaveChat;
    cancelChatDraftSave();
    if (pending && state.chats.includes(pending)) saveChat(pending);
  }, 300);
}

// The "New chat" composer has no chat record yet, so keep its draft in
// localStorage until the first message is sent.
function loadNewChatDraft() {
  try {
    return localStorage.getItem(NEW_CHAT_DRAFT_KEY) || '';
  } catch {
    return '';
  }
}

function saveNewChatDraft() {
  try {
    if (state.newChatDraft) localStorage.setItem(NEW_CHAT_DRAFT_KEY, state.newChatDraft);
    else localStorage.removeItem(NEW_CHAT_DRAFT_KEY);
  } catch {
    // A failed draft save should never interrupt typing.
  }
}

function deleteChatRecord(id) {
  return idbRequest('readwrite', (store) => store.delete(id)).catch(warnStorage);
}

function clearChatRecords() {
  return idbRequest('readwrite', (store) => store.clear()).catch(warnStorage);
}


function saveActiveChatPreference(id) {
  try {
    localStorage.setItem(ACTIVE_CHAT_KEY, id || '');
  } catch {
    // A failed UI preference save is harmless.
  }
}

async function loadChats() {
  let loaded = [];
  try {
    loaded = await idbRequest('readonly', (store) => store.getAll());
  } catch {
    warnStorage();
  }
  const seen = new Set();
  state.chats = (Array.isArray(loaded) ? loaded : [])
    .map(sanitizeChat)
    .filter((chat) => chat && !seen.has(chat.id) && seen.add(chat.id));
  state.chats.sort((a, b) => b.updatedAt - a.updatedAt);
  const fallbackId = state.chats.length ? state.chats[0].id : null;
  let selectedId = fallbackId;
  let savedActive;
  try {
    savedActive = localStorage.getItem(ACTIVE_CHAT_KEY);
  } catch {
    savedActive = null;
  }
  if (savedActive === '') {
    selectedId = null;
  } else if (savedActive && state.chats.some((chat) => chat.id === savedActive)) {
    selectedId = savedActive;
  }
  state.activeId = selectedId;
  saveActiveChatPreference(state.activeId);
  await pruneCronSessions();
}

