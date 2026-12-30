// Web Worker entry point bundled into Resources/Web/syntax-worker.js by
// sync-web.mjs. It reuses lib/syntax.js and its browser-compatible parsers so
// file_check_syntax behaves the same as on desktop.
const syntax = require('../../lib/syntax.js');

self.onmessage = function (event) {
  const data = event.data || {};
  const id = data.id;
  try {
    const result = syntax.checkSyntax({
      path: data.path,
      content: data.content,
      language: data.language,
    });
    self.postMessage({
      id: id,
      ok: true,
      language: result.language,
      content: syntax.formatSyntaxResult(data.path, result),
    });
  } catch (error) {
    self.postMessage({
      id: id,
      ok: false,
      error: error && error.message ? error.message : 'Syntax check failed.',
    });
  }
};
