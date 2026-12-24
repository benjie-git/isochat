'use strict';

const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const crypto = require('node:crypto');

const MAX_READ_BYTES = 2 * 1024 * 1024;
const MAX_TEXT_BYTES = 5 * 1024 * 1024;
const MAX_ATTACH_BYTES = 25 * 1024 * 1024;
const MAX_DOWNLOAD_BYTES = 500 * 1024 * 1024;
const MAX_WRITE_BYTES = 2 * 1024 * 1024;
const MAX_EDIT_BYTES = 50 * 1024 * 1024;
const MAX_PATCH_EDITS = 100;
const MAX_SEARCH_FILE_BYTES = 1 * 1024 * 1024;
const MAX_SEARCH_FILES = 2000;
const MAX_SEARCH_BYTES = 40 * 1024 * 1024;
const MAX_SEARCH_RESULTS = 200;
const MAX_LIST_ENTRIES = 500;
const DEFAULT_READ_LIMIT = 2000;
const MAX_READ_LIMIT = 5000;
const SKIP_DIRS = new Set(['.git']);

class WorkspaceError extends Error {
  constructor(message, code = 'workspace_error') {
    super(message);
    this.name = 'WorkspaceError';
    this.code = code;
  }
}

function isInside(root, target) {
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
}

function toPosixRel(root, target) {
  return path.relative(root, target).split(path.sep).join('/');
}

function resolveWorkspaceInput(value, { home, defaultRoot }) {
  let raw = String(value || '').trim();
  if (!raw) raw = defaultRoot;
  else if (raw === '~') raw = home;
  else if (raw.startsWith('~/')) raw = path.join(home, raw.slice(2));
  if (!path.isAbsolute(raw)) {
    throw new WorkspaceError('Enter an absolute folder path, such as ~/Documents/isochat.', 'invalid_path');
  }
  const resolved = path.resolve(raw);
  const homeResolved = path.resolve(home);
  if (resolved === path.parse(resolved).root) {
    throw new WorkspaceError('The workspace cannot be the filesystem root.', 'invalid_path');
  }
  if (resolved === homeResolved) {
    throw new WorkspaceError('Choose a folder inside your home directory, not the entire home folder.', 'invalid_path');
  }
  if (isInside(resolved, homeResolved)) {
    throw new WorkspaceError(
      'Choose a folder inside your home directory, not a parent folder that contains it.',
      'invalid_path',
    );
  }
  return resolved;
}

function workspaceAccessWarning(target, { home }) {
  const resolved = path.resolve(target);
  const homeResolved = path.resolve(home);
  if (!isInside(homeResolved, resolved)) {
    return 'This folder is outside your home directory. Make sure it contains only files you want the model to access.';
  }
  const parts = path.relative(homeResolved, resolved).split(path.sep).filter(Boolean);
  if (parts.length <= 1) {
    return 'This is a top-level folder in your home directory and may contain unrelated files. For tighter isolation, choose a subfolder such as ~/Documents/isochat.';
  }
  return '';
}

// Expand and validate a user-entered workspace path, then inspect the nearest
// existing ancestor through realpath so a symlink to the filesystem root,
// home directory, or an ancestor of home cannot slip past the checks.
async function inspectWorkspaceInput(value, { home, defaultRoot }) {
  let homeResolved = path.resolve(home);
  try {
    homeResolved = await fsp.realpath(homeResolved);
  } catch {
    // Keep the lexical home path if it cannot be resolved.
  }
  const lexical = resolveWorkspaceInput(value, { home: homeResolved, defaultRoot });

  let probe = lexical;
  let real = lexical;
  for (;;) {
    try {
      const realProbe = await fsp.realpath(probe);
      real = probe === lexical ? realProbe : path.join(realProbe, path.relative(probe, lexical));
      break;
    } catch (error) {
      if (error && error.code === 'ELOOP') {
        throw new WorkspaceError('Path contains a symbolic link loop.', 'invalid_path');
      }
      if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) {
        const parent = path.dirname(probe);
        if (parent === probe) break;
        probe = parent;
        continue;
      }
      throw error;
    }
  }

  const canonical = resolveWorkspaceInput(real, { home: homeResolved, defaultRoot });
  try {
    const stat = await fsp.stat(canonical);
    if (!stat.isDirectory()) {
      throw new WorkspaceError('The workspace path is not a folder.', 'invalid_path');
    }
  } catch (error) {
    if (!error || error.code !== 'ENOENT') throw error;
  }

  let warning = workspaceAccessWarning(canonical, { home: homeResolved });
  if (canonical !== lexical) {
    const note = `This path resolves to ${canonical}.`;
    warning = warning ? `${note} ${warning}` : `${note} Make sure that location is intended.`;
  }
  return { workspace: canonical, lexical, warning };
}

function decodeUtf8(buffer, label) {
  if (buffer.includes(0)) {
    throw new WorkspaceError(`${label} looks like a binary file (contains NUL bytes).`, 'binary_file');
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch {
    throw new WorkspaceError(`${label} is not valid UTF-8 text.`, 'binary_file');
  }
}

// Stream a large UTF-8 file from an already-open handle so reading a line range
// does not load the whole file into memory. Only complete requested lines are
// retained, with a hard cap on their combined UTF-8 byte size.
async function readLineChunkFromHandle(handle, label, { start, count, maxBytes }) {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, Math.max(4096, maxBytes)));
  let lineNumber = 0;
  let currentLine = '';
  let currentLineBytes = 0;
  let pendingChars = false;
  let selected = [];
  let selectedBytes = 0;
  let stopped = false;
  let capped = false;
  let hasMoreLines = false;
  let reachedEOF = false;

  const completeLine = (terminated) => {
    if (selected.length >= count) {
      hasMoreLines = true;
      stopped = true;
      return;
    }
    lineNumber += 1;
    if (lineNumber >= start && selected.length < count) {
      let line = currentLine;
      let bytes = currentLineBytes;
      if (terminated && line.endsWith('\r')) {
        line = line.slice(0, -1);
        bytes -= 1;
      }
      selected.push(line);
      selectedBytes += bytes;
    }
    currentLine = '';
    currentLineBytes = 0;
    pendingChars = false;
  };

  const appendSegment = (segment) => {
    if (stopped || !segment) return;
    if (selected.length >= count) {
      hasMoreLines = true;
      stopped = true;
      return;
    }
    pendingChars = true;
    if (lineNumber + 1 < start) return;
    const segmentBytes = Buffer.byteLength(segment);
    if (selectedBytes + currentLineBytes + segmentBytes > maxBytes) {
      if (selected.length === 0) {
        throw new WorkspaceError(
          `Line ${lineNumber + 1} of ${label} is too large to read (limit ${maxBytes} bytes). Use search_files to locate relevant text.`,
          'file_too_large',
        );
      }
      capped = true;
      stopped = true;
      return;
    }
    currentLine += segment;
    currentLineBytes += segmentBytes;
  };

  const processText = (text) => {
    let pos = 0;
    while (pos < text.length && !stopped) {
      const newline = text.indexOf('\n', pos);
      if (newline === -1) {
        appendSegment(text.slice(pos));
        break;
      }
      appendSegment(text.slice(pos, newline));
      if (stopped) break;
      completeLine(true);
      pos = newline + 1;
    }
  };

  while (!stopped) {
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
    if (!bytesRead) {
      reachedEOF = true;
      break;
    }
    const slice = buffer.subarray(0, bytesRead);
    if (slice.includes(0)) {
      throw new WorkspaceError(`${label} looks like a binary file (contains NUL bytes).`, 'binary_file');
    }
    let text;
    try {
      text = decoder.decode(slice, { stream: true });
    } catch {
      throw new WorkspaceError(`${label} is not valid UTF-8 text.`, 'binary_file');
    }
    processText(text);
  }

  if (!stopped && reachedEOF) {
    let tail;
    try {
      tail = decoder.decode();
    } catch {
      throw new WorkspaceError(`${label} is not valid UTF-8 text.`, 'binary_file');
    }
    if (tail) processText(tail);
    if (!stopped && pendingChars) completeLine(false);
  }

  if (!selected.length) {
    if (!lineNumber) return `${label}: (empty file)`;
    return `${label} has ${lineNumber} lines; offset ${start} is past the end of the file.`;
  }

  const end = start + selected.length - 1;
  const width = String(end).length;
  const out = selected.map((line, index) => `${String(start + index).padStart(width, ' ')}\t${line}`);
  if (hasMoreLines || capped || !reachedEOF) {
    out.push(
      capped
        ? `[Showing lines ${start}-${end}. Chunk size limit reached (${maxBytes} bytes). Use offset=${end + 1} to read more.]`
        : `[Showing lines ${start}-${end}. Use offset=${end + 1} to read more.]`,
    );
  }
  return out.join('\n');
}

function countNewlines(text) {
  let count = 0;
  for (let index = text.indexOf('\n'); index !== -1; index = text.indexOf('\n', index + 1)) count += 1;
  return count;
}

function createLfNormalizer(onText) {
  let crCarry = '';
  let usesCrlf = false;
  return {
    push(text) {
      if (!text) return;
      let combined = crCarry + text;
      crCarry = '';
      if (combined.endsWith('\r')) {
        crCarry = '\r';
        combined = combined.slice(0, -1);
      }
      if (combined.includes('\r\n')) usesCrlf = true;
      if (combined) onText(combined.replace(/\r\n/g, '\n'));
    },
    flush() {
      if (crCarry) {
        const out = crCarry;
        crCarry = '';
        onText(out);
      }
    },
    get usesCrlf() {
      return usesCrlf;
    },
  };
}

async function streamUtf8Handle(handle, label, onText) {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const buffer = Buffer.allocUnsafe(64 * 1024);
  let position = 0;
  for (;;) {
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
    if (!bytesRead) break;
    position += bytesRead;
    const slice = buffer.subarray(0, bytesRead);
    if (slice.includes(0)) {
      throw new WorkspaceError(`${label} looks like a binary file (contains NUL bytes).`, 'binary_file');
    }
    let text;
    try {
      text = decoder.decode(slice, { stream: true });
    } catch {
      throw new WorkspaceError(`${label} is not valid UTF-8 text.`, 'binary_file');
    }
    await onText(text);
  }
  let tail;
  try {
    tail = decoder.decode();
  } catch {
    throw new WorkspaceError(`${label} is not valid UTF-8 text.`, 'binary_file');
  }
  await onText(tail);
}

async function scanLargeFileMatches(handle, rel, oldNorm) {
  const matchLines = [];
  let matchCount = 0;
  let pending = '';
  let pendingStartLine = 1;
  const normalizer = createLfNormalizer((text) => {
    pending += text;
    let cursor = 0;
    for (;;) {
      const index = pending.indexOf(oldNorm, cursor);
      if (index === -1) break;
      matchCount += 1;
      if (matchLines.length < 5) {
        matchLines.push(pendingStartLine + countNewlines(pending.slice(0, index)));
      }
      cursor = index + oldNorm.length;
    }
    const keep = Math.max(oldNorm.length - 1, 0);
    const drop = Math.max(cursor, pending.length - keep);
    if (drop > 0) {
      pendingStartLine += countNewlines(pending.slice(0, drop));
      pending = pending.slice(drop);
    }
  });
  await streamUtf8Handle(handle, rel, (text) => normalizer.push(text));
  normalizer.flush();
  return { usesCrlf: normalizer.usesCrlf, matchCount, matchLines };
}

async function streamReplaceLargeFile(handle, rel, { oldNorm, newNorm, replaceAll, usesCrlf, writeText, maxBytes }) {
  let pending = '';
  let pendingChunks = [];
  let replaced = 0;
  let totalBytes = 0;

  const emit = async (text) => {
    if (!text) return;
    const out = usesCrlf ? text.replace(/\n/g, '\r\n') : text;
    const bytes = Buffer.byteLength(out, 'utf8');
    totalBytes += bytes;
    if (totalBytes > maxBytes) {
      throw new WorkspaceError(`The edited file would exceed the size limit (${maxBytes} bytes).`, 'file_too_large');
    }
    await writeText(out);
  };

  const flushChunks = async () => {
    if (!pendingChunks.length) return;
    const chunks = pendingChunks;
    pendingChunks = [];
    for (const chunk of chunks) await emit(chunk);
  };

  const normalizer = createLfNormalizer((text) => {
    pending += text;
    let cursor = 0;
    let out = '';
    for (;;) {
      const index = pending.indexOf(oldNorm, cursor);
      if (index === -1) break;
      if (!replaceAll && replaced > 0) {
        throw new WorkspaceError(
          `old_string matches multiple locations in ${rel}. Include more surrounding text or set replace_all to true.`,
          'ambiguous_match',
        );
      }
      out += pending.slice(cursor, index) + newNorm;
      replaced += 1;
      cursor = index + oldNorm.length;
    }
    const keep = Math.max(oldNorm.length - 1, 0);
    const safeEnd = Math.max(cursor, pending.length - keep);
    if (safeEnd > cursor) out += pending.slice(cursor, safeEnd);
    if (out) pendingChunks.push(out);
    pending = pending.slice(safeEnd);
  });

  await streamUtf8Handle(handle, rel, async (text) => {
    normalizer.push(text);
    await flushChunks();
  });
  normalizer.flush();
  await flushChunks();
  if (pending) await emit(pending);
  return replaced;
}

function normalizeRelative(input, { allowRoot = false } = {}) {
  if (typeof input !== 'string') {
    throw new WorkspaceError('Path must be a string.', 'invalid_arguments');
  }
  if (input.includes('\0')) {
    throw new WorkspaceError('Path contains an invalid character.', 'invalid_path');
  }
  const trimmed = input.trim();
  if (!trimmed) {
    if (allowRoot) return '.';
    throw new WorkspaceError('Path is required.', 'invalid_arguments');
  }
  if (trimmed.includes('\\')) {
    throw new WorkspaceError('Use forward-slash paths relative to the workspace root.', 'invalid_path');
  }
  if (trimmed.startsWith('/') || /^[a-zA-Z]:/.test(trimmed)) {
    throw new WorkspaceError('Paths must be relative to the workspace root (absolute paths are not allowed).', 'outside_workspace');
  }
  const normalized = path.posix.normalize(trimmed);
  if (normalized === '..' || normalized.startsWith('../')) {
    throw new WorkspaceError('Path escapes the workspace root.', 'outside_workspace');
  }
  if (!allowRoot && (normalized === '.' || normalized === '')) {
    throw new WorkspaceError('Specify a file path relative to the workspace root.', 'invalid_path');
  }
  return normalized || '.';
}

function globToRegExp(glob) {
  let out = '';
  for (let i = 0; i < glob.length; i += 1) {
    const ch = glob[i];
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        out += '.*';
        i += 1;
        if (glob[i + 1] === '/') i += 1;
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else {
      out += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${out}$`);
}

function makeGlobMatcher(include) {
  if (!include || typeof include !== 'string' || !include.trim()) return null;
  const glob = include.trim().replace(/^\.\//, '');
  const re = globToRegExp(glob);
  const hasSlash = glob.includes('/');
  return (relPath) => {
    if (hasSlash) return re.test(relPath);
    const base = relPath.includes('/') ? relPath.slice(relPath.lastIndexOf('/') + 1) : relPath;
    return re.test(base);
  };
}

class Workspace {
  constructor(root) {
    if (!root || typeof root !== 'string') throw new Error('Workspace root is required.');
    this.root = path.resolve(root);
    this.realRoot = null;
  }

  async init() {
    if (this.realRoot) return this.realRoot;
    await fsp.mkdir(this.root, { recursive: true });
    this.realRoot = await fsp.realpath(this.root);
    return this.realRoot;
  }

  async _ensureInitialized() {
    if (!this.realRoot) await this.init();
    return this.realRoot;
  }

  // Resolve a path that must already exist. Returns the canonical path after
  // verifying that neither the path nor a symlink along it escapes the root.
  async resolveExisting(input, { allowRoot = false } = {}) {
    const root = await this._ensureInitialized();
    const rel = normalizeRelative(input, { allowRoot });
    const candidate = path.resolve(root, rel);
    if (!isInside(root, candidate)) {
      throw new WorkspaceError('Path escapes the workspace root.', 'outside_workspace');
    }
    let real;
    try {
      real = await fsp.realpath(candidate);
    } catch (error) {
      if (error && error.code === 'ELOOP') {
        throw new WorkspaceError('Path contains a symbolic link loop.', 'outside_workspace');
      }
      if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) {
        throw new WorkspaceError(`File not found: ${rel}`, 'not_found');
      }
      throw error;
    }
    if (!isInside(root, real)) {
      throw new WorkspaceError('Path resolves outside the workspace root (symlink blocked).', 'outside_workspace');
    }
    if (!allowRoot && real === root) {
      throw new WorkspaceError('Specify a file path relative to the workspace root.', 'invalid_path');
    }
    return { rel: rel === '.' ? '' : rel, abs: real };
  }

  // Resolve a path that may not exist yet. Existing symlinks at the target are
  // rejected; ancestors are canonicalized and must stay inside the root.
  async resolveForWrite(input) {
    const root = await this._ensureInitialized();
    const rel = normalizeRelative(input);
    const candidate = path.resolve(root, rel);
    if (!isInside(root, candidate)) {
      throw new WorkspaceError('Path escapes the workspace root.', 'outside_workspace');
    }

    let probe = candidate;
    for (;;) {
      let stat = null;
      try {
        stat = await fsp.lstat(probe);
      } catch (error) {
        if (error && error.code === 'ENOENT') {
          const parent = path.dirname(probe);
          if (parent === probe) throw new WorkspaceError('Invalid path.', 'invalid_path');
          probe = parent;
          continue;
        }
        if (error && error.code === 'ENOTDIR') {
          throw new WorkspaceError('A parent path component is not a directory.', 'invalid_path');
        }
        throw error;
      }

      if (probe === candidate) {
        if (stat.isSymbolicLink()) {
          throw new WorkspaceError('Refusing to write through a symbolic link.', 'outside_workspace');
        }
        if (stat.isDirectory()) {
          throw new WorkspaceError(`${rel} is a directory, not a file.`, 'is_directory');
        }
        const real = await fsp.realpath(candidate);
        if (!isInside(root, real)) {
          throw new WorkspaceError('Path resolves outside the workspace root (symlink blocked).', 'outside_workspace');
        }
        return { rel, abs: real, exists: true };
      }

      // Nearest existing ancestor of a new file.
      let realParent;
      try {
        realParent = await fsp.realpath(probe);
      } catch (error) {
        if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR' || error.code === 'ELOOP')) {
          throw new WorkspaceError('Parent path contains a broken or looping symbolic link.', 'outside_workspace');
        }
        throw error;
      }
      if (!isInside(root, realParent)) {
        throw new WorkspaceError('Parent directory resolves outside the workspace root (symlink blocked).', 'outside_workspace');
      }
      const parentStat = await fsp.stat(realParent);
      if (!parentStat.isDirectory()) {
        throw new WorkspaceError('A parent path component is not a directory.', 'invalid_path');
      }
      const tail = path.relative(probe, candidate);
      const abs = path.join(realParent, tail);
      if (!isInside(root, abs)) {
        throw new WorkspaceError('Path escapes the workspace root.', 'outside_workspace');
      }
      return { rel, abs, exists: false };
    }
  }

  async _prepareTarget(abs) {
    const root = await this._ensureInitialized();
    const dir = path.dirname(abs);
    await fsp.mkdir(dir, { recursive: true });
    const realDir = await fsp.realpath(dir);
    if (!isInside(root, realDir)) {
      throw new WorkspaceError('Target directory resolves outside the workspace root.', 'outside_workspace');
    }
    return {
      target: path.join(realDir, path.basename(abs)),
      tmp: path.join(realDir, `.isochat-${process.pid}-${crypto.randomBytes(8).toString('hex')}.tmp`),
    };
  }

  async _atomicWrite(abs, data) {
    const { target, tmp } = await this._prepareTarget(abs);
    let handle = null;
    try {
      handle = await fsp.open(tmp, 'wx', 0o644);
      await handle.writeFile(data, typeof data === 'string' ? 'utf8' : undefined);
      await handle.close();
      handle = null;
      await fsp.rename(tmp, target);
    } catch (error) {
      if (handle) {
        try {
          await handle.close();
        } catch {
          // Ignore close failure while cleaning up.
        }
      }
      try {
        await fsp.rm(tmp, { force: true });
      } catch {
        // Ignore cleanup failure.
      }
      throw error;
    }
  }

  async _atomicWriteStream(abs, producer) {
    const { target, tmp } = await this._prepareTarget(abs);
    let handle = null;
    try {
      handle = await fsp.open(tmp, 'wx', 0o644);
      const writeText = async (text) => {
        const buf = Buffer.from(text, 'utf8');
        let offset = 0;
        while (offset < buf.length) {
          const { bytesWritten } = await handle.write(buf, offset, buf.length - offset);
          if (!bytesWritten) throw new Error('Could not write edited file.');
          offset += bytesWritten;
        }
      };
      await producer(writeText);
      await handle.close();
      handle = null;
      await fsp.rename(tmp, target);
    } catch (error) {
      if (handle) {
        try {
          await handle.close();
        } catch {
          // Ignore close failure while cleaning up.
        }
      }
      try {
        await fsp.rm(tmp, { force: true });
      } catch {
        // Ignore cleanup failure.
      }
      throw error;
    }
  }

  async listFiles({ path: relPath = '', depth = 2 } = {}) {
    const root = await this._ensureInitialized();
    const { rel, abs } = await this.resolveExisting(relPath === '' ? '' : relPath, { allowRoot: true });
    const stat = await fsp.stat(abs);
    if (!stat.isDirectory()) {
      throw new WorkspaceError(`${rel || relPath} is not a directory.`, 'not_directory');
    }
    let maxDepth = Number.isInteger(depth) ? depth : Number.parseInt(depth, 10);
    if (!Number.isFinite(maxDepth)) maxDepth = 2;
    maxDepth = Math.min(Math.max(maxDepth, 1), 6);

    const lines = [];
    let count = 0;
    let truncated = false;

    const walk = async (dirAbs, dirRel, level) => {
      let entries;
      try {
        entries = await fsp.readdir(dirAbs, { withFileTypes: true });
      } catch (error) {
        if (error && (error.code === 'EACCES' || error.code === 'EPERM')) {
          lines.push(`${'  '.repeat(level)}[unreadable]`);
          return;
        }
        throw error;
      }
      entries.sort((a, b) => {
        if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
      for (const entry of entries) {
        if (truncated) return;
        if (entry.isDirectory() && SKIP_DIRS.has(entry.name)) continue;
        if (entry.name === '.DS_Store') continue;
        count += 1;
        if (count > MAX_LIST_ENTRIES) {
          truncated = true;
          return;
        }
        const indent = '  '.repeat(level);
        const childRel = dirRel ? `${dirRel}/${entry.name}` : entry.name;
        if (entry.isSymbolicLink()) {
          lines.push(`${indent}${entry.name} -> [symlink, not followed]`);
        } else if (entry.isDirectory()) {
          lines.push(`${indent}${entry.name}/`);
          if (level + 1 < maxDepth) await walk(path.join(dirAbs, entry.name), childRel, level + 1);
        } else {
          let size = '';
          try {
            const st = await fsp.lstat(path.join(dirAbs, entry.name));
            size = ` (${st.size} bytes)`;
          } catch {
            size = '';
          }
          lines.push(`${indent}${entry.name}${size}`);
        }
      }
    };

    await walk(abs, rel, 0);
    if (!lines.length) return '(empty directory)';
    let out = lines.join('\n');
    if (truncated) out += `\n[Truncated after ${MAX_LIST_ENTRIES} entries. List a subdirectory with a smaller depth.]`;
    return out;
  }

  async readFile({ path: relPath, offset = 1, limit = DEFAULT_READ_LIMIT } = {}) {
    const { rel, abs } = await this.resolveExisting(relPath);
    const stat = await fsp.stat(abs);
    if (stat.isDirectory()) {
      throw new WorkspaceError(`${rel} is a directory. Use list_files to list it.`, 'is_directory');
    }
    if (stat.nlink > 1) {
      throw new WorkspaceError(`${rel} is a hard-linked file; hard links are not allowed in the workspace.`, 'outside_workspace');
    }

    let start = Number(offset);
    if (!Number.isFinite(start)) start = 1;
    start = Math.max(1, Math.trunc(start));
    let count = Number(limit);
    if (!Number.isFinite(count)) count = DEFAULT_READ_LIMIT;
    count = Math.min(Math.max(Math.trunc(count), 1), MAX_READ_LIMIT);

    let result;
    try {
      const handle = await fsp.open(abs, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      try {
        const openStat = await handle.stat();
        if (!openStat.isFile()) {
          throw new WorkspaceError(`${rel} is not a regular file.`, 'invalid_path');
        }
        if (openStat.nlink > 1) {
          throw new WorkspaceError(`${rel} is a hard-linked file; hard links are not allowed in the workspace.`, 'outside_workspace');
        }
        if (openStat.size > MAX_READ_BYTES) {
          result = await readLineChunkFromHandle(handle, rel, { start, count, maxBytes: MAX_READ_BYTES });
        } else {
          const buf = await handle.readFile();
          const text = decodeUtf8(buf, rel);
          const lines = text.length ? text.split(/\r?\n/) : [];
          if (text.endsWith('\n')) lines.pop();
          const total = lines.length;
          if (!total) {
            result = `${rel}: (empty file)`;
          } else if (start > total) {
            result = `${rel} has ${total} lines; offset ${start} is past the end of the file.`;
          } else {
            const end = Math.min(total, start + count - 1);
            const width = String(end).length;
            const out = [];
            for (let i = start; i <= end; i += 1) {
              out.push(`${String(i).padStart(width, ' ')}\t${lines[i - 1]}`);
            }
            if (end < total) {
              out.push(`[Showing lines ${start}-${end} of ${total}. Use offset=${end + 1} to read more.]`);
            }
            result = out.join('\n');
          }
        }
      } finally {
        await handle.close();
      }
    } catch (error) {
      if (error && error.code === 'ELOOP') {
        throw new WorkspaceError('Refusing to read through a symbolic link.', 'outside_workspace');
      }
      throw error;
    }
    return result;
  }

  // Read a whole UTF-8 text file without line numbers, for analysis tools such
  // as syntax checking. The file must fit in memory, so the size is capped.
  async readTextFile({ path: relPath, maxBytes = MAX_TEXT_BYTES } = {}) {
    const { rel, abs } = await this.resolveExisting(relPath);
    let limit = Number(maxBytes);
    if (!Number.isFinite(limit) || limit <= 0) limit = MAX_TEXT_BYTES;
    limit = Math.min(Math.trunc(limit), MAX_TEXT_BYTES);

    let handle = null;
    try {
      handle = await fsp.open(abs, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      const openStat = await handle.stat();
      if (!openStat.isFile()) {
        if (openStat.isDirectory()) {
          throw new WorkspaceError(`${rel} is a directory, not a file.`, 'is_directory');
        }
        throw new WorkspaceError(`${rel} is not a regular file.`, 'invalid_path');
      }
      if (openStat.nlink > 1) {
        throw new WorkspaceError(`${rel} is a hard-linked file; hard links are not allowed in the workspace.`, 'outside_workspace');
      }
      if (openStat.size > limit) {
        throw new WorkspaceError(`${rel} is too large to check (${openStat.size} bytes; limit ${limit}).`, 'file_too_large');
      }
      const buf = await handle.readFile();
      return { rel, content: decodeUtf8(buf, rel) };
    } catch (error) {
      if (error && error.code === 'ELOOP') {
        throw new WorkspaceError('Refusing to read through a symbolic link.', 'outside_workspace');
      }
      throw error;
    } finally {
      if (handle) await handle.close();
    }
  }

  // Read raw bytes for attachment tools (PDFs and images). This keeps the
  // same sandbox checks as readFile but allows binary content and enforces a
  // dedicated, larger size cap.
  async readBytes({ path: relPath, maxBytes = MAX_ATTACH_BYTES } = {}) {
    const { rel, abs } = await this.resolveExisting(relPath);
    const stat = await fsp.stat(abs);
    if (stat.isDirectory()) {
      throw new WorkspaceError(`${rel} is a directory, not a file.`, 'is_directory');
    }
    if (stat.nlink > 1) {
      throw new WorkspaceError(`${rel} is a hard-linked file; hard links are not allowed in the workspace.`, 'outside_workspace');
    }
    let limit = Number(maxBytes);
    if (!Number.isFinite(limit) || limit <= 0) limit = MAX_ATTACH_BYTES;
    limit = Math.min(Math.trunc(limit), MAX_ATTACH_BYTES);
    if (stat.size > limit) {
      throw new WorkspaceError(`${rel} is too large to attach (${stat.size} bytes; limit ${limit}).`, 'file_too_large');
    }
    let buf;
    try {
      const handle = await fsp.open(abs, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      try {
        const openStat = await handle.stat();
        if (!openStat.isFile()) {
          throw new WorkspaceError(`${rel} is not a regular file.`, 'invalid_path');
        }
        if (openStat.nlink > 1) {
          throw new WorkspaceError(`${rel} is a hard-linked file; hard links are not allowed in the workspace.`, 'outside_workspace');
        }
        if (openStat.size > limit) {
          throw new WorkspaceError(`${rel} is too large to attach (${openStat.size} bytes; limit ${limit}).`, 'file_too_large');
        }
        buf = await handle.readFile();
      } finally {
        await handle.close();
      }
    } catch (error) {
      if (error && error.code === 'ELOOP') {
        throw new WorkspaceError('Refusing to read through a symbolic link.', 'outside_workspace');
      }
      throw error;
    }
    return buf;
  }

  async searchFiles({ pattern, path: relPath = '', include = '' } = {}) {
    if (typeof pattern !== 'string' || !pattern) {
      throw new WorkspaceError('Search pattern is required.', 'invalid_arguments');
    }
    if (pattern.length > 500) {
      throw new WorkspaceError('Search pattern is too long.', 'invalid_arguments');
    }
    let regex;
    try {
      regex = new RegExp(pattern);
    } catch (error) {
      throw new WorkspaceError(`Invalid regular expression: ${error.message}`, 'invalid_arguments');
    }
    const includeMatch = makeGlobMatcher(include);
    const { rel, abs } = await this.resolveExisting(relPath === '' ? '' : relPath, { allowRoot: true });
    const stat = await fsp.stat(abs);

    const results = [];
    let truncated = false;
    let filesScanned = 0;
    let bytesScanned = 0;

    const searchOne = async (fileAbs, fileRel) => {
      if (truncated) return;
      if (includeMatch && !includeMatch(fileRel)) return;
      if (filesScanned >= MAX_SEARCH_FILES || bytesScanned >= MAX_SEARCH_BYTES) {
        truncated = true;
        return;
      }
      let st;
      try {
        st = await fsp.lstat(fileAbs);
      } catch {
        return;
      }
      if (!st.isFile() || st.isSymbolicLink() || st.nlink > 1) return;
      if (st.size > MAX_SEARCH_FILE_BYTES) return;
      filesScanned += 1;
      bytesScanned += st.size;
      let buf;
      try {
        buf = await fsp.readFile(fileAbs);
      } catch {
        return;
      }
      if (buf.includes(0)) return;
      let text;
      try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
      } catch {
        return;
      }
      const lines = text.split(/\r?\n/);
      for (let i = 0; i < lines.length; i += 1) {
        if (regex.test(lines[i])) {
          const snippet = lines[i].length > 300 ? `${lines[i].slice(0, 300)}…` : lines[i];
          results.push(`${fileRel}:${i + 1}: ${snippet.trim()}`);
          if (results.length >= MAX_SEARCH_RESULTS) {
            truncated = true;
            return;
          }
        }
      }
    };

    const walk = async (dirAbs, dirRel) => {
      if (truncated) return;
      let entries;
      try {
        entries = await fsp.readdir(dirAbs, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (truncated) return;
        if (entry.isSymbolicLink()) continue;
        const childAbs = path.join(dirAbs, entry.name);
        const childRel = dirRel ? `${dirRel}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          if (SKIP_DIRS.has(entry.name)) continue;
          await walk(childAbs, childRel);
        } else if (entry.isFile()) {
          await searchOne(childAbs, childRel);
        }
      }
    };

    if (stat.isDirectory()) {
      await walk(abs, rel);
    } else {
      await searchOne(abs, rel);
    }

    if (!results.length) return `No matches for /${pattern}/.`;
    let out = results.join('\n');
    if (truncated) out += '\n[Results truncated. Narrow the search or use include.]';
    return out;
  }

  async writeFile({ path: relPath, content } = {}) {
    if (typeof content !== 'string') {
      throw new WorkspaceError('content must be a string.', 'invalid_arguments');
    }
    const byteLength = Buffer.byteLength(content, 'utf8');
    if (byteLength > MAX_WRITE_BYTES) {
      throw new WorkspaceError(`Content is too large (${byteLength} bytes; limit ${MAX_WRITE_BYTES}).`, 'file_too_large');
    }
    const { rel, abs, exists } = await this.resolveForWrite(relPath);
    let previous = null;
    if (exists) {
      try {
        previous = await fsp.stat(abs);
      } catch {
        previous = null;
      }
    }
    await this._atomicWrite(abs, content);
    const lines = content ? content.split(/\r?\n/).length : 0;
    if (exists) {
      const prev = previous ? `, was ${previous.size} bytes` : '';
      return `Updated ${rel} (${byteLength} bytes, ${lines} lines${prev}).`;
    }
    return `Created ${rel} (${byteLength} bytes, ${lines} lines).`;
  }

  // Write raw bytes (for downloads) atomically. Existing destination files are
  // replaced only when overwrite is true.
  async writeBytes({ path: relPath, data, maxBytes = MAX_ATTACH_BYTES, overwrite = true } = {}) {
    let buffer;
    if (Buffer.isBuffer(data)) buffer = data;
    else if (data instanceof Uint8Array) buffer = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    else throw new WorkspaceError('data must be binary.', 'invalid_arguments');
    let limit = Number(maxBytes);
    if (!Number.isFinite(limit) || limit <= 0) limit = MAX_ATTACH_BYTES;
    limit = Math.min(Math.trunc(limit), MAX_ATTACH_BYTES);
    if (buffer.length > limit) {
      throw new WorkspaceError(`Content is too large (${buffer.length} bytes; limit ${limit}).`, 'file_too_large');
    }
    const { rel, abs, exists } = await this.resolveForWrite(relPath);
    if (exists && overwrite !== true) {
      throw new WorkspaceError(`${rel} already exists. Choose a different path or set overwrite to true.`, 'already_exists');
    }
    await this._atomicWrite(abs, buffer);
    return `Saved ${rel} (${buffer.length} bytes${exists ? ', replaced existing file' : ''}).`;
  }

  // Stream chunks into a temporary file and atomically rename it into place.
  // The destination is untouched unless the whole stream succeeds. Existing
  // destination files are replaced only when overwrite is true.
  async writeStream({ path: relPath, source, maxBytes = MAX_DOWNLOAD_BYTES, overwrite = false } = {}) {
    if (!source || typeof source[Symbol.asyncIterator] !== 'function') {
      throw new WorkspaceError('source must be an async iterable.', 'invalid_arguments');
    }
    let limit = Number(maxBytes);
    if (!Number.isFinite(limit) || limit <= 0) limit = MAX_DOWNLOAD_BYTES;
    limit = Math.min(Math.trunc(limit), MAX_DOWNLOAD_BYTES);
    const { rel, abs, exists } = await this.resolveForWrite(relPath);
    if (exists && overwrite !== true) {
      throw new WorkspaceError(`${rel} already exists. Choose a different path or set overwrite to true.`, 'already_exists');
    }
    const { target, tmp } = await this._prepareTarget(abs);
    if (overwrite !== true) {
      try {
        await fsp.lstat(target);
        throw new WorkspaceError(`${rel} already exists. Choose a different path or set overwrite to true.`, 'already_exists');
      } catch (error) {
        if (!error || error.code !== 'ENOENT') throw error;
      }
    }
    let handle = null;
    let total = 0;
    try {
      handle = await fsp.open(tmp, 'wx', 0o644);
      for await (const chunk of source) {
        let buf;
        if (Buffer.isBuffer(chunk)) buf = chunk;
        else if (chunk instanceof Uint8Array) buf = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
        else if (typeof chunk === 'string') buf = Buffer.from(chunk, 'utf8');
        else throw new WorkspaceError('source must yield binary or text chunks.', 'invalid_arguments');
        if (!buf.length) continue;
        total += buf.length;
        if (total > limit) {
          throw new WorkspaceError(`File is too large (${total} bytes so far; limit ${limit} bytes).`, 'file_too_large');
        }
        let offset = 0;
        while (offset < buf.length) {
          const { bytesWritten } = await handle.write(buf, offset, buf.length - offset);
          if (!bytesWritten) throw new Error('Could not write downloaded data.');
          offset += bytesWritten;
        }
      }
      await handle.close();
      handle = null;
      await fsp.rename(tmp, target);
    } catch (error) {
      if (handle) {
        try {
          await handle.close();
        } catch {
          // Ignore close failure while cleaning up.
        }
      }
      try {
        await fsp.rm(tmp, { force: true });
      } catch {
        // Ignore cleanup failure.
      }
      throw error;
    }
    return { rel, bytes: total, replaced: exists };
  }

  // Move or rename a single regular file inside the workspace. Symlinks and
  // hard-linked files are refused, and the destination is overwritten only
  // when overwrite is true.
  async moveFile({ source, destination, overwrite = false } = {}) {
    const root = await this._ensureInitialized();
    const from = await this.resolveExisting(source);
    const lexicalSource = path.resolve(root, from.rel);
    if (lexicalSource !== from.abs) {
      throw new WorkspaceError('Refusing to move a symbolic link or a path through one.', 'outside_workspace');
    }
    const stat = await fsp.lstat(from.abs);
    if (stat.isSymbolicLink()) {
      throw new WorkspaceError('Refusing to move a symbolic link.', 'outside_workspace');
    }
    if (stat.isDirectory()) {
      throw new WorkspaceError(`${from.rel} is a directory. move_file only moves files, not directories.`, 'is_directory');
    }
    if (!stat.isFile()) {
      throw new WorkspaceError(`${from.rel} is not a regular file.`, 'invalid_path');
    }
    if (stat.nlink > 1) {
      throw new WorkspaceError(`${from.rel} is a hard-linked file; hard links are not allowed in the workspace.`, 'outside_workspace');
    }

    const to = await this.resolveForWrite(destination);
    if (to.abs === from.abs) {
      throw new WorkspaceError('Source and destination are the same file.', 'invalid_arguments');
    }
    if (to.exists && overwrite !== true) {
      throw new WorkspaceError(`${to.rel} already exists. Choose a different destination or set overwrite to true.`, 'already_exists');
    }
    if (to.exists) {
      const destStat = await fsp.lstat(to.abs);
      if (destStat.isDirectory()) {
        throw new WorkspaceError(`${to.rel} is a directory, not a file.`, 'is_directory');
      }
    }

    const targetDir = path.dirname(to.abs);
    await fsp.mkdir(targetDir, { recursive: true });
    const realDir = await fsp.realpath(targetDir);
    if (!isInside(root, realDir)) {
      throw new WorkspaceError('Target directory resolves outside the workspace root.', 'outside_workspace');
    }
    const targetAbs = path.join(realDir, path.basename(to.abs));
    if (targetAbs === from.abs) {
      throw new WorkspaceError('Source and destination are the same file.', 'invalid_arguments');
    }
    if (overwrite !== true) {
      try {
        await fsp.lstat(targetAbs);
        throw new WorkspaceError(`${to.rel} already exists. Choose a different destination or set overwrite to true.`, 'already_exists');
      } catch (error) {
        if (!error || error.code !== 'ENOENT') throw error;
      }
    }
    await fsp.rename(from.abs, targetAbs);
    return `Moved ${from.rel} to ${to.rel} (${stat.size} bytes).`;
  }

  async patchFile({ path: relPath, edits } = {}) {
    if (!Array.isArray(edits) || !edits.length) {
      throw new WorkspaceError('edits must be a non-empty array.', 'invalid_arguments');
    }
    if (edits.length > MAX_PATCH_EDITS) {
      throw new WorkspaceError(`Too many edits (${edits.length}; limit ${MAX_PATCH_EDITS}).`, 'invalid_arguments');
    }
    const prepared = edits.map((edit, index) => {
      const label = `Edit ${index + 1}`;
      if (!edit || typeof edit !== 'object' || Array.isArray(edit)) {
        throw new WorkspaceError(`${label} must be an object with old_string and new_string.`, 'invalid_arguments');
      }
      if (typeof edit.old_string !== 'string' || !edit.old_string) {
        throw new WorkspaceError(`${label}: old_string must be a non-empty string.`, 'invalid_arguments');
      }
      if (typeof edit.new_string !== 'string') {
        throw new WorkspaceError(`${label}: new_string must be a string.`, 'invalid_arguments');
      }
      const oldNorm = edit.old_string.replace(/\r\n/g, '\n');
      const newNorm = edit.new_string.replace(/\r\n/g, '\n');
      if (oldNorm === newNorm) {
        throw new WorkspaceError(`${label}: old_string and new_string are identical; nothing to change.`, 'invalid_arguments');
      }
      return { oldNorm, newNorm, replaceAll: edit.replace_all === true };
    });

    const { rel, abs } = await this.resolveExisting(relPath);
    let applied = 0;
    let delta = 0;
    try {
      const handle = await fsp.open(abs, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      try {
        const openStat = await handle.stat();
        if (openStat.isDirectory()) {
          throw new WorkspaceError(`${rel} is a directory, not a file.`, 'is_directory');
        }
        if (openStat.nlink > 1) {
          throw new WorkspaceError(`${rel} is a hard-linked file; hard links are not allowed in the workspace.`, 'outside_workspace');
        }
        if (openStat.size > MAX_EDIT_BYTES) {
          throw new WorkspaceError(`${rel} is too large to patch (limit ${MAX_EDIT_BYTES} bytes).`, 'file_too_large');
        }
        const buf = await handle.readFile();
        if (buf.length > MAX_EDIT_BYTES) {
          throw new WorkspaceError(`${rel} is too large to patch (limit ${MAX_EDIT_BYTES} bytes).`, 'file_too_large');
        }
        const raw = decodeUtf8(buf, rel);
        const usesCrlf = /\r\n/.test(raw);
        const fileText = raw.replace(/\r\n/g, '\n');

        const ranges = [];
        const matchErrors = [];
        for (let editIndex = 0; editIndex < prepared.length; editIndex += 1) {
          const { oldNorm, newNorm, replaceAll } = prepared[editIndex];
          const positions = [];
          let from = 0;
          for (;;) {
            const index = fileText.indexOf(oldNorm, from);
            if (index === -1) break;
            positions.push(index);
            from = index + oldNorm.length;
            if (!replaceAll && positions.length > 1000) break;
          }
          const label = `Edit ${editIndex + 1}`;
          if (!positions.length) {
            matchErrors.push({
              code: 'no_match',
              message: `${label}: old_string was not found in ${rel}. Read the file again and copy the exact text (do not include line-number prefixes).`,
            });
            continue;
          }
          if (positions.length > 1 && !replaceAll) {
            const lineNumbers = positions.slice(0, 5).map((pos) => fileText.slice(0, pos).split('\n').length);
            const more = positions.length > 5 ? ', …' : '';
            matchErrors.push({
              code: 'ambiguous_match',
              message: `${label}: old_string matches ${positions.length} locations in ${rel} (lines ${lineNumbers.join(', ')}${more}). Include more surrounding text or set replace_all to true.`,
            });
            continue;
          }
          const chosen = replaceAll ? positions : [positions[0]];
          for (const pos of chosen) {
            ranges.push({ start: pos, end: pos + oldNorm.length, replacement: newNorm, editIndex });
          }
        }

        if (matchErrors.length) {
          throw new WorkspaceError(
            matchErrors.map((err) => err.message).join('\n'),
            matchErrors[0].code,
          );
        }

        ranges.sort((a, b) => a.start - b.start || a.end - b.end);
        const overlapErrors = [];
        for (let i = 1; i < ranges.length; i += 1) {
          const previous = ranges[i - 1];
          const current = ranges[i];
          if (current.start < previous.end) {
            const left = previous.editIndex === current.editIndex
              ? `Edit ${current.editIndex + 1}`
              : `Edit ${previous.editIndex + 1} and edit ${current.editIndex + 1}`;
            overlapErrors.push(
              `${left} overlap in ${rel}; make each old_string context distinct and non-overlapping.`,
            );
          }
        }
        if (overlapErrors.length) {
          throw new WorkspaceError(overlapErrors.join('\n'), 'overlap');
        }

        let updated = '';
        let cursor = 0;
        for (const range of ranges) {
          updated += fileText.slice(cursor, range.start) + range.replacement;
          cursor = range.end;
        }
        updated += fileText.slice(cursor);
        const out = usesCrlf ? updated.replace(/\n/g, '\r\n') : updated;
        if (Buffer.byteLength(out, 'utf8') > MAX_EDIT_BYTES) {
          throw new WorkspaceError(`The edited file would exceed the size limit (${MAX_EDIT_BYTES} bytes).`, 'file_too_large');
        }
        await this._atomicWrite(abs, out);
        applied = ranges.length;
        const lineCount = (text) => (text ? text.split('\n').length : 0);
        delta = lineCount(updated) - lineCount(fileText);
      } finally {
        await handle.close();
      }
    } catch (error) {
      if (error && error.code === 'ELOOP') {
        throw new WorkspaceError('Refusing to edit through a symbolic link.', 'outside_workspace');
      }
      throw error;
    }
    const deltaText = delta === 0 ? 'line count unchanged' : `${delta > 0 ? '+' : ''}${delta} lines`;
    return `Patched ${rel}: applied ${prepared.length} ${prepared.length === 1 ? 'edit' : 'edits'} (${applied} ${applied === 1 ? 'replacement' : 'replacements'}, ${deltaText}).`;
  }

  async editFile({ path: relPath, old_string: oldString, new_string: newString, replace_all: replaceAll = false } = {}) {
    if (typeof oldString !== 'string' || !oldString) {
      throw new WorkspaceError('old_string must be a non-empty string.', 'invalid_arguments');
    }
    if (typeof newString !== 'string') {
      throw new WorkspaceError('new_string must be a string.', 'invalid_arguments');
    }
    if (oldString === newString) {
      throw new WorkspaceError('old_string and new_string are identical; nothing to change.', 'invalid_arguments');
    }
    const oldNorm = oldString.replace(/\r\n/g, '\n');
    const newNorm = newString.replace(/\r\n/g, '\n');
    const { rel, abs } = await this.resolveExisting(relPath);
    let replaced = 0;
    try {
      const handle = await fsp.open(abs, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      try {
        const openStat = await handle.stat();
        if (openStat.isDirectory()) {
          throw new WorkspaceError(`${rel} is a directory, not a file.`, 'is_directory');
        }
        if (openStat.nlink > 1) {
          throw new WorkspaceError(`${rel} is a hard-linked file; hard links are not allowed in the workspace.`, 'outside_workspace');
        }
        if (openStat.size > MAX_READ_BYTES) {
          const scan = await scanLargeFileMatches(handle, rel, oldNorm);
          if (!scan.matchCount) {
            throw new WorkspaceError(
              `old_string was not found in ${rel}. Read the file again and copy the exact text (do not include line-number prefixes).`,
              'no_match',
            );
          }
          if (scan.matchCount > 1 && !replaceAll) {
            const more = scan.matchCount > 5 ? ', …' : '';
            throw new WorkspaceError(
              `old_string matches ${scan.matchCount} locations in ${rel} (lines ${scan.matchLines.join(', ')}${more}). Include more surrounding text or set replace_all to true.`,
              'ambiguous_match',
            );
          }
          await this._atomicWriteStream(abs, async (writeText) => {
            replaced = await streamReplaceLargeFile(handle, rel, {
              oldNorm,
              newNorm,
              replaceAll,
              usesCrlf: scan.usesCrlf,
              writeText,
              maxBytes: MAX_EDIT_BYTES,
            });
            const expected = replaceAll ? scan.matchCount : 1;
            if (replaced !== expected) {
              throw new WorkspaceError(`${rel} changed while it was being edited; please try again.`, 'edit_conflict');
            }
          });
        } else {
          const buf = await handle.readFile();
          const raw = decodeUtf8(buf, rel);
          const usesCrlf = /\r\n/.test(raw);
          const fileText = raw.replace(/\r\n/g, '\n');

          const positions = [];
          let from = 0;
          for (;;) {
            const index = fileText.indexOf(oldNorm, from);
            if (index === -1) break;
            positions.push(index);
            from = index + oldNorm.length;
            if (positions.length > 1000) break;
          }
          if (!positions.length) {
            throw new WorkspaceError(
              `old_string was not found in ${rel}. Read the file again and copy the exact text (do not include line-number prefixes).`,
              'no_match',
            );
          }
          if (positions.length > 1 && !replaceAll) {
            const lineNumbers = positions.slice(0, 5).map((pos) => fileText.slice(0, pos).split('\n').length);
            const more = positions.length > 5 ? ', …' : '';
            throw new WorkspaceError(
              `old_string matches ${positions.length} locations in ${rel} (lines ${lineNumbers.join(', ')}${more}). Include more surrounding text or set replace_all to true.`,
              'ambiguous_match',
            );
          }

          let updated;
          if (replaceAll) {
            const parts = fileText.split(oldNorm);
            updated = parts.join(newNorm);
            replaced = parts.length - 1;
          } else {
            const pos = positions[0];
            updated = fileText.slice(0, pos) + newNorm + fileText.slice(pos + oldNorm.length);
            replaced = 1;
          }
          const out = usesCrlf ? updated.replace(/\n/g, '\r\n') : updated;
          if (Buffer.byteLength(out, 'utf8') > MAX_EDIT_BYTES) {
            throw new WorkspaceError(`The edited file would exceed the size limit (${MAX_EDIT_BYTES} bytes).`, 'file_too_large');
          }
          await this._atomicWrite(abs, out);
        }
      } finally {
        await handle.close();
      }
    } catch (error) {
      if (error && error.code === 'ELOOP') {
        throw new WorkspaceError('Refusing to edit through a symbolic link.', 'outside_workspace');
      }
      throw error;
    }
    const oldLines = oldNorm.split('\n').length;
    const newLines = newNorm.split('\n').length;
    const delta = (newLines - oldLines) * replaced;
    const deltaText = delta === 0 ? 'line count unchanged' : `${delta > 0 ? '+' : ''}${delta} lines`;
    return `Edited ${rel}: replaced ${replaced} ${replaced === 1 ? 'occurrence' : 'occurrences'} (${deltaText}).`;
  }
}

module.exports = {
  Workspace,
  WorkspaceError,
  resolveWorkspaceInput,
  workspaceAccessWarning,
  inspectWorkspaceInput,
  MAX_READ_BYTES,
  MAX_TEXT_BYTES,
  MAX_WRITE_BYTES,
  MAX_EDIT_BYTES,
  MAX_DOWNLOAD_BYTES,
};
