'use strict';

const MAX_PDF_BYTES = 25 * 1024 * 1024;
const MAX_PDF_PAGES = 200;
const MAX_PDF_CHARS = 300000;
const TRUNCATION_NOTE = '\n\n[… PDF text was truncated to keep the request manageable …]';

let pdfjsPromise = null;

class PdfError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'PdfError';
    this.code = code;
  }
}

function loadPdfJs() {
  if (!pdfjsPromise) {
    pdfjsPromise = import('pdfjs-dist/legacy/build/pdf.mjs').catch((error) => {
      pdfjsPromise = null;
      throw error;
    });
  }
  return pdfjsPromise;
}

// Turn pdf.js text items into plain text, adding spaces and line breaks from
// their positions where the PDF does not include them explicitly.
function pdfItemsToText(items) {
  let out = '';
  let lastY = null;
  let lastEndX = null;
  let lastHeight = 12;
  for (const item of items) {
    if (typeof item.str !== 'string') continue;
    const transform = Array.isArray(item.transform) ? item.transform : null;
    const x = transform ? transform[4] : null;
    const y = transform ? transform[5] : null;
    const height = Number(item.height) || lastHeight || 12;
    if (!item.str) {
      if (item.hasEOL && out && !out.endsWith('\n')) out += '\n';
      lastY = null;
      lastEndX = null;
      continue;
    }
    if (lastY !== null && y !== null && Math.abs(y - lastY) > Math.max(2, height * 0.35)) {
      if (out && !out.endsWith('\n')) out += '\n';
      lastEndX = null;
    } else if (lastEndX !== null && x !== null && out && !/\s$/.test(out)) {
      const gap = x - lastEndX;
      if (gap > Math.max(1, height * 0.15) || gap < -height * 0.6) out += ' ';
    }
    out += item.str;
    if (item.hasEOL) {
      out += '\n';
      lastY = null;
      lastEndX = null;
    } else {
      lastY = y;
      lastEndX = x !== null ? x + (Number(item.width) || 0) : null;
      lastHeight = height;
    }
  }
  return out;
}

function cleanPdfText(text) {
  return String(text || '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function toBytes(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  throw new PdfError('pdf_invalid', 'That PDF could not be read.');
}

async function extractPdfText(input) {
  const bytes = toBytes(input);
  if (!bytes.byteLength) throw new PdfError('pdf_empty', 'That PDF is empty.');
  if (bytes.byteLength > MAX_PDF_BYTES) throw new PdfError('pdf_too_large', 'PDFs are limited to 25 MB.');

  let pdfjs;
  try {
    pdfjs = await loadPdfJs();
  } catch (error) {
    console.error('Could not load the PDF reader:', error);
    throw new PdfError('pdf_unavailable', 'The PDF reader could not be loaded. Reinstall the app and try again.');
  }

  let doc;
  try {
    doc = await pdfjs.getDocument({
      data: bytes,
      useSystemFonts: false,
      disableFontFace: true,
      isEvalSupported: false,
      useWorkerFetch: false,
      verbosity: 0,
    }).promise;
  } catch (error) {
    if (error?.name === 'PasswordException') {
      throw new PdfError('pdf_password', 'That PDF is password-protected, so its text can’t be extracted.');
    }
    throw new PdfError('pdf_invalid', 'Could not read that PDF. It may be damaged or use an unsupported format.');
  }

  try {
    const totalPages = doc.numPages;
    const pageLimit = Math.min(totalPages, MAX_PDF_PAGES);
    const sections = [];
    let chars = 0;
    let truncated = totalPages > MAX_PDF_PAGES;
    let extractedPages = 0;

    for (let n = 1; n <= pageLimit; n += 1) {
      const page = await doc.getPage(n);
      extractedPages = n;
      let pageText = '';
      try {
        const content = await page.getTextContent();
        pageText = cleanPdfText(pdfItemsToText(content.items));
      } finally {
        page.cleanup();
      }
      if (!pageText) continue;

      const piece = totalPages > 1 ? `[Page ${n}]\n${pageText}` : pageText;
      const separator = sections.length ? '\n\n' : '';
      if (chars + separator.length + piece.length > MAX_PDF_CHARS) {
        const remaining = MAX_PDF_CHARS - chars - separator.length;
        if (remaining > 80) {
          let cut = piece.slice(0, remaining);
          const lastBreak = Math.max(cut.lastIndexOf('\n'), cut.lastIndexOf(' '));
          if (lastBreak > remaining * 0.6) cut = cut.slice(0, lastBreak);
          sections.push(cut.trimEnd());
        }
        truncated = true;
        break;
      }
      sections.push(piece);
      chars += separator.length + piece.length;
    }

    if (!sections.length) {
      throw new PdfError('pdf_no_text', 'No selectable text was found in this PDF. Scanned PDFs need OCR, which isn’t supported yet.');
    }

    let text = sections.join('\n\n');
    if (truncated) text += TRUNCATION_NOTE;
    return { text, pages: totalPages, extractedPages, truncated };
  } finally {
    try {
      await doc.destroy();
    } catch {
      // The document is already unusable if cleanup fails.
    }
  }
}

module.exports = {
  MAX_PDF_BYTES,
  MAX_PDF_PAGES,
  MAX_PDF_CHARS,
  PdfError,
  extractPdfText,
  pdfItemsToText,
  cleanPdfText,
};
