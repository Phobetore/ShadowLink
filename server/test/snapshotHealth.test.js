// server/test/snapshotHealth.test.js
// What a failed snapshot write says, against a real `DocHub`. The wiring into
// `server/index.js` and its `/health` route is case 82b of the structural suite.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DocHub } from '../DocHub.js';
import { watchSnapshots } from '../snapshotHealth.js';
import { seedRoom, textOfUpdate, until } from './harness/mux.mjs';

const DOOMED = 'n_doomed';
const ROOM = `w1/${DOOMED}`;
const OK = { status: 200, body: '{"status":"ok"}' };

function bench(t, { retryMs = 3_600_000 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'sl-snaphealth-'));
  const hub = new DocHub(dir, { persistDebounceMs: 600_000 });
  const errors = t.mock.method(console, 'error', () => {});
  const logs = t.mock.method(console, 'log', () => {});
  const snapshots = watchSnapshots(hub, { retryMs });
  const doomed = new Set();
  const rename = hub._rename.bind(hub);
  hub._rename = (from, to) => (
    [...doomed].some((room) => to.includes(room))
      ? Promise.reject(Object.assign(new Error('no space left on device'), { code: 'ENOSPC' }))
      : rename(from, to)
  );
  t.after(async () => {
    snapshots.stop();
    hub.cancelPending();
    await Promise.all([...hub._persistChain.values()]);
    rmSync(dir, { recursive: true, force: true });
  });
  const lines = (spy) => spy.mock.calls.map((call) => String(call.arguments[0]));
  return {
    dir,
    hub,
    snapshots,
    doomed,
    errorLines: () => lines(errors),
    logLines: () => lines(logs),
    snapshotOf: (docName) => join(dir, 'yjs', `${docName}.bin`),
  };
}

test('a failed write is logged once, /health says 503, and a good write clears both', async (t) => {
  const { hub, snapshots, doomed, errorLines, logLines, snapshotOf } = bench(t);
  assert.deepEqual(snapshots.health(), OK);

  seedRoom(hub, ROOM, 'typed while the disk is full');
  doomed.add(DOOMED);
  await hub.flush(ROOM);

  assert.equal(snapshots.health().status, 503, 'a failed write left /health at 200');
  assert.deepEqual(JSON.parse(snapshots.health().body), {
    status: 'snapshot-write-failing', failingRooms: 1, error: 'ENOSPC',
  });
  assert.equal(errorLines().length, 1);
  assert.match(errorLines()[0], /w1\/n_doomed/, 'the log does not name the room');
  assert.match(errorLines()[0], /no space left on device/, 'the log does not name the error');

  await hub.flush(ROOM);
  await hub.flush(ROOM);
  assert.equal(errorLines().length, 1, 'a room still failing was logged again');
  assert.equal(snapshots.health().status, 503);
  assert.equal(existsSync(snapshotOf(ROOM)), false);

  doomed.clear();
  await hub.flush(ROOM);
  assert.deepEqual(snapshots.health(), OK);
  assert.equal(logLines().length, 1, 'the recovery was not logged once');
  assert.match(logLines()[0], /w1\/n_doomed/);
  assert.equal(textOfUpdate(readFileSync(snapshotOf(ROOM))), 'typed while the disk is full');

  // Failing again is a change of state, so it is said again.
  doomed.add(DOOMED);
  await hub.flush(ROOM);
  assert.equal(errorLines().length, 2);
  assert.equal(snapshots.health().status, 503);
});

test('a quiet room is retried, so it recovers and lands once the disk does', async (t) => {
  const { hub, snapshots, doomed, logLines, snapshotOf } = bench(t, { retryMs: 20 });
  seedRoom(hub, ROOM, 'nobody will touch this again');
  doomed.add(DOOMED);
  await hub.flush(ROOM);
  assert.equal(snapshots.health().status, 503);

  doomed.clear();
  assert.equal(
    await until(() => snapshots.health().status === 200, 5_000), true,
    'a room with no new edits never wrote again',
  );
  assert.equal(logLines().length, 1);
  assert.equal(textOfUpdate(readFileSync(snapshotOf(ROOM))), 'nobody will touch this again');
});

test('one failing room holds /health at 503 and costs the others nothing', async (t) => {
  const { hub, snapshots, doomed, errorLines, snapshotOf } = bench(t);
  const second = `${ROOM}2`;
  const fine = 'w1/n_fine';
  for (const room of [ROOM, second, fine]) seedRoom(hub, room, room);
  doomed.add(DOOMED);
  await Promise.all([hub.flush(ROOM), hub.flush(second), hub.flush(fine)]);

  assert.equal(existsSync(snapshotOf(fine)), true, 'a healthy room lost its write');
  assert.equal(JSON.parse(snapshots.health().body).failingRooms, 2);
  assert.equal(errorLines().length, 2, 'each room changing state is one line');

  doomed.clear();
  await hub.flush(ROOM);
  assert.equal(JSON.parse(snapshots.health().body).failingRooms, 1, 'one recovery cleared both');
});

test('a shutdown flush that fails is logged, though it bypasses the write method', async (t) => {
  const { dir, hub, snapshots, doomed, errorLines, logLines, snapshotOf } = bench(t);
  const fine = 'w1/n_fine';
  const blocked = 'blocked/n_lost';
  for (const room of [ROOM, fine, blocked]) seedRoom(hub, room, room);
  doomed.add(DOOMED);
  await hub.flush(ROOM);
  assert.equal(errorLines().length, 1);

  // A real failure: a file where the workspace's snapshot directory belongs.
  writeFileSync(join(dir, 'yjs', 'blocked'), 'not a directory');
  hub.flushAllSync();

  assert.equal(errorLines().length, 2, 'the failed shutdown write was silent');
  assert.match(errorLines()[1], /blocked\/n_lost/);
  assert.equal(snapshots.health().status, 503);
  assert.equal(existsSync(snapshotOf(fine)), true);

  // This flush does not use the rename the injected failure sits in, so the room landed.
  assert.equal(textOfUpdate(readFileSync(snapshotOf(ROOM))), ROOM);
  assert.equal(logLines().filter((line) => line.includes(DOOMED)).length, 1);
});
