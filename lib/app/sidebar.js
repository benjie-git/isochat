'use strict';

// ---------------------------------------------------------------------
// Sidebar
// ---------------------------------------------------------------------
function startOfDay(timestamp) {
  const date = new Date(timestamp);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

function chatGroup(timestamp) {
  const days = Math.round((startOfDay(Date.now()) - startOfDay(timestamp)) / 86400000);
  if (days <= 0) return 'Today';
  if (days === 1) return 'Yesterday';
  if (days < 7) return 'Previous 7 days';
  return 'Older';
}

function appendSidebarGroupHeader(parent, key, label, count, collapsed) {
  const header = document.createElement('button');
  header.type = 'button';
  header.className = 'chat-group-label';
  header.dataset.sidebarGroup = key;
  header.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
  header.title = `${collapsed ? 'Expand' : 'Collapse'} ${label}`;
  const chevron = document.createElement('span');
  chevron.className = 'chat-group-chevron';
  chevron.innerHTML = ICONS.chevronRight;
  const name = document.createElement('span');
  name.textContent = label;
  const badge = document.createElement('span');
  badge.className = 'chat-group-count';
  badge.textContent = String(count);
  header.append(chevron, name, badge);
  parent.appendChild(header);
}

function shortTime(timestamp) {
  const date = new Date(timestamp);
  const diff = Date.now() - timestamp;
  if (diff < 60000) return 'now';
  if (diff < 3600000) return `${Math.floor(diff / 60000)}m`;
  if (chatGroup(timestamp) === 'Today') {
    return date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }).replace(/\s/g, ' ');
  }
  if (chatGroup(timestamp) === 'Yesterday') return 'Yesterday';
  return date.toLocaleDateString([], { month: 'short', day: 'numeric' });
}

function closeChatMenu() {
  if (state.menuChatId === null) return;
  state.menuChatId = null;
  els.chatMenu.hidden = true;
}

function finishRename(commit) {
  const input = $('.chat-rename-input', els.chatList);
  if (!input || state.editingChatId === null) return;
  const id = state.editingChatId;
  const chat = state.chats.find((c) => c.id === id);
  const value = input.value.trim();
  state.editingChatId = null;
  if (commit && chat && value && value !== chat.title) {
    chat.title = clampText(value, 80);
    saveChat(chat);
    if (chat.id === state.activeId) renderHeader();
  }
  renderSidebar();
}

function appendSidebarChatItem(chat) {
  const item = document.createElement('div');
  item.className = `chat-item${chat.id === state.activeId ? ' active' : ''}`;
  item.dataset.id = chat.id;

  if (state.editingChatId === chat.id) {
    const input = document.createElement('input');
    input.className = 'chat-rename-input';
    input.type = 'text';
    input.value = chat.title;
    input.maxLength = 80;
    input.setAttribute('aria-label', 'Chat name');
    item.appendChild(input);
  } else {
    const open = document.createElement('button');
    open.type = 'button';
    open.className = 'chat-open';
    open.title = `Open chat: ${chat.title}`;
    const title = document.createElement('span');
    title.className = 'chat-title';
    title.textContent = chat.title;
    if (hasStream(chat.id)) {
      const live = document.createElement('span');
      live.className = 'chat-live';
      live.title = 'Receiving response…';
      live.setAttribute('aria-label', 'Receiving response');
      open.append(title, live);
    } else {
      const time = document.createElement('span');
      time.className = 'chat-time';
      time.textContent = shortTime(chat.updatedAt);
      open.append(title, time);
    }
    const more = document.createElement('button');
    more.type = 'button';
    more.className = 'chat-more';
    more.setAttribute('aria-label', `Options for ${chat.title}`);
    more.title = 'Chat options';
    more.innerHTML = ICONS.dots;
    item.append(open, more);
  }
  return item;
}

function renderSidebar() {
  const scrollTop = els.chatList.scrollTop;
  const sorted = [...state.chats].sort((a, b) => b.updatedAt - a.updatedAt);
  const agentEnabled = Boolean(state.settings.agentEnabled);
  const regular = sorted.filter((chat) => chat.kind !== 'cron');
  const cronChats = agentEnabled ? sorted.filter((chat) => chat.kind === 'cron') : [];
  const visibleCount = regular.length + cronChats.length;
  els.chatList.innerHTML = '';
  els.historyCount.textContent = visibleCount ? String(visibleCount) : '';

  if (!visibleCount) {
    const empty = document.createElement('p');
    empty.className = 'chat-empty';
    empty.textContent = 'No saved chats yet. Start one and it will show up here.';
    els.chatList.appendChild(empty);
  } else {
    const regularGroups = new Map();
    for (const chat of regular) {
      const group = chatGroup(chat.updatedAt);
      if (!regularGroups.has(group)) regularGroups.set(group, []);
      regularGroups.get(group).push(chat);
    }
    for (const [group, chats] of regularGroups) {
      const key = `history:${group}`;
      const collapsed = state.collapsedSidebarGroups.has(key);
      appendSidebarGroupHeader(els.chatList, key, group, chats.length, collapsed);
      if (!collapsed) {
        for (const chat of chats) els.chatList.appendChild(appendSidebarChatItem(chat));
      }
    }
  }

  // Keep this row a direct child of the scroll container so its
  // bottom:0 sticky positioning works against the whole chat list.
  if (agentEnabled) {
    els.chatList.appendChild(createSidebarJobsRow());
  }

  if (cronChats.length) {
    const key = 'jobs:all';
    const collapsed = state.collapsedSidebarGroups.has(key);
    appendSidebarGroupHeader(els.chatList, key, 'Job sessions', cronChats.length, collapsed);
    if (!collapsed) {
      for (const chat of cronChats) els.chatList.appendChild(appendSidebarChatItem(chat));
    }
  }

  const tail = document.createElement('div');
  tail.className = 'sidebar-chat-tail';
  tail.setAttribute('aria-hidden', 'true');
  els.chatList.appendChild(tail);

  els.chatList.scrollTop = scrollTop;

  const renameInput = $('.chat-rename-input', els.chatList);
  if (renameInput) {
    renameInput.focus();
    renameInput.select();
  }
}

function renderHeader() {
  const chat = activeChat();
  const title = chat ? chat.title : 'New chat';
  els.chatTitle.textContent = title;
  els.chatTitle.title = title;
  document.title = chat ? `${title} — isochat` : 'isochat';
}

function renderAll({ anchor = 'bottom' } = {}) {
  closeChatMenu();
  renderSidebar();
  renderHeader();
  renderMessages({ anchor });
  updateSkillUi();
  updateEmptyState();
  syncHeaderControls();
  syncComposerFromDraft();
  updateComposerState();
}

function openSidebar() {
  document.body.classList.add('sidebar-open');
}

function closeSidebar() {
  document.body.classList.remove('sidebar-open');
}

function startNewChat() {
  flushChatDraftSave();
  state.activeId = null;
  saveActiveChatPreference(null);
  state.newChatSkillId = null;
  state.newChatPersonaId = null;
  state.editingChatId = null;
  closeChatMenu();
  closeSidebar();
  pinnedToBottom = true;
  renderAll({ anchor: 'bottom' });
  focusComposerAtEnd();
}

function openChat(id) {
  closeChatMenu();
  closeSidebar();
  if (state.editingChatId !== null) finishRename(true);
  if (id === state.activeId) {
    const chat = activeChat();
    if (chat && chat.messages.length) {
      pinnedToBottom = true;
      scrollToBottom(true);
      settleScrollToBottom(chat.id);
    }
    focusComposerAtEnd();
    return;
  }
  flushChatDraftSave();
  state.activeId = id;
  saveActiveChatPreference(id);
  const target = activeChat();
  pinnedToBottom = true;
  renderAll({ anchor: 'bottom' });
  focusComposerAtEnd();
  queueAutoCompaction(activeChat());
}

async function deleteChat(id) {
  const chat = state.chats.find((c) => c.id === id);
  if (!chat) return;
  if (!window.confirm(`Delete “${chat.title}”? This can’t be undone.`)) return;
  cancelCompaction(id);
  if (hasStream(id)) stopStreaming(id, { discardQueued: true });
  if (draftSaveChat && draftSaveChat.id === id) cancelChatDraftSave();
  const deletingActive = state.activeId === id;
  state.chats = state.chats.filter((c) => c.id !== id);
  if (state.editingChatId === id) state.editingChatId = null;
  await deleteChatRecord(id);
  if (deletingActive) {
    const next = [...state.chats].sort((a, b) => b.updatedAt - a.updatedAt)[0] || null;
    state.activeId = next ? next.id : null;
    saveActiveChatPreference(state.activeId);
    pinnedToBottom = true;
  }
  renderAll({ anchor: 'bottom' });
  if (deletingActive) focusComposerAtEnd();
  toast('Chat deleted.');
}

function toggleChatMenu(id, button) {
  if (state.menuChatId === id) {
    closeChatMenu();
    return;
  }
  closeChatMenu();
  if (state.editingChatId !== null) finishRename(true);
  state.menuChatId = id;
  els.chatMenu.hidden = false;
  const rect = button.getBoundingClientRect();
  const menuWidth = 158;
  const menuHeight = 86;
  const left = Math.min(Math.max(8, rect.left - menuWidth + 20), window.innerWidth - menuWidth - 8);
  const top = rect.bottom + 4 + menuHeight > window.innerHeight ? rect.top - menuHeight - 4 : rect.bottom + 4;
  els.chatMenu.style.left = `${left}px`;
  els.chatMenu.style.top = `${Math.max(8, top)}px`;
  $('[data-menu-action="rename"]', els.chatMenu).focus();
}

