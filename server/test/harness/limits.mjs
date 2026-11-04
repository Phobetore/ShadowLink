// server/test/harness/limits.mjs
// The frame limit as `server/index.js` wires it. Each case runs its own server.

import { test, assert } from './runner.mjs';
import { startServer } from './server.mjs';
import { MAX_FRAME_BYTES, MuxClient, until, updateFrameOfLength } from './mux.mjs';

const ROOM = 'n_AbCdEfGhIjKlMnOpQrStUv';
const muxUrl = (server, workspace) => (
  `ws://127.0.0.1:${server.port}/_mux?t=${server.serverKey}&w=${workspace}`
);

async function health(server) {
  const res = await fetch(`http://127.0.0.1:${server.port}/health`);
  return { status: res.status };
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
}
