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

    assert.equal(await ws.globFiles({ pattern: '**/*.md' }), 'notes/hello.md');
    assert.equal(await ws.globFiles({ pattern: '*.md' }), 'notes/hello.md');

    const edited = await ws.editFile({ path: 'notes/hello.md', old_string: 'World', new_string: 'There' });
    assert.match(edited, /replaced 1 occurrence/);
    assert.equal(fs.readFileSync(path.join(root, 'notes/hello.md'), 'utf8'), '# Hello\n\nThere\n');
  } finally {
    cleanup(base);
  }
});

test('fileInfo reports file and directory metadata and rejects hard-linked files', async () => {
  const { base, root, outside, ws } = makeWorkspace();
  try {
    await ws.init();
    fs.writeFileSync(path.join(root, 'note.txt'), 'one\ntwo\nthree\n');
    fs.writeFileSync(path.join(root, 'bin.dat'), Buffer.from([0, 1, 2, 3]));

    const text = await ws.fileInfo({ path: 'note.txt' });
    assert.match(text, /^note\.txt: file, 14 bytes, 3 lines, UTF-8 text, file type: .+text.*, modified \d{4}-\d{2}-\d{2}T/i);

    const empty = path.join(root, 'empty.txt');
    fs.writeFileSync(empty, '');
    assert.match(await ws.fileInfo({ path: 'empty.txt' }), /^empty\.txt: file, 0 bytes, 0 lines, empty text, file type: empty, modified /);

    const binary = await ws.fileInfo({ path: 'bin.dat' });
    assert.match(binary, /^bin\.dat: file, 4 bytes, binary, file type: .+, modified /);

    const dir = await ws.fileInfo({ path: '.' });
    assert.match(dir, /^.: directory, modified /);

    const outsideFile = path.join(outside, 'secret.txt');
    fs.writeFileSync(outsideFile, 'secret\n');
    fs.linkSync(outsideFile, path.join(root, 'hardlink.txt'));
    await assert.rejects(
      ws.fileInfo({ path: 'hardlink.txt' }),
      (error) => error instanceof WorkspaceError && error.code === 'outside_workspace',
    );
    fs.symlinkSync(outsideFile, path.join(root, 'link.txt'));
    await assert.rejects(
      ws.fileInfo({ path: 'link.txt' }),
      (error) => error instanceof WorkspaceError && error.code === 'outside_workspace',
    );
  } finally {
    cleanup(base);
  }
});

test('fileDiff returns unified diffs, detects identical files, and rejects invalid input', async () => {
  const { base, root, ws } = makeWorkspace();
  try {
    await ws.init();
    fs.writeFileSync(path.join(root, 'old.txt'), 'one\ntwo\nthree\nfour\nfive\n');
    fs.writeFileSync(path.join(root, 'new.txt'), 'one\nTWO\nthree\nfour\nfive\nsix\n');
    fs.writeFileSync(path.join(root, 'same.txt'), 'one\ntwo\nthree\nfour\nfive\n');
    fs.writeFileSync(path.join(root, 'crlf.txt'), 'one\r\ntwo\r\nthree\r\nfour\r\nfive\r\n');

    const diff = await ws.fileDiff({ path_a: 'old.txt', path_b: 'new.txt' });
    assert.match(diff, /^--- a\/old\.txt\n\+\+\+ b\/new\.txt\n@@ -1,5 \+1,6 @@/);
    assert.match(diff, /\n-two\n\+TWO\n/);
    assert.match(diff, /\+six/);

    assert.equal(await ws.fileDiff({ path_a: 'old.txt', path_b: 'same.txt' }), 'No differences between old.txt and same.txt.');
    assert.equal(await ws.fileDiff({ path_a: 'old.txt', path_b: 'crlf.txt' }), 'No differences between old.txt and crlf.txt.');

    fs.writeFileSync(path.join(root, 'bad.txt'), Buffer.from([0, 1, 2]));
    await assert.rejects(
      ws.fileDiff({ path_a: 'old.txt', path_b: 'bad.txt' }),
      (error) => error instanceof WorkspaceError,
    );
    await assert.rejects(
      ws.fileDiff({ path_a: 'old.txt' }),
      (error) => error instanceof WorkspaceError && error.code === 'invalid_arguments',
    );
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

test('patchFile applies multiple edits atomically, supports replace_all and preserves CRLF', async () => {
  const { base, root, ws } = makeWorkspace();
  try {
    await ws.init();
    const file = path.join(root, 'multi.txt');
    const original = 'one\r\nbeta\r\nthree\r\nbeta\r\nfive\r\n';
    fs.writeFileSync(file, original);

    await assert.rejects(
      ws.patchFile({
        path: 'multi.txt',
        edits: [
          { old_string: 'one', new_string: 'ONE' },
          { old_string: 'beta', new_string: 'BETA' },
        ],
      }),
      (error) => error instanceof WorkspaceError && error.code === 'ambiguous_match' && /Edit 2/.test(error.message),
    );
    assert.equal(fs.readFileSync(file, 'utf8'), original);

    await assert.rejects(
      ws.patchFile({
        path: 'multi.txt',
        edits: [
          { old_string: 'one\nbeta', new_string: 'x' },
          { old_string: 'beta\nthree', new_string: 'y' },
        ],
      }),
      (error) => error instanceof WorkspaceError && error.code === 'overlap',
    );
    assert.equal(fs.readFileSync(file, 'utf8'), original);

    await assert.rejects(
      ws.patchFile({ path: 'multi.txt', edits: [] }),
      (error) => error instanceof WorkspaceError && error.code === 'invalid_arguments',
    );
    await assert.rejects(
      ws.patchFile({ path: 'multi.txt', edits: [{ old_string: 'three', new_string: 'missing', replace_all: false }, { old_string: 'nope', new_string: 'x' }] }),
      (error) => error instanceof WorkspaceError && error.code === 'no_match' && /Edit 2/.test(error.message),
    );
    assert.equal(fs.readFileSync(file, 'utf8'), original);

    const result = await ws.patchFile({
      path: 'multi.txt',
      edits: [
        { old_string: 'one', new_string: 'one\nextra' },
        { old_string: 'beta', new_string: 'BETA', replace_all: true },
        { old_string: 'five', new_string: 'FIVE' },
      ],
    });
    assert.match(result, /^Patched multi\.txt: applied 3 edits \(4 replacements, \+1 lines\)\./);
    assert.equal(fs.readFileSync(file, 'utf8'), 'one\r\nextra\r\nBETA\r\nthree\r\nBETA\r\nFIVE\r\n');

    // Reports all failing edits in one error so the caller can fix them together.
    await assert.rejects(
      ws.patchFile({
        path: 'multi.txt',
        edits: [
          { old_string: 'missing-first', new_string: 'x' },
          { old_string: 'BETA', new_string: 'b' },
          { old_string: 'missing-third', new_string: 'y' },
        ],
      }),
      (error) => error instanceof WorkspaceError
        && /Edit 1/.test(error.message)
        && /Edit 2/.test(error.message)
        && /Edit 3/.test(error.message),
    );

    // replace_all in patchFile replaces every occurrence above 1001.
    const manyFile = path.join(root, 'many-patch.txt');
    fs.writeFileSync(manyFile, 'foo\n'.repeat(1205));
    const manyResult = await ws.patchFile({
      path: 'many-patch.txt',
      edits: [{ old_string: 'foo', new_string: 'bar', replace_all: true }],
    });
    assert.match(manyResult, /1205 replacements/);
    assert.equal(fs.readFileSync(manyFile, 'utf8'), 'bar\n'.repeat(1205));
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
    await rejectsOutside(ws.globFiles({ pattern: '*', path: 'escape' }));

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

test('read rejects an oversized single line', async () => {
  const { base, root, ws } = makeWorkspace();
  try {
    await ws.init();
    fs.writeFileSync(path.join(root, 'big.txt'), 'x'.repeat(2 * 1024 * 1024 + 1));
    await assert.rejects(ws.readFile({ path: 'big.txt' }), (error) => error.code === 'file_too_large');
  } finally {
    cleanup(base);
  }
});

test('read streams line chunks from files larger than the read cap', async () => {
  const { base, root, ws } = makeWorkspace();
  try {
    await ws.init();
    const lineCount = 5000;
    const lines = Array.from({ length: lineCount }, (_, i) => `line ${String(i + 1).padStart(4, '0')} ${'x'.repeat(900)}`);
    fs.writeFileSync(path.join(root, 'large.txt'), `${lines.join('\n')}\n`);

    const first = await ws.readFile({ path: 'large.txt', offset: 1, limit: lineCount });
    assert.match(first, /^\s*1\tline 0001 /);
    const match = first.match(/\[Showing lines 1-(\d+)\. Chunk size limit reached \(2097152 bytes\)\. Use offset=(\d+) to read more\.\]$/);
    assert.ok(match, 'expected a chunk-size limit hint');
    const end = Number(match[1]);
    assert.ok(end > 0 && end < lineCount);
    assert.equal(Number(match[2]), end + 1);
    const returned = first.split('\n');
    assert.equal(returned.length, end + 1);
    assert.match(returned[end - 1], new RegExp(`^\\s*${end}\\tline ${String(end).padStart(4, '0')} `));

    const tail = await ws.readFile({ path: 'large.txt', offset: lineCount - 2, limit: 5 });
    assert.match(tail, /^4998\tline 4998 /);
    assert.match(tail, /5000\tline 5000 /);
    assert.ok(!/Showing lines/.test(tail));

    const past = await ws.readFile({ path: 'large.txt', offset: lineCount + 2, limit: 1 });
    assert.equal(past, `large.txt has ${lineCount} lines; offset ${lineCount + 2} is past the end of the file.`);
  } finally {
    cleanup(base);
  }
});

test('streaming read still rejects large binary files', async () => {
  const { base, root, ws } = makeWorkspace();
  try {
    await ws.init();
    const binary = Buffer.alloc(2 * 1024 * 1024 + 1, 0x61);
    binary[10] = 0;
    fs.writeFileSync(path.join(root, 'large-bin.dat'), binary);
    await assert.rejects(
      ws.readFile({ path: 'large-bin.dat', limit: 1 }),
      (error) => error.code === 'binary_file',
    );
  } finally {
    cleanup(base);
  }
});

test('edit streams unique and replace_all changes in large files', async () => {
  const { base, root, ws } = makeWorkspace();
  try {
    await ws.init();
    const lines = Array.from({ length: 4000 }, (_, i) => `line ${String(i + 1).padStart(4, '0')} ${'x'.repeat(900)}`);
    lines[2500] = lines[2500].replace('x'.repeat(20), 'NEEDLE');
    fs.writeFileSync(path.join(root, 'large.txt'), `${lines.join('\n')}\n`);

    const unique = await ws.editFile({ path: 'large.txt', old_string: 'NEEDLE', new_string: 'REPLACED' });
    assert.match(unique, /replaced 1 occurrence/);
    const afterUnique = fs.readFileSync(path.join(root, 'large.txt'), 'utf8');
    assert.ok(afterUnique.includes('REPLACED'));
    assert.ok(!afterUnique.includes('NEEDLE'));
    assert.equal(afterUnique.split('\n').length, lines.length + 1);

    const repeated = Array.from({ length: 3000 }, (_, i) => `row ${i} token ${'y'.repeat(700)}`);
    fs.writeFileSync(path.join(root, 'many.txt'), `${repeated.join('\n')}\n`);
    const all = await ws.editFile({ path: 'many.txt', old_string: 'token', new_string: 'TOKEN', replace_all: true });
    assert.match(all, /replaced 3000 occurrences/);
    const afterAll = fs.readFileSync(path.join(root, 'many.txt'), 'utf8');
    assert.equal((afterAll.match(/TOKEN/g) || []).length, 3000);
    assert.ok(!afterAll.includes(' token '));
  } finally {
    cleanup(base);
  }
});

test('streaming edit handles matches across chunk boundaries and preserves CRLF', async () => {
  const { base, root, ws } = makeWorkspace();
  try {
    await ws.init();
    const prefix = 'a'.repeat(65530);
    const suffix = 'b'.repeat(3 * 1024 * 1024);
    fs.writeFileSync(path.join(root, 'boundary.txt'), `${prefix}NEEDLE${suffix}\n`);
    const boundary = await ws.editFile({ path: 'boundary.txt', old_string: 'NEEDLE', new_string: 'FOUND' });
    assert.match(boundary, /replaced 1 occurrence/);
    assert.equal(fs.readFileSync(path.join(root, 'boundary.txt'), 'utf8'), `${prefix}FOUND${suffix}\n`);

    const lines = Array.from({ length: 3000 }, (_, i) => `line ${i} ${'z'.repeat(800)}`);
    lines[1500] = 'TARGET line';
    fs.writeFileSync(path.join(root, 'large-crlf.txt'), `${lines.join('\r\n')}\r\n`);
    const crlf = await ws.editFile({ path: 'large-crlf.txt', old_string: 'TARGET', new_string: 'UPDATED' });
    assert.match(crlf, /replaced 1 occurrence/);
    const afterCrlf = fs.readFileSync(path.join(root, 'large-crlf.txt'), 'utf8');
    assert.ok(afterCrlf.includes('UPDATED line'));
    assert.ok(!afterCrlf.includes('TARGET'));
    assert.ok(!/(?<!\r)\n/.test(afterCrlf));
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

test('writeBytes and writeStream save binary data atomically with overwrite and size rules', async () => {
  const { base, root, ws } = makeWorkspace();
  try {
    await ws.init();
    const binary = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0x10]);
    const saved = await ws.writeBytes({ path: 'media/clip.png', data: binary, overwrite: false });
    assert.match(saved, /^Saved media\/clip\.png \(7 bytes\)\.$/);
    assert.deepEqual(fs.readFileSync(path.join(root, 'media/clip.png')), binary);

    await assert.rejects(
      ws.writeBytes({ path: 'media/clip.png', data: Buffer.from('new'), overwrite: false }),
      (error) => error.code === 'already_exists',
    );
    assert.deepEqual(fs.readFileSync(path.join(root, 'media/clip.png')), binary);
    const replaced = await ws.writeBytes({ path: 'media/clip.png', data: Buffer.from('new'), overwrite: true });
    assert.match(replaced, /replaced existing file/);
    assert.equal(fs.readFileSync(path.join(root, 'media/clip.png'), 'utf8'), 'new');
    await assert.rejects(
      ws.writeBytes({ path: 'media/too-big.bin', data: Buffer.alloc(5), maxBytes: 4 }),
      (error) => error.code === 'file_too_large',
    );
    assert.equal(fs.existsSync(path.join(root, 'media/too-big.bin')), false);

    async function* chunks() {
      yield Buffer.from([1, 2]);
      yield new Uint8Array([3, 4]);
      yield 'hi';
    }
    const streamed = await ws.writeStream({ path: 'video/clip.mp4', source: chunks(), overwrite: false });
    assert.deepEqual(streamed, { rel: 'video/clip.mp4', bytes: 6, replaced: false });
    assert.deepEqual(fs.readFileSync(path.join(root, 'video/clip.mp4')), Buffer.from([1, 2, 3, 4, 104, 105]));

    async function* failing() {
      yield Buffer.from('partial');
      throw new Error('network failed');
    }
    await assert.rejects(
      ws.writeStream({ path: 'video/clip.mp4', source: failing(), overwrite: true }),
      /network failed/,
    );
    assert.deepEqual(fs.readFileSync(path.join(root, 'video/clip.mp4')), Buffer.from([1, 2, 3, 4, 104, 105]));

    async function* oversized() {
      yield Buffer.alloc(5);
    }
    await assert.rejects(
      ws.writeStream({ path: 'video/too-big.bin', source: oversized(), maxBytes: 4, overwrite: false }),
      (error) => error.code === 'file_too_large',
    );
    assert.equal(fs.existsSync(path.join(root, 'video/too-big.bin')), false);
    assert.deepEqual(fs.readdirSync(path.join(root, 'video')).filter((name) => name.startsWith('.isochat-')), []);
  } finally {
    cleanup(base);
  }
});

test('moveFile renames files, creates parents, and respects overwrite', async () => {
  const { base, root, outside, ws } = makeWorkspace();
  try {
    await ws.init();
    fs.mkdirSync(path.join(root, 'media'));
    fs.writeFileSync(path.join(root, 'media/clip.bin'), Buffer.from([0x00, 0x01, 0xff]));
    const moved = await ws.moveFile({ source: 'media/clip.bin', destination: 'archive/2026/clip.bin' });
    assert.equal(moved, 'Moved media/clip.bin to archive/2026/clip.bin (3 bytes).');
    assert.equal(fs.existsSync(path.join(root, 'media/clip.bin')), false);
    assert.deepEqual(fs.readFileSync(path.join(root, 'archive/2026/clip.bin')), Buffer.from([0x00, 0x01, 0xff]));

    fs.writeFileSync(path.join(root, 'source.txt'), 'new');
    fs.writeFileSync(path.join(root, 'target.txt'), 'old');
    await assert.rejects(
      ws.moveFile({ source: 'source.txt', destination: 'target.txt' }),
      (error) => error.code === 'already_exists',
    );
    assert.equal(fs.readFileSync(path.join(root, 'target.txt'), 'utf8'), 'old');
    assert.match(
      await ws.moveFile({ source: 'source.txt', destination: 'target.txt', overwrite: true }),
      /^Moved source\.txt to target\.txt/,
    );
    assert.equal(fs.readFileSync(path.join(root, 'target.txt'), 'utf8'), 'new');
    assert.equal(fs.existsSync(path.join(root, 'source.txt')), false);

    await assert.rejects(
      ws.moveFile({ source: 'target.txt', destination: 'target.txt', overwrite: true }),
      (error) => error.code === 'invalid_arguments' && /same file/.test(error.message),
    );
    await assert.rejects(
      ws.moveFile({ source: 'missing.txt', destination: 'other.txt' }),
      (error) => error.code === 'not_found',
    );
    await assert.rejects(
      ws.moveFile({ source: 'target.txt', destination: '../outside/target.txt' }),
      (error) => error.code === 'outside_workspace',
    );
    assert.equal(fs.existsSync(path.join(outside, 'target.txt')), false);
  } finally {
    cleanup(base);
  }
});

test('moveFile renames and moves directories, including overwrite and nesting checks', async () => {
  const { base, root, ws } = makeWorkspace();
  try {
    await ws.init();
    fs.mkdirSync(path.join(root, 'docs', 'nested'), { recursive: true });
    fs.writeFileSync(path.join(root, 'docs', 'nested', 'a.txt'), 'hello');
    const moved = await ws.moveFile({ source: 'docs', destination: 'archive/2026/docs' });
    assert.equal(moved, 'Moved docs to archive/2026/docs (directory).');
    assert.equal(fs.existsSync(path.join(root, 'docs')), false);
    assert.equal(fs.readFileSync(path.join(root, 'archive/2026/docs/nested/a.txt'), 'utf8'), 'hello');

    fs.mkdirSync(path.join(root, 'empty'));
    await assert.rejects(
      ws.moveFile({ source: 'archive/2026/docs', destination: 'empty' }),
      (error) => error.code === 'already_exists',
    );
    await assert.rejects(
      ws.moveFile({ source: 'archive/2026/docs', destination: 'archive/2026/docs/sub' }),
      (error) => error.code === 'invalid_arguments',
    );
    await assert.rejects(
      ws.moveFile({ source: 'archive/2026/docs', destination: 'archive/2026' }),
      (error) => error.code === 'invalid_arguments',
    );
    await assert.rejects(
      ws.moveFile({ source: 'archive/2026/docs', destination: 'archive/2026/docs' }),
      (error) => error.code === 'invalid_arguments',
    );

    fs.writeFileSync(path.join(root, 'note.txt'), 'content');
    await assert.rejects(
      ws.moveFile({ source: 'empty', destination: 'note.txt', overwrite: true }),
      (error) => error.code === 'not_directory',
    );
    assert.equal(fs.readFileSync(path.join(root, 'note.txt'), 'utf8'), 'content');

    fs.mkdirSync(path.join(root, 'occupied'));
    fs.writeFileSync(path.join(root, 'occupied/keep.txt'), 'keep');
    await assert.rejects(
      ws.moveFile({ source: 'empty', destination: 'occupied', overwrite: true }),
      (error) => error.code === 'already_exists',
    );
    assert.equal(fs.readFileSync(path.join(root, 'occupied/keep.txt'), 'utf8'), 'keep');

    fs.mkdirSync(path.join(root, 'empty-target'));
    assert.equal(
      await ws.moveFile({ source: 'empty', destination: 'empty-target', overwrite: true }),
      'Moved empty to empty-target (directory).',
    );
    assert.equal(fs.existsSync(path.join(root, 'empty')), false);
    assert.equal(fs.statSync(path.join(root, 'empty-target')).isDirectory(), true);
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

test('globFiles matches globs, respects path filters, annotates agent memory, and hides non-file entries', async () => {
  const { base, root, ws } = makeWorkspace();
  try {
    await ws.init();
    fs.mkdirSync(path.join(root, 'src', 'nested'), { recursive: true });
    fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
    fs.mkdirSync(path.join(root, '.git'), { recursive: true });
    fs.writeFileSync(path.join(root, 'readme.md'), 'readme');
    fs.writeFileSync(path.join(root, 'src', 'a.js'), 'a');
    fs.writeFileSync(path.join(root, 'src', 'nested', 'b.js'), 'b');
    fs.writeFileSync(path.join(root, 'src', 'nested', 'c.txt'), 'c');
    fs.writeFileSync(path.join(root, 'docs', 'guide.md'), 'guide');
    fs.writeFileSync(path.join(root, 'MEMORY.md'), 'secret memory');
    fs.writeFileSync(path.join(root, '.DS_Store'), 'junk');
    fs.writeFileSync(path.join(root, '.isochat-1-abc.tmp'), 'temp');
    fs.writeFileSync(path.join(root, '.git', 'config'), 'git');
    fs.symlinkSync(path.join(root, 'src', 'a.js'), path.join(root, 'link.js'));

    assert.equal(await ws.globFiles({ pattern: '**/*.js' }), 'src/a.js\nsrc/nested/b.js');
    assert.equal(
      await ws.globFiles({ pattern: '*.md' }),
      'MEMORY.md (agent memory — managed via memory tools)\ndocs/guide.md\nreadme.md',
    );
    assert.equal(
      await ws.globFiles({ pattern: '**/*', path: 'src' }),
      'src/a.js\nsrc/nested/b.js\nsrc/nested/c.txt',
    );
    assert.equal(await ws.globFiles({ pattern: '*.js', path: 'src/nested' }), 'src/nested/b.js');
    assert.equal(await ws.globFiles({ pattern: 'a.js', path: 'src/a.js' }), 'src/a.js');
    assert.equal(await ws.globFiles({ pattern: '**/*.xyz' }), 'No files match **/*.xyz.');
    await assert.rejects(ws.globFiles({ pattern: '' }), (error) => error.code === 'invalid_arguments');
    await assert.rejects(ws.globFiles({ pattern: '   ' }), (error) => error.code === 'invalid_arguments');
  } finally {
    cleanup(base);
  }
});

test('globFiles truncates long results', async () => {
  const { base, root, ws } = makeWorkspace();
  try {
    await ws.init();
    fs.mkdirSync(path.join(root, 'many'));
    for (let i = 0; i < 505; i += 1) {
      fs.writeFileSync(path.join(root, 'many', `file-${String(i).padStart(3, '0')}.txt`), 'x');
    }
    const out = await ws.globFiles({ pattern: 'many/*.txt' });
    const lines = out.split('\n');
    assert.equal(lines.length, 501);
    assert.match(lines[500], /Results truncated after 500 files/);
  } finally {
    cleanup(base);
  }
});

test('editFile replace_all reports exact count above 1001 occurrences', async () => {
  const { base, root, ws } = makeWorkspace();
  try {
    await ws.init();
    const count = 1200;
    fs.writeFileSync(path.join(root, 'many.txt'), 'foo\n'.repeat(count));
    const msg = await ws.editFile({ path: 'many.txt', old_string: 'foo', new_string: 'bar', replace_all: true });
    assert.match(msg, /replaced 1200 occurrences/);
  } finally {
    cleanup(base);
  }
});

test('streaming readFile omits continuation note when ending exactly at EOF', async () => {
  const { base, root, ws } = makeWorkspace();
  try {
    await ws.init();
    const lineCount = 4200;
    const filler = 'x'.repeat(520);
    const lines = [];
    for (let i = 1; i <= lineCount; i += 1) lines.push(`line-${i}-${filler}`);
    fs.writeFileSync(path.join(root, 'exact-eof.txt'), `${lines.join('\n')}\n`);
    const out = await ws.readFile({ path: 'exact-eof.txt', offset: 4101, limit: 100 });
    assert.match(out, /4200\tline-4200-/);
    assert.doesNotMatch(out, /Use offset=/);
  } finally {
    cleanup(base);
  }
});

test('MEMORY.md is protected from file tools while AGENT.md is editable', async () => {
  const { base, root, ws } = makeWorkspace();
  try {
    await ws.init();
    const ensured = await ws.ensureAgentDocs({ agentTemplate: '<!-- persona -->\n', memoryTemplate: '# Memory\n' });
    assert.deepEqual(ensured.created.sort(), ['AGENT.md', 'MEMORY.md']);
    assert.equal(fs.readFileSync(path.join(root, 'AGENT.md'), 'utf8'), '<!-- persona -->\n');
    assert.deepEqual((await ws.ensureAgentDocs({})).created, []);

    const agent = await ws.readAgentDoc('AGENT.md');
    assert.equal(agent.exists, true);
    assert.equal(agent.content, '<!-- persona -->\n');
    const written = await ws.writeAgentDoc('MEMORY.md', '# Memory\n\n- Fact\n');
    assert.equal(written.name, 'MEMORY.md');
    assert.equal((await ws.readAgentDoc('MEMORY.md')).content, '# Memory\n\n- Fact\n');
    await assert.rejects(() => ws.writeAgentDoc('AGENT.md', 'changed'), /not editable with the memory tools/);
    const editedAgent = await ws.writeAgentDoc('AGENT.md', '<!-- user edited persona -->\n', { allowAgentFile: true });
    assert.equal(editedAgent.name, 'AGENT.md');
    assert.equal((await ws.readAgentDoc('AGENT.md')).content, '<!-- user edited persona -->\n');
    await assert.rejects(() => ws.readAgentDoc('../AGENT.md'), /Only AGENT\.md and MEMORY\.md/);

    const annotated = 'MEMORY.md (agent memory — managed via memory tools)';
    const listed = await ws.listFiles({ path: '', depth: 2 });
    assert.match(listed, /AGENT\.md/);
    assert.ok(listed.split('\n').includes(annotated));
    const info = await ws.fileInfo({ path: 'MEMORY.md' });
    assert.match(info, /^MEMORY\.md: file, 17 bytes, agent memory — managed via memory tools, modified \d{4}-\d{2}-\d{2}T/);
    assert.doesNotMatch(info, /Fact/);
    assert.match(await ws.fileInfo({ path: 'memory.md' }), /agent memory — managed via memory tools/);
    assert.equal((await ws.readAgentDoc('MEMORY.md')).content, '# Memory\n\n- Fact\n');
    assert.match(await ws.searchFiles({ pattern: 'persona', path: '' }), /AGENT\.md/);
    assert.doesNotMatch(await ws.searchFiles({ pattern: 'Fact', path: '' }), /MEMORY\.md/);
    assert.equal(await ws.globFiles({ pattern: '**/*.md' }), `AGENT.md\n${annotated}`);
    assert.equal(await ws.globFiles({ pattern: 'MEMORY.md' }), annotated);
    assert.equal(await ws.globFiles({ pattern: '*', path: 'MEMORY.md' }), annotated);
    assert.match(await ws.readFile({ path: 'agent.md' }), /persona/);
    await ws.writeFile({ path: 'AGENT.md', content: '<!-- updated persona -->\n' });
    assert.equal((await ws.readAgentDoc('AGENT.md')).content, '<!-- updated persona -->\n');

    await assert.rejects(() => ws.readFile({ path: 'MEMORY.md' }), /protected and cannot be accessed/);
    await assert.rejects(() => ws.readFile({ path: 'memory.md' }), /protected and cannot be accessed/);
    await assert.rejects(() => ws.writeFile({ path: 'MEMORY.md', content: 'x' }), /protected and cannot be accessed/);
    await assert.rejects(() => ws.moveFile({ source: 'MEMORY.md', destination: 'copy.md' }), /protected and cannot be accessed/);
    await assert.rejects(() => ws.readAgentDoc('MEMORY.md.d'), /Only AGENT\.md and MEMORY\.md/);
  } finally {
    cleanup(base);
  }
});
