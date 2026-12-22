'use strict';

const MAX_PDF_BYTES = 25 * 1024 * 1024;
const MAX_PDF_PAGES = 200;
const MAX_PDF_CHARS = 300000;
const MAX_PDF_IMAGE_PAGES = 10;
const MAX_PDF_IMAGE_DIMENSION = 1800;
const PDF_IMAGE_QUALITY = 82;
const TRUNCATION_NOTE = '\n\n[… PDF text was truncated to keep the request manageable …]';

let pdfjsPromise = null;
let canvasPromise = null;

class PdfError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'PdfError';
    this.code = code;
  }
}

function throwIfAborted(signal) {
  if (signal && signal.aborted) {
    throw new PdfError('pdf_aborted', 'PDF processing was stopped.');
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

function loadCanvas() {
  if (!canvasPromise) {
    canvasPromise = Promise.resolve()
      .then(() => require('@napi-rs/canvas'))
      .catch((error) => {
        canvasPromise = null;
        console.error('Could not load the PDF image renderer:', error);
        throw new PdfError(
          'pdf_render_unavailable',
          'The PDF image renderer could not be loaded. Reinstall the app and try again.',
        );
      });
  }
  return canvasPromise;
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
  if (input instanceof Uint8Array) return Uint8Array.from(input);
  if (input instanceof ArrayBuffer) return new Uint8Array(input.slice(0));
  if (ArrayBuffer.isView(input)) {
    return Uint8Array.from(new Uint8Array(input.buffer, input.byteOffset, input.byteLength));
  }
  throw new PdfError('pdf_invalid', 'That PDF could not be read.');
}

function validatePdfBytes(bytes) {
  if (!bytes.byteLength) throw new PdfError('pdf_empty', 'That PDF is empty.');
  if (bytes.byteLength > MAX_PDF_BYTES) throw new PdfError('pdf_too_large', 'PDFs are limited to 25 MB.');
}

async function openPdfDocument(bytes) {
  let pdfjs;
  try {
    pdfjs = await loadPdfJs();
  } catch (error) {
    console.error('Could not load the PDF reader:', error);
    throw new PdfError('pdf_unavailable', 'The PDF reader could not be loaded. Reinstall the app and try again.');
  }

  try {
    return await pdfjs.getDocument({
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
}

async function destroyDocument(doc) {
  try {
    if (doc && typeof doc.destroy === 'function') await doc.destroy();
    else if (doc && typeof doc.cleanup === 'function') await doc.cleanup();
  } catch {
    // The document is already unusable if cleanup fails.
  }
}

async function extractTextFromDocument(doc, { signal } = {}) {
  const totalPages = doc.numPages;
  const pageLimit = Math.min(totalPages, MAX_PDF_PAGES);
  const sections = [];
  let chars = 0;
  let truncated = totalPages > MAX_PDF_PAGES;
  let extractedPages = 0;

  for (let n = 1; n <= pageLimit; n += 1) {
    throwIfAborted(signal);
    const page = await doc.getPage(n);
    extractedPages = n;
    let pageText = '';
    try {
      const content = await page.getTextContent();
      pageText = cleanPdfText(pdfItemsToText(content.items));
    } finally {
      page.cleanup();
    }
    throwIfAborted(signal);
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
    throw new PdfError('pdf_no_text', 'No selectable text was found in this PDF.');
  }

  let text = sections.join('\n\n');
  if (truncated) text += TRUNCATION_NOTE;
  return { text, pages: totalPages, extractedPages, truncated };
}

// A PDF page containing large images and almost no text relative to its page
// count is usually a scan with only stray page numbers or a watermark. Treat
// it as images rather than sending a nearly empty text attachment. Plain text
// PDFs with a few words stay text.
function pdfHasEmbeddedImage(bytes) {
  const view = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const subtype = Buffer.from('/Subtype');
  let pos = view.indexOf(subtype);
  while (pos !== -1) {
    let i = pos + subtype.length;
    while (i < view.length && (view[i] === 0x20 || view[i] === 0x0a || view[i] === 0x0d || view[i] === 0x09)) i += 1;
    if (view.subarray(i, i + 6).toString('ascii') === '/Image') return true;
    pos = view.indexOf(subtype, pos + subtype.length);
  }
  return false;
}

function shouldRenderAsImages(textResult, hasEmbeddedImage) {
  if (!hasEmbeddedImage) return false;
  const compact = textResult.text
    .replace(TRUNCATION_NOTE, '')
    .replace(/\[Page \d+\]\s*/g, '')
    .replace(/\s+/g, '');
  const threshold = Math.max(8, textResult.pages * 12);
  return compact.length < threshold;
}

async function renderPdfImagesFromDocument(
  doc,
  { signal, maxPages = MAX_PDF_IMAGE_PAGES, maxDimension = MAX_PDF_IMAGE_DIMENSION, quality = PDF_IMAGE_QUALITY } = {},
) {
  const totalPages = doc.numPages;
  const pageLimit = Math.min(totalPages, Math.max(1, Math.min(Number(maxPages) || MAX_PDF_IMAGE_PAGES, MAX_PDF_IMAGE_PAGES)));
  const targetDimension = Math.max(400, Math.min(Number(maxDimension) || MAX_PDF_IMAGE_DIMENSION, 3000));
  const jpegQuality = Math.max(40, Math.min(Number(quality) || PDF_IMAGE_QUALITY, 95));
  const { createCanvas } = await loadCanvas();
  const images = [];
  let truncated = totalPages > pageLimit;

  for (let n = 1; n <= pageLimit; n += 1) {
    throwIfAborted(signal);
    let page;
    try {
      page = await doc.getPage(n);
      const baseViewport = page.getViewport({ scale: 1 });
      if (!baseViewport.width || !baseViewport.height) {
        throw new Error('The page has invalid dimensions.');
      }
      let scale = targetDimension / Math.max(baseViewport.width, baseViewport.height);
      scale = Math.min(Math.max(scale, 0.1), 4);
      const viewport = page.getViewport({ scale });
      const width = Math.max(1, Math.ceil(viewport.width));
      const height = Math.max(1, Math.ceil(viewport.height));
      const canvas = createCanvas(width, height);
      const context = canvas.getContext('2d');
      context.fillStyle = '#ffffff';
      context.fillRect(0, 0, width, height);
      await page.render({ canvas, canvasContext: context, viewport }).promise;
      throwIfAborted(signal);
      const jpeg = canvas.toBuffer('image/jpeg', jpegQuality);
      images.push({
        page: n,
        mime: 'image/jpeg',
        width,
        height,
        dataUrl: `data:image/jpeg;base64,${Buffer.from(jpeg).toString('base64')}`,
      });
    } catch (error) {
      if (error instanceof PdfError) throw error;
      if (signal && signal.aborted) throwIfAborted(signal);
      console.error(`Could not render PDF page ${n}:`, error);
      throw new PdfError('pdf_render_failed', `Could not render page ${n} of that scanned PDF.`);
    } finally {
      if (page && typeof page.cleanup === 'function') {
        try {
          page.cleanup();
        } catch {
          // Ignore page cleanup failure.
        }
      }
    }
  }

  if (!images.length) {
    throw new PdfError('pdf_no_text', 'No selectable text was found in this PDF.');
  }
  if (totalPages > images.length) truncated = true;
  return { pages: totalPages, renderedPages: images.length, truncated, images };
}

async function extractPdfText(input, options = {}) {
  const bytes = toBytes(input);
  validatePdfBytes(bytes);
  const doc = await openPdfDocument(bytes);
  try {
    return await extractTextFromDocument(doc, options);
  } finally {
    await destroyDocument(doc);
  }
}

// Extract selectable PDF text when it is meaningful, and otherwise render the
// pages as JPEG images so scanned PDFs can be sent to the model as images.
async function extractPdf(input, options = {}) {
  const bytes = toBytes(input);
  validatePdfBytes(bytes);
  const hasEmbeddedImage = pdfHasEmbeddedImage(bytes);
  throwIfAborted(options.signal);
  const doc = await openPdfDocument(bytes);
  try {
    let textResult = null;
    try {
      textResult = await extractTextFromDocument(doc, options);
    } catch (error) {
      if (!(error instanceof PdfError) || error.code !== 'pdf_no_text') throw error;
    }
    if (textResult && !shouldRenderAsImages(textResult, hasEmbeddedImage)) {
      return { kind: 'text', ...textResult };
    }
    throwIfAborted(options.signal);
    const imageResult = await renderPdfImagesFromDocument(doc, options);
    return { kind: 'images', ...imageResult };
  } finally {
    await destroyDocument(doc);
  }
}

module.exports = {
  MAX_PDF_BYTES,
  MAX_PDF_PAGES,
  MAX_PDF_CHARS,
  MAX_PDF_IMAGE_PAGES,
  MAX_PDF_IMAGE_DIMENSION,
  PdfError,
  extractPdf,
  extractPdfText,
  pdfItemsToText,
  cleanPdfText,
};
