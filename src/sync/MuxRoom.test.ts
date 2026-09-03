// src/sync/MuxRoom.test.ts
//
// The y-websocket protocol inside a mux frame (P3 spec §2, §9 slice 2).
//
// Two claims are worth more than the rest, and both are about NOT weakening
// something that already works:
//
//  * the payload is BYTE-IDENTICAL to what a `WebsocketProvider` writes. If it
//    drifts, the server relays it happily — `DocHub` does not read a payload —
//    and the damage shows up as a mixed fleet that silently fails to converge.
//    So the handshake is compared against a hand-built y-websocket message here,
//    and against the real server in the structural suite.
//
//  * `ProviderAck` is RE-HOSTED, not re-implemented. Its own header calls a
//    premature confirmation permanent content loss rather than a retry (I17), and
//    its whole argument is "frames on one socket are processed in order". On the
//    mux that sentence becomes literally true across rooms, so the tests below ask
//    for the same three lies it was built to refuse: a reply owed to the
//    connect-time handshake, a socket that went away mid-flush, and a room that is
//    not being answered at all.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as Y from 'yjs';
import * as awarenessProtocol from 'y-protocols/awareness';
import * as syncProtocol from 'y-protocols/sync';
import * as encoding from 'lib0/encoding';

import { FakeMux, type FakeMuxSocket } from './fakes.ts';
import { MuxLink, type MuxSubscription } from './MuxLink.ts';
import { MuxRoom } from './MuxRoom.ts';

const MESSAGE_SYNC = 0;
const MESSAGE_AWARENESS = 1;

// ---------------------------------------------------------------- fixtures

interface Peer {
  link: MuxLink;
  room: MuxRoom;
  doc: Y.Doc;
  text(): string;
  /** Run the link's OWN pending backoff timer, which is how it really comes back. */
  reconnect(): void;
  destroy(): void;
}

/**
 * A link with a hand-driven clock, so nothing here waits on wall time and the
 * reconnect a test triggers is the link's real ladder rather than a shortcut.
 */
function makeLink(mux: FakeMux): { link: MuxLink; fire: () => void } {
  const timers: Array<{ fn: () => void; ms: number } | undefined> = [];
  const made = new MuxLink({
    serverUrl: 'ws://host:1234',
    serverKey: 'sk',
    workspaceId: 'ws-1',
    openSocket: mux.openSocket,
    setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimer: (handle) => { timers[(handle as number) - 1] = undefined; },
  });
  const fire = (): void => {
    const due = timers.splice(0).filter((t) => t !== undefined);
    for (const timer of due) timer.fn();
  };
  return { link: made, fire };
}

/** One client: its own link (its own socket) onto the shared `FakeMux`. */
function peer(mux: FakeMux, room = '_tree'): Peer {
  const doc = new Y.Doc();
  const { link: made, fire } = makeLink(mux);
  const muxRoom = new MuxRoom(made, room, doc);
  made.connect();
  return {
    link: made,
    room: muxRoom,
    doc,
    text: () => doc.getText('content').toString(),
    reconnect: fire,
    destroy: () => { muxRoom.destroy(); made.destroy(); doc.destroy(); },
  };
}

function liveSocket(link: MuxLink, mux: FakeMux): FakeMuxSocket {
  const mine = mux.sockets.filter((s) => s.url === link.url && s.readyState === 1);
  return mine[mine.length - 1];
}

function socketOf(peerUnder: Peer, mux: FakeMux): FakeMuxSocket {
  return liveSocket(peerUnder.link, mux);
}

// ---------------------------------------------------------------- the wire

test('the handshake payload is byte-identical to what y-websocket writes', () => {
  const mux = new FakeMux();
  const client = peer(mux);
  try {
    const socket = socketOf(client, mux);
    const first = socket.sent[0];
    assert.equal(first.room, '_tree', 'the first frame was not addressed to the room');

    // Hand-built the way `y-websocket`'s `onopen` builds it, from a document in
    // the same state the room's was in when it handshook.
    const expected = encoding.createEncoder();
    encoding.writeVarUint(expected, MESSAGE_SYNC);
    syncProtocol.writeSyncStep1(expected, new Y.Doc());
    assert.deepEqual([...first.payload], [...encoding.toUint8Array(expected)]);
  } finally {
    client.destroy();
  }
});

test('the local awareness state is broadcast on connect, as the provider does', () => {
  const mux = new FakeMux();
  const client = peer(mux);
  try {
    const socket = socketOf(client, mux);
    // y-protocols' `Awareness` sets a local state of `{}` in its constructor, so
    // `getLocalState() !== null` and y-websocket writes this second frame. The
    // room must too, or a mux client is invisible to everybody else's cursors.
    const awareness = socket.sent.filter((f) => f.payload[0] === MESSAGE_AWARENESS);
    assert.equal(awareness.length, 1, 'no awareness frame followed the handshake');
    assert.equal(awareness[0].room, '_tree');
  } finally {
    client.destroy();
  }
});

test('a room only syncs on a genuine SyncStep2 — never on the link being up (I3/I4)', () => {
  const mux = new FakeMux();
  // Cut the room BEFORE anybody connects: the socket comes up, the handshake goes
  // nowhere, and the room must stay unsynced.
  mux.cut('_tree');
  const client = peer(mux);
  try {
    assert.equal(client.link.connected, true, 'the link should be up');
    assert.equal(client.room.synced, false, 'a live link was mistaken for a synced room');
  } finally {
    client.destroy();
  }
});

test('two clients converge through frames on two sockets and one server room', () => {
  const mux = new FakeMux();
  const ann = peer(mux);
  const bob = peer(mux);
  try {
    assert.equal(ann.room.synced, true, 'Ann never synced');
    assert.equal(bob.room.synced, true, 'Bob never synced');

    ann.doc.getText('content').insert(0, 'written over the mux');
    assert.equal(mux.text('_tree'), 'written over the mux', 'the server never saw it');
    assert.equal(bob.text(), 'written over the mux', 'the peer never saw it');

    bob.doc.getText('content').insert(bob.text().length, ' + and back');
    assert.equal(ann.text(), 'written over the mux + and back');
  } finally {
    ann.destroy();
    bob.destroy();
  }
});

test('a client joining a room with history downloads it on the handshake', () => {
  const mux = new FakeMux();
  mux.seed('_tree', 'already in the workspace');
  const client = peer(mux);
  try {
    assert.equal(client.room.synced, true);
    assert.equal(client.text(), 'already in the workspace');
  } finally {
    client.destroy();
  }
});

test('a peer answering our Step1 from a DIVERGENT state merges, it does not double', () => {
  // The failure I4 exists for, expressible per room: the client has local history
  // the server has never seen, and the server has history the client has not.
  const mux = new FakeMux();
  const doc = new Y.Doc();
  doc.getText('content').insert(0, 'local only');
  mux.seed('_tree', 'server only');

  const link = new MuxLink({
    serverUrl: 'ws://host:1234',
    serverKey: 'sk',
    workspaceId: 'ws-1',
    openSocket: mux.openSocket,
    setTimer: () => 0,
    clearTimer: () => undefined,
  });
  const room = new MuxRoom(link, '_tree', doc);
  try {
    link.connect();
    const text = doc.getText('content').toString();
    assert.equal(text.includes('local only'), true, 'the local half was lost');
    assert.equal(text.includes('server only'), true, 'the remote half was lost');
    assert.equal(text.length, 'local onlyserver only'.length, `doubled: ${text}`);
    assert.equal(mux.text('_tree'), text, 'the server and the client disagree');
  } finally {
    room.destroy();
    link.destroy();
    doc.destroy();
  }
});

test('an update that came off the wire is never echoed back', () => {
  // ⚠ Without the origin guard this is not a loop that hangs — the server applies
  // a duplicate update, produces no new struct, and broadcasts nothing — it is
  // every remote edit costing a second frame, on every peer, for ever. At the
  // 2,000 live rooms this design is for, that is the traffic the mux exists to
  // remove, spent back. Found by a mutation probe: the guard survived deletion.
  const mux = new FakeMux();
  const ann = peer(mux);
  const bob = peer(mux);
  try {
    const bobSocket = socketOf(bob, mux);
    const before = bobSocket.sent.length;
    ann.doc.getText('content').insert(0, 'from Ann');
    assert.equal(bob.text(), 'from Ann', 'the edit never arrived');
    assert.equal(
      bobSocket.sent.length, before,
      'the receiving client wrote a frame back for an update it had just been sent',
    );
  } finally {
    ann.destroy();
    bob.destroy();
  }
});

test('a frame for another room never reaches this room\'s document', () => {
  const mux = new FakeMux();
  const tree = peer(mux, '_tree');
  const note = peer(mux, 'n_a');
  try {
    note.doc.getText('content').insert(0, 'note content');
    assert.equal(tree.text(), '', 'a note\'s bytes landed in the tree document');
    assert.equal(mux.text('_tree'), '');
    assert.equal(mux.text('n_a'), 'note content');
  } finally {
    tree.destroy();
    note.destroy();
  }
});

// ---------------------------------------------------------------- partition

test('ONE room can be cut while another on the SAME socket keeps working', () => {
  // The sentence the whole fake exists to be able to say, and the shape every
  // later slice's failure lives in: a live link is not evidence about a room.
  const mux = new FakeMux();
  const doc = new Y.Doc();
  const other = new Y.Doc();
  const link = new MuxLink({
    serverUrl: 'ws://host:1234',
    serverKey: 'sk',
    workspaceId: 'ws-1',
    openSocket: mux.openSocket,
    setTimer: () => 0,
    clearTimer: () => undefined,
  });
  const cut = new MuxRoom(link, 'n_cut', doc);
  const live = new MuxRoom(link, 'n_live', other);
  try {
    mux.cut('n_cut');
    link.connect();

    assert.equal(link.connected, true, 'the shared socket went down');
    assert.equal(cut.synced, false, 'the cut room reported a sync it never got');
    assert.equal(live.synced, true, 'cutting one room stopped another on the same socket');

    // The live room still round-trips while the other is dark.
    other.getText('content').insert(0, 'still flowing');
    assert.equal(mux.text('n_live'), 'still flowing');
    doc.getText('content').insert(0, 'goes nowhere');
    assert.equal(mux.text('n_cut'), '', 'a cut room still reached the server');

    // Healing and re-handshaking delivers what was missed.
    mux.heal('n_cut');
    link.disconnect();
    link.connect();
    assert.equal(cut.synced, true, 'the healed room never re-synced');
    assert.equal(mux.text('n_cut'), 'goes nowhere', 'the offline edit never went up');
  } finally {
    cut.destroy();
    live.destroy();
    link.destroy();
    doc.destroy();
    other.destroy();
  }
});

test('a held room delivers late, out of order with the room that kept flowing', () => {
  const mux = new FakeMux();
  const ann = peer(mux, 'n_x');
  const bob = peer(mux, 'n_x');
  try {
    mux.hold('n_x');
    ann.doc.getText('content').insert(0, 'parked');
    assert.equal(mux.parkedCount('n_x') > 0, true, 'nothing was parked');
    assert.equal(bob.text(), '', 'a held frame was delivered anyway');

    mux.release('n_x');
    assert.equal(bob.text(), 'parked', 'releasing did not deliver what was parked');
  } finally {
    ann.destroy();
    bob.destroy();
  }
});

test('a duplicated frame is idempotent — the room does not double its text', () => {
  const mux = new FakeMux();
  const ann = peer(mux, 'n_x');
  const bob = peer(mux, 'n_x');
  try {
    mux.duplicate('n_x');
    ann.doc.getText('content').insert(0, 'once');
    assert.equal(bob.text(), 'once', `a duplicated update was applied twice: ${bob.text()}`);
  } finally {
    ann.destroy();
    bob.destroy();
  }
});

// ---------------------------------------------------------------- reconnect

test('the link dropping unsyncs the room, and reconnect re-handshakes it (I24)', () => {
  const mux = new FakeMux();
  const client = peer(mux);
  try {
    assert.equal(client.room.synced, true);
    mux.dropSockets();
    assert.equal(client.room.synced, false, 'a dead link left the room claiming to be synced');
    assert.equal(client.link.connected, false);

    client.reconnect();
    assert.equal(client.link.connected, true, 'the ladder never brought the link back');
    assert.equal(client.room.synced, true, 'the room never re-synced');
  } finally {
    client.destroy();
  }
});

test('a socket that is CLOSED but has not yet fired its close event is not synced', async () => {
  // ⚠ The window `WebsocketProvider` leaves open, made reachable. `terminate()`
  // moves `readyState` to CLOSED in this tick and delivers the close event on a
  // later one; a `synced` that is only a latched flag answers "yes, current"
  // about a connection that is already gone. Found by the structural reconnect
  // case, pinned here because racing a real socket is not a test.
  const mux = new FakeMux();
  const client = peer(mux);
  try {
    assert.equal(client.room.synced, true);
    socketOf(client, mux).dieAbruptly();
    assert.equal(client.link.connected, false, 'the link should already see a dead socket');
    assert.equal(
      client.room.synced, false,
      'the room reported itself current on a socket that is already closed',
    );
    // And the close event still arrives, so the ordinary path is not broken by it.
    await Promise.resolve();
    assert.equal(client.room.synced, false);
  } finally {
    client.destroy();
  }
});

test('an edit made while the link was down goes up on reconnect, as a real Yjs merge', () => {
  const mux = new FakeMux();
  const ann = peer(mux);
  const bob = peer(mux);
  try {
    ann.doc.getText('content').insert(0, 'before');
    assert.equal(bob.text(), 'before');

    mux.dropSockets();
    ann.doc.getText('content').insert(ann.text().length, ' + offline');
    assert.equal(mux.text('_tree'), 'before', 'an offline edit reached the server');

    ann.reconnect();
    bob.reconnect();
    assert.equal(mux.text('_tree'), 'before + offline');
    assert.equal(bob.text(), 'before + offline', 'the peer never caught up');
  } finally {
    ann.destroy();
    bob.destroy();
  }
});

test('remote awareness states are dropped when the link goes, and the local one is kept', () => {
  const mux = new FakeMux();
  const ann = peer(mux);
  const bob = peer(mux);
  try {
    ann.room.awareness.setLocalStateField('user', { name: 'Ann' });
    assert.equal(bob.room.awareness.getStates().size >= 2, true,
      'the peer never learned about the other client');

    mux.dropSockets();
    const states = [...bob.room.awareness.getStates().keys()];
    assert.deepEqual(states, [bob.doc.clientID],
      'a dead link left another client\'s cursor on screen forever');
  } finally {
    ann.destroy();
    bob.destroy();
  }
});

// ---------------------------------------------------------------- the acknowledgement

test('flush confirms only on a round trip the server actually answered', async () => {
  const mux = new FakeMux();
  const client = peer(mux);
  try {
    client.doc.getText('content').insert(0, 'bytes to confirm');
    assert.equal(await client.room.flush(1_000), true, 'a real round trip was not confirmed');
    assert.equal(mux.text('_tree'), 'bytes to confirm');
  } finally {
    client.destroy();
  }
});

test('flush is FALSE when the room is not being answered, even with the link up', async () => {
  // I17's whole point: a confirmation is a claim the WORKSPACE holds the content,
  // and a node whose `s` is set is never offered for publication again. A live
  // socket carrying 1,999 healthy rooms says nothing about this one.
  const mux = new FakeMux();
  const client = peer(mux);
  try {
    mux.cut('_tree');
    client.doc.getText('content').insert(0, 'never arrived');
    assert.equal(client.link.connected, true, 'the link should still be up');
    assert.equal(await client.room.flush(120), false,
      'an unanswered room reported a confirmed flush');
  } finally {
    client.destroy();
  }
});

test('flush is FALSE when the link is down', async () => {
  const mux = new FakeMux();
  const client = peer(mux);
  try {
    mux.dropSockets();
    assert.equal(await client.room.flush(120), false);
  } finally {
    client.destroy();
  }
});

test('a flush that spans a reconnect FAILS — the new socket answers a different question', async () => {
  const mux = new FakeMux();
  const client = peer(mux);
  try {
    mux.hold('_tree');
    const pending = client.room.flush(2_000);
    // The socket is replaced under the flush. `ProviderAck`'s epoch is what makes
    // this false rather than letting the new connection's frames count.
    mux.dropSockets();
    client.reconnect();
    mux.release('_tree');
    assert.equal(await pending, false, 'a flush was answered by a socket it never wrote to');
  } finally {
    client.destroy();
  }
});

test('a flush inside the reconnect handshake\'s own window is not confirmed by its reply', async () => {
  // ⚠ THE ~1 RTT WINDOW, ON A ROOM THAT OWNS ITS SUBSCRIPTION. `ProviderAck` seeds
  // `unanswered` at one because the room writes a SyncStep1 the moment a connection
  // comes up; a flush entering before that reply lands would otherwise compute a
  // target the HANDSHAKE's answer satisfies, and that answer was generated before
  // the server read the edit the flush exists to prove.
  //
  // Unreachable against a fake that answers synchronously, which is why it went
  // unpinned at this level and a mutation dropping the seed to zero survived the
  // whole file. Holding the room across the reconnect is what opens the window:
  // the handshake's question and the flush's are both in flight, and the one reply
  // delivered by hand is the handshake's.
  const mux = new FakeMux();
  const client = peer(mux);
  try {
    assert.equal(client.room.synced, true, 'the baseline connection never synced');

    mux.dropSockets();
    mux.hold('_tree');
    client.reconnect();
    assert.equal(client.link.connected, true, 'the ladder never brought the link back');
    assert.equal(client.room.synced, false, 'a parked handshake was counted as an answer');

    client.doc.getText('content').insert(0, 'written into the reconnect window');
    const flush = client.room.flush(2_000);
    const state = watch(flush);
    await tick();

    client.room.onPayload(step2Frame());        // the HANDSHAKE's reply, and only it
    await tick();
    assert.equal(
      state.done, false,
      'the reply to the connect-time handshake confirmed a flush it says nothing about',
    );

    mux.release('_tree');
    assert.equal(await flush, true, 'the flush\'s own answer did not confirm it');
    assert.equal(
      mux.text('_tree'), 'written into the reconnect window',
      'the flush confirmed bytes the server does not hold',
    );
  } finally {
    client.destroy();
  }
});

test('a destroyed room flushes false and stops writing, having said goodbye exactly once', async () => {
  const mux = new FakeMux();
  const client = peer(mux);
  const socket = socketOf(client, mux);
  const before = socket.sent.length;
  client.room.destroy();

  // ⚠ ONE frame, and it is the LEAVE. Destroying a room used to write nothing at
  // all, which is precisely why the server went on relaying it: `unsubscribe()`
  // deleted a client-side map entry and the wire heard nothing. The claim this
  // case has always made — a destroyed room stops writing — is about everything
  // AFTER the goodbye.
  assert.equal(socket.sent.length, before + 1, 'destroy did not leave the room');
  assert.deepEqual(
    { room: socket.sent[before]?.room, len: socket.sent[before]?.payload.byteLength },
    { room: '_tree', len: 0 },
    'destroy wrote something that is not the leave',
  );
  const after = socket.sent.length;

  assert.equal(await client.room.flush(50), false);
  client.doc.getText('content').insert(0, 'after destroy');
  assert.equal(socket.sent.length, after, 'a destroyed room still wrote to the wire');
  client.link.destroy();
  client.doc.destroy();
});

test('destroy releases the subscription, so the link can carry that room again', () => {
  const mux = new FakeMux();
  const client = peer(mux);
  try {
    client.room.destroy();
    assert.equal(client.link.roomCount, 0, 'the room stayed subscribed after destroy');
    const doc = new Y.Doc();
    const again = new MuxRoom(client.link, '_tree', doc);
    assert.equal(again.synced, true, 'a re-subscribed room never handshook');
    again.destroy();
    doc.destroy();
  } finally {
    client.link.destroy();
    client.doc.destroy();
  }
});

test('a shared awareness instance is not destroyed by the room that borrowed it', () => {
  const mux = new FakeMux();
  const doc = new Y.Doc();
  const shared = new awarenessProtocol.Awareness(doc);
  const link = new MuxLink({
    serverUrl: 'ws://host:1234',
    serverKey: 'sk',
    workspaceId: 'ws-1',
    openSocket: mux.openSocket,
    setTimer: () => 0,
    clearTimer: () => undefined,
  });
  const room = new MuxRoom(link, 'n_a', doc, { awareness: shared });
  link.connect();
  room.destroy();
  assert.equal(shared.getLocalState() !== null, true,
    'the room destroyed an awareness instance it did not own');
  shared.destroy();
  link.destroy();
  doc.destroy();
});

// ---------------------------------------------------------------- liveness

test('a probe writes an awareness frame the SERVER will answer', () => {
  // The link has no protocol, so proof of life has to come from a room. This is
  // y-protocols' own 15-second heartbeat, on the link's schedule instead of one
  // interval per room — and `DocHub` broadcasts an awareness update to every
  // connection on the room INCLUDING the sender, which is what makes it an echo.
  const mux = new FakeMux();
  const clock = { t: 1_000_000 };
  const timers: Array<{ fn: () => void; ms: number } | undefined> = [];
  const link = new MuxLink({
    serverUrl: 'ws://host:1234',
    serverKey: 'sk',
    workspaceId: 'ws-1',
    openSocket: mux.openSocket,
    connectTimeoutMs: 0,
    idleTimeoutMs: 30_000,
    now: () => clock.t,
    setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length - 1; },
    clearTimer: (handle) => { timers[handle as number] = undefined; },
  });
  const doc = new Y.Doc();
  const room = new MuxRoom(link, '_tree', doc);
  try {
    link.connect();
    const socket = mux.sockets[mux.sockets.length - 1];
    const before = socket?.sent.length ?? 0;

    // Sixteen seconds of silence: past half the idle timeout, nowhere near it.
    for (let i = 0; i < 6; i++) {
      clock.t += 3_000;
      for (const timer of timers.splice(0).filter((t) => t !== undefined)) timer.fn();
    }

    const written = socket?.sent.slice(before) ?? [];
    assert.ok(written.length > 0, 'the probe wrote nothing the server could answer');
    assert.equal(written[0]?.room, '_tree', 'the probe frame was addressed elsewhere');
    assert.equal(written[0]?.payload[0], MESSAGE_AWARENESS,
      'the probe was not an awareness frame');
    assert.equal(link.connected, true, 'the watchdog closed a link it had just provoked');
    assert.equal(room.synced, true);
  } finally {
    room.destroy();
    link.destroy();
    doc.destroy();
  }
});

// ---------------------------------------------------------------- the stall

test('a flush the room cannot get answered recycles the link instead of stalling forever', async () => {
  // ⚠ MEASURED, and this is the repair for it. `ProviderAck` identifies an answer
  // positionally, so a question whose frame is dropped after it leaves this
  // process leaves the count permanently short of its own target: one lost
  // acknowledgement then disabled `flush()` for that room for ever. Measured with
  // a per-room partition: one flush lost, then six consecutive flushes on a
  // HEALED, converged, connected room returned [false,false,false,false,false,
  // false], while another room on the same socket returned true throughout.
  //
  // The counters cannot be cleared in place — a reply to the old question could
  // still arrive and confirm a flush whose bytes the server never saw, which I17
  // calls permanent content loss. A NEW SOCKET has no such replies in flight, so
  // the repair is a reconnect.
  const mux = new FakeMux();
  const client = peer(mux);
  try {
    client.doc.getText('content').insert(0, 'first');
    assert.equal(await client.room.flush(1_000), true, 'the baseline round trip failed');

    mux.cut('_tree');
    assert.equal(await client.room.flush(200), false, 'a room nobody answers confirmed a flush');
    assert.equal(client.link.stats.recycles, 1, 'the stall did not ask for a fresh socket');

    mux.heal('_tree');
    client.reconnect();
    assert.equal(client.room.synced, true, 'the room never re-synced on the new socket');

    const after: boolean[] = [];
    for (let i = 0; i < 6; i++) after.push(await client.room.flush(1_000));
    assert.deepEqual(after, [true, true, true, true, true, true],
      'one lost acknowledgement is still disabling flush for this room');
  } finally {
    client.destroy();
  }
});

test('a room the server has stopped serving does not turn every retry into a reconnect', async () => {
  // The stall repair is gated on a room that WAS synced, and reported once per
  // socket. Without both, a room the server will never answer would bounce the
  // vault's socket on every retry — which at 2,000 rooms is a worse failure than
  // the one being repaired.
  //
  // ⚠ AND THEN IT HEALS, which is the half this test used to stop one step short
  // of. Declining the report must not SPEND it: `server/mux.js` drops a room's
  // first frame in three named places and every one of them heals on its own — a
  // slot frees, a disk clears — so a room whose handshake was lost has to be able
  // to ask for the repair once it can be repaired. Measured before the fix: cut
  // before the handshake, healed with the socket never moving, room synced,
  // documents converged, a neighbour flushing true, and twelve consecutive
  // flushes returning false with zero recycles.
  const mux = new FakeMux();
  const client = peer(mux);
  try {
    mux.cut('_tree');
    await client.room.flush(120);
    client.reconnect();
    const afterFirst = client.link.stats.recycles;
    await client.room.flush(120);
    await client.room.flush(120);
    assert.equal(client.link.stats.recycles, afterFirst,
      'a room that was never synced kept recycling the whole link');

    // The server starts serving the room again. Nothing else changes.
    mux.heal('_tree');
    client.doc.getText('content').insert(0, 'published after the drop healed');
    const after: boolean[] = [];
    for (let i = 0; i < 6; i++) {
      client.reconnect();                       // the link's own ladder, if it recycled
      after.push(await client.room.flush(1_000));
    }
    assert.ok(after.some((ok) => ok),
      'a room that healed could never be confirmed again — the report was spent on a refusal');
    assert.deepEqual(after.slice(-3), [true, true, true],
      'the repair did not settle: the room is still not confirmable');
    assert.equal(client.text(), mux.text('_tree'), 'the documents did not converge');
    assert.equal(client.link.stats.recycles, afterFirst + 1,
      'the repair cost more than one socket');
  } finally {
    client.destroy();
  }
});

test('a room cut AFTER its handshake reports unsynced once something asks it (I24)', async () => {
  // ⚠ THE CLAIM, NARROWED TO WHAT IS TRUE. "A live link is not evidence about a
  // room" holds outright only for a room cut BEFORE its handshake. Cut AFTER one,
  // `_synced` is latched per connection and the link is up, so the room went on
  // reporting `synced === true` while the server held none of its bytes —
  // probed, with the local document 35 characters ahead and the server's empty.
  //
  // What makes the sentence true is a QUESTION. `flush()` is that question: it
  // returns false, reports the stall, the link gets a fresh socket, and the room
  // then fails its re-handshake while every other room on the same socket
  // completes theirs.
  const mux = new FakeMux();
  const doc = new Y.Doc();
  const other = new Y.Doc();
  const { link, fire } = makeLink(mux);
  const cut = new MuxRoom(link, 'n_cut', doc);
  const live = new MuxRoom(link, 'n_live', other);
  try {
    link.connect();
    assert.equal(cut.synced, true, 'the room never synced in the first place');
    assert.equal(live.synced, true);

    mux.cut('n_cut');
    doc.getText('content').insert(0, 'more work the server will never see');
    assert.equal(cut.synced, true,
      'this is the honest starting point: nothing has asked yet');

    assert.equal(await cut.flush(200), false, 'a partitioned room confirmed a flush');
    fire();

    assert.equal(cut.synced, false, 'the cut room still claimed to be synced');
    assert.equal(live.synced, true, 'one cut room took another room down with it');
    assert.equal(link.connected, true, 'one cut room took the whole link down');
    assert.equal(await live.flush(1_000), true, 'the healthy room stopped being able to flush');
    assert.equal(mux.text('n_cut'), '', 'a cut room reached the server after all');

    // And healing it converges, on the room's own next handshake.
    mux.heal('n_cut');
    link.recycle();
    fire();
    assert.equal(cut.synced, true, 'the healed room never re-synced');
    assert.equal(mux.text('n_cut'), 'more work the server will never see');
  } finally {
    cut.destroy();
    live.destroy();
    link.destroy();
    doc.destroy();
    other.destroy();
  }
});

// ------------------------------------------------- the external subscription

/**
 * A room riding a subscription an OWNER holds — the mode that lets a subscription
 * outlive the document built over it.
 *
 * The owner deliberately does NOT forward `onOpen` to the room. That is the whole
 * shape of the mode: the link says the connection is up, and the owner decides when
 * the room may handshake, because in production it has bytes to put into the
 * document first and a state vector taken before that would ask the server for
 * history this client already holds.
 */
interface Owner {
  link: MuxLink;
  room: MuxRoom;
  doc: Y.Doc;
  sub: MuxSubscription;
  /** What the owner reports is on the wire; the room and the ack both read it. */
  seen: { outstanding: number; opens: number; closes: number; probes: number };
  socket(): FakeMuxSocket;
  text(): string;
  reconnect(): void;
  destroy(): void;
}

function externalPeer(mux: FakeMux, roomName = 'n_x'): Owner {
  const doc = new Y.Doc();
  const { link, fire } = makeLink(mux);
  const seen = { outstanding: 0, opens: 0, closes: 0, probes: 0 };
  let room: MuxRoom | null = null;
  const sub = link.subscribe(roomName, {
    onOpen: () => { seen.opens += 1; },
    onPayload: (payload) => { room?.onPayload(payload); },
    onClose: () => { seen.closes += 1; room?.onLinkClose(); },
    onProbe: () => { seen.probes += 1; room?.onProbe(); },
  });
  room = new MuxRoom(link, roomName, doc, {
    subscription: { sub, outstandingStep1s: () => seen.outstanding },
  });
  link.connect();
  return {
    link,
    room,
    doc,
    sub,
    seen,
    socket: () => liveSocket(link, mux),
    text: () => doc.getText('content').toString(),
    reconnect: fire,
    destroy: () => {
      room?.destroy();
      sub.unsubscribe();
      link.destroy();
      doc.destroy();
    },
  };
}

/**
 * SyncStep1 frames this client wrote for `room` — QUESTIONS, and nothing else.
 *
 * ⚠ The outer tag is not enough, and reading it alone is how the first version of
 * these cases lied to itself. `DocHub` writes its own SyncStep1 the first time a
 * socket names a room and the client answers with a SyncStep2, which carries the
 * same outer tag: a filter on `MESSAGE_SYNC` counts that ANSWER as though this
 * client had asked something. Answering is not asking, and I17 is entirely about
 * the difference.
 */
function step1sFor(socket: FakeMuxSocket, room: string): number {
  return socket.sent.filter(
    (f) => f.room === room
      && f.payload[0] === MESSAGE_SYNC
      && f.payload[1] === syncProtocol.messageYjsSyncStep1,
  ).length;
}

/** A real SyncStep2, encoded as the server encodes one: an answer to SOME question. */
function step2Frame(): Uint8Array {
  const enc = encoding.createEncoder();
  encoding.writeVarUint(enc, MESSAGE_SYNC);
  syncProtocol.writeSyncStep2(enc, new Y.Doc());
  return encoding.toUint8Array(enc);
}

function tick(ms = 0): Promise<void> {
  return new Promise<void>((resolve) => { setTimeout(resolve, ms); });
}

/** Attach a settled-flag to a promise so "has not resolved yet" is assertable. */
function watch(promise: Promise<boolean>): { done: boolean; value: boolean | null } {
  const state: { done: boolean; value: boolean | null } = { done: false, value: null };
  void promise.then((value) => { state.done = true; state.value = value; });
  return state;
}

test('a room handed a subscription takes NONE of its own', () => {
  // ⚠ Two claims, and the first is structural: `MuxLink.subscribe` throws on a
  // duplicate room, so a room that subscribed here would not have been constructed
  // at all and this test dies at its own fixture. The count is the second: the
  // link's map holds the owner's one entry, written once for the room's whole life,
  // so `MuxLink`'s `handler === undefined` drop is unreachable for it.
  const mux = new FakeMux();
  const owner = externalPeer(mux);
  try {
    assert.equal(owner.link.roomCount, 1, 'the room subscribed alongside its owner');
    assert.equal(owner.link.connected, true);
  } finally {
    owner.destroy();
  }
});

test('a room handed a subscription writes NO leave when it is destroyed', () => {
  // ⚠ The property the mode exists for. `unsubscribe()` tells the SERVER to stop
  // relaying, and a room being evicted back to its owner is still a room this
  // client wants every frame for. Leaving here would make eviction a wire event,
  // and the frames between the leave and the next subscribe would be gone with
  // nothing counting them. Default mode still leaves exactly once — the case above
  // pins that, and the pair is the discriminator.
  const mux = new FakeMux();
  const owner = externalPeer(mux);
  try {
    owner.room.onLinkOpen();
    const socket = owner.socket();
    const before = socket.sent.length;

    owner.room.destroy();

    assert.equal(socket.sent.length, before, 'destroy put a goodbye on the wire');
    assert.equal(owner.link.roomCount, 1, 'destroy dropped the owner\'s subscription');
    assert.equal(
      owner.sub.send(new Uint8Array([MESSAGE_AWARENESS])), true,
      'the owner\'s subscription stopped carrying when the tier over it went',
    );
  } finally {
    owner.destroy();
  }
});

test('a room handed a subscription handshakes when the OWNER says so, and not before', () => {
  const mux = new FakeMux();
  const owner = externalPeer(mux);
  try {
    assert.equal(owner.seen.opens, 1, 'the link never told the owner it was up');
    const socket = owner.socket();
    assert.equal(socket.sent.length, 0, 'the room handshook without being asked');
    assert.equal(owner.room.synced, false, 'a room that asked nothing reported a sync');

    owner.room.onLinkOpen();

    assert.equal(
      step1sFor(socket, 'n_x'), 1,
      'the owner asked for one handshake and got a different number',
    );
    assert.equal(owner.room.synced, true, 'the server answered and the room did not notice');
  } finally {
    owner.destroy();
  }
});

test('a room hydrating onto a wire that is already asking writes no second question (I17)', () => {
  // ⚠ THE SEAM. Two SyncStep1s on one wire are indistinguishable coming back:
  // `ProviderAck` identifies an answer positionally. The outstanding question is
  // the same question — same state vector, same ordered socket — so its answer is a
  // valid answer for this document, and asking again buys nothing while costing the
  // ack any way of telling the two replies apart.
  const mux = new FakeMux();
  const owner = externalPeer(mux);
  try {
    owner.seen.outstanding = 1;                  // the owner's own cold handshake
    const socket = owner.socket();

    owner.room.onLinkOpen();

    assert.equal(
      step1sFor(socket, 'n_x'), 0,
      'a second question went onto a wire that was already carrying one',
    );
    // Presence is not a question and is not gated: skipping it would make this
    // client invisible to every peer for the life of the connection (I27's half).
    assert.equal(
      socket.sent.filter((f) => f.payload[0] === MESSAGE_AWARENESS).length, 1,
      'the room went silent about its own cursor',
    );
    // And the room still ANSWERS: the server asks its own SyncStep1 the first time
    // this socket names the room, and a room that stopped replying to that would
    // never upload a byte. The gate is on questions, not on the protocol.
    assert.equal(
      socket.sent.filter(
        (f) => f.payload[0] === MESSAGE_SYNC
          && f.payload[1] === syncProtocol.messageYjsSyncStep2,
      ).length, 1,
      'the room stopped answering the server as well as stopping asking',
    );
  } finally {
    owner.destroy();
  }
});

test('a flush on a room that hydrated mid-question waits for its OWN answer (I17)', async () => {
  // ⚠ THE FAILURE THIS UNIT EXISTS TO MAKE UNREPRESENTABLE, driven end to end.
  // Two questions are on the wire that this room did not ask — the owner's cold
  // handshake, and a timed-out flush's SyncStep1 that will still be answered — and
  // the flush's own question is PARKED, so the server has not read the edit yet.
  // Seeded with one, the second stale reply meets the target and the publish is
  // recorded as confirmed: `s` is set on the node and nothing offers it again.
  // `ProviderAck`'s header calls that permanent content loss rather than a retry.
  const mux = new FakeMux();
  const owner = externalPeer(mux);
  try {
    owner.seen.outstanding = 2;
    owner.room.onLinkOpen();
    owner.doc.getText('content').insert(0, 'bytes the server has not answered for');
    assert.equal(mux.text('n_x'), 'bytes the server has not answered for');

    mux.hold('n_x');                             // the flush's question, still in flight
    const flush = owner.room.flush(2_000);
    const state = watch(flush);
    await tick();
    assert.ok(mux.parkedCount('n_x') > 0, 'nothing was parked, so nothing is unproved');

    owner.room.onPayload(step2Frame());
    await tick();
    assert.equal(state.done, false, 'a reply owed to the owner confirmed this flush');

    owner.room.onPayload(step2Frame());
    await tick();
    assert.equal(state.done, false, 'the second reply owed to the owner confirmed this flush');

    mux.release('n_x');                          // and now the server answers OURS
    assert.equal(await flush, true, 'the flush\'s own answer did not confirm it');
  } finally {
    owner.destroy();
  }
});

test('a room handed a subscription is an ordinary room: it converges, unsyncs, comes back', () => {
  const mux = new FakeMux();
  const owner = externalPeer(mux);
  const other = peer(mux, 'n_x');
  try {
    owner.room.onLinkOpen();
    assert.equal(owner.room.synced, true);

    other.doc.getText('content').insert(0, 'from the peer');
    assert.equal(owner.text(), 'from the peer', 'the owner never routed the frame');
    owner.doc.getText('content').insert(owner.text().length, ' + and back');
    assert.equal(other.text(), 'from the peer + and back', 'the room could not write');

    mux.dropSockets();
    assert.equal(owner.seen.closes, 1, 'the owner was never told the link went');
    assert.equal(owner.room.synced, false, 'a dead link left the room claiming to be synced');

    owner.reconnect();
    assert.equal(owner.link.connected, true, 'the ladder never brought the link back');
    assert.equal(owner.seen.opens, 2, 'the owner was never told it was back');
    assert.equal(
      owner.room.synced, false,
      'the room re-handshook on its own, before the owner had hydrated anything',
    );

    owner.room.onLinkOpen();
    assert.equal(owner.room.synced, true, 'the room never re-synced when it was asked to (I24)');
    assert.equal(owner.text(), 'from the peer + and back');
  } finally {
    other.destroy();
    owner.destroy();
  }
});
