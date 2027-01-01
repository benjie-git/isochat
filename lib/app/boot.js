'use strict';

// ---------------------------------------------------------------------
// Event wiring
// ---------------------------------------------------------------------
function bindEvents() {
  els.brandBtn.addEventListener('click', startNewChat);
  els.newChatBtn.addEventListener('click', startNewChat);
  els.settingsBtnSide.addEventListener('click', () => {
    closeSidebar();
    openSettings();
  });
  els.setupKeyBtn.addEventListener('click', () => openSettings({ focusKey: true }));

  // Skills chooser & library
  els.skillPickerBtn.addEventListener('click', openSkillsDialog);
  els.skillQuickBtn.addEventListener('click', openSkillsDialog);
  els.clearSkillBtn.addEventListener('click', () => {
    setActiveSkill(null);
    setTimeout(focusComposerAtEnd, 0);
  });
  els.closeSkillsBtn.addEventListener('click', closeSkillsDialog);
  els.closeSkillsFootBtn.addEventListener('click', closeSkillsDialog);
  els.newSkillBtn.addEventListener('click', () => openSkillEditor());
  els.deleteSkillBtn.addEventListener('click', () => {
    const id = els.skillEditId.value;
    if (id && deleteSkill(id)) closeSkillEditor();
  });
  els.duplicateSkillBtn.addEventListener('click', () => duplicateSkill(els.skillEditId.value));
  els.cancelSkillEditBtn.addEventListener('click', closeSkillEditor);
  els.skillEditor.addEventListener('submit', handleSkillEditorSubmit);
  els.skillsList.addEventListener('click', (event) => {
    const action = event.target.closest('[data-skill-action]');
    if (!action) return;
    const kind = action.dataset.skillAction;
    if (kind === 'use') {
      setActiveSkill(action.dataset.skillId || null);
      closeSkillsDialog();
      setTimeout(focusComposerAtEnd, 20);
      return;
    }
    const skill = getSkillById(action.dataset.skillId);
    if (!skill) return;
    if (kind === 'edit') openSkillEditor(skill);
  });
  els.skillsDialog.addEventListener('click', (event) => {
    if (!event.target.closest('.modal-card')) closeSkillsDialog();
  });
  els.closePersonasBtn.addEventListener('click', closePersonasDialog);
  els.closePersonasFootBtn.addEventListener('click', closePersonasDialog);
  els.newPersonaBtn.addEventListener('click', () => openPersonaEditor(null));
  els.cancelPersonaEditBtn.addEventListener('click', closePersonaEditor);
  els.deletePersonaBtn.addEventListener('click', () => {
    if (deletePersona(els.personaEditId.value)) closePersonaEditor();
  });
  els.duplicatePersonaBtn.addEventListener('click', () => {
    duplicatePersona(els.personaEditId.value);
  });
  els.personaEditor.addEventListener('submit', handlePersonaEditorSubmit);
  els.personasList.addEventListener('click', (event) => {
    const action = event.target.closest('[data-persona-action]');
    if (!action) return;
    const kind = action.dataset.personaAction;
    if (kind === 'use') {
      setActivePersona(action.dataset.personaId || null);
      closePersonasDialog();
      setTimeout(focusComposerAtEnd, 20);
      return;
    }
    const persona = getPersonaById(action.dataset.personaId);
    if (!persona) return;
    if (kind === 'edit') openPersonaEditor(persona);
  });
  els.personasDialog.addEventListener('click', (event) => {
    if (!event.target.closest('.modal-card')) closePersonasDialog();
  });
  els.menuBtn.addEventListener('click', openSidebar);
  els.sidebarScrim.addEventListener('click', closeSidebar);

  // Chat list
  els.chatList.addEventListener('click', (event) => {
    const jobsRow = event.target.closest('[data-sidebar-jobs]');
    if (jobsRow) {
      openCronDialog();
      return;
    }
    const groupToggle = event.target.closest('[data-sidebar-group]');
    if (groupToggle) {
      const key = groupToggle.dataset.sidebarGroup || '';
      if (state.collapsedSidebarGroups.has(key)) state.collapsedSidebarGroups.delete(key);
      else state.collapsedSidebarGroups.add(key);
      renderSidebar();
      return;
    }
    const more = event.target.closest('.chat-more');
    if (more) {
      event.stopPropagation();
      const item = more.closest('.chat-item');
      if (item) toggleChatMenu(item.dataset.id, more);
      return;
    }
    const open = event.target.closest('.chat-open');
    if (open) {
      const item = open.closest('.chat-item');
      if (item) openChat(item.dataset.id);
      return;
    }
    const input = event.target.closest('.chat-rename-input');
    if (input) input.focus();
  });
  els.chatList.addEventListener('keydown', (event) => {
    if (!event.target.classList.contains('chat-rename-input')) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      finishRename(true);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      finishRename(false);
    }
  });
  els.chatList.addEventListener('focusout', (event) => {
    if (event.target.classList.contains('chat-rename-input')) finishRename(true);
  });

  els.chatMenu.addEventListener('click', (event) => {
    const action = event.target.closest('[data-menu-action]');
    if (!action || state.menuChatId === null) return;
    const id = state.menuChatId;
    const kind = action.dataset.menuAction;
    closeChatMenu();
    if (kind === 'rename') {
      state.editingChatId = id;
      renderSidebar();
    } else if (kind === 'delete') {
      deleteChat(id);
    }
  });
  document.addEventListener('pointerdown', (event) => {
    if (state.menuChatId === null) return;
    if (event.target.closest('#chatMenu')) return;
    if (event.target.closest('.chat-more')) return;
    closeChatMenu();
  });
  window.addEventListener('resize', closeChatMenu);
  els.chatList.addEventListener('scroll', closeChatMenu, { passive: true });

  // Model picker
  const bindPickerSurface = (surface, select) => {
    if (!surface || !select) return;
    surface.addEventListener('click', (event) => {
      if (event.target === select) return;
      if (typeof select.showPicker !== 'function') return;
      event.preventDefault();
      select.focus();
      try {
        select.showPicker();
      } catch {
        // Focus is still useful if the native picker cannot open.
      }
    });
  };
  bindPickerSurface(els.modelPicker, els.modelSelect);
  bindPickerSurface(els.reasoningPicker, els.reasoningSelect);
  els.modelPicker.addEventListener('pointerdown', () => {
    if (state.settings.localPort) refreshLocalModels();
  });
  els.modelSelect.addEventListener('keydown', (event) => {
    if (!state.settings.localPort) return;
    if (event.key === ' ' || event.key === 'Enter' || event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      refreshLocalModels();
    }
  });
  els.modelSelect.addEventListener('change', () => {
    state.settings.model = els.modelSelect.value;
    const previous = state.settings.reasoning;
    ensureReasoningSupported();
    saveSettings();
    if (previous !== state.settings.reasoning) toast(`Reasoning reset to Auto for ${modelById(state.settings.model)?.name || 'this model'}.`);
    syncHeaderControls();
    queueAutoCompaction(activeChat());
    focusTranscriptIfAvailable();
  });
  els.reasoningSelect.addEventListener('change', () => {
    state.settings.reasoning = els.reasoningSelect.value;
    ensureReasoningSupported();
    saveSettings();
    syncHeaderControls();
    focusTranscriptIfAvailable();
  });
  els.personaSelect.addEventListener('change', () => {
    const value = els.personaSelect.value;
    if (value === '__edit__') {
      populatePersonaSelect(els.personaSelect, activePersonaId());
      openPersonasDialog();
      return;
    }
    setActivePersona(value || null);
    focusTranscriptIfAvailable();
  });

  // Composer
  els.input.addEventListener('input', () => {
    updateActiveDraft(els.input.value);
    autoGrow();
    updateComposerState();
  });
  els.input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && !event.altKey) {
      event.preventDefault();
      sendMessage();
    }
  });
  els.sendBtn.addEventListener('click', () => sendMessage());
  els.stopBtn.addEventListener('click', () => stopStreaming());
  els.attachBtn.addEventListener('click', () => {
    if (!els.attachBtn.disabled) els.fileInput.click();
  });
  els.fileInput.addEventListener('change', async () => {
    const files = Array.from(els.fileInput.files || []);
    els.fileInput.value = '';
    await handleFiles(files);
  });
  els.attachmentTray.addEventListener('click', (event) => {
    const remove = event.target.closest('[data-remove-attachment]');
    if (!remove) return;
    state.pendingAttachments = state.pendingAttachments.filter((a) => a.id !== remove.dataset.removeAttachment);
    renderTray();
    updateComposerState();
  });

  // Scrolling
  const markUserScrollingUp = () => {
    programmaticScrollTops = [];
    pinnedToBottom = false;
    upwardScrollIntent = true;
  };
  els.chatScroll.addEventListener('wheel', (event) => {
    const deltaY = Number(event.deltaY) || 0;
    if (deltaY < 0) {
      if (els.chatScroll.scrollTop > 0) markUserScrollingUp();
    } else if (deltaY > 0) {
      upwardScrollIntent = false;
    }
  }, { passive: true });
  // Track active touches/pointers in the transcript so streaming
  // repaints pause auto-scrolling and don't move controls mid-tap.
  for (const type of ['touchstart', 'touchmove']) {
    els.messages.addEventListener(type, beginTranscriptInteraction, { passive: true, capture: true });
  }
  for (const type of ['touchend', 'touchcancel']) {
    els.messages.addEventListener(type, endTranscriptInteraction, { passive: true, capture: true });
  }
  els.messages.addEventListener('pointerdown', beginTranscriptInteraction, true);
  window.addEventListener('pointerup', endTranscriptInteraction, true);
  window.addEventListener('pointercancel', endTranscriptInteraction, true);

  let lastTouchY = null;
  els.chatScroll.addEventListener('touchstart', (event) => {
    lastTouchY = event.touches && event.touches[0] ? event.touches[0].clientY : null;
  }, { passive: true });
  els.chatScroll.addEventListener('touchmove', (event) => {
    const touch = event.touches && event.touches[0];
    if (!touch) return;
    if (!event.defaultPrevented && lastTouchY !== null) {
      const deltaY = touch.clientY - lastTouchY;
      if (deltaY > 0) {
        if (els.chatScroll.scrollTop > 0) markUserScrollingUp();
      } else if (deltaY < 0) {
        upwardScrollIntent = false;
      }
    }
    lastTouchY = touch.clientY;
  }, { passive: true });
  els.chatScroll.addEventListener('touchend', () => { lastTouchY = null; }, { passive: true });
  els.chatScroll.addEventListener('touchcancel', () => { lastTouchY = null; }, { passive: true });
  els.chatScroll.addEventListener('scroll', () => {
    const scrollTop = els.chatScroll.scrollTop;
    const scrollHeight = els.chatScroll.scrollHeight;
    const layoutChanged = scrollHeight !== lastChatScrollHeight;
    const scrollIndex = programmaticScrollTops.findIndex((top) => Math.abs(scrollTop - top) <= 1);
    if (scrollIndex !== -1) {
      programmaticScrollTops.splice(0, scrollIndex + 1);
      if (pinnedToBottom && !isNearBottom()) setChatScrollTop(scrollHeight);
    } else {
      programmaticScrollTops = [];
      if (!pinnedToBottom) lastUserTranscriptScrollAt = performance.now();
      if (scrollTop < lastChatScrollTop - 0.5) {
        // A content-visibility message above the viewport collapsing can
        // lower scrollTop while we're following the bottom; keep
        // following unless the user actually asked to scroll up.
        if (!(layoutChanged && pinnedToBottom && !upwardScrollIntent)) {
          pinnedToBottom = false;
          upwardScrollIntent = true;
        }
      } else if (scrollTop > lastChatScrollTop + 0.5) {
        // Scroll anchoring/lazy layout can move scrollTop while content
        // grows. If we reach the bottom, resume following; if content
        // simply grew while we were already following, don't unpin us
        // just because the new bottom is still below.
        if (isNearBottom()) {
          pinnedToBottom = true;
          upwardScrollIntent = false;
        } else if (!layoutChanged) {
          pinnedToBottom = false;
        }
      }
    }
    lastChatScrollTop = scrollTop;
    lastChatScrollHeight = scrollHeight;
    updateJumpButton();
    if (els.chatScroll.scrollTop < 140 && hasEarlierMessages() && !scrollLoadQueued) {
      scrollLoadQueued = true;
      requestAnimationFrame(() => {
        scrollLoadQueued = false;
        if (els.chatScroll.scrollTop < 140) loadEarlierMessages();
      });
    }
  }, { passive: true });
  els.jumpBtn.addEventListener('click', () => scrollToBottom(false));
  if (typeof ResizeObserver === 'function') {
    const scrollStateObserver = new ResizeObserver(() => {
      if (pinnedToBottom && !transcriptInteractionActive()) {
        // New rows (especially the latest user message) can grow after
        // layout, e.g. when content-visibility activates their real
        // height. Keep the bottom in view while we're pinned there.
        setChatScrollTop(els.chatScroll.scrollHeight);
      }
      updateJumpButton();
    });
    scrollStateObserver.observe(els.messages);
    scrollStateObserver.observe(els.chatScroll);
  }

  // On iOS, tapping controls in the transcript (reasoning blocks, tool
  // cards, copy buttons, etc.) should not steal focus from the composer
  // or collapse its selection. Preventing the mousedown default keeps
  // focus in the textarea while still letting the click activate the
  // control. Plain transcript text is left alone so dragging to select
  // text still blurs the composer and never restores focus to it.
  if (isIOS) {
    els.messages.addEventListener('mousedown', (event) => {
      if (document.activeElement !== els.input) return;
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (target.closest('input, textarea, select, [contenteditable="true"]')) return;
      if (!target.closest('summary, button, a[href], [role="button"], label')) return;
      event.preventDefault();
    }, true);

    // The sidebar action buttons sit near the bottom edge, which moves
    // when the iOS keyboard accessory bar disappears. Keep composer
    // focus during the mousedown so the first tap lands on the button,
    // then dismiss the keyboard after its click handler has run.
    const sidebarActionButtons = [els.settingsBtnSide, els.workspaceBtn];
    for (const button of sidebarActionButtons) {
      if (!button) continue;
      button.addEventListener('mousedown', (event) => {
        if (document.activeElement !== els.input) return;
        event.preventDefault();
      }, true);
      button.addEventListener('click', () => {
        if (document.activeElement !== els.input) return;
        setTimeout(() => {
          if (document.activeElement === els.input) els.input.blur();
        }, 0);
      });
    }
    // The sticky Scheduled jobs row is created inside the scrolling
    // history list, so delegate the same focus-preserving behavior.
    els.chatList.addEventListener('mousedown', (event) => {
      if (!event.target.closest('.sidebar-jobs-row')) return;
      if (document.activeElement !== els.input) return;
      event.preventDefault();
    }, true);
    els.chatList.addEventListener('click', (event) => {
      if (!event.target.closest('.sidebar-jobs-row')) return;
      if (document.activeElement !== els.input) return;
      setTimeout(() => {
        if (document.activeElement === els.input) els.input.blur();
      }, 0);
    });
  }

  // Message list delegation
  els.messages.addEventListener('click', async (event) => {
    const loadEarlier = event.target.closest('[data-load-earlier]');
    if (loadEarlier) {
      loadEarlierMessages();
      return;
    }
    const toggleCompaction = event.target.closest('[data-toggle-compaction]');
    if (toggleCompaction) {
      event.preventDefault();
      event.stopPropagation();
      toggleCompactionExpansion();
      return;
    }
    const anchor = event.target.closest('a[href]');
    if (anchor) {
      event.preventDefault();
      const href = anchor.getAttribute('href');
      if (bridge && href) {
        if (/^file:/i.test(href)) {
          if (typeof bridge.openWorkspaceFileUrl !== 'function') {
            toast('Could not open that workspace file.', 'error');
            return;
          }
          try {
            const result = await bridge.openWorkspaceFileUrl(href);
            if (!result || !result.ok) toast((result && result.error) || 'Could not open that workspace file.', 'error');
          } catch {
            toast('Could not open that workspace file.', 'error');
          }
        } else {
          bridge.openExternal(href);
        }
      }
      return;
    }
    const copyCode = event.target.closest('.copy-code');
    if (copyCode) {
      const code = copyCode.closest('.code-block')?.querySelector('code');
      if (code) copyText(code.textContent || '', copyCode);
      return;
    }
    const copyMessage = event.target.closest('.msg-copy');
    if (copyMessage) {
      const row = copyMessage.closest('.msg');
      const msg = activeChat()?.messages.find((m) => m.id === row?.dataset.id);
      if (msg) copyText(msg.content || '', copyMessage);
      return;
    }
    const rewind = event.target.closest('.msg-rewind');
    if (rewind) {
      const row = rewind.closest('.msg');
      if (row) rewindMessage(row.dataset.id);
      return;
    }
    const undoRewindBtn = event.target.closest('[data-undo-rewind]');
    if (undoRewindBtn) {
      undoRewind();
      return;
    }
    const resume = event.target.closest('.btn-continue');
    if (resume) {
      const row = resume.closest('.msg');
      if (row) continueMessage(row.dataset.id);
      return;
    }
    const retry = event.target.closest('.btn-retry');
    if (retry) {
      const row = retry.closest('.msg');
      if (row) retryMessage(row.dataset.id);
      return;
    }
    const open = event.target.closest('.btn-open-settings');
    if (open) openSettings({ focusKey: true });
  });

  // Settings dialog
  els.settingsForm.addEventListener('submit', handleSettingsSubmit);
  els.closeSettingsBtn.addEventListener('click', closeSettings);
  els.cancelSettingsBtn.addEventListener('click', closeSettings);
  els.settingsDialog.addEventListener('click', (event) => {
    if (!event.target.closest('.modal-card')) closeSettings();
  });
  els.openAgentDocsBtn.addEventListener('click', openAgentDocsDialog);
  els.closeAgentDocsBtn.addEventListener('click', closeAgentDocsDialog);
  els.cancelAgentDocsBtn.addEventListener('click', closeAgentDocsDialog);
  els.agentDocsForm.addEventListener('submit', handleAgentDocsSubmit);
  els.agentDocsDialog.addEventListener('click', (event) => {
    if (!event.target.closest('.modal-card')) closeAgentDocsDialog();
  });
  els.agentDocMemoryInput.addEventListener('input', () => {
    showAgentDocsError('');
    updateAgentDocMeta();
  });
  els.closeCronBtn.addEventListener('click', closeCronDialog);
  els.closeCronFootBtn.addEventListener('click', closeCronDialog);
  els.newCronBtn.addEventListener('click', () => openCronEditor(null));
  els.cronEditor.addEventListener('submit', handleCronEditorSubmit);
  els.cancelCronEditBtn.addEventListener('click', closeCronEditor);
  els.cronTimingTypeInput.addEventListener('change', () => {
    if (els.cronTimingTypeInput.value === 'once' && !els.cronRunAtInput.value) {
      els.cronRunAtInput.value = defaultOneOffDateTimeValue();
    }
    updateCronTimingFields();
  });
  els.cronList.addEventListener('click', (event) => {
    const runNow = event.target.closest('[data-cron-action="run"]');
    if (runNow) {
      runCronJobFromViewer(runNow.dataset.cronId);
      return;
    }
    const edit = event.target.closest('[data-cron-action="edit"]');
    if (!edit) return;
    const job = state.cronJobs.find((item) => item.id === edit.dataset.cronId);
    if (job) openCronEditor(job);
  });
  els.deleteCronBtn.addEventListener('click', () => {
    deleteCronFromViewer(els.cronEditId.value);
  });
  els.cronDialog.addEventListener('click', (event) => {
    if (!event.target.closest('.modal-card')) closeCronDialog();
  });
  els.toggleKeyBtn.addEventListener('click', () => {
    setKeyVisibility(els.apiKeyInput.type === 'password');
  });
  els.toggleSearchKeyBtn.addEventListener('click', () => {
    setSearchKeyVisibility(els.searchKeyInput.type === 'password');
  });
  els.clearSearchKeyBtn.addEventListener('click', async () => {
    if (!bridge || typeof bridge.setSearchKey !== 'function') return;
    let stored = null;
    try {
      stored = await bridge.setSearchKey('');
    } catch {
      stored = null;
    }
    if (!stored || !stored.ok) {
      showSettingsError((stored && stored.message) || 'The Brave Search API key could not be removed. Try again.');
      return;
    }
    state.settings.hasSearchKey = false;
    els.searchKeyInput.value = '';
    els.searchKeyInput.placeholder = 'Paste your Brave Search API key';
    els.clearSearchKeyBtn.hidden = true;
    clearSettingsError();
    toast('Brave Search API key removed.');
  });
  els.apiKeyInput.addEventListener('input', clearSettingsError);
  els.searchKeyInput.addEventListener('input', clearSettingsError);
  els.apiBaseInput.addEventListener('input', clearSettingsError);
  els.softMaxInput.addEventListener('input', clearSettingsError);
  els.compactNowBtn.addEventListener('click', async () => {
    const chat = activeChat();
    if (!chat) {
      toast('Open a chat to compact its context.');
      return;
    }
    if (state.compactions.has(chat.id)) {
      toast('Compaction is already running for this chat.');
      return;
    }
    closeSettings();
    await runCompaction(chat, { manual: true });
  });
  els.workspacePathInput.addEventListener('input', () => {
    clearSettingsError();
    scheduleWorkspaceCheck();
  });
  els.workspacePathInput.addEventListener('blur', () => {
    if (workspaceCheckTimer) {
      clearTimeout(workspaceCheckTimer);
      workspaceCheckTimer = null;
      runWorkspaceCheck();
    }
  });
  els.fileEnabledInput.addEventListener('change', updateToolSettingsUI);
  els.agentEnabledInput.addEventListener('change', updateToolSettingsUI);
  els.workspaceBtn.addEventListener('click', async () => {
    if (!bridge || typeof bridge.openWorkspace !== 'function') {
      toast('Workspace is only available in the desktop app.', 'error');
      return;
    }
    let result = null;
    try {
      result = await bridge.openWorkspace({ path: state.workspacePath || '' });
    } catch {
      result = null;
    }
    if (!result || !result.ok) {
      toast((result && result.error) || 'Could not open the workspace folder.', 'error');
    } else if (typeof result.workspace === 'string') {
      state.workspacePath = result.workspace;
    }
  });
  els.openWorkspaceBtn.addEventListener('click', async () => {
    clearSettingsError();
    if (!bridge || typeof bridge.openWorkspace !== 'function') {
      showSettingsError('Open in Finder is only available in the desktop app.');
      return;
    }
    const rawWorkspace = els.workspacePathInput.value.trim() || DEFAULT_WORKSPACE_LABEL;
    let result = null;
    try {
      result = await bridge.openWorkspace({ path: rawWorkspace });
    } catch {
      result = null;
    }
    if (!result || !result.ok) {
      const errorMessage = (result && result.error) || 'Could not open the workspace folder.';
      showSettingsError(errorMessage);
      setWorkspaceHint(errorMessage, 'error');
    } else if (result.warning) {
      setWorkspaceHint(result.warning, 'warning');
    }
  });
  els.clearChatsBtn.addEventListener('click', clearAllChats);
  els.checkUpdatesBtn.addEventListener('click', () => runUpdateCheck({ manual: true }));
  els.closeUpdateBtn.addEventListener('click', closeUpdateDialog);
  els.dismissUpdateBtn.addEventListener('click', closeUpdateDialog);
  els.updateDialog.addEventListener('click', (event) => {
    if (!event.target.closest('.modal-card')) closeUpdateDialog();
  });
  els.openUpdateReleaseBtn.addEventListener('click', async () => {
    const url = pendingReleaseUrl;
    closeUpdateDialog();
    if (!url || !bridge || typeof bridge.openExternal !== 'function') return;
    try {
      const opened = await bridge.openExternal(url);
      if (!opened) toast('Could not open the GitHub release page.', 'error');
    } catch {
      toast('Could not open the GitHub release page.', 'error');
    }
  });
  $$('.ext-link').forEach((link) => {
    link.addEventListener('click', (event) => {
      event.preventDefault();
      const url = link.dataset.external || link.getAttribute('href');
      if (bridge && url) bridge.openExternal(url);
    });
  });

  // Drag and drop files
  const hasFiles = (event) => Array.from((event.dataTransfer && event.dataTransfer.types) || []).includes('Files');
  window.addEventListener('dragenter', (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    dragDepth += 1;
    document.body.classList.add('dragging');
  });
  window.addEventListener('dragover', (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
  });
  window.addEventListener('dragleave', (event) => {
    if (!hasFiles(event)) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) document.body.classList.remove('dragging');
  });
  window.addEventListener('drop', async (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    dragDepth = 0;
    document.body.classList.remove('dragging');
    if (isReadOnlyChat()) {
      toast('Scheduled sessions are read-only.', 'error');
      return;
    }
    if (activeStream()) {
      toast('Stop the current response before attaching files.', 'error');
      return;
    }
    await handleFiles(event.dataTransfer ? event.dataTransfer.files : []);
    els.input.focus();
  });
  document.addEventListener('paste', async (event) => {
    if (document.querySelector('dialog[open]')) return;
    const files = clipboardFilesFromData(event.clipboardData);
    if (!files.length) return;
    event.preventDefault();
    await handleFiles(files);
  }, true);

  // Flush any debounced draft when the window loses focus or closes.
  window.addEventListener('blur', flushChatDraftSave);
  window.addEventListener('beforeunload', flushChatDraftSave);
  let sawHidden = false;
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      appForeground = false;
      sawHidden = true;
      flushChatDraftSave();
    } else {
      appForeground = true;
      const returningToForeground = sawHidden;
      sawHidden = false;
      if (state.settings.agentEnabled) {
        refreshAgentContext().catch(() => {});
        tickCronEngine().catch(() => {});
      }
      scheduleBackgroundResume(0);
      if (returningToForeground) focusTranscriptIfAvailable();
    }
  });

  // Keyboard shortcuts and type-to-focus
  window.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      if (state.menuChatId !== null) closeChatMenu();
      else if (document.body.classList.contains('sidebar-open')) closeSidebar();
      return;
    }
    const mod = isMac ? event.metaKey : event.ctrlKey;
    if (mod && !event.shiftKey && !event.altKey) {
      const key = event.key.toLowerCase();
      if (key === ',') {
        event.preventDefault();
        if (!els.settingsDialog.open) openSettings();
        return;
      }
      if (key === 'n' && !els.settingsDialog.open) {
        event.preventDefault();
        startNewChat();
        return;
      }
      if (key === 'v' && !document.querySelector('dialog[open]')) {
        const active = document.activeElement;
        const editing = active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA'
          || active.tagName === 'SELECT' || active.isContentEditable);
        if (!editing) {
          event.preventDefault();
          pasteImageFromClipboard();
        }
      }
      return;
    }
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.defaultPrevented || event.isComposing) return;
    // With no modal open, typing a visible character while focus is
    // elsewhere appends it to the composer and places the caret at the end.
    if (document.querySelector('dialog[open]')) return;
    if (isReadOnlyChat()) return;
    const active = document.activeElement;
    if (active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA'
      || active.tagName === 'SELECT' || active.isContentEditable)) return;
    const chars = Array.from(event.key || '');
    if (chars.length !== 1) return;
    const char = chars[0];
    if (/[\u0000-\u001f\u007f]/.test(char)) return;
    event.preventDefault();
    if (state.menuChatId !== null) closeChatMenu();
    if (document.body.classList.contains('sidebar-open')) closeSidebar();
    appendTypedCharacterToComposer(char);
  });
}

// ---------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------
// Never let a stalled bridge call or storage open leave the UI without
// event handlers; the page stays usable even if startup data is slow.
function withTimeout(promise, ms, fallback) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => finish(fallback), ms);
    Promise.resolve(promise).then(finish, () => finish(fallback));
  });
}

async function init() {
  if (bridge && bridge.platform) document.body.classList.add(`platform-${bridge.platform}`);
  if (isIOS) {
    els.workspacePathInput.readOnly = true;
    els.workspacePathInput.placeholder = DEFAULT_WORKSPACE_LABEL;
    els.workspacePathInput.title = 'The workspace is the Workspace folder inside the isochat folder in the Files app';
    els.openWorkspaceBtn.textContent = 'Open in Files';
    els.openWorkspaceBtn.title = 'Browse the workspace in the Files app';
    els.workspaceBtn.title = 'Browse the workspace in the Files app';
    els.checkUpdatesBtn.hidden = true;
    const workspaceField = els.workspacePathInput.closest('.field');
    const workspaceHelp = workspaceField ? workspaceField.querySelector('.field-help') : null;
    if (workspaceHelp) {
      workspaceHelp.textContent = 'The workspace is the Workspace folder inside the isochat folder in the Files app. File tools can only access files inside this folder.';
    }
  }
  hydrateIcons();
  els.newChatKbd.textContent = isMac ? '⌘N' : 'Ctrl N';
  if (!bridge) els.bridgeBanner.hidden = false;

  state.settings = loadSettings();
  state.skills = loadSkills();
  state.personas = loadPersonas();
  loadCronJobs();
  loadMemoryMeta();
  state.deviceInfo = normalizeDeviceInfo(null);
  if (bridge && typeof bridge.onNotificationClick === 'function') {
    bridge.onNotificationClick((payload) => openNotificationChat(payload));
  }
  // Bind and render immediately with the local defaults so the app is
  // interactive from the first frame. Startup lookups below are bounded
  // by timeouts and refresh the UI as they complete.
  ensureReasoningSupported();
  bindEvents();
  renderAll({ anchor: 'bottom' });
  autoGrow();
  await withTimeout(loadAppInfo(), 2000, null);

  const [hasKey, hasSearchKey] = await Promise.all([
    withTimeout(loadStoredApiKey(), 4000, false),
    withTimeout(loadStoredSearchKey(), 4000, false),
  ]);
  state.settings.hasKey = Boolean(hasKey);
  state.settings.hasSearchKey = Boolean(hasSearchKey);
  updateEmptyState();
  updateComposerState();
  await withTimeout(refreshWorkspacePath(), 4000, null);
  await withTimeout(refreshToolCatalog(), 4000, null);
  await withTimeout(loadChats(), 6000, null);
  state.newChatDraft = loadNewChatDraft();
  ensureReasoningSupported();
  if (state.settings.agentEnabled) {
    // On launch, due jobs are coalesced to one catch-up run per job.
    await withTimeout(prepareAgenticMode({ catchUp: true }), 6000, null);
  }
  await consumePendingNotification();
  renderAll({ anchor: 'bottom' });
  initCompleted = true;
  autoGrow();
  queueAutoCompaction(activeChat());
  if (bridge) {
    refreshModels();
    setTimeout(() => runUpdateCheck(), 1200);
  }
  // Don't focus the composer before any user interaction on iOS; it can
  // trigger keyboard/tracking scene setup during launch. Focus the
  // transcript instead so hardware-keyboard typing reaches type-to-focus
  // immediately without opening the on-screen keyboard.
  if (isIOS) focusTranscriptIfAvailable();
  else els.input.focus();
}

window.__isochatFocusTranscript = focusTranscriptIfAvailable;
window.__isochatSetForeground = function (value) {
  appForeground = Boolean(value);
  if (appForeground) scheduleBackgroundResume(0);
};
window.__isochatResumeBackgroundPaused = function () {
  appForeground = true;
  resumeBackgroundPausedSessions();
};

// Hooks used by the iOS background runner (BGTaskScheduler). They let a
// hidden WKWebView run the same shared cron engine when the app has no
// foreground scene, and let native code keep the BGTask alive while due
// sessions are still streaming.
window.__isochatBackgroundWake = async function () {
  const deadline = Date.now() + 8000;
  while (!initCompleted && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  if (!state.settings.agentEnabled) {
    syncCronScheduleToNative();
    return { ok: true, enabled: false, running: 0, queued: 0 };
  }
  await refreshAgentContext();
  await tickCronEngine({ catchUp: true });
  syncCronScheduleToNative();
  return {
    ok: true,
    enabled: true,
    running: cronRunningJobs.size,
    queued: cronQueuedJobs.length,
  };
};
window.__isochatCronIdle = function () {
  return cronRunningJobs.size === 0 && cronQueuedJobs.length === 0 && !cronTickRunning;
};
window.__isochatBackgroundSync = function () {
  syncCronScheduleToNative();
  return true;
};
window.__isochatReleaseCronLease = releaseCronLease;

init();
