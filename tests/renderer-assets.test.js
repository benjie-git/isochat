'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const babelParser = require('@babel/parser');
const starterPersonas = require('../lib/starter-personas');

const REPO_ROOT = path.resolve(__dirname, '..');

function collectHtmlAssets() {
  const html = fs.readFileSync(path.join(REPO_ROOT, 'index.html'), 'utf8');
  const assets = [];
  for (const match of html.matchAll(/<link\s+[^>]*rel="stylesheet"[^>]*href="([^"]+)"/g)) {
    assets.push(match[1]);
  }
  for (const match of html.matchAll(/<script\s+[^>]*src="([^"]+)"/g)) {
    assets.push(match[1]);
  }
  return assets;
}

test('all stylesheets and scripts referenced by index.html exist and are synced for iOS', () => {
  const assets = collectHtmlAssets();
  assert.ok(assets.length >= 10, 'expected renderer assets in index.html');

  const syncScript = fs.readFileSync(path.join(REPO_ROOT, 'ios', 'scripts', 'sync-web.mjs'), 'utf8');

  for (const rel of assets) {
    assert.ok(!/^https?:\/\//i.test(rel), `unexpected remote asset in index.html: ${rel}`);
    const full = path.join(REPO_ROOT, rel);
    assert.ok(fs.existsSync(full), `missing asset referenced by index.html: ${rel}`);

    // Verify sync-web.mjs references either the exact path or the lib/-relative path.
    const libRel = rel.startsWith('lib/') ? rel.slice(4) : rel;
    const isSynced = syncScript.includes(`'${rel}'`) || syncScript.includes(`'${libRel}'`) || rel.startsWith('node_modules/');
    assert.ok(isSynced, `asset ${rel} is referenced by index.html but missing from ios/scripts/sync-web.mjs`);
  }
});

test('lib/app/*.js modules parse cleanly with no duplicate top-level declarations', () => {
  const appScripts = collectHtmlAssets().filter((rel) => rel.startsWith('lib/app/') && rel.endsWith('.js'));
  assert.ok(appScripts.length >= 5, 'expected modular lib/app/*.js scripts');

  const seen = new Map();
  for (const rel of appScripts) {
    const code = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    const ast = babelParser.parse(code, { sourceType: 'script' });
    for (const node of ast.program.body) {
      if (node.type === 'FunctionDeclaration' && node.id) {
        const name = node.id.name;
        assert.ok(!seen.has(name), `duplicate top-level declaration "${name}" in ${rel} (already in ${seen.get(name)})`);
        seen.set(name, rel);
      } else if (node.type === 'ClassDeclaration' && node.id) {
        const name = node.id.name;
        assert.ok(!seen.has(name), `duplicate top-level declaration "${name}" in ${rel} (already in ${seen.get(name)})`);
        seen.set(name, rel);
      } else if (node.type === 'VariableDeclaration') {
        for (const decl of node.declarations) {
          if (decl.id && decl.id.type === 'Identifier') {
            const name = decl.id.name;
            assert.ok(!seen.has(name), `duplicate top-level declaration "${name}" in ${rel} (already in ${seen.get(name)})`);
            seen.set(name, rel);
          }
        }
      }
    }
  }
});

test('starter personas are well-formed and have unique ids', () => {
  assert.ok(Array.isArray(starterPersonas) && starterPersonas.length > 0);
  const seen = new Set();
  for (const persona of starterPersonas) {
    assert.equal(typeof persona.id, 'string');
    assert.ok(persona.id.trim().length > 0);
    assert.ok(!seen.has(persona.id), `duplicate starter persona id: ${persona.id}`);
    seen.add(persona.id);
    assert.equal(typeof persona.name, 'string');
    assert.ok(persona.name.trim().length > 0);
    assert.equal(typeof persona.instructions, 'string');
    assert.ok(persona.instructions.trim().length > 0);
  }
});
