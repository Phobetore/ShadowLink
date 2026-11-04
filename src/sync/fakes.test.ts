// src/sync/fakes.test.ts
// The fakes are the substrate every Group B reconciler test runs on, so they get
// tested themselves. A fake that is wrong in an interesting way — case-sensitive
// where the real filesystem is not, silently overwriting where vault.create throws,
// hard-dropping what vault.trash retains — does not fail loudly. It makes every
// downstream test pass while the real thing corrupts the user's vault.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as Y from 'yjs';
import * as syncProtocol from 'y-protocols/sync';
import * as encoding from 'lib0/encoding';
import { FakeBlobs, FakeDocs, FakeEditorBinding, FakeMux, FakeVault } from './fakes.ts';
import { encodeMuxFrame } from './MuxLink.ts';
import {
  BlobDigestMismatch,
  BlobTooLarge,
  BlobTransport,
  BlobUnavailable,
  type BlobPort,
} from './BlobPort.ts';
import type { EditorBinding, MountResult, SessionAwareness } from './WorkspaceSession.ts';
import { hashOfBytes } from '../tree/paths.ts';
import { nodeRequestUrl } from '../testing/request-url.mjs';

// ---------------------------------------------------------------- case folding

// macOS (APFS/HFS+) and Windows (NTFS) are case-insensitive. Obsidian's own
// getAbstractFileByPath is a case-SENSITIVE map lookup, which is exactly the
// mismatch invariant I11 exists to absorb: the index says the path is free,
// the filesystem disagrees, and vault.create truncates the neighbour.
test('case-insensitive vault resolves a case-variant path to the same entry', async () => {
  const v = new FakeVault();
  v.seed('notes/readme.md', 'f', 'original bytes');

  assert.equal(await v.exists('notes/readme.md'), true);
  assert.equal(await v.exists('Notes/README.md'), true, 'a case variant is the same file');
  assert.equal(await v.read('Notes/README.md'), 'original bytes');
});

test('case-insensitive vault treats a case-variant create as a collision', async () => {
  const v = new FakeVault();
  v.seed('notes/readme.md', 'f', 'original bytes');

  await assert.rejects(() => v.create('Notes/README.md', 'new bytes'), /exists/i);
  // The collision must not have damaged the incumbent.
  assert.equal(await v.read('notes/readme.md'), 'original bytes');
  assert.equal(v.list().filter((e) => e.kind === 'f').length, 1);
});

test('case-sensitive vault keeps case-variant paths as two distinct files', async () => {
  const v = new FakeVault({ caseInsensitive: false });
  v.seed('notes/readme.md', 'f', 'original bytes');

  assert.equal(await v.exists('Notes/README.md'), false);
  await v.createFolder('Notes');
  await v.create('Notes/README.md', 'new bytes');

  assert.equal(await v.read('notes/readme.md'), 'original bytes');
  assert.equal(await v.read('Notes/README.md'), 'new bytes');
  assert.equal(v.list().filter((e) => e.kind === 'f').length, 2);
});

// Spec test 25: this refusal is the whole reason a case-only rename has to be
// routed out through ShadowLink Staging/ and back in.
test('case-insensitive vault refuses a case-only rename', async () => {
  const v = new FakeVault();
  v.seed('notes.md', 'f', 'body');

  await assert.rejects(() => v.rename('notes.md', 'Notes.md'), /exists/i);
  assert.equal(await v.read('notes.md'), 'body', 'the source survives a refused rename');

  // ...and the two-step staging round trip does work.
  await v.createFolder('ShadowLink Staging');
  await v.rename('notes.md', 'ShadowLink Staging/tmp.md');
  await v.rename('ShadowLink Staging/tmp.md', 'Notes.md');
  assert.equal(await v.read('Notes.md'), 'body');
  assert.deepEqual(Object.keys(v.snapshot()), ['Notes.md']);
});

// ---------------------------------------------------------------- mutations

test('create on an existing path throws and leaves the incumbent untouched', async () => {
  const v = new FakeVault();
  v.seed('Shared/a.md', 'f', 'keep me');

  await assert.rejects(() => v.create('Shared/a.md', 'clobber'), /exists/i);
  assert.equal(await v.read('Shared/a.md'), 'keep me');
});

test('createFolder on an existing folder throws and does not create parents', async () => {
  const v = new FakeVault();
  v.seed('Shared', 'd');

  await assert.rejects(() => v.createFolder('Shared'), /exists/i);
  // Spec CF-2 / §4.2: ensureDirs walks the segments itself because the vault API
  // does not create intermediates.
  await assert.rejects(() => v.createFolder('Shared/a/b'), /parent/i);
  await v.createFolder('Shared/a');
  await v.createFolder('Shared/a/b');
  assert.equal(await v.exists('Shared/a/b'), true);
});

test('create into a missing folder throws', async () => {
  const v = new FakeVault();
  await assert.rejects(() => v.create('Shared/Notes/a.md', 'x'), /parent/i);
  assert.equal(await v.exists('Shared/Notes/a.md'), false);
});

test('rename onto an occupied path throws and both entries survive', async () => {
  const v = new FakeVault();
  v.seed('Shared/a.md', 'f', 'A');
  v.seed('Shared/b.md', 'f', 'B');

  await assert.rejects(() => v.rename('Shared/a.md', 'Shared/b.md'), /exists/i);
  assert.equal(await v.read('Shared/a.md'), 'A');
  assert.equal(await v.read('Shared/b.md'), 'B');
});

test('rename of a missing source throws', async () => {
  const v = new FakeVault();
  await assert.rejects(() => v.rename('Shared/nope.md', 'Shared/yes.md'), /not found/i);
});

test('directory rename moves every descendant and leaves nothing at the old prefix', async () => {
  const v = new FakeVault();
  v.seed('Shared/Notes/a.md', 'f', 'A');
  v.seed('Shared/Notes/deep/b.md', 'f', 'B');
  v.seed('Shared/Notes/deep/empty', 'd');
  v.seed('Shared/other.md', 'f', 'O');

  await v.rename('Shared/Notes', 'Shared/Archive');

  assert.deepEqual(v.snapshot(), {
    'Shared/Archive/a.md': 'A',
    'Shared/Archive/deep/b.md': 'B',
    'Shared/other.md': 'O',
  });
  assert.equal(await v.exists('Shared/Archive/deep/empty'), true, 'empty child folders move too');
  assert.equal(await v.exists('Shared/Notes'), false);
  assert.equal(await v.exists('Shared/Notes/a.md'), false);
  // A sibling whose name merely starts with the old name must not be dragged along.
  assert.equal(await v.exists('Shared/other.md'), true);
});

test('a directory rename does not capture a sibling sharing the name prefix', async () => {
  const v = new FakeVault();
  v.seed('Shared/Notes/a.md', 'f', 'A');
  v.seed('Shared/Notes2/b.md', 'f', 'B');

  await v.rename('Shared/Notes', 'Shared/Archive');

  assert.equal(await v.read('Shared/Notes2/b.md'), 'B');
  assert.equal(await v.read('Shared/Archive/a.md'), 'A');
});

// ---------------------------------------------------------------- trash (I1)

// Invariant I1 is "no irreversible destruction, ever". A test can only prove that
// positively if the fake retains what it removed.
test('trashLocal removes from the live set but retains the bytes', async () => {
  const v = new FakeVault();
  v.seed('Shared/gone.md', 'f', 'precious');

  await v.trashLocal('Shared/gone.md');

  assert.equal(await v.exists('Shared/gone.md'), false);
  assert.equal(v.wasTrashed('Shared/gone.md'), true);
  const [entry] = v.trashedFor('Shared/gone.md');
  assert.equal(entry.data, 'precious');
  assert.equal(entry.kind, 'f');
  assert.ok(entry.trashPath.startsWith('.trash/'), 'retained under the vault-local .trash');
  assert.equal(v.trashed.get(entry.trashPath)?.data, 'precious');
});

test('trashing a directory retains every descendant', async () => {
  const v = new FakeVault();
  v.seed('Shared/Notes/a.md', 'f', 'A');
  v.seed('Shared/Notes/deep/b.md', 'f', 'B');

  await v.trashLocal('Shared/Notes');

  assert.deepEqual(v.snapshot(), {});
  assert.equal(v.wasTrashed('Shared/Notes/a.md'), true);
  assert.equal(v.trashedFor('Shared/Notes/deep/b.md')[0].data, 'B');
  assert.deepEqual(
    [...v.trashed.values()].map((e) => e.originalPath).sort(),
    ['Shared/Notes', 'Shared/Notes/a.md', 'Shared/Notes/deep', 'Shared/Notes/deep/b.md'],
    'the folder, the intermediate folder and both files are all retained',
  );
  assert.equal(await v.exists('Shared'), true, 'the parent folder is not swept up');
});

test('trashing the same path twice retains both copies', async () => {
  const v = new FakeVault();
  v.seed('Shared/a.md', 'f', 'first');
  await v.trashLocal('Shared/a.md');
  v.seed('Shared/a.md', 'f', 'second');
  await v.trashLocal('Shared/a.md');

  assert.deepEqual(
    v.trashedFor('Shared/a.md').map((e) => e.data).sort(),
    ['first', 'second'],
    'the .trash destination is uniquified, so nothing is ever overwritten',
  );
});

test('trashLocal on a missing path throws rather than silently succeeding', async () => {
  const v = new FakeVault();
  await assert.rejects(() => v.trashLocal('Shared/nope.md'), /not found/i);
});

// ---------------------------------------------------------------- visibility

// Spec test 39: a tombstoned folder whose only remaining child is `.git` must not
// be swept. That test is only meaningful if list() cannot see the dotfile and
// listDir() can — which is the real split between getAllLoadedFiles() and adapter.list().
test('list hides dot paths that exists and listDir can still see', async () => {
  const v = new FakeVault();
  v.seed('Shared/Notes/a.md', 'f', 'A');
  v.seed('Shared/Notes/.git/config', 'f', 'gitconfig');

  const listed = v.list().map((e) => e.path);
  assert.ok(!listed.some((p) => p.includes('.git')), 'the loaded-file index does not carry dotfiles');
  assert.ok(listed.includes('Shared/Notes/a.md'));

  assert.equal(await v.exists('Shared/Notes/.git/config'), true, 'the adapter sees dotfiles');
  assert.deepEqual(await v.listDir('Shared/Notes'), ['Shared/Notes/.git', 'Shared/Notes/a.md']);
});

test('listDir returns direct children only, and throws for a path that is absent or a file', async () => {
  const v = new FakeVault();
  v.seed('Shared/Notes/deep/b.md', 'f', 'B');
  v.seed('Shared/Notes/a.md', 'f', 'A');

  assert.deepEqual(await v.listDir('Shared/Notes'), ['Shared/Notes/a.md', 'Shared/Notes/deep']);
  // Invariant I2: absence of evidence is never a delete. An empty array for a
  // directory that is not there would read to the folder sweep as "safe to remove".
  await assert.rejects(() => v.listDir('Shared/Missing'), /not found/i);
  await assert.rejects(() => v.listDir('Shared/Notes/a.md'), /not a folder/i);
});

test('listDir on the vault root lists top-level entries', async () => {
  const v = new FakeVault();
  v.seed('Shared/a.md', 'f', 'A');
  v.seed('.obsidian/plugins', 'd');

  assert.deepEqual(await v.listDir(''), ['.obsidian', 'Shared']);
});

test('isOpenInLeaf reflects setOpen and folds the path', () => {
  const v = new FakeVault();
  v.seed('Shared/a.md', 'f', 'A');

  assert.equal(v.isOpenInLeaf('Shared/a.md'), false);
  v.setOpen('Shared/a.md', true);
  assert.equal(v.isOpenInLeaf('shared/A.MD'), true);
  v.setOpen('Shared/a.md', false);
  assert.equal(v.isOpenInLeaf('Shared/a.md'), false);
});

// ---------------------------------------------------------------- fault injection

test('failNext makes exactly the next call of that op throw', async () => {
  const v = new FakeVault();
  v.seed('Shared/a.md', 'f', 'A');
  const boom = new Error('EBUSY');

  v.failNext('rename', boom);
  await assert.rejects(() => v.rename('Shared/a.md', 'Shared/b.md'), (e) => e === boom);
  assert.equal(await v.exists('Shared/a.md'), true, 'a failed rename does not move anything');

  await v.rename('Shared/a.md', 'Shared/b.md');
  assert.equal(await v.read('Shared/b.md'), 'A');
});

test('failNext queues one failure per call and does not leak to other ops', async () => {
  const v = new FakeVault();
  v.seed('Shared/a.md', 'f', 'A');
  v.failNext('create', new Error('first'));
  v.failNext('create', new Error('second'));

  await assert.rejects(() => v.create('Shared/b.md', 'B'), /first/);
  await assert.rejects(() => v.create('Shared/c.md', 'C'), /second/);
  await v.create('Shared/d.md', 'D');
  assert.equal(await v.read('Shared/d.md'), 'D');
  assert.equal(await v.read('Shared/a.md'), 'A', 'the create failures did not touch other ops');
});

// ---------------------------------------------------------------- call log

// Group B asserts things like "create was never called with ''". End-state
// assertions cannot see a transient empty stub that was written and then fixed.
test('the calls log records operations in order with their arguments', async () => {
  const v = new FakeVault();
  v.seed('Shared', 'd');

  await v.create('Shared/a.md', 'A');
  await v.rename('Shared/a.md', 'Shared/b.md');
  v.isOpenInLeaf('Shared/b.md');
  await v.trashLocal('Shared/b.md');

  assert.deepEqual(v.calls, [
    { op: 'create', args: ['Shared/a.md', 'A'] },
    { op: 'rename', args: ['Shared/a.md', 'Shared/b.md'] },
    { op: 'isOpenInLeaf', args: ['Shared/b.md'] },
    { op: 'trashLocal', args: ['Shared/b.md'] },
  ]);
  assert.deepEqual(v.callsTo('create'), [{ op: 'create', args: ['Shared/a.md', 'A'] }]);
  assert.equal(v.calls.some((c) => c.op === 'create' && c.args[1] === ''), false);
});

test('a throwing call is still recorded, and seed writes nothing to the log', async () => {
  const v = new FakeVault();
  v.seed('Shared/a.md', 'f', 'A');
  assert.deepEqual(v.calls, [], 'seed is test setup, not a port call');

  // The subject here is the call LOG, but the rejection is still pinned: an
  // unmatched one would let this pass on a `create` that refused for some reason
  // other than the occupied path, and the log assertion below would look like
  // proof that the occupancy check ran.
  await assert.rejects(() => v.create('Shared/a.md', ''), /exists/i);
  assert.deepEqual(v.calls, [{ op: 'create', args: ['Shared/a.md', ''] }]);

  v.resetCalls();
  assert.deepEqual(v.calls, []);
});

// ---------------------------------------------------------------- FakeDocs

test('insertIfEmpty seeds an empty doc and refuses a populated one', async () => {
  const docs = new FakeDocs();

  const empty = await docs.openHeadless('n_a');
  assert.equal(empty.text, '');
  assert.equal(await docs.insertIfEmpty(empty.handle, 'hello'), true);
  assert.equal(docs.text('n_a'), 'hello');

  // Invariant I5: exactly one client ever writes initial content. A second seed
  // would concatenate two copies into every peer's note.
  const again = await docs.openHeadless('n_a');
  assert.equal(again.text, 'hello');
  assert.equal(await docs.insertIfEmpty(again.handle, 'goodbye'), false);
  assert.equal(docs.text('n_a'), 'hello', 'a refused insert leaves the content untouched');
});

test('openHeadless on an unsynced room reports synced false and still returns a usable handle', async () => {
  const docs = new FakeDocs();
  docs.setText('n_a', 'remote content');
  docs.setSynced('n_a', false);

  const opened = await docs.openHeadless('n_a');
  assert.equal(opened.synced, false);
  assert.equal(opened.handle.room, 'n_a');
  // Invariant I4 is the CALLER's obligation to branch on `synced`. The fake must
  // not quietly enforce it, or a caller that ignores the flag would pass its tests.
  docs.close(opened.handle);
  assert.equal(docs.openCount('n_a'), 0);
});

test('FakeDocs tracks open handles so a test can prove they are released', async () => {
  const docs = new FakeDocs();
  const a = await docs.openHeadless('n_a');
  const b = await docs.openHeadless('n_a');

  assert.equal(docs.openCount('n_a'), 2);
  assert.equal(docs.totalOpens('n_a'), 2);
  assert.equal(docs.allClosed(), false);

  docs.close(a.handle);
  docs.close(a.handle);   // idempotent: callers close in a finally block
  assert.equal(docs.openCount('n_a'), 1);

  docs.close(b.handle);
  assert.equal(docs.openCount('n_a'), 0);
  assert.equal(docs.allClosed(), true);
});

test('insertIfEmpty on a closed handle throws', async () => {
  const docs = new FakeDocs();
  const opened = await docs.openHeadless('n_a');
  docs.close(opened.handle);

  await assert.rejects(() => docs.insertIfEmpty(opened.handle, 'x'), /closed/i);
  assert.equal(docs.text('n_a'), '');
});

test('FakeDocs.failNext fails exactly one openHeadless', async () => {
  const docs = new FakeDocs();
  docs.failNext('openHeadless', new Error('provider down'));

  await assert.rejects(() => docs.openHeadless('n_a'), /provider down/);
  const opened = await docs.openHeadless('n_a');
  assert.equal(opened.synced, true);
  assert.deepEqual(docs.calls.map((c) => c.op), ['openHeadless', 'openHeadless']);
});

// ── Regressions found in review of this slice ────────────────────────────────

// listDir must enumerate from the RESOLVED literal path. Half-resolving (existence
// case-insensitively, children by the caller's casing) answers "exists and empty"
// for a case variant — the invariant I2 trap. The reconciler's empty-folder sweep
// walks tree-cased paths while the disk holds literal case, so this would trash a
// folder that still holds files.
test('listDir enumerates children for a case-variant request', async () => {
  const v = new FakeVault();
  v.seed('Shared/Archive', 'd');
  v.seed('Shared/Archive/keep.md', 'f', 'content');
  v.seed('Shared/Archive/.git/config', 'f', '[core]');

  const exact = await v.listDir('Shared/Archive');
  const variant = await v.listDir('Shared/archive');
  assert.deepEqual(variant, exact);
  assert.ok(variant.length > 0, 'a case variant must not read as an empty folder');
  assert.ok(variant.some((p) => p.endsWith('keep.md')));
});

test('listDir still throws for a genuinely missing folder', async () => {
  const v = new FakeVault();
  v.seed('Shared/Archive', 'd');
  // MATCHED on "not found", which is the whole claim in the name. `listDir` has two
  // rejections and the reconciler's empty-folder sweep reads them differently; an
  // unmatched `rejects` here would be satisfied by the "not a folder" one, or by a
  // TypeError from a signature that no longer takes a path at all.
  await assert.rejects(() => v.listDir('Shared/Nope'), /not found/i);
});

// Real vault.rename refuses to move a folder inside itself.
test('rename refuses to move a folder into its own subtree', async () => {
  const v = new FakeVault();
  v.seed('Notes/a.md', 'f', 'x');
  await assert.rejects(() => v.rename('Notes', 'Notes/sub'), /into itself/);
  await assert.rejects(() => v.rename('Notes', 'notes/sub'), /into itself/);
  // the vault is untouched by the refusal
  assert.equal(await v.exists('Notes/a.md'), true);
  // a move to a genuine sibling still works
  await v.createFolder('Other');
  await v.rename('Notes', 'Other/Notes');
  assert.equal(await v.exists('Other/Notes/a.md'), true);
});

// ---------------------------------------------------------------- bytes (P2 §8.5)

// PNG magic plus a CRLF pair: a byte string no UTF-8 round trip survives, which is
// exactly what makes it a proof that content is stored as BYTES.
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0x00, 0xfe]);

test('content is one byte-backed store, with text encoded and decoded at the edge', async () => {
  const v = new FakeVault();
  v.seed('Shared/note.md', 'f', 'the body');

  // Text written through `create` reads back as bytes...
  await v.create('Shared/other.md', 'other body');
  assert.deepEqual(await v.readBinary('Shared/other.md'), new TextEncoder().encode('other body'));
  // ...and bytes written through `createBinary` read back as text.
  await v.createBinary('Shared/utf8.md', new TextEncoder().encode('from bytes'));
  assert.equal(await v.read('Shared/utf8.md'), 'from bytes');

  // A parallel string field would let this pass while production threw.
  assert.deepEqual(await v.readBinary('Shared/note.md'), new TextEncoder().encode('the body'));
});

test('binary content survives byte-for-byte, and text views of it are lossy', async () => {
  const v = new FakeVault();
  v.seed('Shared', 'd');
  await v.createBinary('Shared/diagram.png', PNG);

  assert.deepEqual(await v.readBinary('Shared/diagram.png'), PNG);
  assert.deepEqual(v.binarySnapshot()['Shared/diagram.png'], PNG);
  // `snapshot()` keeps returning strings so every existing assertion still reads
  // the same; for a PNG that view is lossy, which is the honest answer.
  assert.notEqual(v.snapshot()['Shared/diagram.png'], undefined);
  assert.notDeepEqual(
    new TextEncoder().encode(v.snapshot()['Shared/diagram.png']),
    PNG,
    'decoding a PNG as UTF-8 is lossy — the bytes are the truth, not the string',
  );

  // seedBinary is the setup counterpart and stays out of the call log.
  const w = new FakeVault();
  w.seedBinary('Shared/photo.heic', PNG);
  assert.deepEqual(w.calls, []);
  assert.deepEqual(await w.readBinary('Shared/photo.heic'), PNG);
});

test('readBinary hands back a copy, so a caller cannot edit the vault through it', async () => {
  const v = new FakeVault();
  v.seedBinary('Shared/diagram.png', PNG);

  const first = await v.readBinary('Shared/diagram.png');
  first[0] = 0x00;
  assert.deepEqual(await v.readBinary('Shared/diagram.png'), PNG, 'the vault is unchanged');
});

test('createBinary refuses an occupied path and a missing parent, like create', async () => {
  const v = new FakeVault();
  v.seed('Shared/diagram.png', 'f', 'incumbent');

  await assert.rejects(() => v.createBinary('shared/DIAGRAM.PNG', PNG), /exists/i);
  assert.equal(await v.read('Shared/diagram.png'), 'incumbent', 'the incumbent is untouched');
  await assert.rejects(() => v.createBinary('Shared/Nested/x.png', PNG), /parent/i);
});

test('readBinary rejects for an absent path and for a directory', async () => {
  const v = new FakeVault();
  v.seed('Shared', 'd');

  await assert.rejects(() => v.readBinary('Shared/nope.png'), /not found/i);
  await assert.rejects(() => v.readBinary('Shared'), /not a file/i);
});

// Invariant I2: `stat` resolving null means "definitely not there". "I could not
// look" has to be a rejection, or the two collapse into one value and an
// unreadable file reads as a deleted one.
test('stat reports kind, size and a monotonic mtime, and null only for a real absence', async () => {
  const v = new FakeVault();
  v.seed('Shared', 'd');
  await v.createBinary('Shared/diagram.png', PNG);

  const first = (await v.stat('Shared/diagram.png'))!;
  assert.equal(first.kind, 'f');
  assert.equal(first.bytes, PNG.length);
  assert.equal((await v.stat('Shared'))!.kind, 'd');
  assert.equal(await v.stat('Shared/missing.png'), null);

  // Every write bumps the mtime, so "size and mtime still agree" is a branch a
  // test can actually miss rather than one that is always true.
  await v.create('Shared/note.md', 'x');
  const note = (await v.stat('Shared/note.md'))!;
  assert.ok(note.mtime > first.mtime, `${note.mtime} must be later than ${first.mtime}`);

  // A rename moves the file; it does not rewrite it.
  await v.rename('Shared/diagram.png', 'Shared/renamed.png');
  assert.equal((await v.stat('Shared/renamed.png'))!.mtime, first.mtime);

  const boom = new Error('EIO');
  v.failNext('stat', boom);
  await assert.rejects(() => v.stat('Shared/renamed.png'), (e) => e === boom);
});

// I1 proven positively for a binary: the bytes are retained, not a lossy string.
test('trashLocal retains an attachment byte-for-byte', async () => {
  const v = new FakeVault();
  v.seedBinary('Shared/diagram.png', PNG);

  await v.trashLocal('Shared/diagram.png');

  assert.equal(await v.exists('Shared/diagram.png'), false);
  const [entry] = v.trashedFor('Shared/diagram.png');
  assert.deepEqual(entry.bytes, PNG);
  assert.equal(entry.kind, 'f');
});

test('the new operations are logged and fault-injectable like every other one', async () => {
  const v = new FakeVault();
  v.seed('Shared', 'd');

  await v.createBinary('Shared/a.png', PNG);
  await v.readBinary('Shared/a.png');
  await v.stat('Shared/a.png');

  assert.deepEqual(v.calls.map((c) => c.op), ['createBinary', 'readBinary', 'stat']);
  assert.equal(v.callsTo('createBinary')[0].args[0], 'Shared/a.png');

  const boom = new Error('EBUSY');
  v.failNext('createBinary', boom);
  await assert.rejects(() => v.createBinary('Shared/b.png', PNG), (e) => e === boom);
  assert.equal(await v.exists('Shared/b.png'), false, 'a failed write leaves nothing behind');
  v.failNext('readBinary', new Error('EIO'));
  await assert.rejects(() => v.readBinary('Shared/a.png'), /EIO/);
});

// ---------------------------------------------------------------- FakeBlobs

test('put stores an object the store itself verified, and has reports it', async () => {
  const blobs = new FakeBlobs();
  const sha = await hashOfBytes(PNG);

  assert.deepEqual(await blobs.has(sha), { present: false });
  assert.equal(await blobs.put(sha, PNG), true);
  assert.deepEqual(await blobs.has(sha), { present: true, bytes: PNG.length });
  assert.deepEqual(blobs.stored(sha), PNG);
  assert.deepEqual(blobs.calls.map((c) => c.op), ['has', 'put', 'has']);
});

// A store that took the caller's word for the hash would let a corrupted upload
// become the canonical copy of the file, on every peer.
test('put refuses bytes that do not hash to the name they are stored under', async () => {
  const blobs = new FakeBlobs();
  const wrong = 'a'.repeat(64);

  assert.equal(await blobs.put(wrong, PNG), false);
  assert.match(String((blobs.lastError as Error).message), /digest mismatch/);
  assert.equal(blobs.objectCount(), 0, 'nothing at all is stored');
  assert.deepEqual(await blobs.has(wrong), { present: false });
});

test('put refuses an object over the limit and reports why', async () => {
  const blobs = new FakeBlobs();
  blobs.setLimits({ maxFileBytes: 4, freeBytes: 10 });
  const sha = await hashOfBytes(PNG);

  assert.equal(await blobs.put(sha, PNG), false);
  assert.match(String((blobs.lastError as Error).message), /too large/);
  assert.equal(blobs.objectCount(), 0);
  assert.deepEqual(await blobs.limits(), { maxFileBytes: 4, freeBytes: 10 });

  // A queued refusal models the rest of the family (507, 422) without inventing
  // status codes the fake does not have.
  blobs.setLimits({ maxFileBytes: 1024 });
  const quota = new Error('507 insufficient storage');
  blobs.refuseNextPut(quota);
  assert.equal(await blobs.put(sha, PNG), false);
  assert.equal(blobs.lastError, quota);
  assert.equal(await blobs.put(sha, PNG), true, 'the refusal was for exactly one call');
});

test('get returns the bytes, and null for every failure there is', async () => {
  const blobs = new FakeBlobs();
  const sha = await blobs.seed(PNG);

  assert.deepEqual(await blobs.get(sha, PNG.length), PNG);
  assert.equal(await blobs.get('b'.repeat(64), PNG.length), null, 'absent object');
  assert.equal(await blobs.get(sha, PNG.length + 1), null, 'length disagrees with the reference');

  const controller = new AbortController();
  controller.abort();
  assert.equal(await blobs.get(sha, PNG.length, controller.signal), null, 'aborted');
});

// ⚠ The whole point of verifying before returning: bad bytes must never reach the
// caller, because the caller's next move is to write them at the user's path.
test('corrupt bytes are caught by digest, not by length, and get returns null', async () => {
  const blobs = new FakeBlobs();
  const sha = await blobs.seed(PNG);
  blobs.corrupt(sha);

  assert.equal(blobs.stored(sha)!.length, PNG.length, 'the damage is invisible to a size check');
  assert.equal(await blobs.get(sha, PNG.length), null);
  assert.match(String((blobs.lastError as Error).message), /digest mismatch/);
  // The store still claims to hold it — which is why `has` is not proof of bytes.
  assert.deepEqual(await blobs.has(sha), { present: true, bytes: PNG.length });
});

test('setAbsent models a blob the server no longer holds', async () => {
  const blobs = new FakeBlobs();
  const sha = await blobs.seed(PNG);

  blobs.setAbsent(sha);

  assert.deepEqual(await blobs.has(sha), { present: false });
  assert.equal(await blobs.get(sha, PNG.length), null);
});

// I2. `has` answering false for a network failure would turn "I could not ask"
// into "the bytes are gone", which at delete time is the difference between a
// rescue and a removal.
test('a transport failure throws from has, put and limits rather than answering', async () => {
  const blobs = new FakeBlobs();
  const sha = await blobs.seed(PNG);
  const down = new Error('ECONNRESET');

  blobs.failNext('has', down);
  await assert.rejects(() => blobs.has(sha), (e) => e === down);

  blobs.failNext('put', down);
  await assert.rejects(() => blobs.put(sha, PNG), (e) => e === down);

  blobs.failNext('limits', down);
  await assert.rejects(() => blobs.limits(), (e) => e === down);

  // ...and exactly one call each was affected.
  assert.deepEqual(await blobs.has(sha), { present: true, bytes: PNG.length });
});

// ⚠ `get` is the one that does NOT join that list, and the difference is the
// whole contract. `ObsidianBlobPort.get` catches everything and answers null —
// its header says so — and the reconciler is written against exactly that: it
// branches on the null and then on `lastError`, never on a catch. A fake that
// threw from `get` would let a test drive a failure shape production cannot
// produce, and pass on a code path the real port never reaches.
test('an injected get failure answers null, the one way the real port can fail', async () => {
  const blobs = new FakeBlobs();
  const sha = await blobs.seed(PNG);
  const down = new BlobTransport('socket hang up');

  blobs.failNext('get', down);
  assert.equal(await blobs.get(sha, PNG.length), null, 'null, never a throw');
  assert.equal(blobs.lastError, down, 'and the reason is what the caller branches on');

  // ...and exactly one call was affected.
  assert.deepEqual(await blobs.get(sha, PNG.length), PNG);
});

// ⚠ Nothing exercises this today: the publish settle check refuses a 0-byte file
// upstream, so no caller ever offers one. That is precisely the condition under
// which a fake drifts from the port it stands in for — the divergence is real,
// and nothing trips over it to say so. `ObsidianBlobPort.put` turns a zero-length
// object away before any request, because `bytes a-b/total` has no spelling for
// one and the routes therefore cannot express it.
test('put refuses a zero-length object, exactly as the real port does', async () => {
  const blobs = new FakeBlobs();
  const empty = new Uint8Array(0);
  const sha = await hashOfBytes(empty);

  assert.equal(await blobs.put(sha, empty), false);
  assert.ok(blobs.lastError instanceof BlobDigestMismatch, `got ${String(blobs.lastError)}`);
  assert.equal(blobs.objectCount(), 0, 'nothing at all is stored');

  // A queued refusal does not get in ahead of it: the object never reaches a
  // server, so no server answer can be the thing that turned it away.
  const quota = new Error('507 insufficient storage');
  blobs.refuseNextPut(quota);
  assert.equal(await blobs.put(sha, empty), false);
  assert.ok(blobs.lastError instanceof BlobDigestMismatch, 'the zero-length refusal, not the 507');
  assert.equal(await blobs.put(await hashOfBytes(PNG), PNG), false, 'the 507 is still queued');
  assert.equal(blobs.lastError, quota);
});

// The typed errors are the port's contract rather than decoration: `Reconciler`
// reads `lastError instanceof BlobUnavailable` to tell "the store does not hold
// these bytes" from "the network did not answer", and reports only the first to
// the user. A fake that answered plain Errors would make that check — and every
// future sibling of it — untestable through the fakes.
test('every refusal carries the type the real port would carry', async () => {
  const blobs = new FakeBlobs();
  const sha = await hashOfBytes(PNG);

  blobs.setLimits({ maxFileBytes: 4 });
  assert.equal(await blobs.put(sha, PNG), false);
  assert.ok(blobs.lastError instanceof BlobTooLarge, `got ${String(blobs.lastError)}`);

  blobs.setLimits({ maxFileBytes: 1024 });
  assert.equal(await blobs.put('a'.repeat(64), PNG), false);
  assert.ok(blobs.lastError instanceof BlobDigestMismatch, `got ${String(blobs.lastError)}`);

  assert.equal(await blobs.get('b'.repeat(64), PNG.length), null);
  assert.ok(blobs.lastError instanceof BlobUnavailable, `got ${String(blobs.lastError)}`);

  assert.equal(await blobs.put(sha, PNG), true);
  assert.equal(await blobs.get(sha, PNG.length + 1), null);
  assert.ok(blobs.lastError instanceof BlobDigestMismatch, `got ${String(blobs.lastError)}`);

  const controller = new AbortController();
  controller.abort();
  assert.equal(await blobs.get(sha, PNG.length, controller.signal), null);
  assert.ok(blobs.lastError instanceof BlobTransport, `got ${String(blobs.lastError)}`);
});

test('the same bytes stored twice are one object', async () => {
  const blobs = new FakeBlobs();
  const sha = await hashOfBytes(PNG);

  assert.equal(await blobs.put(sha, PNG), true);
  assert.equal(await blobs.put(sha, PNG.slice()), true);

  assert.equal(blobs.objectCount(), 1, 'content addressing dedups by construction');
});

// A fake that has drifted from the port it stands in for is worse than no fake:
// the engine is written against `BlobPort`, and every Group B test proves the
// engine against THIS. If the two ever disagree about a method's name or its
// arity, the suite goes on passing while the real port is never exercised.
test('FakeBlobs and ObsidianBlobPort present the same surface', async () => {
  const { ObsidianBlobPort } = await import('./ObsidianBlobPort.ts');
  const fake = new FakeBlobs();
  const real = new ObsidianBlobPort({
    serverUrl: 'ws://127.0.0.1:9', serverKey: 'sk_x', workspaceId: 'w', request: nodeRequestUrl,
  });

  for (const method of ['has', 'put', 'get', 'limits'] as const) {
    assert.equal(typeof fake[method], 'function', `FakeBlobs.${method}`);
    assert.equal(typeof real[method], 'function', `ObsidianBlobPort.${method}`);
    assert.equal(
      fake[method].length, real[method].length,
      `${method}() takes a different number of arguments on the fake than on the real port`,
    );
  }
  assert.equal('lastError' in fake, true);
  assert.equal('lastError' in real, true);
});

// `implements BlobPort` on both classes is a compile-time claim; this is the
// runtime half, because the engine is handed one or the other through the same
// binding and a shape that only type-checks is not enough.
test('a BlobPort binding accepts either implementation', async () => {
  const { ObsidianBlobPort } = await import('./ObsidianBlobPort.ts');
  const ports: BlobPort[] = [
    new FakeBlobs(),
    new ObsidianBlobPort({
      serverUrl: 'ws://127.0.0.1:9', serverKey: 'sk_x', workspaceId: 'w', request: nodeRequestUrl,
    }),
  ];
  assert.equal(ports.length, 2);
});

// ---------------------------------------------------------------- the editor

// `FakeEditorBinding` is the fake this failure was hiding behind. Its
// predecessor recorded `mount(notePath, text)` and returned true, so no test
// could distinguish "the editor is showing the shared document" from "a dispatch
// was issued at an editor showing something else entirely". The tests below are
// about the fake itself: that it really does keep a document, that the document
// really can diverge from the `Y.Text`, and that a divergence really does hurt.

class TestAwareness implements SessionAwareness {
  readonly fields = new Map<string, unknown>();
  setLocalStateField(field: string, value: unknown): void {
    this.fields.set(field, value);
  }
}

function ytext(content: string): Y.Text {
  const doc = new Y.Doc();
  const text = doc.getText('content');
  if (content.length > 0) text.insert(0, content);
  return text;
}

/**
 * `bufferOf` + `apply` on the `take-shared` arm, which is what the single
 * `mount` these tests used to call always did. Spelled out here rather than
 * hidden behind a convenience method on the fake, because the arm chosen is the
 * whole of what the session decides and a fake that picked one for you would be
 * back to modelling a port as an outcome.
 */
function bind(
  editor: FakeEditorBinding,
  notePath: string,
  text: Y.Text,
  awareness: SessionAwareness,
): MountResult {
  const expect = editor.bufferOf(notePath);
  if (expect === null) return { ok: false };
  return editor.apply(notePath, text, awareness, { kind: 'take-shared', expect });
}

test('the fake editor keeps its own document, which the shared text does not touch', () => {
  const editor = new FakeEditorBinding();
  editor.openLeaf('Shared/a.md', 'what the file holds');

  assert.equal(editor.document('Shared/a.md'), 'what the file holds');
  assert.equal(editor.document('Shared/absent.md'), undefined, 'no leaf, no document');
});

test('a mount makes the editor equal the Y.Text it binds', () => {
  const editor = new FakeEditorBinding();
  editor.openLeaf('Shared/a.md', 'the stale local revision');
  const text = ytext('the workspace revision');

  assert.deepEqual(
    bind(editor, 'Shared/a.md', text, new TestAwareness()),
    { ok: true, replaced: 'the stale local revision' },
    'and says what it displaced, which is the only copy of it there was',
  );
  assert.equal(editor.document('Shared/a.md'), 'the workspace revision');
});

test('a remote delta into a DIVERGED editor raises the production RangeError', () => {
  // This is the fake earning its place. `YSyncPluginValue._observer` translates a
  // Y.Text delta into CodeMirror changes at Y.Text offsets and checks nothing
  // about the editor's length; the observer in the fake is that translation,
  // verbatim, over a real `EditorState`. Force the divergence back open after
  // the mount — which is the state a mount that never equalised anything leaves
  // behind — and the error the user's console was full of appears headlessly:
  //
  //   RangeError: Invalid change range 15 to 16 (in doc of length 0)
  const editor = new FakeEditorBinding();
  editor.openLeaf('Shared/a.md', 'fourteen chars');
  const text = ytext('fourteen chars');
  bind(editor, 'Shared/a.md', text, new TestAwareness());

  editor.openLeaf('Shared/a.md', '');

  assert.throws(
    () => { text.insert(text.length, '!'); },
    /Invalid change range 14 to 14 \(in doc of length 0\)/,
  );
});

test('a remote delta into an EQUAL editor applies cleanly', () => {
  const editor = new FakeEditorBinding();
  editor.openLeaf('Shared/a.md', 'the stale local revision');
  const text = ytext('the workspace revision');
  bind(editor, 'Shared/a.md', text, new TestAwareness());

  text.insert(text.length, ', extended');

  assert.equal(editor.document('Shared/a.md'), 'the workspace revision, extended');
});

test('unmounting stops the editor tracking the document', () => {
  const editor = new FakeEditorBinding();
  editor.openLeaf('Shared/a.md', 'body');
  const text = ytext('body');
  bind(editor, 'Shared/a.md', text, new TestAwareness());

  editor.unmount();
  text.insert(text.length, ' more');

  assert.equal(editor.document('Shared/a.md'), 'body', 'the delta went nowhere');
  assert.equal(editor.unmounts, 1);
});

test('a leaf whose state has no compartment has no buffer to decide about', () => {
  // `Compartment.reconfigure` aimed at such a state is inert and silent, so
  // `bufferOf` answers null rather than handing back a document nothing can be
  // bound into. The session never gets as far as choosing an arm.
  const editor = new FakeEditorBinding();
  editor.openLeaf('Shared/a.md', 'body', { initialized: false });

  assert.equal(editor.bufferOf('Shared/a.md'), null);
  assert.deepEqual(bind(editor, 'Shared/a.md', ytext('shared'), new TestAwareness()), { ok: false });
  assert.deepEqual(editor.mounts, [], 'nothing was bound');
  assert.equal(editor.document('Shared/a.md'), 'body', 'and it wrote nothing');
});

test('a mount for a path with no leaf, or a missing one, is refused', () => {
  const editor = new FakeEditorBinding();
  editor.openLeaf('Shared/a.md', 'body');
  editor.missing.add('Shared/a.md');

  assert.deepEqual(bind(editor, 'Shared/a.md', ytext('shared'), new TestAwareness()), { ok: false });
  assert.deepEqual(
    bind(editor, 'Shared/never-opened.md', ytext('shared'), new TestAwareness()),
    { ok: false },
  );
  assert.equal(editor.mounts.length, 0);
});

// I7. The plugin may not write an open note's bytes, and `VaultPort` has no
// `modify` — so in production Obsidian's save of the dirty buffer is the only
// route by which that file changes, and it happens when Obsidian gets round to
// it. `save()` is that route, and it is explicit so a test has to say when the
// disk caught up rather than pretending it always has.
test('the editor is the only writer of an open note, and its save is explicit', async () => {
  const vault = new FakeVault();
  const editor = new FakeEditorBinding(vault);
  vault.seed('Shared/a.md', 'f', 'the stale local revision');
  editor.openLeaf('Shared/a.md', 'the stale local revision');

  bind(editor, 'Shared/a.md', ytext('the workspace revision'), new TestAwareness());
  assert.equal(await vault.read('Shared/a.md'), 'the stale local revision', 'the disk lags');

  editor.save('Shared/a.md');
  assert.equal(await vault.read('Shared/a.md'), 'the workspace revision');

  // And the port the plugin is handed genuinely cannot do this itself.
  await assert.rejects(() => vault.create('Shared/a.md', 'engine bytes'), /exists/i);
});

test('FakeEditorBinding and CodeMirrorBinding present the same surface', async () => {
  const { CodeMirrorBinding } = await import('./WorkspaceSession.ts');
  const fake: EditorBinding = new FakeEditorBinding();
  const real: EditorBinding = new CodeMirrorBinding(() => null);

  for (const method of ['bufferOf', 'apply', 'unmount'] as const) {
    assert.equal(
      fake[method].length, real[method].length,
      `${method}() takes a different number of arguments on the fake than on the real port`,
    );
  }
});

// ================================================ FakeMux — the cost model

// ⚠ WHY THESE EXIST AT ALL. Every failure the P3 spec's §4 measured against a
// real server process is a COST failure: a socket terminated at a buffer bound,
// a room past a per-socket cap whose frames are dropped with no reply, a client
// that asks for a whole vault at once and dies on every reconnect while a paced
// one completes in 875 ms. Until slice 4 this fake had no buffer, no cap and no
// per-room counters, so the one thing the client half must guarantee — that it
// paces itself, because nothing on the server does — had no failure any unit
// test could produce. An unpaced client and a paced one were the same
// observation, which is the shape of every defect this project has paid for.

/** A SyncStep1 from an empty document: "send me everything you have". */
function askForEverything(): Uint8Array {
  const doc = new Y.Doc();
  const enc = encoding.createEncoder();
  encoding.writeVarUint(enc, 0);                                  // MESSAGE_SYNC
  syncProtocol.writeSyncStep1(enc, doc);
  doc.destroy();
  return encoding.toUint8Array(enc);
}

const ASK = askForEverything();

/** Fixed-width room names, so one room's measured cost is every room's. */
function burstRoom(i: number): string {
  return `n_${String(i).padStart(6, '0')}`;
}

test('the per-room counters are taken at the CLIENT\'S edge of the wire', () => {
  // The rule, stated once and pinned here: `framesFrom` / `leavesFor` /
  // `step1sFrom` are what the client WROTE, and `framesTo` / `step2sTo` are what
  // reached its `onmessage`. That is the same place `rooms.mjs` reads a real
  // socket, so a claim written against this fake and the same claim written
  // against the real server are the same sentence.
  const mux = new FakeMux();
  const socket = mux.openSocket('ws://host/_mux');
  mux.seed('n_000000', 'history');

  socket.send(encodeMuxFrame('n_000000', ASK));

  assert.equal(mux.framesFrom('n_000000'), 1);
  assert.equal(mux.step1sFrom('n_000000'), 1);
  assert.equal(mux.leavesFor('n_000000'), 0);
  assert.equal(mux.openCount('n_000000'), 1);
  // The server's own SyncStep1 on the lazy open, then the answer to ours.
  assert.equal(mux.framesTo('n_000000'), 2);
  assert.equal(mux.step2sTo('n_000000'), 1);

  // A room nothing has named answers zero rather than undefined.
  assert.equal(mux.framesTo('n_never'), 0);
  assert.equal(mux.openCount('n_never'), 0);
});

test('a CUT room still counts what the client wrote, and counts nothing as arriving', () => {
  // ⚠ The asymmetry is the point. "The client asked" and "the client was
  // answered" are different facts, and a partition is precisely where they come
  // apart; a counter that folded them together could not see a cut at all.
  const mux = new FakeMux();
  const socket = mux.openSocket('ws://host/_mux');
  mux.seed('n_000000', 'history');
  mux.cut('n_000000');

  socket.send(encodeMuxFrame('n_000000', ASK));

  assert.equal(mux.framesFrom('n_000000'), 1, 'the client wrote a frame');
  assert.equal(mux.step1sFrom('n_000000'), 1);
  assert.equal(mux.framesTo('n_000000'), 0, 'a cut room answered');
  assert.equal(mux.openCount('n_000000'), 0, 'a cut room was opened on the server');
});

test('a DUPLICATED frame counts twice, because the client received it twice', () => {
  const mux = new FakeMux();
  const socket = mux.openSocket('ws://host/_mux');
  const seen: unknown[] = [];
  socket.onmessage = (event): void => { seen.push(event.data); };
  socket.send(encodeMuxFrame('n_000000', ASK));                  // opens the room
  const before = mux.framesTo('n_000000');
  const arrivedBefore = seen.length;

  mux.duplicate('n_000000');
  socket.push('n_000000', Uint8Array.from([9, 9, 9]));

  assert.equal(seen.length - arrivedBefore, 2, 'the fake did not duplicate');
  assert.equal(mux.framesTo('n_000000') - before, 2,
    'the count disagrees with what the client actually got');
});

test('a leave is counted whether or not the server was holding the room', () => {
  // ⚠ A leave for a room the socket does not hold is dropped BEFORE the lazy
  // open — that ordering is the endpoint's one security-relevant property and it
  // is unchanged. What is counted is that the CLIENT wrote one, because "a leave
  // that was never owed" is exactly the mistake the number exists to see.
  const mux = new FakeMux();
  const socket = mux.openSocket('ws://host/_mux');
  const empty = new Uint8Array(0);

  socket.send(encodeMuxFrame('n_held', ASK));
  socket.send(encodeMuxFrame('n_held', empty));
  socket.send(encodeMuxFrame('n_never', empty));

  assert.equal(mux.leavesFor('n_held'), 1);
  assert.equal(socket.hasRoom('n_held'), false, 'the leave did not close the room');
  assert.equal(mux.leavesFor('n_never'), 1, 'a leave for a room we never held was not counted');
  assert.equal(mux.openCount('n_never'), 0, 'a leave opened a room — the ordering is broken');
  assert.equal(mux.framesTo('n_never'), 0);
});

test('openCount is cumulative across sockets, so a reconnect cannot hide in it', () => {
  // ⚠ THE STRONGER READING, DELIBERATELY. The claim this counter exists for is
  // "the room stayed open on the server across N hydrate/evict cycles" — the
  // switchover never rebuilt the subscription. A per-socket count answers that
  // for whichever socket the test happened to look at and would walk past a
  // reconnect that reopened everything. This one reads 2, and a test that also
  // means "and it never reconnected" gets that for nothing.
  const mux = new FakeMux();
  const first = mux.openSocket('ws://host/_mux');
  first.send(encodeMuxFrame('n_000000', ASK));
  assert.equal(mux.openCount('n_000000'), 1);

  first.send(encodeMuxFrame('n_000000', ASK));
  assert.equal(mux.openCount('n_000000'), 1, 'a second frame reopened a room already held');

  mux.dropSockets();
  const second = mux.openSocket('ws://host/_mux');
  second.send(encodeMuxFrame('n_000000', ASK));
  assert.equal(mux.openCount('n_000000'), 2, 'the reconnect\'s reopen is invisible');
});

test('deferred delivery holds the server\'s writes until the microtask, or until drain()', async () => {
  // §4's correction, modelled: the server writes every full-state answer BEFORE
  // any peer can drain one, so the peak is the burst and not the link. A mode
  // that delivered synchronously would have no burst to measure and would report
  // every client as well behaved.
  const mux = new FakeMux({ deliveryMode: 'deferred' });
  const socket = mux.openSocket('ws://host/_mux');
  const seen: unknown[] = [];
  socket.onmessage = (event): void => { seen.push(event.data); };
  mux.seed('n_000000', 'history');
  mux.seed('n_000001', 'history');

  socket.send(encodeMuxFrame('n_000000', ASK));
  assert.equal(seen.length, 0, 'a deferred write reached the client inside the send');
  assert.ok(mux.queuedBytes() > 0, 'nothing was queued');

  mux.drain();
  assert.equal(seen.length, 2, 'drain() did not deliver the queue');
  assert.equal(mux.queuedBytes(), 0);

  // And the same drain arrives on its own, one microtask later.
  socket.send(encodeMuxFrame('n_000001', ASK));
  assert.equal(seen.length, 2, 'the second write did not queue');
  await Promise.resolve();
  assert.equal(seen.length, 4, 'the queue never drained by itself');
  assert.equal(mux.queuedBytes(), 0);
});

test('a RELEASED frame meets the buffer like any other write', () => {
  // ⚠ A release is the server writing again, so it queues like anything else.
  // A release that reached past the outbox would be a way for a test to move
  // bytes the bound never saw — a fake that cannot express the failure it exists
  // for, which is how four of the five fakes in this repo hid a defect.
  const mux = new FakeMux({ deliveryMode: 'deferred' });
  const socket = mux.openSocket('ws://host/_mux');
  const seen: unknown[] = [];
  socket.onmessage = (event): void => { seen.push(event.data); };
  mux.seed('n_000000', 'history');

  socket.send(encodeMuxFrame('n_000000', ASK));
  mux.drain();
  assert.equal(seen.length, 2, 'the handshake never arrived');

  mux.hold('n_000000');
  socket.push('n_000000', Uint8Array.from([9, 9, 9]));
  assert.equal(mux.parkedCount('n_000000'), 1, 'the frame was not parked');
  assert.equal(mux.queuedBytes(), 0, 'a parked frame is in the outbox as well');

  mux.release('n_000000');
  assert.equal(seen.length, 2, 'the release reached past the outbox');
  assert.ok(mux.queuedBytes() > 0, 'the released frame is in no buffer at all');

  mux.drain();
  assert.equal(seen.length, 3);
});

test('the bound is taken BEFORE the write: the queue is never seen above it, and crossing it is a 1006', () => {
  // ⚠ THE ORDER IS THE WHOLE MECHANISM. The first version of the real bound read
  // `bufferedAmount` AFTER the send, so it terminated on the first observation
  // above the bound rather than before crossing it — a true bound of "128 MiB
  // plus one message", where one message is a whole room's state and nothing in
  // the codebase caps a document. Measured then at 3.56x the bound; measured
  // after the reorder at 0.70x, with the frame never reaching the wire.
  const sizing = new FakeMux({ deliveryMode: 'deferred' });
  const sizingSocket = sizing.openSocket('ws://host/_mux');
  sizing.seed(burstRoom(0), 'x'.repeat(64));
  sizingSocket.send(encodeMuxFrame(burstRoom(0), ASK));
  const perRoom = sizing.queuedBytes();
  assert.ok(perRoom > 0, 'the sizing probe queued nothing');
  const bound = perRoom * 3;

  const mux = new FakeMux({ deliveryMode: 'deferred', hardBufferedBytes: bound });
  for (let i = 0; i < 8; i++) mux.seed(burstRoom(i), 'x'.repeat(64));
  const socket = mux.openSocket('ws://host/_mux');
  let closeCode: number | null = null;
  socket.onclose = (event): void => { closeCode = (event as { code: number }).code; };

  let wrote = 0;
  for (let i = 0; i < 8 && socket.readyState === 1; i++) {
    socket.send(encodeMuxFrame(burstRoom(i), ASK));
    wrote += 1;
  }

  assert.equal(mux.stats.overflows, 1, 'the bound never fired');
  assert.equal(closeCode, 1006, `the socket closed with ${String(closeCode)}, not 1006`);
  assert.ok(wrote < 8, 'every room was written despite the bound');
  assert.equal(mux.queuedBytes(), 0, 'the terminated socket kept its queue');
  // ⚠ BOTH SIDES OF THE GAUGE, because `<=` alone is satisfied by a gauge that
  // never moves — and a peak that reads zero forever would pass every bound
  // assertion in this file while measuring nothing at all.
  assert.ok(mux.stats.peakQueuedBytes > 0, 'the peak gauge never moved');
  assert.ok(
    mux.stats.peakQueuedBytes <= bound,
    `the queue was observed at ${mux.stats.peakQueuedBytes} against a bound of ${bound} — `
    + 'the size test is being taken after the write rather than before it',
  );
});

test('a socket past maxRooms drops the new room\'s first frame, counts it, and heals on a leave', () => {
  // The shipped shape: no reply, no error, no close — so from the client's side a
  // capped room and a slow one are the same silence, and the count is the only
  // place the refusal exists at all. It heals, because the honest failure is
  // "refused, and may open later" rather than "dead forever": a client waiting on
  // a handler the server will never answer is the failure the roster's own
  // ceiling exists to replace with a number.
  const mux = new FakeMux({ maxRooms: 2 });
  const socket = mux.openSocket('ws://host/_mux');

  socket.send(encodeMuxFrame('n_000000', ASK));
  socket.send(encodeMuxFrame('n_000001', ASK));
  socket.send(encodeMuxFrame('n_000002', ASK));

  assert.deepEqual(socket.openRooms(), ['n_000000', 'n_000001']);
  assert.equal(mux.stats.capped, 1, 'the third room was not refused');
  assert.equal(mux.framesTo('n_000002'), 0, 'a capped room answered something');
  assert.equal(mux.openCount('n_000002'), 0);
  assert.equal(socket.readyState, 1, 'the cap closed the socket');

  socket.send(encodeMuxFrame('n_000000', new Uint8Array(0)));            // the leave
  socket.send(encodeMuxFrame('n_000002', ASK));

  assert.equal(mux.openCount('n_000002'), 1, 'the refusal never healed');
  assert.ok(mux.framesTo('n_000002') > 0);
  assert.equal(mux.stats.capped, 1, 'the healed frame was counted as capped again');
});

test('an UNPACED 2,000-room burst dies at the bound and a PACED one lives', async () => {
  // ⚠ THIS IS THE CONTROL THE WHOLE COST MODEL EXISTS FOR, and if the fake cannot
  // produce both halves of it then it cannot test the wave and this instrument is
  // not done. It is §4's measurement in miniature: the same vault that dies
  // unpaced (133.56 MiB terminated at the bound, 3 of 2,000 rooms delivered)
  // completes in waves of 200 at a peak of 0.99x of ONE WAVE — 0.099x of the
  // vault. Nothing on the server enforces the pacing, which is precisely why the
  // client must, and why "the client paced itself" has to be a thing a unit test
  // can fail on.
  const ROOMS = 2_000;
  const WAVE = 200;
  const BODY = 'x'.repeat(64);

  // What one room costs, measured rather than guessed, so the bound below stays
  // meaningful if yjs's encoding moves by a few bytes.
  const sizing = new FakeMux({ deliveryMode: 'deferred' });
  const sizingSocket = sizing.openSocket('ws://host/_mux');
  sizing.seed(burstRoom(0), BODY);
  sizingSocket.send(encodeMuxFrame(burstRoom(0), ASK));
  const perRoom = sizing.queuedBytes();

  // One wave plus a little headroom — and, stated as the premise it is, far below
  // what the whole vault costs at once. The headroom is not decoration: a room's
  // encoded size varies by a few bytes with the varuint width of its document's
  // random clientID, so `perRoom` is an average taken from one sample and every
  // comparison below is stated in rooms rather than in bytes.
  const bound = perRoom * (WAVE + 8);
  assert.ok(perRoom * ROOMS > bound * 4,
    'the bound is not meaningfully below the seeded total; this case proves nothing');

  const seeded = (): FakeMux => {
    const mux = new FakeMux({ deliveryMode: 'deferred', hardBufferedBytes: bound });
    for (let i = 0; i < ROOMS; i++) mux.seed(burstRoom(i), BODY);
    return mux;
  };

  // ---- unpaced: everything at once, which is what an unbounded first subscribe is
  const greedy = seeded();
  const greedySocket = greedy.openSocket('ws://host/_mux');
  let died = false;
  greedySocket.onclose = (): void => { died = true; };
  let asked = 0;
  for (let i = 0; i < ROOMS && !died; i++) {
    greedySocket.send(encodeMuxFrame(burstRoom(i), ASK));
    asked += 1;
  }

  assert.equal(died, true,
    'a 2,000-room burst against a bound below the vault total SURVIVED — the fake '
    + 'has no wall, so nothing written against it can test the pacing that exists '
    + 'to avoid one');
  assert.equal(greedy.stats.overflows, 1);
  assert.ok(asked < ROOMS, `the whole vault was asked for before the bound fired (${asked})`);
  assert.ok(greedy.stats.peakQueuedBytes > perRoom * 2, 'the peak gauge never moved');
  assert.ok(greedy.stats.peakQueuedBytes <= bound,
    'the queue was observed above the bound even in death');

  // ---- paced: the same vault, in waves, with the client reading between them
  const paced = seeded();
  const pacedSocket = paced.openSocket('ws://host/_mux');
  let cut = false;
  pacedSocket.onclose = (): void => { cut = true; };
  for (let i = 0; i < ROOMS; i += WAVE) {
    for (let j = i; j < Math.min(i + WAVE, ROOMS); j++) {
      pacedSocket.send(encodeMuxFrame(burstRoom(j), ASK));
    }
    await Promise.resolve();                     // the wave boundary: the client reads
  }

  assert.equal(cut, false, 'the paced client died too — the bound is not about pacing');
  assert.equal(paced.stats.overflows, 0);
  assert.equal(pacedSocket.readyState, 1);
  // ⚠ TWO-SIDED, because `<=` alone is satisfied by a gauge that never moves —
  // and a peak stuck at zero would pass every bound assertion in this file while
  // measuring nothing. One wave accumulates between drains and nothing more, so
  // the peak is one wave to within the clientID variance, and 0.1x of the vault.
  assert.ok(paced.stats.peakQueuedBytes >= perRoom * (WAVE - 4),
    `peak ${paced.stats.peakQueuedBytes} is BELOW one wave (about ${perRoom * WAVE}) — `
    + 'the gauge is not measuring what is actually in flight');
  assert.ok(paced.stats.peakQueuedBytes <= perRoom * (WAVE + 4),
    `peak ${paced.stats.peakQueuedBytes} exceeded one wave (about ${perRoom * WAVE}) `
    + `against a vault of ${perRoom * ROOMS} — the pacing is not bounding what is in flight`);
  let answered = 0;
  for (let i = 0; i < ROOMS; i++) if (paced.step2sTo(burstRoom(i)) > 0) answered += 1;
  assert.equal(answered, ROOMS, `${answered} of ${ROOMS} rooms answered`);
});
