'use strict';

class WorkspaceError extends Error {
  constructor(message, code = 'workspace_error') {
    super(message);
    this.name = 'WorkspaceError';
    this.code = code;
  }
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


module.exports = {
  WorkspaceError,
  decodeUtf8,
  readLineChunkFromHandle,
  countNewlines,
  createLfNormalizer,
  streamUtf8Handle,
  scanLargeFileMatches,
  streamReplaceLargeFile,
};
