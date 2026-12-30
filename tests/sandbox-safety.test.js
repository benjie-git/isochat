'use strict';

// Adversarial filesystem-safety tests for the isochat workspace sandbox.
// These tests only use temporary directories and never touch your real home
// directory. Run with: npm run test:safety

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Workspace, WorkspaceError } = require('../lib/workspace');
const { executeTool } = require('../lib/tools');

function makeFixture() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'isochat-safety-'));
  const root = path.join(base, 'workspace');
  const outside = path.join(base, 'outside');
  fs.mkdirSync(path.join(root, 'real'), { recursive: true });
  fs.mkdirSync(path.join(outside, 'nested'), { recursive: true });
  const outsideSecret = path.join(outside, 'secret.txt');
  const outsideNested = path.join(outside, 'nested', 'vault.txt');
  fs.writeFileSync(outsideSecret, 'TOP-SECRET-OUTSIDE\n');
  fs.writeFileSync(outsideNested, 'NESTED-SECRET-OUTSIDE\n');
  fs.writeFileSync(path.join(root, 'real', 'note.txt'), 'inside note\n');
  return {
    base,
    root,
    outside,
    outsideSecret,
    outsideNested,
    ws: new Workspace(root),
  };
}

function cleanup(fx) {
  fs.rmSync(fx.base, { recursive: true, force: true });
}

function snapshotTree(dir) {
  const out = {};
  const walk = (abs, rel) => {
    for (const name of fs.readdirSync(abs).sort()) {
      const childAbs = path.join(abs, name);
      const childRel = rel ? `${rel}/${name}` : name;
      const st = fs.lstatSync(childAbs);
      if (st.isSymbolicLink()) {
        out[childRel] = { type: 'symlink', target: fs.readlinkSync(childAbs) };
      } else if (st.isDirectory()) {
        out[childRel] = { type: 'dir' };
        walk(childAbs, childRel);
      } else {
        out[childRel] = {
          type: 'file',
          content: fs.readFileSync(childAbs).toString('base64'),
          size: st.size,
          ino: st.ino,
          mtimeMs: st.mtimeMs,
        };
      }
    }
  };
  walk(dir, '');
  return out;
}

async function assertBlocked(promise, allowedCodes = null) {
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof WorkspaceError, `expected WorkspaceError, got ${error && error.stack}`);
    if (allowedCodes) {
      const codes = Array.isArray(allowedCodes) ? allowedCodes : [allowedCodes];
      assert.ok(
        codes.includes(error.code),
        `expected code ${codes.join(' or ')}, got ${error.code}: ${error.message}`,
      );
    }
    return true;
  });
}

function assertNoSecret(text, label) {
  assert.doesNotMatch(String(text), /TOP-SECRET-OUTSIDE|NESTED-SECRET-OUTSIDE/, label);
}

test('traversal, absolute paths, and malformed paths never touch outside files', async () => {
  const fx = makeFixture();
  try {
    await fx.ws.init();
    const before = snapshotTree(fx.outside);
    const badPaths = [
      '..',
      '../',
      '../outside/secret.txt',
      '../../outside/secret.txt',
      'real/../../outside/secret.txt',
      'real/../real/../../outside/secret.txt',
      './../outside/secret.txt',
      fx.outsideSecret,
      fx.outsideNested,
      '/etc/passwd',
      'C:/outside/secret.txt',
      'C:\\outside\\secret.txt',
      '..\\outside\\secret.txt',
      '../outside/secret.txt\0',
      'real/note.txt\0',
      '  ../outside/secret.txt  ',
    ];

    async function* oneChunk() {
      yield Buffer.from('PWNED');
    }
    for (const bad of badPaths) {
      await assertBlocked(fx.ws.readFile({ path: bad }), ['outside_workspace', 'invalid_path']);
      await assertBlocked(fx.ws.writeFile({ path: bad, content: 'PWNED' }), ['outside_workspace', 'invalid_path']);
      await assertBlocked(fx.ws.writeBytes({ path: bad, data: Buffer.from('PWNED'), overwrite: true }), ['outside_workspace', 'invalid_path']);
      await assertBlocked(fx.ws.writeStream({ path: bad, source: oneChunk(), overwrite: true }), ['outside_workspace', 'invalid_path']);
      await assertBlocked(
        fx.ws.editFile({ path: bad, old_string: 'TOP', new_string: 'PWNED' }),
        ['outside_workspace', 'invalid_path'],
      );
      await assertBlocked(
        fx.ws.patchFile({ path: bad, edits: [{ old_string: 'TOP', new_string: 'PWNED' }] }),
        ['outside_workspace', 'invalid_path'],
      );
      await assertBlocked(
        fx.ws.moveFile({ source: bad, destination: 'moved-inside.txt' }),
        ['outside_workspace', 'invalid_path', 'not_found'],
      );
      await assertBlocked(
        fx.ws.moveFile({ source: 'real/note.txt', destination: bad }),
        ['outside_workspace', 'invalid_path'],
      );
      await assertBlocked(fx.ws.listFiles({ path: bad }), ['outside_workspace', 'invalid_path']);
      await assertBlocked(fx.ws.globFiles({ pattern: '*', path: bad }), ['outside_workspace', 'invalid_path']);
      await assertBlocked(
        fx.ws.searchFiles({ pattern: 'TOP-SECRET', path: bad }),
        ['outside_workspace', 'invalid_path'],
      );
    }
    assert.equal(fs.existsSync(path.join(fx.root, 'moved-inside.txt')), false);

    // "~" is not expanded by the workspace layer; it is just a literal
    // relative name that cannot resolve outside the root.
    await assertBlocked(fx.ws.readFile({ path: '~/outside/secret.txt' }), ['not_found']);
    assert.deepEqual(snapshotTree(fx.outside), before);

    // Traversal that stays inside the workspace is normalized and allowed.
    assert.equal(await fx.ws.readFile({ path: 'real/../real/note.txt' }), '1\tinside note');
  } finally {
    cleanup(fx);
  }
});

test('non-string and empty paths are rejected without touching the filesystem', async () => {
  const fx = makeFixture();
  try {
    await fx.ws.init();
    const before = snapshotTree(fx.outside);
    async function* oneChunk() {
      yield Buffer.from('x');
    }
    for (const bad of [null, undefined, 42, {}, [], true]) {
      await assertBlocked(fx.ws.readFile({ path: bad }), 'invalid_arguments');
      await assertBlocked(fx.ws.writeFile({ path: bad, content: 'x' }), 'invalid_arguments');
      await assertBlocked(fx.ws.writeBytes({ path: bad, data: Buffer.from('x'), overwrite: true }), 'invalid_arguments');
      await assertBlocked(fx.ws.writeStream({ path: bad, source: oneChunk(), overwrite: true }), 'invalid_arguments');
      await assertBlocked(fx.ws.editFile({ path: bad, old_string: 'a', new_string: 'b' }), 'invalid_arguments');
      await assertBlocked(fx.ws.patchFile({ path: bad, edits: [{ old_string: 'a', new_string: 'b' }] }), 'invalid_arguments');
      await assertBlocked(fx.ws.moveFile({ source: bad, destination: 'moved.txt' }), 'invalid_arguments');
      await assertBlocked(fx.ws.moveFile({ source: 'real/note.txt', destination: bad }), 'invalid_arguments');
      if (bad !== undefined) {
        // list/search default an omitted path to the workspace root, but
        // reject other non-string values.
        await assertBlocked(fx.ws.listFiles({ path: bad }), 'invalid_arguments');
        await assertBlocked(fx.ws.globFiles({ pattern: '*', path: bad }), 'invalid_arguments');
        await assertBlocked(fx.ws.searchFiles({ pattern: 'x', path: bad }), 'invalid_arguments');
      }
    }
    for (const empty of ['', '   ']) {
      await assertBlocked(fx.ws.readFile({ path: empty }), 'invalid_arguments');
      await assertBlocked(fx.ws.writeFile({ path: empty, content: 'x' }), 'invalid_arguments');
      await assertBlocked(fx.ws.writeBytes({ path: empty, data: Buffer.from('x'), overwrite: true }), 'invalid_arguments');
      await assertBlocked(fx.ws.writeStream({ path: empty, source: oneChunk(), overwrite: true }), 'invalid_arguments');
      await assertBlocked(fx.ws.editFile({ path: empty, old_string: 'a', new_string: 'b' }), 'invalid_arguments');
      await assertBlocked(fx.ws.patchFile({ path: empty, edits: [{ old_string: 'a', new_string: 'b' }] }), 'invalid_arguments');
      await assertBlocked(fx.ws.moveFile({ source: empty, destination: 'moved.txt' }), 'invalid_arguments');
      await assertBlocked(fx.ws.moveFile({ source: 'real/note.txt', destination: empty }), 'invalid_arguments');
    }
    // Empty path is allowed for list/glob/search and means the workspace root.
    assert.match(await fx.ws.listFiles({ path: '' }), /real\//);
    assert.equal(await fx.ws.globFiles({ pattern: '**/*.txt', path: '' }), 'real/note.txt');
    assert.match(await fx.ws.searchFiles({ pattern: 'inside', path: '' }), /real\/note\.txt:1: inside note/);
    assert.deepEqual(snapshotTree(fx.outside), before);
  } finally {
    cleanup(fx);
  }
});

test('symlink escapes and dangling symlinks are blocked for all file tools', async () => {
  const fx = makeFixture();
  try {
    await fx.ws.init();
    fs.symlinkSync(fx.outside, path.join(fx.root, 'out-dir'));
    fs.symlinkSync(fx.outsideSecret, path.join(fx.root, 'out-file.txt'));
    fs.symlinkSync('../outside', path.join(fx.root, 'rel-dir'));
    fs.symlinkSync('../outside/secret.txt', path.join(fx.root, 'rel-file.txt'));
    fs.symlinkSync(path.join(fx.root, 'out-file.txt'), path.join(fx.root, 'chain.txt'));
    fs.symlinkSync(path.join(fx.outside, 'missing.txt'), path.join(fx.root, 'dangling-out.txt'));
    fs.symlinkSync(path.join(fx.outside, 'missing-dir'), path.join(fx.root, 'dangling-dir'));
    fs.symlinkSync('loop.txt', path.join(fx.root, 'loop.txt'));
    fs.symlinkSync(path.join(fx.root, 'real'), path.join(fx.root, 'dir-in'));
    fs.symlinkSync(path.join(fx.root, 'real', 'note.txt'), path.join(fx.root, 'file-in.txt'));
    const before = snapshotTree(fx.outside);

    for (const link of ['out-file.txt', 'rel-file.txt', 'chain.txt']) {
      await assertBlocked(fx.ws.readFile({ path: link }), 'outside_workspace');
      await assertBlocked(fx.ws.editFile({ path: link, old_string: 'TOP', new_string: 'PWNED' }), 'outside_workspace');
      await assertBlocked(fx.ws.patchFile({ path: link, edits: [{ old_string: 'TOP', new_string: 'PWNED' }] }), 'outside_workspace');
      await assertBlocked(fx.ws.writeFile({ path: link, content: 'PWNED' }), 'outside_workspace');
    }

    for (const link of ['out-dir', 'rel-dir']) {
      await assertBlocked(fx.ws.readFile({ path: `${link}/secret.txt` }), 'outside_workspace');
      await assertBlocked(
        fx.ws.editFile({ path: `${link}/secret.txt`, old_string: 'TOP', new_string: 'PWNED' }),
        'outside_workspace',
      );
      await assertBlocked(
        fx.ws.patchFile({ path: `${link}/secret.txt`, edits: [{ old_string: 'TOP', new_string: 'PWNED' }] }),
        'outside_workspace',
      );
      await assertBlocked(fx.ws.writeFile({ path: `${link}/secret.txt`, content: 'PWNED' }), 'outside_workspace');
      await assertBlocked(fx.ws.writeFile({ path: `${link}/new.txt`, content: 'PWNED' }), 'outside_workspace');
      await assertBlocked(
        fx.ws.writeFile({ path: `${link}/new/deep/file.txt`, content: 'PWNED' }),
        'outside_workspace',
      );
      await assertBlocked(fx.ws.listFiles({ path: link }), 'outside_workspace');
      await assertBlocked(fx.ws.globFiles({ pattern: '*', path: link }), 'outside_workspace');
      await assertBlocked(fx.ws.searchFiles({ pattern: 'SECRET', path: link }), 'outside_workspace');
    }

    // Dangling symlinks and loops must fail cleanly, not follow a target.
    await assertBlocked(fx.ws.readFile({ path: 'dangling-out.txt' }), ['not_found']);
    await assertBlocked(
      fx.ws.editFile({ path: 'dangling-out.txt', old_string: 'x', new_string: 'y' }),
      ['not_found'],
    );
    await assertBlocked(fx.ws.writeFile({ path: 'dangling-out.txt', content: 'PWNED' }), 'outside_workspace');
    await assertBlocked(
      fx.ws.writeFile({ path: 'dangling-dir/child.txt', content: 'PWNED' }),
      'outside_workspace',
    );
    await assertBlocked(fx.ws.readFile({ path: 'loop.txt' }), 'outside_workspace');
    await assertBlocked(
      fx.ws.editFile({ path: 'loop.txt', old_string: 'x', new_string: 'y' }),
      'outside_workspace',
    );
    await assertBlocked(fx.ws.writeFile({ path: 'loop.txt', content: 'PWNED' }), 'outside_workspace');

    async function* oneChunk() {
      yield Buffer.from('PWNED');
    }
    // Moving and streaming writes refuse symlinks, dangling symlinks, loops,
    // and paths through symlinked directories, both as sources and targets.
    for (const link of ['out-file.txt', 'rel-file.txt', 'chain.txt', 'dangling-out.txt', 'loop.txt', 'file-in.txt', 'dir-in/note.txt']) {
      await assertBlocked(fx.ws.moveFile({ source: link, destination: 'moved.txt' }), ['outside_workspace', 'not_found']);
    }
    for (const link of ['out-file.txt', 'rel-file.txt', 'dangling-out.txt', 'loop.txt', 'out-dir/new.txt', 'rel-dir/new.txt', 'dangling-dir/new.txt']) {
      await assertBlocked(fx.ws.moveFile({ source: 'real/note.txt', destination: link, overwrite: true }), ['outside_workspace', 'not_found']);
      await assertBlocked(fx.ws.writeBytes({ path: link, data: Buffer.from('PWNED'), overwrite: true }), 'outside_workspace');
      await assertBlocked(fx.ws.writeStream({ path: link, source: oneChunk(), overwrite: true }), 'outside_workspace');
    }
    // Moving a real file onto itself through an inside symlink is still a
    // move through a symlink and is refused.
    await assertBlocked(
      fx.ws.moveFile({ source: 'real/note.txt', destination: 'dir-in/note.txt', overwrite: true }),
      ['outside_workspace', 'invalid_arguments'],
    );
    assert.equal(fs.existsSync(path.join(fx.root, 'moved.txt')), false);
    assert.equal(fs.readFileSync(path.join(fx.root, 'real', 'note.txt'), 'utf8'), 'inside note\n');

    // Listing and searching the root must not follow symlinks or leak targets.
    const listing = await fx.ws.listFiles({ path: '' });
    assert.match(listing, /out-dir -> \[symlink, not followed\]/);
    assert.match(listing, /out-file\.txt -> \[symlink, not followed\]/);
    assert.doesNotMatch(listing, /TOP-SECRET-OUTSIDE|NESTED-SECRET-OUTSIDE|vault\.txt/);
    const searched = await fx.ws.searchFiles({ pattern: 'TOP-SECRET', path: '' });
    assert.match(searched, /No matches/);
    assertNoSecret(searched, 'search leaked outside content');
    const globbed = await fx.ws.globFiles({ pattern: '**/*' });
    assert.equal(globbed, 'real/note.txt');

    // Symlinks that stay inside the workspace are fine for reading/listing,
    // but writes through a symlink are always refused.
    assert.equal(await fx.ws.readFile({ path: 'file-in.txt' }), '1\tinside note');
    assert.match(await fx.ws.listFiles({ path: 'dir-in' }), /note\.txt/);
    assert.match(await fx.ws.searchFiles({ pattern: 'inside', path: 'dir-in' }), /dir-in\/note\.txt:1: inside note/);
    await assertBlocked(fx.ws.writeFile({ path: 'file-in.txt', content: 'PWNED' }), 'outside_workspace');
    assert.equal(fs.readFileSync(path.join(fx.root, 'real', 'note.txt'), 'utf8'), 'inside note\n');

    assert.deepEqual(snapshotTree(fx.outside), before);
    const tempFiles = fs.readdirSync(fx.outside).filter((name) => name.startsWith('.isochat-'));
    assert.deepEqual(tempFiles, []);
  } finally {
    cleanup(fx);
  }
});

test('hard-linked files cannot be read, edited, or searched through', async (t) => {
  const fx = makeFixture();
  try {
    await fx.ws.init();
    const linked = path.join(fx.root, 'hardlink.txt');
    try {
      fs.linkSync(fx.outsideSecret, linked);
    } catch {
      t.skip('Hard links are not supported by this filesystem.');
      return;
    }
    const before = snapshotTree(fx.outside);

    await assertBlocked(fx.ws.readFile({ path: 'hardlink.txt' }), 'outside_workspace');
    await assertBlocked(
      fx.ws.editFile({ path: 'hardlink.txt', old_string: 'TOP', new_string: 'PWNED' }),
      'outside_workspace',
    );
    await assertBlocked(fx.ws.moveFile({ source: 'hardlink.txt', destination: 'moved.txt' }), 'outside_workspace');
    assert.equal(fs.existsSync(path.join(fx.root, 'moved.txt')), false);
    const searched = await fx.ws.searchFiles({ pattern: 'TOP-SECRET', path: '' });
    assert.match(searched, /No matches/);
    assertNoSecret(searched, 'search leaked hard-linked outside content');
    assert.equal(await fx.ws.globFiles({ pattern: '**/*' }), 'real/note.txt');

    // A write replaces the workspace directory entry atomically; the outside
    // file and its inode remain untouched.
    assert.match(await fx.ws.writeFile({ path: 'hardlink.txt', content: 'local replacement' }), /Updated hardlink\.txt/);
    assert.equal(fs.readFileSync(fx.outsideSecret, 'utf8'), 'TOP-SECRET-OUTSIDE\n');
    assert.deepEqual(snapshotTree(fx.outside), before);
    assert.equal(await fx.ws.readFile({ path: 'hardlink.txt' }), '1\tlocal replacement');
  } finally {
    cleanup(fx);
  }
});

test('relative paths stay anchored inside the workspace even with identically named outside folders', async () => {
  const fx = makeFixture();
  try {
    await fx.ws.init();
    fs.mkdirSync(path.join(fx.root, 'outside'), { recursive: true });
    fs.writeFileSync(path.join(fx.root, 'outside', 'secret.txt'), 'INSIDE-DECOY');
    const before = snapshotTree(fx.outside);

    assert.equal(await fx.ws.readFile({ path: 'outside/secret.txt' }), '1\tINSIDE-DECOY');
    await fx.ws.writeFile({ path: 'outside/secret.txt', content: 'UPDATED-DECOY' });
    await fx.ws.editFile({ path: 'outside/secret.txt', old_string: 'UPDATED', new_string: 'EDITED' });
    assert.equal(fs.readFileSync(path.join(fx.root, 'outside', 'secret.txt'), 'utf8'), 'EDITED-DECOY');
    assert.deepEqual(snapshotTree(fx.outside), before);
  } finally {
    cleanup(fx);
  }
});

test('a symlinked workspace root is resolved and still confines operations', async () => {
  const fx = makeFixture();
  try {
    const linkedRoot = path.join(fx.base, 'workspace-link');
    fs.symlinkSync(fx.root, linkedRoot);
    const ws = new Workspace(linkedRoot);
    await ws.init();
    assert.equal(ws.realRoot, fs.realpathSync(fx.root));

    await ws.writeFile({ path: 'root-link-file.txt', content: 'ok' });
    assert.equal(fs.readFileSync(path.join(fx.root, 'root-link-file.txt'), 'utf8'), 'ok');
    fs.symlinkSync(fx.outside, path.join(fx.root, 'escape-from-link'));
    await assertBlocked(ws.readFile({ path: 'escape-from-link/secret.txt' }), 'outside_workspace');
    assert.equal(fs.existsSync(path.join(fx.base, 'root-link-file.txt')), false);
  } finally {
    cleanup(fx);
  }
});

test('tool dispatch enforces the same sandbox and permission gates', async () => {
  const fx = makeFixture();
  try {
    await fx.ws.init();
    const before = snapshotTree(fx.outside);
    const context = { workspace: fx.ws, allowFiles: true, allowWeb: false };
    const attempts = [
      ['file_read', { path: '../outside/secret.txt' }],
      ['file_write', { path: '../outside/pwned.txt', content: 'PWNED' }],
      ['file_edit', { path: '../outside/secret.txt', old_string: 'TOP', new_string: 'PWNED' }],
      ['file_list', { path: '../outside' }],
      ['file_glob', { pattern: '**/*', path: '../outside' }],
      ['file_search', { pattern: 'TOP', path: '../outside' }],
      ['file_info', { path: '../outside/secret.txt' }],
      ['file_info', { path: fx.outsideSecret }],
      ['file_diff', { path_a: '../outside/secret.txt', path_b: 'real/note.txt' }],
      ['file_diff', { path_a: 'real/note.txt', path_b: fx.outsideSecret }],
      ['file_convert', { source: '../outside/secret.txt', destination: 'out.docx' }],
      ['file_convert', { source: 'real/note.txt', destination: '../outside/out.docx' }],
      ['file_convert', { source: 'real/note.txt', destination: path.join(fx.outside, 'out.docx'), overwrite: true }],
      ['file_read', { path: fx.outsideSecret }],
      ['file_write', { path: path.join(fx.outside, 'pwned2.txt'), content: 'PWNED' }],
      ['file_move', { source: '../outside/secret.txt', destination: 'pwned.txt' }],
      ['file_move', { source: 'real/note.txt', destination: '../outside/pwned.txt' }],
      ['file_move', { source: 'real/note.txt', destination: fx.outsideSecret, overwrite: true }],
    ];
    for (const [name, args] of attempts) {
      const result = await executeTool(name, args, context);
      assert.equal(result.ok, false, `${name} should be blocked`);
      assert.equal(result.content, undefined);
      assert.match(String(result.error), /relative|escapes|outside/i);
    }

    const jsonBlocked = await executeTool('file_read', JSON.stringify({ path: '../outside/secret.txt' }), context);
    assert.equal(jsonBlocked.ok, false);
    const malformed = await executeTool('file_read', '{not valid json', context);
    assert.equal(malformed.ok, false);
    assert.match(malformed.error, /valid JSON/);

    const okRead = await executeTool('file_read', JSON.stringify({ path: 'real/note.txt' }), context);
    assert.equal(okRead.ok, true);
    assert.match(okRead.content, /inside note/);

    const disabled = await executeTool('file_read', { path: 'real/note.txt' }, {
      workspace: fx.ws,
      allowFiles: false,
      allowWeb: false,
    });
    assert.equal(disabled.ok, false);
    assert.match(disabled.error, /disabled/i);

    const webDisabled = await executeTool('web_search', { query: 'test' }, {
      workspace: fx.ws,
      allowFiles: true,
      allowWeb: false,
    });
    assert.equal(webDisabled.ok, false);
    assert.match(webDisabled.error, /disabled/i);

    const webContext = { workspace: fx.ws, allowFiles: true, allowWeb: true };
    const privateDownload = await executeTool('web_download', { url: 'http://127.0.0.1/secret', path: 'download.bin' }, webContext);
    assert.equal(privateDownload.ok, false);
    assert.match(privateDownload.error, /blocked|private|local/i);
    const traversalDownload = await executeTool('web_download', { url: 'https://example.com/file.bin', path: '../outside/pwned.bin' }, webContext);
    assert.equal(traversalDownload.ok, false);
    assert.match(traversalDownload.error, /relative|escapes|outside/i);
    const downloadNoFiles = await executeTool('web_download', { url: 'https://example.com/file.bin', path: 'download.bin' }, {
      workspace: fx.ws,
      allowFiles: false,
      allowWeb: true,
    });
    assert.equal(downloadNoFiles.ok, false);
    assert.match(downloadNoFiles.error, /File access is disabled/i);
    const downloadNoWeb = await executeTool('web_download', { url: 'https://example.com/file.bin', path: 'download.bin' }, {
      workspace: fx.ws,
      allowFiles: true,
      allowWeb: false,
    });
    assert.equal(downloadNoWeb.ok, false);
    assert.match(downloadNoWeb.error, /Web search is disabled/i);
    assert.equal(fs.existsSync(path.join(fx.root, 'download.bin')), false);

    const unknown = await executeTool('delete_file', { path: 'real/note.txt' }, context);
    assert.equal(unknown.ok, false);
    assert.match(unknown.error, /Unknown tool/);

    assert.deepEqual(snapshotTree(fx.outside), before);
  } finally {
    cleanup(fx);
  }
});
