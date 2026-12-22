'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Workspace, WorkspaceError, resolveWorkspaceInput } = require('../lib/workspace');

function makeWorkspace() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'isochat-ws-'));
  const root = path.join(base, 'workspace');
  const outside = path.join(base, 'outside');
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  return { base, root, outside, ws: new Workspace(root) };
}

function cleanup(base) {
  fs.rmSync(base, { recursive: true, force: true });
}

test('write, read, edit, list and search inside workspace', async () => {
  const { base, root, ws } = makeWorkspace();
  try {
    await ws.init();
    const created = await ws.writeFile({ path: 'notes/hello.md', content: '# Hello\n\nWorld\n' });
    assert.match(created, /^Created notes\/hello\.md/);
    assert.equal(fs.readFileSync(path.join(root, 'notes/hello.md'), 'utf8'), '# Hello\n\nWorld\n');

    const read = await ws.readFile({ path: 'notes/hello.md' });
    assert.equal(read, '1\t# Hello\n2\t\n3\tWorld');

    const paged = await ws.readFile({ path: 'notes/hello.md', offset: 2, limit: 1 });
    assert.match(paged, /^2\t/);
    assert.match(paged, /Showing lines 2-2 of 3\. Use offset=3/);

    const listed = await ws.listFiles({ path: '', depth: 3 });
    assert.match(listed, /notes\//);
    assert.match(listed, /hello\.md \(15 bytes\)/);

    const searched = await ws.searchFiles({ pattern: 'Wor', path: '', include: '*.md' });
    assert.equal(searched, 'notes/hello.md:3: World');
    assert.match(await ws.searchFiles({ pattern: 'WORLD', path: '' }), /No matches/);

    const edited = await ws.editFile({ path: 'notes/hello.md', old_string: 'World', new_string: 'There' });
    assert.match(edited, /replaced 1 occurrence/);
    assert.equal(fs.readFileSync(path.join(root, 'notes/hello.md'), 'utf8'), '# Hello\n\nThere\n');
  } finally {
    cleanup(base);
  }
});

test('edit rejects missing and ambiguous matches, supports replace_all and CRLF', async () => {
  const { base, root, ws } = makeWorkspace();
  try {
    await ws.init();
    fs.writeFileSync(path.join(root, 'dup.txt'), 'foo\r\nfoo\r\nbar\r\n');
    await assert.rejects(
      ws.editFile({ path: 'dup.txt', old_string: 'foo', new_string: 'baz' }),
      (error) => error instanceof WorkspaceError && error.code === 'ambiguous_match' && /2 locations/.test(error.message),
    );
    const replaced = await ws.editFile({ path: 'dup.txt', old_string: 'foo', new_string: 'baz', replace_all: true });
    assert.match(replaced, /replaced 2 occurrences/);
    assert.equal(fs.readFileSync(path.join(root, 'dup.txt'), 'utf8'), 'baz\r\nbaz\r\nbar\r\n');

    await assert.rejects(
      ws.editFile({ path: 'dup.txt', old_string: 'nope', new_string: 'x' }),
      (error) => error instanceof WorkspaceError && error.code === 'no_match',
    );

    fs.writeFileSync(path.join(root, 'crlf.txt'), 'one\r\ntwo\r\n');
    await ws.editFile({ path: 'crlf.txt', old_string: 'one\ntwo', new_string: 'one\nthree' });
    assert.equal(fs.readFileSync(path.join(root, 'crlf.txt'), 'utf8'), 'one\r\nthree\r\n');
  } finally {
    cleanup(base);
  }
});

test('sandbox blocks traversal, absolute paths, and symlink escapes', async () => {
  const { base, root, outside, ws } = makeWorkspace();
  try {
    await ws.init();
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret');
    fs.symlinkSync(outside, path.join(root, 'escape'));
    fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(root, 'secret-link.txt'));
    fs.symlinkSync(path.join(root, 'inside.txt'), path.join(root, 'inside-link.txt'));
    fs.writeFileSync(path.join(root, 'inside.txt'), 'inside');

    const rejectsOutside = (promise) => assert.rejects(promise, (error) => error instanceof WorkspaceError && error.code === 'outside_workspace');

    await rejectsOutside(ws.readFile({ path: '../outside/secret.txt' }));
    await rejectsOutside(ws.readFile({ path: '/etc/passwd' }));
    await rejectsOutside(ws.readFile({ path: 'escape/secret.txt' }));
    await rejectsOutside(ws.readFile({ path: 'secret-link.txt' }));
    assert.equal(await ws.readFile({ path: 'inside-link.txt' }), '1\tinside');
    await rejectsOutside(ws.writeFile({ path: 'escape/new.txt', content: 'x' }));
    await rejectsOutside(ws.writeFile({ path: 'secret-link.txt', content: 'x' }));
    await rejectsOutside(ws.listFiles({ path: 'escape' }));
    await rejectsOutside(ws.searchFiles({ pattern: 'secret', path: 'escape' }));

    // Traversal that stays inside is normalized and allowed.
    const inside = await ws.readFile({ path: 'notes/../inside.txt' });
    assert.equal(inside, '1\tinside');

    const listing = await ws.listFiles({ path: '' });
    assert.match(listing, /escape -> \[symlink, not followed\]/);

    // Writing a new nested file creates directories inside the root.
    await ws.writeFile({ path: 'a/b/c.txt', content: 'nested' });
    assert.equal(fs.readFileSync(path.join(root, 'a/b/c.txt'), 'utf8'), 'nested');
    assert.equal(fs.existsSync(path.join(outside, 'new.txt')), false);
  } finally {
    cleanup(base);
  }
});

test('rejects symlinked parent directory for new files', async () => {
  const { base, root, outside, ws } = makeWorkspace();
  try {
    await ws.init();
    fs.symlinkSync(outside, path.join(root, 'out'));
    await assert.rejects(
      ws.writeFile({ path: 'out/file.txt', content: 'x' }),
      (error) => error instanceof WorkspaceError && error.code === 'outside_workspace',
    );
    assert.equal(fs.existsSync(path.join(outside, 'file.txt')), false);
  } finally {
    cleanup(base);
  }
});

test('read rejects binary and invalid UTF-8; search skips binary', async () => {
  const { base, root, ws } = makeWorkspace();
  try {
    await ws.init();
    fs.writeFileSync(path.join(root, 'bin.dat'), Buffer.from([0x41, 0x00, 0x42]));
    fs.writeFileSync(path.join(root, 'latin.txt'), Buffer.from([0x41, 0xff, 0x42]));
    fs.writeFileSync(path.join(root, 'text.txt'), 'hello\n');
    await assert.rejects(ws.readFile({ path: 'bin.dat' }), (error) => error.code === 'binary_file');
    await assert.rejects(ws.readFile({ path: 'latin.txt' }), (error) => error.code === 'binary_file');
    assert.equal(await ws.searchFiles({ pattern: 'hello' }), 'text.txt:1: hello');
    assert.equal(await ws.searchFiles({ pattern: 'A' }), 'No matches for /A/.');
  } finally {
    cleanup(base);
  }
});

test('read rejects files over the size limit', async () => {
  const { base, root, ws } = makeWorkspace();
  try {
    await ws.init();
    fs.writeFileSync(path.join(root, 'big.txt'), 'x'.repeat(2 * 1024 * 1024 + 1));
    await assert.rejects(ws.readFile({ path: 'big.txt' }), (error) => error.code === 'file_too_large');
  } finally {
    cleanup(base);
  }
});

test('workspace input resolves ~ and rejects unsafe roots', () => {
  const home = '/Users/tester';
  const defaultRoot = '/Users/tester/Documents/isochat';
  assert.equal(resolveWorkspaceInput('', { home, defaultRoot }), defaultRoot);
  assert.equal(resolveWorkspaceInput('~/Documents/isochat/', { home, defaultRoot }), defaultRoot);
  assert.equal(resolveWorkspaceInput('~/notes/./work', { home, defaultRoot }), '/Users/tester/notes/work');
  assert.equal(resolveWorkspaceInput('/Users/tester/other', { home, defaultRoot }), '/Users/tester/other');
  assert.throws(() => resolveWorkspaceInput('relative/path', { home, defaultRoot }), /absolute folder path/);
  assert.throws(() => resolveWorkspaceInput('~', { home, defaultRoot }), /not the entire home folder/);
  assert.throws(() => resolveWorkspaceInput('/', { home, defaultRoot }), /filesystem root/);
});

test('list skips .git and handles empty directories', async () => {
  const { base, root, ws } = makeWorkspace();
  try {
    await ws.init();
    assert.equal(await ws.listFiles({}), '(empty directory)');
    fs.mkdirSync(path.join(root, '.git'));
    fs.writeFileSync(path.join(root, '.git/config'), 'x');
    fs.writeFileSync(path.join(root, 'readme.md'), 'hi');
    const listing = await ws.listFiles({});
    assert.match(listing, /readme\.md/);
    assert.doesNotMatch(listing, /\.git/);
  } finally {
    cleanup(base);
  }
});
