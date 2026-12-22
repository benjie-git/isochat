'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createCanvas } = require('@napi-rs/canvas');
const { Workspace } = require('../lib/workspace');
const { executeTool } = require('../lib/tools');
const { extractPdf } = require('../lib/pdf');

function buildPdf(objects) {
  let out = Buffer.from('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n');
  const offsets = [0];
  objects.forEach((object, index) => {
    offsets.push(out.length);
    out = Buffer.concat([out, Buffer.from(`${index + 1} 0 obj\n`), Buffer.from(object), Buffer.from('\nendobj\n')]);
  });
  const xref = out.length;
  out = Buffer.concat([out, Buffer.from(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`)]);
  for (let i = 1; i <= objects.length; i += 1) {
    out = Buffer.concat([out, Buffer.from(`${String(offsets[i]).padStart(10, '0')} 00000 n \n`)]);
  }
  return Buffer.concat([
    out,
    Buffer.from(`trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`),
  ]);
}

function makeTextPdf(text) {
  const content = `BT /F1 18 Tf 72 720 Td (${text}) Tj ET`;
  return buildPdf([
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`,
  ]);
}

function makeScanPdf(label = 'SCAN TEST', watermark = '') {
  const canvas = createCanvas(160, 100);
  const context = canvas.getContext('2d');
  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, 160, 100);
  context.fillStyle = '#234a6b';
  context.fillRect(12, 12, 136, 76);
  context.fillStyle = '#ffffff';
  context.font = '18px sans-serif';
  context.fillText(label, 20, 56);
  const jpeg = canvas.toBuffer('image/jpeg', 85);
  const image = Buffer.concat([
    Buffer.from(`<< /Type /XObject /Subtype /Image /Width 160 /Height 100 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpeg.length} >>\nstream\n`),
    jpeg,
    Buffer.from('\nendstream'),
  ]);
  const textOp = watermark ? ` BT /F1 10 Tf 72 60 Td (${watermark}) Tj ET` : '';
  const content = `q 320 0 0 200 120 420 cm /Im0 Do Q${textOp}`;
  return buildPdf([
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /XObject << /Im0 5 0 R >> /Font << /F1 4 0 R >> >> /Contents 6 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    image,
    `<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`,
  ]);
}

function makeMultiPageScanPdf(pageCount) {
  const canvas = createCanvas(160, 100);
  const context = canvas.getContext('2d');
  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, 160, 100);
  context.fillStyle = '#335577';
  context.fillRect(10, 10, 140, 80);
  const jpeg = canvas.toBuffer('image/jpeg', 80);
  const image = Buffer.concat([
    Buffer.from(`<< /Type /XObject /Subtype /Image /Width 160 /Height 100 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpeg.length} >>\nstream\n`),
    jpeg,
    Buffer.from('\nendstream'),
  ]);
  const pageIds = Array.from({ length: pageCount }, (_, i) => `${5 + i * 2} 0 R`).join(' ');
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Kids [${pageIds}] /Count ${pageCount} >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    image,
  ];
  for (let i = 0; i < pageCount; i += 1) {
    const contentId = 6 + i * 2;
    const content = `q 320 0 0 200 120 420 cm /Im0 Do Q BT /F1 10 Tf 72 60 Td (${i + 1}) Tj ET`;
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /XObject << /Im0 4 0 R >> /Font << /F1 3 0 R >> >> /Contents ${contentId} 0 R >>`);
    objects.push(`<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`);
  }
  return buildPdf(objects);
}

async function makeWorkspace() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'isochat-attach-'));
  const root = path.join(base, 'workspace');
  const workspace = new Workspace(root);
  await workspace.init();
  return {
    base,
    root,
    workspace,
    cleanup: () => fs.rmSync(base, { recursive: true, force: true }),
  };
}

test('extractPdf returns text for text PDFs and images for scanned or near-empty PDFs', async () => {
  const textResult = await extractPdf(makeTextPdf('Hello from a text PDF'));
  assert.equal(textResult.kind, 'text');
  assert.match(textResult.text, /Hello from a text PDF/);
  assert.equal(textResult.pages, 1);

  const scanResult = await extractPdf(makeScanPdf());
  assert.equal(scanResult.kind, 'images');
  assert.equal(scanResult.pages, 1);
  assert.equal(scanResult.renderedPages, 1);
  assert.equal(scanResult.truncated, false);
  assert.equal(scanResult.images.length, 1);
  assert.equal(scanResult.images[0].page, 1);
  assert.match(scanResult.images[0].dataUrl, /^data:image\/jpeg;base64,\/9j\//);

  // A scanned page with only a short watermark/page label is still treated
  // as an image, while a short genuine text PDF stays text.
  const scanWithLabel = await extractPdf(makeScanPdf('SCAN', 'Page 1'));
  assert.equal(scanWithLabel.kind, 'images');
  assert.equal(scanWithLabel.images.length, 1);

  const shortText = await extractPdf(makeTextPdf('1'));
  assert.equal(shortText.kind, 'text');
  assert.equal(shortText.text, '1');

  const multiPage = await extractPdf(makeMultiPageScanPdf(2));
  assert.equal(multiPage.kind, 'images');
  assert.equal(multiPage.pages, 2);
  assert.equal(multiPage.renderedPages, 2);
  assert.equal(multiPage.truncated, false);
  assert.deepEqual(multiPage.images.map((image) => image.page), [1, 2]);
});

test('attach_file returns text, image, and scanned PDF attachments', async () => {
  const { root, workspace, cleanup } = await makeWorkspace();
  try {
    fs.writeFileSync(path.join(root, 'note.txt'), 'Attached note text\n');
    fs.writeFileSync(path.join(root, 'report.pdf'), makeTextPdf('Quarterly report'));
    fs.writeFileSync(path.join(root, 'scan.pdf'), makeScanPdf());
    const canvas = createCanvas(24, 24);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ff0000';
    ctx.fillRect(0, 0, 24, 24);
    fs.writeFileSync(path.join(root, 'pixel.png'), canvas.toBuffer('image/png'));
    fs.writeFileSync(path.join(root, 'unknown.bin'), Buffer.from([0x00, 0x01, 0x02, 0xff]));

    const text = await executeTool('attach_file', { path: 'note.txt' }, { workspace });
    assert.equal(text.ok, true);
    assert.match(text.content, /Attached note text/);
    assert.equal(text.attachments, undefined);

    const pdf = await executeTool('attach_file', { path: 'report.pdf' }, { workspace });
    assert.equal(pdf.ok, true);
    assert.match(pdf.content, /Quarterly report/);
    assert.equal(pdf.attachments, undefined);

    const scan = await executeTool('attach_file', { path: 'scan.pdf' }, { workspace });
    assert.equal(scan.ok, true);
    assert.match(scan.content, /scanned PDF/i);
    assert.equal(scan.attachments.length, 1);
    assert.equal(scan.attachments[0].kind, 'image');
    assert.equal(scan.attachments[0].format, 'pdf');
    assert.equal(scan.attachments[0].pages, 1);
    assert.equal(scan.attachments[0].images.length, 1);
    assert.match(scan.attachments[0].images[0].dataUrl, /^data:image\/jpeg;base64,/);

    const image = await executeTool('attach_file', { path: 'pixel.png' }, { workspace });
    assert.equal(image.ok, true);
    assert.match(image.content, /Attached image/);
    assert.equal(image.attachments.length, 1);
    assert.equal(image.attachments[0].kind, 'image');
    assert.equal(image.attachments[0].mime, 'image/png');
    assert.match(image.attachments[0].dataUrl, /^data:image\/png;base64,/);

    const unsupported = await executeTool('attach_file', { path: 'unknown.bin' }, { workspace });
    assert.equal(unsupported.ok, false);
    assert.match(unsupported.error, /not a supported attachment/);

    const blocked = await executeTool('attach_file', { path: 'note.txt' }, { workspace, allowFiles: false });
    assert.equal(blocked.ok, false);
    assert.match(blocked.error, /disabled/);

    const missing = await executeTool('attach_file', { path: 'missing.pdf' }, { workspace });
    assert.equal(missing.ok, false);
    assert.match(missing.error, /not found/i);
  } finally {
    cleanup();
  }
});
