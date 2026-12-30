'use strict';

const { contextBridge, ipcRenderer } = require('electron');

const pending = new Map();
const notificationClickHandlers = [];
let sequence = 0;

ipcRenderer.on('agent:notification-click', (_event, payload) => {
  for (const handler of notificationClickHandlers.slice()) {
    try {
      handler(payload || {});
    } catch {
      // A renderer listener failure must not break notification delivery.
    }
  }
});

ipcRenderer.on('chat:event', (_event, message) => {
  const handlers = pending.get(message.id);
  if (!handlers) return;
  if (message.type === 'chunk') {
    if (handlers.onChunk) handlers.onChunk(message.data);
    return;
  }
  pending.delete(message.id);
  if (message.type === 'done') {
    if (handlers.onDone) handlers.onDone(message);
  } else if (message.type === 'error') {
    if (handlers.onError) handlers.onError(message);
  }
});

contextBridge.exposeInMainWorld('isochat', {
  platform: process.platform,

  chat(payload, handlers = {}) {
    const id = `chat-${Date.now().toString(36)}-${++sequence}`;
    pending.set(id, handlers);
    ipcRenderer.send('chat:start', { id, payload });
    return {
      cancel() {
        ipcRenderer.send('chat:cancel', id);
      },
    };
  },

  getKey() {
    return ipcRenderer.invoke('key:load');
  },

  setKey(value) {
    return ipcRenderer.invoke('key:store', value);
  },

  getSearchKey() {
    return ipcRenderer.invoke('search-key:load');
  },

  setSearchKey(value) {
    return ipcRenderer.invoke('search-key:store', value);
  },

  listModels(payload) {
    return ipcRenderer.invoke('models:list', payload);
  },

  listLocalModels(port) {
    return ipcRenderer.invoke('models:list-local', { port });
  },

  extractPdf(data) {
    return ipcRenderer.invoke('pdf:extract', data);
  },

  listTools(payload) {
    return ipcRenderer.invoke('tools:list', payload);
  },

  executeTool(payload) {
    return ipcRenderer.invoke('tools:execute', payload);
  },

  cancelTool(callId) {
    return ipcRenderer.invoke('tools:cancel', callId);
  },

  getWorkspace() {
    return ipcRenderer.invoke('workspace:get');
  },

  checkWorkspace(value) {
    return ipcRenderer.invoke('workspace:check', value);
  },

  setWorkspace(value) {
    return ipcRenderer.invoke('workspace:set', value);
  },

  openWorkspace(payload) {
    return ipcRenderer.invoke('workspace:open', payload);
  },

  openWorkspaceFileUrl(url) {
    return ipcRenderer.invoke('workspace:open-file-url', url);
  },

  openExternal(url) {
    return ipcRenderer.invoke('app:open-external', url);
  },

  appInfo() {
    return ipcRenderer.invoke('app:info');
  },

  checkForUpdate() {
    return ipcRenderer.invoke('app:check-update');
  },

  readClipboardImage() {
    return ipcRenderer.invoke('app:read-clipboard-image');
  },

  readAgentDoc(name) {
    return ipcRenderer.invoke('agent:read-doc', name);
  },

  writeAgentDoc(name, content, options = {}) {
    return ipcRenderer.invoke('agent:write-doc', {
      name,
      content,
      allowAgentFile: Boolean(options && options.allowAgentFile),
    });
  },

  ensureAgentDocs(payload) {
    return ipcRenderer.invoke('agent:ensure-docs', payload);
  },

  requestNotifications() {
    return ipcRenderer.invoke('agent:request-notifications');
  },

  notify(payload) {
    return ipcRenderer.invoke('agent:notify', payload);
  },

  takePendingNotification() {
    return ipcRenderer.invoke('agent:take-pending-notification');
  },

  onNotificationClick(callback) {
    if (typeof callback !== 'function') return () => {};
    notificationClickHandlers.push(callback);
    return () => {
      const index = notificationClickHandlers.indexOf(callback);
      if (index !== -1) notificationClickHandlers.splice(index, 1);
    };
  },
});
