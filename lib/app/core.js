'use strict';

// ---------------------------------------------------------------------
// Constants & icons
// ---------------------------------------------------------------------
const SHARED = window.ISOCHAT_SHARED;
const SANITIZE = window.ISOCHAT_SANITIZE;
const TOKENS = window.ISOCHAT_TOKENS;
const MARKDOWN = window.ISOCHAT_MARKDOWN;
const AGENT = window.ISOCHAT_AGENT;
const DEFAULT_API_BASE = SHARED.DEFAULT_API_BASE;
const DEFAULT_SOFT_MAX_TOKENS = 200000;
const MIN_SOFT_MAX_TOKENS = 8000;
const SUMMARY_CHUNK_TOKENS = 90000;
const SUMMARY_MAX_TOKENS = 8192;
const SUMMARY_MAX_CHARS = 32000;
const IMAGE_TOKEN_ESTIMATE = TOKENS.IMAGE_TOKEN_ESTIMATE;
const RENDER_PAGE_SIZE = 60;
const COMPACTION = window.ISOCHAT_COMPACTION;
const SUMMARY_SYSTEM_PROMPT = COMPACTION.SUMMARY_SYSTEM_PROMPT;
// Fallback output reserve used when capping the soft context trigger
// (and for compaction summaries) when a model has no known max_output.
const MAX_TOKENS = 16384;
const DEFAULT_MAX_OUTPUT_TOKENS = 131072;
const MAX_CONTINUATIONS = 16;
const MAX_ATTACHMENTS = 6;
const MAX_TOOL_ROUNDS = 256;
const MAX_TOOL_RESULT_CHARS = 100000;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_TEXT_BYTES = 256 * 1024;
const MAX_PDF_BYTES = 25 * 1024 * 1024;
const SETTINGS_KEY = 'isochat.settings.v1';
const CRON_JOBS_KEY = 'isochat.agent.cron.v1';
const CRON_TZ_KEY = 'isochat.agent.cronTz.v1';
const CRON_TICK_MS = 15000;
const CRON_MAX_CONCURRENT = 2;
const CRON_LEASE_KEY = 'isochat.agent.cron.lease.v1';
const CRON_LEASE_MS = 45000;
const MEMORY_META_KEY = 'isochat.agent.memory.meta.v1';
const MEMORY_BACKUP_KEY = 'isochat.agent.memory.backup.v1';
const MEMORY_CLEANUP_DEBOUNCE_MS = 15000;
const MEMORY_CLEANUP_RETRY_MS = 60 * 60 * 1000;
const SKILLS_KEY = 'isochat.skills.v1';
const SKILLS_BUILTINS_KEY = 'isochat.skills.builtins.v1';
const PERSONAS_KEY = 'isochat.personas.v1';
const PERSONAS_BUILTINS_KEY = 'isochat.personas.builtins.v1';
const NEW_CHAT_DRAFT_KEY = 'isochat.newChatDraft.v1';
const ACTIVE_CHAT_KEY = 'isochat.activeChat.v1';
const MAX_SKILL_NAME = 80;
const MAX_SKILL_DESCRIPTION = 240;
const MAX_SKILL_INSTRUCTIONS = 20000;
const MAX_PERSONA_NAME = 80;
const MAX_PERSONA_DESCRIPTION = 240;
const MAX_PERSONA_INSTRUCTIONS = 20000;
const DB_NAME = 'isochat';
const DB_VERSION = 1;
const STORE = 'chats';
const bridge = window.isochat || null;
const isIOS = Boolean(bridge && bridge.platform === 'ios');
const DEFAULT_WORKSPACE_LABEL = isIOS ? 'Files › isochat › Workspace' : '~/Documents/isochat';
const isMac = (bridge && bridge.platform === 'darwin') || /Mac/i.test(navigator.platform || '');

// file_check_syntax runs in a lazily created Web Worker on iOS so the same JS
// parsers as desktop can be reused in the WKWebView.
let syntaxWorker = null;
let syntaxWorkerSeq = 0;
const syntaxWorkerPending = new Map();

function rejectSyntaxWorker(reason) {
  const worker = syntaxWorker;
  syntaxWorker = null;
  for (const pending of syntaxWorkerPending.values()) pending.reject(reason);
  syntaxWorkerPending.clear();
  try {
    if (worker) worker.terminate();
  } catch {
    // Ignore termination errors.
  }
}

function getSyntaxWorker() {
  if (syntaxWorker) return syntaxWorker;
  const worker = new Worker(new URL('syntax-worker.js', window.location.href).href);
  worker.addEventListener('message', (event) => {
    const data = event.data || {};
    const pending = syntaxWorkerPending.get(data.id);
    if (!pending) return;
    syntaxWorkerPending.delete(data.id);
    if (data.ok) pending.resolve({ ok: true, content: String(data.content ?? '') });
    else pending.resolve({ ok: false, error: data.error || 'Syntax check failed.' });
  });
  worker.addEventListener('error', (event) => {
    rejectSyntaxWorker(new Error((event && event.message) || 'Syntax checker failed to load.'));
  });
  worker.addEventListener('messageerror', () => {
    rejectSyntaxWorker(new Error('Syntax checker returned an unreadable response.'));
  });
  syntaxWorker = worker;
  return worker;
}

function runSyntaxWorker(payload) {
  return new Promise((resolve, reject) => {
    let worker;
    try {
      worker = getSyntaxWorker();
    } catch (error) {
      reject(error);
      return;
    }
    const id = ++syntaxWorkerSeq;
    syntaxWorkerPending.set(id, { resolve, reject });
    worker.postMessage({ id, ...payload });
  });
}

async function runIOSSyntaxTool(rawArguments) {
  if (!state.settings.fileEnabled) return { ok: false, error: 'File access is disabled in Settings.' };
  let args = rawArguments;
  if (typeof args === 'string') {
    try {
      args = JSON.parse(args);
    } catch {
      return { ok: false, error: 'Tool arguments were not valid JSON.' };
    }
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) args = {};
  if (typeof args.path !== 'string' || !args.path.trim()) {
    return { ok: false, error: 'file_check_syntax requires a file path.' };
  }
  if (!bridge || typeof bridge.readWorkspaceText !== 'function') {
    return { ok: false, error: 'Syntax checking is unavailable.' };
  }
  let file = null;
  try {
    file = await bridge.readWorkspaceText({ path: args.path });
  } catch {
    file = null;
  }
  if (!file || !file.ok) {
    return { ok: false, error: (file && file.error) || 'Could not read the file.' };
  }
  try {
    const checked = await runSyntaxWorker({
      path: file.path,
      content: file.content,
      language: typeof args.language === 'string' ? args.language : undefined,
    });
    if (checked && checked.ok && checked.language === 'html' && typeof file.fileUrl === 'string' && file.fileUrl) {
      const label = typeof file.fileLabel === 'string' && file.fileLabel ? file.fileLabel : 'file';
      return {
        ...checked,
        content: `${checked.content}\nFile link: [${label}](${file.fileUrl}) — HTML page. If this is the site’s starting page, include this link in your reply.`,
      };
    }
    return checked;
  } catch (error) {
    return { ok: false, error: (error && error.message) || 'Syntax checker failed.' };
  }
}

const FALLBACK_MODELS = SHARED.FALLBACK_MODELS;

const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const TEXT_TYPES = new Set([
  'application/json', 'application/xml', 'application/javascript', 'application/x-javascript',
  'application/x-yaml', 'application/yaml', 'application/toml', 'application/x-sh',
  'application/sql', 'application/x-httpd-php',
]);
const TEXT_EXTENSIONS = new Set([
  'txt', 'md', 'markdown', 'json', 'csv', 'tsv', 'xml', 'yaml', 'yml', 'html', 'htm', 'css',
  'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'py', 'rb', 'go', 'rs', 'java', 'c', 'h', 'cpp', 'hpp',
  'cs', 'php', 'sh', 'bash', 'zsh', 'sql', 'toml', 'ini', 'cfg', 'conf', 'log', 'vue', 'svelte',
  'env', 'gitignore', 'dockerfile', 'makefile',
]);
const REASONING_SHORT_LABELS = {
  auto: 'Auto',
  none: 'None',
  low: 'Low',
  high: 'High',
  max: 'Max',
};

const svg = (inner) =>
  `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${inner}</svg>`;

const ICONS = {
  mark: `<svg viewBox="0 0 32 32" aria-hidden="true"><rect width="32" height="32" rx="9" fill="currentColor"/><path d="M16 6.5 24.5 11v10L16 25.5 7.5 21V11Z" fill="none" stroke="#fff" stroke-width="1.9" stroke-linejoin="round"/><path d="M7.5 11 16 15.5 24.5 11M16 15.5v10" fill="none" stroke="#fff" stroke-width="1.9" stroke-linejoin="round"/><circle cx="23.5" cy="8.5" r="2.4" fill="#1c1d19" stroke="#fff" stroke-width="1.2"/></svg>`,
  plus: svg('<path d="M12 5v14M5 12h14"/>'),
  sliders: svg('<path d="M4 6h9M17 6h3M4 12h3M11 12h9M4 18h7M15 18h5"/><circle cx="15" cy="6" r="2"/><circle cx="9" cy="12" r="2"/><circle cx="13" cy="18" r="2"/>'),
  paperclip: svg('<path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48"/>'),
  arrowUp: svg('<path d="M12 19V5M5 12l7-7 7 7"/>'),
  arrowDown: svg('<path d="M12 5v14M5 12l7 7 7-7"/>'),
  stop: svg('<rect x="6" y="6" width="12" height="12" rx="2.6" fill="currentColor" stroke="none"/>'),
  copy: svg('<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>'),
  check: svg('<path d="m5 12 4.5 4.5L19 7"/>'),
  trash: svg('<path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/>'),
  pencil: svg('<path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/>'),
  dots: svg('<circle cx="5" cy="12" r="1.5" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.5" fill="currentColor" stroke="none"/><circle cx="19" cy="12" r="1.5" fill="currentColor" stroke="none"/>'),
  x: svg('<path d="M6 6l12 12M18 6 6 18"/>'),
  chevronDown: svg('<path d="m6 9 6 6 6-6"/>'),
  chevronRight: svg('<path d="m9 6 6 6-6 6"/>'),
  sparkle: svg('<path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9Z"/><path d="M19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8Z"/>'),
  menu: svg('<path d="M4 7h16M4 12h16M4 17h16"/>'),
  key: svg('<circle cx="7.5" cy="15.5" r="4.5"/><path d="m10.7 12.3 8.3-8.3M16 7l2.5 2.5M13.5 9.5 16 12"/>'),
  image: svg('<rect x="3" y="4" width="18" height="16" rx="3"/><circle cx="8.5" cy="9.5" r="1.5"/><path d="m21 15-4.5-4.5L6 20"/>'),
  file: svg('<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8Z"/><path d="M14 3v5h5M9 13h6M9 17h4"/>'),
  bulb: svg('<path d="M9 18h6M10 21h4"/><path d="M12 3a6 6 0 0 0-3.6 10.8c.7.5 1.1 1.3 1.1 2.2h5c0-.9.4-1.7 1.1-2.2A6 6 0 0 0 12 3Z"/>'),
  code: svg('<path d="m8 6-5 6 5 6M16 6l5 6-5 6M14 4l-4 16"/>'),
  mail: svg('<rect x="3" y="5" width="18" height="14" rx="3"/><path d="m4 7 8 6 8-6"/>'),
  eye: svg('<path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/>'),
  eyeOff: svg('<path d="M3 3l18 18M10.6 5.1A10.8 10.8 0 0 1 12 5c6.4 0 10 7 10 7a17.6 17.6 0 0 1-3.2 4.1M6.5 6.6C3.9 8.3 2 12 2 12s3.6 7 10 7c1.8 0 3.4-.5 4.8-1.3M9.9 9.9a3 3 0 0 0 4.2 4.2"/>'),
  alert: svg('<path d="M12 9v4M12 17.5v.01"/><path d="M10.3 3.9 2.4 18a2 2 0 0 0 1.7 3h15.8a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z"/>'),
  refresh: svg('<path d="M20 11a8 8 0 0 0-14.9-3M4 4v4h4M4 13a8 8 0 0 0 14.9 3M20 20v-4h-4"/>'),
  undo: svg('<path d="M9 14 4 9l5-5"/><path d="M4 9h10a6 6 0 0 1 0 12h-3"/>'),
  wrench: svg('<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/>'),
  folder: svg('<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/>'),
  clock: svg('<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>'),
};

// ---------------------------------------------------------------------
// DOM helpers
// ---------------------------------------------------------------------
const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));

const els = {
  chatScroll: $('#chatScroll'),
  emptyState: $('#emptyState'),
  emptySub: $('#emptySub'),
  setupCard: $('#setupCard'),
  setupKeyBtn: $('#setupKeyBtn'),
  messages: $('#messages'),
  chatTitle: $('#chatTitle'),
  chatList: $('#chatList'),
  historyCount: $('#historyCount'),
  newChatBtn: $('#newChatBtn'),
  newChatKbd: $('#newChatKbd'),
  brandBtn: $('#brandBtn'),
  settingsBtnSide: $('#settingsBtnSide'),
  menuBtn: $('#menuBtn'),
  sidebarScrim: $('#sidebarScrim'),
  modelPicker: $('#modelPicker'),
  modelSelect: $('#modelSelect'),
  reasoningSelect: $('#reasoningSelect'),
  reasoningPicker: $('#reasoningPicker'),
  personaPicker: $('#personaPicker'),
  personaSelect: $('#personaSelect'),
  workspaceBtn: $('#workspaceBtn'),
  webEnabledInput: $('#webEnabledInput'),
  fileEnabledInput: $('#fileEnabledInput'),
  agentEnabledInput: $('#agentEnabledInput'),
  agentDocsRow: $('#agentDocsRow'),
  openAgentDocsBtn: $('#openAgentDocsBtn'),
  workspacePathInput: $('#workspacePathInput'),
  workspaceHint: $('#workspaceHint'),
  openWorkspaceBtn: $('#openWorkspaceBtn'),
  input: $('#input'),
  sendBtn: $('#sendBtn'),
  stopBtn: $('#stopBtn'),
  skillBar: $('#skillBar'),
  skillQuickBtn: $('#skillQuickBtn'),
  attachBtn: $('#attachBtn'),
  attachmentTray: $('#attachmentTray'),
  skillPill: $('#skillPill'),
  skillPickerBtn: $('#skillPickerBtn'),
  skillPickerLabel: $('#skillPickerLabel'),
  clearSkillBtn: $('#clearSkillBtn'),
  fileInput: $('#fileInput'),
  composer: $('#composer'),
  composerMeta: $('#composerMeta'),
  composerWrap: $('#composerWrap'),
  composerKeys: $('#composerKeys'),
  composerReadonlyKeys: $('#composerReadonlyKeys'),
  jumpBtn: $('#jumpBtn'),
  bridgeBanner: $('#bridgeBanner'),
  settingsDialog: $('#settingsDialog'),
  settingsForm: $('#settingsForm'),
  closeSettingsBtn: $('#closeSettingsBtn'),
  cancelSettingsBtn: $('#cancelSettingsBtn'),
  apiKeyInput: $('#apiKeyInput'),
  toggleKeyBtn: $('#toggleKeyBtn'),
  searchKeyInput: $('#searchKeyInput'),
  toggleSearchKeyBtn: $('#toggleSearchKeyBtn'),
  clearSearchKeyBtn: $('#clearSearchKeyBtn'),
  advancedDetails: $('#advancedDetails'),
  apiBaseInput: $('#apiBaseInput'),
  localPortInput: $('#localPortInput'),
  softMaxInput: $('#softMaxInput'),
  compactNowBtn: $('#compactNowBtn'),
  settingsError: $('#settingsError'),
  settingsVersion: $('#settingsVersion'),
  checkUpdatesBtn: $('#checkUpdatesBtn'),
  clearChatsBtn: $('#clearChatsBtn'),
  agentDocsDialog: $('#agentDocsDialog'),
  agentDocsForm: $('#agentDocsForm'),
  closeAgentDocsBtn: $('#closeAgentDocsBtn'),
  cancelAgentDocsBtn: $('#cancelAgentDocsBtn'),
  saveAgentDocsBtn: $('#saveAgentDocsBtn'),
  agentDocMemoryPanel: $('#agentDocMemoryPanel'),
  agentDocMemoryInput: $('#agentDocMemoryInput'),
  agentDocMemoryMeta: $('#agentDocMemoryMeta'),
  agentDocsError: $('#agentDocsError'),
  cronDialog: $('#cronDialog'),
  closeCronBtn: $('#closeCronBtn'),
  cronListView: $('#cronListView'),
  cronList: $('#cronList'),
  newCronBtn: $('#newCronBtn'),
  closeCronFootBtn: $('#closeCronFootBtn'),
  cronEditor: $('#cronEditor'),
  cronEditId: $('#cronEditId'),
  cronNameInput: $('#cronNameInput'),
  cronTimingTypeInput: $('#cronTimingTypeInput'),
  cronScheduleField: $('#cronScheduleField'),
  cronScheduleInput: $('#cronScheduleInput'),
  cronRunAtField: $('#cronRunAtField'),
  cronRunAtInput: $('#cronRunAtInput'),
  cronPromptInput: $('#cronPromptInput'),
  cronEnabledInput: $('#cronEnabledInput'),
  cronEditorError: $('#cronEditorError'),
  deleteCronBtn: $('#deleteCronBtn'),
  cancelCronEditBtn: $('#cancelCronEditBtn'),
  saveCronBtn: $('#saveCronBtn'),
  skillsDialog: $('#skillsDialog'),
  closeSkillsBtn: $('#closeSkillsBtn'),
  skillsListView: $('#skillsListView'),
  skillsList: $('#skillsList'),
  newSkillBtn: $('#newSkillBtn'),
  closeSkillsFootBtn: $('#closeSkillsFootBtn'),
  skillEditor: $('#skillEditor'),
  skillEditId: $('#skillEditId'),
  skillNameInput: $('#skillNameInput'),
  skillDescriptionInput: $('#skillDescriptionInput'),
  skillInstructionsInput: $('#skillInstructionsInput'),
  skillEditorError: $('#skillEditorError'),
  deleteSkillBtn: $('#deleteSkillBtn'),
  duplicateSkillBtn: $('#duplicateSkillBtn'),
  cancelSkillEditBtn: $('#cancelSkillEditBtn'),
  saveSkillBtn: $('#saveSkillBtn'),
  personasDialog: $('#personasDialog'),
  closePersonasBtn: $('#closePersonasBtn'),
  personasListView: $('#personasListView'),
  personasList: $('#personasList'),
  newPersonaBtn: $('#newPersonaBtn'),
  closePersonasFootBtn: $('#closePersonasFootBtn'),
  personaEditor: $('#personaEditor'),
  personaEditId: $('#personaEditId'),
  personaNameInput: $('#personaNameInput'),
  personaDescriptionInput: $('#personaDescriptionInput'),
  personaInstructionsInput: $('#personaInstructionsInput'),
  personaEditorError: $('#personaEditorError'),
  deletePersonaBtn: $('#deletePersonaBtn'),
  duplicatePersonaBtn: $('#duplicatePersonaBtn'),
  cancelPersonaEditBtn: $('#cancelPersonaEditBtn'),
  savePersonaBtn: $('#savePersonaBtn'),
  updateDialog: $('#updateDialog'),
  closeUpdateBtn: $('#closeUpdateBtn'),
  dismissUpdateBtn: $('#dismissUpdateBtn'),
  openUpdateReleaseBtn: $('#openUpdateReleaseBtn'),
  updateLatestVersion: $('#updateLatestVersion'),
  updateCurrentVersion: $('#updateCurrentVersion'),
  chatMenu: $('#chatMenu'),
  toastHost: $('#toastHost'),
  dropOverlay: $('#dropOverlay'),
};

function hydrateIcons(root = document) {
  $$('[data-icon]', root).forEach((node) => {
    const name = node.getAttribute('data-icon');
    if (ICONS[name]) node.innerHTML = ICONS[name];
  });
}

const {
  uid,
  escapeHtml,
  clampText,
  formatBytes,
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
} = SANITIZE;
const {
  formatTokenCount,
  estimateTextTokens,
  estimateContentTokens,
  estimateMessageTokens,
  estimateRequestTokens,
} = TOKENS;
const { normalizeLocalPort } = SHARED;
const { renderInline } = MARKDOWN;
function renderMarkdown(source) {
  return MARKDOWN.renderMarkdown(source, { copyIcon: ICONS.copy });
}

function clone(value) {
  return typeof structuredClone === 'function' ? structuredClone(value) : JSON.parse(JSON.stringify(value));
}

// ---------------------------------------------------------------------
// State
// ---------------------------------------------------------------------
const state = {
  settings: {
    hasKey: false,
    hasSearchKey: false,
    model: FALLBACK_MODELS[0].id,
    reasoning: 'auto',
    apiBase: DEFAULT_API_BASE,
    localPort: '',
    softMaxTokens: DEFAULT_SOFT_MAX_TOKENS,
    reasoningBlocksOpen: false,
    webEnabled: true,
    fileEnabled: true,
    agentEnabled: false,
  },
  memoryExcerpt: '',
  memoryMeta: { lastCleanupAt: 0, additionsSinceCleanup: 0, lastError: '' },
  cronJobs: [],
  toolDefinitions: [],
  workspacePath: '',
  deviceInfo: null,
  chats: [],
  models: FALLBACK_MODELS.map((m) => ({ ...m })),
  activeId: null,
  newChatDraft: '',
  skills: [],
  newChatSkillId: null,
  personas: [],
  newChatPersonaId: null,
  streams: new Map(),
  compactions: new Map(),
  expandedCompactions: new Set(),
  openReasoning: new Map(),
  collapsedSidebarGroups: new Set(),
  pendingAttachments: [],
  editingChatId: null,
  menuChatId: null,
  storageWarned: false,
};

let pinnedToBottom = true;
let appForeground = !document.hidden;
const pendingBackgroundResumes = new Map();
let backgroundResumeScheduled = false;
let transcriptPointerActive = false;
let transcriptInteractionUntil = 0;
let transcriptInteractionTimer = 0;
let lastUserTranscriptScrollAt = 0;
let deferredPaintTimer = 0;
function transcriptInteractionActive() {
  return transcriptPointerActive || performance.now() < transcriptInteractionUntil;
}
function transcriptScrolling() {
  return performance.now() - lastUserTranscriptScrollAt < 160;
}
function beginTranscriptInteraction() {
  transcriptPointerActive = true;
  transcriptInteractionUntil = performance.now() + 1000;
  if (transcriptInteractionTimer) {
    clearTimeout(transcriptInteractionTimer);
    transcriptInteractionTimer = 0;
  }
}
function endTranscriptInteraction() {
  transcriptPointerActive = false;
  transcriptInteractionUntil = performance.now() + 350;
  if (transcriptInteractionTimer) clearTimeout(transcriptInteractionTimer);
  // Let the click/toggle from the tap finish before resuming auto-scroll.
  transcriptInteractionTimer = setTimeout(() => {
    transcriptInteractionTimer = 0;
    if (transcriptPointerActive || !pinnedToBottom || activeChat() !== state.activeChatId) return;
    setChatScrollTop(els.chatScroll.scrollHeight);
  }, 380);
}
let programmaticScrollTops = [];
let lastChatScrollTop = 0;
let lastChatScrollHeight = 0;
let upwardScrollIntent = false;
let dragDepth = 0;
let tokenEstimateRatio = 1;
let renderWindowChatId = null;
let renderWindowStartIndex = 0;
let scrollLoadQueued = false;
let scrollSettleRun = 0;
let cronTimer = null;
let agentDocsLoading = false;
let agentDocsInitialMemory = '';
let memoryCleanupTimer = null;
let memoryCleanupRunning = false;
let memoryCleanupChatId = null;
let initCompleted = false;
const cronEngineOwnerId = `renderer-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
let cronTimezoneSignature = '';
let cronTickRunning = false;
let cronPruneInFlight = null;
let agentToolQueue = Promise.resolve();
const cronRunningJobs = new Set();
const cronQueuedJobs = [];
const cronQueuedSet = new Set();

function activeChat() {
  return state.chats.find((chat) => chat.id === state.activeId) || null;
}

function isReadOnlyChat(chat = activeChat()) {
  return Boolean(chat && chat.kind === 'cron');
}

function activeStream() {
  return state.activeId ? state.streams.get(state.activeId) || null : null;
}

function hasStream(chatId) {
  return Boolean(chatId && state.streams.has(chatId));
}

function modelById(id) {
  return state.models.find((model) => model.id === id) || null;
}

