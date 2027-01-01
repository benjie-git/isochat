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


function storedZip(entries) {
  const crcTable = (() => {
    const table = new Uint32Array(256);
    for (let i = 0; i < 256; i += 1) {
      let c = i;
      for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[i] = c >>> 0;
    }
    return table;
  })();
  const crc32 = (buffer) => {
    let crc = 0xffffffff;
    for (const byte of buffer) crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8);
    return (crc ^ 0xffffffff) >>> 0;
  };
  const chunks = [];
  const central = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const raw = Buffer.from(data, 'utf8');
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt32LE(crc32(raw), 14);
    local.writeUInt32LE(raw.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    chunks.push(local, nameBuf, raw);
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0x0800, 8);
    cd.writeUInt16LE(0, 10);
    cd.writeUInt32LE(crc32(raw), 16);
    cd.writeUInt32LE(raw.length, 20);
    cd.writeUInt32LE(raw.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE(offset, 42);
    central.push(cd, nameBuf);
    offset += local.length + nameBuf.length + raw.length;
  }
  const cdSize = central.reduce((sum, part) => sum + part.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, ...central, eocd]);
}

function sampleWorkbook() {
  return storedZip([
    {
      name: 'xl/workbook.xml',
      data: '<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="People" sheetId="1" r:id="rId1"/><sheet name="Dates" sheetId="2" r:id="rId2"/></sheets></workbook>',
    },
    {
      name: 'xl/_rels/workbook.xml.rels',
      data: '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="/xl/worksheets/sheet2.xml"/></Relationships>',
    },
    {
      name: 'xl/sharedStrings.xml',
      data: '<?xml version="1.0"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si><t>Name</t></si><si><t>Score</t></si><si><r><t>Ada</t></r><r><t> Lovelace</t></r><rPh sb="0" eb="1"><t>ignored</t></rPh></si><si><t>Note</t></si></sst>',
    },
    {
      name: 'xl/styles.xml',
      data: '<?xml version="1.0"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><numFmts count="1"><numFmt numFmtId="164" formatCode="yyyy-mm-dd"/></numFmts><cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="164"/></cellXfs></styleSheet>',
    },
    {
      name: 'xl/worksheets/sheet1.xml',
      data: '<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row><row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><v>42.5</v></c><c r="C2" t="b"><v>1</v></c></row><row r="4"><c r="B4" t="inlineStr"><is><t>inline text</t></is></c><c r="C4"><f>A1&amp;B1</f></c></row></sheetData></worksheet>',
    },
    {
      name: 'xl/worksheets/sheet2.xml',
      data: '<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="s"><v>3</v></c><c r="B1" s="1"><v>45292</v></c><c r="C1" s="1"><v>45292.5</v></c><c r="D1" s="1"><v>0.25</v></c></row></sheetData></worksheet>',
    },
  ]);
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
      ws.convertFile({ source: 'a.xls', destination: 'out.xlsx' }),
      (error) => error instanceof WorkspaceError && error.code === 'unsupported_format' && /Legacy \.xls/.test(error.message),
    );
    await assert.rejects(
      ws.convertFile({ source: 'a.txt', destination: 'out.xls' }),
      (error) => error instanceof WorkspaceError && error.code === 'unsupported_format' && /Legacy \.xls/.test(error.message),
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
    fs.writeFileSync(path.join(root, 'broken.xlsx'), Buffer.from('not a zip'));
    await assert.rejects(
      ws.convertFile({ source: 'broken.xlsx', destination: 'broken-xlsx.txt' }),
      /damaged or not a valid ZIP/,
    );
  } finally {
    cleanup(base);
  }
});

test('convertFile round-trips txt -> xlsx -> txt with tab-separated cells', async () => {
  const { base, root, ws } = makeWorkspace();
  try {
    await ws.init();
    const text = 'Name\tScore\nAda\t42\n“Ünicode” & <symbols>\t\n';
    fs.writeFileSync(path.join(root, 'data.txt'), text);

    const toXlsx = await ws.convertFile({ source: 'data.txt', destination: 'data.xlsx' });
    assert.match(toXlsx, /TXT -> XLSX/);
    const xlsxBytes = fs.readFileSync(path.join(root, 'data.xlsx'));
    assert.equal(xlsxBytes.subarray(0, 2).toString('utf8'), 'PK');

    const fromXlsx = await ws.convertFile({ source: 'data.xlsx', destination: 'from-xlsx.txt' });
    assert.match(fromXlsx, /XLSX -> TXT/);
    assert.equal(
      fs.readFileSync(path.join(root, 'from-xlsx.txt'), 'utf8'),
      '=== Sheet1 ===\nName\tScore\nAda\t42\n“Ünicode” & <symbols>',
    );

    const toDocx = await ws.convertFile({ source: 'data.xlsx', destination: 'data.docx' });
    assert.match(toDocx, /XLSX -> DOCX/);
    const toPdf = await ws.convertFile({ source: 'data.xlsx', destination: 'data.pdf' });
    assert.match(toPdf, /XLSX -> PDF/);
  } finally {
    cleanup(base);
  }
});

test('xlsxToText reads shared strings, styles/dates, booleans, formulas and multiple sheets', async () => {
  const { base, root, ws } = makeWorkspace();
  try {
    await ws.init();
    fs.writeFileSync(path.join(root, 'book.xlsx'), sampleWorkbook());
    await ws.convertFile({ source: 'book.xlsx', destination: 'book.txt' });
    assert.equal(
      fs.readFileSync(path.join(root, 'book.txt'), 'utf8'),
      [
        '=== People ===',
        'Name\tScore',
        'Ada Lovelace\t42.5\tTRUE',
        '\tinline text\t=A1&B1',
        '',
        '=== Dates ===',
        'Note\t2024-01-01\t2024-01-01 12:00:00\t06:00:00',
      ].join('\n'),
    );

    const bad = storedZip([
      { name: 'xl/workbook.xml', data: '<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="S" sheetId="1" r:id="rId1"/></sheets></workbook>' },
    ]);
    fs.writeFileSync(path.join(root, 'bad.xlsx'), bad);
    await assert.rejects(
      ws.convertFile({ source: 'bad.xlsx', destination: 'bad.txt' }),
      /does not contain|missing/,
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
