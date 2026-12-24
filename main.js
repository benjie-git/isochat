'use strict';

const { app, BrowserWindow, Menu, ipcMain, shell, safeStorage } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL, fileURLToPath } = require('node:url');
const { extractPdf, PdfError } = require('./lib/pdf');
const { Workspace, resolveWorkspaceInput, inspectWorkspaceInput } = require('./lib/workspace');
const { getToolDefinitions, executeTool } = require('./lib/tools');
const { checkForUpdate } = require('./lib/update');

const DEFAULT_API_BASE = 'https://api.isoquant.ai/v1';
const BLOCKED_OPEN_EXTENSIONS = new Set([
  '.app', '.action', '.applescript', '.bash', '.bat', '.cmd', '.command', '.csh', '.desktop',
  '.dmg', '.fish', '.inetloc', '.jnlp', '.ksh', '.mpkg', '.osa', '.pkg', '.prefpane',
  '.ps1', '.scpt', '.sh', '.tcsh', '.terminal', '.tool', '.url', '.vbs', '.webloc', '.workflow',
  '.xip', '.zsh',
]);
const activeRequests = new Map();
const activeTools = new Map();
let workspace = null;
let configuredWorkspaceRoot = null;
let mainWindow = null;

app.setName('isochat');

function normalizeLocalPort(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return null;
  if (!/^\d+$/.test(raw)) throw new Error('Local server port must be a whole number between 1 and 65535.');
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Local server port must be between 1 and 65535.');
  }
  return port;
}

function localApiBase(port) {
  return `http://127.0.0.1:${port}/v1`;
}

function normalizeApiBase(value) {
  let raw = String(value || '').trim() || DEFAULT_API_BASE;
  if (!/^https?:\/\//i.test(raw)) raw = `https://${raw}`;
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('That API base URL is not valid.');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error('The API base URL must use http or https.');
  }
  const localHosts = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
  if (url.protocol === 'http:' && !localHosts.has(url.hostname)) {
    throw new Error('Use https for non-local API base URLs.');
  }
  url.hash = '';
  url.search = '';
  return url.toString().replace(/\/+$/, '');
}

async function readError(res) {
  let raw = '';
  try {
    raw = await res.text();
  } catch {
    // Ignore an unreadable body and fall back to the status text.
  }
  let message = '';
  let code = '';
  try {
    const json = JSON.parse(raw);
    message = json?.error?.message || json?.message || '';
    code = json?.error?.code || json?.error?.type || '';
  } catch {
    // Not JSON.
  }
  if (!message) {
    message =
      raw
        .replace(/<[^>]*>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 280) || res.statusText || 'The request failed.';
  }
  return { message, code };
}

function abortForWebContents(webContents) {
  for (const request of activeRequests.values()) {
    if (request.sender === webContents) request.controller.abort();
  }
  for (const tool of activeTools.values()) {
    if (tool.sender === webContents) tool.controller.abort();
  }
}

function buildMenu() {
  const isMac = process.platform === 'darwin';
  const template = [
    ...(isMac
      ? [
          {
            label: app.name,
            submenu: [
              { role: 'about' },
              { type: 'separator' },
              { role: 'hide' },
              { role: 'hideOthers' },
              { role: 'unhide' },
              { type: 'separator' },
              { role: 'quit' },
            ],
          },
        ]
      : []),
    {
      label: 'File',
      submenu: [isMac ? { role: 'close' } : { role: 'quit' }],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'selectAll' },
      ],
    },
    {
      label: 'View',
      submenu: [
        { role: 'reload' },
        // DevTools remain available when running from source (`npm start`)
        // and are removed from packaged builds.
        ...(app.isPackaged ? [] : [{ role: 'toggleDevTools' }]),
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    {
      label: 'Window',
      submenu: [
        { role: 'minimize' },
        { role: 'zoom' },
        ...(isMac
          ? [{ type: 'separator' }, { role: 'front' }]
          : [{ role: 'close' }]),
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function createWindow() {
  const isMac = process.platform === 'darwin';
  const win = new BrowserWindow({
    width: 1240,
    height: 840,
    minWidth: 760,
    minHeight: 560,
    show: false,
    title: 'isochat',
    backgroundColor: '#f5f3ee',
    titleBarStyle: isMac ? 'hiddenInset' : 'default',
    trafficLightPosition: isMac ? { x: 18, y: 18 } : undefined,
    icon: path.join(__dirname, 'assets', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: true,
    },
  });

  win.once('ready-to-show', () => win.show());
  win.loadFile(path.join(__dirname, 'index.html'));

  win.webContents.setWindowOpenHandler(({ url }) => {
    openExternal(url);
    return { action: 'deny' };
  });

  win.webContents.on('will-navigate', (event, url) => {
    if (url === win.webContents.getURL()) return;
    event.preventDefault();
    openExternal(url);
  });

  // A reload or a closed window should not leave an upstream generation running.
  win.webContents.on('did-start-loading', () => abortForWebContents(win.webContents));
  win.webContents.on('destroyed', () => abortForWebContents(win.webContents));

  // Packaged builds keep DevTools disabled even if something tries to open them.
  if (app.isPackaged) {
    win.webContents.on('devtools-opened', () => win.webContents.closeDevTools());
  }
  win.on('closed', () => {
    if (mainWindow === win) mainWindow = null;
  });

  return win;
}

function openExternal(rawUrl) {
  try {
    const url = new URL(String(rawUrl));
    if (!['https:', 'http:', 'mailto:'].includes(url.protocol)) return Promise.resolve(false);
    return shell.openExternal(url.toString()).then(
      () => true,
      () => false,
    );
  } catch {
    return Promise.resolve(false);
  }
}

// ---------------------------------------------------------------------------
// IPC sender validation
// ---------------------------------------------------------------------------
// Every handler only accepts frames whose page lives in this app's directory.
// This keeps a foreign frame (for example an open DevTools window, or a page
// navigated somewhere unexpected) from driving the privileged IPC surface.
const APP_DIR_URL = pathToFileURL(`${__dirname}${path.sep}`).href;

function isTrustedSender(event) {
  const url = event.senderFrame && event.senderFrame.url;
  if (typeof url === 'string' && url.startsWith(APP_DIR_URL)) return true;
  console.warn(`isochat blocked IPC from an untrusted sender: ${url || 'unknown'}`);
  return false;
}

// ---------------------------------------------------------------------------
// API key storage
// ---------------------------------------------------------------------------
// The key is kept out of the renderer's localStorage: the main process writes
// it with Electron's safeStorage (Keychain on macOS). On systems without OS
// secret storage the key falls back to a 0600 file next to the settings.
function keyFilePath() {
  return path.join(app.getPath('userData'), 'api-key.json');
}

function writeStoredKey(plaintext) {
  const file = keyFilePath();
  if (!plaintext) {
    try {
      fs.rmSync(file, { force: true });
    } catch {
      // Nothing to remove.
    }
    return { ok: true, hasKey: false, encrypted: false };
  }
  let payload = null;
  let encrypted = false;
  try {
    if (safeStorage.isEncryptionAvailable()) {
      payload = safeStorage.encryptString(plaintext).toString('base64');
      encrypted = true;
    }
  } catch {
    encrypted = false;
  }
  // Without OS secret storage, keep a fallback copy restricted to this user.
  if (!payload) payload = Buffer.from(plaintext, 'utf8').toString('base64');
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ version: 1, encrypted, key: payload }), { mode: 0o600 });
    fs.chmodSync(file, 0o600);
  } catch (error) {
    return { ok: false, hasKey: false, encrypted: false, message: error?.message || 'Could not save the API key.' };
  }
  return { ok: true, hasKey: true, encrypted };
}

function readStoredKey() {
  let json;
  try {
    json = JSON.parse(fs.readFileSync(keyFilePath(), 'utf8'));
  } catch {
    return { ok: true, key: '', encrypted: false }; // No key saved yet.
  }
  if (!json || typeof json.key !== 'string' || !json.key) return { ok: true, key: '', encrypted: false };
  let raw;
  try {
    raw = Buffer.from(json.key, 'base64');
  } catch {
    return { ok: false, key: '', message: 'The saved API key file is damaged. Re-enter your key.' };
  }
  if (json.encrypted) {
    try {
      return { ok: true, key: safeStorage.decryptString(raw), encrypted: true };
    } catch {
      return { ok: false, key: '', message: 'The saved API key could not be decrypted on this device. Re-enter your key.' };
    }
  }
  return { ok: true, key: raw.toString('utf8'), encrypted: false };
}

ipcMain.on('chat:start', async (event, envelope) => {
  if (!isTrustedSender(event)) return;
  const id = envelope?.id;
  const payload = envelope?.payload || {};
  const sender = event.sender;
  const send = (evt) => {
    if (!sender.isDestroyed()) sender.send('chat:event', { id, ...evt });
  };

  let base;
  let isLocal = false;
  try {
    const localPort = normalizeLocalPort(payload.localPort);
    if (localPort) {
      base = localApiBase(localPort);
      isLocal = true;
    } else {
      base = normalizeApiBase(payload.apiBase);
    }
  } catch (error) {
    send({ type: 'error', status: 0, message: error.message });
    return;
  }

  let apiKey = '';
  if (!isLocal) {
    const storedKey = readStoredKey();
    if (!storedKey.ok) {
      send({ type: 'error', status: 401, code: 'missing_api_key', message: storedKey.message || 'Add your Isoquant API key in Settings.' });
      return;
    }
    apiKey = String(storedKey.key || '').trim();
    if (!apiKey) {
      send({ type: 'error', status: 401, code: 'missing_api_key', message: 'Add your Isoquant API key in Settings.' });
      return;
    }
  }

  const controller = new AbortController();
  activeRequests.set(id, { controller, sender });
  let finished = false;
  const finish = (evt) => {
    if (finished) return;
    finished = true;
    activeRequests.delete(id);
    send(evt);
  };

  try {
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
    };
    if (!isLocal) {
      headers.Authorization = `Bearer ${apiKey}`;
      headers['Isoquant-ZDR'] = 'required';
    }
    const res = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload.body || {}),
      signal: controller.signal,
    });
    const requestId = res.headers.get('x-request-id') || res.headers.get('request-id') || '';

    if (!res.ok) {
      const error = await readError(res);
      finish({ type: 'error', status: res.status, code: error.code, message: error.message, requestId });
      return;
    }
    if (!res.body) {
      finish({ type: 'error', status: 0, message: 'Isoquant returned an empty response.', requestId });
      return;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      const text = decoder.decode(value, { stream: true });
      if (text) send({ type: 'chunk', data: text });
    }
    const tail = decoder.decode();
    if (tail) send({ type: 'chunk', data: tail });
    finish({ type: 'done', aborted: false, requestId });
  } catch (error) {
    if (controller.signal.aborted) {
      finish({ type: 'done', aborted: true });
      return;
    }
    const cause = error?.cause;
    const detail = cause?.message ? `${error.message || 'Network error'}: ${cause.message}` : error?.message || 'Network error';
    finish({ type: 'error', status: 0, code: cause?.code || error?.code || '', message: detail });
  } finally {
    activeRequests.delete(id);
  }
});

ipcMain.on('chat:cancel', (event, id) => {
  if (!isTrustedSender(event)) return;
  const active = activeRequests.get(id);
  if (active) active.controller.abort();
});

ipcMain.handle('models:list', async (event, payload = {}) => {
  if (!isTrustedSender(event)) return { ok: false, status: 0, error: 'Untrusted sender.' };
  try {
    const base = normalizeApiBase(payload.apiBase);
    const headers = { Accept: 'application/json' };
    const storedKey = readStoredKey();
    const apiKey = storedKey.ok ? String(storedKey.key || '').trim() : '';
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    const res = await fetch(`${base}/models`, { headers, signal: AbortSignal.timeout(15000) });
    if (!res.ok) {
      const error = await readError(res);
      return { ok: false, status: res.status, error: error.message };
    }
    const json = await res.json();
    return { ok: true, data: Array.isArray(json?.data) ? json.data : [] };
  } catch (error) {
    return { ok: false, status: 0, error: error?.message || 'Could not load models.' };
  }
});

ipcMain.handle('models:list-local', async (event, payload = {}) => {
  if (!isTrustedSender(event)) return { ok: false, status: 0, error: 'Untrusted sender.' };
  let port;
  try {
    port = normalizeLocalPort(payload && typeof payload === 'object' ? payload.port : payload);
  } catch (error) {
    return { ok: false, status: 0, error: error?.message || 'Invalid local server port.' };
  }
  if (!port) return { ok: true, data: [], port: null };
  try {
    const base = localApiBase(port);
    const res = await fetch(`${base}/models`, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) {
      const error = await readError(res);
      return { ok: false, status: res.status, error: error.message };
    }
    const json = await res.json();
    const data = Array.isArray(json?.data)
      ? json.data
      : Array.isArray(json?.models)
        ? json.models
        : [];
    return { ok: true, data, port };
  } catch (error) {
    return { ok: false, status: 0, error: error?.message || 'Could not reach local inference server.' };
  }
});

ipcMain.handle('pdf:extract', async (event, data) => {
  if (!isTrustedSender(event)) return { ok: false, code: 'untrusted', message: 'Untrusted sender.' };
  try {
    const result = await extractPdf(data);
    return { ok: true, ...result };
  } catch (error) {
    if (error instanceof PdfError) return { ok: false, code: error.code, message: error.message };
    console.error('PDF extraction failed:', error);
    return { ok: false, code: 'pdf_invalid', message: 'Could not read that PDF. It may be damaged or use an unsupported format.' };
  }
});

// ---------------------------------------------------------------------------
// Agent tools (sandboxed workspace + web)
// ---------------------------------------------------------------------------
// Tool execution stays entirely in the main process. The renderer only sends
// a tool name and arguments over IPC; the workspace enforces its own root on
// every path, so the renderer can never widen the sandbox.
function defaultWorkspaceRoot() {
  return path.join(app.getPath('documents'), 'isochat');
}

function toolsConfigPath() {
  return path.join(app.getPath('userData'), 'tools-config.json');
}

function inspectWorkspace(value) {
  return inspectWorkspaceInput(value, {
    home: app.getPath('home'),
    defaultRoot: defaultWorkspaceRoot(),
  });
}

function loadWorkspaceRoot() {
  if (configuredWorkspaceRoot) return configuredWorkspaceRoot;
  try {
    const json = JSON.parse(fs.readFileSync(toolsConfigPath(), 'utf8'));
    if (json && typeof json.workspaceRoot === 'string' && path.isAbsolute(json.workspaceRoot)) {
      try {
        configuredWorkspaceRoot = resolveWorkspaceInput(json.workspaceRoot, {
          home: app.getPath('home'),
          defaultRoot: defaultWorkspaceRoot(),
        });
        return configuredWorkspaceRoot;
      } catch {
        // Saved path is unsafe or invalid; fall back to the default below.
      }
    }
  } catch {
    // No saved workspace configuration yet.
  }
  configuredWorkspaceRoot = defaultWorkspaceRoot();
  return configuredWorkspaceRoot;
}

function saveWorkspaceRoot(root) {
  const file = toolsConfigPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ version: 1, workspaceRoot: root }), { mode: 0o600 });
  configuredWorkspaceRoot = root;
  workspace = null;
}

function getWorkspace() {
  const root = path.resolve(loadWorkspaceRoot());
  if (!workspace || workspace.root !== root) workspace = new Workspace(root);
  return workspace;
}

ipcMain.handle('workspace:get', (event) => {
  if (!isTrustedSender(event)) return { ok: false, error: 'Untrusted sender.' };
  return { ok: true, workspace: loadWorkspaceRoot() };
});

ipcMain.handle('workspace:check', async (event, value) => {
  if (!isTrustedSender(event)) return { ok: false, error: 'Untrusted sender.' };
  try {
    const inspection = await inspectWorkspace(value);
    return { ok: true, workspace: inspection.workspace, warning: inspection.warning };
  } catch (error) {
    return { ok: false, error: error?.message || 'That workspace folder is not valid.' };
  }
});

ipcMain.handle('workspace:set', async (event, value) => {
  if (!isTrustedSender(event)) return { ok: false, error: 'Untrusted sender.' };
  try {
    const inspection = await inspectWorkspace(value);
    saveWorkspaceRoot(inspection.workspace);
    return { ok: true, workspace: inspection.workspace, warning: inspection.warning };
  } catch (error) {
    return { ok: false, error: error?.message || 'That workspace folder is not valid.' };
  }
});

ipcMain.handle('workspace:open-file-url', async (event, rawUrl) => {
  if (!isTrustedSender(event)) return { ok: false, error: 'Untrusted sender.' };
  try {
    const url = new URL(String(rawUrl || ''));
    if (url.protocol !== 'file:') return { ok: false, error: 'Only workspace file links can be opened.' };
    const targetPath = fileURLToPath(url);
    const ws = getWorkspace();
    const realRoot = await ws.init();
    let rel = path.relative(realRoot, targetPath).split(path.sep).join('/');
    if (!rel || rel === '..' || rel.startsWith('../') || path.isAbsolute(rel)) {
      rel = path.relative(ws.root, targetPath).split(path.sep).join('/');
    }
    if (!rel || rel === '..' || rel.startsWith('../') || path.isAbsolute(rel)) {
      return { ok: false, error: 'That file is outside the workspace.' };
    }
    const resolved = await ws.resolveExisting(rel);
    const stat = await fs.promises.lstat(resolved.abs);
    if (!stat.isFile()) return { ok: false, error: 'Only files can be opened from the workspace.' };
    if (stat.nlink > 1) return { ok: false, error: 'Hard-linked files cannot be opened from the workspace.' };
    if ((stat.mode & 0o111) || BLOCKED_OPEN_EXTENSIONS.has(path.extname(resolved.abs).toLowerCase())) {
      return { ok: false, error: 'Executable or script files cannot be opened from a link.' };
    }
    const error = await shell.openPath(resolved.abs);
    if (error) return { ok: false, error };
    return { ok: true, path: resolved.rel };
  } catch (error) {
    return { ok: false, error: error?.message || 'Could not open that workspace file.' };
  }
});

ipcMain.handle('workspace:open', async (event, payload = {}) => {
  if (!isTrustedSender(event)) return { ok: false, error: 'Untrusted sender.' };
  try {
    const raw = payload && typeof payload.path === 'string' && payload.path.trim()
      ? payload.path
      : loadWorkspaceRoot();
    const inspection = await inspectWorkspace(raw);
    const target = inspection.workspace;
    await fs.promises.mkdir(target, { recursive: true });
    const stat = await fs.promises.stat(target);
    if (!stat.isDirectory()) return { ok: false, error: 'The workspace path is not a folder.' };
    const error = await shell.openPath(target);
    if (error) return { ok: false, error };
    return { ok: true, workspace: target, warning: inspection.warning };
  } catch (error) {
    return { ok: false, error: error?.message || 'Could not open the workspace folder.' };
  }
});

ipcMain.handle('tools:list', async (event, payload = {}) => {
  if (!isTrustedSender(event)) return { ok: false, error: 'Untrusted sender.' };
  try {
    const ws = getWorkspace();
    await ws.init();
    return {
      ok: true,
      workspace: ws.root,
      definitions: getToolDefinitions({
        allowFiles: payload.allowFiles !== false,
        allowWeb: payload.allowWeb !== false,
      }),
    };
  } catch (error) {
    return { ok: false, error: error?.message || 'Could not prepare the workspace directory.' };
  }
});

ipcMain.handle('tools:execute', async (event, payload = {}) => {
  if (!isTrustedSender(event)) return { ok: false, error: 'Untrusted sender.' };
  const name = typeof payload.name === 'string' ? payload.name : '';
  const callId = typeof payload.callId === 'string' ? payload.callId : '';
  const controller = new AbortController();
  if (callId) activeTools.set(callId, { controller, sender: event.sender });
  try {
    const ws = getWorkspace();
    await ws.init();
    return await executeTool(name, payload.arguments, {
      workspace: ws,
      signal: controller.signal,
      allowFiles: payload.allowFiles !== false,
      allowWeb: payload.allowWeb !== false,
    });
  } catch (error) {
    return { ok: false, error: error?.message || 'Tool execution failed.' };
  } finally {
    if (callId) activeTools.delete(callId);
  }
});

ipcMain.handle('tools:cancel', (event, callId) => {
  if (!isTrustedSender(event)) return false;
  const active = activeTools.get(callId);
  if (active) active.controller.abort();
  return Boolean(active);
});

ipcMain.handle('app:open-external', (event, url) => {
  if (!isTrustedSender(event)) return false;
  return openExternal(url);
});

ipcMain.handle('app:info', (event) => {
  if (!isTrustedSender(event)) return {};
  return {
    name: app.getName(),
    version: app.getVersion(),
    platform: process.platform,
    electron: process.versions.electron,
  };
});

ipcMain.handle('app:check-update', async (event) => {
  if (!isTrustedSender(event)) return { ok: false, error: 'Untrusted sender.' };
  return checkForUpdate({ currentVersion: app.getVersion() });
});

ipcMain.handle('key:load', (event) => {
  if (!isTrustedSender(event)) return { ok: false, hasKey: false, encrypted: false, message: 'Untrusted sender.' };
  const result = readStoredKey();
  return {
    ok: result.ok,
    hasKey: Boolean(result.ok && result.key),
    encrypted: Boolean(result.encrypted),
    ...(result.message ? { message: result.message } : {}),
  };
});

ipcMain.handle('key:store', (event, value) => {
  if (!isTrustedSender(event)) return { ok: false, message: 'Untrusted sender.' };
  return writeStoredKey(typeof value === 'string' ? value.trim() : '');
});

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  });

  app.whenReady().then(() => {
    buildMenu();
    if (process.platform === 'darwin' && app.dock) {
      const icon = path.join(__dirname, 'assets', 'icon.png');
      try {
        app.dock.setIcon(icon);
      } catch {
        // A missing dock icon is not fatal.
      }
    }
    mainWindow = createWindow();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) mainWindow = createWindow();
    });
  });

  app.on('before-quit', () => {
    for (const request of activeRequests.values()) request.controller.abort();
    for (const tool of activeTools.values()) tool.controller.abort();
  });

  // Closing the main window always exits the app, including on macOS.
  app.on('window-all-closed', () => {
    app.quit();
  });
}
