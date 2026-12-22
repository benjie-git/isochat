'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  Workspace,
  WorkspaceError,
  resolveWorkspaceInput,
  workspaceAccessWarning,
  inspectWorkspaceInput,
} = require('../lib/workspace');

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

test('readBytes reads sandboxed binary files and preserves attachment limits', async () => {
  const { base, root, outside, ws } = makeWorkspace();
  try {
    await ws.init();
    const bytes = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x00, 0xff]);
    fs.writeFileSync(path.join(root, 'binary.dat'), bytes);
    fs.writeFileSync(path.join(outside, 'secret.dat'), 'secret');
    fs.symlinkSync(path.join(outside, 'secret.dat'), path.join(root, 'escape.dat'));
    fs.writeFileSync(path.join(root, 'outside-name.dat'), 'inside');

    const read = await ws.readBytes({ path: 'binary.dat' });
    assert.deepEqual(read, bytes);
    await assert.rejects(ws.readFile({ path: 'binary.dat' }), (error) => error.code === 'binary_file');
    await assert.rejects(ws.readBytes({ path: '../outside/secret.dat' }), (error) => error instanceof WorkspaceError && error.code === 'outside_workspace');
    await assert.rejects(ws.readBytes({ path: 'escape.dat' }), (error) => error instanceof WorkspaceError && error.code === 'outside_workspace');
    await assert.rejects(ws.readBytes({ path: 'binary.dat', maxBytes: 3 }), (error) => error.code === 'file_too_large');
    await assert.rejects(ws.readBytes({ path: 'outside-name.dat', maxBytes: 2 }), (error) => error.code === 'file_too_large');

    fs.linkSync(path.join(root, 'outside-name.dat'), path.join(root, 'hardlink.dat'));
    await assert.rejects(ws.readBytes({ path: 'hardlink.dat' }), (error) => error.code === 'outside_workspace');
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
  assert.throws(() => resolveWorkspaceInput('/Users', { home, defaultRoot }), /parent folder/);
  assert.throws(() => resolveWorkspaceInput('/Users/tester/..', { home, defaultRoot }), /parent folder/);
  assert.throws(() => resolveWorkspaceInput('~/..', { home, defaultRoot }), /parent folder/);
});

test('workspace access warnings flag broad folders and stay quiet for the default', () => {
  const home = '/Users/tester';
  const defaultRoot = '/Users/tester/Documents/isochat';
  assert.equal(workspaceAccessWarning(defaultRoot, { home }), '');
  assert.equal(workspaceAccessWarning('/Users/tester/Documents/work/isochat', { home }), '');
  assert.match(workspaceAccessWarning('/Users/tester/Documents', { home }), /top-level folder/);
  assert.match(workspaceAccessWarning('/Users/tester/isochat', { home }), /top-level folder/);
  assert.match(workspaceAccessWarning('/tmp/workspace', { home }), /outside your home directory/);
  assert.match(workspaceAccessWarning('/Volumes/Data', { home }), /outside your home directory/);
});

test('inspectWorkspaceInput catches symlinks to home or root and rejects files', async () => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'isochat-inspect-')));
  try {
    const home = path.join(base, 'home');
    const documents = path.join(home, 'Documents');
    const defaultRoot = path.join(documents, 'isochat');
    fs.mkdirSync(defaultRoot, { recursive: true });
    const linkHome = path.join(base, 'link-home');
    const linkDocuments = path.join(base, 'link-documents');
    const linkRoot = path.join(base, 'link-root');
    const linkAncestor = path.join(base, 'link-ancestor');
    fs.symlinkSync(home, linkHome);
    fs.symlinkSync(documents, linkDocuments);
    fs.symlinkSync('/', linkRoot);
    fs.symlinkSync(base, linkAncestor);

    await assert.rejects(inspectWorkspaceInput(linkHome, { home, defaultRoot }), WorkspaceError);
    await assert.rejects(inspectWorkspaceInput(linkRoot, { home, defaultRoot }), WorkspaceError);
    await assert.rejects(inspectWorkspaceInput(linkAncestor, { home, defaultRoot }), WorkspaceError);

    const ok = await inspectWorkspaceInput('~/Documents/isochat', { home, defaultRoot });
    assert.equal(ok.workspace, defaultRoot);
    assert.equal(ok.warning, '');

    const linked = await inspectWorkspaceInput(linkDocuments, { home, defaultRoot });
    assert.equal(linked.workspace, documents);

    const broad = await inspectWorkspaceInput('~/Documents', { home, defaultRoot });
    assert.match(broad.warning, /top-level folder/);

    const outside = await inspectWorkspaceInput(path.join(base, 'outside'), { home, defaultRoot });
    assert.match(outside.warning, /outside your home directory/);

    const file = path.join(base, 'not-a-folder');
    fs.writeFileSync(file, 'x');
    await assert.rejects(inspectWorkspaceInput(file, { home, defaultRoot }), /not a folder/);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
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
