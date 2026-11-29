// src/sync/MuxLink.test.ts
//
// The link, without a document in sight.
//
// `MuxLink` is deliberately ignorant of Yjs, so everything here is about the four
// promises the transport itself makes:
//
//   1. the frame is `varString(room) + varUint8Array(payload)` and nothing else;
//   2. a room's frames reach that room's handler and no other;
//   3. reconnect is one backoff loop with jitter, not one per room;
//   4. a server that does not speak the protocol is detected, and the link then
//      stops rather than retrying something that will never work.
//
// For the fourth: a server that predates the mux accepts `/_mux`, answers with a
// raw y-websocket SyncStep1, and then ignores every frame forever. So detection
// cannot be "the socket refused" and cannot be a timeout in the common case; the
// tests below pin both halves of what it actually is.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as encoding from 'lib0/encoding';

import { FakeMux } from './fakes.ts';
import {
  MUX_DOC_ID, MuxLink, decodeMuxFrame, encodeMuxFrame,
  type MuxLinkConfig, type MuxRouteEvidence, type MuxSocket, type MuxUnsupportedReason,
} from './MuxLink.ts';
import {
  MUX_DIAL_PATIENCE, MUX_MAX_FRAME_BYTES, MUX_RECONNECT_BACKOFF_MS, MUX_RECONNECT_JITTER,
  TREE_SYNC_TIMEOUT_MS,
} from '../tree/constants.ts';
import { MAX_FRAME_BYTES as SERVER_MAX_FRAME_BYTES } from '../../server/mux.js';

// ---------------------------------------------------------------- fixtures

const KEY = 'sk_test';
const WORKSPACE = 'ws-1';

function bytes(...values: number[]): Uint8Array {
  return Uint8Array.from(values);
}

/**
 * A link over a `FakeMux`, plus a hand-driven clock so a backoff assertion is
 * about the ladder rather than about how long a test was willing to sleep.
 */
function makeLink(over: Partial<MuxLinkConfig> = {}): {
  link: MuxLink;
  mux: FakeMux;
  timers: Array<{ fn: () => void; ms: number }>;
  fire: () => void;
} {
  const mux = new FakeMux();
  const timers: Array<{ fn: () => void; ms: number }> = [];
  const link = new MuxLink({
    serverUrl: 'ws://host:1234',
    serverKey: KEY,
    workspaceId: WORKSPACE,
    openSocket: mux.openSocket,
    random: () => 0.5,                                   // no jitter unless asked
    // Off by default so `timers` is the backoff ladder and nothing else. The
    // liveness tests below build their own link and turn the one they are about
    // back on.
    idleTimeoutMs: 0,
    connectTimeoutMs: 0,
    setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length - 1; },
    clearTimer: (handle) => { delete timers[handle as number]; },
    ...over,
  });
  const fire = (): void => {
    const due = timers.splice(0).filter((t) => t !== undefined);
    for (const timer of due) timer.fn();
  };
  return { link, mux, timers, fire };
}

/** Collect everything delivered to one room. */
function collector(): { payloads: Uint8Array[]; opens: number; closes: number } & {
  onOpen(): void; onPayload(p: Uint8Array): void; onClose(): void;
} {
  const state = {
    payloads: [] as Uint8Array[],
    opens: 0,
    closes: 0,
    onOpen(): void { state.opens += 1; },
    onPayload(p: Uint8Array): void { state.payloads.push(p); },
    onClose(): void { state.closes += 1; },
  };
  return state;
}

// ---------------------------------------------------------------- the codec

test('the frame is the server\'s frame — round trip, and the room is not in the payload', () => {
  const payload = bytes(0, 1, 2, 3, 250);
  const frame = encodeMuxFrame('n_AbCdEf', payload);
  const decoded = decodeMuxFrame(frame);
  assert.notEqual(decoded, null);
  assert.equal(decoded?.room, 'n_AbCdEf');
  assert.deepEqual([...(decoded?.payload ?? [])], [...payload]);
});

test('an empty payload survives the round trip — a room with nothing to say', () => {
  const decoded = decodeMuxFrame(encodeMuxFrame('_tree', new Uint8Array(0)));
  assert.equal(decoded?.room, '_tree');
  assert.equal(decoded?.payload.byteLength, 0);
});

test('a frame with bytes after the payload is REFUSED, which is half the detector', () => {
  // These are the bytes a server that predates the mux writes on connect: a raw
  // y-websocket SyncStep1 for an empty document. Read as a frame it is a
  // zero-length room name, a zero-length payload — and two bytes left over. A
  // decoder that ignored the tail would hand the link a frame for a room called
  // "" and the legacy detector would have nothing to fire on.
  const legacyFirstMessage = bytes(0x00, 0x00, 0x01, 0x00);
  assert.equal(decodeMuxFrame(legacyFirstMessage), null);

  // And it is the tail that is refused, not the shape: the same prefix alone
  // decodes fine.
  assert.notEqual(decodeMuxFrame(bytes(0x00, 0x00)), null);
});

test('a truncated frame decodes to null rather than throwing', () => {
  const frame = encodeMuxFrame('_tree', bytes(1, 2, 3, 4, 5));
  assert.equal(decodeMuxFrame(frame.slice(0, frame.byteLength - 2)), null);
  assert.equal(decodeMuxFrame(new Uint8Array(0)), null);
});

// ---------------------------------------------------------------- the URL

test('the link dials /_mux with the same auth the per-room route takes', () => {
  const { link } = makeLink();
  assert.equal(link.url, `ws://host:1234/${MUX_DOC_ID}?t=${KEY}&w=${WORKSPACE}`);
});

test('a trailing slash on the server url does not become a double slash', () => {
  const { link } = makeLink({ serverUrl: 'ws://host:1234//' });
  assert.equal(link.url, `ws://host:1234/${MUX_DOC_ID}?t=${KEY}&w=${WORKSPACE}`);
});

test('a key or workspace with url-hostile characters is encoded, not interpolated', () => {
  const { link } = makeLink({ serverKey: 'a&b=c', workspaceId: 'w s' });
  assert.equal(link.url, `ws://host:1234/${MUX_DOC_ID}?t=a%26b%3Dc&w=w%20s`);
});

// ---------------------------------------------------------------- delivery

test('one socket carries several rooms, and each frame reaches exactly one handler', () => {
  const { link, mux } = makeLink();
  const tree = collector();
  const noteA = collector();
  const noteB = collector();
  link.subscribe('_tree', tree);
  link.subscribe('n_a', noteA);
  link.subscribe('n_b', noteB);
  link.connect();

  assert.equal(mux.sockets.length, 1, 'three rooms opened more than one socket');
  assert.equal(link.roomCount, 3);

  const socket = mux.sockets[0];
  socket.push('n_a', bytes(9, 9));
  assert.equal(tree.payloads.length, 0, '_tree was delivered a frame addressed to n_a');
  assert.equal(noteB.payloads.length, 0, 'n_b was delivered a frame addressed to n_a');
  assert.deepEqual([...noteA.payloads[0]], [9, 9]);
});

test('a room that was cut goes quiet while the others keep flowing — per-room partition', () => {
  // Asserted on `FakeMux` itself before anything is built on top of it: a fake
  // that cannot express a partition hides every defect that needs one to show.
  const { link, mux } = makeLink();
  const cut = collector();
  const live = collector();
  link.subscribe('n_cut', cut);
  link.subscribe('n_live', live);
  link.connect();
  const socket = mux.sockets[0];

  mux.cut('n_cut');
  socket.push('n_cut', bytes(1));
  socket.push('n_live', bytes(2));
  assert.equal(cut.payloads.length, 0, 'the cut room still received a frame');
  assert.equal(live.payloads.length, 1, 'cutting one room silenced another');
  assert.equal(link.connected, true, 'cutting a room took the socket down');

  mux.heal('n_cut');
  socket.push('n_cut', bytes(3));
  assert.deepEqual([...cut.payloads[0]], [3], 'healing did not restore the room');
});

test('a cut room stops SENDING too, so a partition is not one-directional', () => {
  const { link, mux } = makeLink();
  link.subscribe('n_cut', collector());
  link.connect();
  mux.cut('n_cut');

  assert.equal(link.send('n_cut', bytes(7)), true, 'the link should still write the frame');
  const socket = mux.sockets[0];
  assert.equal(socket.sent.length, 1, 'the frame never reached the wire at all');
  // It reached the wire and the server dropped it: the room was never opened.
  assert.equal(socket.hasRoom('n_cut'), false, 'a cut room was opened on the server');
});

test('an unsubscribed room stops being delivered to, and a later frame is harmless', () => {
  const { link, mux } = makeLink();
  const room = collector();
  const subscription = link.subscribe('n_a', room);
  link.connect();
  const socket = mux.sockets[0];

  subscription.unsubscribe();
  assert.equal(link.roomCount, 0);
  socket.push('n_a', bytes(1));
  assert.equal(room.payloads.length, 0, 'an unsubscribed room was still delivered to');
  // And it did not read as an old server. A straggler for a room we dropped is
  // an ordinary in-flight frame; treating it as evidence would make every
  // unsubscribe a race that can tear the whole topology down.
  assert.equal(link.unsupportedReason, null);
});

test('sending on an unsubscribed handle is refused, and does not resurrect the room', () => {
  const { link, mux } = makeLink();
  const subscription = link.subscribe('n_a', collector());
  link.connect();
  subscription.unsubscribe();

  // One frame went, and it is the leave — the only thing an unsubscribe puts on
  // the wire. Everything after it is refused.
  assert.deepEqual(
    mux.sockets[0].sent.map((f) => ({ room: f.room, len: f.payload.byteLength })),
    [{ room: 'n_a', len: 0 }],
    'an unsubscribe wrote something other than exactly one leave',
  );
  assert.equal(link.stats.leavesSent, 1);

  assert.equal(subscription.send(bytes(1)), false);
  assert.equal(mux.sockets[0].sent.length, 1, 'a released handle wrote after the leave');
});

test('a second unsubscribe leaves the room once, and a room re-taken since is not left by the old handle', () => {
  // Both halves of the guard around the leave. Idempotence, because every
  // borrower in this codebase releases in a `finally` and several reach it twice;
  // and ownership, because a leave written by a stale handle would close the room
  // the current subscriber is using.
  const { link, mux } = makeLink();
  const first = link.subscribe('n_a', collector());
  link.connect();
  first.unsubscribe();
  first.unsubscribe();
  assert.equal(link.stats.leavesSent, 1, 'a second unsubscribe left the room again');

  const second = link.subscribe('n_a', collector());
  first.unsubscribe();
  assert.equal(link.stats.leavesSent, 1, 'a stale handle left a room it no longer holds');
  assert.equal(link.roomCount, 1, 'a stale handle unsubscribed the current holder');
  second.unsubscribe();
  assert.equal(link.stats.leavesSent, 2);
  assert.equal(mux.sockets[0].sent.filter((f) => f.payload.byteLength === 0).length, 2);
});

test('a room released while the link is DOWN sends no leave, and counts none', () => {
  // The server closed every room on that socket when it died, so there is
  // nothing left to leave — and going through `send` anyway would tick
  // `droppedOutbound`, turning "a write was lost" into a counter that fires on
  // every ordinary teardown.
  const { link, mux } = makeLink();
  const subscription = link.subscribe('n_a', collector());
  link.connect();
  const socket = mux.sockets[0];
  const before = link.stats.droppedOutbound;
  socket.serverClose();

  subscription.unsubscribe();
  assert.equal(link.stats.leavesSent, 0, 'a leave was written onto a socket that is gone');
  assert.equal(link.stats.droppedOutbound, before,
    'an ordinary teardown was counted as a lost write');
  assert.equal(link.roomCount, 0);
});

test('subscribing the same room twice on one link is a programming error, not a silent overwrite', () => {
  const { link } = makeLink();
  link.subscribe('n_a', collector());
  assert.throws(() => link.subscribe('n_a', collector()), /already subscribed/);
});

test('a room subscribed onto an already-open link handshakes at once, not on the next connect', () => {
  const { link } = makeLink();
  link.connect();
  const late = collector();
  link.subscribe('n_late', late);
  assert.equal(late.opens, 1, 'a room joining a live link was never told to handshake');
});

test('a handler that throws does not take the socket or the other rooms with it', () => {
  const { link, mux } = makeLink();
  const good = collector();
  link.subscribe('n_bad', {
    onPayload: () => { throw new Error('boom'); },
  });
  link.subscribe('n_good', good);
  link.connect();
  const socket = mux.sockets[0];

  socket.push('n_bad', bytes(1));
  socket.push('n_good', bytes(2));
  assert.equal(link.connected, true, 'one room\'s throw dropped the shared socket');
  assert.equal(good.payloads.length, 1, 'one room\'s throw silenced another');
});

// ------------------------------------------------------- the two silent sinks

test('a straggler for a room this link let go is COUNTED, and is still not evidence', () => {
  // The first of the two sinks. For a subscribed room it is meant to be
  // unreachable: the link's map entry is written once at subscribe and deleted
  // once at tombstone, and a hydrate/evict switchover never touches it. The
  // counter is what tells "the subscription survived the switch" apart from "it
  // was rebuilt and happened to work".
  const { link, mux } = makeLink();
  const room = collector();
  const subscription = link.subscribe('n_a', room);
  link.connect();
  const socket = mux.sockets[0];
  subscription.unsubscribe();

  const droppedBefore = link.stats.droppedInbound;
  socket.push('n_a', bytes(1));
  socket.push('n_a', bytes(2));

  assert.equal(room.payloads.length, 0, 'a released room was still delivered to');
  assert.equal(link.stats.droppedNoHandler, 2, 'the sink still leaves no trace');
  // And the half that matters. `droppedInbound` is the one number the verdict
  // reads, and a frame for a room we ourselves subscribed proves the peer speaks
  // this protocol — the opposite of evidence against it. Folding the two together
  // would make every ordinary unsubscribe a race that can condemn the transport.
  assert.equal(link.stats.droppedInbound, droppedBefore,
    'a straggler for a room we left was counted as evidence about the peer');
  assert.equal(link.unsupportedReason, null);
  assert.equal(link.connected, true);
});

test('a handler that throws is COUNTED once per frame, and the count is not evidence either', () => {
  // The second sink. The swallow is the containment promise; the count is what
  // keeps a hydrate that throws from losing a frame with no number moving
  // anywhere.
  const { link, mux } = makeLink();
  const good = collector();
  link.subscribe('n_bad', { onPayload: () => { throw new Error('boom'); } });
  link.subscribe('n_good', good);
  link.connect();
  const socket = mux.sockets[0];

  const droppedBefore = link.stats.droppedInbound;
  socket.push('n_bad', bytes(1));
  socket.push('n_bad', bytes(2));
  socket.push('n_good', bytes(3));

  assert.equal(link.stats.handlerThrew, 2, 'a swallowed throw left no trace');
  assert.equal(good.payloads.length, 1, 'one room\'s throw silenced another');
  assert.equal(link.stats.droppedNoHandler, 0,
    'a throw was counted as a frame with no handler');
  assert.equal(link.stats.droppedInbound, droppedBefore,
    'this client\'s own throw was counted as evidence about the peer');
  assert.equal(link.unsupportedReason, null, 'our own bug condemned the server');
  assert.equal(link.connected, true);
});

test('neither sink can reach a verdict, however many times it fires', () => {
  // `noteLegacyEvidence` has exactly two inputs —
  // a message that is not a frame, and a frame for a room nothing ever asked for.
  // These two counters are neither, and a hundred of each may not add up to one.
  const { link, mux } = makeLink();
  const subscription = link.subscribe('n_a', collector());
  link.subscribe('n_bad', { onPayload: () => { throw new Error('boom'); } });
  link.connect();
  const socket = mux.sockets[0];
  subscription.unsubscribe();

  for (let i = 0; i < 100; i++) {
    socket.push('n_a', bytes(1));
    socket.push('n_bad', bytes(1));
  }

  assert.equal(link.stats.droppedNoHandler, 100);
  assert.equal(link.stats.handlerThrew, 100);
  assert.equal(link.stats.droppedInbound, 0);
  assert.equal(link.unsupportedReason, null, 'a verdict was reached from our own counters');
  assert.equal(link.connected, true);
});

// ---------------------------------------------------------------- reconnect

test('reconnect is ONE ladder for the link, walked once however many rooms are on it', () => {
  const { link, mux, timers } = makeLink();
  for (let i = 0; i < 5; i++) link.subscribe(`n_${i}`, collector());
  link.connect();

  mux.dropSockets();
  assert.equal(timers.filter((t) => t !== undefined).length, 1,
    'five rooms armed more than one retry');
  assert.equal(timers[0].ms, MUX_RECONNECT_BACKOFF_MS[0]);
});

test('the ladder climbs on each failed attempt and resets when a socket opens', () => {
  const { link, mux, timers, fire } = makeLink();
  link.subscribe('_tree', collector());
  link.connect();

  // Every attempt from here fails to dial at all, which is what makes the rungs
  // observable: a dial that succeeds resets the ladder, so a fake that always
  // connects would report rung one forever and pin nothing.
  mux.refuseConnect = true;
  mux.dropSockets();

  const rungs: number[] = [];
  for (let i = 0; i < 6; i++) {
    const armed = timers.filter((t) => t !== undefined);
    rungs.push(armed[armed.length - 1].ms);
    fire();
  }
  const top = MUX_RECONNECT_BACKOFF_MS[MUX_RECONNECT_BACKOFF_MS.length - 1];
  assert.deepEqual(rungs, [...MUX_RECONNECT_BACKOFF_MS, top, top],
    'the ladder did not climb, or did not saturate at the top rung');
  // And the top rung is a number a person waits out: a rung that outlasted
  // `TREE_SYNC_TIMEOUT_MS` would let an ordinary outage ending inside it put the
  // plugin into read-only against a server that is up.
  assert.ok(top + top * MUX_RECONNECT_JITTER < TREE_SYNC_TIMEOUT_MS,
    `the worst-case rung ${top}ms +jitter outlasts the tree's own deadline`);

  // A socket that opened resets it: the next failure is back on rung one.
  mux.refuseConnect = false;
  fire();
  assert.equal(link.connected, true, 'the link never came back');
  mux.dropSockets();
  const armed = timers.filter((t) => t !== undefined);
  assert.equal(armed[armed.length - 1].ms, MUX_RECONNECT_BACKOFF_MS[0]);
});

test('the ladder is jittered, both directions, around the rung', () => {
  const roll = [0, 1, 0.5];
  let i = 0;
  const { link, mux, timers, fire } = makeLink({ random: () => roll[i++ % roll.length] });
  link.subscribe('_tree', collector());
  link.connect();
  mux.refuseConnect = true;
  mux.dropSockets();

  const delays: number[] = [];
  for (let n = 0; n < 3; n++) {
    const armed = timers.filter((t) => t !== undefined);
    delays.push(armed[armed.length - 1].ms);
    fire();
  }
  // rung 1 at -25%, rung 2 at +25%, rung 3 at the centre.
  const [r1, r2, r3] = MUX_RECONNECT_BACKOFF_MS;
  assert.deepEqual(delays, [
    Math.round(r1 * (1 - MUX_RECONNECT_JITTER)),
    Math.round(r2 * (1 + MUX_RECONNECT_JITTER)),
    r3,
  ]);
});

test('every subscribed room re-handshakes on reconnect, and only once per connect (I24)', () => {
  const { link, mux, fire } = makeLink();
  const a = collector();
  const b = collector();
  link.subscribe('n_a', a);
  link.subscribe('n_b', b);
  link.connect();
  assert.deepEqual([a.opens, b.opens], [1, 1]);

  mux.dropSockets();
  assert.deepEqual([a.closes, b.closes], [1, 1], 'a room was not told the link went away');
  fire();
  assert.deepEqual([a.opens, b.opens], [2, 2], 'a room did not re-handshake after reconnect');
  assert.equal(mux.sockets.length, 2, 'reconnect opened more than one socket');
});

test('a factory that refuses to dial is one failed attempt, not a spin', () => {
  const { link, mux, timers } = makeLink();
  mux.refuseConnect = true;
  link.subscribe('_tree', collector());
  link.connect();
  assert.equal(mux.sockets.length, 0);
  assert.equal(timers.filter((t) => t !== undefined).length, 1, 'a refused dial armed no retry');
});

test('connect() while the ladder is waiting does not jump the queue', () => {
  // `Bootstrap.connectTree` calls `connect()` on every attempt, and
  // `onReconnect` reaches it too. If each call dialled immediately, a client
  // whose server is down would hammer it once per bootstrap attempt and the
  // ladder would be decoration.
  const { link, mux, timers } = makeLink();
  link.subscribe('_tree', collector());
  link.connect();
  mux.dropSockets();
  assert.equal(timers.filter((t) => t !== undefined).length, 1, 'no retry was armed');
  const dialled = mux.sockets.length;

  link.connect();
  link.connect();
  assert.equal(mux.sockets.length, dialled, 'connect() dialled while the ladder was waiting');
  assert.equal(
    timers.filter((t) => t !== undefined).length, 1,
    'connect() armed a second rung beside the one already waiting',
  );
});

test('disconnect stops the ladder, and connect starts it again', () => {
  const { link, mux, timers } = makeLink();
  link.subscribe('_tree', collector());
  link.connect();
  link.disconnect();
  assert.equal(link.connected, false);
  assert.equal(timers.filter((t) => t !== undefined).length, 0, 'a deliberate disconnect retried');

  link.connect();
  assert.equal(mux.sockets.length, 2);
  assert.equal(link.connected, true);
});

// ---------------------------------------------------------------- legacy detection

/** A link over an old-server fake. Deferred open, so the greeting has somewhere to land. */
function makeLegacyLink(): {
  link: MuxLink; mux: FakeMux; reasons: MuxUnsupportedReason[];
  timers: Array<{ fn: () => void; ms: number }>;
} {
  const mux = new FakeMux({ legacy: true });
  const timers: Array<{ fn: () => void; ms: number }> = [];
  const link = new MuxLink({
    serverUrl: 'ws://host:1234',
    serverKey: KEY,
    workspaceId: WORKSPACE,
    openSocket: mux.openSocket,
    setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length - 1; },
    clearTimer: (handle) => { delete timers[handle as number]; },
  });
  const reasons: MuxUnsupportedReason[] = [];
  link.onUnsupported((reason) => reasons.push(reason));
  return { link, mux, reasons, timers };
}

test('a pre-P3 server is detected from its FIRST message, in one round trip', async () => {
  const { link, reasons } = makeLegacyLink();
  link.subscribe('_tree', collector());
  link.connect();
  await Promise.resolve();

  assert.deepEqual(reasons, ['not-a-frame'],
    'the raw SyncStep1 a pre-P3 server sends on connect was not recognised');
  assert.equal(link.connected, false, 'the link stayed on a server that cannot serve it');
  assert.equal(link.unsupportedReason, 'not-a-frame');
});

test('the old server ACCEPTED the socket — detection cannot be "the dial failed"', async () => {
  const { link, mux } = makeLegacyLink();
  link.subscribe('_tree', collector());
  link.connect();
  // The socket really did open: `_mux` matches an older server's own `DOC_RE`,
  // so the upgrade is authorised and the socket is served as an ordinary room
  // called `_mux`.
  assert.equal(mux.sockets.length, 1);
  await Promise.resolve();
  assert.equal(link.unsupportedReason, 'not-a-frame');
});

test('a detected legacy server stops the ladder: there is nothing to retry into', async () => {
  const { link, mux, timers } = makeLegacyLink();
  link.subscribe('_tree', collector());
  link.connect();
  await Promise.resolve();

  assert.equal(timers.filter((t) => t !== undefined).length, 0,
    'the link kept retrying a server that will never answer');
  link.connect();
  assert.equal(mux.sockets.length, 1, 'connect() re-dialled a server already known to be old');
});

test('a peer that took our frames and said nothing is RETRIED, never condemned', () => {
  // No verdict is reached from the absence of an answer: a current server behind
  // a proxy holding its first frame looks exactly like this, and a verdict would
  // tell the user their server is older than their plugin.
  //
  // What silence is worth is a retry, and the retry is the liveness watchdog: at
  // the idle timeout the socket is closed and the ladder dials again, for as long
  // as the link is wanted.
  const clock = { t: 0 };
  const timers: Array<{ fn: () => void; ms: number } | undefined> = [];
  const reasons: MuxUnsupportedReason[] = [];
  const opened: MuxSocket[] = [];
  const link = new MuxLink({
    serverUrl: 'ws://host:1234',
    serverKey: KEY,
    workspaceId: WORKSPACE,
    openSocket: () => {
      // A socket that says nothing but whose close is a real close: the
      // watchdog's own synthesised close is pinned by its own test below.
      const socket = { ...silentSocket() };
      socket.close = (): void => { socket.readyState = 3; socket.onclose?.({}); };
      opened.push(socket);
      return socket;
    },
    connectTimeoutMs: 0,
    idleTimeoutMs: 30_000,
    random: () => 0.5,
    now: () => clock.t,
    setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length - 1; },
    clearTimer: (handle) => { timers[handle as number] = undefined; },
  });
  link.onUnsupported((reason) => reasons.push(reason));
  // The room writes on handshake, exactly as `MuxRoom` does.
  link.subscribe('_tree', {
    onOpen: () => { link.send('_tree', bytes(0, 0)); },
    onPayload: () => undefined,
  });
  link.connect();
  assert.equal(link.stats.socketsOpened, 1);

  // A full idle timeout of nothing at all, polled the way the watchdog polls.
  for (let i = 0; i < 11; i += 1) {
    clock.t += 3_000;
    for (const timer of timers.splice(0).filter((t) => t !== undefined)) timer.fn();
  }

  assert.deepEqual(reasons, [], 'silence condemned the route');
  assert.equal(link.unsupportedReason, null, 'a peer that said nothing was demoted');
  assert.equal(link.stats.idleClosures, 1, 'the silent socket was never closed');
  assert.equal(link.stats.socketsOpened, 2, 'the link did not dial again after the close');
});

test('a socket closed for saying nothing REPORTS it — retrying in silence is not enough', () => {
  // A closure here is not evidence about the peer, but it is a reason to go and
  // ask whether the server answers anywhere else, which is the question only the
  // bridge can put. Without the report, a path that upgrades `/_mux` and drops
  // every server frame retries for ever and never gives a user a sentence to act
  // on.
  const clock = { t: 0 };
  const timers: Array<{ fn: () => void; ms: number } | undefined> = [];
  const seen: string[] = [];
  const link = new MuxLink({
    serverUrl: 'ws://host:1234',
    serverKey: KEY,
    workspaceId: WORKSPACE,
    openSocket: () => {
      const socket = { ...silentSocket() };
      socket.close = (): void => { socket.readyState = 3; socket.onclose?.({}); };
      return socket;
    },
    connectTimeoutMs: 0,
    idleTimeoutMs: 30_000,
    random: () => 0.5,
    now: () => clock.t,
    setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length - 1; },
    clearTimer: (handle) => { timers[handle as number] = undefined; },
  });
  link.onUnreachable((evidence) => seen.push(evidence));
  link.subscribe('_tree', {
    onOpen: () => { link.send('_tree', bytes(0, 0)); },
    onPayload: () => undefined,
  });
  link.connect();
  for (let i = 0; i < 11; i += 1) {
    clock.t += 3_000;
    for (const timer of timers.splice(0).filter((t) => t !== undefined)) timer.fn();
  }

  assert.equal(link.stats.idleClosures, 1, 'the deaf socket was never closed');
  assert.deepEqual(seen, ['unanswered'],
    `a deaf socket on a route that never served reported ${JSON.stringify(seen)}`);
  // And it is still not a verdict.
  assert.equal(link.unsupportedReason, null, 'a silence condemned the route');
  assert.equal(link.routeRefused, false, 'a silence was counted as a refusal');
});

test('a deaf socket on a route that HAS served says nothing at all', () => {
  // The gate is the same one the dial reports have: a route that has worked is
  // never reported, because an outage, a slept radio and a proxy restart all look
  // exactly like this and the only honest answer to them is the ladder.
  const clock = { t: 0 };
  const timers: Array<{ fn: () => void; ms: number } | undefined> = [];
  const seen: string[] = [];
  const sockets: MuxSocket[] = [];
  const link = new MuxLink({
    serverUrl: 'ws://host:1234',
    serverKey: KEY,
    workspaceId: WORKSPACE,
    openSocket: () => {
      const socket = { ...silentSocket() };
      socket.close = (): void => { socket.readyState = 3; socket.onclose?.({}); };
      sockets.push(socket);
      return socket;
    },
    connectTimeoutMs: 0,
    idleTimeoutMs: 30_000,
    random: () => 0.5,
    now: () => clock.t,
    setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length - 1; },
    clearTimer: (handle) => { timers[handle as number] = undefined; },
  });
  link.onUnreachable((evidence) => seen.push(evidence));
  link.subscribe('_tree', {
    onOpen: () => { link.send('_tree', bytes(0, 0)); },
    onPayload: () => undefined,
  });
  link.connect();
  sockets[0]?.onmessage?.({ data: encodeMuxFrame('_tree', bytes(0, 0)) });
  assert.equal(link.everServed, true, 'the route never answered in the first place');

  for (let i = 0; i < 11; i += 1) {
    clock.t += 3_000;
    for (const timer of timers.splice(0).filter((t) => t !== undefined)) timer.fn();
  }
  assert.ok(link.stats.idleClosures >= 1, 'the dead socket was never closed');
  assert.deepEqual(seen, [], 'a route that had served this link was reported');
});

test('onServed fires on a FRAME, never on a socket that merely opened', () => {
  // An open socket does not settle whether the route delivers: a proxy can
  // upgrade `/_mux` and drop every frame. A bridge that threw its probe away on
  // `connected` would, on such a path, destroy the probe on every open before it
  // could answer, rebuild it for ever, and never tell the user anything.
  const { link, mux } = makeLink();
  let served = 0;
  link.onServed(() => { served += 1; });
  link.subscribe('_tree', collector());
  link.connect();
  assert.equal(link.connected, true, 'the socket never opened');
  assert.equal(served, 0, 'an open socket was read as a route that had delivered something');

  mux.sockets[0]?.push('_tree', bytes(0, 0));
  assert.equal(served, 1);

  // Once per link, and a late arrival is told rather than left waiting for a
  // transition it has already missed.
  mux.sockets[0]?.push('_tree', bytes(0, 0));
  assert.equal(served, 1, 'a second frame announced the route again');
  let late = 0;
  link.onServed(() => { late += 1; });
  assert.equal(late, 1, 'a handler registered after the fact waits for ever');
});

test('a message that is NOT a frame does not announce the route as served', () => {
  // The same clause that condemns an older server: `onServed` sits on the far side
  // of the decode, so the bytes an old server writes cannot be read as delivery.
  const { link, mux } = makeLink();
  let served = 0;
  link.onServed(() => { served += 1; });
  link.subscribe('_tree', collector());
  link.connect();
  mux.sockets[0]?.onmessage?.({ data: bytes(0x00, 0x00, 0x01, 0x00) });
  assert.equal(served, 0, 'a pre-P3 greeting was counted as the route working');
  assert.equal(link.unsupportedReason, 'not-a-frame');
});

test('the link records what arrived, and nothing it was TOLD about the route', () => {
  // The link may not hold a belief about the route that the bridge stores on it
  // and the status bar reads back (`noteRouteUnserved` and its kin). Such a belief
  // needs retractions, and every retraction needs this link to still be talking —
  // a frame needs a socket, a refused dial needs the path to actively reject, a
  // condemnation needs a verdict — so a path that simply went dark would leave the
  // sentence standing for as long as the session ran.
  //
  // What the link holds is what it can say about itself without inferring
  // anything: counts of messages that actually moved, and a verdict something
  // said. The sentence is composed from those where it is rendered
  // (`src/ui/format.ts`).
  const { link, mux } = makeLink();
  link.subscribe('_tree', {
    ...collector(),
    onOpen: () => { link.send('_tree', bytes(0, 0)); },
  });
  link.connect();

  for (const gone of ['noteRouteUnserved', 'forgetRouteUnserved', 'routeUnserved']) {
    assert.equal(gone in link, false,
      `the link took a conclusion about the route back onto itself: ${gone}`);
  }

  // The counts the sentence is computed from are counts of messages, and they move
  // when a message moves and at no other time.
  assert.ok(link.stats.framesOut > 0, 'the room never asked the route for anything');
  const before = link.stats.framesIn;
  mux.sockets[0]?.push('_tree', bytes(0, 0));
  assert.equal(link.stats.framesIn, before + 1, 'a frame that arrived was not counted as one');
  assert.equal(link.everServed, true);
  link.destroy();
});

test('a link that asked NOTHING is not owed an answer either — no timer condemns it', () => {
  const clock = { t: 0 };
  const timers: Array<{ fn: () => void; ms: number } | undefined> = [];
  const reasons: MuxUnsupportedReason[] = [];
  const link = new MuxLink({
    serverUrl: 'ws://host:1234',
    serverKey: KEY,
    workspaceId: WORKSPACE,
    openSocket: () => silentSocket(),
    connectTimeoutMs: 0,
    idleTimeoutMs: 30_000,
    random: () => 0.5,
    now: () => clock.t,
    setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length - 1; },
    clearTimer: (handle) => { timers[handle as number] = undefined; },
  });
  link.onUnsupported((reason) => reasons.push(reason));
  link.connect();                                    // no rooms: nothing was asked

  for (let i = 0; i < 11; i += 1) {
    clock.t += 3_000;
    for (const timer of timers.splice(0).filter((t) => t !== undefined)) timer.fn();
  }
  assert.deepEqual(reasons, [], 'a link that asked nothing declared the server old');
  assert.equal(link.unsupportedReason, null);
});

test('a route that has served this link is never reported unreachable again', () => {
  // The second half of the same rule. `unreachable` is the bridge's verdict, but
  // the evidence for it is a run of dials that produced no socket — which is
  // exactly what an outage, a slept radio or a proxy restart produces on a route
  // that works. Without this clause a few seconds of `/_mux`-only trouble could
  // permanently demote a session that had already synced over the mux.
  const { link, mux, fire } = makeLink({ unreachableDials: 2 });
  let reports = 0;
  link.onUnreachable(() => { reports += 1; });
  link.subscribe('_tree', collector());
  link.connect();

  // The route answers once. That is the positive fact no later silence undoes.
  mux.sockets[0].push('_tree', bytes(0, 0));
  assert.equal(link.everServed, true, 'a good frame did not record the route as served');

  mux.refuseConnect = true;
  mux.dropSockets();
  for (let i = 0; i < 6; i += 1) fire();               // the ladder's own retries
  assert.ok(link.stats.dialsFailed >= 2, 'the probe did not actually fail any dials');
  assert.equal(reports, 0, 'a route that had served this link was reported unreachable');
  assert.equal(link.unsupportedReason, null);
});

test('a route that has NEVER served is still reported, which is what 80f needs', () => {
  const { link, mux, fire } = makeLink({ unreachableDials: 2 });
  let reports = 0;
  link.onUnreachable(() => { reports += 1; });
  link.subscribe('_tree', collector());
  mux.refuseConnect = true;
  link.connect();
  for (let i = 0; i < 3; i += 1) fire();
  assert.equal(link.everServed, false);
  assert.ok(reports > 0, 'a route that never answered was never reported');
});

test('the dial deadline is a PATIENCE ladder, and it resets on any socket that opens', () => {
  // Nothing is timed: each dial that ran out of time makes the next one longer,
  // exactly as the backoff ladder makes the next wait longer, and one open socket
  // puts it back. A deadline raised from a measurement would outlive the slow
  // start that raised it, and park a later dial that long on a path that had
  // been fast the whole time between.
  const timers: Array<{ fn: () => void; ms: number } | undefined> = [];
  const made: Array<MuxSocket & { fire: (event: 'open' | 'close') => void }> = [];
  const link = new MuxLink({
    serverUrl: 'ws://host:1234',
    serverKey: KEY,
    workspaceId: WORKSPACE,
    idleTimeoutMs: 0,
    connectTimeoutMs: 4_000,
    random: () => 0.5,
    openSocket: () => {
      const socket = { ...silentSocket(), readyState: 0 };
      const handle = Object.assign(socket, {
        fire: (event: 'open' | 'close'): void => {
          if (event === 'open') { socket.readyState = 1; socket.onopen?.({}); }
          else { socket.readyState = 3; socket.onclose?.({}); }
        },
      });
      made.push(handle);
      return handle;
    },
    setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length - 1; },
    clearTimer: (handle) => { timers[handle as number] = undefined; },
  });
  const drain = (): number[] => {
    const due = timers.splice(0).filter((t) => t !== undefined);
    for (const timer of due) timer.fn();
    return due.map((t) => t.ms);
  };

  link.subscribe('_tree', { onPayload: () => undefined });
  link.connect();
  assert.equal(link.dialTimeoutMs, 4_000, 'the first dial did not get the first rung');
  drain();                                             // the deadline elapses
  assert.equal(link.dialTimeoutMs, 8_000, 'the second dial was no more patient than the first');
  drain();                                             // the retry rung fires
  drain();                                             // and the second deadline elapses
  assert.equal(link.dialTimeoutMs, 12_000);

  // And it does not stop there. With a ceiling at the top rung, a path whose
  // upgrade costs more than that rung could never complete a dial: every retry
  // carried the same expired deadline and re-ran the failure for ever. Past the
  // shipped rungs the ladder doubles, which is `probeDialPatience`'s shape for
  // `probeDialPatience`'s reason: a dial that never opened is the absence of
  // evidence.
  const climbed: number[] = [];
  for (let i = 0; i < 4; i += 1) {
    drain();                                           // rung, next dial
    drain();                                           // that deadline elapses
    climbed.push(link.dialTimeoutMs);
  }
  assert.deepEqual(climbed, [24_000, 48_000, 96_000, 192_000],
    'the ladder clamped instead of doubling past its shipped rungs, so a path '
    + `slower than the top rung can never open a socket at all: ${climbed.join(', ')}`);

  // One socket that opens, and the patience is spent — a session that connected
  // never carries a widened deadline into a later outage, however far it climbed.
  drain();                                             // rung, next dial
  const socket = made[made.length - 1];
  assert.equal(made.length, 7, 'the ladder stopped dialling');
  socket?.fire('open');
  assert.equal(link.dialTimeoutMs, 4_000, 'an open socket did not reset the ladder');
});

test('the ladder walks the SHIPPED rungs before it doubles, and doubles from the top one', () => {
  // `dialPatience` can go wrong quietly in two ways: skipping `MUX_DIAL_PATIENCE`
  // and doubling from the first rung (4, 8, 16, 32 — plausible, and wrong at every
  // rung the shipped list names), or doubling from the wrong end. The case above
  // walks the ladder through the machine; this one reads it off the constant, so
  // it follows a change to `MUX_DIAL_PATIENCE` and cannot drift into a number
  // somebody typed.
  const timers: Array<{ fn: () => void; ms: number } | undefined> = [];
  const link = new MuxLink({
    serverUrl: 'ws://host:1234',
    serverKey: KEY,
    workspaceId: WORKSPACE,
    idleTimeoutMs: 0,
    connectTimeoutMs: 4_000,
    random: () => 0.5,
    openSocket: () => hangingSocket(),
    setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length - 1; },
    clearTimer: (handle) => { timers[handle as number] = undefined; },
  });
  const drain = (): void => {
    for (const timer of timers.splice(0).filter((t) => t !== undefined)) timer.fn();
  };

  link.subscribe('_tree', { onPayload: () => undefined });
  link.connect();
  const seen: number[] = [link.dialTimeoutMs];
  for (let i = 0; i < 5; i += 1) { drain(); drain(); seen.push(link.dialTimeoutMs); }

  const top = MUX_DIAL_PATIENCE[MUX_DIAL_PATIENCE.length - 1] ?? 1;
  const expected = [
    ...MUX_DIAL_PATIENCE.map((rung) => 4_000 * rung),
    ...[1, 2, 3].map((n) => 4_000 * top * 2 ** n),
  ].slice(0, seen.length);
  assert.deepEqual(seen, expected,
    `the ladder is not MUX_DIAL_PATIENCE and then a doubling of its top rung: ${seen.join(', ')}`);
  // Every rung is a finite number of milliseconds a timer can actually be armed
  // with — the argument that the doubling is safe rests on nothing else.
  for (const ms of seen) assert.ok(Number.isFinite(ms) && ms > 0, `unusable rung ${ms}`);
  link.destroy();
});

test('a path whose upgrade costs MORE than the top shipped rung still opens, and syncs', () => {
  // The cases above are the mechanism; this is what a person on a tether, a
  // cold-start backend or a captive portal needs: a path slower than the top
  // shipped rung, against a server that is up, still opens a socket.
  //
  // The path is modelled rather than proxied, so the number is exact: a dial
  // opens `PATH` ms after it was made, and the link's own deadline is what decides
  // whether it lives that long. Nothing about the path changes during the run — it
  // is merely slow from the first dial to the last.
  const PATH = 13_000;
  const clock = { t: 0 };
  const timers = new Map<number, { fn: () => void; at: number }>();
  let nextTimer = 0;
  const dials: Array<{ at: number; socket: { readyState: number; onopen: ((e: unknown) => void) | null } }> = [];
  const link = new MuxLink({
    serverUrl: 'ws://host:1234',
    serverKey: KEY,
    workspaceId: WORKSPACE,
    idleTimeoutMs: 0,
    connectTimeoutMs: 4_000,
    backoffMs: [1_000],
    jitter: 0,
    random: () => 0.5,
    now: () => clock.t,
    openSocket: () => {
      const socket = { ...silentSocket(), readyState: 0 };
      dials.push({ at: clock.t, socket });
      return socket;
    },
    setTimer: (fn, ms) => { nextTimer += 1; timers.set(nextTimer, { fn, at: clock.t + ms }); return nextTimer; },
    clearTimer: (handle) => { timers.delete(handle as number); },
  });

  /** Jump to the next thing that happens — an armed timer, or a socket arriving. */
  const step = (): boolean => {
    const live = dials.filter((d) => d.socket.readyState === 0);
    const arrivals = live.map((d) => d.at + PATH);
    const deadlines = [...timers.entries()].map(([id, t]) => ({ id, at: t.at }));
    const next = Math.min(...arrivals, ...deadlines.map((d) => d.at));
    if (!Number.isFinite(next)) return false;
    clock.t = next;
    // The path delivers first when both are due at the same instant: a socket that
    // arrives exactly on the deadline is one this client did not have to abandon.
    const arrived = live.find((d) => d.at + PATH === next);
    if (arrived !== undefined) {
      arrived.socket.readyState = 1;
      arrived.socket.onopen?.({});
      return true;
    }
    const due = deadlines.filter((d) => d.at === next);
    for (const d of due) { const t = timers.get(d.id); timers.delete(d.id); t?.fn(); }
    return true;
  };

  link.subscribe('_tree', { onPayload: () => undefined });
  link.connect();
  for (let i = 0; i < 200 && !link.connected; i += 1) {
    if (!step()) break;
  }

  assert.equal(link.connected, true,
    'a healthy path that merely costs 13 s never produced an open socket at all — '
    + `${link.stats.dialsAbandoned} dials abandoned, ${dials.length} made, clock at ${clock.t} ms`);
  assert.equal(link.stats.dialsRefused, 0, 'the path was blamed for a deadline this client set');
  assert.equal(link.routeRefused, false,
    'a run of this client\'s own deadlines became something a verdict could rest on');
  // 4 s + 1 s + 8 s + 1 s + 12 s + 1 s = 27 s of walking the shipped rungs, then a
  // 24 s rung that contains the 13 s the path costs. The ladder is what pays for
  // the wait, and it pays once: an open socket puts it back to the first rung.
  assert.equal(clock.t, 40_000, 'the link opened at an unexpected instant');
  assert.equal(link.stats.dialsAbandoned, 3, 'the ladder took a different number of rungs');
  assert.equal(link.dialTimeoutMs, 4_000, 'the open socket did not reset the ladder');
  link.destroy();
});

test('a dial the CLIENT abandoned is never reported as a refusal', () => {
  // A black-holed upgrade and an arbitrarily slow path produce the same
  // observation — our own deadline elapsing — and one of them is a working
  // server.
  const timers: Array<{ fn: () => void; ms: number } | undefined> = [];
  const link = new MuxLink({
    serverUrl: 'ws://host:1234',
    serverKey: KEY,
    workspaceId: WORKSPACE,
    openSocket: () => hangingSocket(),
    idleTimeoutMs: 0,
    connectTimeoutMs: 4_000,
    unreachableDials: 2,
    random: () => 0.5,
    setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length - 1; },
    clearTimer: (handle) => { timers[handle as number] = undefined; },
  });
  const seen: string[] = [];
  link.onUnreachable((evidence) => seen.push(evidence));
  link.subscribe('_tree', { onPayload: () => undefined });
  link.connect();
  for (let i = 0; i < 8; i += 1) {
    for (const timer of timers.splice(0).filter((t) => t !== undefined)) timer.fn();
  }

  assert.ok(link.stats.dialsAbandoned >= 2, 'no dial actually ran out of time');
  assert.equal(link.stats.dialsRefused, 0, 'a deadline was counted as a refusal');
  assert.equal(link.routeRefused, false, 'a run of deadlines became something a verdict may rest on');
  // And it reports nothing at all. Through the bridge, `onUnreachable` becomes a
  // permanent user-facing sentence about the route, and a run of expired
  // deadlines has no socket, no frame and no byte behind it.
  assert.deepEqual(seen, [],
    `the client's own deadline reported on the route: ${JSON.stringify(seen)}`);
  assert.equal(link.unsupportedReason, null);
});

test('an abandoned dial breaks the refusal run, because "in a row" has to mean in a row', () => {
  // `routeRefused` is the last thing that may condemn a route, so what it counts
  // has to be what its own sentence says. Counted "since the last open", a path
  // that alternated between refusing a dial and outlasting one would reach the
  // verdict on two refusals with the client's own deadlines threaded through them.
  // A refusal does not reset the ladder in return: patience is about how long to
  // hold a dial open, and shrinking it back while dials are still failing is what
  // makes a 404 behind nine seconds of latency alternate for ever.
  const timers: Array<{ fn: () => void; ms: number } | undefined> = [];
  let refuse = true;
  const link = new MuxLink({
    serverUrl: 'ws://host:1234',
    serverKey: KEY,
    workspaceId: WORKSPACE,
    openSocket: () => {
      if (refuse) throw new Error('the path ended this dial');
      return hangingSocket();
    },
    idleTimeoutMs: 0,
    connectTimeoutMs: 4_000,
    unreachableDials: 2,
    random: () => 0.5,
    setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length - 1; },
    clearTimer: (handle) => { timers[handle as number] = undefined; },
  });
  const run = (): void => {
    for (const timer of timers.splice(0).filter((t) => t !== undefined)) timer.fn();
  };
  link.subscribe('_tree', { onPayload: () => undefined });
  link.connect();
  run();
  assert.equal(link.routeRefused, true, 'two refusals in a row were not recognised as a run');

  // One dial this client gives up on, and the run is over.
  refuse = false;
  run();                                    // the hanging dial is armed …
  run();                                    // … and abandoned at its own deadline
  assert.ok(link.stats.dialsAbandoned >= 1, 'no dial actually ran out of time');
  assert.equal(link.routeRefused, false,
    'a deadline was allowed to sit inside a run of refusals and be counted as one');
  assert.ok(link.dialTimeoutMs > 4_000,
    'the refusals shrank the ladder back, so a slow path can never outlast a rung');

  // And the run can be rebuilt from scratch, because nothing here is one-way.
  refuse = true;
  run();
  run();
  assert.equal(link.routeRefused, true, 'a broken run could never be started again');
  link.destroy();
});

test('a REFUSAL does not shrink the ladder back, so an alternating path still climbs', () => {
  // The half that is not symmetric. An abandoned dial breaks the refusal run —
  // the case above — because "in a row" has to mean in a row. The reverse is
  // deliberately not true: a refusal leaves the patience ladder exactly where it
  // is, because patience is about how long to hold one dial open and a refusal
  // says nothing about that.
  //
  // The ladder is the only thing that lets a slow path ever open, and a path that
  // alternates — a 404 or an RST from one hop, a 13 s connect from the next — is
  // the ordinary shape of a proxy in front of a cold-start backend. If a refusal
  // reset the rung, such a path could never gather two abandoned dials in a row
  // and the ladder would sit on its first rung for ever. One added line in
  // `noteFailedDial`'s refused branch would do that, and this case is what
  // catches it.
  const timers: Array<{ fn: () => void; ms: number } | undefined> = [];
  let mode: 'refuse' | 'hang' = 'hang';
  const link = new MuxLink({
    serverUrl: 'ws://host:1234',
    serverKey: KEY,
    workspaceId: WORKSPACE,
    openSocket: () => {
      if (mode === 'refuse') throw new Error('the path ended this dial');
      return hangingSocket();
    },
    idleTimeoutMs: 0,
    connectTimeoutMs: 4_000,
    unreachableDials: 99,                    // no verdict may land inside this case
    random: () => 0.5,
    setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length - 1; },
    clearTimer: (handle) => { timers[handle as number] = undefined; },
  });
  const drain = (): void => {
    for (const timer of timers.splice(0).filter((t) => t !== undefined)) timer.fn();
  };

  link.subscribe('_tree', { onPayload: () => undefined });
  link.connect();                            // dial 1 hangs
  drain();                                   // …and is abandoned at 4 s
  assert.equal(link.dialTimeoutMs, 8_000, 'the first abandoned dial did not widen the ladder');

  mode = 'refuse';
  drain();                                   // the retry rung fires, and the path says no
  assert.ok(link.stats.dialsRefused >= 1, 'the path never actually refused a dial');
  assert.equal(link.dialTimeoutMs, 8_000,
    'a refusal shrank the ladder back, so a path that alternates between refusing and '
    + 'being slow can never gather the patience to outlast its own latency');

  mode = 'hang';
  drain();                                   // the retry rung fires, dial 2 hangs
  drain();                                   // …and is abandoned
  assert.equal(link.dialTimeoutMs, 12_000, 'the ladder did not go on climbing across a refusal');

  mode = 'refuse';
  drain();
  assert.equal(link.dialTimeoutMs, 12_000, 'a second refusal shrank the ladder back');

  // And it keeps climbing past the shipped rungs, which is the whole point: this is
  // the path shape that has to reach a rung wide enough to contain its own latency.
  mode = 'hang';
  drain();
  drain();
  assert.equal(link.dialTimeoutMs, 24_000,
    'an alternating path never reached the doubling, so it could never open at all');
  assert.equal(link.unsupportedReason, null, 'something was condemned inside this case');
  link.destroy();
});

test('a refused dial no longer carries a retraction, because there is nothing to retract', () => {
  // A refused dial clears no belief about the route, because the link holds none.
  // A retraction tied to refusals needs the path to actively reject, and a
  // firewall DROP, a drained load balancer or a dead VPN refuse nothing at all.
  // What ends the sentence is the probe's own `synced` going false, which happens
  // on every one of those shapes without this file knowing they exist.
  //
  // What a refused dial does is exactly what its own name says: count towards a
  // contiguous run, and report it.
  const seen: MuxRouteEvidence[] = [];
  const { link, mux, fire } = makeLink({ unreachableDials: 2 });
  link.onUnreachable((evidence) => seen.push(evidence));
  link.subscribe('_tree', { onPayload: () => undefined });
  link.connect();

  mux.refuseConnect = true;
  mux.dropSockets();
  fire();
  fire();
  assert.ok(link.stats.dialsRefused >= 2, 'no dial was actually refused');
  assert.equal(link.routeRefused, true, 'a run of refusals was not recognised as one');
  assert.deepEqual(seen, ['refused', 'refused'].slice(0, seen.length),
    `a refused dial reported something other than a refusal: ${JSON.stringify(seen)}`);
  assert.ok(seen.length >= 1, 'a run of refused dials reported nothing');
  assert.equal(link.unsupportedReason, null, 'the link condemned its own route');
  link.destroy();
});

test('connect({ immediate }) jumps a dial that has already had the first rung', () => {
  // `open()` assigns `this.socket` before the socket opens and `connect()`
  // returns early while one exists, so without this a dial parked on a widened
  // deadline would swallow every immediate request behind it, and a client would
  // stay read-only long after the path had recovered.
  const clock = { t: 0 };
  const timers: Array<{ fn: () => void; ms: number } | undefined> = [];
  let dials = 0;
  const link = new MuxLink({
    serverUrl: 'ws://host:1234',
    serverKey: KEY,
    workspaceId: WORKSPACE,
    openSocket: () => { dials += 1; return hangingSocket(); },
    idleTimeoutMs: 0,
    connectTimeoutMs: 4_000,
    random: () => 0.5,
    now: () => clock.t,
    setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length - 1; },
    clearTimer: (handle) => { timers[handle as number] = undefined; },
  });
  link.subscribe('_tree', { onPayload: () => undefined });
  link.connect();
  assert.equal(dials, 1);

  // The first rung is left alone. A dial that has not had the ordinary
  // allowance may simply be on a slow path, and replacing it with an identical
  // one is the bias the patience ladder exists to remove.
  clock.t += 3_000;
  link.connect({ immediate: true });
  assert.equal(dials, 1, 'an immediate connect killed a dial still inside its first rung');

  clock.t += 1_500;
  link.connect({ immediate: true });
  assert.equal(dials, 2, 'an immediate connect waited out a dial that had had its allowance');
  // And it is not counted as evidence: nothing failed, somebody just asked.
  assert.equal(link.stats.dialsFailed, 0, 'a superseded dial was counted as a failure');
  assert.equal(link.dialTimeoutMs, 4_000, 'a superseded dial widened the patience ladder');
});

test('a socket that HAS answered is not demoted by a later bad frame on it', () => {
  const { link, mux } = makeLink();
  const reasons: MuxUnsupportedReason[] = [];
  link.onUnsupported((reason) => reasons.push(reason));
  link.subscribe('_tree', collector());
  link.connect();

  // One good frame is the proof, and it is proof about this socket.
  mux.sockets[0].push('_tree', bytes(0, 0));
  assert.equal(link.unsupportedReason, null);

  mux.sockets[0].onmessage?.({ data: bytes(0xff, 0xff, 0xff) });
  assert.deepEqual(reasons, [], 'a peer that answered was demoted by one bad frame');
  assert.equal(link.unsupportedReason, null);
  assert.equal(link.connected, true, 'a stray bad message dropped a healthy socket');
});

test('the latch is PER SOCKET: a server replaced underneath a reconnect is judged again', () => {
  // A current server can be stopped and an older one started on the same port
  // and the same data dir. With a link-wide latch the client would reconnect,
  // stay in mux mode with no verdict and no notice, and its edits would silently
  // stop reaching the server until Obsidian was restarted. A latch cannot tell a
  // flaky reconnect from a different process on the other end; judging each
  // socket on what it says can.
  const { link, mux, fire } = makeLink();
  const reasons: MuxUnsupportedReason[] = [];
  link.onUnsupported((reason) => reasons.push(reason));
  link.subscribe('_tree', collector());
  link.connect();

  mux.sockets[0].push('_tree', bytes(0, 0));
  assert.equal(link.unsupportedReason, null, 'a peer that framed correctly was condemned');

  // The server goes away and something that does not speak the protocol comes
  // back on the same address.
  mux.dropSockets();
  fire();
  assert.equal(link.connected, true, 'the ladder never reconnected');
  mux.sockets[1].onmessage?.({ data: bytes(0xff, 0xff, 0xff) });

  assert.deepEqual(reasons, ['not-a-frame'], 'the replacement server was never examined');
  assert.equal(link.connected, false, 'the link stayed on a peer that cannot serve it');
});

test('a fallback registered after the verdict still runs — a tick late is not never', async () => {
  const { link } = makeLegacyLink();
  link.subscribe('_tree', collector());
  link.connect();
  await Promise.resolve();
  assert.equal(link.unsupportedReason, 'not-a-frame');

  const late: MuxUnsupportedReason[] = [];
  link.onUnsupported((reason) => late.push(reason));
  assert.deepEqual(late, ['not-a-frame']);
});

test('the verdict fires at most once, however many bad messages follow', async () => {
  const { link, mux, reasons } = makeLegacyLink();
  link.subscribe('_tree', collector());
  link.connect();
  await Promise.resolve();
  mux.sockets[0].onmessage?.({ data: bytes(0xff) });
  mux.sockets[0].onmessage?.({ data: bytes(0xff) });
  assert.equal(reasons.length, 1);
});


// ---------------------------------------------------------------- transport hygiene

test('a socket handed over already open is still opened — no handshake is lost', () => {
  // `FakeMux`'s default mode. The `readyState === OPEN` branch in `open()` is
  // what covers a transport that never fires `onopen`, and without it a link
  // would sit connected and silent forever.
  const { link } = makeLink();
  const room = collector();
  link.subscribe('_tree', room);
  link.connect();
  assert.equal(room.opens, 1);
});

test('a socket that opens on a later turn fires the same handshake', async () => {
  const mux = new FakeMux({ openMode: 'deferred' });
  const link = new MuxLink({
    serverUrl: 'ws://host:1234',
    serverKey: KEY,
    workspaceId: WORKSPACE,
    openSocket: mux.openSocket,
  });
  const room = collector();
  link.subscribe('_tree', room);
  link.connect();
  assert.equal(room.opens, 0, 'the room handshook before the socket was open');
  await Promise.resolve();
  assert.equal(room.opens, 1, 'the room never handshook when onopen fired');
});

test('a send while the link is down is refused and counted, never queued silently', () => {
  const { link } = makeLink();
  link.subscribe('_tree', collector());
  assert.equal(link.send('_tree', bytes(1)), false);
  assert.equal(link.stats.droppedOutbound, 1);
});

test('destroy releases the rooms and the socket, and a later frame reaches nothing', () => {
  const { link, mux } = makeLink();
  const room = collector();
  link.subscribe('_tree', room);
  link.connect();
  const socket = mux.sockets[0];
  link.destroy();

  assert.equal(link.roomCount, 0);
  assert.equal(socket.readyState, 3, 'destroy left the socket open');
  socket.onmessage?.({ data: encodeMuxFrame('_tree', bytes(1)) });
  assert.equal(room.payloads.length, 0, 'a destroyed link still delivered');
});

/** A dial that is accepted at TCP and whose upgrade is never answered. */
function hangingSocket(): MuxSocket {
  return { ...silentSocket(), readyState: 0 };
}

/** A transport that accepts everything and answers nothing. */
function silentSocket(): MuxSocket {
  return {
    readyState: 1,
    bufferedAmount: 0,
    binaryType: '',
    send: () => undefined,
    close: () => undefined,
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
  };
}

test('the codec agrees with lib0 written by hand — the wire is not our own dialect', () => {
  // A second, independent encoding of the same frame. If `encodeMuxFrame` ever
  // grew a header or a version byte, the server would still decode it (it uses
  // its own copy) and every test above would pass; this is what would not.
  const enc = encoding.createEncoder();
  encoding.writeVarString(enc, 'n_x');
  encoding.writeVarUint8Array(enc, bytes(4, 5, 6));
  assert.deepEqual([...encodeMuxFrame('n_x', bytes(4, 5, 6))], [...encoding.toUint8Array(enc)]);
});

// ---------------------------------------------------------------- liveness

/**
 * A socket whose readyState never leaves OPEN however dead the path is, plus a
 * hand-driven clock.
 *
 * This is the shape the whole section is about: a dropped NAT flow, a slept
 * laptop and a wifi handover all stop the bytes without a FIN or an RST, and
 * `readyState` has no way to say so. Without a watchdog the link would report
 * `connected` and `synced` on such a path for as long as anyone watched.
 */
function livenessLink(over: Partial<MuxLinkConfig> = {}): {
  link: MuxLink;
  timers: Array<{ fn: () => void; ms: number } | undefined>;
  sockets: Array<MuxSocket & { closes: number }>;
  tick: (ms: number) => void;
} {
  const timers: Array<{ fn: () => void; ms: number } | undefined> = [];
  const clock = { t: 1_000_000 };
  const sockets: Array<MuxSocket & { closes: number }> = [];
  const link = new MuxLink({
    serverUrl: 'ws://host:1234',
    serverKey: KEY,
    workspaceId: WORKSPACE,
    connectTimeoutMs: 0,
    random: () => 0.5,
    now: () => clock.t,
    openSocket: () => {
      const socket = { ...silentSocket(), closes: 0 };
      socket.close = (): void => {
        socket.closes += 1;
        socket.readyState = 3;
        socket.onclose?.({});
      };
      sockets.push(socket);
      return socket;
    },
    setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length - 1; },
    clearTimer: (handle) => { timers[handle as number] = undefined; },
    ...over,
  });
  /** Advance the clock and run whatever is due, once. */
  const tick = (ms: number): void => {
    clock.t += ms;
    const due = timers.splice(0).filter((t) => t !== undefined);
    for (const timer of due) timer?.fn();
  };
  return { link, timers, sockets, tick };
}

test('a socket that is OPEN and dead is closed, and the ladder brings the link back', () => {
  const { link, sockets, tick } = livenessLink({ idleTimeoutMs: 30_000 });
  link.subscribe('_tree', { onPayload: () => undefined });
  link.connect();
  assert.equal(link.connected, true);

  // Nothing arrives, ever. Ten polls of three seconds each is the timeout.
  for (let i = 0; i < 10; i++) tick(3_000);

  assert.equal(sockets[0]?.closes, 1, 'a dead-but-open socket was never closed');
  assert.equal(link.stats.idleClosures, 1);
  assert.equal(link.connected, false, 'the link still called a dead socket connected');

  tick(1_000);                                   // the retry rung
  assert.equal(sockets.length, 2, 'the ladder never redialled after the watchdog fired');
  assert.equal(link.connected, true);
});

test('bytes arriving reset the watchdog — a busy link is never closed', () => {
  const { link, sockets, tick } = livenessLink({ idleTimeoutMs: 30_000 });
  link.subscribe('_tree', { onPayload: () => undefined });
  link.connect();

  // A frame every twelve seconds, which is faster than the heartbeat a real idle
  // link already gets: an awareness echo about every 15 s.
  for (let i = 0; i < 12; i++) {
    tick(3_000);
    if (i % 4 === 3) sockets[0]?.onmessage?.({ data: encodeMuxFrame('_tree', bytes(1)) });
  }
  assert.equal(sockets[0]?.closes, 0, 'a link receiving frames was closed as dead');
  assert.equal(link.connected, true);
});

test('at half the idle timeout the link asks ONE room to provoke an answer', () => {
  const { link, tick } = livenessLink({ idleTimeoutMs: 30_000 });
  const probes: string[] = [];
  for (const room of ['n_a', 'n_b']) {
    link.subscribe(room, { onPayload: () => undefined, onProbe: () => probes.push(room) });
  }
  link.connect();

  // Below half: nothing is owed.
  for (let i = 0; i < 4; i++) tick(3_000);
  assert.deepEqual(probes, [], 'the link nagged a peer that had not gone quiet');

  // Past half: one room per poll, rotating, so a single room the server has
  // stopped serving can neither mask a live link nor condemn one.
  tick(3_000);
  tick(3_000);
  assert.deepEqual(probes, ['n_b', 'n_a'], 'the probe did not rotate across rooms');
});

test('a dial that HANGS is a failed attempt, not a link parked forever', () => {
  // `open()` assigns `this.socket` before the socket opens and `connect()`
  // refuses to dial while one exists, so without a connect timeout a TCP
  // connection accepted with its HTTP upgrade never answered would park the link
  // with no timer armed at all.
  const connecting: MuxSocket[] = [];
  const timers: Array<{ fn: () => void; ms: number } | undefined> = [];
  const link = new MuxLink({
    serverUrl: 'ws://host:1234',
    serverKey: KEY,
    workspaceId: WORKSPACE,
    idleTimeoutMs: 0,
    connectTimeoutMs: 4_000,
    random: () => 0.5,
    openSocket: () => {
      const socket = { ...silentSocket(), readyState: 0 };     // CONNECTING, forever
      connecting.push(socket);
      return socket;
    },
    setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length - 1; },
    clearTimer: (handle) => { timers[handle as number] = undefined; },
  });
  /** Take everything armed since the last call, and run it. */
  const drain = (): Array<{ fn: () => void; ms: number }> => {
    const due = timers.splice(0).filter((t) => t !== undefined);
    for (const timer of due) timer.fn();
    return due;
  };

  link.subscribe('_tree', { onPayload: () => undefined });
  link.connect();
  assert.equal(connecting.length, 1);

  const armed = timers.filter((t) => t !== undefined);
  assert.equal(armed.length, 1, 'a dial in flight armed no connect timeout');
  assert.equal(armed[0]?.ms, 4_000);
  drain();

  assert.equal(link.stats.dialsFailed, 1, 'a hung dial was not counted as a failure');
  const retry = timers.filter((t) => t !== undefined);
  assert.equal(retry.length, 1, 'a hung dial armed no retry');
  assert.equal(retry[0]?.ms, MUX_RECONNECT_BACKOFF_MS[0]);
  drain();
  assert.equal(connecting.length, 2, 'the ladder never redialled past a hung dial');
});

test('connect({ immediate }) jumps a waiting rung; a plain connect() still does not', () => {
  // The rung protects the retry loop from hammering a server that is down. It is
  // not a reason to make a person wait, which is why `Bootstrap.connectTree`
  // dials with `immediate`.
  const { link, mux, timers } = makeLink();
  link.subscribe('_tree', collector());
  link.connect();
  mux.dropSockets();
  const dialled = mux.sockets.length;
  assert.equal(timers.filter((t) => t !== undefined).length, 1);

  link.connect();
  assert.equal(mux.sockets.length, dialled, 'a plain connect() jumped the queue');

  link.connect({ immediate: true });
  assert.equal(mux.sockets.length, dialled + 1, 'an immediate connect() waited out the rung');
  assert.equal(link.connected, true);
  assert.equal(timers.filter((t) => t !== undefined).length, 0,
    'the rung was left armed beside a socket that is already up');
});

test('recycle() throws the socket away and the ladder dials a fresh one', () => {
  const { link, mux, timers, fire } = makeLink();
  link.subscribe('_tree', collector());
  link.connect();
  const first = mux.sockets.length;

  link.recycle();
  assert.equal(link.stats.recycles, 1);
  assert.equal(link.connected, false, 'recycle left the old socket in place');
  assert.equal(timers.filter((t) => t !== undefined).length, 1, 'recycle armed no retry');
  fire();
  assert.equal(mux.sockets.length, first + 1, 'recycle never produced a new socket');
  assert.equal(link.connected, true);
});

// ---------------------------------------------------------------- unreachable

test('dials that never OPEN are reported, and an open socket clears the count', () => {
  // The evidence no other route into the verdict can carry: the others need a
  // socket that opened, so without this a refused or black-holed `/_mux` upgrade
  // would reach nothing at all, and the link would dial for ever while a plain
  // per-room client on the same path synced.
  const { link, mux, fire } = makeLink({ unreachableDials: 2 });
  let reports = 0;
  link.onUnreachable(() => { reports += 1; });
  link.subscribe('_tree', collector());
  mux.refuseConnect = true;
  link.connect();

  assert.equal(reports, 0, 'one failed dial is not evidence of anything');
  fire();
  assert.equal(reports, 1, 'two failed dials in a row were not reported');
  fire();
  assert.equal(reports, 2, 'the report stopped repeating while the dials kept failing');

  // And it is not a verdict. A server that is merely down fails dials in
  // exactly this shape, so the link keeps its ladder and stays usable.
  assert.equal(link.unsupportedReason, null, 'failed dials condemned the server on their own');
  mux.refuseConnect = false;
  fire();
  assert.equal(link.connected, true);
  const settled = reports;
  mux.dropSockets();
  fire();
  assert.equal(reports, settled, 'an open socket did not clear the consecutive count');
});

test('markUnsupported is the one way in from outside, and it tears the link down', () => {
  const { link, mux } = makeLink();
  const reasons: MuxUnsupportedReason[] = [];
  link.onUnsupported((reason) => reasons.push(reason));
  link.subscribe('_tree', collector());
  link.connect();
  // The peer has framed correctly; an external verdict is about the route, not
  // about what this socket said, so the per-socket latch must not veto it.
  mux.sockets[0]?.push('_tree', bytes(0, 0));

  link.markUnsupported('unreachable');
  assert.deepEqual(reasons, ['unreachable']);
  assert.equal(link.unsupportedReason, 'unreachable');
  assert.equal(link.connected, false, 'the link stayed up after an external verdict');
  link.connect();
  assert.equal(mux.sockets.length, 1, 'connect() re-dialled a route already known to be dead');
});

test('a close on a socket that never OPENED is a failed dial; one that opened is not', () => {
  // This is the exact shape a refused `/_mux` upgrade has, and the only one:
  // the TCP connection is made, the HTTP upgrade is answered with a 404, and the
  // socket closes without ever reaching OPEN. A counter that read every close as
  // a failed dial would report an ordinary dropped connection as an unreachable
  // route; one that read none of them would never see a refused upgrade at all.
  const made: Array<MuxSocket & { fire: (event: 'open' | 'close') => void }> = [];
  const timers: Array<{ fn: () => void; ms: number } | undefined> = [];
  const link = new MuxLink({
    serverUrl: 'ws://host:1234',
    serverKey: KEY,
    workspaceId: WORKSPACE,
    idleTimeoutMs: 0,
    connectTimeoutMs: 0,
    unreachableDials: 2,
    random: () => 0.5,
    openSocket: () => {
      const socket = { ...silentSocket(), readyState: 0 };
      const handle = Object.assign(socket, {
        fire: (event: 'open' | 'close'): void => {
          if (event === 'open') { socket.readyState = 1; socket.onopen?.({}); }
          else { socket.readyState = 3; socket.onclose?.({}); }
        },
      });
      made.push(handle);
      return handle;
    },
    setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length - 1; },
    clearTimer: (handle) => { timers[handle as number] = undefined; },
  });
  let reports = 0;
  link.onUnreachable(() => { reports += 1; });
  const drain = (): void => {
    const due = timers.splice(0).filter((t) => t !== undefined);
    for (const timer of due) timer.fn();
  };

  link.subscribe('_tree', { onPayload: () => undefined });
  link.connect();

  // A socket that opened and then dropped is an ordinary disconnection.
  made[0]?.fire('open');
  made[0]?.fire('close');
  assert.equal(link.stats.dialsFailed, 0, 'a dropped connection was counted as a failed dial');
  drain();

  // Two that never opened at all: that is a route, not a connection.
  made[1]?.fire('close');
  assert.equal(link.stats.dialsFailed, 1);
  assert.equal(reports, 0, 'one refused upgrade was treated as evidence on its own');
  drain();
  made[2]?.fire('close');
  assert.equal(link.stats.dialsFailed, 2);
  assert.equal(reports, 1, 'a route that will not open was never reported');

  // And an open clears the count, so an outage cannot accumulate into a verdict.
  drain();
  made[3]?.fire('open');
  drain();
  made[3]?.fire('close');
  assert.equal(link.stats.dialsFailed, 2, 'a dropped connection was counted after all');
  drain();
  made[4]?.fire('close');
  assert.equal(reports, 1, 'the consecutive count survived a socket that opened');
});

// ---------------------------------------------------------------- the server's frame limit

test('the client refuses frames over exactly the limit the server enforces', () => {
  assert.equal(MUX_MAX_FRAME_BYTES, SERVER_MAX_FRAME_BYTES,
    'the client and the server disagree about the largest frame');

  // A transport that records sizes and decodes nothing, so 32 MiB costs one copy.
  const sizes: number[] = [];
  const socket: MuxSocket = { ...silentSocket(), send: (data) => { sizes.push(data.byteLength); } };
  const link = new MuxLink({
    serverUrl: 'ws://host:1234', serverKey: KEY, workspaceId: WORKSPACE,
    openSocket: () => socket, idleTimeoutMs: 0, connectTimeoutMs: 0,
  });
  link.subscribe('n_big', { onPayload: () => undefined });
  link.connect();
  // 'n_big' is 6 bytes as a varString, and a 32 MiB length is 4 as a varUint.
  const atLimit = new Uint8Array(MUX_MAX_FRAME_BYTES - 10);
  assert.equal(link.send('n_big', atLimit), true, 'a frame at the limit was refused');
  assert.deepEqual(sizes, [MUX_MAX_FRAME_BYTES]);
  const reports: number[] = [];
  link.onFrameTooLarge((_room, size) => { reports.push(size); });
  assert.equal(link.send('n_big', new Uint8Array(MUX_MAX_FRAME_BYTES - 9)), false,
    'a frame one byte over the limit was sent');
  assert.deepEqual(sizes, [MUX_MAX_FRAME_BYTES], 'the oversized frame reached the wire');
  assert.deepEqual(reports, [MUX_MAX_FRAME_BYTES + 1]);
  link.destroy();
});

test('a frame over the limit is not sent, is reported once, and the link stays up for the other rooms', () => {
  const { link, mux, timers } = makeLink({ maxFrameBytes: 64 });
  const reports: Array<[string, number]> = [];
  link.onFrameTooLarge((room, size) => { reports.push([room, size]); });
  const big = link.subscribe('n_big', collector());
  const small = link.subscribe('n_small', collector());
  link.connect();
  const socket = mux.sockets[0];

  assert.equal(big.send(new Uint8Array(100)), false, 'an oversized frame was sent');
  assert.equal(socket.sent.some((f) => f.room === 'n_big'), false, 'it reached the wire');
  assert.deepEqual(reports, [['n_big', encodeMuxFrame('n_big', new Uint8Array(100)).byteLength]]);
  assert.equal(link.connected, true, 'one room took the link down');
  assert.equal(timers.filter((t) => t !== undefined).length, 0, 'a reconnect was scheduled');

  // Everything after it for that room is refused on this socket too, or a flush's
  // SyncStep1 would be answered as though the refused frame had gone.
  assert.equal(big.send(bytes(0, 0, 1, 0)), false, 'a SyncStep1 went out behind a refused frame');
  assert.equal(big.send(new Uint8Array(100)), false);
  assert.equal(reports.length, 1, 'the same room was reported twice');
  assert.deepEqual([...link.roomsTooLarge.keys()], ['n_big']);

  assert.equal(small.send(bytes(7, 7)), true, 'another room stopped syncing');
  assert.deepEqual(socket.sent.map((f) => f.room), ['n_small']);
  assert.equal(link.stats.framesTooLarge, 3);

  // The leave still goes, or the server goes on relaying the room to a client that left.
  big.unsubscribe();
  assert.equal(link.stats.leavesSent, 1, 'the leave of a refused room was refused');
  // A note's room is released between publish attempts, and the note is still not syncing.
  assert.deepEqual([...link.roomsTooLarge.keys()], ['n_big'], 'a released room stopped being named');
  // Taken again, it gets a fresh try, or its handshake never goes and every attempt
  // waits out the sync timeout.
  const again = link.subscribe('n_big', collector());
  assert.equal(again.send(bytes(7)), true, 'a room taken again could not even handshake');
  assert.equal(link.roomsTooLarge.size, 0);
});

test('a refused room tries again on the next socket, and is not reported again', () => {
  const { link, mux, fire } = makeLink({ maxFrameBytes: 64 });
  const reports: string[] = [];
  link.onFrameTooLarge((room) => { reports.push(room); });
  const big = link.subscribe('n_big', collector());
  link.connect();
  assert.equal(big.send(new Uint8Array(100)), false);
  assert.equal(link.roomsTooLarge.has('n_big'), true);

  mux.dropSockets();
  assert.equal(link.roomsTooLarge.has('n_big'), true, 'the refusal was forgotten while the link was down');
  fire();
  assert.equal(link.connected, true);
  assert.equal(link.roomsTooLarge.has('n_big'), true, 'a new socket alone made the room look synced');
  assert.equal(big.send(bytes(7)), true, 'a room that fits now was still refused');
  assert.equal(link.roomsTooLarge.size, 0, 'a room whose frame went is still named');
  assert.equal(big.send(new Uint8Array(100)), false);
  assert.equal(link.roomsTooLarge.has('n_big'), true);
  assert.deepEqual(reports, ['n_big'], 'the same room was reported on every socket');
});

test('a 1009 close does not reset the ladder, and an ordinary close after it does', () => {
  const { link, mux, timers, fire } = makeLink();
  link.subscribe('n_big', collector());
  link.connect();

  // A server with a smaller limit than this client's: every socket opens, and
  // every one is closed with 1009 for the frame the room sends again on it.
  const rungs: number[] = [];
  for (let i = 0; i < 6; i++) {
    mux.sockets[mux.sockets.length - 1].serverClose(1009);
    const armed = timers.filter((t) => t !== undefined);
    rungs.push(armed[armed.length - 1].ms);
    fire();
    assert.equal(link.connected, true);
  }
  const top = MUX_RECONNECT_BACKOFF_MS[MUX_RECONNECT_BACKOFF_MS.length - 1];
  assert.deepEqual(rungs, [...MUX_RECONNECT_BACKOFF_MS, top, top],
    'a socket closed with 1009 put the ladder back on its first rung');

  mux.sockets[mux.sockets.length - 1].serverClose(1006);
  const armed = timers.filter((t) => t !== undefined);
  assert.equal(armed[armed.length - 1].ms, MUX_RECONNECT_BACKOFF_MS[0],
    'an ordinary close no longer starts the ladder again');
});
