#!/usr/bin/env node
// Regenerate THIRD-PARTY-NOTICES.md from the installed production dependencies,
// plus the bundled Electron, Chromium, and Liberation Sans font notices.
//
// Usage: node scripts/third-party-notices.js

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'THIRD-PARTY-NOTICES.md');

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function findPackageDir(name, from) {
  let dir = from;
  for (;;) {
    const candidate = path.join(dir, 'node_modules', name);
    if (fs.existsSync(path.join(candidate, 'package.json'))) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function licenseFiles(dir) {
  return fs
    .readdirSync(dir)
    .filter((f) => /^(licen[cs]e|copying)(\.(md|txt))?$/i.test(f))
    .sort();
}

function collect() {
  const rootPkg = readJson(path.join(ROOT, 'package.json'));
  const packages = new Map();

  function walk(name, from) {
    const dir = findPackageDir(name, from);
    if (!dir) return;
    const real = fs.realpathSync(dir);
    if (packages.has(real)) return;

    const pkg = readJson(path.join(dir, 'package.json'));
    const licenses = licenseFiles(dir).map((f) => ({
      file: f,
      text: fs.readFileSync(path.join(dir, f), 'utf8').trim(),
    }));
    packages.set(real, {
      name: pkg.name || name,
      version: pkg.version || 'unknown',
      license:
        typeof pkg.license === 'string'
          ? pkg.license
          : pkg.license && pkg.license.type
            ? pkg.license.type
            : Array.isArray(pkg.licenses)
              ? pkg.licenses.map((l) => l.type).filter(Boolean).join(' OR ')
              : 'unknown',
      licenses,
    });

    for (const dep of Object.keys(pkg.dependencies || {})) walk(dep, dir);
  }

  for (const dep of Object.keys(rootPkg.dependencies || {})) walk(dep, ROOT);
  // Also bundled into the iOS syntax-worker.js by ios/scripts/sync-web.mjs.
  walk('eslint-linter-browserify', ROOT);
  return [...packages.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function render() {
  const lines = [];
  lines.push('# Third-Party Notices');
  lines.push('');
  lines.push(
    'isochat is released under the MIT License (see [LICENSE](./LICENSE)). It bundles the following third-party components, each governed by its own license. The full license text of every bundled package is reproduced below.'
  );
  lines.push('');

  // Electron (MIT) + Chromium notices ship inside the packaged framework.
  const electronDir = path.join(ROOT, 'node_modules', 'electron');
  if (fs.existsSync(electronDir)) {
    const electronPkg = readJson(path.join(electronDir, 'package.json'));
    const licensePath = path.join(electronDir, 'dist', 'LICENSE');
    lines.push('## Electron');
    lines.push('');
    lines.push(`Version ${electronPkg.version} — MIT License.`);
    lines.push('');
    if (fs.existsSync(licensePath)) {
      lines.push('```text');
      lines.push(fs.readFileSync(licensePath, 'utf8').trim());
      lines.push('```');
      lines.push('');
    }
    lines.push(
      'The packaged app also includes Chromium and other components whose license texts are included inside `Electron Framework.framework/Resources/` in the built application bundle.'
    );
    lines.push('');
  }

  // Bundled font.
  const fontLicense = path.join(ROOT, 'assets', 'fonts', 'LICENSE_LIBERATION');
  if (fs.existsSync(fontLicense)) {
    lines.push('## Liberation Sans');
    lines.push('');
    lines.push('Bundled font (`assets/fonts/LiberationSans-Regular.ttf`).');
    lines.push('');
    lines.push('```text');
    lines.push(fs.readFileSync(fontLicense, 'utf8').trim());
    lines.push('```');
    lines.push('');
  }

  // npm dependencies.
  const packages = collect();
  lines.push('## npm dependencies');
  lines.push('');
  lines.push(
    '| Package | Version | License |'
  );
  lines.push('| --- | --- | --- |');
  for (const pkg of packages) {
    lines.push(`| ${pkg.name} | ${pkg.version} | ${pkg.license} |`);
  }
  lines.push('');

  for (const pkg of packages) {
    lines.push(`### ${pkg.name} ${pkg.version}`);
    lines.push('');
    lines.push(`License: ${pkg.license}`);
    lines.push('');
    if (pkg.licenses.length === 0) {
      lines.push(
        '*No license file was included with this package; see its package metadata.*'
      );
      lines.push('');
      continue;
    }
    for (const lic of pkg.licenses) {
      lines.push(`#### ${lic.file}`);
      lines.push('');
      lines.push('```text');
      lines.push(lic.text);
      lines.push('```');
      lines.push('');
    }
  }

  return `${lines.join('\n').trimEnd()}\n`;
}

fs.writeFileSync(OUT, render());
console.log(`Wrote ${path.relative(ROOT, OUT)}`);
