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

const MAX_ZIP_ENTRIES = 512;
const MAX_ZIP_ENTRY_BYTES = 20 * 1024 * 1024;
const MAX_DOCX_XML_BYTES = 10 * 1024 * 1024;
const MAX_XLSX_XML_BYTES = 20 * 1024 * 1024;
const MAX_XLSX_TOTAL_BYTES = 64 * 1024 * 1024;
const MAX_XLSX_COLUMNS = 16384;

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

function zipNoun(label) {
  return label === 'xlsx' ? 'workbook' : 'document';
}

function readZipDirectory(buffer, label) {
  const noun = zipNoun(label);
  if (!Buffer.isBuffer(buffer) || buffer.length < 22) {
    throw new Error(`That .${label} file is damaged or not a valid ZIP package.`);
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
    throw new Error(`That .${label} file is damaged or not a valid ZIP package.`);
  }
  const totalEntries = buffer.readUInt16LE(eocd + 10);
  const cdSize = buffer.readUInt32LE(eocd + 12);
  const cdOffset = buffer.readUInt32LE(eocd + 16);
  if (totalEntries === 0 || totalEntries > MAX_ZIP_ENTRIES) {
    throw new Error(`That .${label} ${noun} has an unsupported number of entries (${totalEntries}).`);
  }
  if (cdOffset + cdSize > buffer.length) {
    throw new Error(`That .${label} file has an invalid ZIP directory.`);
  }

  const entries = new Map();
  let pos = cdOffset;
  for (let i = 0; i < totalEntries; i += 1) {
    if (pos + 46 > buffer.length || buffer.readUInt32LE(pos) !== 0x02014b50) {
      throw new Error(`That .${label} file has an invalid ZIP directory.`);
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
      throw new Error(`That .${label} file has an invalid ZIP entry.`);
    }
    const name = buffer.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    entries.set(name, { name, flags, method, crc, compSize, uncompSize, localOffset });
    pos += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

function readZipEntryFromDirectory(buffer, entries, wantedName, options) {
  const { label, maxXmlBytes, maxEntryBytes = MAX_ZIP_ENTRY_BYTES } = options;
  const noun = zipNoun(label);
  const found = entries.get(wantedName);
  if (!found) {
    throw new Error(`That .${label} file does not contain ${wantedName}.`);
  }
  if (found.flags & 1) {
    throw new Error(`Password-protected .${label} files are not supported.`);
  }
  if (found.compSize > maxEntryBytes || found.uncompSize > maxXmlBytes) {
    throw new Error(`That .${label} ${noun} is too large to convert.`);
  }
  if (found.localOffset + 30 > buffer.length || buffer.readUInt32LE(found.localOffset) !== 0x04034b50) {
    throw new Error(`That .${label} file has an invalid ZIP entry header.`);
  }
  const localNameLen = buffer.readUInt16LE(found.localOffset + 26);
  const localExtraLen = buffer.readUInt16LE(found.localOffset + 28);
  const dataStart = found.localOffset + 30 + localNameLen + localExtraLen;
  if (dataStart + found.compSize > buffer.length) {
    throw new Error(`That .${label} file has a truncated ZIP entry.`);
  }
  const compressed = buffer.subarray(dataStart, dataStart + found.compSize);
  let data;
  if (found.method === 0) {
    data = Buffer.from(compressed);
  } else if (found.method === 8) {
    try {
      data = zlib.inflateRawSync(compressed, { maxOutputLength: maxXmlBytes });
    } catch {
      throw new Error(`That .${label} ${noun} could not be decompressed safely.`);
    }
  } else {
    throw new Error(`That .${label} file uses an unsupported ZIP compression method (${found.method}).`);
  }
  if (data.length > maxXmlBytes) {
    throw new Error(`That .${label} ${noun} is too large to convert.`);
  }
  if (data.length !== found.uncompSize) {
    throw new Error(`That .${label} file has an inconsistent ZIP entry size.`);
  }
  if (crc32(data) !== found.crc) {
    throw new Error(`That .${label} file failed its ZIP checksum.`);
  }
  return data;
}

function openZip(buffer, label, options) {
  const entries = readZipDirectory(buffer, label);
  const maxTotalBytes = options.maxTotalBytes || options.maxXmlBytes;
  let total = 0;
  return {
    has(name) {
      return entries.has(name);
    },
    read(name) {
      const data = readZipEntryFromDirectory(buffer, entries, name, { label, ...options });
      total += data.length;
      if (total > maxTotalBytes) {
        throw new Error(`That .${label} ${zipNoun(label)} is too large to convert.`);
      }
      return data;
    },
  };
}

function readZipEntry(buffer, wantedName, label = 'docx') {
  const zip = openZip(buffer, label, { maxXmlBytes: MAX_DOCX_XML_BYTES });
  return zip.read(wantedName);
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
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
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

// ---------------------------------------------------------------------------
// XLSX <-> text
// ---------------------------------------------------------------------------

function xmlAttr(attributes, localName) {
  for (const key of Object.keys(attributes || {})) {
    const attr = attributes[key];
    const local = typeof attr === 'object' && attr ? (attr.local || key) : key;
    if (local === localName) return typeof attr === 'object' && attr ? attr.value : attr;
  }
  return undefined;
}

function parseSafeXml(xml, label, handlers = {}) {
  let failed = null;
  const parser = new SaxesParser({ xmlns: true });
  parser.on('error', (error) => {
    failed = failed || error;
  });
  if (handlers.open) parser.on('opentag', (tag) => handlers.open(tag.local || tag.name, tag.attributes || {}));
  if (handlers.text) parser.on('text', handlers.text);
  if (handlers.close) parser.on('closetag', (tag) => handlers.close(tag.local || tag.name));
  try {
    parser.write(xml).close();
  } catch (error) {
    failed = failed || error;
  }
  if (failed) {
    throw new Error(`That .${label} ${zipNoun(label)} contains invalid XML.`);
  }
}

function parseSharedStringsXml(xml) {
  const strings = [];
  let current = null;
  let inText = false;
  let phoneticDepth = 0;
  parseSafeXml(xml, 'xlsx', {
    open(local) {
      if (local === 'si') {
        current = [];
        inText = false;
        phoneticDepth = 0;
      } else if (current) {
        if (local === 'rPh') phoneticDepth += 1;
        else if (local === 't' && phoneticDepth === 0) inText = true;
      }
    },
    text(text) {
      if (current && inText) current.push(text);
    },
    close(local) {
      if (local === 't') inText = false;
      else if (local === 'rPh' && phoneticDepth > 0) phoneticDepth -= 1;
      else if (local === 'si' && current) {
        strings.push(current.join(''));
        current = null;
        inText = false;
        phoneticDepth = 0;
      }
    },
  });
  return strings;
}

function isDateFormat(numFmtId, formatCode) {
  if ((numFmtId >= 14 && numFmtId <= 22)
    || (numFmtId >= 27 && numFmtId <= 36)
    || (numFmtId >= 45 && numFmtId <= 47)
    || (numFmtId >= 50 && numFmtId <= 58)) return true;
  if (!formatCode) return false;
  const stripped = String(formatCode)
    .replace(/"[^"]*"/g, '')
    .replace(/[_\\]./g, '')
    .replace(/\[[^\]]*\]/g, '');
  return /[ymdhs]/i.test(stripped);
}

function parseStylesXml(xml) {
  const customFormats = new Map();
  const xfFormatIds = [];
  const stack = [];
  parseSafeXml(xml, 'xlsx', {
    open(local, attrs) {
      stack.push(local);
      if (local === 'numFmt') {
        const id = Number.parseInt(xmlAttr(attrs, 'numFmtId'), 10);
        const code = xmlAttr(attrs, 'formatCode');
        if (Number.isInteger(id) && code !== undefined) customFormats.set(id, code);
      } else if (local === 'xf' && stack.includes('cellXfs')) {
        const id = Number.parseInt(xmlAttr(attrs, 'numFmtId'), 10);
        xfFormatIds.push(Number.isInteger(id) ? id : 0);
      }
    },
    close() {
      stack.pop();
    },
  });
  return xfFormatIds.map((id) => isDateFormat(id, customFormats.get(id)));
}

function formatExcelDate(serial, date1904) {
  if (!Number.isFinite(serial) || serial < 0 || serial >= 2958466) return String(serial);
  const totalSeconds = Math.round(serial * 86400);
  const dayNumber = Math.floor(totalSeconds / 86400);
  const secondsOfDay = totalSeconds - dayNumber * 86400;
  const epoch = date1904
    ? Date.UTC(1904, 0, 1)
    : (dayNumber < 60 ? Date.UTC(1899, 11, 31) : Date.UTC(1899, 11, 30));
  const date = new Date(epoch + dayNumber * 86400000 + secondsOfDay * 1000);
  const pad = (value, width = 2) => String(value).padStart(width, '0');
  const time = `${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}`;
  if (serial < 1) return time;
  const day = `${pad(date.getUTCFullYear(), 4)}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
  return secondsOfDay === 0 ? day : `${day} ${time}`;
}

function sanitizeCellText(text) {
  return String(text)
    .replace(/\r\n?/g, '\n')
    .replace(/\t/g, ' ')
    .replace(/\n/g, ' ');
}

function resolveXlsxCell(cell, sharedStrings, dateStyles, date1904) {
  let out = '';
  const raw = cell.value;
  if (cell.type === 's') {
    const index = Number.parseInt(raw, 10);
    out = Number.isInteger(index) && index >= 0 && index < sharedStrings.length ? sharedStrings[index] : '';
  } else if (cell.type === 'inlineStr') {
    out = cell.inline;
  } else if (cell.type === 'b') {
    out = raw === '1' || raw.toLowerCase() === 'true' ? 'TRUE' : 'FALSE';
  } else if (cell.type === 'str' || cell.type === 'e' || cell.type === 'd') {
    out = raw;
  } else if (cell.hasValue && raw !== '') {
    if (cell.style >= 0 && cell.style < dateStyles.length && dateStyles[cell.style]) {
      const serial = Number(raw);
      out = Number.isFinite(serial) ? formatExcelDate(serial, date1904) : raw;
    } else {
      out = raw;
    }
  }
  if (out === '' && cell.formula) out = `=${cell.formula}`;
  return sanitizeCellText(out);
}

function parseWorksheetXml(xml, sharedStrings, dateStyles, date1904) {
  const rowMap = new Map();
  let currentRow = null;
  let currentRowIndex = -1;
  let lastCol = -1;
  let currentCell = null;
  let inValue = false;
  let inFormula = false;
  let inInline = false;
  let inText = false;
  let phoneticDepth = 0;

  parseSafeXml(xml, 'xlsx', {
    open(local, attrs) {
      if (local === 'row') {
        const r = Number.parseInt(xmlAttr(attrs, 'r'), 10);
        currentRowIndex = Number.isInteger(r) && r > 0 ? r - 1 : currentRowIndex + 1;
        if (!rowMap.has(currentRowIndex)) rowMap.set(currentRowIndex, new Map());
        currentRow = rowMap.get(currentRowIndex);
        lastCol = -1;
      } else if (local === 'c' && currentRow) {
        let col = lastCol + 1;
        const ref = xmlAttr(attrs, 'r');
        if (ref) {
          const letters = /^[A-Za-z]+/.exec(String(ref));
          if (letters) {
            let index = 0;
            for (const ch of letters[0].toUpperCase()) index = index * 26 + (ch.charCodeAt(0) - 64);
            col = index - 1;
          }
        }
        if (col < 0 || col >= MAX_XLSX_COLUMNS) {
          currentCell = { skip: true };
          return;
        }
        lastCol = col;
        const style = Number.parseInt(xmlAttr(attrs, 's'), 10);
        currentCell = {
          col,
          type: xmlAttr(attrs, 't') || 'n',
          style: Number.isInteger(style) && style >= 0 ? style : 0,
          value: '',
          inline: '',
          formula: '',
          hasValue: false,
          skip: false,
        };
      } else if (currentCell && !currentCell.skip) {
        if (local === 'v') inValue = true;
        else if (local === 'f') inFormula = true;
        else if (local === 'is') inInline = true;
        else if (local === 'rPh' && inInline) phoneticDepth += 1;
        else if (local === 't' && inInline && phoneticDepth === 0) inText = true;
      }
    },
    text(text) {
      if (!currentCell || currentCell.skip) return;
      if (inValue) {
        currentCell.value += text;
        currentCell.hasValue = true;
      } else if (inFormula) {
        currentCell.formula += text;
      } else if (inText) {
        currentCell.inline += text;
      }
    },
    close(local) {
      if (local === 'v') inValue = false;
      else if (local === 'f') inFormula = false;
      else if (local === 't') inText = false;
      else if (local === 'rPh' && phoneticDepth > 0) phoneticDepth -= 1;
      else if (local === 'is') {
        inInline = false;
        inText = false;
        phoneticDepth = 0;
      } else if (local === 'c' && currentCell) {
        if (!currentCell.skip && currentRow) {
          const value = resolveXlsxCell(currentCell, sharedStrings, dateStyles, date1904);
          if (value !== '') currentRow.set(currentCell.col, value);
        }
        currentCell = null;
        inValue = false;
        inFormula = false;
        inInline = false;
        inText = false;
        phoneticDepth = 0;
      } else if (local === 'row') {
        currentRow = null;
        currentCell = null;
      }
    },
  });

  const indices = Array.from(rowMap.keys()).sort((a, b) => a - b);
  const rows = indices.map((index) => {
    const cells = rowMap.get(index);
    if (cells.size === 0) return '';
    let maxCol = -1;
    for (const col of cells.keys()) maxCol = Math.max(maxCol, col);
    const values = new Array(maxCol + 1).fill('');
    for (const [col, value] of cells) values[col] = value;
    return values.join('\t');
  });
  while (rows.length && rows[rows.length - 1] === '') rows.pop();
  return rows;
}

function resolveXlsxTarget(target) {
  let value = String(target || '').replace(/\\/g, '/');
  if (value.startsWith('/')) value = value.slice(1);
  else value = path.posix.normalize(`xl/${value}`);
  return value;
}

function xlsxToText(buffer) {
  const zip = openZip(buffer, 'xlsx', {
    maxXmlBytes: MAX_XLSX_XML_BYTES,
    maxTotalBytes: MAX_XLSX_TOTAL_BYTES,
  });
  const workbookXml = decodeUtf8(zip.read('xl/workbook.xml'), 'xl/workbook.xml');
  const sheets = [];
  let date1904 = false;
  parseSafeXml(workbookXml, 'xlsx', {
    open(local, attrs) {
      if (local === 'sheet') {
        sheets.push({ name: xmlAttr(attrs, 'name') || '', rid: xmlAttr(attrs, 'id') || '' });
      } else if (local === 'workbookPr') {
        const value = xmlAttr(attrs, 'date1904');
        if (value === '1' || value === 'true') date1904 = true;
      }
    },
  });
  if (!sheets.length) {
    throw new Error('That .xlsx workbook contains no worksheets.');
  }

  const relsXml = decodeUtf8(zip.read('xl/_rels/workbook.xml.rels'), 'xl/_rels/workbook.xml.rels');
  const rels = new Map();
  parseSafeXml(relsXml, 'xlsx', {
    open(local, attrs) {
      if (local === 'Relationship') {
        const id = xmlAttr(attrs, 'Id');
        const target = xmlAttr(attrs, 'Target');
        const mode = xmlAttr(attrs, 'TargetMode');
        if (id && target && mode !== 'External') rels.set(id, target);
      }
    },
  });

  let sharedStrings = [];
  if (zip.has('xl/sharedStrings.xml')) {
    sharedStrings = parseSharedStringsXml(decodeUtf8(zip.read('xl/sharedStrings.xml'), 'xl/sharedStrings.xml'));
  }
  let dateStyles = [];
  if (zip.has('xl/styles.xml')) {
    dateStyles = parseStylesXml(decodeUtf8(zip.read('xl/styles.xml'), 'xl/styles.xml'));
  }

  const sections = [];
  sheets.forEach((sheet, sheetIndex) => {
    const target = rels.get(sheet.rid);
    if (!target) {
      throw new Error(`That .xlsx workbook is missing the relationship for worksheet ${sheet.name || sheetIndex + 1}.`);
    }
    const relPath = resolveXlsxTarget(target);
    if (!zip.has(relPath)) {
      throw new Error(`That .xlsx workbook is missing worksheet ${relPath}.`);
    }
    const worksheetXml = decodeUtf8(zip.read(relPath), relPath);
    const rows = parseWorksheetXml(worksheetXml, sharedStrings, dateStyles, date1904);
    const lines = [`=== ${sheet.name || `Sheet${sheetIndex + 1}`} ===`, ...rows];
    sections.push(lines.join('\n'));
  });
  return sections.join('\n\n').trimEnd();
}

function columnName(index) {
  let value = index;
  let name = '';
  while (value >= 0) {
    name = String.fromCharCode(65 + (value % 26)) + name;
    value = Math.floor(value / 26) - 1;
  }
  return name;
}

function textToXlsx(text) {
  const normalized = String(text || '').replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  if (lines.length && lines[lines.length - 1] === '' && normalized.endsWith('\n')) lines.pop();
  const rowsXml = lines.map((line, rowIndex) => {
    const cells = line.split('\t');
    const cellsXml = cells.map((cell, colIndex) => {
      if (cell === '') return '';
      const ref = `${columnName(colIndex)}${rowIndex + 1}`;
      return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${escapeXml(cell)}</t></is></c>`;
    }).join('');
    const rowRef = rowIndex + 1;
    return cellsXml ? `<row r="${rowRef}">${cellsXml}</row>` : `<row r="${rowRef}"/>`;
  }).join('');
  const sheetXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rowsXml}</sheetData></worksheet>`;
  const workbookXml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>';
  const contentTypes = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>';
  const rels = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>';
  const workbookRels = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>';
  return makeZip([
    { name: '[Content_Types].xml', data: contentTypes },
    { name: '_rels/.rels', data: rels },
    { name: 'xl/workbook.xml', data: workbookXml },
    { name: 'xl/_rels/workbook.xml.rels', data: workbookRels },
    { name: 'xl/worksheets/sheet1.xml', data: sheetXml },
  ]);
}

module.exports = {
  formatFromPath,
  decodeUtf8,
  docxToText,
  textToDocx,
  xlsxToText,
  textToXlsx,
  textToPdf,
  pdfToText,
};
