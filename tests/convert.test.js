'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Workspace, WorkspaceError } = require('../lib/workspace');
const { extractPdfText } = require('../lib/pdf');
const { executeTool } = require('../lib/tools');

function makeWorkspace() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'isochat-convert-'));
  const root = path.join(base, 'workspace');
  fs.mkdirSync(root, { recursive: true });
  return { base, root, ws: new Workspace(root) };
}

function cleanup(base) {
  fs.rmSync(base, { recursive: true, force: true });
}

test('convertFile round-trips txt -> docx -> txt and txt -> pdf -> txt', async () => {
  const { base, root, ws } = makeWorkspace();
  try {
    await ws.init();
    const text = 'Hello world.\n\nA second paragraph & <symbols>.\n';
    fs.writeFileSync(path.join(root, 'source.txt'), text);

    await ws.convertFile({ source: 'source.txt', destination: 'out.docx' });
    const fromDocx = await ws.convertFile({ source: 'out.docx', destination: 'from-docx.txt' });
    assert.match(fromDocx, /DOCX -> TXT/);
    assert.equal(fs.readFileSync(path.join(root, 'from-docx.txt'), 'utf8'), 'Hello world.\n\nA second paragraph & <symbols>.');

    await ws.convertFile({ source: 'source.txt', destination: 'out.pdf' });
    const fromPdf = await ws.convertFile({ source: 'out.pdf', destination: 'from-pdf.txt' });
    assert.match(fromPdf, /PDF -> TXT/);
    const extracted = fs.readFileSync(path.join(root, 'from-pdf.txt'), 'utf8');
    assert.match(extracted, /Hello world\./);
    assert.match(extracted, /A second paragraph & <symbols>\./);
  } finally {
    cleanup(base);
  }
});

test('PDF output preserves Unicode and flows across pages', async () => {
  const { base, root, ws } = makeWorkspace();
  try {
    await ws.init();
    const lines = [
      'Café — “smart quotes” … €5',
      'Ω Привет',
      '',
      ...Array.from({ length: 120 }, (_, index) => `Line ${String(index + 1).padStart(3, '0')} of the long document.`),
    ];
    fs.writeFileSync(path.join(root, 'unicode.txt'), lines.join('\n'));

    await ws.convertFile({ source: 'unicode.txt', destination: 'unicode.pdf' });
    const pdfBytes = fs.readFileSync(path.join(root, 'unicode.pdf'));
    const extracted = await extractPdfText(pdfBytes);
    assert.equal(extracted.truncated, false);
    assert.ok(extracted.pages > 1, `expected multiple pages, got ${extracted.pages}`);
    assert.match(extracted.text, /Café/);
    assert.match(extracted.text, /Ω Привет/);
    assert.match(extracted.text, /Line 001/);
    assert.match(extracted.text, /Line 120/);
  } finally {
    cleanup(base);
  }
});

test('convertFile rejects same-format, unsupported, and damaged inputs', async () => {
  const { base, root, ws } = makeWorkspace();
  try {
    await ws.init();
    await ws.writeFile({ path: 'a.txt', content: 'hello\n' });
    await ws.writeFile({ path: 'exists.docx', content: '' });

    await assert.rejects(
      ws.convertFile({ source: 'a.txt', destination: 'exists.docx' }),
      (error) => error instanceof WorkspaceError && error.code === 'already_exists',
    );
    await assert.rejects(
      ws.convertFile({ source: 'a.txt', destination: 'plain.txt' }),
      (error) => error instanceof WorkspaceError && error.code === 'invalid_arguments' && /both \.txt/.test(error.message),
    );
    await assert.rejects(
      ws.convertFile({ source: 'a.txt', destination: 'out.doc' }),
      (error) => error instanceof WorkspaceError && error.code === 'unsupported_format' && /Legacy \.doc/.test(error.message),
    );
    await assert.rejects(
      ws.convertFile({ source: 'a.rtf', destination: 'out.txt' }),
      (error) => error instanceof WorkspaceError && error.code === 'unsupported_format',
    );

    fs.writeFileSync(path.join(root, 'broken.docx'), Buffer.from('not a zip'));
    await assert.rejects(
      ws.convertFile({ source: 'broken.docx', destination: 'broken.txt' }),
      /damaged or not a valid ZIP/,
    );
  } finally {
    cleanup(base);
  }
});

test('file_convert dispatches through executeTool with permission and file link handling', async () => {
  const { base, root, ws } = makeWorkspace();
  try {
    await ws.init();
    await ws.writeFile({ path: 'note.txt', content: 'Hello world.\n' });

    const blocked = await executeTool('file_convert', { source: 'note.txt', destination: 'out.docx' }, { workspace: ws, allowFiles: false });
    assert.equal(blocked.ok, false);
    assert.match(blocked.error, /disabled/);

    const converted = await executeTool('file_convert', { source: 'note.txt', destination: 'notes/out.docx' }, { workspace: ws });
    assert.equal(converted.ok, true, converted.error);
    assert.match(converted.content, /Converted note\.txt to notes\/out\.docx \(TXT -> DOCX, \d+ bytes\)\./);
    assert.match(converted.content, /File link: \[out\.docx\]\(file:\/\/[^)]*\/notes\/out\.docx\)/);

    const back = await executeTool('file_convert', { source: 'notes/out.docx', destination: 'notes/back.txt' }, { workspace: ws });
    assert.equal(back.ok, true, back.error);
    assert.equal(fs.readFileSync(path.join(root, 'notes/back.txt'), 'utf8'), 'Hello world.');
  } finally {
    cleanup(base);
  }
});
