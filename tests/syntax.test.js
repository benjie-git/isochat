'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Workspace } = require('../lib/workspace');
const { executeTool } = require('../lib/tools');
const { checkSyntax, formatSyntaxResult, resolveLanguage, MAX_DIAGNOSTICS } = require('../lib/syntax');

function check(filePath, content, language) {
  return checkSyntax({ path: filePath, content, language });
}

test('checkSyntax parses valid files and reports errors with positions for supported languages', () => {
  const valid = [
    ['app.js', 'const el = <div>Hello</div>;\nexport default el;\n'],
    ['app.jsx', 'export const App = () => <main>Hello</main>;\n'],
    ['app.ts', 'const count: number = 1;\nexport { count };\n'],
    ['app.tsx', 'const App = ({ n }: { n: number }) => <div>{n}</div>;\n'],
    ['data.json', '{"name":"isochat","items":[1,2,3]}\n'],
    ['config.jsonc', '{\n  // comment\n  "name": "isochat",\n  "items": [1, 2,],\n}\n'],
    ['page.html', '<!DOCTYPE html><html lang="en"><head><title>Hello</title></head><body><main><h1>Hello</h1></main></body></html>\n'],
    ['style.css', 'body { color: #123; }\n'],
    ['script.py', 'def greet(name: str) -> str:\n    return f"Hello {name}"\n'],
    ['config.yaml', 'name: isochat\nitems:\n  - one\n  - two\n'],
    ['doc.xml', '<?xml version="1.0"?><root><item>one</item></root>\n'],
    ['icon.svg', '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><circle cx="5" cy="5" r="4"/></svg>\n'],
    ['table.csv', 'name,note\nAda,"hello, world"\n"Line\nBreak",ok\n'],
    ['table.tsv', 'name\tnote\nAda\tok\n'],
  ];
  for (const [filePath, content] of valid) {
    const result = check(filePath, content);
    assert.equal(result.errorCount, 0, `${filePath}: ${JSON.stringify(result.diagnostics)}`);
    assert.equal(result.warningCount, 0, `${filePath}: ${JSON.stringify(result.diagnostics)}`);
    assert.match(formatSyntaxResult(filePath, result), /^Syntax check passed:/);
  }

  const invalid = [
    ['app.js', 'const value = ;\n', 'javascript'],
    ['app.jsx', 'const App = () => <div>;\n', 'jsx'],
    ['app.ts', 'const value: number = ;\n', 'typescript'],
    ['app.tsx', 'const App = (n: number) => <div>{n</div>;\n', 'tsx'],
    ['data.json', '{\n  "name": "isochat",\n  "items": [1, 2,]\n}\n', 'json'],
    ['config.jsonc', '{\n  "name": ,\n}\n', 'jsonc'],
    ['page.html', '<!DOCTYPE html><html lang="en"><head><title>Hello</title></head><body><div><span>Hello</div></body></html>\n', 'html'],
    ['style.css', 'body {\n  color: red;\n', 'css'],
    ['script.py', 'def greet(:\n    return 1\n', 'python'],
    ['config.yaml', 'name: [isochat\n', 'yaml'],
    ['doc.xml', '<root><item>one</root>\n', 'xml'],
    ['icon.svg', '<svg><circle></svg>\n', 'svg'],
    ['table.csv', 'name,note\nAda\n', 'csv'],
    ['table.tsv', 'name\tnote\nAda\n', 'tsv'],
  ];
  for (const [filePath, content, language] of invalid) {
    const result = check(filePath, content);
    assert.equal(result.language, language, filePath);
    assert.ok(result.errorCount > 0, `${filePath} should fail`);
    assert.ok(result.diagnostics.length > 0, `${filePath} should include diagnostics`);
    assert.ok(result.diagnostics[0].line >= 1 && result.diagnostics[0].column >= 1, filePath);
    const formatted = formatSyntaxResult(filePath, result);
    assert.match(formatted, /^Syntax check failed:/);
    assert.match(formatted, new RegExp(`${filePath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:\\d+:\\d+: error:`));
  }
});

test('checkSyntax reports useful HTML validation, CSV quote, override, and truncation details', () => {
  const html = check('page.html', '<!DOCTYPE html><html lang="en"><head><title>Hello</title></head><body><div><span>Hello</div></body></html>');
  assert.ok(html.diagnostics.some((item) => item.code === 'close-order' && /span/i.test(item.message)));
  assert.ok(html.diagnostics.some((item) => item.line === 1 && item.column > 1));

  const csv = check('table.csv', 'a,b\n"hello, world,2\n');
  assert.ok(csv.diagnostics.some((item) => item.code === 'csv_unterminated_quote'));
  assert.ok(csv.diagnostics.some((item) => item.code === 'csv_field_count' && /Row 2/.test(item.message)));

  const csvAfterQuote = check('table.csv', 'a,b\n"x"y,2\n');
  assert.ok(csvAfterQuote.diagnostics.some((item) => item.code === 'csv_after_quote'));

  const csvQuoteInField = check('table.csv', 'a,b\nx"y,2\n');
  assert.ok(csvQuoteInField.diagnostics.some((item) => /unquoted field/.test(item.message)));

  const csvBom = check('table.csv', '\uFEFFa,b\r\n1,2\r\n');
  assert.equal(csvBom.errorCount, 0);

  const csvRagged = check('table.csv', 'a,b\n1,2\n3\n4,5,6\n');
  assert.equal(csvRagged.errorCount, 2);

  const override = check('notes.txt', 'const value = 1;\n', 'typescript');
  assert.equal(override.language, 'typescript');
  assert.equal(override.errorCount, 0);
  assert.equal(resolveLanguage('file.mjs'), 'javascript');
  assert.equal(resolveLanguage('file.unknown', 'py'), 'python');
  assert.throws(() => resolveLanguage('file.unknown'), /Cannot infer a language/);
  assert.throws(() => resolveLanguage('file.js', 'brainfuck'), /Unsupported syntax language/);

  const manyErrors = ['a,b', ...Array.from({ length: 80 }, (_, index) => String(index))].join('\n');
  const truncated = check('table.csv', manyErrors);
  assert.equal(truncated.diagnostics.length, MAX_DIAGNOSTICS);
  assert.equal(truncated.truncated, true);
  assert.match(formatSyntaxResult('table.csv', truncated), new RegExp(`Diagnostics truncated after ${MAX_DIAGNOSTICS}`));
});

test('checkSyntax validates inline HTML scripts and styles with file-relative positions', () => {
  const valid = [
    '<!DOCTYPE html>',
    '<html lang="en"><head><title>Hello</title><style>body { color: #123; }</style></head>',
    '<body><script>const value = 1;</script>',
    '<script type="module">export const answer = 42;</script>',
    '<script type="application/json">{"ok": true}</script>',
    '<script src="app.js">const ignored = ;</script>',
    '</body></html>',
  ].join('\n');
  const validResult = check('page.html', valid);
  assert.equal(validResult.errorCount, 0, JSON.stringify(validResult.diagnostics));

  const badScript = [
    '<!DOCTYPE html>',
    '<html lang="en"><head><title>Hello</title></head>',
    '<body>',
    '<script>',
    '  const ok = 1;',
    '  const broken = ;',
    '</script>',
    '</body></html>',
  ].join('\n');
  const script = check('page.html', badScript);
  assert.equal(script.errorCount, 1);
  assert.equal(script.diagnostics[0].line, 6);
  assert.ok(script.diagnostics[0].column > 1);
  assert.match(script.diagnostics[0].message, /Inline script/);
  assert.match(script.diagnostics[0].code, /^html-inline-script:/);

  const badStyle = [
    '<!DOCTYPE html>',
    '<html lang="en"><head><title>Hello</title>',
    '<style>',
    'body {',
    '  color: red;',
    '</style>',
    '</head><body></body></html>',
  ].join('\n');
  const style = check('page.html', badStyle);
  assert.ok(style.errorCount > 0);
  assert.ok(style.diagnostics.some((item) => item.line >= 4 && /Inline style/.test(item.message)));
  assert.ok(style.diagnostics.some((item) => /^html-inline-style:/.test(item.code || '')));
});

test('checkSyntax lints JavaScript and embedded HTML scripts with ESLint', () => {
  const undefinedScript = check('app.js', 'missing();\n');
  assert.equal(undefinedScript.errorCount, 0);
  assert.equal(undefinedScript.warningCount, 1);
  assert.ok(undefinedScript.diagnostics.some((item) => item.code === 'no-undef' && item.severity === 'warning' && /'missing' is not defined/.test(item.message)));
  assert.ok(undefinedScript.diagnostics.some((item) => item.line === 1 && item.column === 1));

  const undefinedModule = check('app.js', 'export const run = () => missing();\n');
  assert.equal(undefinedModule.errorCount, 1);
  assert.ok(undefinedModule.diagnostics.some((item) => item.code === 'no-undef' && item.severity === 'error'));

  const cjsReturn = check('script.cjs', 'if (process.env.SKIP) return;\nconsole.log("ok");\n');
  assert.equal(cjsReturn.errorCount, 0, JSON.stringify(cjsReturn.diagnostics));
  assert.equal(cjsReturn.warningCount, 0, JSON.stringify(cjsReturn.diagnostics));

  const duplicateKey = check('app.js', 'const config = { a: 1, a: 2 };\nconsole.log(config);\n');
  assert.ok(duplicateKey.diagnostics.some((item) => item.code === 'no-dupe-keys' && /Duplicate key/.test(item.message)));

  const unreachable = check('app.js', 'function run() {\n  return 1;\n  console.log(2);\n}\nconsole.log(run());\n');
  assert.ok(unreachable.diagnostics.some((item) => item.code === 'no-unreachable' && item.line === 3));

  const unused = check('app.js', 'const unused = 1;\n');
  assert.equal(unused.errorCount, 0);
  assert.equal(unused.warningCount, 1);
  assert.ok(unused.diagnostics.some((item) => item.code === 'no-unused-vars'));
  assert.match(formatSyntaxResult('app.js', unused), /^Syntax check passed with warnings:/);
  assert.equal(check('app.js', 'const _ignored = 1;\n').warningCount, 0);

  const browserGlobals = check('app.js', 'document.body.textContent = "ok";\nwindow.addEventListener("load", () => console.log("ok"));\n');
  assert.equal(browserGlobals.errorCount, 0);
  assert.equal(browserGlobals.warningCount, 0);

  const html = [
    '<!DOCTYPE html>',
    '<html lang="en"><head><title>Hello</title></head>',
    '<body>',
    '<script>',
    '  missing();',
    '</script>',
    '</body></html>',
  ].join('\n');
  const htmlResult = check('page.html', html);
  const lint = htmlResult.diagnostics.find((item) => item.code === 'html-inline-script:no-undef');
  assert.ok(lint, JSON.stringify(htmlResult.diagnostics));
  assert.equal(lint.severity, 'warning');
  assert.equal(lint.line, 5);
  assert.match(lint.message, /^Inline script: 'missing' is not defined/);
});

test('iOS syntax-worker bundle runs ESLint for JS and embedded HTML scripts', () => {
  const workerPath = path.join(__dirname, '..', 'ios', 'isochat', 'Resources', 'Web', 'syntax-worker.js');
  if (!fs.existsSync(workerPath)) return;
  const vm = require('node:vm');
  const messages = [];
  const sandbox = {
    self: { postMessage: (msg) => messages.push(msg) },
    console,
    setTimeout,
    clearTimeout,
    URL,
    URLSearchParams,
    performance,
    TextEncoder,
    TextDecoder,
    AbortController,
    crypto,
    structuredClone,
    queueMicrotask,
    atob,
    btoa,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(workerPath, 'utf8'), sandbox);

  sandbox.self.onmessage({ data: { id: 1, path: 'app.js', content: 'const o = { a: 1, a: 2 };\nconsole.log(o);\n' } });
  sandbox.self.onmessage({
    data: {
      id: 2,
      path: 'page.html',
      content: '<!DOCTYPE html><html lang="en"><head><title>T</title></head><body><script>\nmissing();\n</script></body></html>',
    },
  });

  assert.equal(messages.length, 2);
  assert.equal(messages[0].ok, true);
  assert.match(messages[0].content, /\[no-dupe-keys\]/);
  assert.equal(messages[1].ok, true);
  assert.match(messages[1].content, /\[html-inline-script:no-undef\]/);
});

test('file_check_syntax tool reads workspace files, enforces file access, size, UTF-8, and sandbox checks', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'isochat-syntax-'));
  try {
    const workspace = new Workspace(path.join(base, 'workspace'));
    await workspace.init();
    const root = workspace.root;
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src/app.js'), 'const value = ;\n', 'utf8');
    fs.writeFileSync(path.join(root, 'src/data.json'), '{"ok": true}\n', 'utf8');
    fs.writeFileSync(path.join(root, 'src/binary.js'), Buffer.from([0x63, 0x6f, 0x00, 0x6e]));

    const failed = await executeTool('file_check_syntax', { path: 'src/app.js' }, { workspace });
    assert.equal(failed.ok, true, failed.error);
    assert.match(failed.content, /^Syntax check failed: src\/app\.js \(JavaScript\) — 1 error/);
    assert.match(failed.content, /src\/app\.js:1:15: error: Unexpected token/);
    assert.doesNotMatch(failed.content, /File link:/);

    fs.writeFileSync(path.join(root, 'src/index.html'), '<!DOCTYPE html>\n<html lang="en"><head><title>Test</title></head><body><main><h1>Hi</h1></main></body></html>\n', 'utf8');
    const html = await executeTool('file_check_syntax', { path: 'src/index.html' }, { workspace });
    assert.equal(html.ok, true, html.error);
    assert.match(html.content, /^Syntax check passed: src\/index\.html \(HTML\)/);
    assert.match(html.content, /File link: \[index\.html\]\(file:\/\/[^)]*\/src\/index\.html\)/);
    assert.match(html.content, /HTML page\. If this is the site’s starting page, include this link in your reply\./);

    const passed = await executeTool('file_check_syntax', { path: 'src/data.json' }, { workspace });
    assert.equal(passed.ok, true, passed.error);
    assert.match(passed.content, /^Syntax check passed: src\/data\.json \(JSON\)/);

    const overridden = await executeTool('file_check_syntax', { path: 'src/data.json', language: 'jsonc' }, { workspace });
    assert.equal(overridden.ok, true, overridden.error);
    assert.match(overridden.content, /JSONC/);

    const disabled = await executeTool('file_check_syntax', { path: 'src/data.json' }, { workspace, allowFiles: false });
    assert.equal(disabled.ok, false);
    assert.match(disabled.error, /File access is disabled/);

    const unsupported = await executeTool('file_check_syntax', { path: 'src/unknown.txt' }, { workspace });
    assert.equal(unsupported.ok, false);
    assert.match(unsupported.error, /not found/i);
    fs.writeFileSync(path.join(root, 'src/unknown.txt'), 'hello\n', 'utf8');
    const unknown = await executeTool('file_check_syntax', { path: 'src/unknown.txt' }, { workspace });
    assert.equal(unknown.ok, false);
    assert.match(unknown.error, /Cannot infer a language/);

    const binary = await executeTool('file_check_syntax', { path: 'src/binary.js' }, { workspace });
    assert.equal(binary.ok, false);
    assert.match(binary.error, /binary|UTF-8/i);

    const traversal = await executeTool('file_check_syntax', { path: '../outside.js' }, { workspace });
    assert.equal(traversal.ok, false);
    assert.match(traversal.error, /relative|escapes|outside/i);

    const outside = path.join(base, 'outside.js');
    fs.writeFileSync(outside, 'const value = 1;\n', 'utf8');
    fs.symlinkSync(outside, path.join(root, 'src/link.js'));
    const symlink = await executeTool('file_check_syntax', { path: 'src/link.js' }, { workspace });
    assert.equal(symlink.ok, false);
    assert.match(symlink.error, /outside|symlink/i);

    fs.writeFileSync(path.join(root, 'src/original.js'), 'const value = 1;\n', 'utf8');
    fs.linkSync(path.join(root, 'src/original.js'), path.join(root, 'src/hardlink.js'));
    const hardlink = await executeTool('file_check_syntax', { path: 'src/hardlink.js' }, { workspace });
    assert.equal(hardlink.ok, false);
    assert.match(hardlink.error, /hard-linked/i);

    const largeValid = path.join(root, 'src/large.json');
    fs.writeFileSync(largeValid, JSON.stringify(Array.from({ length: 1100000 }, () => 0)), 'utf8');
    assert.ok(fs.statSync(largeValid).size > 2 * 1024 * 1024);
    const large = await executeTool('file_check_syntax', { path: 'src/large.json' }, { workspace });
    assert.equal(large.ok, true, large.error);
    assert.match(large.content, /^Syntax check passed: src\/large\.json \(JSON\)/);

    const tooLarge = path.join(root, 'src/too-large.json');
    fs.writeFileSync(tooLarge, Buffer.alloc(5 * 1024 * 1024 + 1, 0x20));
    const rejected = await executeTool('file_check_syntax', { path: 'src/too-large.json' }, { workspace });
    assert.equal(rejected.ok, false);
    assert.match(rejected.error, /too large to check.*limit 5242880/i);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
