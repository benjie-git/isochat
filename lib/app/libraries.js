'use strict';

// ---------------------------------------------------------------------
// Skills (local library seeded from lib/starter-skills.js when never seeded or empty)
// ---------------------------------------------------------------------
const BUILTIN_LIBRARY = window.ISOCHAT_BUILTIN_LIBRARY;

function loadBuiltinTombstones(key) {
  try {
    const raw = localStorage.getItem(key);
    return BUILTIN_LIBRARY.sanitizeTombstones(raw ? JSON.parse(raw) : null);
  } catch {
    return { deleted: {} };
  }
}

function saveBuiltinTombstones(key, tombstones) {
  try {
    localStorage.setItem(key, JSON.stringify(BUILTIN_LIBRARY.sanitizeTombstones(tombstones)));
    return true;
  } catch {
    return false;
  }
}

function normalizeSkillText(value, max) {
  const text = String(value ?? '').replace(/\r\n?/g, '\n').trim();
  return text.length > max ? text.slice(0, max).trimEnd() : text;
}

function sanitizeSkill(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = typeof raw.id === 'string' ? raw.id.trim().slice(0, 160) : '';
  const name = clampText(raw.name, MAX_SKILL_NAME);
  const instructions = normalizeSkillText(raw.instructions, MAX_SKILL_INSTRUCTIONS);
  if (!id || !name || !instructions) return null;
  const description = clampText(raw.description, MAX_SKILL_DESCRIPTION);
  const now = Date.now();
  const createdAt = Number.isFinite(Number(raw.createdAt)) && Number(raw.createdAt) > 0 ? Math.floor(Number(raw.createdAt)) : now;
  const updatedAt = Number.isFinite(Number(raw.updatedAt)) && Number(raw.updatedAt) > 0 ? Math.floor(Number(raw.updatedAt)) : createdAt;
  const skill = { id, name, description, instructions, createdAt, updatedAt };
  if (typeof raw.builtinId === 'string' && raw.builtinId.trim()) {
    skill.builtinId = raw.builtinId.trim().slice(0, 160);
  }
  if (typeof raw.builtinHash === 'string' && raw.builtinHash.trim()) {
    skill.builtinHash = raw.builtinHash.trim().slice(0, 64);
  }
  return skill;
}

function loadSeedSkills() {
  const rawList = Array.isArray(window.ISOCHAT_STARTER_SKILLS) ? window.ISOCHAT_STARTER_SKILLS : [];
  const seen = new Set();
  const skills = [];
  rawList.forEach((raw, index) => {
    const item = raw && typeof raw === 'object' ? { ...raw } : null;
    if (!item) return;
    if (typeof item.id !== 'string' || !item.id.trim()) item.id = `skill-seed-${index + 1}`;
    const skill = sanitizeSkill(item);
    if (!skill || seen.has(skill.id)) return;
    seen.add(skill.id);
    skills.push(skill);
  });
  return skills;
}

function persistSkills(skills) {
  try {
    localStorage.setItem(SKILLS_KEY, JSON.stringify(skills.map((skill) => ({
      id: skill.id,
      name: skill.name,
      description: skill.description,
      instructions: skill.instructions,
      createdAt: skill.createdAt,
      updatedAt: skill.updatedAt,
      ...(skill.builtinId ? { builtinId: skill.builtinId } : {}),
      ...(skill.builtinHash ? { builtinHash: skill.builtinHash } : {}),
    }))));
    return true;
  } catch {
    toast('Could not save skills locally.', 'error');
    return false;
  }
}

function loadSkills() {
  let rawList = [];
  try {
    const stored = localStorage.getItem(SKILLS_KEY);
    if (stored !== null) rawList = JSON.parse(stored);
  } catch {
    rawList = [];
  }
  if (!Array.isArray(rawList)) rawList = [];
  const seen = new Set();
  const skills = [];
  for (const raw of rawList) {
    const skill = sanitizeSkill(raw);
    if (!skill) continue;
    if (seen.has(skill.id)) skill.id = uid('skill');
    if (seen.has(skill.id)) continue;
    seen.add(skill.id);
    skills.push(skill);
  }
  const synced = BUILTIN_LIBRARY.syncBuiltinLibrary({
    entries: skills,
    catalog: loadSeedSkills(),
    tombstones: loadBuiltinTombstones(SKILLS_BUILTINS_KEY),
    createId: () => uid('skill'),
  });
  if (synced.changed) persistSkills(synced.entries);
  if (synced.tombstonesChanged) saveBuiltinTombstones(SKILLS_BUILTINS_KEY, synced.tombstones);
  return synced.entries;
}

function saveSkills() {
  return persistSkills(state.skills);
}

function getAllSkills() {
  return state.skills;
}

function getSkillById(id) {
  if (typeof id !== 'string' || !id) return null;
  return state.skills.find((skill) => skill.id === id) || null;
}

function activeSkillId() {
  const chat = activeChat();
  return chat ? (typeof chat.skillId === 'string' ? chat.skillId : '') : (state.newChatSkillId || '');
}

function activeSkill() {
  return getSkillById(activeSkillId());
}

function setActiveSkill(id) {
  if (isReadOnlyChat()) return;
  const skill = getSkillById(id);
  const chat = activeChat();
  if (chat) {
    if (skill) chat.skillId = skill.id;
    else delete chat.skillId;
    saveChat(chat);
  } else {
    state.newChatSkillId = skill ? skill.id : null;
  }
  updateSkillUi();
  updateEmptyState();
  updateComposerMeta();
}

function updateSkillUi() {
  const skill = activeSkill();
  const readOnly = isReadOnlyChat();
  els.skillBar.hidden = readOnly || !skill;
  els.skillQuickBtn.hidden = readOnly || Boolean(skill);
  els.skillQuickBtn.disabled = readOnly;
  els.skillPickerBtn.disabled = readOnly;
  els.skillPill.classList.toggle('active', Boolean(skill));
  els.skillPickerBtn.title = readOnly
    ? 'Scheduled sessions are read-only'
    : skill ? `Change skill (currently ${skill.name})` : 'Choose a skill for this chat';
  els.skillPickerLabel.textContent = skill ? `Skill: ${skill.name}` : 'Use a skill';
  els.clearSkillBtn.hidden = !skill;
  els.clearSkillBtn.disabled = readOnly;
}

function renderSkillsList() {
  els.skillsList.innerHTML = '';
  const currentId = activeSkillId();
  const skills = getAllSkills();
  if (!skills.length) {
    const empty = document.createElement('p');
    empty.className = 'field-help';
    empty.textContent = 'No skills yet. Use New skill to create one.';
    els.skillsList.appendChild(empty);
  }
  const appendSelectedMark = (top) => {
    const mark = document.createElement('span');
    mark.className = 'skill-selected-mark';
    mark.innerHTML = ICONS.check;
    mark.append(document.createTextNode('Selected'));
    top.appendChild(mark);
  };
  for (const skill of skills) {
    const selected = skill.id === currentId;
    const card = document.createElement('div');
    card.className = `skill-card${selected ? ' selected' : ''}`;
    const main = document.createElement('button');
    main.type = 'button';
    main.className = 'skill-card-main';
    main.dataset.skillAction = 'use';
    main.dataset.skillId = skill.id;
    main.title = selected ? `${skill.name} is selected for this chat` : `Use the ${skill.name} skill for this chat`;
    const top = document.createElement('div');
    top.className = 'skill-card-top';
    const name = document.createElement('span');
    name.className = 'skill-card-name';
    name.textContent = skill.name;
    top.appendChild(name);
    if (selected) appendSelectedMark(top);
    const desc = document.createElement('p');
    desc.className = 'skill-card-desc';
    desc.textContent = skill.description || 'No description yet.';
    main.append(top, desc);

    const actions = document.createElement('div');
    actions.className = 'skill-card-actions';
    const edit = document.createElement('button');
    edit.type = 'button';
    edit.className = 'btn btn-ghost btn-sm';
    edit.dataset.skillAction = 'edit';
    edit.dataset.skillId = skill.id;
    edit.textContent = 'Edit';
    edit.title = `Edit ${skill.name}`;
    actions.appendChild(edit);
    card.append(main, actions);
    els.skillsList.appendChild(card);
  }

  const noSkillSelected = !getSkillById(currentId);
  const noSkillCard = document.createElement('div');
  noSkillCard.className = `skill-card no-skill${noSkillSelected ? ' selected' : ''}`;
  const noSkillMain = document.createElement('button');
  noSkillMain.type = 'button';
  noSkillMain.className = 'skill-card-main';
  noSkillMain.dataset.skillAction = 'use';
  noSkillMain.dataset.skillId = '';
  noSkillMain.title = noSkillSelected ? 'No skill is selected for this chat' : 'Chat without a skill';
  const noSkillTop = document.createElement('div');
  noSkillTop.className = 'skill-card-top';
  const noSkillName = document.createElement('span');
  noSkillName.className = 'skill-card-name';
  noSkillName.textContent = 'No skill';
  noSkillTop.appendChild(noSkillName);
  if (noSkillSelected) appendSelectedMark(noSkillTop);
  const noSkillDesc = document.createElement('p');
  noSkillDesc.className = 'skill-card-desc';
  noSkillDesc.textContent = 'Chat without a skill.';
  noSkillMain.append(noSkillTop, noSkillDesc);
  noSkillCard.appendChild(noSkillMain);
  els.skillsList.appendChild(noSkillCard);
}

function openSkillsDialog() {
  if (isReadOnlyChat()) return;
  closeChatMenu();
  closeSidebar();
  renderSkillsList();
  closeSkillEditor();
  if (!els.skillsDialog.open) els.skillsDialog.showModal();
}

function closeSkillsDialog() {
  if (els.skillsDialog.open) els.skillsDialog.close();
}

function showSkillEditorError(message) {
  els.skillEditorError.textContent = message;
  els.skillEditorError.hidden = !message;
}

function openSkillEditor(skill = null) {
  els.skillsListView.hidden = true;
  els.skillEditor.hidden = false;
  showSkillEditorError('');
  const source = skill || null;
  els.skillEditId.value = source ? source.id : '';
  els.skillNameInput.value = source ? source.name : '';
  els.skillDescriptionInput.value = source ? source.description : '';
  els.skillInstructionsInput.value = source ? source.instructions : '';
  els.deleteSkillBtn.hidden = !source;
  els.duplicateSkillBtn.hidden = !source;
  setTimeout(() => els.skillNameInput.focus(), 20);
}

function closeSkillEditor() {
  showSkillEditorError('');
  els.skillEditor.hidden = true;
  els.skillsListView.hidden = false;
  renderSkillsList();
}

function handleSkillEditorSubmit(event) {
  event.preventDefault();
  showSkillEditorError('');
  const name = clampText(els.skillNameInput.value, MAX_SKILL_NAME);
  const description = clampText(els.skillDescriptionInput.value, MAX_SKILL_DESCRIPTION);
  const instructions = normalizeSkillText(els.skillInstructionsInput.value, MAX_SKILL_INSTRUCTIONS);
  if (!name) {
    showSkillEditorError('Give the skill a name.');
    els.skillNameInput.focus();
    return;
  }
  if (!instructions) {
    showSkillEditorError('Add instructions describing how this skill should help.');
    els.skillInstructionsInput.focus();
    return;
  }
  const editId = els.skillEditId.value;
  const existing = editId ? state.skills.find((skill) => skill.id === editId) : null;
  const now = Date.now();
  if (existing) {
    existing.name = name;
    existing.description = description;
    existing.instructions = instructions;
    existing.updatedAt = now;
  } else {
    state.skills.push({
      id: uid('skill'),
      name,
      description,
      instructions,
      createdAt: now,
      updatedAt: now,
    });
  }
  if (!saveSkills()) return;
  closeSkillEditor();
  renderSkillsList();
  updateSkillUi();
  updateEmptyState();
  updateComposerMeta();
  toast(existing ? 'Skill updated.' : 'Skill created.');
}

function deleteSkill(id) {
  const skill = state.skills.find((item) => item.id === id);
  if (!skill) return false;
  if (!window.confirm(`Delete “${skill.name}”? Chats using it will continue without a skill.`)) return false;
  state.skills = state.skills.filter((item) => item.id !== id);
  if (!saveSkills()) return false;
  if (skill.builtinId) {
    const tombstones = BUILTIN_LIBRARY.recordBuiltinDeletion({
      entry: skill,
      catalog: loadSeedSkills(),
      tombstones: loadBuiltinTombstones(SKILLS_BUILTINS_KEY),
    });
    saveBuiltinTombstones(SKILLS_BUILTINS_KEY, tombstones);
  }
  let changedChat = null;
  for (const chat of state.chats) {
    if (chat.skillId === id) {
      delete chat.skillId;
      saveChat(chat);
      if (chat.id === state.activeId) changedChat = chat;
    }
  }
  if (state.newChatSkillId === id) state.newChatSkillId = null;
  renderSkillsList();
  updateSkillUi();
  updateEmptyState();
  if (changedChat) updateComposerMeta();
  toast('Skill deleted.');
  return true;
}

function nextDuplicateSkillName(base) {
  const stem = String(base || 'Skill').trim() || 'Skill';
  const build = (suffix) => {
    const room = Math.max(1, MAX_SKILL_NAME - suffix.length);
    const kept = stem.length <= room ? stem : clampText(stem, room);
    return `${kept}${suffix}`;
  };
  let name = build(' copy');
  let n = 2;
  while (state.skills.some((skill) => skill.name === name)) {
    name = build(` copy ${n}`);
    n += 1;
  }
  return name;
}

function duplicateSkill(id) {
  const source = state.skills.find((item) => item.id === id);
  if (!source) return false;
  const now = Date.now();
  const formName = clampText(els.skillNameInput.value, MAX_SKILL_NAME);
  const formDescription = clampText(els.skillDescriptionInput.value, MAX_SKILL_DESCRIPTION);
  const formInstructions = normalizeSkillText(els.skillInstructionsInput.value, MAX_SKILL_INSTRUCTIONS);
  const copy = {
    id: uid('skill'),
    name: nextDuplicateSkillName(formName || source.name),
    description: formDescription,
    instructions: formInstructions || source.instructions,
    createdAt: now,
    updatedAt: now,
  };
  state.skills.push(copy);
  if (!saveSkills()) {
    state.skills = state.skills.filter((item) => item.id !== copy.id);
    return false;
  }
  openSkillEditor(copy);
  updateSkillUi();
  updateEmptyState();
  updateComposerMeta();
  toast('Skill duplicated.');
  return true;
}

// ---------------------------------------------------------------------
// Personas (local library, selectable per chat)
// ---------------------------------------------------------------------
function sanitizePersona(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const name = clampText(raw.name, MAX_PERSONA_NAME);
  const instructions = normalizeSkillText(raw.instructions, MAX_PERSONA_INSTRUCTIONS);
  if (!name || !instructions) return null;
  const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim().slice(0, 160) : uid('persona');
  const description = clampText(raw.description, MAX_PERSONA_DESCRIPTION);
  const now = Date.now();
  const createdAt = Number.isFinite(Number(raw.createdAt)) && Number(raw.createdAt) > 0 ? Number(raw.createdAt) : now;
  const updatedAt = Number.isFinite(Number(raw.updatedAt)) && Number(raw.updatedAt) > 0 ? Number(raw.updatedAt) : createdAt;
  const persona = { id, name, description, instructions, createdAt, updatedAt };
  if (typeof raw.builtinId === 'string' && raw.builtinId.trim()) {
    persona.builtinId = raw.builtinId.trim().slice(0, 160);
  }
  if (typeof raw.builtinHash === 'string' && raw.builtinHash.trim()) {
    persona.builtinHash = raw.builtinHash.trim().slice(0, 64);
  }
  return persona;
}

function persistPersonas(personas) {
  try {
    localStorage.setItem(PERSONAS_KEY, JSON.stringify(personas.map((persona) => ({
      id: persona.id,
      name: persona.name,
      description: persona.description,
      instructions: persona.instructions,
      createdAt: persona.createdAt,
      updatedAt: persona.updatedAt,
      ...(persona.builtinId ? { builtinId: persona.builtinId } : {}),
      ...(persona.builtinHash ? { builtinHash: persona.builtinHash } : {}),
    }))));
    return true;
  } catch {
    toast('Could not save personas locally.', 'error');
    return false;
  }
}

const STARTER_PERSONAS = Array.isArray(window.ISOCHAT_STARTER_PERSONAS) ? window.ISOCHAT_STARTER_PERSONAS : [];

function loadSeedPersonas() {
  const seen = new Set();
  const personas = [];
  for (const raw of STARTER_PERSONAS) {
    const persona = sanitizePersona(raw);
    if (!persona || seen.has(persona.id)) continue;
    seen.add(persona.id);
    personas.push(persona);
  }
  return personas;
}

function loadPersonas() {
  let rawList = [];
  try {
    const stored = localStorage.getItem(PERSONAS_KEY);
    if (stored !== null) rawList = JSON.parse(stored);
  } catch {
    rawList = [];
  }
  if (!Array.isArray(rawList)) rawList = [];
  const seen = new Set();
  const personas = [];
  for (const raw of rawList) {
    const persona = sanitizePersona(raw);
    if (!persona) continue;
    if (seen.has(persona.id)) persona.id = uid('persona');
    if (seen.has(persona.id)) continue;
    seen.add(persona.id);
    personas.push(persona);
  }
  const synced = BUILTIN_LIBRARY.syncBuiltinLibrary({
    entries: personas,
    catalog: loadSeedPersonas(),
    tombstones: loadBuiltinTombstones(PERSONAS_BUILTINS_KEY),
    createId: () => uid('persona'),
  });
  if (synced.changed) persistPersonas(synced.entries);
  if (synced.tombstonesChanged) saveBuiltinTombstones(PERSONAS_BUILTINS_KEY, synced.tombstones);
  return synced.entries;
}

function savePersonas() {
  return persistPersonas(state.personas);
}

function getAllPersonas() {
  return state.personas;
}

function getPersonaById(id) {
  if (typeof id !== 'string' || !id) return null;
  return state.personas.find((persona) => persona.id === id) || null;
}

function findPersonaByName(name) {
  if (typeof name !== 'string' || !name.trim()) return null;
  const needle = name.trim().toLowerCase();
  return state.personas.find((persona) => persona.name.trim().toLowerCase() === needle) || null;
}

function activePersonaId(chat = activeChat()) {
  return chat ? (typeof chat.personaId === 'string' ? chat.personaId : '') : (state.newChatPersonaId || '');
}

function activePersona(chat = activeChat()) {
  return getPersonaById(activePersonaId(chat));
}

function setActivePersona(id, targetChat = null) {
  if (!targetChat && isReadOnlyChat()) return;
  const persona = getPersonaById(id);
  const chat = targetChat || activeChat();
  if (chat) {
    if (persona) chat.personaId = persona.id;
    else delete chat.personaId;
    saveChat(chat);
  } else {
    state.newChatPersonaId = persona ? persona.id : null;
  }
  syncHeaderControls();
  updateComposerMeta();
}

function populatePersonaSelect(select, selectedId) {
  if (!select) return;
  select.innerHTML = '';
  const header = document.createElement('option');
  header.value = '__persona_header__';
  header.textContent = 'Persona';
  header.disabled = true;
  select.appendChild(header);
  const noneOpt = document.createElement('option');
  noneOpt.value = '';
  noneOpt.textContent = 'No Persona';
  select.appendChild(noneOpt);
  for (const persona of state.personas) {
    const option = document.createElement('option');
    option.value = persona.id;
    option.textContent = persona.name;
    select.appendChild(option);
  }
  const editOpt = document.createElement('option');
  editOpt.value = '__edit__';
  editOpt.textContent = 'Edit personas…';
  select.appendChild(editOpt);
  const valid = selectedId && state.personas.some((p) => p.id === selectedId);
  select.value = valid ? selectedId : '';
}

function renderPersonasList() {
  els.personasList.innerHTML = '';
  const currentId = activePersonaId();
  const personas = getAllPersonas();
  const appendSelectedMark = (top) => {
    const mark = document.createElement('span');
    mark.className = 'skill-selected-mark';
    mark.innerHTML = ICONS.check;
    mark.append(document.createTextNode('Selected'));
    top.appendChild(mark);
  };

  const noPersonaSelected = !getPersonaById(currentId);
  const defaultCard = document.createElement('div');
  defaultCard.className = `skill-card no-skill${noPersonaSelected ? ' selected' : ''}`;
  const defaultMain = document.createElement('button');
  defaultMain.type = 'button';
  defaultMain.className = 'skill-card-main';
  defaultMain.dataset.personaAction = 'use';
  defaultMain.dataset.personaId = '';
  defaultMain.title = noPersonaSelected ? 'No Persona is selected for this chat' : 'Use No Persona (no custom persona instructions)';
  const defaultTop = document.createElement('div');
  defaultTop.className = 'skill-card-top';
  const defaultName = document.createElement('span');
  defaultName.className = 'skill-card-name';
  defaultName.textContent = 'No Persona';
  defaultTop.appendChild(defaultName);
  if (noPersonaSelected) appendSelectedMark(defaultTop);
  const defaultDesc = document.createElement('p');
  defaultDesc.className = 'skill-card-desc';
  defaultDesc.textContent = 'No custom persona instructions.';
  defaultMain.append(defaultTop, defaultDesc);
  defaultCard.appendChild(defaultMain);
  els.personasList.appendChild(defaultCard);

  for (const persona of personas) {
    const selected = persona.id === currentId;
    const card = document.createElement('div');
    card.className = `skill-card${selected ? ' selected' : ''}`;
    const main = document.createElement('button');
    main.type = 'button';
    main.className = 'skill-card-main';
    main.dataset.personaAction = 'use';
    main.dataset.personaId = persona.id;
    main.title = selected ? `${persona.name} is selected for this chat` : `Use the ${persona.name} persona for this chat`;
    const top = document.createElement('div');
    top.className = 'skill-card-top';
    const name = document.createElement('span');
    name.className = 'skill-card-name';
    name.textContent = persona.name;
    top.appendChild(name);
    if (selected) appendSelectedMark(top);
    const desc = document.createElement('p');
    desc.className = 'skill-card-desc';
    desc.textContent = persona.description || persona.instructions.slice(0, 140);
    main.append(top, desc);

    const actions = document.createElement('div');
    actions.className = 'skill-card-actions';
    const edit = document.createElement('button');
    edit.type = 'button';
    edit.className = 'btn btn-ghost btn-sm';
    edit.dataset.personaAction = 'edit';
    edit.dataset.personaId = persona.id;
    edit.textContent = 'Edit';
    edit.title = `Edit ${persona.name}`;
    actions.appendChild(edit);
    card.append(main, actions);
    els.personasList.appendChild(card);
  }
}

function openPersonasDialog() {
  if (!state.settings.agentEnabled) return;
  closeChatMenu();
  closeSidebar();
  resetPersonaEditor();
  if (!els.personasDialog.open) els.personasDialog.showModal();
}

function closePersonasDialog() {
  if (els.personasDialog.open) els.personasDialog.close();
}

function showPersonaEditorError(message) {
  els.personaEditorError.textContent = message;
  els.personaEditorError.hidden = !message;
}

function openPersonaEditor(persona = null) {
  els.personasListView.hidden = true;
  els.personaEditor.hidden = false;
  showPersonaEditorError('');
  const source = persona || null;
  els.personaEditId.value = source ? source.id : '';
  els.personaNameInput.value = source ? source.name : '';
  els.personaDescriptionInput.value = source ? source.description : '';
  els.personaInstructionsInput.value = source ? source.instructions : '';
  els.deletePersonaBtn.hidden = !source;
  els.duplicatePersonaBtn.hidden = !source;
  setTimeout(() => els.personaNameInput.focus(), 20);
}

function resetPersonaEditor() {
  showPersonaEditorError('');
  els.personaEditor.hidden = true;
  els.personasListView.hidden = false;
  renderPersonasList();
}

function closePersonaEditor() {
  resetPersonaEditor();
  closePersonasDialog();
}

function handlePersonaEditorSubmit(event) {
  event.preventDefault();
  showPersonaEditorError('');
  const name = clampText(els.personaNameInput.value, MAX_PERSONA_NAME);
  const description = clampText(els.personaDescriptionInput.value, MAX_PERSONA_DESCRIPTION);
  const instructions = normalizeSkillText(els.personaInstructionsInput.value, MAX_PERSONA_INSTRUCTIONS);
  if (!name) {
    showPersonaEditorError('Give the persona a name.');
    els.personaNameInput.focus();
    return;
  }
  if (!instructions) {
    showPersonaEditorError('Add instructions describing this persona.');
    els.personaInstructionsInput.focus();
    return;
  }
  const editId = els.personaEditId.value;
  const existing = editId ? state.personas.find((persona) => persona.id === editId) : null;
  const now = Date.now();
  if (existing) {
    existing.name = name;
    existing.description = description;
    existing.instructions = instructions;
    existing.updatedAt = now;
  } else {
    state.personas.push({
      id: uid('persona'),
      name,
      description,
      instructions,
      createdAt: now,
      updatedAt: now,
    });
  }
  if (!savePersonas()) return;
  closePersonaEditor();
  syncHeaderControls();
  updateComposerMeta();
  toast(existing ? 'Persona updated.' : 'Persona created.');
}

function deletePersona(id) {
  const persona = state.personas.find((item) => item.id === id);
  if (!persona) return false;
  if (!window.confirm(`Delete “${persona.name}”? Chats using it will revert to No Persona.`)) return false;
  state.personas = state.personas.filter((item) => item.id !== id);
  if (!savePersonas()) return false;
  if (persona.builtinId) {
    const tombstones = BUILTIN_LIBRARY.recordBuiltinDeletion({
      entry: persona,
      catalog: loadSeedPersonas(),
      tombstones: loadBuiltinTombstones(PERSONAS_BUILTINS_KEY),
    });
    saveBuiltinTombstones(PERSONAS_BUILTINS_KEY, tombstones);
  }
  let changedChat = null;
  for (const chat of state.chats) {
    if (chat.personaId === id) {
      delete chat.personaId;
      saveChat(chat);
      if (chat.id === state.activeId) changedChat = chat;
    }
  }
  if (state.newChatPersonaId === id) state.newChatPersonaId = null;
  renderPersonasList();
  syncHeaderControls();
  if (changedChat) updateComposerMeta();
  toast('Persona deleted.');
  return true;
}

function nextDuplicatePersonaName(base) {
  const stem = String(base || 'Persona').trim() || 'Persona';
  const build = (suffix) => {
    const room = Math.max(1, MAX_PERSONA_NAME - suffix.length);
    const kept = stem.length <= room ? stem : clampText(stem, room);
    return `${kept}${suffix}`;
  };
  let name = build(' copy');
  let n = 2;
  while (state.personas.some((persona) => persona.name === name)) {
    name = build(` copy ${n}`);
    n += 1;
  }
  return name;
}

function duplicatePersona(id) {
  const source = state.personas.find((item) => item.id === id);
  if (!source) return false;
  const now = Date.now();
  const formName = clampText(els.personaNameInput.value, MAX_PERSONA_NAME);
  const formDescription = clampText(els.personaDescriptionInput.value, MAX_PERSONA_DESCRIPTION);
  const formInstructions = normalizeSkillText(els.personaInstructionsInput.value, MAX_PERSONA_INSTRUCTIONS);
  const copy = {
    id: uid('persona'),
    name: nextDuplicatePersonaName(formName || source.name),
    description: formDescription,
    instructions: formInstructions || source.instructions,
    createdAt: now,
    updatedAt: now,
  };
  state.personas.push(copy);
  if (!savePersonas()) {
    state.personas = state.personas.filter((item) => item.id !== copy.id);
    return false;
  }
  openPersonaEditor(copy);
  syncHeaderControls();
  updateComposerMeta();
  toast('Persona duplicated.');
  return true;
}

