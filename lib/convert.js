'use strict';

const zlib = require('node:zlib');
const fs = require('node:fs');
const path = require('node:path');
const PDFDocument = require('pdfkit');
const { SaxesParser } = require('saxes');
const { extractPdfText } = require('./pdf');

const BODY_FONT_PATH = path.join(__dirname, '..', 'assets', 'fonts', 'LiberationSans-Regular.ttf');
let bodyFontBuffer = null;

function getBodyFont() {
  if (!bodyFontBuffer) bodyFontBuffer = fs.readFileSync(BODY_FONT_PATH);
  return bodyFontBuffer;
}

const MAX_DOCX_ENTRIES = 512;
const MAX_DOCX_XML_BYTES = 10 * 1024 * 1024;
const MAX_DOCX_ENTRY_BYTES = 20 * 1024 * 1024;

const ZIP_CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) {
    crc = ZIP_CRC_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function formatFromPath(relPath) {
  const normalized = String(relPath || '').replace(/\\/g, '/');
  const slash = normalized.lastIndexOf('/');
  const base = (slash === -1 ? normalized : normalized.slice(slash + 1)).toLowerCase();
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return '';
  return base.slice(dot + 1);
}

function decodeUtf8(buffer, label) {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch {
    throw new Error(`${label} is not valid UTF-8 text.`);
  }
}

// ---------------------------------------------------------------------------
// ZIP helpers (DOCX is a ZIP package of XML parts)
// ---------------------------------------------------------------------------

function readZipEntry(buffer, wantedName) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 22) {
    throw new Error('That .docx file is damaged or not a valid ZIP package.');
  }
  let eocd = -1;
  const min = Math.max(0, buffer.length - 22 - 0xffff);
  for (let i = buffer.length - 22; i >= min; i -= 1) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd === -1) {
    throw new Error('That .docx file is damaged or not a valid ZIP package.');
  }
  const totalEntries = buffer.readUInt16LE(eocd + 10);
  const cdSize = buffer.readUInt32LE(eocd + 12);
  const cdOffset = buffer.readUInt32LE(eocd + 16);
  if (totalEntries === 0 || totalEntries > MAX_DOCX_ENTRIES) {
    throw new Error(`That .docx file has an unsupported number of entries (${totalEntries}).`);
  }
  if (cdOffset + cdSize > buffer.length) {
    throw new Error('That .docx file has an invalid ZIP directory.');
  }

  let pos = cdOffset;
  let found = null;
  for (let i = 0; i < totalEntries; i += 1) {
    if (pos + 46 > buffer.length || buffer.readUInt32LE(pos) !== 0x02014b50) {
      throw new Error('That .docx file has an invalid ZIP directory.');
    }
    const flags = buffer.readUInt16LE(pos + 8);
    const method = buffer.readUInt16LE(pos + 10);
    const crc = buffer.readUInt32LE(pos + 16);
    const compSize = buffer.readUInt32LE(pos + 20);
    const uncompSize = buffer.readUInt32LE(pos + 24);
    const nameLen = buffer.readUInt16LE(pos + 28);
    const extraLen = buffer.readUInt16LE(pos + 30);
    const commentLen = buffer.readUInt16LE(pos + 32);
    const localOffset = buffer.readUInt32LE(pos + 42);
    if (pos + 46 + nameLen + extraLen + commentLen > buffer.length) {
      throw new Error('That .docx file has an invalid ZIP entry.');
    }
    const name = buffer.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    if (name === wantedName) {
      found = { name, flags, method, crc, compSize, uncompSize, localOffset };
    }
    pos += 46 + nameLen + extraLen + commentLen;
  }
  if (!found) {
    throw new Error(`That .docx file does not contain ${wantedName}.`);
  }
  if (found.flags & 1) {
    throw new Error('Password-protected .docx files are not supported.');
  }
  if (found.compSize > MAX_DOCX_ENTRY_BYTES || found.uncompSize > MAX_DOCX_XML_BYTES) {
    throw new Error('That .docx document is too large to convert.');
  }
  if (found.localOffset + 30 > buffer.length || buffer.readUInt32LE(found.localOffset) !== 0x04034b50) {
    throw new Error('That .docx file has an invalid ZIP entry header.');
  }
  const localNameLen = buffer.readUInt16LE(found.localOffset + 26);
  const localExtraLen = buffer.readUInt16LE(found.localOffset + 28);
  const dataStart = found.localOffset + 30 + localNameLen + localExtraLen;
  if (dataStart + found.compSize > buffer.length) {
    throw new Error('That .docx file has a truncated ZIP entry.');
  }
  const compressed = buffer.subarray(dataStart, dataStart + found.compSize);
  let data;
  if (found.method === 0) {
    data = Buffer.from(compressed);
  } else if (found.method === 8) {
    try {
      data = zlib.inflateRawSync(compressed, { maxOutputLength: MAX_DOCX_XML_BYTES });
    } catch {
      throw new Error('That .docx document could not be decompressed safely.');
    }
  } else {
    throw new Error(`That .docx file uses an unsupported ZIP compression method (${found.method}).`);
  }
  if (data.length > MAX_DOCX_XML_BYTES) {
    throw new Error('That .docx document is too large to convert.');
  }
  if (data.length !== found.uncompSize) {
    throw new Error('That .docx file has an inconsistent ZIP entry size.');
  }
  if (crc32(data) !== found.crc) {
    throw new Error('That .docx file failed its ZIP checksum.');
  }
  return data;
}

function makeZip(entries) {
  const chunks = [];
  const central = [];
  let offset = 0;
  const now = new Date();
  const dosTime = ((now.getHours() & 0x1f) << 11) | ((now.getMinutes() & 0x3f) << 5) | ((Math.floor(now.getSeconds() / 2)) & 0x1f);
  const dosDate = (((now.getFullYear() - 1980) & 0x7f) << 9) | (((now.getMonth() + 1) & 0x0f) << 5) | (now.getDate() & 0x1f);

  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const raw = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
    const crc = crc32(raw);
    const deflated = zlib.deflateRawSync(raw);
    const useDeflate = deflated.length < raw.length;
    const body = useDeflate ? deflated : raw;
    const method = useDeflate ? 8 : 0;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    chunks.push(local, nameBuf, body);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0x0800, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt16LE(dosTime, 12);
    cd.writeUInt16LE(dosDate, 14);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(body.length, 20);
    cd.writeUInt32LE(raw.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34);
    cd.writeUInt16LE(0, 36);
    cd.writeUInt32LE(0, 38);
    cd.writeUInt32LE(offset, 42);
    central.push(cd, nameBuf);
    offset += local.length + nameBuf.length + body.length;
  }

  const cdOffset = offset;
  let cdSize = 0;
  for (const part of central) cdSize += part.length;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(cdOffset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...chunks, ...central, eocd]);
}

// ---------------------------------------------------------------------------
// DOCX <-> text
// ---------------------------------------------------------------------------

function docxToText(buffer) {
  const xml = decodeUtf8(readZipEntry(buffer, 'word/document.xml'), 'word/document.xml');
  const paragraphs = [];
  let current = null;
  let inText = false;
  let failed = null;
  const parser = new SaxesParser({ xmlns: true });
  parser.on('error', (error) => {
    failed = failed || error;
  });
  parser.on('opentag', (tag) => {
    const local = tag.local || tag.name;
    if (local === 'p') {
      current = [];
      inText = false;
    } else if (current) {
      if (local === 't') inText = true;
      else if (local === 'tab') current.push('\t');
      else if (local === 'br' || local === 'cr') current.push('\n');
    }
  });
  parser.on('text', (text) => {
    if (current && inText) current.push(text);
  });
  parser.on('closetag', (tag) => {
    const local = tag.local || tag.name;
    if (local === 't') inText = false;
    else if (local === 'p' && current !== null) {
      paragraphs.push(current.join(''));
      current = null;
      inText = false;
    }
  });
  try {
    parser.write(xml).close();
  } catch (error) {
    failed = failed || error;
  }
  if (failed) {
    throw new Error('That .docx document contains invalid XML.');
  }
  return paragraphs.join('\n').replace(/\r\n?/g, '\n').trimEnd();
}

function escapeXml(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function textToDocx(text) {
  const normalized = String(text || '').replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  if (lines.length && lines[lines.length - 1] === '' && normalized.endsWith('\n')) lines.pop();
  const paragraphXml = (lines.length ? lines : ['']).map((line) => {
    if (!line) return '<w:p/>';
    return `<w:p><w:r><w:t xml:space="preserve">${escapeXml(line)}</w:t></w:r></w:p>`;
  }).join('');
  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${paragraphXml}</w:body></w:document>`;
  const contentTypes = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>';
  const rels = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>';
  return makeZip([
    { name: '[Content_Types].xml', data: contentTypes },
    { name: '_rels/.rels', data: rels },
    { name: 'word/document.xml', data: documentXml },
  ]);
}

// ---------------------------------------------------------------------------
// TXT -> PDF (PDFKit with an embedded Unicode font)
// ---------------------------------------------------------------------------

function textToPdf(text) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: 'LETTER',
      margins: { top: 54, bottom: 54, left: 54, right: 54 },
      compress: true,
      info: { Creator: 'isochat' },
    });
    const chunks = [];
    doc.on('data', (chunk) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    try {
      doc.registerFont('Body', getBodyFont());
      doc.font('Body').fontSize(11);
      const normalized = String(text || '').replace(/\r\n?/g, '\n');
      doc.text(normalized, { width: doc.page.width - 108, lineGap: 2 });
      doc.end();
    } catch (error) {
      reject(error);
    }
  });
}

async function pdfToText(buffer, options = {}) {
  const result = await extractPdfText(buffer, { signal: options.signal });
  if (result.truncated) {
    throw new Error('PDF text extraction was truncated (more than 200 pages or 300,000 characters); conversion refused to avoid data loss.');
  }
  return result.text;
}

module.exports = {
  formatFromPath,
  decodeUtf8,
  docxToText,
  textToDocx,
  textToPdf,
  pdfToText,
};
