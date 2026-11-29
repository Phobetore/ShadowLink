import { test } from 'node:test';
import assert from 'node:assert/strict';
import { newNodeId, treeRoom, noteRoom, NODE_ID_RE, DOC_RE, isValidWorkspaceId } from './ids.ts';

test('newNodeId is 22 chars of [A-Za-z0-9] and collision-free over 100k draws', () => {
  const seen = new Set<string>();
  for (let i = 0; i < 100_000; i++) {
    const id = newNodeId();
    assert.equal(id.length, 22);
    assert.match(id, NODE_ID_RE);
    assert.ok(!seen.has(id), `duplicate nodeId at draw ${i}`);
    seen.add(id);
  }
});

test('noteRoom and treeRoom satisfy the server DOC_RE', () => {
  assert.match(treeRoom(), DOC_RE);
  for (let i = 0; i < 1000; i++) assert.match(noteRoom(newNodeId()), DOC_RE);
});

// ---------------------------------------------------------------- workspace id
//
// The workspaceId is the one id a human types, and it is used as a filename on
// both sides: `state-<id>-<device>.json` and `tree-<id>.bin` in the plugin's own
// directory here, and the snapshot name over there. The server states the rule
// independently and answers 400; these are the client's own statement of it.

test('a workspace id is letters, digits, _ or -, and at most 64 of them', () => {
  for (const ok of ['a', 'alpha', 'team-alpha', 'Team_Alpha_1', '-', '_', 'x'.repeat(64)]) {
    assert.ok(isValidWorkspaceId(ok), `${JSON.stringify(ok)} is usable`);
  }

  for (const bad of [
    // The empty string is refused here and means "not configured yet" to callers;
    // deciding that is `configured`'s job and the settings tab's, not the charset's.
    '',
    'x'.repeat(65),
    'team alpha', 'team.alpha', 'tréma', 'ALPHA!',
    ' alpha', 'alpha ', 'al\tpha', 'al\npha',
  ]) {
    assert.ok(!isValidWorkspaceId(bad), `${JSON.stringify(bad)} is refused`);
  }
});

// The property the charset exists for, stated as a property rather than as a list
// of the traversals somebody happened to think of.
test('no usable workspace id can name a directory, a parent, or a hidden file', () => {
  for (const bad of [
    '..', '.', '../elsewhere', '../../../elsewhere', 'a/b', 'a\\b', '/etc/passwd',
    'C:name', '.hidden', 'a\u0000b', 'a%2fb', 'a?b', 'a*b', 'a:b',
  ]) {
    assert.ok(!isValidWorkspaceId(bad), `${JSON.stringify(bad)} is refused`);
  }

  // And nothing that is usable carries any of the characters a path is built out
  // of, whatever else it contains.
  for (const ok of ['a', 'Z9', 'team-alpha_2', '-'.repeat(64), '_'.repeat(64)]) {
    assert.ok(isValidWorkspaceId(ok));
    assert.doesNotMatch(ok, /[/\\.:%?*\s]/, `${JSON.stringify(ok)} is a plain filename fragment`);
  }
});

test('rooms are distinguishable and parse back', () => {
  const id = newNodeId();
  assert.equal(treeRoom(), '_tree');
  assert.equal(noteRoom(id), `n_${id}`);
  assert.notEqual(noteRoom(id), treeRoom());
});

test('a P0 path-derived docId can never collide with the _tree or n_ namespace', () => {
  const b64url = (s: string): string => {
    const bytes = new TextEncoder().encode(s);
    let bin = '';
    for (const b of bytes) bin += String.fromCharCode(b);
    return Buffer.from(bin, 'binary').toString('base64')
      .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  };
  const samples = [
    'note.md', 'Shared/note.md', 'dossier/été.md', '日本語/メモ.md',
    'a'.repeat(200) + '.md', 'Ünïcødé (2).md', '_tree', 'n_abc',
  ];
  for (let i = 0; i < 2000; i++) {
    samples.push(`f${i}/` + String.fromCodePoint(0x41 + (i % 26), 0x4e00 + (i % 500)) + '.md');
  }
  for (const p of samples) {
    const enc = b64url(p);
    assert.ok(!enc.startsWith('_'), `collides with _tree namespace: ${p} -> ${enc}`);
    assert.ok(!enc.startsWith('n_'), `collides with note namespace: ${p} -> ${enc}`);
  }
});
