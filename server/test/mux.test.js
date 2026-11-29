// server/test/mux.test.js
// The `_mux` endpoint (P3 spec §4, slice 1).
//
// Four groups, in the order the risk actually runs:
//   A. framing and the route          — what a well-behaved client gets
//   B. the security core              — per-FRAME validation and the workspace
//   C. resource bounds                — the cap, backpressure, fan-out, containment
//   D. the prototype's four phases    — seed / cold storm / warm reconnect / live delta
//   E. the mixed fleet                — a mux client and a legacy client on one room
//
// Group B is the reason this file is long. A mux socket is a capability
// amplifier: one authentication unlocks many rooms, so the check that used to
// run once per connection has to run once per frame, and it has to be the SAME
// check. "The same check" is not asserted by reading the two call sites; it is
// asserted by running a table of hostile names through both of them and
// requiring the two verdicts to agree, name by name.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import * as Y from 'yjs';
import * as awarenessProtocol from 'y-protocols/awareness';
import {
  attachMux, encodeMuxFrame, decodeMuxFrame, encodeMuxLeave, MUX_DOC_ID,
  MUX_MAX_ROOMS_PER_SOCKET, MUX_MAX_BUFFERED_BYTES, MUX_BACKPRESSURE_GRACE_MS,
  MUX_HARD_BUFFERED_BYTES, MAX_FRAME_BYTES,
} from '../mux.js';
import { authorizeUpgrade, isValidDocId } from '../upgradeAuth.js';
import {
  createFanoutGate, MUX_CLOSE_FANOUT_CONCURRENCY,
  MUX_SNAPSHOT_WRITE_CONCURRENCY, snapshotWriteGovernor,
} from '../mux.js';
import {
  FakeSocket, FlakyHub, MuxClient, RoomClient, startMuxHub, instrumentWrites, seedRoom,
  syncPayload, awarenessPayload, updateFor, updateFrameOfLength, textOfUpdate,
  SYNC, EMPTY_SV, sleep, until,
} from './harness/mux.mjs';

/**
 * How many rooms the four phases use. The measured prototype ran 2,000; the
 * suite runs a smaller number so `npm test` stays a unit suite, and the same
 * file reproduces the full 2,000-room measurement with
 * `SL_MUX_ROOMS=2000 node --test server/test/mux.test.js`.
 */
const ROOMS = Number(process.env.SL_MUX_ROOMS ?? 250);
const NODE_ID = 'AbCdEfGhIjKlMnOpQrStUv';          // 22 chars, a real nodeId shape
const roomName = (i) => `n_${String(i).padStart(6, '0')}`;
const noteText = (i) => `# Note ${i}\n\n${'lorem ipsum dolor sit amet '.repeat(40)}\n`;

/** `ws` adds up to this much frame header, which the bound's pre-write check does not count. */
const WS_HEADER_MAX = 10;

/** What a peer holds after reading everything this fake socket was sent. */
function readFrames(ws) {
  const reader = new MuxClient('unused');
  reader.ws = { send() {} };
  for (const frame of ws.sentRaw) reader._onFrame(frame);
  return reader;
}

/** Types into a room until its socket is dropped, yielding so a reading peer would keep up. */
async function floodRoom(hub, docName, mux) {
  const chunk = 'x'.repeat(256 * 1024);
  for (let i = 0; i < 512 && !mux.stats.overflowed; i++) {
    seedRoom(hub, docName, chunk);
    await sleep(1);
  }
}

// ============================================================ A. framing

test('a frame creates one virtual connection, lazily, scoped to the upgrade workspace', () => {
  const ws = new FakeSocket();
  const hub = new FlakyHub();
  const mux = attachMux(ws, { hub, workspaceId: 'w1' });

  assert.equal(mux.roomCount, 0, 'a socket with no frames opened a room');
  assert.deepEqual(hub.docNames, [], 'the hub was touched before any frame arrived');

  ws.deliver('_tree', syncPayload(SYNC.SYNC_STEP1, EMPTY_SV));
  assert.deepEqual(hub.docNames, ['w1/_tree']);
  assert.equal(mux.roomCount, 1);

  // A second frame for the same room reuses the connection.
  ws.deliver('_tree', syncPayload(SYNC.SYNC_STEP1, EMPTY_SV));
  assert.deepEqual(hub.docNames, ['w1/_tree'], 'the room was opened twice');
  assert.equal(mux.stats.roomsOpened, 1);

  // A different room is a different connection and a different document.
  ws.deliver(`n_${NODE_ID}`, syncPayload(SYNC.SYNC_STEP1, EMPTY_SV));
  assert.deepEqual(hub.docNames, ['w1/_tree', `w1/n_${NODE_ID}`]);
  assert.equal(mux.roomCount, 2);
  assert.deepEqual(mux.roomNames(), [`n_${NODE_ID}`, '_tree'].sort());
});

test('the payload crosses the mux byte-identical, in both directions, and is never parsed', () => {
  const ws = new FakeSocket();
  const hub = new FlakyHub();
  attachMux(ws, { hub, workspaceId: 'w1' });

  // Three payload shapes: a sync message, an awareness message, and bytes that
  // are neither. The server is doc-agnostic — it must relay all three the same.
  const sync = syncPayload(SYNC.SYNC_UPDATE, updateFor('hello'));
  const aware = awarenessPayload(Uint8Array.from([9, 8, 7, 6]));
  const nonsense = Uint8Array.from([0xff, 0x00, 0x42, 0xff, 0xff, 0xff, 0xff]);

  for (const payload of [sync, aware, nonsense]) ws.deliver('r1', payload);

  const received = hub.connections.get('w1/r1').received;
  assert.equal(received.length, 3, 'the mux did not deliver every payload');
  assert.deepEqual(Uint8Array.from(received[0]), sync);
  assert.deepEqual(Uint8Array.from(received[1]), aware, 'awareness was interpreted');
  assert.deepEqual(Uint8Array.from(received[2]), nonsense, 'an opaque payload was filtered');

  // Server → client: the room prefix is added, the payload is untouched.
  const out = Uint8Array.from([1, 2, 3, 250, 251, 252]);
  hub.push('w1/r1', out);
  const frames = ws.framesFor('r1');
  assert.deepEqual(frames[frames.length - 1].payload, out);
  // ...and the frame really is `varString(room) + varUint8Array(payload)`.
  assert.deepEqual(
    ws.sentRaw[ws.sentRaw.length - 1], encodeMuxFrame('r1', out),
    'the wire frame is not the documented shape',
  );
});

test('the frame codec round-trips a room at the charset and length limits', () => {
  const maxRoom = 'a'.repeat(300);
  const payload = Uint8Array.from({ length: 1024 }, (_, i) => i & 0xff);
  const { room, payload: back } = decodeMuxFrame(encodeMuxFrame(maxRoom, payload));
  assert.equal(room, maxRoom);
  assert.deepEqual(back, payload);
  assert.equal(isValidDocId(maxRoom), true, '300 characters is inside DOC_RE');
  assert.equal(isValidDocId('a'.repeat(301)), false, '301 characters is outside DOC_RE');
});

// ============================================================ B. security core

/**
 * The names a hostile client would try. Each one either escapes the snapshot
 * directory, escapes the workspace, or is simply not a name — and each one must
 * be refused by BOTH the upgrade route and the mux, identically.
 */
const HOSTILE_ROOMS = [
  '',                                  // no name at all
  '..',                                // the parent directory
  '../../etc/passwd',                  // traversal
  '..%2f..%2fetc',                     // traversal, pre-encoded
  'w2/n_secret',                       // a room in ANOTHER workspace, smuggled
  '/absolute',
  'C:\\Windows\\system32',
  'a.b',                               // a dot is a filename extension
  'a b',                               // a space
  'a\u0000b',                          // NUL
  'a\nb',
  'ünïcode',
  '\ud83d\ude00',                      // an emoji (a surrogate pair)
  '\ud800',                            // a LONE surrogate
  'a'.repeat(301),                     // one past DOC_RE's length
  '.',
  '_mux/../_tree',
];

const LEGITIMATE_ROOMS = ['_tree', `n_${NODE_ID}`, MUX_DOC_ID, 'a', 'a'.repeat(300), 'A-b_C9'];

test('per-frame validation refuses every hostile room name, and opens every legitimate one', () => {
  const ws = new FakeSocket();
  const hub = new FlakyHub();
  const mux = attachMux(ws, { hub, workspaceId: 'w1' });

  for (const room of HOSTILE_ROOMS) ws.deliver(room, syncPayload(SYNC.SYNC_STEP1, EMPTY_SV));
  assert.deepEqual(hub.docNames, [], `a hostile room reached the hub: ${hub.docNames}`);
  assert.equal(mux.roomCount, 0);
  assert.equal(
    mux.stats.dropped.badRoom, HOSTILE_ROOMS.length,
    'a hostile name was dropped for some other reason, or not dropped at all',
  );

  for (const room of LEGITIMATE_ROOMS) ws.deliver(room, syncPayload(SYNC.SYNC_STEP1, EMPTY_SV));
  assert.deepEqual(
    hub.docNames.sort(), LEGITIMATE_ROOMS.map((r) => `w1/${r}`).sort(),
    'a legitimate room was refused',
  );
});

test('the per-frame check IS the upgrade check — same verdict, name by name', () => {
  const validKey = (k) => k === 'sk_good';

  // ⚠ Found by running this, not by reading it: the WHATWG URL parser DELETES
  // tab, CR and LF from its input before `authorizeUpgrade` sees a path at all.
  // So a URL cannot express every name a frame can, and the two routes cannot be
  // compared on the raw string alone — the upgrade route is comparing the
  // predicate against a name the transport already rewrote.
  const stripped = authorizeUpgrade('/a\nb?t=sk_good&w=w1', validKey);
  assert.equal(stripped.ok, true);
  assert.equal(stripped.docId, 'ab', 'the URL parser stopped stripping control characters');

  // The property that actually matters, stated over both routes: NEITHER can
  // produce a docName the shared predicate would refuse, and the mux — which
  // has no normalizing transport in front of it — applies that predicate
  // exactly, so it is never the looser of the two.
  for (const room of [...HOSTILE_ROOMS, ...LEGITIMATE_ROOMS]) {
    const ws = new FakeSocket();
    const hub = new FlakyHub();
    attachMux(ws, { hub, workspaceId: 'w1' });
    ws.deliver(room, syncPayload(SYNC.SYNC_STEP1, EMPTY_SV));
    const muxAccepted = hub.docNames.length === 1;

    assert.equal(
      muxAccepted, isValidDocId(room),
      `the mux does not apply the shared predicate to ${JSON.stringify(room)}`,
    );

    let result;
    try {
      result = authorizeUpgrade(`/${room}?t=sk_good&w=w1`, validKey);
    } catch {
      result = { ok: false };                   // an unconstructible URL is a refusal
    }
    if (result.ok) {
      assert.equal(
        isValidDocId(result.docId), true,
        `the upgrade route accepted an unsafe docId for ${JSON.stringify(room)}`,
      );
      // Where the transport passed the name through untouched, the two routes
      // must agree on it name for name.
      if (result.docId === room) {
        assert.equal(
          muxAccepted, true,
          `the upgrade accepts ${JSON.stringify(room)} verbatim and the mux does not`,
        );
      }
    }
  }
});

test('a frame cannot name a workspace: the docName is always the upgrade\'s', () => {
  const ws = new FakeSocket();
  const hub = new FlakyHub();
  const mux = attachMux(ws, { hub, workspaceId: 'victim' });

  // The direct attempt: a slash-bearing room. Refused by charset.
  ws.deliver('attacker/n_secret', syncPayload(SYNC.SYNC_STEP1, EMPTY_SV));
  // The indirect attempt: a room name that IS another workspace's room name.
  // It is accepted — as a room in THIS workspace, which is the whole point.
  ws.deliver('n_secret', syncPayload(SYNC.SYNC_STEP1, EMPTY_SV));

  assert.deepEqual(hub.docNames, ['victim/n_secret']);
  assert.equal(mux.docNameFor('n_secret'), 'victim/n_secret');
  assert.ok(
    !hub.docNames.some((n) => n.startsWith('attacker/')),
    'a frame reached another workspace',
  );
});

test('two mux sockets in different workspaces share a room NAME and no bytes', async () => {
  const server = await startMuxHub();
  const room = `n_${NODE_ID}`;
  const a = new MuxClient(server.muxUrl('wsA'));
  const b = new MuxClient(server.muxUrl('wsB'));
  try {
    await a.connect();
    await b.connect();
    await a.syncAll([room]);
    await b.syncAll([room]);

    a.pushUpdate(room, updateFor('workspace A only'));
    await sleep(150);

    assert.equal(a.textOf(room), 'workspace A only');
    assert.equal(b.textOf(room), '', 'the update crossed a workspace boundary');
    assert.equal(server.hub.getText('wsA/' + room), 'workspace A only');
    assert.equal(server.hub.getText('wsB/' + room), '');
  } finally {
    a.abort();
    b.abort();
    await server.stop();
  }
});

test('a malformed frame is dropped, and the rooms already on the socket keep working', () => {
  const ws = new FakeSocket();
  const hub = new FlakyHub();
  const mux = attachMux(ws, { hub, workspaceId: 'w1' });

  ws.deliver('r1', syncPayload(SYNC.SYNC_UPDATE, updateFor('before')));

  // Empty; a varString length that runs off the end; a varString with no
  // varUint8Array after it; and a length prefix that promises more than it has.
  ws.deliverRaw(Uint8Array.from([]));
  ws.deliverRaw(Uint8Array.from([0x7f]));
  ws.deliverRaw(Uint8Array.from([0x02, 0x72, 0x31]));
  ws.deliverRaw(Uint8Array.from([0x02, 0x72, 0x31, 0x40, 0x01]));

  assert.equal(mux.stats.dropped.malformed, 4, 'a malformed frame was not counted as one');
  assert.equal(mux.roomCount, 1, 'a malformed frame opened a room');

  // The socket is still carrying r1.
  ws.deliver('r1', syncPayload(SYNC.SYNC_UPDATE, updateFor('after')));
  assert.equal(hub.connections.get('w1/r1').received.length, 2);
});

test('a frame arriving after the socket closed resurrects nothing', () => {
  const ws = new FakeSocket();
  const hub = new FlakyHub();
  const mux = attachMux(ws, { hub, workspaceId: 'w1' });

  ws.deliver('r1', syncPayload(SYNC.SYNC_STEP1, EMPTY_SV));
  assert.equal(mux.roomCount, 1);

  ws.close();
  assert.equal(mux.roomCount, 0, 'the close fan-out left a room behind');
  assert.equal(hub.connections.get('w1/r1').closed, true);
  const deliveredBeforeClose = hub.connections.get('w1/r1').received.length;

  // The late frame — for the room that just closed, and for a new one.
  ws.deliver('r1', syncPayload(SYNC.SYNC_UPDATE, updateFor('too late')));
  ws.deliver('r2', syncPayload(SYNC.SYNC_UPDATE, updateFor('too late')));
  assert.equal(mux.roomCount, 0, 'a frame after close opened a room');
  assert.deepEqual(hub.docNames, ['w1/r1'], 'a frame after close reached the hub');
  assert.equal(mux.stats.dropped.afterClose, 2);
  assert.equal(
    hub.connections.get('w1/r1').received.length, deliveredBeforeClose,
    'a room that had already been closed and flushed was written to afterwards',
  );
});

test('a mux upgrade with a wrong key never reaches a frame', async () => {
  const server = await startMuxHub();
  try {
    const bad = new MuxClient(server.muxUrl('w1', 'sk_wrong'));
    assert.equal(await bad.tryConnect(), 'rejected');
    assert.equal(server.refused.length, 1);
    assert.equal(server.refused[0].code, 401);
    assert.equal(server.muxes.length, 0, 'a mux was attached to an unauthenticated socket');

    const good = new MuxClient(server.muxUrl('w1'));
    assert.equal(await good.tryConnect(), 'accepted');
    good.abort();
  } finally {
    await server.stop();
  }
});

// ============================================================ C. resource bounds

test('MUX_MAX_ROOMS_PER_SOCKET caps new rooms and leaves the open ones alone', () => {
  const ws = new FakeSocket();
  const hub = new FlakyHub();
  const mux = attachMux(ws, { hub, workspaceId: 'w1', maxRooms: 4 });

  for (let i = 0; i < 10; i++) ws.deliver(`r${i}`, syncPayload(SYNC.SYNC_STEP1, EMPTY_SV));

  assert.equal(mux.roomCount, 4, 'the cap did not hold');
  assert.equal(hub.docNames.length, 4);
  assert.equal(mux.stats.dropped.capped, 6);

  // A frame for a room already on the socket is unaffected by the cap.
  ws.deliver('r0', syncPayload(SYNC.SYNC_UPDATE, updateFor('still flowing')));
  assert.equal(hub.connections.get('w1/r0').received.length, 2);
  // And the socket is still open: a cap is a refusal, not a disconnect.
  assert.equal(ws.readyState, 1);
  assert.equal(ws.terminated, false);

  assert.equal(MUX_MAX_ROOMS_PER_SOCKET, 8_192, 'the shipped cap moved (spec §8.1)');
});

test('a frame at MAX_FRAME_BYTES is relayed, and one byte more closes only that socket with 1009', async () => {
  const server = await startMuxHub({ persistDebounceMs: 600_000 });
  const sender = new MuxClient(server.muxUrl('w1'));
  const peer = new MuxClient(server.muxUrl('w1'));
  const perRoom = new RoomClient(server.roomUrl('small', 'w1'));
  try {
    await sender.connect();
    await peer.connect();
    await sender.syncAll(['big', 'small']);
    await peer.syncAll(['big', 'small']);
    const muxSender = server.muxes[0];

    sender.sendRaw(updateFrameOfLength('big', MAX_FRAME_BYTES));
    assert.equal(
      await until(() => peer.bytesIn >= MAX_FRAME_BYTES, 30_000), true,
      'the largest legitimate frame never reached a peer',
    );
    assert.equal(sender.closeInfo, null, 'the largest legitimate frame cost its sender the socket');
    const size = peer.textOf('big').length;
    assert.equal(size > 0, true, 'the largest legitimate frame did not apply');
    assert.equal(server.hub.getText('w1/big').length, size);

    sender.sendRaw(updateFrameOfLength('big', MAX_FRAME_BYTES + 1));
    assert.equal(await until(() => sender.closeInfo !== null, 10_000), true, 'an oversized frame was accepted');
    assert.equal(sender.closeInfo.code, 1009);
    assert.equal(await until(() => muxSender.roomCount === 0, 3000), true, 'the refused socket kept its rooms');
    assert.equal(server.hub.getText('w1/big').length, size, 'an oversized frame reached the room');
    assert.equal(peer.connected, true, 'an oversized frame cost a peer its socket');
    peer.pushUpdate('small', updateFor('still relaying'));
    assert.equal(await until(() => server.hub.getText('w1/small') === 'still relaying', 3000), true);

    await perRoom.connect();
    const closed = new Promise((resolve) => { perRoom.ws.on('close', resolve); });
    perRoom.ws.send(Buffer.alloc(MAX_FRAME_BYTES + 1));
    assert.equal(await closed, 1009, 'the per-room route has no limit');

    assert.equal(MAX_FRAME_BYTES, 32 * 1024 * 1024, 'the shipped limit moved');
    assert.equal(
      MAX_FRAME_BYTES < MUX_HARD_BUFFERED_BYTES, true,
      'a frame the limit accepts would be refused on its way to a peer',
    );
  } finally {
    sender.abort();
    peer.abort();
    perRoom.destroy();
    await server.stop();
  }
});

test('a 1009 is logged once per workspace, with the workspace and the frame size', async () => {
  const server = await startMuxHub({ persistDebounceMs: 600_000 });
  const lines = [];
  const original = console.error;
  console.error = (...args) => { lines.push(args.join(' ')); };
  try {
    // An older client sends the same oversized frame on every reconnect.
    const sends = [['w1', MAX_FRAME_BYTES + 1], ['w1', MAX_FRAME_BYTES + 2], ['w2', MAX_FRAME_BYTES + 3]];
    for (const [workspace, bytes] of sends) {
      const client = new MuxClient(server.muxUrl(workspace));
      await client.connect();
      client.sendRaw(Buffer.alloc(bytes));
      assert.equal(await until(() => client.closeInfo !== null, 10_000), true, 'an oversized frame was accepted');
      assert.equal(client.closeInfo.code, 1009);
      assert.equal(server.lastMux().stats.frameTooLarge, bytes, 'the refused frame was not measured');
      client.abort();
    }
    const logged = lines.filter((l) => l.includes('1009'));
    assert.equal(logged.length, 2, `expected one line per workspace, got ${JSON.stringify(logged)}`);
    assert.match(logged[0], new RegExp(`workspace w1: a ${MAX_FRAME_BYTES + 1}-byte frame`));
    assert.match(logged[1], new RegExp(`workspace w2: a ${MAX_FRAME_BYTES + 3}-byte frame`));
  } finally {
    console.error = original;
    await server.stop();
  }
});

test('a socket that never reads is terminated once it has stayed over the ceiling', async () => {
  const ws = new FakeSocket();
  const hub = new FlakyHub();
  let clock = 1_000;
  // 1 KiB of buffer per send, a 4 KiB ceiling, a 10 s grace: the shipped policy
  // with small numbers and a clock the test owns.
  const mux = attachMux(ws, {
    hub, workspaceId: 'w1', maxBufferedBytes: 4096, backpressureGraceMs: 10_000, now: () => clock,
  });
  ws.bufferedPerSend = 1024;

  ws.deliver('r1', syncPayload(SYNC.SYNC_STEP1, EMPTY_SV));   // hub's Step1: 1 KiB
  for (let i = 0; i < 4; i++) hub.push('w1/r1', updateFor(`push ${i}`));

  // Over the ceiling — but only just now, so nothing happens yet. This is the
  // difference between "busy" and "gone", and it is the whole reason the policy
  // is a duration: a legitimate 2,000-room cold storm peaks at ~2 MB of buffer
  // and drains in under half a second.
  assert.equal(ws.bufferedAmount > 4096, true, 'the fixture never crossed the ceiling');
  assert.equal(mux.stats.overflowed, false, 'terminated on the first byte over the ceiling');
  assert.notEqual(mux.stats.overCeilingSince, null, 'the clock never started');

  clock += 9_000;
  hub.push('w1/r1', updateFor('still inside the grace'));
  assert.equal(mux.stats.overflowed, false, 'terminated inside the grace window');

  clock += 2_000;
  hub.push('w1/r1', updateFor('the one that crosses'));
  assert.equal(mux.stats.overflowed, true, 'backpressure never fired');
  assert.equal(mux.stats.overflowReason, 'sustained', 'the wrong rule fired');
  assert.equal(ws.terminated, true, 'the socket was closed gracefully, which buffers more');

  // ⚠ The close must NOT be synchronous: it happens inside a DocHub broadcast
  // loop, and a synchronous fan-out would mutate `state.conns` mid-iteration.
  assert.equal(mux.roomCount, 1, 'the fan-out ran synchronously inside the broadcast');
  await sleep(0);
  assert.equal(mux.roomCount, 0, 'the fan-out never ran');
  assert.equal(hub.connections.get('w1/r1').closed, true);

  assert.equal(MUX_MAX_BUFFERED_BYTES, 32 * 1024 * 1024, 'the shipped ceiling moved');
  assert.equal(MUX_BACKPRESSURE_GRACE_MS, 60_000, 'the shipped grace moved');
});

test('the HARD bound is tested before the write, so the buffer never crosses it', () => {
  // ⚠ The blocker this exists for, and its correction. With only the sustained
  // ceiling, one authenticated socket that subscribes and never reads grew its
  // buffer at 161.7 MB/s and held 1.63 GB after ten seconds with `overflowed`
  // still false. The bound fixed that — but it read `bufferedAmount` AFTER
  // `ws.send`, so the socket was terminated on the first observation ABOVE the
  // bound rather than before crossing it. The real bound was "the bound plus one
  // message", one message is one room's entire state, and nothing in this
  // codebase caps a room's state. Measured on a real socket parked at 70% of an
  // 8 MiB bound and then asked for one client-grown room: peak 28.50 MiB, 3.56x.
  //
  // `holdsWrites` rather than `bufferedPerSend` is the point of the fixture: the
  // buffer must grow by exactly what was written, or the rule under test — a
  // check against the FRAME's size — cannot be measured at all.
  const BOUND = 8192;
  const ws = new FakeSocket({ holdsWrites: true });
  const hub = new FlakyHub();
  let clock = 1_000;
  const mux = attachMux(ws, {
    hub,
    workspaceId: 'w1',
    hardBufferedBytes: BOUND,
    maxBufferedBytes: 4096,
    backpressureGraceMs: 10_000,
    now: () => clock,                             // deliberately NEVER advanced
  });

  ws.deliver('r1', syncPayload(SYNC.SYNC_STEP1, EMPTY_SV));
  for (let i = 0; i < 40 && !mux.stats.overflowed; i++) {
    hub.push('w1/r1', syncPayload(SYNC.SYNC_UPDATE, updateFor('z'.repeat(1000))));
  }

  assert.equal(mux.stats.overflowed, true, 'the hard bound never fired');
  assert.equal(mux.stats.overflowReason, 'hard', 'the sustained rule fired, not the bound');
  assert.equal(ws.terminated, true);

  // ⚠ THE promise, and the one the previous version could not make: the buffer
  // is never OBSERVED above the bound, rather than terminated once it is.
  assert.equal(
    mux.stats.peakBufferedBytes <= BOUND, true,
    `peak ${mux.stats.peakBufferedBytes} B crossed a bound of ${BOUND} B`,
  );
  assert.equal(ws.bufferedAmount <= BOUND, true, 'the socket ended up holding more than the bound');
  // The refused frame is named, and it really would not have fitted.
  assert.equal(mux.stats.refusedFrame.room, 'r1');
  assert.equal(
    ws.bufferedAmount + mux.stats.refusedFrame.bytes > BOUND, true,
    'the frame the bound refused would have fitted after all',
  );

  // Not one millisecond passed on the clock the sustained tier reads.
  assert.equal(clock, 1_000, 'the test moved the clock and proved nothing');
  assert.equal(MUX_HARD_BUFFERED_BYTES, 128 * 1024 * 1024, 'the shipped bound moved');
  assert.equal(
    MUX_HARD_BUFFERED_BYTES > MUX_MAX_BUFFERED_BYTES, true,
    'the bound is below the ceiling it is meant to backstop',
  );
});

test('a room too big for the bound is refused whole, and named, not half-written', () => {
  // The other half of "128 MiB plus one message": the message the client chooses.
  // A frame that cannot fit under the bound on an EMPTY buffer is not a slow
  // peer — it is a room no socket can be given at this bound, on any link, and it
  // will refuse again on every reconnect. Terminating is the honest answer:
  // dropping the frame and keeping the socket would leave a peer that believes it
  // is synced and is not. What is NOT acceptable is doing it silently, so the
  // reason is its own word and the room is on the record.
  const BOUND = 4096;
  const ws = new FakeSocket({ holdsWrites: true });
  const hub = new FlakyHub();
  const mux = attachMux(ws, {
    hub, workspaceId: 'w1', hardBufferedBytes: BOUND, maxBufferedBytes: 0,
  });

  ws.deliver('fat', syncPayload(SYNC.SYNC_STEP1, EMPTY_SV));   // the hub's own Step1
  assert.equal(mux.stats.overflowed, false, 'the fixture was over the bound before it started');
  // The peak counts the write that just happened and not only what was already
  // buffered when it started — otherwise a socket's last frame is never counted.
  assert.equal(ws.bufferedAmount > 0, true, 'the fixture socket drained the Step1');
  assert.equal(
    mux.stats.peakBufferedBytes, ws.bufferedAmount,
    'the peak was recorded before the send and never after it',
  );
  const writtenBefore = ws.sentRaw.length;

  hub.push('w1/fat', syncPayload(SYNC.SYNC_UPDATE, updateFor('x'.repeat(20_000))));

  assert.equal(mux.stats.overflowed, true, 'an undeliverable room was written anyway');
  assert.equal(
    mux.stats.overflowReason, 'oversized',
    'an undeliverable room reads as a peer that stopped draining',
  );
  assert.equal(ws.sentRaw.length, writtenBefore, 'the frame that cannot fit reached the wire');
  assert.equal(mux.stats.peakBufferedBytes <= BOUND, true);
  assert.equal(mux.stats.refusedFrame.room, 'fat', 'the undeliverable room is not named');
  assert.equal(
    mux.stats.refusedFrame.bytes > BOUND, true,
    'the frame fitted under the bound, so this is not the oversized case',
  );
  assert.equal(ws.terminated, true);
});

test('a socket refused on its very first frame still reports what it was holding', () => {
  // The buffer is read BEFORE the write because the bound needs it, and the peak
  // is recorded from that reading as well as from the one after. Without it, a
  // socket terminated before it ever wrote anything reports
  // `peakBufferedBytes = 0` — "this socket cost nothing" in exactly the case
  // where it cost the most. A socket can arrive holding bytes: `bufferedAmount`
  // counts the upgrade response still queued on the same TCP socket.
  const ws = new FakeSocket({ holdsWrites: true, bufferedAmount: 4096 });
  const hub = new FlakyHub();
  const mux = attachMux(ws, {
    hub, workspaceId: 'w1', hardBufferedBytes: 4096, maxBufferedBytes: 0,
  });

  ws.deliver('r1', syncPayload(SYNC.SYNC_STEP1, EMPTY_SV));

  assert.equal(mux.stats.overflowed, true, 'a full socket accepted a frame');
  assert.equal(mux.stats.overflowReason, 'hard');
  assert.equal(ws.sentRaw.length, 0, 'a frame reached the wire on a socket already at the bound');
  assert.equal(mux.stats.peakBufferedBytes, 4096, 'the socket reported holding nothing');
});

test('the peak is the BURST: a socket that drains nothing holds exactly what was asked for', async () => {
  const server = await startMuxHub({ persistDebounceMs: 600_000 });
  const rooms = Array.from({ length: 200 }, (_, i) => roomName(i));
  const body = 'v'.repeat(6000);
  const ws = new FakeSocket({ holdsWrites: true });
  const mux = attachMux(ws, {
    hub: server.hub, workspaceId: 'w1', hardBufferedBytes: 32 * 1024 * 1024, maxBufferedBytes: 0,
  });
  try {
    for (const room of rooms) seedRoom(server.hub, `w1/${room}`, body);
    for (const room of rooms) ws.deliver(room, syncPayload(SYNC.SYNC_STEP1, EMPTY_SV));

    const written = ws.sentRaw.reduce((total, frame) => total + frame.byteLength, 0);
    assert.equal(written > rooms.length * body.length, true, 'the vault was never written');
    assert.equal(mux.stats.peakBufferedBytes, written, 'the peak is not the burst');
    assert.equal(mux.stats.overflowed, false);
  } finally {
    await mux.shutdown();
    await server.stop();
  }
});

test('a wave over the bound is refused, and the same vault asked for in waves is not', async () => {
  const BOUND = 512 * 1024;
  const WAVE = 25;
  const server = await startMuxHub({ persistDebounceMs: 600_000 });
  const rooms = Array.from({ length: 200 }, (_, i) => roomName(i));
  const body = 'v'.repeat(6000);
  const options = {
    hub: server.hub, workspaceId: 'w1', hardBufferedBytes: BOUND, maxBufferedBytes: 0,
  };
  const step1 = syncPayload(SYNC.SYNC_STEP1, EMPTY_SV);
  const unpaced = new FakeSocket({ holdsWrites: true });
  const muxUnpaced = attachMux(unpaced, options);
  const paced = new FakeSocket({ holdsWrites: true });
  const muxPaced = attachMux(paced, options);
  try {
    for (const room of rooms) seedRoom(server.hub, `w1/${room}`, body);
    assert.equal(rooms.length * body.length > BOUND, true, 'the vault fits under the bound');

    for (const room of rooms) unpaced.deliver(room, step1);
    assert.equal(muxUnpaced.stats.overflowed, true, 'a burst past the bound survived');
    assert.equal(muxUnpaced.stats.overflowReason, 'hard');
    assert.equal(muxUnpaced.stats.peakBufferedBytes <= BOUND, true);
    assert.equal(readFrames(unpaced).synced.size < rooms.length, true, 'the whole vault arrived anyway');

    for (let i = 0; i < rooms.length; i += WAVE) {
      for (const room of rooms.slice(i, i + WAVE)) paced.deliver(room, step1);
      paced.bufferedAmount = 0;                     // read before it asks for the next wave
    }
    assert.equal(muxPaced.stats.overflowed, false, 'a paced client tripped the bound');
    assert.equal(muxPaced.stats.peakBufferedBytes <= BOUND, true);
    const delivered = readFrames(paced);
    assert.equal(delivered.synced.size, rooms.length, 'pacing did not deliver the vault');
    for (const room of rooms) assert.equal(delivered.textOf(room), body, `${room} came back wrong`);
  } finally {
    await Promise.all([muxUnpaced.shutdown(), muxPaced.shutdown()]);
    await server.stop();
  }
});

test('a wave over the bound dies on a healthy link, and the same vault paced does not', async () => {
  // 48 MiB: past the bound plus what any kernel takes first. One wave is 6 MiB.
  const BOUND = 16 * 1024 * 1024;
  const WAVE = 25;
  const rooms = Array.from({ length: 200 }, (_, i) => roomName(i));
  const body = 'v'.repeat(240 * 1024);
  const server = await startMuxHub({
    hardBufferedBytes: BOUND, maxBufferedBytes: 0, persistDebounceMs: 600_000,
  });
  const unpaced = new MuxClient(server.muxUrl('w1'));
  const paced = new MuxClient(server.muxUrl('w1'));
  try {
    for (const room of rooms) seedRoom(server.hub, `w1/${room}`, body);

    await unpaced.connect();
    const muxUnpaced = server.lastMux();
    await Promise.race([unpaced.syncAll(rooms), until(() => muxUnpaced.stats.overflowed, 20_000)]);
    assert.equal(muxUnpaced.stats.overflowed, true, 'a burst past the bound survived a healthy link');
    assert.equal(muxUnpaced.stats.overflowReason, 'hard');
    assert.equal(
      muxUnpaced.stats.peakBufferedBytes <= BOUND + WS_HEADER_MAX, true,
      `peak ${muxUnpaced.stats.peakBufferedBytes} B crossed a bound of ${BOUND} B`,
    );
    assert.equal(unpaced.synced.size < rooms.length, true, 'the whole vault arrived anyway');
    unpaced.abort();

    await paced.connect();
    const muxPaced = server.lastMux();
    for (let i = 0; i < rooms.length; i += WAVE) {
      const wave = rooms.slice(i, i + WAVE);
      for (const room of wave) paced.subscribe(room);
      await until(() => wave.every((room) => paced.synced.has(room)), 20_000);
    }
    assert.equal(muxPaced.stats.overflowed, false, 'a paced client tripped the bound');
    assert.equal(paced.synced.size, rooms.length, 'pacing did not deliver the vault');
    for (const room of rooms) assert.equal(paced.textOf(room), body, `${room} came back wrong`);
  } finally {
    unpaced.abort();
    paced.abort();
    await server.stop();
  }
});

test('a peer that dips under the ceiling once per grace window is still bounded', async () => {
  // Measured on the shipped constants before the bound existed: a peer that
  // resumes reading for one instant per grace window resets `overCeilingSince`
  // and is never terminated — 200 cycles of "a million bytes buffered for 999 ms,
  // then one dip" left the socket open. The sustained tier CANNOT contain that
  // peer, by construction. The hard bound can, because it has no memory to reset.
  const ws = new FakeSocket();
  const hub = new FlakyHub();
  let clock = 1_000;
  const mux = attachMux(ws, {
    hub,
    workspaceId: 'w1',
    hardBufferedBytes: 1_000_000,
    maxBufferedBytes: 4096,
    backpressureGraceMs: 1_000,
    now: () => clock,
  });

  ws.deliver('r1', syncPayload(SYNC.SYNC_STEP1, EMPTY_SV));
  let dips = 0;
  for (let cycle = 0; cycle < 50 && !mux.stats.overflowed; cycle++) {
    ws.bufferedAmount = 100_000 + cycle * 20_000;   // parked far over the ceiling
    hub.push('w1/r1', updateFor('parked'));
    clock += 999;                                    // just inside the grace...
    ws.bufferedAmount = 1;                           // ...and one byte read
    hub.push('w1/r1', updateFor('one dip'));
    dips += 1;
  }

  assert.equal(dips > 1, true, 'the fixture terminated before it could dip');
  assert.equal(mux.stats.overflowed, true, 'a dipping peer was never bounded');
  assert.equal(
    mux.stats.overflowReason, 'hard',
    'the sustained tier claimed a peer it demonstrably cannot catch',
  );
  // It really did park far above the courtesy ceiling — and still never above
  // the bound, which is what the bound now promises rather than merely detects.
  assert.equal(mux.stats.peakBufferedBytes >= 900_000, true, 'the peer never parked high');
  assert.equal(
    mux.stats.peakBufferedBytes <= 1_000_000, true,
    `peak ${mux.stats.peakBufferedBytes} B crossed a 1,000,000 B bound`,
  );
  await sleep(0);
  assert.equal(mux.roomCount, 0, 'the terminated socket never fanned out');
});

test('the hard bound holds a REAL non-reading socket, with the grace out of reach', async () => {
  const BOUND = 16 * 1024 * 1024;
  const server = await startMuxHub({
    hardBufferedBytes: BOUND,
    maxBufferedBytes: BOUND / 2,
    backpressureGraceMs: 10 * 60_000,
    persistDebounceMs: 600_000,
  });
  const client = new MuxClient(server.muxUrl('w1'));
  try {
    await client.connect();
    await client.syncAll(['r1']);
    const mux = server.lastMux();
    client.stopReading();

    await floodRoom(server.hub, 'w1/r1', mux);

    assert.equal(mux.stats.overflowed, true, 'a silent peer outlasted the bound');
    assert.equal(mux.stats.overflowReason, 'hard', 'the grace fired, which cannot be right');
    assert.equal(
      mux.stats.peakBufferedBytes <= BOUND + WS_HEADER_MAX, true,
      `peak ${mux.stats.peakBufferedBytes} B crossed a bound of ${BOUND} B`,
    );
    assert.equal(await until(() => mux.roomCount === 0, 3000), true, 'the fan-out never ran');
    assert.ok(server.hub.getText('w1/r1').length > 0, 'the room lost its content');
  } finally {
    client.abort();
    await server.stop();
  }
});

test('a peer that goes over the ceiling and then DRAINS is never terminated', () => {
  // The case a pure size ceiling cannot tell from the hostile one, and the
  // reason the shipped policy is a duration: a big legitimate burst.
  const ws = new FakeSocket();
  const hub = new FlakyHub();
  let clock = 1_000;
  const mux = attachMux(ws, {
    hub, workspaceId: 'w1', maxBufferedBytes: 4096, backpressureGraceMs: 10_000, now: () => clock,
  });

  ws.deliver('r1', syncPayload(SYNC.SYNC_STEP1, EMPTY_SV));
  for (let burst = 0; burst < 5; burst++) {
    ws.bufferedAmount = 32_768;                       // a burst lands, far over
    hub.push('w1/r1', updateFor('burst'));
    clock += 30_000;                                  // three graces' worth of time
    ws.bufferedAmount = 0;                            // ...and the peer drained it
    hub.push('w1/r1', updateFor('drained'));
  }

  assert.equal(mux.stats.overflowed, false, 'a draining peer was terminated');
  assert.equal(ws.terminated, false);
  assert.equal(mux.stats.overCeilingSince, null, 'the over-ceiling clock never reset');
  assert.equal(mux.stats.peakBufferedBytes, 32_768, 'the peak was not recorded');
});

test('backpressure fires on a REAL socket whose peer stopped reading', async () => {
  // Far under the shipped hard bound, with a short grace: only the sustained tier can fire.
  const server = await startMuxHub({
    maxBufferedBytes: 16 * 1024 * 1024,
    backpressureGraceMs: 100,
    persistDebounceMs: 600_000,
  });
  const client = new MuxClient(server.muxUrl('w1'));
  try {
    await client.connect();
    await client.syncAll(['r1']);
    const mux = server.lastMux();
    client.stopReading();

    await floodRoom(server.hub, 'w1/r1', mux);

    assert.equal(mux.stats.overflowed, true, 'a silent peer was buffered without bound');
    assert.equal(mux.stats.overflowReason, 'sustained', 'the wrong rule fired');
    assert.equal(await until(() => mux.roomCount === 0, 3000), true, 'the terminated socket never fanned out');
    assert.ok(server.hub.getText('w1/r1').length > 0, 'the room lost its content');
  } finally {
    client.abort();
    await server.stop();
  }
});

test('close fan-out fires every room, and DocHub flushes every one of them', async () => {
  const server = await startMuxHub({ persistDebounceMs: 60_000 });   // only a flush can write
  const rooms = Array.from({ length: 12 }, (_, i) => roomName(i));
  const client = new MuxClient(server.muxUrl('wf'));
  try {
    await client.connect();
    await client.syncAll(rooms);
    for (const [i, room] of rooms.entries()) client.pushUpdate(room, updateFor(`body ${i}`));
    await sleep(200);

    const mux = server.lastMux();
    assert.equal(mux.roomCount, rooms.length);
    const snapshotDir = join(server.dir, 'yjs', 'wf');
    assert.equal(existsSync(join(snapshotDir, `${rooms[0]}.bin`)), false, 'the debounce already wrote');

    client.abort();

    assert.equal(await until(() => mux.roomCount === 0, 3000), true, 'the fan-out never ran');
    await mux.drained;

    for (const [i, room] of rooms.entries()) {
      assert.equal(existsSync(join(snapshotDir, `${room}.bin`)), true, `${room} was not flushed`);
      assert.equal(server.hub.writeCount(`wf/${room}`) >= 1, true, `${room} was never written`);
      assert.equal(server.hub.getText(`wf/${room}`), `body ${i}`);
    }
  } finally {
    await server.stop();
  }
});

test('the close fan-out never has more snapshot writes in flight than its budget', async () => {
  // ⚠ The blocker this exists for. The fan-out issued one write per room with no
  // limit, so peak concurrency equalled the room count exactly: at the shipped
  // MUX_MAX_ROOMS_PER_SOCKET of 8,192 that was 8,192 open file descriptors, which
  // hit EMFILE and left 8,189 of 8,192 snapshots on disk — content loss arriving
  // as an error nothing read. 40 rooms against a budget of 4 is the same
  // mechanism at a size `npm test` can afford; the shipped numbers are in the
  // constant's comment.
  const gate = createFanoutGate(4);
  const server = await startMuxHub({ persistDebounceMs: 60_000, fanoutGate: gate });
  const writes = instrumentWrites(server.hub);
  const rooms = Array.from({ length: 40 }, (_, i) => roomName(i));
  const client = new MuxClient(server.muxUrl('wb'));
  try {
    await client.connect();
    await client.syncAll(rooms);
    for (const [i, room] of rooms.entries()) client.pushUpdate(room, updateFor(`body ${i}`));
    await sleep(200);
    assert.equal(writes.issued, 0, 'the debounce wrote before the fan-out could');

    const mux = server.lastMux();
    client.abort();
    await until(() => mux.roomCount === 0, 5000);
    await mux.drained;

    assert.equal(writes.issued, rooms.length, 'a room was not flushed when the socket dropped');
    assert.equal(
      writes.peak <= 4, true,
      `the fan-out had ${writes.peak} snapshot writes in flight against a budget of 4`,
    );
    assert.equal(writes.failed, 0);
    assert.equal(mux.stats.snapshotsFailed, 0);
    assert.equal(
      mux.stats.peakFanoutInFlight <= 4, true,
      `the socket saw ${mux.stats.peakFanoutInFlight} slots held against a budget of 4`,
    );

    // Bounded is not the same as skipped: every room is on disk and correct.
    const snapshotDir = join(server.dir, 'yjs', 'wb');
    for (const [i, room] of rooms.entries()) {
      assert.equal(existsSync(join(snapshotDir, `${room}.bin`)), true, `${room} was not written`);
      assert.equal(server.hub.getText(`wb/${room}`), `body ${i}`);
    }
    assert.equal(MUX_CLOSE_FANOUT_CONCURRENCY, 64, 'the shipped budget moved');
  } finally {
    writes.restore();
    await server.stop();
  }
});

test('the fan-out budget is shared by the whole process, not held per socket', async () => {
  // Twenty sockets dropping 500 rooms each is how the blocker was measured at its
  // worst — 1,811 of 10,000 snapshots lost. A budget held PER SOCKET would not
  // have helped there: twenty bounded fan-outs of 64 is still 1,280 descriptors,
  // past a stock Linux `ulimit -n`. So the budget is one, and this is that claim.
  const gate = createFanoutGate(4);
  const server = await startMuxHub({ persistDebounceMs: 60_000, fanoutGate: gate });
  const writes = instrumentWrites(server.hub);
  const rooms = Array.from({ length: 20 }, (_, i) => roomName(i));
  const clients = [];
  try {
    for (let s = 0; s < 4; s++) {
      const client = new MuxClient(server.muxUrl(`ws${s}`));
      await client.connect();
      await client.syncAll(rooms);
      for (const [i, room] of rooms.entries()) client.pushUpdate(room, updateFor(`s${s} body ${i}`));
      clients.push(client);
    }
    await sleep(250);

    const muxes = server.muxes.slice(-4);
    for (const client of clients) client.abort();          // all four at once
    await until(() => muxes.every((m) => m.roomCount === 0), 5000);
    await Promise.all(muxes.map((m) => m.drained));

    assert.equal(writes.issued, 80, 'not every room of every socket was flushed');
    assert.equal(
      writes.peak <= 4, true,
      `four sockets together reached ${writes.peak} concurrent writes against ONE budget of 4`,
    );
    assert.equal(gate.peakInFlight <= 4, true);
    assert.equal(gate.inFlight, 0, 'the fan-out leaked a slot it never released');
    assert.equal(writes.failed, 0);

    for (let s = 0; s < 4; s++) {
      for (const [i, room] of rooms.entries()) {
        assert.equal(
          existsSync(join(server.dir, 'yjs', `ws${s}`, `${room}.bin`)), true,
          `ws${s}/${room} was not written`,
        );
        assert.equal(server.hub.getText(`ws${s}/${room}`), `s${s} body ${i}`);
      }
    }
  } finally {
    writes.restore();
    await server.stop();
  }
});

test('two sockets that name no gate draw on the SAME shipped budget', async () => {
  // The test above proves one gate bounds four sockets; this one proves the gate
  // a socket gets by DEFAULT is that one gate and not a fresh budget each. Two
  // sockets of 64 rooms dropped together would peak at 128 concurrent writes if
  // every socket had its own budget of MUX_CLOSE_FANOUT_CONCURRENCY, and at 64 if
  // the process shares one — which is the difference the file-descriptor limit
  // actually sees.
  const server = await startMuxHub({ persistDebounceMs: 60_000 });   // no fanoutGate
  const writes = instrumentWrites(server.hub);
  const rooms = Array.from({ length: MUX_CLOSE_FANOUT_CONCURRENCY }, (_, i) => roomName(i));
  const clients = [];
  try {
    for (let s = 0; s < 2; s++) {
      const client = new MuxClient(server.muxUrl(`wg${s}`));
      await client.connect();
      await client.syncAll(rooms);
      for (const room of rooms) client.pushUpdate(room, updateFor(`g${s} ${room}`));
      clients.push(client);
    }
    await sleep(300);

    const muxes = server.muxes.slice(-2);
    for (const client of clients) client.abort();
    await until(() => muxes.every((m) => m.roomCount === 0), 5000);
    await Promise.all(muxes.map((m) => m.drained));

    assert.equal(writes.issued, 2 * MUX_CLOSE_FANOUT_CONCURRENCY, 'a room went unflushed');
    assert.equal(
      writes.peak <= MUX_CLOSE_FANOUT_CONCURRENCY, true,
      `two sockets reached ${writes.peak} concurrent writes against a shipped budget of `
      + `${MUX_CLOSE_FANOUT_CONCURRENCY} — the budget is per socket, not per process`,
    );
    assert.equal(writes.failed, 0);
  } finally {
    writes.restore();
    await server.stop();
  }
});

test('a snapshot the fan-out could not write is counted, not swallowed', async () => {
  // The other half of the blocker: the writes that DID fail landed in
  // `DocHub.lastPersistError`, and nothing in `server/` ever read that map, so
  // the loss was silent. A room whose rename cannot be made to work is the
  // failure shape EMFILE produced.
  const server = await startMuxHub({ persistDebounceMs: 60_000 });
  const rooms = ['n_ok1', 'n_doomed', 'n_ok2'];
  const client = new MuxClient(server.muxUrl('wp'));
  const realRename = server.hub._rename.bind(server.hub);
  server.hub._rename = (from, to) => (
    to.includes('n_doomed')
      ? Promise.reject(Object.assign(new Error('too many open files'), { code: 'EMFILE' }))
      : realRename(from, to)
  );
  try {
    await client.connect();
    await client.syncAll(rooms);
    for (const room of rooms) client.pushUpdate(room, updateFor(`body of ${room}`));
    await sleep(200);

    const mux = server.lastMux();
    client.abort();
    await until(() => mux.roomCount === 0, 5000);
    await mux.drained;

    assert.equal(mux.stats.snapshotsFailed, 1, 'a lost snapshot was not counted');
    assert.equal(mux.stats.lastSnapshotError?.code, 'EMFILE');
    // The rooms either side of it are on disk, which is the containment claim.
    for (const room of ['n_ok1', 'n_ok2']) {
      assert.equal(existsSync(join(server.dir, 'yjs', 'wp', `${room}.bin`)), true);
    }
    assert.equal(existsSync(join(server.dir, 'yjs', 'wp', 'n_doomed.bin')), false);
    assert.equal(
      existsSync(join(server.dir, 'yjs', 'wp', 'n_doomed.bin.tmp')), false,
      'a failed write left its temp file behind',
    );
  } finally {
    server.hub._rename = realRename;
    await server.stop();
  }
});

test('the ORDINARY debounce storm is bounded too, with nothing closed', async () => {
  // ⚠ The blocker this exists for, and it is not the fan-out's. `DocHub` has
  // always armed one debounce timer per resident doc and they fire together,
  // governed by nothing; what the mux removes is the natural limit that hid it,
  // because 8,192 resident docs used to cost 8,192 sockets and now cost 8,192
  // frames on one. Measured on the shipped code before this bound existed, with
  // NOTHING closed: one authenticated socket, 8,192 rooms, one update each —
  // 0.6 MB over 24,576 frames — put 8,147 concurrent `_writeSnapshot` in flight,
  // the exact number the close fan-out was bounded to prevent, with
  // `stats.snapshotsFailed` reading 0. At 2,000 rooms it was 2,000 exactly.
  // After: 64 at both sizes, every write issued, none lost, and FASTER at the
  // cap (4,864 ms against 5,452 ms).
  const gate = createFanoutGate(4);
  const server = await startMuxHub({ persistDebounceMs: 100, writeGate: gate });
  const rooms = Array.from({ length: 150 }, (_, i) => roomName(i));
  const client = new MuxClient(server.muxUrl('wd'));
  let writes = null;
  try {
    await client.connect();
    // ⚠ Instrumented AFTER the socket attached, i.e. after the budget installed,
    // which is the case that pins the harness's rule: the counter must sit UNDER
    // the budget. Wrapped on top of it, it would count writes waiting for a slot
    // as though they were running, and report the room count either way.
    writes = instrumentWrites(server.hub);
    const mux = server.lastMux();
    await client.syncAll(rooms);
    assert.equal(writes.issued, 0, 'a write landed before the storm was armed');

    for (const [i, room] of rooms.entries()) client.pushUpdate(room, updateFor(`body ${i}`));
    assert.equal(
      await until(() => writes.issued >= rooms.length, 15_000), true,
      'the debounce storm never fired',
    );
    await until(() => writes.inFlight === 0, 15_000);

    assert.equal(
      writes.peak, 4,
      `the storm reached ${writes.peak} concurrent writes against a budget of 4`,
    );
    assert.equal(writes.failed, 0);

    // ⚠ This is the debounce path and not the fan-out: nothing was closed.
    assert.equal(mux.roomCount, rooms.length, 'a room closed, so this measured the fan-out');
    assert.equal(mux.stats.peakFanoutInFlight, 0, 'the close fan-out ran, so this proves nothing');
    assert.equal(client.connected, true, 'the socket went, so this measured the fan-out');

    for (const room of rooms) {
      assert.equal(
        existsSync(join(server.dir, 'yjs', 'wd', `${room}.bin`)), true,
        `${room} was bounded out of existence rather than queued`,
      );
    }
    assert.equal(MUX_SNAPSHOT_WRITE_CONCURRENCY, 64, 'the shipped write budget moved');
  } finally {
    writes?.restore();
    client.abort();
    await server.stop();
  }
});

test('the close fan-out draws on the write budget too, and the two gates do not deadlock', async () => {
  // The fan-out holds one of ITS slots while it waits for the write that close
  // caused, and that write now waits for a slot of its own. Two gates, so this
  // composes; one gate serving both would stop dead at the limit, which is why
  // `attachMux` refuses that configuration outright.
  const writeGate = createFanoutGate(3);            // the fan-out keeps the shipped 64
  const server = await startMuxHub({ persistDebounceMs: 600_000, writeGate });
  const writes = instrumentWrites(server.hub);
  const rooms = Array.from({ length: 40 }, (_, i) => roomName(i));
  const client = new MuxClient(server.muxUrl('wx'));
  try {
    await client.connect();
    await client.syncAll(rooms);
    for (const [i, room] of rooms.entries()) client.pushUpdate(room, updateFor(`body ${i}`));
    await sleep(200);
    assert.equal(writes.issued, 0, 'the debounce wrote before the fan-out could');

    const mux = server.lastMux();
    client.abort();
    assert.equal(await until(() => mux.roomCount === 0, 10_000), true, 'the fan-out never ran');
    await mux.drained;                              // deadlock shows up here, as a hang

    assert.equal(writes.issued, rooms.length, 'a room was not flushed when the socket dropped');
    assert.equal(
      writes.peak <= 3, true,
      `the fan-out's writes reached ${writes.peak} against a write budget of 3`,
    );
    // ...and the fan-out itself was NOT held to 3, which is what makes these two
    // separate budgets rather than one measured twice.
    assert.equal(
      mux.stats.peakFanoutInFlight > 3, true,
      `the fan-out held ${mux.stats.peakFanoutInFlight} slots — it is being limited by the write budget`,
    );
    assert.equal(writes.failed, 0);
    assert.equal(mux.stats.snapshotsFailed, 0);
    for (const [i, room] of rooms.entries()) {
      assert.equal(existsSync(join(server.dir, 'yjs', 'wx', `${room}.bin`)), true, `${room} lost`);
      assert.equal(server.hub.getText(`wx/${room}`), `body ${i}`);
    }
  } finally {
    writes.restore();
    await server.stop();
  }
});

test('two hubs that name no write budget draw on the SAME shipped one', async () => {
  // File descriptors are a PROCESS resource, so the budget that bounds them is
  // one object for the process rather than one per hub — the same argument the
  // close fan-out's budget was made process-wide for.
  const one = await startMuxHub({ persistDebounceMs: 600_000 });
  const two = await startMuxHub({ persistDebounceMs: 600_000 });
  const clientOne = new MuxClient(one.muxUrl('w1'));
  const clientTwo = new MuxClient(two.muxUrl('w1'));
  try {
    await clientOne.connect();
    await clientTwo.connect();
    const govOne = snapshotWriteGovernor(one.hub);
    const govTwo = snapshotWriteGovernor(two.hub);
    assert.notEqual(govOne, undefined, 'attaching a mux did not install the write budget');
    assert.equal(
      govOne.gate, govTwo.gate,
      'each hub got a budget of its own, so two hubs can hold 2 x the descriptors',
    );
    assert.equal(govOne.gate.limit, MUX_SNAPSHOT_WRITE_CONCURRENCY);
  } finally {
    clientOne.abort();
    clientTwo.abort();
    await one.stop();
    await two.stop();
  }
});

test('one gate serving both budgets is refused, not deadlocked into', () => {
  const gate = createFanoutGate(2);
  assert.throws(
    () => attachMux(new FakeSocket(), {
      hub: new FlakyHub(), workspaceId: 'w1', fanoutGate: gate, writeGate: gate,
    }),
    /separate gates/,
    'one gate served both budgets, which deadlocks the fan-out at its limit',
  );
});

test('one room that refuses to open takes neither the socket nor the other rooms with it', () => {
  const ws = new FakeSocket();
  const hub = new FlakyHub({ failOn: ['poison'] });
  const mux = attachMux(ws, { hub, workspaceId: 'w1' });

  ws.deliver('before', syncPayload(SYNC.SYNC_STEP1, EMPTY_SV));
  ws.deliver('poison', syncPayload(SYNC.SYNC_STEP1, EMPTY_SV));
  ws.deliver('after', syncPayload(SYNC.SYNC_STEP1, EMPTY_SV));

  assert.equal(mux.stats.dropped.roomFailed, 1);
  assert.match(String(mux.stats.lastError?.message), /hub refuses w1\/poison/);
  assert.deepEqual(mux.roomNames(), ['after', 'before'], 'the failed room was left registered');
  assert.equal(ws.readyState, 1, 'one room\'s failure closed the socket');
  assert.equal(mux.stats.roomsOpened, 2);

  // Both healthy rooms still carry traffic.
  ws.deliver('before', syncPayload(SYNC.SYNC_UPDATE, updateFor('a')));
  ws.deliver('after', syncPayload(SYNC.SYNC_UPDATE, updateFor('b')));
  assert.equal(hub.connections.get('w1/before').received.length, 2);
  assert.equal(hub.connections.get('w1/after').received.length, 2);
});

test('one room that throws during the close fan-out does not strand the rest', () => {
  const ws = new FakeSocket();
  const hub = new FlakyHub({ failCloseOn: ['r1'] });
  const mux = attachMux(ws, { hub, workspaceId: 'w1' });

  for (const room of ['r0', 'r1', 'r2']) ws.deliver(room, syncPayload(SYNC.SYNC_STEP1, EMPTY_SV));
  assert.equal(mux.roomCount, 3);

  ws.close();

  assert.equal(mux.roomCount, 0);
  for (const room of ['r0', 'r1', 'r2']) {
    assert.equal(hub.connections.get(`w1/${room}`).closed, true, `${room} never saw its close`);
  }
  assert.match(String(mux.stats.lastError?.message), /close handler threw for w1\/r1/);
});

// ---------------------------------------------------------- the guards
//
// Four guards in `VirtualConn` survived every mutation the shipped suite could
// make, because the real `DocHub` cannot currently reach them: it wraps its own
// message handler in a try/catch and removes a connection from `state.conns`
// before calling `conn.close()`. That means the mux's containment rests on the
// hub's internals — which the byte-pin freezes, and which DocHub.js:178 says will
// change in P3/P4 ("flush-then-destroy on last leave"). Unreachable-but-untested
// is the same lie as a guard that inspects nothing, so each is made reachable
// here and pinned. A fifth, `rooms.clear()` in the fan-out, was deleted instead:
// every `VirtualConn` removes itself through `_onGone` before its close handlers
// run, so clearing afterwards only hid a break in that path from the
// `roomCount === 0` assertions above.

test('a message handler that throws stays in its room, and the next handler still runs', () => {
  const ws = new FakeSocket();
  const hub = new FlakyHub({ throwOnMessage: ['r1'] });
  const mux = attachMux(ws, { hub, workspaceId: 'w1' });

  ws.deliver('r1', syncPayload(SYNC.SYNC_UPDATE, updateFor('a')));
  ws.deliver('r2', syncPayload(SYNC.SYNC_UPDATE, updateFor('b')));

  assert.match(String(mux.stats.lastError?.message), /message handler threw for w1\/r1/);
  assert.equal(ws.readyState, 1, 'one handler\'s throw took the socket down');
  assert.equal(mux.roomCount, 2, 'one handler\'s throw closed a room');

  const r1 = hub.connections.get('w1/r1');
  assert.equal(r1.received.length, 0, 'the throwing handler somehow recorded the payload');
  assert.equal(
    r1.alsoReceived.length, 1,
    'the second handler on the same room never ran — the try/catch is not per handler',
  );
  assert.equal(hub.connections.get('w1/r2').received.length, 1, 'the neighbour room lost a frame');

  // ...and the room that threw keeps carrying traffic afterwards.
  ws.deliver('r1', syncPayload(SYNC.SYNC_UPDATE, updateFor('c')));
  assert.equal(r1.alsoReceived.length, 2);
});

test('a virtual connection fires its close handlers exactly once, as a real socket does', () => {
  // Reached on every room of every fan-out: `DocHub._closeConn` calls
  // `conn.close()` from inside the close handler this is running, which re-enters
  // `shutdown()`. Only `_closeConn`'s own idempotence hides the double fire today.
  const ws = new FakeSocket();
  const hub = new FlakyHub();
  const mux = attachMux(ws, { hub, workspaceId: 'w1' });
  const rooms = ['r0', 'r1', 'r2'];
  for (const room of rooms) ws.deliver(room, syncPayload(SYNC.SYNC_STEP1, EMPTY_SV));

  ws.close();

  assert.equal(mux.roomCount, 0);
  for (const room of rooms) {
    const entry = hub.connections.get(`w1/${room}`);
    assert.equal(entry.closed, true, `${room} never saw its close`);
    assert.equal(
      entry.closeHandlerCalls, 1,
      `${room}'s close handler ran ${entry.closeHandlerCalls} times; a real ws fires once`,
    );
  }
  // Closing the socket again is still one close per room, not a second round.
  ws.emit('close');
  for (const room of rooms) {
    assert.equal(hub.connections.get(`w1/${room}`).closeHandlerCalls, 1);
  }
});

test('a room the fan-out already closed is not delivered into, even mid-open', () => {
  // The reentrancy this guards: backpressure drops the socket from INSIDE the
  // first send of a room that is still being opened, and on a transport whose
  // close is synchronous the fan-out then closes and flushes that room before
  // `onMessage` gets back to its `deliver`. Delivering then writes into a room
  // `DocHub` has already flushed and forgotten.
  //
  // The socket arrives holding exactly the bound, so the room's very first send —
  // the hub's own SyncStep1, issued from inside `handleConnection` — is refused
  // and terminates from there. (It used to arrive empty and grow past the bound
  // on that send; the bound is now tested before the write, so the fixture has to
  // say "already full" rather than "will overflow".)
  const ws = new FakeSocket({ noTerminate: true, bufferedAmount: 1024 });
  const hub = new FlakyHub();
  const mux = attachMux(ws, { hub, workspaceId: 'w1', hardBufferedBytes: 1024 });

  ws.deliver('r1', syncPayload(SYNC.SYNC_UPDATE, updateFor('must not land')));

  assert.equal(mux.stats.overflowed, true, 'the fixture never tripped the bound');
  assert.equal(mux.stats.overflowReason, 'hard');
  assert.equal(ws.readyState, 3, 'the fixture socket never closed synchronously');
  const entry = hub.connections.get('w1/r1');
  assert.equal(entry.closed, true, 'the fan-out did not run inside the open');
  assert.equal(
    entry.received.length, 0,
    'a payload was delivered into a room the fan-out had already closed and flushed',
  );
  assert.equal(mux.roomCount, 0);
});

test('a send into a room that has already closed never reaches the wire', () => {
  const ws = new FakeSocket();
  const hub = new FlakyHub();
  const mux = attachMux(ws, { hub, workspaceId: 'w1' });
  ws.deliver('r1', syncPayload(SYNC.SYNC_STEP1, EMPTY_SV));
  ws.deliver('r2', syncPayload(SYNC.SYNC_STEP1, EMPTY_SV));
  const framesR1 = ws.framesFor('r1').length;
  const framesR2 = ws.framesFor('r2').length;

  hub.closeRoom('w1/r1');                       // one room ends; the socket does not
  hub.push('w1/r1', Uint8Array.from([1, 2, 3]));

  assert.equal(
    ws.framesFor('r1').length, framesR1,
    'a closed room still wrote to the shared socket',
  );
  assert.equal(ws.readyState, 1, 'one room closing took the socket with it');
  assert.equal(mux.roomCount, 1, 'the closed room was left in the map');

  // The other room on the same socket is entirely unaffected.
  hub.push('w1/r2', Uint8Array.from([4, 5, 6]));
  assert.equal(ws.framesFor('r2').length, framesR2 + 1, 'the neighbour room stopped sending');
});

test('a corrupt snapshot fails one room on a REAL hub and the socket carries on', async () => {
  const server = await startMuxHub();
  try {
    // A truncated snapshot is what `Y.applyUpdate` throws on — the failure
    // DocHub's own comments describe, arriving through the mux's lazy open.
    const snapshot = join(server.dir, 'yjs', 'wc', 'n_corrupt.bin');
    mkdirSync(dirname(snapshot), { recursive: true });
    writeFileSync(snapshot, Buffer.from([0x01, 0x02, 0x03, 0xff, 0xfe]));

    const client = new MuxClient(server.muxUrl('wc'));
    await client.connect();
    await client.syncAll(['n_healthy']);
    client.sendFrame('n_corrupt', syncPayload(SYNC.SYNC_STEP1, EMPTY_SV));
    await sleep(150);

    const mux = server.lastMux();
    assert.equal(mux.stats.dropped.roomFailed, 1, 'the corrupt room did not fail, or failed silently');
    assert.deepEqual(mux.roomNames(), ['n_healthy']);
    assert.equal(client.connected, true, 'one bad room dropped the whole socket');

    // The healthy room still works, on the same socket, afterwards.
    client.pushUpdate('n_healthy', updateFor('unaffected'));
    assert.equal(await until(() => server.hub.getText('wc/n_healthy') === 'unaffected', 2000), true);
    client.abort();
  } finally {
    await server.stop();
  }
});

// ============================================================ D. the four phases

test(`the four phases: seed, cold storm, warm reconnect and a live delta over ${ROOMS} rooms on ONE socket`, async () => {
  const server = await startMuxHub({ persistDebounceMs: 60_000 });
  const rooms = Array.from({ length: ROOMS }, (_, i) => roomName(i));
  const url = server.muxUrl('phases');
  let seeder = null;
  let cold = null;
  let peer = null;

  try {
    // ---- phase 1: SEED. One socket, every room's initial update.
    seeder = new MuxClient(url, { name: 'seed' });
    await seeder.connect();
    const seedStart = performance.now();
    for (const [i, room] of rooms.entries()) seeder.ledger.set(room, updateFor(noteText(i)));
    await seeder.syncAll(rooms);
    for (const room of rooms) {
      seeder.sendFrame(room, syncPayload(SYNC.SYNC_UPDATE, seeder.ledger.get(room)));
    }
    const seeded = await until(
      () => rooms.every((r) => server.hub.docs.has(`phases/${r}`)
        && server.hub.getText(`phases/${r}`).length > 0),
      20_000,
    );
    const seedMs = performance.now() - seedStart;
    assert.equal(seeded, true, 'the seed never landed on every room');
    assert.equal(server.lastMux().roomCount, ROOMS, 'one socket did not carry every room');
    console.log(
      `      [seed]  ${ROOMS} rooms on ONE socket in ${seedMs.toFixed(0)} ms, `
      + `up ${(seeder.bytesOut / 1024 / 1024).toFixed(2)} MB`,
    );
    seeder.abort();
    seeder = null;
    await sleep(100);

    // ---- phase 2: COLD STORM. A client holding nothing, one socket, all rooms.
    cold = new MuxClient(url, { name: 'cold' });
    await cold.connect();
    const coldMux = server.lastMux();
    const coldStart = performance.now();
    await cold.syncAll(rooms);
    const coldMs = performance.now() - coldStart;

    let correct = 0;
    for (const [i, room] of rooms.entries()) if (cold.textOf(room) === noteText(i)) correct += 1;
    console.log(
      `      [cold]  ${ROOMS} rooms in ${coldMs.toFixed(0)} ms; `
      + `down ${(cold.bytesIn / 1024 / 1024).toFixed(2)} MB, up ${(cold.bytesOut / 1024 / 1024).toFixed(2)} MB; `
      + `texts byte-correct ${correct}/${ROOMS}`,
    );
    assert.equal(correct, ROOMS, `${ROOMS - correct} rooms decoded to the wrong text`);

    // ⚠ This is where `MUX_MAX_BUFFERED_BYTES` comes from. The cold storm is the
    // heaviest legitimate transfer the design budgets — every room's full state,
    // at once, on one socket — so its peak send buffer is the number the ceiling
    // has to clear. Measuring it here is what stops that constant from being a
    // number somebody liked the look of.
    const peak = coldMux.stats.peakBufferedBytes;
    console.log(
      `      [cold]  peak send buffer ${(peak / 1024).toFixed(1)} KB, `
      + `${(MUX_HARD_BUFFERED_BYTES / Math.max(peak, 1)).toFixed(1)}x under the `
      + `${MUX_HARD_BUFFERED_BYTES / 1024 / 1024} MiB bound and `
      + `${(MUX_MAX_BUFFERED_BYTES / Math.max(peak, 1)).toFixed(1)}x under the `
      + `${MUX_MAX_BUFFERED_BYTES / 1024 / 1024} MiB ceiling, drained in ${coldMs.toFixed(0)} ms`,
    );
    assert.equal(coldMux.stats.overflowed, false, 'a legitimate cold storm tripped backpressure');
    // ⚠ Loopback drains as fast as the server writes, so this peak is the FLOOR of
    // what a cold storm costs, not its worst case. The worst case is the same
    // storm over a link that drains nothing while it runs — a phone on a dying
    // connection — and there the peak is the whole vault's state: measured at the
    // design maximum (2,000 notes at the spec's own 6.04 KB of history each) it is
    // 11.7 MiB, with all 2,000 texts still byte-correct once the link recovers.
    // That measurement, not this one, is what MUX_HARD_BUFFERED_BYTES clears 10.9x.
    assert.equal(
      peak < MUX_HARD_BUFFERED_BYTES, true,
      `a legitimate cold storm peaked at ${(peak / 1024 / 1024).toFixed(1)} MiB, over the bound`,
    );

    // The ledger is doc-free by construction, and it agrees with the doc-based
    // answer on every one of the three less-travelled APIs it now leans on.
    for (const room of [rooms[0], rooms[Math.floor(ROOMS / 2)], rooms[ROOMS - 1]]) {
      const blob = cold.ledger.get(room);
      const doc = new Y.Doc();
      Y.applyUpdate(doc, blob);
      assert.deepEqual(
        Y.encodeStateVectorFromUpdate(blob), Y.encodeStateVector(doc),
        `${room}: the doc-free state vector disagrees with the hydrated one`,
      );
      assert.equal(
        textOfUpdate(Y.mergeUpdates([blob, blob])), textOfUpdate(blob),
        `${room}: merging a room's bytes with themselves changed the text`,
      );
      assert.equal(
        Y.diffUpdate(blob, Y.encodeStateVector(doc)).byteLength <= 2, true,
        `${room}: diffUpdate against our own state vector was not empty`,
      );
      doc.destroy();
    }

    // ---- phase 3: WARM RECONNECT. Same client, already holding the bytes.
    cold.close();
    await sleep(200);
    cold.resetCounters();
    await cold.connect();
    const warmStart = performance.now();
    await cold.syncAll(rooms);
    await sleep(100);
    const warmMs = performance.now() - warmStart;
    console.log(
      `      [warm]  ${ROOMS} rooms re-handshake in ${warmMs.toFixed(0)} ms; `
      + `down ${(cold.bytesIn / 1024).toFixed(1)} KB, up ${(cold.bytesOut / 1024).toFixed(1)} KB `
      + `(${(cold.bytesIn / ROOMS).toFixed(0)} B/room down, ${(cold.bytesOut / ROOMS).toFixed(0)} B/room up)`,
    );
    // The claim the whole design rests on: a warm reconnect is a handshake, not
    // a re-download. 200 B/room/direction is generous against the measured 44.
    assert.equal(
      cold.bytesIn / ROOMS < 200, true,
      `a warm reconnect cost ${(cold.bytesIn / ROOMS).toFixed(0)} B/room down — that is a re-download`,
    );
    assert.equal(cold.bytesOut / ROOMS < 200, true, 'a warm reconnect re-uploaded');
    for (const [i, room] of rooms.entries()) {
      assert.equal(cold.textOf(room), noteText(i), `${room} changed across the reconnect`);
    }

    // ---- phase 4: LIVE DELTA into an idle room nobody ever hydrated.
    const target = rooms[Math.floor(ROOMS / 2)];
    peer = new MuxClient(url, { name: 'peer' });
    await peer.connect();
    await peer.syncAll([target]);

    const doc = new Y.Doc();
    Y.applyUpdate(doc, peer.ledger.get(target));
    const sv = Y.encodeStateVector(doc);
    doc.getText('content').insert(0, 'PEER-EDIT ');
    const delta = Y.encodeStateAsUpdate(doc, sv);
    doc.destroy();
    peer.pushUpdate(target, delta);

    const arrived = await until(() => cold.textOf(target).startsWith('PEER-EDIT '), 3000);
    console.log(`      [live]  a delta reached an idle, never-hydrated room: ${arrived}`);
    assert.equal(arrived, true, 'a live delta did not reach the idle room');
    // Only that room moved.
    for (const [i, room] of rooms.entries()) {
      if (room === target) continue;
      assert.equal(cold.textOf(room), noteText(i), `${room} moved when ${target} did`);
    }
  } finally {
    seeder?.abort();
    cold?.abort();
    peer?.abort();
    await server.stop();
  }
});

// ============================================================ E. mixed fleet

test('a mux client and a legacy per-room client converge on ONE room', async () => {
  // Spec §"Assumptions" item 10: this claim was inferred, not measured end to
  // end, and slice 1 was told to add exactly this test.
  const server = await startMuxHub();
  const room = `n_${NODE_ID}`;
  const mux = new MuxClient(server.muxUrl('mixed'));
  const legacy = new RoomClient(server.roomUrl(room, 'mixed'));
  try {
    await mux.connect();
    await legacy.connect();
    await mux.syncAll([room]);
    assert.equal(await legacy.waitFor(() => legacy.synced, 3000), true, 'the legacy client never synced');

    // Legacy writes; the mux client sees it, doc-free.
    legacy.insert('from the legacy socket');
    assert.equal(
      await until(() => mux.textOf(room) === 'from the legacy socket', 3000), true,
      `the mux client never saw the legacy edit (has ${JSON.stringify(mux.textOf(room))})`,
    );

    // The mux writes; the legacy client sees it.
    const doc = new Y.Doc();
    Y.applyUpdate(doc, mux.ledger.get(room));
    const sv = Y.encodeStateVector(doc);
    doc.getText('content').insert(doc.getText('content').length, ' + from the mux');
    const delta = Y.encodeStateAsUpdate(doc, sv);
    doc.destroy();
    mux.pushUpdate(room, delta);

    const expected = 'from the legacy socket + from the mux';
    assert.equal(
      await legacy.waitFor(() => legacy.text === expected, 3000), true,
      `the legacy client never saw the mux edit (has ${JSON.stringify(legacy.text)})`,
    );
    assert.equal(mux.textOf(room), expected);
    assert.equal(server.hub.getText(`mixed/${room}`), expected);
  } finally {
    mux.abort();
    legacy.destroy();
    await server.stop();
  }
});

test('the legacy per-room route is untouched: `_mux` is only special at the upgrade', async () => {
  const server = await startMuxHub();
  try {
    // A client that has not been upgraded is served exactly as before...
    const legacy = new RoomClient(server.roomUrl('_tree', 'w1'));
    await legacy.connect();
    assert.equal(await legacy.waitFor(() => legacy.synced, 3000), true);
    legacy.insert('a legacy tree');
    assert.equal(await until(() => server.hub.getText('w1/_tree') === 'a legacy tree', 2000), true);
    assert.equal(server.muxes.length, 0, 'a per-room socket was handed to the mux');
    legacy.destroy();

    // ...and `_mux` on the PER-ROOM route is a room name, not a protocol switch,
    // only because the route branches on it. It is the docId that selects.
    assert.equal(isValidDocId(MUX_DOC_ID), true, '`_mux` stopped matching DOC_RE');
    assert.equal(
      authorizeUpgrade(`/${MUX_DOC_ID}?t=sk_harness&w=w1`, (k) => k === 'sk_harness').docName,
      `w1/${MUX_DOC_ID}`,
      'the upgrade route stopped producing a docName for `_mux` — the route is not additive',
    );
  } finally {
    await server.stop();
  }
});

// ============================================================ F. the leave

test('a leave closes exactly one room and leaves the socket and its other rooms alone', () => {
  // The verb the protocol did not have. Before it, `MuxLink.unsubscribe()`
  // deleted a client-side map entry and put NOTHING on the wire, so a client that
  // closed a note stayed registered in that room for the life of its vault
  // socket. What has to be true of the fix is that it closes one room and is
  // otherwise invisible: the socket survives, and so does every other room on it.
  const ws = new FakeSocket();
  const hub = new FlakyHub();
  const mux = attachMux(ws, { hub, workspaceId: 'w1' });

  ws.deliver('_tree', syncPayload(SYNC.SYNC_STEP1, EMPTY_SV));
  ws.deliver(`n_${NODE_ID}`, syncPayload(SYNC.SYNC_STEP1, EMPTY_SV));
  assert.equal(mux.roomCount, 2);

  ws.deliver(`n_${NODE_ID}`, new Uint8Array(0));

  assert.equal(mux.roomCount, 1, 'the leave did not close the room');
  assert.deepEqual(mux.roomNames(), ['_tree'], 'the leave closed the wrong room');
  assert.equal(mux.stats.roomsLeft, 1);
  assert.equal(mux.stats.dropped.leaveUnknown, 0);
  assert.equal(ws.closed, false, 'the leave took the shared socket with it');
  assert.equal(ws.terminated, false);

  // The hub saw the ordinary departure — the same close a per-room socket's own
  // close produces, and exactly once.
  const entry = hub.connections.get(`w1/n_${NODE_ID}`);
  assert.equal(entry.closed, true, 'the hub was never told the room ended');
  assert.equal(entry.closeHandlerCalls, 1, 'the close handlers ran more than once');
  assert.equal(hub.connections.get('w1/_tree').closed, false,
    'a leave for one room ended another');

  // And the surviving room still carries traffic in both directions.
  const before = hub.connections.get('w1/_tree').received.length;
  ws.deliver('_tree', syncPayload(SYNC.SYNC_UPDATE, updateFor('still here', 'a')));
  assert.equal(hub.connections.get('w1/_tree').received.length, before + 1,
    'the surviving room stopped receiving');
  const sentBefore = ws.framesFor('_tree').length;
  hub.push('w1/_tree', syncPayload(SYNC.SYNC_STEP2, EMPTY_SV));
  assert.equal(ws.framesFor('_tree').length, sentBefore + 1,
    'the surviving room stopped sending');
});

test('a leave may CLOSE a room and may not open one — it is not a capability', () => {
  // ⚠ THE SECURITY SHAPE OF THE NEW VERB, and the reason it is handled before the
  // lazy open rather than after it. If a leave fell through to the open branch it
  // would be a way to make `DocHub` build a document for any name that passes
  // `isValidDocId` — a new capability for an authenticated socket, which is the
  // one thing this route may not grow. As written the only thing a leave can
  // touch is a room this same socket already opened.
  const ws = new FakeSocket();
  const hub = new FlakyHub();
  const mux = attachMux(ws, { hub, workspaceId: 'w1', maxRooms: 1 });

  ws.deliver(`n_${NODE_ID}`, new Uint8Array(0));

  assert.equal(mux.roomCount, 0, 'a leave opened a room');
  assert.deepEqual(hub.docNames, [], 'the hub built a document for a room nobody joined');
  assert.equal(mux.stats.roomsOpened, 0);
  assert.equal(mux.stats.roomsLeft, 0, 'a room this socket never held was counted as left');
  assert.equal(mux.stats.dropped.leaveUnknown, 1);
  assert.equal(mux.stats.dropped.capped, 0, 'the leave consumed a room-cap slot');

  // The one slot this socket has is still there to be used.
  ws.deliver('_tree', syncPayload(SYNC.SYNC_STEP1, EMPTY_SV));
  assert.equal(mux.roomCount, 1);
  assert.deepEqual(hub.docNames, ['w1/_tree']);
});

test('a leave faces the SAME room-name check every other frame faces', () => {
  // The per-frame validation is the whole security core of this route (group B),
  // and a new verb that skipped it would be a hole in exactly the place the mux
  // moved the check to. A hostile name is refused as a NAME, before anything asks
  // what the payload means.
  const ws = new FakeSocket();
  const hub = new FlakyHub();
  const mux = attachMux(ws, { hub, workspaceId: 'w1' });

  const hostile = ['../escape', 'a/b', '', 'x'.repeat(301), 'a b', '.', 'n_ü'];
  for (const name of hostile) {
    assert.equal(isValidDocId(name), false, `${JSON.stringify(name)} is not hostile`);
    ws.deliver(name, new Uint8Array(0));
  }

  assert.equal(mux.stats.dropped.badRoom, hostile.length, 'a hostile name reached the leave');
  assert.equal(mux.stats.dropped.leaveUnknown, 0,
    'a name that fails validation was looked up as a room');
  assert.equal(mux.roomCount, 0);
  assert.deepEqual(hub.docNames, []);
});

test('a leave frees a room-cap slot, and a room left may be joined again', () => {
  const ws = new FakeSocket();
  const hub = new FlakyHub();
  const mux = attachMux(ws, { hub, workspaceId: 'w1', maxRooms: 1 });

  ws.deliver(`n_${NODE_ID}`, syncPayload(SYNC.SYNC_STEP1, EMPTY_SV));
  ws.deliver('_tree', syncPayload(SYNC.SYNC_STEP1, EMPTY_SV));
  assert.equal(mux.stats.dropped.capped, 1, 'the cap stopped applying');

  ws.deliver(`n_${NODE_ID}`, new Uint8Array(0));
  ws.deliver('_tree', syncPayload(SYNC.SYNC_STEP1, EMPTY_SV));
  assert.equal(mux.roomCount, 1);
  assert.deepEqual(mux.roomNames(), ['_tree'], 'the freed slot was not usable');

  // Re-joining a room that was left builds a SECOND virtual connection, which is
  // what a reopened note is: `roomsOpened` counts openings, not rooms.
  ws.deliver('_tree', new Uint8Array(0));
  ws.deliver(`n_${NODE_ID}`, syncPayload(SYNC.SYNC_STEP1, EMPTY_SV));
  assert.equal(mux.roomCount, 1);
  assert.equal(mux.stats.roomsOpened, 3);
  assert.equal(mux.stats.roomsLeft, 2);
});

test('a leave after the socket has gone may not resurrect a room', () => {
  const ws = new FakeSocket();
  const hub = new FlakyHub();
  const mux = attachMux(ws, { hub, workspaceId: 'w1' });
  ws.deliver('_tree', syncPayload(SYNC.SYNC_STEP1, EMPTY_SV));

  ws.emit('close');
  ws.deliver('_tree', new Uint8Array(0));

  assert.equal(mux.stats.dropped.afterClose, 1);
  assert.equal(mux.stats.roomsLeft, 0);
  assert.equal(mux.stats.dropped.leaveUnknown, 0,
    'a frame after the close was looked up instead of being refused outright');
});

test("a leave runs DocHub's ordinary departure path: the awareness goes and the snapshot lands", async () => {
  // ⚠ THE POINT OF THE VERB, against the REAL `DocHub`. `_closeConn` removes the
  // awareness states this connection registered and broadcasts the removal to the
  // room's remaining peers, then flushes when the last of them has gone. That is
  // what a per-room socket's close has always done; the leave is how a mux client
  // reaches it without its vault socket having to die.
  const server = await startMuxHub({ persistDebounceMs: 5_000 });
  const room = `n_${NODE_ID}`;
  const docName = `leaving/${room}`;
  const leaver = new MuxClient(server.muxUrl('leaving'), { name: 'leaver' });
  const stayer = new MuxClient(server.muxUrl('leaving'), { name: 'stayer' });
  const doc = new Y.Doc();
  const awareness = new awarenessProtocol.Awareness(doc);
  try {
    await leaver.connect();
    await stayer.connect();
    await leaver.syncAll([room]);
    await stayer.syncAll([room]);

    // The leaver announces a cursor, the way a bound editing session does.
    awareness.setLocalState({ user: { name: 'Ada' } });
    leaver.sendFrame(room, awarenessPayload(
      awarenessProtocol.encodeAwarenessUpdate(awareness, [awareness.clientID]),
    ));
    const states = () => server.hub.docs.get(docName).awareness.getStates().size;
    assert.equal(await until(() => states() === 1, 3_000), true,
      'the cursor never reached the server');

    leaver.pushUpdate(room, updateFor('written before leaving'));
    assert.equal(
      await until(() => server.hub.getText(docName) === 'written before leaving', 3_000),
      true, 'the write never landed',
    );
    const seenBefore = stayer.awareness.length;

    leaver.leave(room);

    // The departure is broadcast, so a peer stops holding the cursor at once
    // rather than waiting out the awareness protocol's 30-second sweep.
    assert.equal(await until(() => states() === 0, 3_000), true,
      'the departing cursor is still on the server');
    assert.equal(await until(() => stayer.awareness.length > seenBefore, 3_000), true,
      'the remaining peer was never told the cursor left');
    assert.equal(server.muxes[0].stats.roomsLeft, 1);

    // The leaver's other traffic is unaffected: the socket is still open and
    // still carries whatever else it holds.
    assert.equal(leaver.connected, true, 'the leave closed the vault socket');
    await leaver.syncAll(['_tree']);

    // ...and with the last peer gone, the snapshot lands rather than waiting for
    // a debounce nothing will now trigger. The debounce here is 5 s, so a file on
    // disk can only be the flush.
    stayer.leave(room);
    assert.equal(await until(() => server.hub.docs.get(docName).conns.size === 0, 3_000), true,
      'the room still holds a connection');
    await Promise.all([...server.hub._persistChain.values()]);
    const snapshot = join(server.dir, 'yjs', `${docName}.bin`);
    assert.equal(existsSync(snapshot), true,
      'the last peer left and no snapshot was written — flush-on-last-peer-leave '
      + 'is exactly the promptness the missing verb was defeating');
  } finally {
    awareness.destroy();
    doc.destroy();
    leaver.abort();
    stayer.abort();
    await server.stop();
  }
});

test('an empty payload was inert before it was a verb, so nothing was speaking it', () => {
  // The argument that this is additive rather than a grammar change, asserted
  // rather than reasoned: every y-websocket message begins with a varuint message
  // type, so the shortest one a client can legitimately write is one byte. A
  // zero-length payload is therefore a sequence no correct client has ever sent.
  for (const payload of [
    syncPayload(SYNC.SYNC_STEP1, EMPTY_SV),
    syncPayload(SYNC.SYNC_STEP2, EMPTY_SV),
    syncPayload(SYNC.SYNC_UPDATE, updateFor('anything')),
    awarenessPayload(new Uint8Array([1, 2, 3])),
  ]) {
    assert.equal(payload.byteLength > 0, true, 'a real payload can be empty');
  }
  // And the frame the verb rides on is the frame that always existed: the codec
  // is unchanged, so a leave IS an ordinary frame with an empty payload.
  const frame = encodeMuxLeave('_tree');
  const decoded = decodeMuxFrame(frame);
  assert.equal(decoded.room, '_tree');
  assert.equal(decoded.payload.byteLength, 0);
  assert.deepEqual(
    Array.from(frame), Array.from(encodeMuxFrame('_tree', new Uint8Array(0))),
    'the leave is not an ordinary frame with an empty payload',
  );
});
