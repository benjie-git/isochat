#!/usr/bin/env node
// Copies the shared renderer assets into ios/isochat/Resources/Web so the
// WKWebView can load them from the app bundle, and emits the tool catalogue
// derived from lib/tool-definitions.js so the native side stays in sync with
// the desktop tool contract.

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..');
const outRoot = path.resolve(here, '..', 'isochat', 'Resources', 'Web');

const require = createRequire(import.meta.url);
const { TOOLS } = require(path.join(repoRoot, 'lib', 'tool-definitions.js'));

function copyFile(relSource, relDest = relSource) {
  const src = path.join(repoRoot, relSource);
  const dest = path.join(outRoot, relDest);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
}

fs.rmSync(outRoot, { recursive: true, force: true });
fs.mkdirSync(outRoot, { recursive: true });

copyFile('index.html');
copyFile('styles.css');
for (const file of [
  'starter-skills.js',
  'starter-personas.js',
  'builtin-library.js',
  'shared.js',
  'compaction.js',
  'sanitize.js',
  'agent.js',
  'tokens.js',
  'markdown.js',
  'app/core.js',
  'app/storage.js',
  'app/libraries.js',
  'app/sidebar.js',
  'app/render.js',
  'app/chat.js',
  'app/composer.js',
  'app/agent.js',
  'app/dialogs.js',
  'app/boot.js',
]) {
  copyFile(path.join('lib', file));
}
copyFile(path.join('node_modules', '@highlightjs', 'cdn-assets', 'highlight.min.js'));

// file_check_syntax runs in a Web Worker using the same JS parsers as desktop.
// esbuild turns lib/syntax.js and its dependencies into a browser bundle
// loaded from the same local origin as the renderer.
await build({
  entryPoints: [path.join(here, 'syntax-worker.js')],
  outfile: path.join(outRoot, 'syntax-worker.js'),
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: ['safari16'],
  alias: {
    // Force jsonc-parser's ESM build; its UMD wrapper uses dynamic require(),
    // which esbuild cannot statically bundle for a browser worker.
    'jsonc-parser': path.join(repoRoot, 'node_modules', 'jsonc-parser', 'lib', 'esm', 'main.js'),
    // ESLint's universal build still imports node:path; use the pre-bundled
    // browser Linter so the worker can run the same rules as desktop.
    'eslint/universal': path.join(repoRoot, 'node_modules', 'eslint-linter-browserify', 'linter.min.js'),
  },
  minify: true,
  legalComments: 'none',
  logLevel: 'silent',
});

// The native ToolRunner reads this file to return tool schemas to the
// renderer (and to decide which tools are available for the settings flags).
const toolsJson = TOOLS.map((tool) => ({
  groups: Array.isArray(tool.groups) ? tool.groups : [tool.group],
  definition: tool.definition,
}));
fs.writeFileSync(
  path.join(outRoot, 'tool-definitions.json'),
  `${JSON.stringify(toolsJson, null, 2)}\n`,
);

console.log(`Synced web assets to ${path.relative(repoRoot, outRoot)}`);
