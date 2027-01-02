'use strict';

const babelParser = require('@babel/parser');
const { Linter } = require('eslint/universal');
const globals = require('globals');
const { parse: parseJsonc, printParseErrorCode } = require('jsonc-parser');
const { HtmlValidate } = require('html-validate');
const postcss = require('postcss');
const { parser: pythonParser } = require('@lezer/python');
const YAML = require('yaml');
const { SaxesParser } = require('saxes');

const MAX_DIAGNOSTICS = 50;
const MAX_DIAGNOSTIC_MESSAGE_CHARS = 400;

const ESLINT_GLOBALS = Object.freeze({
  ...globals.browser,
  ...globals.node,
  ...globals.worker,
  ...globals.es2025,
});

const ESLINT_RULES = Object.freeze({
  'constructor-super': 'error',
  'for-direction': 'error',
  'getter-return': 'error',
  'no-async-promise-executor': 'error',
  'no-case-declarations': 'error',
  'no-class-assign': 'error',
  'no-compare-neg-zero': 'error',
  'no-cond-assign': 'error',
  'no-const-assign': 'error',
  'no-constant-binary-expression': 'error',
  'no-constant-condition': ['error', { checkLoops: 'allExceptWhileTrue' }],
  'no-control-regex': 'error',
  'no-debugger': 'warn',
  'no-dupe-args': 'error',
  'no-dupe-class-members': 'error',
  'no-dupe-else-if': 'error',
  'no-dupe-keys': 'error',
  'no-duplicate-case': 'error',
  'no-empty': ['error', { allowEmptyCatch: true }],
  'no-empty-character-class': 'error',
  'no-empty-pattern': 'error',
  'no-ex-assign': 'error',
  'no-extra-boolean-cast': 'error',
  'no-fallthrough': 'error',
  'no-func-assign': 'error',
  'no-import-assign': 'error',
  'no-invalid-regexp': 'error',
  'no-irregular-whitespace': 'error',
  'no-loss-of-precision': 'error',
  'no-misleading-character-class': 'error',
  'no-new-native-nonconstructor': 'error',
  'no-obj-calls': 'error',
  'no-promise-executor-return': 'error',
  'no-prototype-builtins': 'error',
  'no-redeclare': 'error',
  'no-self-assign': 'error',
  'no-setter-return': 'error',
  'no-shadow-restricted-names': 'error',
  'no-sparse-arrays': 'error',
  'no-this-before-super': 'error',
  'no-unexpected-multiline': 'error',
  'no-unreachable': 'error',
  'no-unsafe-finally': 'error',
  'no-unsafe-negation': 'error',
  'no-unsafe-optional-chaining': 'error',
  'no-unused-labels': 'error',
  'no-unused-private-class-members': 'warn',
  'no-unused-vars': [
    'warn',
    { args: 'after-used', argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrors: 'none' },
  ],
  'no-undef': 'error',
  'no-useless-backreference': 'error',
  'no-useless-catch': 'error',
  'no-useless-escape': 'error',
  'no-with': 'error',
  'require-yield': 'error',
  'use-isnan': 'error',
  'valid-typeof': 'error',
});

function createEslintConfig(sourceType) {
  return [
    {
      files: ['**/*.{js,jsx,mjs,cjs}'],
      languageOptions: {
        ecmaVersion: 'latest',
        sourceType,
        parserOptions: { ecmaFeatures: { jsx: true } },
        globals: ESLINT_GLOBALS,
      },
      linterOptions: { reportUnusedDisableDirectives: 'off' },
      rules: {
        ...ESLINT_RULES,
        'no-undef': sourceType === 'module' ? 'error' : 'warn',
      },
    },
  ];
}

const ESLINT_CONFIGS = Object.freeze({
  module: createEslintConfig('module'),
  script: createEslintConfig('script'),
  commonjs: createEslintConfig('commonjs'),
});

let eslintLinter = null;

class SyntaxCheckError extends Error {
  constructor(message, code = 'syntax_check_error') {
    super(message);
    this.name = 'SyntaxCheckError';
    this.code = code;
  }
}

const LANGUAGE_LABELS = {
  javascript: 'JavaScript',
  jsx: 'JSX',
  typescript: 'TypeScript',
  tsx: 'TSX',
  json: 'JSON',
  jsonc: 'JSONC',
  html: 'HTML',
  css: 'CSS',
  python: 'Python',
  yaml: 'YAML',
  xml: 'XML',
  svg: 'SVG',
  csv: 'CSV',
  tsv: 'TSV',
};

const LANGUAGE_ALIASES = new Map([
  ['js', 'javascript'],
  ['javascript', 'javascript'],
  ['mjs', 'javascript'],
  ['cjs', 'javascript'],
  ['jsx', 'jsx'],
  ['ts', 'typescript'],
  ['typescript', 'typescript'],
  ['mts', 'typescript'],
  ['cts', 'typescript'],
  ['tsx', 'tsx'],
  ['json', 'json'],
  ['jsonc', 'jsonc'],
  ['html', 'html'],
  ['htm', 'html'],
  ['css', 'css'],
  ['py', 'python'],
  ['python', 'python'],
  ['yaml', 'yaml'],
  ['yml', 'yaml'],
  ['xml', 'xml'],
  ['svg', 'svg'],
  ['csv', 'csv'],
  ['tsv', 'tsv'],
]);

const EXTENSION_LANGUAGES = new Map([
  ['.js', 'javascript'],
  ['.mjs', 'javascript'],
  ['.cjs', 'javascript'],
  ['.jsx', 'jsx'],
  ['.ts', 'typescript'],
  ['.mts', 'typescript'],
  ['.cts', 'typescript'],
  ['.tsx', 'tsx'],
  ['.json', 'json'],
  ['.jsonc', 'jsonc'],
  ['.html', 'html'],
  ['.htm', 'html'],
  ['.css', 'css'],
  ['.py', 'python'],
  ['.yaml', 'yaml'],
  ['.yml', 'yaml'],
  ['.xml', 'xml'],
  ['.svg', 'svg'],
  ['.csv', 'csv'],
  ['.tsv', 'tsv'],
]);

const SUPPORTED_LANGUAGE_NAMES = Object.keys(LANGUAGE_LABELS).join(', ');

function extname(filePath) {
  const text = String(filePath || '');
  const slash = text.lastIndexOf('/');
  const base = slash === -1 ? text : text.slice(slash + 1);
  const dot = base.lastIndexOf('.');
  return dot <= 0 ? '' : base.slice(dot);
}

function resolveLanguage(filePath, requested) {
  if (typeof requested === 'string' && requested.trim()) {
    const key = requested.trim().toLowerCase();
    const canonical = LANGUAGE_ALIASES.get(key);
    if (!canonical) {
      throw new SyntaxCheckError(
        `Unsupported syntax language "${requested}". Supported languages: ${SUPPORTED_LANGUAGE_NAMES}.`,
        'unsupported_language',
      );
    }
    return canonical;
  }
  const ext = extname(filePath).toLowerCase();
  const canonical = EXTENSION_LANGUAGES.get(ext);
  if (!canonical) {
    throw new SyntaxCheckError(
      `Cannot infer a language for "${filePath}"${ext ? ` (extension ${ext})` : ''}. Specify the language parameter: ${SUPPORTED_LANGUAGE_NAMES}.`,
      'unsupported_language',
    );
  }
  return canonical;
}

function offsetToLineCol(text, offset) {
  const bounded = Math.max(0, Math.min(Number.isFinite(offset) ? offset : 0, text.length));
  let line = 1;
  let column = 1;
  for (let index = 0; index < bounded; index += 1) {
    if (text.charCodeAt(index) === 10) {
      line += 1;
      column = 1;
    } else {
      column += 1;
    }
  }
  return { line, column };
}

function normalizeDiagnostic(diagnostic) {
  const severity = diagnostic && diagnostic.severity === 'warning' ? 'warning' : 'error';
  let line = Number(diagnostic && diagnostic.line);
  if (!Number.isFinite(line) || line < 1) line = 1;
  line = Math.trunc(line);
  let column = Number(diagnostic && diagnostic.column);
  if (!Number.isFinite(column) || column < 1) column = 1;
  column = Math.trunc(column);
  let message = String((diagnostic && diagnostic.message) || 'Syntax error').replace(/\s+/g, ' ').trim();
  if (!message) message = 'Syntax error';
  if (message.length > MAX_DIAGNOSTIC_MESSAGE_CHARS) {
    message = `${message.slice(0, MAX_DIAGNOSTIC_MESSAGE_CHARS)}…`;
  }
  const normalized = { severity, line, column, message };
  if (diagnostic && diagnostic.code) normalized.code = String(diagnostic.code);
  return normalized;
}

function pushDiagnostic(list, diagnostic) {
  if (list.length > MAX_DIAGNOSTICS) return;
  list.push(normalizeDiagnostic(diagnostic));
}

function lintJavaScript(content, language, ast, isCommonJs = false) {
  if (language !== 'javascript' && language !== 'jsx') return [];
  try {
    if (!eslintLinter) eslintLinter = new Linter();
    const sourceType =
      ast && ast.program && ast.program.sourceType === 'module'
        ? 'module'
        : isCommonJs
          ? 'commonjs'
          : 'script';
    const messages = eslintLinter.verify(content, ESLINT_CONFIGS[sourceType], {
      filename: language === 'jsx' ? 'inline.jsx' : 'inline.js',
    });
    return messages.map((message) => ({
      severity: message.severity === 1 ? 'warning' : 'error',
      line: message.line || 1,
      column: message.column || 1,
      message: message.fatal
        ? String(message.message || 'Parsing error').replace(/^Parsing error:\s*/i, '')
        : String(message.message || 'ESLint error'),
      code: message.ruleId || (message.fatal ? 'eslint_parse_error' : 'eslint'),
    }));
  } catch {
    return [];
  }
}

function checkJavaScript(content, language, filePath) {
  const plugins = [];
  if (language === 'javascript' || language === 'jsx') plugins.push('jsx');
  if (language === 'typescript' || language === 'tsx') plugins.push('typescript');
  if (language === 'tsx') plugins.push('jsx');
  const isCommonJs = extname(filePath).toLowerCase() === '.cjs';
  let ast;
  try {
    ast = babelParser.parse(content, {
      sourceType: 'unambiguous',
      plugins,
      allowReturnOutsideFunction: isCommonJs,
      errorRecovery: false,
    });
  } catch (error) {
    if (!error || (!error.loc && error.code !== 'BABEL_PARSER_SYNTAX_ERROR')) throw error;
    const loc = error.loc || { line: 1, column: 0 };
    return [
      {
        severity: 'error',
        line: loc.line || 1,
        column: (loc.column || 0) + 1,
        message: String(error.message || 'JavaScript syntax error').replace(/\s*\(\d+:\d+\)$/, ''),
        code: error.reasonCode || 'syntax_error',
      },
    ];
  }
  return lintJavaScript(content, language, ast, isCommonJs);
}

function checkJson(content) {
  try {
    JSON.parse(content);
    return [];
  } catch (error) {
    const rawMessage = String((error && error.message) || 'Invalid JSON');
    let line;
    let column;
    const lineMatch = rawMessage.match(/line (\d+) column (\d+)/i);
    if (lineMatch) {
      line = Number(lineMatch[1]);
      column = Number(lineMatch[2]);
    } else {
      const positionMatch = rawMessage.match(/at position (\d+)/i);
      let offset = positionMatch ? Number(positionMatch[1]) : null;
      if (offset === null) {
        const jsoncErrors = [];
        parseJsonc(content, jsoncErrors, { allowTrailingComma: false, disallowComments: true });
        offset = jsoncErrors.length ? jsoncErrors[0].offset : content.length;
      }
      ({ line, column } = offsetToLineCol(content, offset));
    }
    const message = rawMessage
      .replace(/\s+in JSON at position \d+.*$/i, '')
      .replace(/\s*\(\s*line \d+ column \d+\s*\)\s*$/i, '')
      .trim();
    return [
      {
        severity: 'error',
        line,
        column,
        message: message || 'Invalid JSON',
        code: 'json_parse_error',
      },
    ];
  }
}

const JSONC_ERROR_MESSAGES = {
  InvalidSymbol: 'Invalid symbol',
  InvalidNumberFormat: 'Invalid number format',
  PropertyNameExpected: 'Expected a property name',
  ValueExpected: 'Expected a value',
  ColonExpected: 'Expected ":"',
  CommaExpected: 'Expected ","',
  CloseBraceExpected: 'Expected "}"',
  CloseBracketExpected: 'Expected "]"',
  EndOfFileExpected: 'Expected end of file',
  InvalidCommentToken: 'Invalid comment token',
  UnexpectedEndOfComment: 'Unexpected end of comment',
  UnexpectedEndOfString: 'Unexpected end of string',
  UnexpectedEndOfNumber: 'Unexpected end of number',
  InvalidUnicode: 'Invalid Unicode escape',
  InvalidEscapeCharacter: 'Invalid escape character',
  InvalidCharacter: 'Invalid character',
};

function checkJsonc(content) {
  const errors = [];
  parseJsonc(content, errors, { allowTrailingComma: true, disallowComments: false });
  return errors.map((error) => {
    const code = printParseErrorCode(error.error);
    const { line, column } = offsetToLineCol(content, error.offset);
    return {
      severity: 'error',
      line,
      column,
      message: JSONC_ERROR_MESSAGES[code] || code || 'Invalid JSONC',
      code,
    };
  });
}

let htmlValidator = null;

function htmlAttribute(attrs, name) {
  const pattern = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, 'i');
  const match = pattern.exec(attrs);
  if (!match) return null;
  return match[1] ?? match[2] ?? match[3] ?? '';
}

function embeddedScriptLanguage(attrs) {
  if (htmlAttribute(attrs, 'src') !== null) return null;
  const type = htmlAttribute(attrs, 'type');
  if (type === null || !type.trim()) return 'javascript';
  switch (type.trim().toLowerCase()) {
    case 'text/javascript':
    case 'application/javascript':
    case 'text/ecmascript':
    case 'application/ecmascript':
      return 'javascript';
    case 'module':
    case 'text/jsx':
      return 'jsx';
    case 'text/typescript':
      return 'typescript';
    case 'text/tsx':
      return 'tsx';
    default:
      return null;
  }
}

function extractHtmlEmbeddedBlocks(content) {
  const blocks = [];
  let index = 0;
  while (index < content.length) {
    const lt = content.indexOf('<', index);
    if (lt === -1) break;
    if (content.startsWith('<!--', lt)) {
      const commentEnd = content.indexOf('-->', lt + 4);
      index = commentEnd === -1 ? content.length : commentEnd + 3;
      continue;
    }
    const tagMatch = content.slice(lt).match(/^<([a-zA-Z][\w:-]*)/);
    if (!tagMatch) {
      index = lt + 1;
      continue;
    }
    const tagName = tagMatch[1].toLowerCase();
    let tagEnd = lt + tagMatch[0].length;
    let quote = null;
    for (; tagEnd < content.length; tagEnd += 1) {
      const ch = content[tagEnd];
      if (quote) {
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '>') {
        break;
      }
    }
    if (tagEnd >= content.length) break;
    if (tagName !== 'script' && tagName !== 'style') {
      index = tagEnd + 1;
      continue;
    }
    const attrs = content.slice(lt + tagMatch[0].length, tagEnd);
    const closePattern = new RegExp(`</${tagName}\\s*>`, 'ig');
    closePattern.lastIndex = tagEnd + 1;
    const close = closePattern.exec(content);
    const contentStart = tagEnd + 1;
    const contentEnd = close ? close.index : content.length;
    blocks.push({
      tag: tagName,
      attrs,
      text: content.slice(contentStart, contentEnd),
      start: contentStart,
    });
    index = close ? closePattern.lastIndex : content.length;
  }
  return blocks;
}

function offsetToPosition(text, offset) {
  const bounded = Math.max(0, Math.min(Number.isFinite(offset) ? offset : 0, text.length));
  let line = 1;
  let column = 1;
  for (let index = 0; index < bounded; index += 1) {
    if (text.charCodeAt(index) === 10) {
      line += 1;
      column = 1;
    } else {
      column += 1;
    }
  }
  return { line, column };
}

function shiftEmbeddedDiagnostics(diagnostics, content, start, label) {
  const base = offsetToPosition(content, start);
  return diagnostics.map((diagnostic) => {
    const line = diagnostic.line || 1;
    return {
      ...diagnostic,
      line: base.line + line - 1,
      column: line === 1 ? base.column + (diagnostic.column || 1) - 1 : diagnostic.column || 1,
      message: `${label}: ${diagnostic.message}`,
      code: diagnostic.code ? `html-${label.toLowerCase().replace(/\s+/g, '-')}:${diagnostic.code}` : undefined,
    };
  });
}

function checkHtmlEmbedded(content) {
  const diagnostics = [];
  for (const block of extractHtmlEmbeddedBlocks(content)) {
    if (!block.text.trim()) continue;
    if (block.tag === 'script') {
      const language = embeddedScriptLanguage(block.attrs);
      if (!language) continue;
      diagnostics.push(...shiftEmbeddedDiagnostics(checkJavaScript(block.text, language), content, block.start, 'Inline script'));
    } else {
      diagnostics.push(...shiftEmbeddedDiagnostics(checkCss(block.text), content, block.start, 'Inline style'));
    }
  }
  return diagnostics;
}

function checkHtml(content) {
  if (!htmlValidator) {
    htmlValidator = new HtmlValidate({ extends: ['html-validate:recommended'], root: true });
  }
  const report = htmlValidator.validateStringSync(content);
  const diagnostics = [];
  for (const result of report.results || []) {
    for (const message of result.messages || []) {
      diagnostics.push({
        severity: message.severity === 1 ? 'warning' : 'error',
        line: message.line || 1,
        column: message.column || 1,
        message: message.message || 'HTML validation error',
        code: message.ruleId,
      });
    }
  }
  diagnostics.push(...checkHtmlEmbedded(content));
  return diagnostics;
}

function checkCss(content) {
  try {
    postcss.parse(content);
    return [];
  } catch (error) {
    return [
      {
        severity: 'error',
        line: (error && error.line) || 1,
        column: (error && error.column) || 1,
        message: String((error && (error.reason || error.message)) || 'CSS syntax error'),
        code: 'css_syntax_error',
      },
    ];
  }
}

function checkPython(content) {
  const tree = pythonParser.parse(content);
  const diagnostics = [];
  tree.iterate({
    enter(node) {
      if (!node.type.isError) return;
      const { line, column } = offsetToLineCol(content, node.from);
      let message = 'Python syntax error';
      if (node.to > node.from) {
        const snippet = content.slice(node.from, Math.min(node.to, node.from + 30));
        message = `Unexpected syntax near ${JSON.stringify(snippet)}`;
      }
      pushDiagnostic(diagnostics, {
        severity: 'error',
        line,
        column,
        message,
        code: 'python_syntax_error',
      });
    },
  });
  return diagnostics;
}

function checkYaml(content) {
  const doc = YAML.parseDocument(content);
  const diagnostics = [];
  for (const error of doc.errors || []) {
    const pos = (error.linePos && error.linePos[0]) || { line: 1, col: 1 };
    let message = String(error.message || 'YAML syntax error').split('\n')[0];
    message = message.replace(/\s+at line \d+, column \d+:?$/i, '').trim();
    pushDiagnostic(diagnostics, {
      severity: 'error',
      line: pos.line || 1,
      column: pos.col || 1,
      message: message || 'YAML syntax error',
      code: error.code || 'yaml_syntax_error',
    });
  }
  for (const warning of doc.warnings || []) {
    const pos = (warning.linePos && warning.linePos[0]) || { line: 1, col: 1 };
    let message = String(warning.message || 'YAML warning').split('\n')[0];
    message = message.replace(/\s+at line \d+, column \d+:?$/i, '').trim();
    pushDiagnostic(diagnostics, {
      severity: 'warning',
      line: pos.line || 1,
      column: pos.col || 1,
      message: message || 'YAML warning',
      code: warning.code || 'yaml_warning',
    });
  }
  return diagnostics;
}

function checkXml(content) {
  const diagnostics = [];
  const addError = (error) => {
    const raw = String((error && error.message) || error || 'XML syntax error');
    const match = raw.match(/^(\d+):(\d+):\s*(.*)$/);
    if (match) {
      pushDiagnostic(diagnostics, {
        severity: 'error',
        line: Number(match[1]),
        column: Number(match[2]),
        message: match[3] || 'XML syntax error',
        code: 'xml_syntax_error',
      });
    } else {
      pushDiagnostic(diagnostics, {
        severity: 'error',
        line: 1,
        column: 1,
        message: raw,
        code: 'xml_syntax_error',
      });
    }
  };
  const parser = new SaxesParser({ xmlns: true });
  parser.on('error', addError);
  try {
    parser.write(content);
    parser.close();
  } catch (error) {
    if (!diagnostics.length || diagnostics[diagnostics.length - 1].message !== String(error.message || error)) {
      addError(error);
    }
  }
  return diagnostics;
}

function checkCsv(content, delimiter) {
  const diagnostics = [];
  let index = content.charCodeAt(0) === 0xfeff ? 1 : 0;
  let row = 1;
  let line = 1;
  let column = 1;
  let rowStartLine = 1;
  let fieldCount = 0;
  let expectedFields = null;
  let atFieldStart = true;
  let inQuotes = false;
  let afterQuote = false;
  let rowHasContent = false;
  let quoteLine = 1;
  let quoteColumn = 1;

  const recordRow = () => {
    if (expectedFields === null) {
      expectedFields = fieldCount;
    } else if (fieldCount !== expectedFields) {
      pushDiagnostic(diagnostics, {
        severity: 'error',
        line: rowStartLine,
        column: 1,
        message: `Row ${row} has ${fieldCount} field${fieldCount === 1 ? '' : 's'}; expected ${expectedFields}.`,
        code: 'csv_field_count',
      });
    }
  };

  while (index < content.length) {
    const ch = content[index];
    if (inQuotes) {
      if (ch === '"') {
        if (content[index + 1] === '"') {
          index += 2;
          column += 2;
        } else {
          index += 1;
          column += 1;
          inQuotes = false;
          afterQuote = true;
        }
      } else if (ch === '\r' || ch === '\n') {
        index += ch === '\r' && content[index + 1] === '\n' ? 2 : 1;
        line += 1;
        column = 1;
        rowHasContent = true;
      } else {
        index += 1;
        column += 1;
      }
      continue;
    }

    if (afterQuote) {
      if (ch === delimiter) {
        fieldCount += 1;
        atFieldStart = true;
        afterQuote = false;
        index += 1;
        column += 1;
        continue;
      }
      if (ch === '\r' || ch === '\n') {
        fieldCount += 1;
        recordRow();
        const newlineLength = ch === '\r' && content[index + 1] === '\n' ? 2 : 1;
        index += newlineLength;
        row += 1;
        line += 1;
        column = 1;
        fieldCount = 0;
        atFieldStart = true;
        afterQuote = false;
        rowHasContent = false;
        rowStartLine = line;
        continue;
      }
      pushDiagnostic(diagnostics, {
        severity: 'error',
        line,
        column,
        message: 'Unexpected character after closing quote.',
        code: 'csv_after_quote',
      });
      afterQuote = false;
      atFieldStart = false;
      rowHasContent = true;
      index += 1;
      column += 1;
      continue;
    }

    if (ch === '"' && atFieldStart) {
      inQuotes = true;
      afterQuote = false;
      atFieldStart = false;
      rowHasContent = true;
      quoteLine = line;
      quoteColumn = column;
      index += 1;
      column += 1;
      continue;
    }
    if (ch === '"') {
      pushDiagnostic(diagnostics, {
        severity: 'error',
        line,
        column,
        message: 'Unexpected quote inside an unquoted field.',
        code: 'csv_unexpected_quote',
      });
      atFieldStart = false;
      rowHasContent = true;
      index += 1;
      column += 1;
      continue;
    }
    if (ch === delimiter) {
      fieldCount += 1;
      atFieldStart = true;
      rowHasContent = true;
      index += 1;
      column += 1;
      continue;
    }
    if (ch === '\r' || ch === '\n') {
      fieldCount += 1;
      recordRow();
      const newlineLength = ch === '\r' && content[index + 1] === '\n' ? 2 : 1;
      index += newlineLength;
      row += 1;
      line += 1;
      column = 1;
      fieldCount = 0;
      atFieldStart = true;
      afterQuote = false;
      rowHasContent = false;
      rowStartLine = line;
      continue;
    }
    atFieldStart = false;
    rowHasContent = true;
    index += 1;
    column += 1;
  }

  if (inQuotes) {
    pushDiagnostic(diagnostics, {
      severity: 'error',
      line: quoteLine,
      column: quoteColumn,
      message: 'Unterminated quoted field.',
      code: 'csv_unterminated_quote',
    });
  }
  if (inQuotes || afterQuote || rowHasContent || fieldCount > 0) {
    fieldCount += 1;
    recordRow();
  }
  return diagnostics;
}

function runParser(language, content, filePath) {
  switch (language) {
    case 'javascript':
    case 'jsx':
    case 'typescript':
    case 'tsx':
      return checkJavaScript(content, language, filePath);
    case 'json':
      return checkJson(content);
    case 'jsonc':
      return checkJsonc(content);
    case 'html':
      return checkHtml(content);
    case 'css':
      return checkCss(content);
    case 'python':
      return checkPython(content);
    case 'yaml':
      return checkYaml(content);
    case 'xml':
    case 'svg':
      return checkXml(content);
    case 'csv':
      return checkCsv(content, ',');
    case 'tsv':
      return checkCsv(content, '\t');
    default:
      throw new SyntaxCheckError(`Unsupported syntax language "${language}".`, 'unsupported_language');
  }
}

function checkSyntax({ path: filePath, content, language: requestedLanguage } = {}) {
  if (typeof content !== 'string') {
    throw new SyntaxCheckError('File content must be text.', 'invalid_content');
  }
  const language = resolveLanguage(filePath, requestedLanguage);
  const label = LANGUAGE_LABELS[language];
  const rawDiagnostics = runParser(language, content, filePath) || [];
  const errorCount = rawDiagnostics.filter((item) => item.severity !== 'warning').length;
  const warningCount = rawDiagnostics.filter((item) => item.severity === 'warning').length;
  const sorted = rawDiagnostics
    .map(normalizeDiagnostic)
    .sort((a, b) => a.line - b.line || a.column - b.column || (a.severity === 'error' ? -1 : 1));
  const diagnostics = sorted.slice(0, MAX_DIAGNOSTICS);
  return {
    language,
    label,
    errorCount,
    warningCount,
    diagnostics,
    truncated: sorted.length > MAX_DIAGNOSTICS,
  };
}

function formatSyntaxResult(relPath, result) {
  const errors = `${result.errorCount} error${result.errorCount === 1 ? '' : 's'}`;
  const warnings = `${result.warningCount} warning${result.warningCount === 1 ? '' : 's'}`;
  const counts = result.warningCount ? `${errors}, ${warnings}` : errors;
  const lines = [];
  if (result.errorCount) {
    lines.push(`Syntax check failed: ${relPath} (${result.label}) — ${counts}`);
  } else if (result.warningCount) {
    lines.push(`Syntax check passed with warnings: ${relPath} (${result.label}) — ${counts}`);
  } else {
    lines.push(`Syntax check passed: ${relPath} (${result.label})`);
  }
  for (const diagnostic of result.diagnostics) {
    const code = diagnostic.code ? ` [${diagnostic.code}]` : '';
    lines.push(`${relPath}:${diagnostic.line}:${diagnostic.column}: ${diagnostic.severity}: ${diagnostic.message}${code}`);
  }
  if (result.truncated) {
    lines.push(`[Diagnostics truncated after ${MAX_DIAGNOSTICS}.]`);
  }
  return lines.join('\n');
}

module.exports = {
  checkSyntax,
  formatSyntaxResult,
  resolveLanguage,
  SyntaxCheckError,
  MAX_DIAGNOSTICS,
  SUPPORTED_LANGUAGE_NAMES,
};
