'use strict';

// ---------------------------------------------------------------------
// Composer & attachments
// ---------------------------------------------------------------------
function autoGrow() {
  const input = els.input;
  input.style.height = '38px';
  input.style.height = `${Math.min(Math.max(input.scrollHeight, 38), 200)}px`;
}

function syncComposerFromDraft() {
  if (isReadOnlyChat()) {
    if (els.input.value) els.input.value = '';
    autoGrow();
    return;
  }
  const chat = activeChat();
  const draft = chat ? (typeof chat.draft === 'string' ? chat.draft : '') : state.newChatDraft;
  if (els.input.value !== draft) els.input.value = draft;
  autoGrow();
}

function focusComposerAtEnd() {
  if (isReadOnlyChat()) {
    focusTranscriptIfAvailable();
    return;
  }
  const input = els.input;
  input.focus({ preventScroll: true });
  const end = input.value.length;
  try {
    input.setSelectionRange(end, end);
  } catch {
    // Selection APIs are unavailable on some input types; focus still works.
  }
  input.scrollTop = input.scrollHeight;
}

function focusTranscriptIfAvailable() {
  if (!initCompleted) return false;
  if (document.querySelector('dialog[open]')) return false;
  const transcript = els.messages;
  if (!transcript || transcript.hidden) return false;
  transcript.focus({ preventScroll: true });
  return true;
}

function appendTypedCharacterToComposer(char) {
  const input = els.input;
  if (!input || input.disabled || input.readOnly) return;
  input.value += char;
  updateActiveDraft(input.value);
  autoGrow();
  updateComposerState();
  focusComposerAtEnd();
}

function updateActiveDraft(value) {
  const chat = activeChat();
  if (chat) {
    if (chat.draft === value) return;
    chat.draft = value;
    scheduleChatDraftSave(chat);
  } else {
    if (state.newChatDraft === value) return;
    state.newChatDraft = value;
    saveNewChatDraft();
  }
}

function updateComposerState() {
  const streaming = Boolean(activeStream());
  const readOnly = isReadOnlyChat();
  const hasContent = Boolean(els.input.value.trim() || state.pendingAttachments.length);
  els.composer.classList.toggle('readonly', readOnly);
  els.composerWrap.classList.toggle('readonly', readOnly);
  els.input.disabled = readOnly;
  els.input.readOnly = readOnly;
  els.stopBtn.hidden = !streaming;
  els.sendBtn.classList.remove('stop');
  els.sendBtn.disabled = readOnly || !hasContent;
  els.sendBtn.innerHTML = ICONS.arrowUp;
  els.sendBtn.title = readOnly ? 'Scheduled sessions are read-only' : streaming ? 'Send message at the next break' : 'Send message';
  els.sendBtn.setAttribute('aria-label', streaming ? 'Send message at the next break' : 'Send message');
  els.attachBtn.disabled = readOnly || streaming || !bridge;
  els.attachBtn.title = readOnly ? 'Scheduled sessions are read-only' : streaming ? 'Stop generating before attaching files' : 'Attach images, PDFs, or text files';
  els.composerKeys.hidden = readOnly;
  els.composerReadonlyKeys.hidden = !readOnly;
  els.input.title = readOnly ? 'Scheduled sessions are read-only' : '';
  els.input.placeholder = readOnly
    ? 'Scheduled session · read-only'
    : streaming ? 'Message to interject at the next break…' : 'Message isochat…';
}

function attachmentLabel(att) {
  if (att.kind === 'image') {
    if (att.format === 'pdf') {
      const pages = Math.max(1, Number(att.pages) || 1);
      return `PDF · ${pages} ${pages === 1 ? 'page' : 'pages'} (images)`;
    }
    return 'Image';
  }
  if (att.format === 'pdf') {
    const pages = Math.max(1, Number(att.pages) || 1);
    return `PDF · ${pages} ${pages === 1 ? 'page' : 'pages'}`;
  }
  return 'Text file';
}

function renderTray() {
  els.attachmentTray.innerHTML = '';
  for (const att of state.pendingAttachments) {
    const chip = document.createElement('div');
    const kindClass = att.kind === 'image'
      ? att.format === 'pdf' ? ' image pdf' : ' image'
      : att.format === 'pdf' ? ' pdf' : '';
    chip.className = `attachment-chip${kindClass}`;
    if (att.kind === 'image') {
      const firstImage = attachmentImageList(att)[0];
      const img = document.createElement('img');
      img.src = firstImage ? firstImage.dataUrl : '';
      img.alt = att.name || (att.format === 'pdf' ? 'Scanned PDF attachment' : 'Image attachment');
      chip.appendChild(img);
    } else {
      const icon = document.createElement('span');
      icon.className = 'attachment-file-icon';
      icon.innerHTML = ICONS.file;
      chip.appendChild(icon);
    }
    const meta = document.createElement('div');
    meta.className = 'attachment-meta';
    const name = document.createElement('span');
    name.className = 'attachment-name';
    name.textContent = att.name || 'Attachment';
    name.title = att.name || 'Attachment';
    const size = document.createElement('span');
    size.className = 'attachment-size';
    size.textContent = `${attachmentLabel(att)} · ${formatBytes(att.size)}`;
    if (att.truncated) {
      size.title = att.kind === 'image'
        ? `Only the first ${att.renderedPages || attachmentImageList(att).length} page images of this PDF will be sent.`
        : 'Only the first part of this PDF’s text will be sent.';
    }
    meta.append(name, size);
    chip.appendChild(meta);

    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'att-remove';
    remove.dataset.removeAttachment = att.id;
    remove.setAttribute('aria-label', `Remove ${att.name || 'attachment'}`);
    remove.title = `Remove ${att.name || 'attachment'}`;
    remove.innerHTML = ICONS.x;
    chip.appendChild(remove);
    els.attachmentTray.appendChild(chip);
  }
}

function readAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(reader.error || new Error('Could not read the image.'));
    reader.readAsDataURL(file);
  });
}

function dataUrlToBlob(dataUrl, mime) {
  const comma = dataUrl.indexOf(',');
  const binary = atob(dataUrl.slice(comma + 1));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}

async function optimizeImageDataUrl(dataUrl, mime, size) {
  let outUrl = dataUrl;
  let outMime = mime;
  let outSize = size;
  if (size > 1.5 * 1024 * 1024) {
    try {
      const bitmap = await createImageBitmap(dataUrlToBlob(dataUrl, mime));
      const maxDimension = 2048;
      const scale = Math.min(1, maxDimension / Math.max(bitmap.width, bitmap.height));
      if (scale < 1) {
        const width = Math.max(1, Math.round(bitmap.width * scale));
        const height = Math.max(1, Math.round(bitmap.height * scale));
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const context = canvas.getContext('2d');
        context.imageSmoothingEnabled = true;
        context.imageSmoothingQuality = 'high';
        context.drawImage(bitmap, 0, 0, width, height);
        let resized = canvas.toDataURL('image/webp', 0.88);
        let resizedMime = 'image/webp';
        if (!resized.startsWith('data:image/webp')) {
          resized = canvas.toDataURL('image/jpeg', 0.9);
          resizedMime = 'image/jpeg';
        }
        if (resized.length < outUrl.length) {
          outUrl = resized;
          outMime = resizedMime;
          outSize = Math.round(resized.length * 0.75);
        }
      }
      if (bitmap.close) bitmap.close();
    } catch {
      // Keep the original image if the browser cannot resize it.
    }
  }
  return { dataUrl: outUrl, mime: outMime, size: outSize };
}

async function prepareImage(file) {
  const type = (file.type || '').toLowerCase();
  const fallbackExt = type === 'image/jpeg' ? 'jpg' : (type.split('/')[1] || 'png').replace(/[^a-z0-9]/g, '');
  const name = file.name || `pasted-image.${fallbackExt || 'png'}`;
  if (!IMAGE_TYPES.has(type)) throw new Error(`${name}: use PNG, JPEG, WebP, or GIF images.`);
  if (file.size > MAX_IMAGE_BYTES) throw new Error(`${name} is larger than 8 MB.`);
  const rawDataUrl = await readAsDataUrl(file);
  const optimized = await optimizeImageDataUrl(rawDataUrl, type, file.size);
  return {
    id: uid('att'),
    kind: 'image',
    name,
    mime: optimized.mime,
    size: optimized.size,
    dataUrl: optimized.dataUrl,
  };
}

async function prepareToolAttachments(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw.slice(0, 12)) {
    if (!item || typeof item !== 'object' || item.kind !== 'image') continue;
    const name = typeof item.name === 'string' && item.name.trim() ? item.name.slice(0, 200) : 'attachment';
    if (item.format === 'pdf' || Array.isArray(item.images)) {
      const rawImages = Array.isArray(item.images) ? item.images : [];
      const images = [];
      for (let i = 0; i < Math.min(rawImages.length, 20); i += 1) {
        const image = rawImages[i];
        if (!image || typeof image !== 'object' || !isSafeImageDataUrl(image.dataUrl)) continue;
        images.push({
          page: Math.max(1, Number(image.page) || i + 1),
          mime: imageMimeFromDataUrl(image.dataUrl),
          dataUrl: image.dataUrl,
        });
      }
      if (!images.length) continue;
      const pages = Math.max(images.length, Number(item.pages) || images.length);
      out.push({
        id: uid('att'),
        kind: 'image',
        format: 'pdf',
        name,
        mime: 'application/pdf',
        size: Number(item.size) || 0,
        pages,
        renderedPages: images.length,
        truncated: item.truncated === true || images.length < pages,
        images,
      });
    } else if (isSafeImageDataUrl(item.dataUrl)) {
      const rawMime = imageMimeFromDataUrl(item.dataUrl);
      if (!rawMime) continue;
      const rawSize = Number(item.size) || Math.round(item.dataUrl.length * 0.75);
      const optimized = await optimizeImageDataUrl(item.dataUrl, rawMime, rawSize);
      out.push({
        id: uid('att'),
        kind: 'image',
        name,
        mime: optimized.mime,
        size: optimized.size,
        dataUrl: optimized.dataUrl,
      });
    }
  }
  return out;
}

function isPdfFile(file) {
  const type = (file.type || '').toLowerCase();
  if (type === 'application/pdf') return true;
  if (type && type !== 'application/octet-stream') return false;
  return (file.name || '').toLowerCase().endsWith('.pdf');
}

function fileExtension(name) {
  const base = String(name || '').split(/[\\/]/).pop();
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot).toLowerCase() : '';
}

function isExtensionlessFile(file) {
  const base = String(file.name || '').split(/[\\/]/).pop();
  const dot = base.indexOf('.');
  return dot === -1 || (dot === 0 && base.indexOf('.', 1) === -1);
}

function isTextFile(file) {
  const type = (file.type || '').toLowerCase();
  const name = (file.name || '').toLowerCase();
  if (IMAGE_TYPES.has(type) || type.startsWith('image/') || type === 'application/pdf' || name.endsWith('.pdf')) return false;
  if (type.startsWith('text/') || TEXT_TYPES.has(type)) return true;
  if (name === 'dockerfile' || name === 'makefile' || name === '.gitignore' || name === '.env') return true;
  return TEXT_EXTENSIONS.has(fileExtension(name).slice(1));
}

function unsupportedAttachmentMessage(file) {
  const name = file.name || 'That file';
  const type = (file.type || '').toLowerCase();
  const ext = fileExtension(name);
  let kind = 'That file type is not supported.';
  if (ext) kind = `${ext} files are not supported.`;
  else if (type.startsWith('video/')) kind = 'Video files are not supported.';
  else if (type.startsWith('audio/')) kind = 'Audio files are not supported.';
  else if (type.startsWith('image/')) kind = 'That image format is not supported.';
  return `${name}: ${kind} Attach PNG, JPEG, WebP, or GIF images, PDFs, or readable UTF-8 text files.`;
}

function isReadableText(text) {
  return typeof text === 'string'
    && Boolean(text.trim())
    && !/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(text);
}

async function prepareText(file) {
  const name = file.name || 'file.txt';
  if (file.size > MAX_TEXT_BYTES) throw new Error(`${name} is too large (text files are limited to 256 KB).`);
  let buffer;
  try {
    buffer = await file.arrayBuffer();
  } catch {
    throw new Error(`${name}: could not read that file.`);
  }
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch {
    throw new Error(`${name} is not readable as UTF-8 text.`);
  }
  if (!text.trim()) throw new Error(`${name} is empty.`);
  if (!isReadableText(text)) throw new Error(`${name} is not readable as UTF-8 text.`);
  const type = (file.type || '').toLowerCase();
  const mime = type.startsWith('text/') || TEXT_TYPES.has(type) ? type : 'text/plain';
  return { id: uid('att'), kind: 'text', name, mime, size: file.size, text };
}

async function preparePdf(file) {
  const name = file.name || 'document.pdf';
  if (!bridge || typeof bridge.extractPdf !== 'function') throw new Error(`${name}: PDF attachments need the desktop app.`);
  if (file.size > MAX_PDF_BYTES) throw new Error(`${name} is too large (PDFs are limited to 25 MB).`);
  let result;
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    result = await bridge.extractPdf(bytes);
  } catch {
    throw new Error(`${name}: could not read that PDF.`);
  }
  if (!result || !result.ok) {
    throw new Error(`${name}: ${(result && result.message) || 'could not read that PDF.'}`);
  }
  if (result.kind === 'images' || Array.isArray(result.images)) {
    const rawImages = Array.isArray(result.images) ? result.images : [];
    const images = [];
    for (let i = 0; i < Math.min(rawImages.length, 20); i += 1) {
      const image = rawImages[i];
      if (!image || typeof image !== 'object' || !isSafeImageDataUrl(image.dataUrl)) continue;
      images.push({
        page: Math.max(1, Number(image.page) || i + 1),
        mime: imageMimeFromDataUrl(image.dataUrl),
        dataUrl: image.dataUrl,
      });
    }
    if (!images.length) throw new Error(`${name}: could not render this scanned PDF.`);
    const pages = Math.max(images.length, Number(result.pages) || images.length);
    return {
      id: uid('att'),
      kind: 'image',
      format: 'pdf',
      name,
      mime: 'application/pdf',
      size: file.size,
      pages,
      renderedPages: images.length,
      truncated: Boolean(result.truncated) || images.length < pages,
      images,
    };
  }
  const text = String(result.text || '').trim();
  if (!text) throw new Error(`${name}: no selectable text was found in this PDF.`);
  return {
    id: uid('att'),
    kind: 'text',
    format: 'pdf',
    name,
    mime: 'application/pdf',
    size: file.size,
    pages: Math.max(1, Number(result.pages) || 1),
    extractedPages: Number(result.extractedPages) || 0,
    truncated: Boolean(result.truncated),
    text,
  };
}

function clipboardFilesFromData(clipboardData) {
  if (!clipboardData) return [];
  const direct = Array.from(clipboardData.files || []).filter((file) => file && file.size > 0);
  if (direct.length) return direct;
  const files = [];
  for (const item of Array.from(clipboardData.items || [])) {
    if (!item || item.kind !== 'file') continue;
    const file = item.getAsFile && item.getAsFile();
    if (file && file.size > 0) files.push(file);
  }
  return files;
}

function clipboardImageFileFromDataUrl(image) {
  if (!image || typeof image.dataUrl !== 'string' || !isSafeImageDataUrl(image.dataUrl)) return null;
  const mime = imageMimeFromDataUrl(image.dataUrl) || (typeof image.mime === 'string' ? image.mime : 'image/png');
  const ext = mime === 'image/jpeg' ? 'jpg' : (mime.split('/')[1] || 'png').replace(/[^a-z0-9]/g, '');
  const name = typeof image.name === 'string' && image.name.trim()
    ? image.name.trim().slice(0, 200)
    : `pasted-image.${ext || 'png'}`;
  return new File([dataUrlToBlob(image.dataUrl, mime)], name, { type: mime });
}

async function clipboardImageFilesFromBridge() {
  if (!bridge || typeof bridge.readClipboardImage !== 'function') return [];
  let result = null;
  try {
    result = await withTimeout(bridge.readClipboardImage(), 5000, null);
  } catch {
    result = null;
  }
  if (!result || !result.ok || !result.image) return [];
  const file = clipboardImageFileFromDataUrl(result.image);
  return file ? [file] : [];
}

async function clipboardImageFilesFromWeb() {
  if (!navigator.clipboard || typeof navigator.clipboard.read !== 'function') return [];
  const files = [];
  try {
    const items = await navigator.clipboard.read();
    for (const item of items || []) {
      const type = (item.types || []).find((t) => IMAGE_TYPES.has(t));
      if (!type) continue;
      const blob = await item.getType(type);
      const ext = type === 'image/jpeg' ? 'jpg' : (type.split('/')[1] || 'png').replace(/[^a-z0-9]/g, '');
      files.push(new File([blob], `pasted-image.${ext || 'png'}`, { type }));
      break;
    }
  } catch {
    return [];
  }
  return files;
}

async function pasteImageFromClipboard() {
  if (isReadOnlyChat()) {
    toast('Scheduled sessions are read-only.', 'error');
    return;
  }
  if (activeStream()) {
    toast('Stop the current response before attaching files.', 'error');
    return;
  }
  let files = await clipboardImageFilesFromBridge();
  if (!files.length && !(bridge && typeof bridge.readClipboardImage === 'function')) {
    files = await clipboardImageFilesFromWeb();
  }
  if (!files.length) {
    toast('No image found on the clipboard.');
    return;
  }
  await handleFiles(files);
}

async function handleFiles(fileList) {
  if (isReadOnlyChat()) {
    toast('Scheduled sessions are read-only.', 'error');
    return;
  }
  if (activeStream()) {
    toast('Stop the current response before attaching files.', 'error');
    return;
  }
  const files = Array.from(fileList || []);
  if (!files.length) return;
  let added = 0;
  for (const file of files) {
    if (state.pendingAttachments.length >= MAX_ATTACHMENTS) {
      toast(`You can attach up to ${MAX_ATTACHMENTS} files per message.`, 'error');
      break;
    }
    try {
      let prepared;
      const type = (file.type || '').toLowerCase();
      if (IMAGE_TYPES.has(type)) {
        prepared = await prepareImage(file);
      } else if (isPdfFile(file)) {
        prepared = await preparePdf(file);
      } else if (isTextFile(file)) {
        prepared = await prepareText(file);
      } else if (isExtensionlessFile(file) && !type.startsWith('video/') && !type.startsWith('audio/') && !type.startsWith('image/')) {
        // Extensionless files are accepted when they decode as readable
        // UTF-8 text; images/PDFs were handled above.
        prepared = await prepareText(file);
      } else {
        throw new Error(unsupportedAttachmentMessage(file));
      }
      if (state.pendingAttachments.length >= MAX_ATTACHMENTS) {
        toast(`You can attach up to ${MAX_ATTACHMENTS} files per message.`, 'error');
        break;
      }
      state.pendingAttachments.push(prepared);
      added += 1;
    } catch (error) {
      toast(error && error.message ? error.message : 'Could not attach that file.', 'error');
    }
  }
  if (added) {
    renderTray();
    updateComposerState();
  }
}

