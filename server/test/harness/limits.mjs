// server/test/harness/limits.mjs
// The frame limit and `/health` as `server/index.js` wires them. Each case runs its
// own server: one of them makes `/health` fail on purpose and reads the process's log.

import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { test, assert } from './runner.mjs';
import { startServer } from './server.mjs';
import {
  MAX_FRAME_BYTES, MuxClient, RoomClient, SYNC, sleep, syncPayload, textOfUpdate, until, updateFor,
  updateFrameOfLength,
} from './mux.mjs';

const ROOM = 'n_AbCdEfGhIjKlMnOpQrStUv';
const muxUrl = (server, workspace) => (
  `ws://127.0.0.1:${server.port}/_mux?t=${server.serverKey}&w=${workspace}`
);

async function health(server) {
  const res = await fetch(`http://127.0.0.1:${server.port}/health`);
  return { status: res.status, body: await res.json() };
}

async function healthBecomes(server, status) {
  const deadline = Date.now() + 10_000;
  while ((await health(server)).status !== status) {
    if (Date.now() >= deadline) return false;
    await sleep(50);
  }
  return true;
}

export function registerLimitCases(basePort) {
  test('82a a frame at the limit reaches a peer, and one byte more is 1009 for its sender alone', async () => {
    const server = await startServer({ port: basePort });
    const sender = new MuxClient(muxUrl(server, 'limits'));
    const peer = new MuxClient(muxUrl(server, 'limits'));
    try {
      await sender.connect();
      await peer.connect();
      await sender.syncAll([ROOM]);
      await peer.syncAll([ROOM]);

      sender.sendRaw(updateFrameOfLength(ROOM, MAX_FRAME_BYTES));
      assert.equal(
        await until(() => peer.bytesIn >= MAX_FRAME_BYTES, 30_000), true,
        'the largest legitimate frame never reached a peer',
      );
      assert.equal(sender.connected, true, 'the largest legitimate frame cost its sender the socket');
      assert.equal(sender.closeInfo, null);

      const size = peer.textOf(ROOM).length;
      sender.sendRaw(updateFrameOfLength(ROOM, MAX_FRAME_BYTES + 1));
      assert.equal(await until(() => sender.closeInfo !== null, 10_000), true, 'an oversized frame was accepted');
      assert.equal(sender.closeInfo.code, 1009);
      assert.equal(peer.connected, true, 'an oversized frame cost a peer its socket');
      assert.equal(peer.textOf(ROOM).length, size, 'an oversized frame reached the room');

      const back = new MuxClient(muxUrl(server, 'limits'));
      await back.connect();
      await back.syncAll(['n_after']);
      back.abort();
      assert.equal((await health(server)).status, 200);
    } finally {
      sender.abort();
      peer.abort();
      await server.stop();
      server.cleanup();
    }
  });

  test('82b /health is 503 while a snapshot cannot be written, logs once, and recovers', async () => {
    const server = await startServer({ port: basePort + 1, stdio: ['ignore', 'pipe', 'pipe'] });
    let log = '';
    server.proc.stdout.on('data', (chunk) => { log += chunk; });
    server.proc.stderr.on('data', (chunk) => { log += chunk; });
    const snapshotLines = () => log.split('\n').filter((line) => line.startsWith('[snapshot]'));
    const client = new MuxClient(muxUrl(server, 'blocked'));
    const push = (text) => client.sendFrame(ROOM, syncPayload(SYNC.SYNC_UPDATE, updateFor(text)));
    try {
      assert.deepEqual(await health(server), { status: 200, body: { status: 'ok' } });

      // A real failure: a file where the workspace's snapshot directory belongs.
      const blocker = join(server.snapshotDir, 'blocked');
      writeFileSync(blocker, 'not a directory');
      await client.connect();
      await client.syncAll([ROOM]);
      push('one');
      assert.equal(await healthBecomes(server, 503), true, 'a failed write left /health at 200');
      const { body } = await health(server);
      assert.equal(body.status, 'snapshot-write-failing');
      assert.equal(body.failingRooms, 1);
      assert.match(body.error, /^[A-Z]+$/, '/health handed out more than an error code');

      assert.equal(await until(() => snapshotLines().length > 0, 2_000), true, 'the failure was not logged');
      assert.equal(snapshotLines()[0].includes(`blocked/${ROOM}`), true, 'the log does not name the room');
      assert.equal(snapshotLines()[0].includes(body.error), true, 'the log does not name the error');

      // The debounce writes again inside this window, and the room is still failing.
      push('two');
      await sleep(3_000);
      assert.equal(snapshotLines().length, 1, 'a room still failing was logged again');
      assert.equal((await health(server)).status, 503);

      rmSync(blocker);
      push('three');
      assert.equal(await healthBecomes(server, 200), true, 'a good write did not recover /health');
      assert.equal(await until(() => snapshotLines().length === 2, 2_000), true, 'the recovery was not logged');
      assert.match(snapshotLines()[1], /recovered/);

      const snapshot = readFileSync(join(server.snapshotDir, 'blocked', `${ROOM}.bin`));
      for (const text of ['one', 'two', 'three']) {
        assert.equal(textOfUpdate(snapshot).includes(text), true, `"${text}" never reached the disk`);
      }
    } finally {
      client.abort();
      await server.stop();
      server.cleanup();
    }
  });

  test('82c a note over the frame limit crosses the per-room route', async () => {
    const server = await startServer({ port: basePort + 2 });
    const sender = new RoomClient(server.url(ROOM, 'limits'));
    const peer = new RoomClient(server.url(ROOM, 'limits'));
    try {
      await sender.connect();
      await peer.connect();
      let closed = null;
      sender.ws.on('close', (code) => { closed = code; });
      const size = MAX_FRAME_BYTES + 1024 * 1024;
      sender.insert('y'.repeat(size));
      assert.equal(
        await peer.waitFor(() => peer.text.length === size, 60_000), true,
        'the note never reached a peer on the per-room route',
      );
      assert.equal(closed, null, 'the per-room route refused the note');
      assert.equal((await health(server)).status, 200);
    } finally {
      sender.destroy();
      peer.destroy();
      await server.stop();
      server.cleanup();
    }
  });
}
