// src/sync/LiveRoom.test.ts
// The switchover: what a room does when its document arrives and when it leaves.
//
// The first case decides whether a flush can be confirmed by the wrong answer. The
// hazard is not a frame going missing; it is a frame arriving and being counted as
// the answer to a different question. A room hydrating onto a wire that already
// carries an unanswered SyncStep1 (every note open in a vault that has just
// connected) must not put a second question on it, because `ProviderAck`
// identifies an answer positionally: the cold answer would retire the hot
// question's count, the next flush's target would be met by a reply the server
// generated before it saw the edits that flush exists to prove, and `s: 1` would be
// written for a publish the server never received. `ProviderAck`'s header calls
// that permanent content loss rather than a retry.
//
// Two instruments of the fake do the work, and neither is a hook in shipped code:
//
//  * `deliveryMode: 'deferred'` gives the wire a middle. In `'immediate'` the
//    server's answer arrives inside the call that asked, so the ordinary production
//    ordering (ask, then hydrate, then get the answer) cannot be built.
//  * `hold`/`release` parks a room's frames in both directions, so a flush's own
//    question can sit unread by the server while somebody else's answer lands.
//
// `FakeMuxSocket` answers a SyncStep1 on the caller's own stack, so the handshake
// `attach` writes is answered while `attach` is still running: that is the
// reentrant frame the switch has to survive, and no seam in production code puts
// it there.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as Y from 'yjs';
import { Awareness, encodeAwarenessUpdate } from 'y-protocols/awareness';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import * as syncProtocol from 'y-protocols/sync';

import { FakeMux, type FakeMuxOptions, type FakeMuxSocket, FakeVault } from './fakes.ts';
import { DeviceState, type StatePort } from './DeviceState.ts';
import { MuxLink } from './MuxLink.ts';
import { MuxRoom } from './MuxRoom.ts';
import { MuxRoomTransport } from './MuxRoomTransport.ts';
import { EMPTY_UPDATE, RoomLedger } from './RoomLedger.ts';
import { RoomRegistry } from './RoomRegistry.ts';
import { RoomRoster } from './RoomRoster.ts';
import type { HotTier, LiveRoom } from './LiveRoom.ts';

const ROOM = 'n_aaaaaaaaaaaaaaaaaaaaaa';
const OTHER = 'n_bbbbbbbbbbbbbbbbbbbbbb';

const MESSAGE_SYNC = 0;
const MESSAGE_AWARENESS = 1;
const MESSAGE_AUTH = 2;

/** The ledger's shipped tuning, spelled here so a case can move one number. */
const TUNING = { compactFrames: 500, compactRatio: 4, foldPendingMax: 500 };

// ================================================================ the bench

interface Hot {
  tier: HotTier;
  doc: Y.Doc;
  awareness: Awareness;
  /** Evict if still hot, then release the document and the awareness. */
  drop(): void;
}

interface Bench {
  mux: FakeMux;
  link: MuxLink;
  ledger: RoomLedger;
  roster: RoomRoster;
  socket(): FakeMuxSocket;
  /** Advance the link's own timers — the reconnect ladder, in one statement. */
  fire(): void;
  /** Put a document on the room, exactly as `MuxRoomTransport` does. */
  hydrate(live: LiveRoom, seed?: string): Hot;
  destroy(): void;
}

function bench(options: FakeMuxOptions = {}, ledger?: RoomLedger): Bench {
  const mux = new FakeMux(options);
  const timers: Array<{ fn: () => void } | undefined> = [];
  const link = new MuxLink({
    serverUrl: 'ws://host:1234',
    serverKey: 'sk',
    workspaceId: 'ws-1',
    openSocket: mux.openSocket,
    setTimer: (fn) => { timers.push({ fn }); return timers.length; },
    clearTimer: (handle) => { timers[(handle as number) - 1] = undefined; },
  });
  const rows = ledger ?? new RoomLedger(TUNING);
  const roster = new RoomRoster(link, rows);
  const hydrated: Hot[] = [];
  link.connect();
  return {
    mux,
    link,
    ledger: rows,
    roster,
    socket: () => {
      const live = mux.liveSockets;
      assert.ok(live.length > 0, 'the link has no socket');
      return live[live.length - 1]!;
    },
    fire: () => {
      for (const timer of timers.splice(0)) timer?.fn();
    },
    hydrate: (live, seed) => {
      const doc = new Y.Doc();
      const awareness = new Awareness(doc);
      let dropped = false;
      // The same factory `MuxRoomTransport` passes, spelled out rather than
      // reached through the registry, so a case can drive the switchover without a
      // refcount deciding when it happens. The count is a thunk, as in the
      // transport: it changes between this closure being written and
      // `ProviderAck.attach` reading it.
      const tier = live.attach(doc, (sub, owner) => new MuxRoom(link, live.room, doc, {
        awareness,
        subscription: { sub, outstandingStep1s: () => owner.outstanding },
      }));
      if (seed !== undefined) doc.getText('content').insert(0, seed);
      const hot: Hot = {
        tier,
        doc,
        awareness,
        drop: () => {
          // Idempotent, and the bench drops whatever a case did not. An
          // `Awareness` holds a 3-second interval, so one assertion failing before
          // its own teardown would hang the whole file instead of failing one case.
          if (dropped) return;
          dropped = true;
          if (live.isHot) live.detach();
          awareness.destroy();
          doc.destroy();
        },
      };
      hydrated.push(hot);
      return hot;
    },
    destroy: () => {
      for (const hot of hydrated) hot.drop();
      roster.destroy();
      link.destroy();
    },
  };
}

function tick(ms = 0): Promise<void> {
  return new Promise<void>((resolve) => { setTimeout(resolve, ms); });
}

/** Attach a settled-flag to a promise, so "has not resolved yet" is assertable. */
function watch(promise: Promise<boolean>): { done: boolean; value: boolean | null } {
  const state: { done: boolean; value: boolean | null } = { done: false, value: null };
  void promise.then((value) => { state.done = true; state.value = value; });
  return state;
}

/** A real SyncStep2, encoded as the server encodes one: an answer to some question. */
function step2Frame(): Uint8Array {
  const enc = encoding.createEncoder();
  encoding.writeVarUint(enc, MESSAGE_SYNC);
  syncProtocol.writeSyncStep2(enc, new Y.Doc());
  return encoding.toUint8Array(enc);
}

function step1Frame(stateVector: Uint8Array): Uint8Array {
  const enc = encoding.createEncoder();
  encoding.writeVarUint(enc, MESSAGE_SYNC);
  encoding.writeVarUint(enc, 0);
  encoding.writeVarUint8Array(enc, stateVector);
  return encoding.toUint8Array(enc);
}

/**
 * An awareness frame from a peer, encoded the way `DocHub` relays one.
 *
 * The peer is a throwaway document and awareness of its own, so the state that
 * lands carries a client id this room has never seen, which makes "the peers were
 * swept when the link went" countable.
 */
function peerAwarenessFrame(name: string): Uint8Array {
  const doc = new Y.Doc();
  const awareness = new Awareness(doc);
  try {
    awareness.setLocalState({ user: { name } });
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, MESSAGE_AWARENESS);
    encoding.writeVarUint8Array(enc, encodeAwarenessUpdate(awareness, [doc.clientID]));
    return encoding.toUint8Array(enc);
  } finally {
    awareness.destroy();
    doc.destroy();
  }
}

/** A frame carrying a document update, the tag `DocHub` relays for a keystroke. */
function updateFrame(update: Uint8Array): Uint8Array {
  const enc = encoding.createEncoder();
  encoding.writeVarUint(enc, MESSAGE_SYNC);
  encoding.writeVarUint(enc, 2);
  encoding.writeVarUint8Array(enc, update);
  return encoding.toUint8Array(enc);
}

/**
 * The SyncStep1s this client wrote for `room`: questions, and nothing else.
 *
 * The outer tag alone would count the client's answer to the server's own Step1 as
 * a question, and the flush acknowledgement depends on telling the two apart.
 */
function step1Bodies(socket: FakeMuxSocket, room: string): Uint8Array[] {
  return socket.sent
    .filter((f) => f.room === room && f.payload[0] === MESSAGE_SYNC && f.payload[1] === 0)
    .map((f) => {
      const dec = decoding.createDecoder(f.payload);
      decoding.readVarUint(dec);
      decoding.readVarUint(dec);
      return decoding.readVarUint8Array(dec);
    });
}

function subTags(socket: FakeMuxSocket, room: string): number[] {
  return socket.sent
    .filter((f) => f.room === room && f.payload[0] === MESSAGE_SYNC)
    .map((f) => f.payload[1]!);
}

/** What the ledger's bytes say the room's text is, with no live document anywhere. */
function ledgerText(ledger: RoomLedger, room: string): string {
  const doc = new Y.Doc();
  try {
    Y.applyUpdate(doc, ledger.bytes(room));
    return doc.getText('content').toString();
  } finally {
    doc.destroy();
  }
}

/**
 * Every frame left with exactly one outcome, and the outcomes sum to the arrivals.
 *
 * The second equality holds only for a case that injected nothing past the wire. A
 * case that calls `onPayload` directly (as the link's handler does, and the only
 * way to deliver an answer to a question the server has not read) has one more
 * arrival at the room than the fake ever wrote, and should not call this.
 */
function assertConserved(live: LiveRoom, mux: FakeMux): void {
  const c = live.census();
  assert.equal(
    c.frames,
    c.hotFrames + c.merged + c.answered + c.refused + c.presenceDropped + c.malformed + c.ignored,
    'a frame arrived with no accounted outcome, or with two',
  );
  assert.equal(c.frames, mux.framesTo(c.room), 'the room and the wire disagree about arrivals');
  assert.equal(
    c.hotSyncDelivered, c.hotSyncFrames,
    'a sync frame arrived while the room was hot and never reached the tier',
  );
}

// ================================================================ a flush and its own answer

test('I17: a room hydrating onto an unanswered COLD question waits for its OWN answer', async () => {
  // The ordinary ordering, not a race: `ensure` writes the cold handshake and
  // `attach` runs in the next statement, so on a real socket the answer cannot have
  // come back yet. Deferred delivery lets the fake say that; in `'immediate'` the
  // answer lands inside `ensure` and this state does not exist.
  const b = bench({ deliveryMode: 'deferred' });
  try {
    const live = b.roster.ensure(ROOM);
    assert.equal(b.mux.step1sFrom(ROOM), 1, 'the cold tier asked nothing');
    assert.equal(live.outstanding, 1, 'the cold question was not counted');

    const hot = b.hydrate(live);
    assert.equal(
      b.mux.step1sFrom(ROOM), 1,
      'the hot tier put a SECOND question on a wire that was already carrying one',
    );
    assert.equal(hot.tier.synced, false, 'a room that asked nothing reported a handshake');

    hot.doc.getText('content').insert(0, 'bytes the server has not answered for');
    assert.equal(b.mux.text(ROOM), 'bytes the server has not answered for',
      'the edit never reached the server, so nothing below is unproved');

    b.mux.hold(ROOM);                        // the flush's question, parked in flight
    const flush = hot.tier.flush(2_000);
    const state = watch(flush);
    assert.equal(live.outstanding, 2, 'the flush\'s own question was not counted');
    assert.equal(b.mux.step1sFrom(ROOM), 2, 'the flush asked nothing');

    // The server's answer to the cold handshake, queued since before the hydrate,
    // arrives now. It is a valid answer for this document, because the cold state
    // vector is the hydrated document's state vector.
    await tick();
    assert.ok(b.mux.step2sTo(ROOM) >= 1, 'the cold answer never arrived');
    assert.equal(hot.tier.synced, true, 'the cold answer did not count as this room\'s handshake');
    assert.equal(
      state.done, false,
      'a reply owed to the COLD handshake confirmed a flush the server had not read',
    );

    // And now the server reads the flush's own question and answers it.
    b.mux.release(ROOM);
    assert.equal(await flush, true, 'the flush\'s own answer did not confirm it');
    assertConserved(live, b.mux);
    hot.drop();
  } finally {
    b.destroy();
  }
});

test('I17: a timed-out flush\'s question carried across an evict seeds the next ack with TWO', async () => {
  // Why `outstanding` is a number and not a flag: a room can be re-hydrated with
  // two questions on the wire (the cold handshake, and a flush whose deadline passed
  // while its question was still in flight), and a seed of one confirms the next
  // flush on the first stranger's reply. Seeded truthfully, the run needs all three.
  //
  // The room is held in both directions throughout, so nothing this client writes
  // is read or answered until the case says so.
  const b = bench();
  try {
    b.mux.hold(ROOM);
    const live = b.roster.ensure(ROOM);
    assert.equal(live.outstanding, 1, 'the cold handshake was not counted');

    const first = b.hydrate(live, 'first');
    assert.equal(b.mux.step1sFrom(ROOM), 1, 'the hot tier asked a second question');

    const stalled = await first.tier.flush(60);
    assert.equal(stalled, false, 'a flush confirmed against a server that has read nothing');
    assert.equal(live.outstanding, 2, 'the flush\'s question was not carried');
    assert.equal(b.link.stats.recycles, 0,
      'a room that never synced reported a stall and took the whole link with it');

    live.detach();
    first.drop();
    assert.equal(
      live.outstanding, 2,
      'the evict cleared a question that is still on the wire — outstanding is the '
      + 'connection\'s, not the tier\'s',
    );

    const asked = b.mux.step1sFrom(ROOM);
    assert.equal(asked, 2, 'the cold handshake and the flush are the two on the wire');
    const second = b.hydrate(live);
    assert.equal(b.mux.step1sFrom(ROOM), asked, 'the re-hydrate asked a third question');
    assert.equal(second.doc.getText('content').toString(), 'first',
      'the evict lost what was typed before it');

    second.doc.getText('content').insert(5, ' + second');
    const flush = second.tier.flush(2_000);
    const state = watch(flush);

    // Two replies owed to somebody else. A seed of one would confirm on the second.
    live.onPayload(step2Frame());
    await tick();
    assert.equal(state.done, false, 'the first reply owed to another question confirmed this flush');
    live.onPayload(step2Frame());
    await tick();
    assert.equal(state.done, false, 'the second reply owed to another question confirmed this flush');

    live.onPayload(step2Frame());
    assert.equal(await flush, true, 'the flush\'s own answer did not confirm it');
    second.drop();
  } finally {
    b.destroy();
  }
});

// ================================================================ the switch

test('the reply that arrives INSIDE attach is applied, not merely recorded', () => {
  // `FakeMuxSocket` answers a SyncStep1 on the caller's own stack, so the SyncStep2
  // answering `attach`'s handshake lands while `attach` is still executing. A
  // version that handshakes before it assigns `tier` appends that Step2 to the
  // ledger and never applies it: the document is empty and `hotSyncDelivered` falls
  // short of `hotSyncFrames`.
  //
  // The server is put ahead of the ledger by cutting the room while a peer writes,
  // so the reentrant answer carries something.
  const b = bench();
  try {
    const live = b.roster.ensure(ROOM);
    assert.equal(live.coldSynced, true, 'the cold handshake never completed');

    b.mux.cut(ROOM);
    b.mux.seed(ROOM, 'written while this client was not listening');
    b.mux.heal(ROOM);
    assert.equal(ledgerText(b.ledger, ROOM), '', 'the cut did not cut');

    const before = live.census();
    const hot = b.hydrate(live);

    assert.equal(
      hot.doc.getText('content').toString(), 'written while this client was not listening',
      'the answer that arrived inside attach was recorded and never applied',
    );
    assert.equal(
      ledgerText(b.ledger, ROOM), 'written while this client was not listening',
      'the answer that arrived inside attach was applied and never recorded',
    );
    const after = live.census();
    assert.ok(after.hotSyncFrames >= 1, 'nothing arrived inside attach at all');
    assert.equal(after.hotSyncDelivered, after.hotSyncFrames);
    assert.equal(after.merged, before.merged, 'a frame was recorded as though the room were cold');
    assertConserved(live, b.mux);
    hot.drop();
  } finally {
    b.destroy();
  }
});

test('a hydrate writes exactly ONE question and never the ledger as an update', () => {
  // Pins `applyUpdate` before `make`. Moved below it, the tier's own
  // `doc.on('update')` is already registered when the hydrate runs and writes the
  // room's whole history back to the server as one Update frame, on every note
  // open, growing with the note. On an empty room nobody would notice, hence the
  // history first.
  const b = bench();
  try {
    const live = b.roster.ensure(ROOM);
    const warm = b.hydrate(live, 'a paragraph this client has already published');
    warm.drop();                                            // evicted, bytes in the ledger

    const socket = b.socket();
    const mark = socket.sent.filter((f) => f.room === ROOM).length;
    const hot = b.hydrate(live);
    const written = socket.sent.filter((f) => f.room === ROOM).slice(mark);

    assert.equal(
      written.filter((f) => f.payload[0] === MESSAGE_SYNC && f.payload[1] === 0).length, 1,
      'a hydrate asked something other than exactly one question',
    );
    assert.equal(
      written.filter((f) => f.payload[0] === MESSAGE_SYNC && f.payload[1] === 2).length, 0,
      'the hydrate echoed the ledger back to the server as a local update',
    );
    assert.equal(hot.doc.getText('content').toString(),
      'a paragraph this client has already published');
    hot.drop();
  } finally {
    b.destroy();
  }
});

test('a frame parked across the switch is applied, whichever side of it is released', () => {
  // `hold`/`release` places a frame before or after any step of `attach` from the
  // outside. Both orders, one room each, and the text is the same either way.
  for (const releaseAfter of [true, false]) {
    const b = bench();
    try {
      const live = b.roster.ensure(ROOM);
      b.mux.hold(ROOM);
      b.mux.seed(ROOM, 'in flight across the switch');

      if (!releaseAfter) b.mux.release(ROOM);
      const hot = b.hydrate(live);
      if (releaseAfter) b.mux.release(ROOM);

      assert.equal(
        hot.doc.getText('content').toString(), 'in flight across the switch',
        `a frame released ${releaseAfter ? 'after' : 'before'} the switch was lost`,
      );
      assert.equal(ledgerText(b.ledger, ROOM), 'in flight across the switch');
      assertConserved(live, b.mux);
      hot.drop();
    } finally {
      b.destroy();
    }
  }
});

// ================================================================ recording and conservation

test('the ledger records on both tiers, and the two agree at every eviction', () => {
  const b = bench();
  try {
    const live = b.roster.ensure(ROOM);

    // Cold: a peer writes while this client holds no document at all.
    b.mux.seed(ROOM, 'from a peer, cold. ');
    assert.equal(live.isHot, false, 'the room was hot before anybody hydrated it');
    assert.equal(ledgerText(b.ledger, ROOM), 'from a peer, cold. ');

    // Hot: this client's own typing and a peer's, on the same document.
    const hot = b.hydrate(live);
    hot.doc.getText('content').insert(hot.doc.getText('content').length, 'typed here. ');
    const peerText = b.mux.doc(ROOM).getText('content');
    peerText.insert(peerText.length, 'from a peer, hot. ');
    assert.equal(hot.doc.getText('content').toString(),
      'from a peer, cold. typed here. from a peer, hot. ');

    const c = live.census();
    assert.ok(c.localUpdates >= 1, 'the local-update listener never appended anything');
    assertConserved(live, b.mux);

    // Evicted: the ledger holds everything the document did, with no document left.
    live.detach();
    hot.awareness.destroy();
    hot.doc.destroy();
    assert.equal(ledgerText(b.ledger, ROOM), 'from a peer, cold. typed here. from a peer, hot. ');

    const row = b.ledger.room(ROOM)!;
    assert.equal(row.divergences, 0,
      'the document and the bytes had drifted, so something was appended nowhere');
    assert.equal(row.evictFallbacks, 0, 'the encode refused on a healthy document');
    assert.equal(row.frames, row.folded + row.pending + row.malformed, 'the ledger lost count');

    // Cold again, and still recording.
    peerText.insert(peerText.length, 'and after the evict.');
    assert.equal(ledgerText(b.ledger, ROOM),
      'from a peer, cold. typed here. from a peer, hot. and after the evict.');

    const back = b.hydrate(live);
    assert.equal(back.doc.getText('content').toString(),
      'from a peer, cold. typed here. from a peer, hot. and after the evict.');
    back.drop();
  } finally {
    b.destroy();
  }
});

test('a frame that does not decode is counted and is never fatal', () => {
  const b = bench();
  try {
    const live = b.roster.ensure(ROOM);
    const socket = b.socket();

    // Undecodable as a tagged message at all: counted here, and it must not stop
    // the room working afterwards.
    socket.push(ROOM, new Uint8Array([0, 2, 9, 9, 9]));
    assert.equal(live.census().malformed, 1, 'a frame that decodes as nothing was not counted');

    // Decodable as an update and refused by the merge, which is where a merge is
    // paid anyway. The ledger's row says so; this object counts it as an arrival.
    socket.push(ROOM, updateFrame(new Uint8Array([0, 2, 9, 9, 9])));
    b.ledger.fold(ROOM);
    assert.equal(b.ledger.room(ROOM)!.malformed, 1, 'the merge accepted a malformed update');

    // And a tag this client has nothing to do with while cold.
    socket.push(ROOM, new Uint8Array([MESSAGE_AWARENESS, 0]));
    assert.ok(live.census().presenceDropped >= 1, 'a cold room kept an awareness frame');
    socket.push(ROOM, new Uint8Array([MESSAGE_AUTH, 0]));
    assert.equal(live.census().ignored, 1, 'an auth frame was accounted as something else');

    // Still working.
    b.mux.seed(ROOM, 'after four frames the room could not use');
    assert.equal(ledgerText(b.ledger, ROOM), 'after four frames the room could not use');
    assert.equal(b.link.stats.handlerThrew, 0, 'a frame took the handler down with it');
    assertConserved(live, b.mux);
  } finally {
    b.destroy();
  }
});

test('J counts what changed while the room was CLOSED, and not the storm that opened it', () => {
  // The only honest lower bound on drift, and why it cannot come from the ledger's
  // frame count: the ledger does not know what a handshake is, so `frames` includes
  // the cold-storm SyncStep2 that delivers history this device's file already
  // reflects, which is the room catching up with itself, not drift. "Changed while
  // closed" means after this room's first completed handshake this session, while
  // nothing held a document for it. Whatever renders it must not use `frames`.
  const b = bench();
  try {
    b.mux.seed(ROOM, 'history the server had before anybody connected');
    const live = b.roster.ensure(ROOM);
    assert.ok(live.census().merged >= 1, 'the cold handshake delivered nothing');
    assert.equal(
      live.census().mergedSinceSync, 0,
      'a cold-storm answer delivering history the file already reflects was called drift',
    );

    b.mux.seed(ROOM, 'and a peer wrote after that. ');
    assert.equal(live.census().mergedSinceSync, 1, 'a change to a closed room was not counted');

    const hot = b.hydrate(live);
    const before = live.census().mergedSinceSync;
    const peer = b.mux.doc(ROOM).getText('content');
    peer.insert(peer.length, ' while it was open');
    assert.equal(
      live.census().mergedSinceSync, before,
      'a change to an OPEN room was counted as having changed while it was closed',
    );
    hot.drop();
  } finally {
    b.destroy();
  }
});

// ================================================================ the cold protocol

test('a cold room answers a SyncStep1 from its bytes, and uploads what it holds', () => {
  // The cold upload, with no document anywhere on this client. The room is cut
  // while a local edit is made, so the ledger holds bytes the server has never
  // seen; the reconnect's re-handshake carries them up, answered from
  // `RoomLedger.answerStep1` rather than from a `Y.Doc`.
  const b = bench();
  try {
    const live = b.roster.ensure(ROOM);
    const hot = b.hydrate(live);
    b.mux.cut(ROOM);
    hot.doc.getText('content').insert(0, 'typed while the room was cut');
    assert.equal(b.mux.text(ROOM), '', 'the cut did not cut, so nothing below is offline');
    hot.drop();                                            // evicted with an unsent edit

    assert.equal(ledgerText(b.ledger, ROOM), 'typed while the room was cut');
    b.mux.heal(ROOM);
    b.mux.dropSockets();
    assert.equal(live.outstanding, 0, 'the close did not reset the count');
    assert.equal(live.coldSynced, false, 'a room on a dead link still claimed a handshake');
    b.fire();                                              // the ladder dials again

    assert.equal(b.link.connected, true, 'the link never came back');
    assert.ok(live.census().answered >= 1, 'the cold room never answered the server');
    assert.equal(b.mux.text(ROOM), 'typed while the room was cut',
      'the edit the ledger was holding never reached the server');
    assert.equal(live.isHot, false, 'a document was built to do it');
    assert.equal(live.coldSynced, true, 'the re-handshake never completed');
  } finally {
    b.destroy();
  }
});

test('a SyncStep1 this client cannot decode is answered with nothing, and counted', () => {
  const b = bench();
  try {
    const live = b.roster.ensure(ROOM);
    const socket = b.socket();
    const before = socket.sent.filter((f) => f.room === ROOM).length;
    // The server writes its own SyncStep1 the first time a socket names a room, and
    // this cold room has already answered it: the case is about the next one.
    const answered = live.census().answered;

    live.onPayload(step1Frame(new Uint8Array([9, 9, 9, 9, 9])));

    assert.equal(live.census().refused, 1, 'a refusal was accounted as an answer');
    assert.equal(b.ledger.room(ROOM)!.answersRefused, 1, 'the ledger did not count the refusal');
    assert.equal(
      socket.sent.filter((f) => f.room === ROOM).length, before,
      'a state vector that would not decode was answered anyway',
    );
    // A SyncStep1 is a question, and the peer asks it again.
    live.onPayload(step1Frame(Y.encodeStateVector(new Y.Doc())));
    assert.equal(live.census().answered, answered + 1, 'the next honest question went unanswered');
  } finally {
    b.destroy();
  }
});

test('the count resets on close, so the next connect re-handshakes (I24)', () => {
  // The reset lives in this object, and nothing else would report its absence.
  // `MuxRoom.onLinkClose` detaches its ack without re-seeding, so an owner carrying
  // a stale non-zero across a reconnect writes no re-handshake at all: the room is
  // subscribed, the link is up, and it never syncs again, with no error anywhere.
  const b = bench({ deliveryMode: 'deferred' });
  try {
    const live = b.roster.ensure(ROOM);
    assert.equal(live.outstanding, 1, 'the cold handshake was not counted');

    // The socket dies with the question still unanswered, the state that strands a
    // room for ever if the count survives it.
    b.mux.dropSockets();
    assert.equal(live.outstanding, 0, 'a question that died with its socket is still counted');

    b.fire();
    assert.equal(b.link.connected, true, 'the link never came back');
    assert.equal(b.mux.step1sFrom(ROOM), 2, 'the room did not re-handshake on the new connection');
    assert.equal(live.outstanding, 1);
  } finally {
    b.destroy();
  }
});

test('a HOT room re-handshakes when the link comes back, and converges (I24)', () => {
  // The other arm of `onOpen`, which nothing else in this file exercises. A cold
  // room asks from the ledger; a hot one hands the connect to its tier, which
  // re-epochs the ack before it asks. Treating a hot room as cold would ask from the
  // ledger's state vector, behind the document by everything typed offline, and the
  // server would answer with history the document already has and never be told
  // what it lacks.
  const b = bench();
  try {
    const live = b.roster.ensure(ROOM);
    const hot = b.hydrate(live);
    assert.equal(hot.tier.synced, true);

    // A peer is in the room when the wire dies. The close has to reach the tier:
    // sweeping everybody else's awareness states is `MuxRoom.onLinkClose`'s job, and
    // an owner that kept the close to itself would leave every peer's cursor on this
    // user's screen until the awareness protocol's 30-second staleness sweep.
    // Pushed through the socket rather than at the handler, so the wire counts it
    // too: `assertConserved` compares this room's arrivals with the fake's.
    b.socket().push(ROOM, peerAwarenessFrame('Grace'));
    assert.equal(hot.awareness.getStates().size, 2, 'the peer never arrived');

    b.mux.dropSockets();
    assert.equal(hot.tier.synced, false, 'a room on a dead link still claimed a handshake');
    assert.equal(live.outstanding, 0, 'the close did not reset the count');
    assert.deepEqual(
      [...hot.awareness.getStates().keys()], [hot.doc.clientID],
      'a peer\'s cursor outlived the connection it arrived on',
    );

    // Both sides move while the wire is gone.
    hot.doc.getText('content').insert(0, 'typed offline. ');
    const peer = b.mux.doc(ROOM).getText('content');
    peer.insert(peer.length, 'and a peer wrote too.');

    b.fire();
    assert.equal(b.link.connected, true, 'the link never came back');
    assert.equal(hot.tier.synced, true, 'the hot room never re-handshaked');
    // Convergence, not a chosen order. Two clients inserted concurrently at opposite
    // ends of an empty document, and which one Yjs puts first depends on a
    // `clientID` that is random per `Y.Doc`. Asserting one order would be flaky and
    // say nothing about the reconnect; what matters is that both edits survived and
    // all three copies agree.
    const converged = hot.doc.getText('content').toString();
    assert.ok(converged.includes('typed offline. '), 'the offline edit did not survive');
    assert.ok(converged.includes('and a peer wrote too.'), 'the peer\'s edit did not survive');
    assert.equal(b.mux.text(ROOM), converged,
      'the server never received what was typed offline');
    assert.equal(ledgerText(b.ledger, ROOM), converged,
      'the ledger stopped recording across the reconnect');
    assert.equal(b.mux.openCount(ROOM), 2, 'a genuine reconnect did not reopen the room');
    assertConserved(live, b.mux);
    hot.drop();
  } finally {
    b.destroy();
  }
});

test('a hot room can still PROVE something after a reconnect', async () => {
  // The half `synced` does not cover, which passes every convergence assertion in
  // the case above. `MuxRoom.onLinkOpen` builds a fresh `RoomSocketView` and
  // notifies the ack, which is how `ProviderAck` follows the new socket and
  // re-epochs; `onLinkClose` leaves it holding nothing. An owner that handled a hot
  // room's connect as cold would re-handshake from the ledger's state vector, which
  // equals the document's, so the text converges, and the ack would never be
  // re-attached. The room would then sync and never confirm a flush again: not a
  // premature confirmation but a publish that can never be recorded.
  const b = bench();
  try {
    const live = b.roster.ensure(ROOM);
    const hot = b.hydrate(live);
    assert.equal(await hot.tier.flush(2_000), true, 'a flush failed before anything went wrong');

    b.mux.dropSockets();
    b.fire();
    assert.equal(b.link.connected, true, 'the link never came back');

    hot.doc.getText('content').insert(0, 'published after the reconnect');
    assert.equal(
      await hot.tier.flush(2_000), true,
      'the room converges but can no longer prove anything: the ack never followed '
      + 'the new socket',
    );
    hot.drop();
  } finally {
    b.destroy();
  }
});

// ================================================================ a swap that throws

test('a cold room asked to open TWICE on one connection asks once (I17)', () => {
  // `onOpen` may fire more than once per connection, and the handler has to be
  // idempotent about questions. `MuxLink.subscribe` fires it synchronously for a
  // room joining a live link and again on every later connect, and subscribe-all's
  // pacing window is a second caller, re-asking for a room whose slot came round.
  // Two SyncStep1s on one wire are indistinguishable coming back, so the second one
  // costs the ack every way of telling the replies apart.
  //
  // The room is held so the first question stays unanswered, the only state in
  // which the guard has anything to do.
  const b = bench();
  try {
    b.mux.hold(ROOM);
    const live = b.roster.ensure(ROOM);
    assert.equal(b.mux.step1sFrom(ROOM), 1, 'the cold handshake never went');
    assert.equal(live.outstanding, 1);

    live.onOpen();
    live.onOpen();

    assert.equal(
      b.mux.step1sFrom(ROOM), 1,
      'a cold room asked again while its own question was still unanswered',
    );
    assert.equal(live.outstanding, 1, 'and counted questions it did not write');

    // Once the answer lands it asks again when told to: the guard is about an
    // outstanding question, not about having asked once.
    b.mux.release(ROOM);
    assert.equal(live.outstanding, 0, 'the answer did not retire the question');
    live.onOpen();
    assert.equal(b.mux.step1sFrom(ROOM), 2, 'a cold room with nothing outstanding stayed silent');
  } finally {
    b.destroy();
  }
});

test('a hydrate that cannot parse its bytes resets the row, counts, and stays subscribed', () => {
  // The double is the instrument. The ledger only accepts bytes a document accepts,
  // so this state is unreachable from a healthy row; it is what a torn persisted
  // cache would produce. A ledger that hands back bytes no document will take is the
  // only way to reach the branch, and the branch has to be reachable or its counter
  // is decoration.
  class TornLedger extends RoomLedger {
    torn = new Set<string>();
    bytes(room: string): Uint8Array {
      if (this.torn.has(room)) return new Uint8Array([0, 2, 9, 9, 9]);
      return super.bytes(room);
    }
  }
  const rows = new TornLedger(TUNING);
  const b = bench({}, rows);
  try {
    const live = b.roster.ensure(ROOM);
    b.mux.seed(ROOM, 'history the row is about to lose');
    assert.equal(ledgerText(rows, ROOM), 'history the row is about to lose');

    rows.torn.add(ROOM);
    const doc = new Y.Doc();
    assert.throws(
      () => live.attach(doc, () => { throw new Error('the tier must never be built'); }),
      'a hydrate that could not parse its bytes was reported as a success',
    );
    doc.destroy();

    assert.equal(live.census().hydrateFailed, 1, 'the failure was not counted');
    assert.equal(rows.room(ROOM)!.resets, 1, 'the row was kept, so the next handshake seeds');
    assert.equal(live.isHot, false, 'the room is hot with no document');
    assert.equal(b.link.roomCount, 1, 'the frame stream was torn down with the hydrate');
    assert.equal(b.mux.leavesFor(ROOM), 0, 'a failed hydrate left the room');

    // The next handshake asks from an empty state vector: a full re-download, never
    // a seed.
    rows.torn.delete(ROOM);
    assert.deepEqual([...rows.bytes(ROOM)], [...EMPTY_UPDATE], 'the row was not reset');
    b.mux.dropSockets();
    b.fire();
    const asked = step1Bodies(b.socket(), ROOM);
    assert.deepEqual(
      [...asked[asked.length - 1]!], [...Y.encodeStateVector(new Y.Doc())],
      'the room re-handshaked from a state vector it could not justify',
    );

    // And it recovers: the server sends everything again.
    assert.equal(ledgerText(rows, ROOM), 'history the row is about to lose');
  } finally {
    b.destroy();
  }
});

test('an eviction whose encode throws folds, counts, and costs no bytes', () => {
  const b = bench();
  try {
    const live = b.roster.ensure(ROOM);
    const hot = b.hydrate(live, 'typed and then unencodable');

    // A real document with a real history whose encoder refuses, the same shape the
    // ledger's own harness uses, so the branch is reached through the call
    // `reconcileFromDoc` actually makes rather than through a duck-typed stand-in.
    const store = hot.doc.store;
    Object.defineProperty(hot.doc, 'store', {
      configurable: true,
      get(): never { throw new Error('the store is torn'); },
    });
    live.detach();
    Object.defineProperty(hot.doc, 'store', { configurable: true, value: store, writable: true });
    hot.awareness.destroy();
    hot.doc.destroy();

    const row = b.ledger.room(ROOM)!;
    assert.equal(row.evictFallbacks, 1, 'the refusal was not counted');
    assert.equal(row.divergences, 0, 'a refusal was called a divergence');
    assert.equal(ledgerText(b.ledger, ROOM), 'typed and then unencodable',
      'a refused encode cost the room its bytes');

    const back = b.hydrate(live);
    assert.equal(back.doc.getText('content').toString(), 'typed and then unencodable');
    back.drop();
  } finally {
    b.destroy();
  }
});

test('a second hydrate of a room that is already hot is refused', () => {
  // The registry's guarantee, one level up: a room that already has a document
  // cannot be given a second one. `attach` is not a subscribe, so `MuxLink.subscribe`
  // cannot refuse it; `attach` has to.
  const b = bench();
  try {
    const live = b.roster.ensure(ROOM);
    const hot = b.hydrate(live);
    const second = new Y.Doc();
    assert.throws(
      () => live.attach(second, () => { throw new Error('the tier must never be built'); }),
      /already subscribed/,
      'a second document was hydrated onto a live room',
    );
    second.destroy();
    assert.equal(live.census().hydrates, 1);
    hot.drop();
  } finally {
    b.destroy();
  }
});

// ================================================================ through the registry

test('the registry path is master\'s wire: one leave at refcount zero, and a warmer re-open', async () => {
  const mux = new FakeMux();
  const link = new MuxLink({
    serverUrl: 'ws://host:1234', serverKey: 'sk', workspaceId: 'ws-1',
    openSocket: mux.openSocket,
  });
  const transport = new MuxRoomTransport(link);
  const registry = new RoomRegistry(transport);
  link.connect();
  try {
    const first = registry.acquire(ROOM);
    first.doc.getText('content').insert(0, 'what the user typed');
    assert.equal(registry.liveDocs(ROOM), 1);
    assert.equal(registry.docsBuilt(ROOM), 1);
    assert.deepEqual(link.roomNames(), [ROOM], 'one subscription');

    first.release();
    assert.equal(registry.liveDocs(ROOM), 0, 'the document outlived its last borrower');
    assert.deepEqual(link.roomNames(), [], 'the subscription outlived every borrower');
    assert.equal(mux.leavesFor(ROOM), 1, 'refcount zero did not leave the room');
    assert.equal(transport.roster.census().rooms, 0, 'the roster kept a room it had left');
    assert.equal(transport.roster.census().left, 1);

    // And it comes back with the bytes it had; `docsBuilt` counts a room that went
    // to zero and was asked for again.
    const second = registry.acquire(ROOM);
    assert.equal(registry.docsBuilt(ROOM), 2, 'the leak detector stopped detecting');
    assert.equal(second.doc.getText('content').toString(), 'what the user typed',
      're-acquiring a room lost what was in it');
    assert.equal(second.synced, true);
    assert.equal(mux.openCount(ROOM), 2, 'the room was left, so the server opened it again');
    second.release();
  } finally {
    registry.destroy();
    link.destroy();
  }
});

test('a hot room and a cold room on one link do not reach each other', () => {
  const b = bench();
  try {
    const hotRoom = b.roster.ensure(ROOM);
    const coldRoom = b.roster.ensure(OTHER);
    const hot = b.hydrate(hotRoom);

    b.mux.seed(ROOM, 'for the hot one');
    b.mux.seed(OTHER, 'for the cold one');

    assert.equal(hot.doc.getText('content').toString(), 'for the hot one');
    assert.equal(ledgerText(b.ledger, ROOM), 'for the hot one');
    assert.equal(ledgerText(b.ledger, OTHER), 'for the cold one');
    assert.equal(coldRoom.isHot, false);
    assertConserved(hotRoom, b.mux);
    assertConserved(coldRoom, b.mux);
    hot.drop();
  } finally {
    b.destroy();
  }
});

// ================================================================ zero disk writes

test('the whole switchover writes no device state and touches no file', async () => {
  const written: string[] = [];
  const port: StatePort = {
    read: async () => null,
    write: async (_key, data) => { written.push(data); },
  };
  const state = new DeviceState(port, 'device-1', 'ws-1', () => 1_700_000_000_000, 0);
  const vault = new FakeVault();
  const before = JSON.stringify(state.data);

  const b = bench();
  try {
    const live = b.roster.ensure(ROOM);
    for (let i = 0; i < 12; i++) {
      const hot = b.hydrate(live);
      hot.doc.getText('content').insert(hot.doc.getText('content').length, `cycle ${i}. `);
      b.mux.seed(ROOM, `peer ${i}. `);
      hot.drop();
    }
    assert.ok(b.ledger.census().bytes > 0, 'twelve cycles left the ledger with nothing in it');
  } finally {
    b.destroy();
  }

  assert.equal(JSON.stringify(state.data), before, 'the switchover moved something into state.data');
  assert.deepEqual(written, [], 'a read-only slice reached the device-state port');
  assert.deepEqual(
    vault.calls.filter((c) => c.op !== 'stat' && c.op !== 'read' && c.op !== 'list'), [],
    'a read-only slice wrote to the vault',
  );
});

// ================================================================ the source rule

/**
 * The bodies of `attach` and `detach` may contain no suspension point and no
 * leave.
 *
 * A source rule rather than a behaviour test, because the property is that the
 * switch has no interior: no instant between two of its statements at which the
 * room is neither cold nor hot and a frame could land. A behaviour test can only
 * say no frame landed in the interleavings it wrote. One `await` added for a good
 * reason, such as a persisted ledger read, would bring the whole class back and
 * pass every case in this file.
 */
test('attach and detach contain no await, no timer and no unsubscribe', () => {
  const source = readFileSync(fileURLToPath(new URL('./LiveRoom.ts', import.meta.url)), 'utf8');
  for (const name of ['attach', 'detach']) {
    const start = source.indexOf(`\n  ${name}(`);
    assert.ok(start > 0, `LiveRoom no longer declares ${name}`);
    const open = source.indexOf('{', start);
    let depth = 0;
    let end = open;
    for (let i = open; i < source.length; i++) {
      if (source[i] === '{') depth += 1;
      else if (source[i] === '}') {
        depth -= 1;
        if (depth === 0) { end = i; break; }
      }
    }
    const body = source.slice(open, end + 1);
    assert.ok(body.length > 20, `${name}'s body was not found`);
    for (const forbidden of ['await ', '.then(', 'queueMicrotask', 'setTimeout', 'unsubscribe']) {
      assert.equal(
        body.includes(forbidden), false,
        `${name} contains "${forbidden}". A switch with a suspension point has an `
        + 'interior, and a frame that lands in it belongs to neither tier; an '
        + 'unsubscribe there is the link holding no handler for a room this client '
        + 'still wants every frame for.',
      );
    }
  }
});

/**
 * `MuxRoom.onPayload` reaches its socket view on every path that got past the
 * destroyed guard, so the ack sees a frame the document handler could not finish.
 *
 * `LiveRoom`'s `outstandingStep1s` and `ProviderAck`'s `unanswered` must agree
 * about what this wire is carrying. Both parse the same raw payload and neither
 * consults the other, so the only thing that can separate them is a path through
 * `onPayload` that reaches one and not the other, such as a `return` in the catch:
 * the owner retires its question above the delegation and the ack never sees the
 * frame.
 *
 * The server's Step2 answers the outstanding Step1 positionally whether or not its
 * body is usable, so the owner is right to retire the question, and such a path
 * would leave the ack holding an `unanswered` that had been answered and missing
 * the `step2` that answered it. `flush` targets `step2 + unanswered + 1`, so every
 * later flush on that connection would stall until a reconnect re-seeds or another
 * SyncStep2 arrives (the two errors cancel in the target and `unanswered` floors at
 * 0). That is the safe end: nothing confirms early.
 *
 * No frame can demonstrate it. On y-protocols 1.0.6 `readSyncStep2` swallows its
 * own errors, so the only payloads that throw out of `readSyncMessage` are ones
 * `LiveRoom` retires nothing for. A behaviour test would prove nothing; a rule
 * about the shape does, and it still holds if y-protocols stops swallowing.
 *
 * The rule is "exactly one return", not "no return in the catch", because the
 * property is about every path.
 */
test('MuxRoom.onPayload has one early return, and every other path reaches the view', () => {
  const source = readFileSync(fileURLToPath(new URL('./MuxRoom.ts', import.meta.url)), 'utf8');
  const start = source.indexOf('\n  onPayload(');
  assert.ok(start > 0, 'MuxRoom no longer declares onPayload');
  const open = source.indexOf('{', start);
  let depth = 0;
  let end = open;
  for (let i = open; i < source.length; i++) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) { end = i; break; }
    }
  }
  const body = source.slice(open, end + 1);
  assert.ok(body.length > 200, 'onPayload\'s body was not found');

  // The rule reads the code, not the comments: prose about a return is not one.
  const code = body.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  const returns = code.match(/\breturn\b/g) ?? [];
  assert.equal(
    returns.length, 1,
    `onPayload has ${returns.length} returns. Only the destroyed guard may leave early: `
    + 'any other one skips `view.deliver`, and a frame the ack never saw is a question '
    + 'the ack still believes is outstanding while its owner has already retired it.',
  );

  const guard = code.indexOf('if (this.destroyed) return;');
  const tried = code.indexOf('try {');
  const caught = code.indexOf('} catch {');
  const delivered = code.indexOf('this.view?.deliver(payload);');
  assert.ok(guard > 0 && guard < tried, 'the one return is not the destroyed guard');
  assert.ok(caught > 0, 'onPayload no longer contains the catch this rule is about');
  assert.ok(
    delivered > caught,
    'the view is no longer delivered to after the catch, so a payload the handler could '
    + 'not finish reaches the document\'s half of the wire and not the ack\'s',
  );
});

test('the cold tier is reachable, from exactly the files that own it', () => {
  // The ledger is reached through these three files and no others. A consumer that
  // reached it directly would be a second reader of a room's bytes with no
  // subscription behind it.
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const importers = ['src/sync/LiveRoom.ts', 'src/sync/RoomRoster.ts', 'src/sync/MuxRoomTransport.ts']
    .filter((rel) => /from\s*['"][^'"]*RoomLedger(\.ts)?['"]/.test(readFileSync(root + rel, 'utf8')));
  assert.deepEqual(importers, [
    'src/sync/LiveRoom.ts', 'src/sync/RoomRoster.ts', 'src/sync/MuxRoomTransport.ts',
  ], 'the cold tier is not wired through the three files that own it');
});

// ================================================================ the census

test('the roster leaves at refcount zero today, and the flag is the only thing that changes it', () => {
  const b = bench();
  try {
    const live = b.roster.ensure(ROOM);
    const hot = b.hydrate(live, 'held while the flag is false');
    hot.awareness.destroy();
    b.roster.evict(ROOM);
    hot.doc.destroy();

    assert.equal(b.mux.leavesFor(ROOM), 1, 'refcount zero did not leave the room');
    assert.equal(b.roster.get(ROOM), undefined, 'the roster kept a room it had left');
    assert.equal(b.roster.census().left, 1);

    // The same call with the flag set keeps the room: that one flag is the whole of
    // subscribe-all's wire change.
    b.roster.keepPastZero = true;
    const second = b.roster.ensure(ROOM);
    const warm = b.hydrate(second);
    warm.awareness.destroy();
    b.roster.evict(ROOM);
    warm.doc.destroy();

    assert.equal(b.mux.leavesFor(ROOM), 1, 'the flag did not stop the leave');
    assert.equal(b.roster.get(ROOM), second, 'the room was dropped with the flag set');
    assert.equal(second.isHot, false, 'the evict did not evict');
    assert.equal(b.roster.census().cold, 1);
  } finally {
    b.destroy();
  }
});

test('a cold room says nothing when the link probes, and a hot one answers', () => {
  const b = bench();
  try {
    const live = b.roster.ensure(ROOM);
    const socket = b.socket();

    const coldMark = socket.sent.filter((f) => f.room === ROOM).length;
    live.onProbe();
    assert.equal(
      socket.sent.filter((f) => f.room === ROOM).length, coldMark,
      'a cold room answered the probe, which it has no awareness to answer with',
    );

    const hot = b.hydrate(live);
    hot.awareness.setLocalState({ user: { name: 'Ada' } });
    const hotMark = socket.sent.filter((f) => f.room === ROOM).length;
    const questionsBefore = subTags(socket, ROOM).filter((t) => t === 0).length;
    live.onProbe();
    assert.equal(
      subTags(socket, ROOM).filter((t) => t === 0).length, questionsBefore,
      'the probe put a question on the wire, which is what I17 refuses',
    );
    const written = socket.sent.filter((f) => f.room === ROOM).slice(hotMark);
    assert.equal(written.length, 1, 'a hot room said nothing the server would answer');
    assert.equal(written[0]!.payload[0], MESSAGE_AWARENESS, 'the probe was not the awareness echo');

    // Two questions per open is the fake's synchronous delivery, not a defect, and
    // the one place this fake differs from the production ordering. In
    // `'immediate'` the cold handshake is answered inside `ensure`, so `outstanding`
    // is back to zero when `attach` runs and the hot tier asks its own; over a real
    // socket, and in `'deferred'`, the cold answer cannot have arrived yet and the
    // hot tier writes nothing, as the first two cases in this file assert. What the
    // probe may not do, on either ordering, is add one.
    const questions = subTags(socket, ROOM).filter((t) => t === 0).length;
    assert.equal(questions, 2, 'the open asked something other than the two handshakes');
    hot.drop();
  } finally {
    b.destroy();
  }
});

// ================================================================ the hot path's cost

/**
 * The ledger's counters say what the bytes did (frames, folded, malformed,
 * compactions) and nothing about what a call cost, so a hot room paying a full
 * hydrate-and-encode of its own history on the UI thread every `compactFrames`
 * frames would pass all of them. The two cases below measure the cost, with two
 * different kinds of instrument:
 *
 *  * `scratchDocs` is deterministic and names the expensive line itself. It holds
 *    the rule and cannot flake.
 *  * the budget case is a clock, for a regression that makes a keystroke slow
 *    without building a document, which the counter would not see. It is
 *    self-calibrating: the same room and keystrokes, timed with the compaction
 *    schedule armed and with it out of reach, so the machine cancels out.
 */

/** Deterministic PRNG, so a fragmented history is the same one every run. */
function seededRandom(seed: number): () => number {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
}

/**
 * A fragmented history, merged the way `fold` merges one: a bulk body, then
 * scattered single-character inserts and deletes, each its own frame.
 *
 * Fragmented, not merely big: `Y.mergeUpdates` does not garbage-collect, so a blob
 * built this way keeps every split item and costs what a real room's row costs
 * between compactions. A history of the same length built by appending at the end
 * compacts to almost nothing and would let both cases below pass whatever the code
 * did.
 */
function fragmentedHistory(ops: number, seed: number): Uint8Array {
  const doc = new Y.Doc();
  try {
    const random = seededRandom(seed);
    const text = doc.getText('content');
    let batch: Uint8Array[] = [];
    doc.on('update', (update: Uint8Array) => { batch.push(update); });

    text.insert(0, 'Lorem ipsum dolor sit amet, consectetur adipiscing elit. '.repeat(20));
    let merged = Y.mergeUpdates(batch);
    batch = [];
    for (let n = 0; n < ops; n++) {
      const length = text.length;
      const at = Math.floor(random() * Math.max(1, length));
      if (random() < 0.42 && length > 200) text.delete(Math.min(at, length - 1), 1);
      else text.insert(Math.min(at, length), String.fromCharCode(97 + Math.floor(random() * 26)));
      if (batch.length >= 1_000) { merged = Y.mergeUpdates([merged, ...batch]); batch = []; }
    }
    return Y.mergeUpdates([merged, ...batch]);
  } finally {
    doc.destroy();
  }
}

test('I26: a room a document is holding builds no transient document, for its own frames or a peer\'s', () => {
  // Small thresholds so the compaction's frame trigger is reachable inside a test;
  // the shipped 500 is `LEDGER_COMPACT_FRAMES` and the boundary is the same.
  const rows = new RoomLedger({ compactFrames: 20, compactRatio: 4, foldPendingMax: 20 });
  const b = bench({}, rows);
  try {
    const live = b.roster.ensure(ROOM);
    const hot = b.hydrate(live);

    // Well past the frame trigger, from both directions: the append that schedules
    // a compaction is the same for this client's keystrokes and a peer's.
    const mine = hot.doc.getText('content');
    for (let i = 0; i < 120; i++) mine.insert(mine.length, 'x');
    const peer = b.mux.doc(ROOM).getText('content');
    for (let i = 0; i < 120; i++) peer.insert(peer.length, 'y');

    const row = rows.room(ROOM)!;
    assert.ok(
      row.frames > 20 * 4,
      `the room never reached the trigger at all: ${row.frames} frames against a threshold of 20`,
    );
    assert.equal(
      row.scratchDocs, 0,
      'a room with a document built a transient document to compact from — a fold plus a '
      + 'hydrate-and-encode of the whole history, on the thread the keystroke is waiting on',
    );

    // The eviction reconcile IS the compaction, and it needs no second document.
    hot.drop();
    const evicted = rows.room(ROOM)!;
    assert.equal(evicted.scratchDocs, 0, 'the eviction built one as well');
    assert.ok(
      evicted.compactions + evicted.compactionsVain > 0,
      'nothing compacted the room at eviction either, so the schedule was not deferred but lost',
    );

    // And the cold schedule is untouched, which makes this a deferral rather than a
    // deletion: the same frame stream on the same room, with no document holding
    // it, does build them.
    for (let i = 0; i < 120; i++) peer.insert(peer.length, 'z');
    assert.ok(
      rows.room(ROOM)!.scratchDocs > 0,
      'a COLD room stopped compacting: I26 has no other way to reach a room with no document',
    );
  } finally {
    b.destroy();
  }
});

test('I26: a keystroke on a hot room costs the same whether or not a compaction was due', () => {
  // Self-calibrating, because an absolute millisecond budget flakes on somebody
  // else's machine. Both arms are the same room typing the same keystrokes over the
  // same fragmented row; the only difference is whether `compactFrames` is close
  // enough to fire. The fold, the document, the socket and the garbage collector
  // are in both, so the ratio measures the compaction and nothing else.
  //
  // At 24,000 ops (~240 KB) the ratio sits near 1.0 when the hot path skips the
  // schedule, and at 1.8-3.1 when it compacts from a transient document. The
  // ceiling is 2.0.
  //
  // The statistic is the minimum of five rounds. `node --test` runs the suite's
  // files concurrently, so any sample can be inflated by another file's work on
  // this core, and an inflated sample on one arm makes the ratio meaningless. A
  // timing sample is only ever too high, never too low, so the minimum is the
  // estimate that converges; three rounds are not enough under a full-suite run. Do
  // not lower the round count to make the file faster.
  const history = fragmentedHistory(24_000, 12_345);
  assert.ok(
    history.byteLength > 100 * 1024,
    `the fragmented history is only ${history.byteLength} B — too small to time anything`,
  );

  /** One arm: seed the row, hydrate, type, and report what the typing cost. */
  const arm = (compactFrames: number): { ms: number; scratchDocs: number } => {
    const rows = new RoomLedger({ compactFrames, compactRatio: 4, foldPendingMax: 100 });
    rows.append(ROOM, history);
    rows.fold(ROOM);
    const b = bench({}, rows);
    try {
      const hot = b.hydrate(b.roster.ensure(ROOM));
      const text = hot.doc.getText('content');
      const random = seededRandom(777);
      const started = performance.now();
      for (let i = 0; i < 300; i++) {
        text.insert(Math.min(text.length, Math.floor(random() * text.length)), 'x');
      }
      const ms = performance.now() - started;
      const scratchDocs = rows.room(ROOM)!.scratchDocs;
      hot.drop();
      return { ms, scratchDocs };
    } finally {
      b.destroy();
    }
  };

  // Alternated, so a slow patch on the machine cannot land on one arm only.
  let idle = Infinity;
  let armed = Infinity;
  let scratchDocs = 0;
  for (let round = 0; round < 5; round++) {
    idle = Math.min(idle, arm(Number.MAX_SAFE_INTEGER).ms);
    const hot = arm(100);
    armed = Math.min(armed, hot.ms);
    scratchDocs += hot.scratchDocs;
  }

  assert.equal(
    scratchDocs, 0,
    'the armed arm built a transient document, so the ratio below is measuring the defect',
  );
  assert.ok(
    armed <= idle * 2.0,
    `typing cost ${armed.toFixed(1)} ms with the compaction schedule armed against `
    + `${idle.toFixed(1)} ms with it out of reach (ratio ${(armed / idle).toFixed(2)}, ceiling 2.00). `
    + 'A hot room is paying for a schedule that belongs to rooms with no document.',
  );
});

test('I26: a held row still has a cap, and it is under it after a long hot session', () => {
  // The two cases above say a hot room builds no transient document and that a
  // keystroke is cheap; neither says how big the row got, and both pass with a held
  // row bounded by nothing. Skip both compaction triggers (frame count and size
  // ratio) and `lastCompactedBytes` stays 0 while the note is open: no baseline, so
  // no cap, and the row grows with the session. The first assertion below fails
  // then, on a number rather than a duration, so it cannot flake.
  //
  // A fresh note, so the baseline is the one the hold arms rather than one an
  // earlier cold compaction left. A note created and immediately opened has never
  // been compacted, which is the case a seeded row cannot reach.
  const rows = new RoomLedger(TUNING);
  const b = bench({}, rows);
  try {
    const hot = b.hydrate(b.roster.ensure(ROOM));
    const text = hot.doc.getText('content');
    const random = seededRandom(31_337);
    for (let i = 0; i < 6_000; i++) {
      text.insert(Math.min(text.length, Math.floor(random() * Math.max(1, text.length))), 'x');
    }

    const row = rows.room(ROOM)!;
    assert.ok(
      row.lastCompactedBytes > 0,
      `after 6,000 keystrokes the held row is ${row.bytes} B with no baseline at all. `
      + 'I26\'s size trigger is disarmed without one, so this row has no cap: it is '
      + 'bounded only by how long the note stays open.',
    );
    assert.ok(
      row.bytes <= TUNING.compactRatio * row.lastCompactedBytes,
      `the held row is ${row.bytes} B against a ${row.lastCompactedBytes} B baseline, `
      + `which is past ${TUNING.compactRatio}x — the cap is armed and was not honoured`,
    );
    assert.ok(
      row.compactions + row.compactionsVain + row.compactionsDeferred > 0,
      'the trigger never came round in 6,000 keystrokes, so the two assertions above '
      + 'are true of a row nothing ever checked and this case proves nothing',
    );
    assert.equal(
      row.scratchDocs, 0,
      'the cap was honoured by building a transient document on the keystroke thread, '
      + 'which is the cost the hold exists to remove — a held row compacts from the '
      + 'document it already has',
    );
    hot.drop();
  } finally {
    b.destroy();
  }
});

/** The text a row is holding, which a state vector cannot tell you. */
function rowText(rows: RoomLedger, room: string): string {
  const doc = new Y.Doc();
  try {
    Y.applyUpdate(doc, rows.bytes(room));
    return doc.getText('content').toString();
  } finally {
    doc.destroy();
  }
}

test('I25: a peer\'s DELETE-only frame at a due held fold does not resurrect what it deleted', () => {
  // Asserts the text and never the state vectors. In Yjs a state vector covers
  // struct clocks only and says nothing about the delete set; a frame that only
  // deletes carries no structs and moves no clock, so
  // `sameBytes(sv(compact), sv(row.bytes))` passes over a row and a document that
  // hold different text, with every ledger counter green. Only comparing what the
  // two sides say can see it.
  //
  // The shape is the ordinary one: `LiveRoom.onPayload` appends to the ledger
  // before it delegates (that ordering is what keeps a frame from being lost and
  // must not move), so a fold triggered by a remote frame that ran before the tier
  // applied it would be one frame ahead of the document. On a delete-only frame
  // that frame is invisible to the check, and the row would be replaced by the
  // document's encoding without the deletion the row had just journaled. That row
  // is what `attach` hydrates the next open from and what `answerColdStep1` serves
  // a peer's Step1 from, so the deleted text would come back on an offline reopen
  // and on a peer's fresh device, until a server Step2 re-delivered the whole
  // delete set.
  //
  // The row has to be the bigger of the two, or the compaction is declined and the
  // case proves nothing. One bulk insert and a long run of single-character frames
  // does it: the document merges the run into one item and the row's
  // `mergeUpdates` keeps every frame's item split, so the document's encoding is
  // the smaller one and taking it is the right call, which is why the loss is
  // silent. (A deletion-heavy history inverts the ratio, the row wins, and the vain
  // branch keeps it; this case must not accidentally be that one.)
  // `compactRatio: 1` puts the size trigger within reach of one fold; the frame
  // trigger is out of reach, and a held row does not use it in any case.
  const rows = new RoomLedger({
    compactFrames: Number.MAX_SAFE_INTEGER, compactRatio: 1, foldPendingMax: 300,
  });
  const b = bench({}, rows);
  try {
    const live = b.roster.ensure(ROOM);
    const hot = b.hydrate(live);

    // A peer on the same room, writing what the server would really relay.
    const peer = new Y.Doc();
    const outbound: Uint8Array[] = [];
    peer.on('update', (update: Uint8Array) => { outbound.push(update); });
    const relay = (): void => {
      while (outbound.length > 0) b.socket().push(ROOM, updateFrame(outbound.shift()!));
    };
    const peerText = peer.getText('content');

    // One bulk paragraph, then keystrokes until the row is one frame short of a
    // fold, counted off the row rather than a loop: the handshake's own SyncStep2
    // is an append like any other, and an off-by-one here would put the delete on
    // an ordinary frame and pass vacuously.
    peerText.insert(0, 'A'.repeat(4_000));
    relay();
    while (rows.room(ROOM)!.pending < 299) {
      peerText.insert(peerText.length, 'z');
      relay();
    }
    assert.equal(
      rows.room(ROOM)!.pending, 299,
      'the fold did not land where this case puts it, so the delete below is an ordinary '
      + `frame (frames ${rows.room(ROOM)!.frames}, folded ${rows.room(ROOM)!.folded})`,
    );

    const before = rows.room(ROOM)!;
    const compactionsBefore = before.compactions;

    // The three hundredth: the peer deleting the whole paragraph, a frame with no
    // structs at all, so it moves no clock and no state vector.
    peerText.delete(0, 4_000);
    assert.equal(outbound.length, 1, 'the peer wrote more than the one frame this case drives');
    assert.equal(
      Y.decodeUpdate(outbound[0]!).structs.length, 0,
      'the frame carries structs, so it moves the state vector and the check would '
      + 'have caught it — this case is then not about a delete-only frame',
    );
    relay();

    const after = rows.room(ROOM)!;
    assert.equal(
      after.compactions, compactionsBefore + 1,
      `the fold on the delete frame did not compact (compactions ${after.compactions}, `
      + `deferred ${after.compactionsDeferred}, vain ${after.compactionsVain}), so the `
      + 'replacement this case is about never happened and nothing below is being tested',
    );
    assert.equal(
      rowText(rows, ROOM), hot.doc.getText('content').toString(),
      'the row and the document hold different TEXT after a compaction that both of '
      + 'their state vectors agreed about. A state vector covers struct clocks and '
      + 'not the delete set, so "equal state vectors" is not "the same state".',
    );
    hot.drop();
  } finally {
    b.destroy();
  }
});

test('I26: the held cap lands in an ALL-REMOTE session, measured against a real compaction', () => {
  // A cap that only ever re-arms looks like a cap that works, and this case tells
  // them apart. `rearm` moves `lastCompactedBytes` to the size the row kept on every
  // branch, a stand-down included, so `bytes <= ratio x lastCompactedBytes` reads
  // satisfied while nothing has ever compacted; the case above is true of such a
  // row. So the baseline here is the size a real compaction produced, sampled as it
  // happens, and the re-armed number is never used.
  //
  // If the fold runs before the tier has applied the frame that triggered it,
  // every attempt on a room only peers type into stands down, and the cap is
  // vacuous in exactly that session.
  const rows = new RoomLedger(TUNING);
  const b = bench({}, rows);
  try {
    const live = b.roster.ensure(ROOM);
    const hot = b.hydrate(live);

    const peer = new Y.Doc();
    Y.applyUpdate(peer, rows.bytes(ROOM));
    const outbound: Uint8Array[] = [];
    peer.on('update', (update: Uint8Array) => { outbound.push(update); });
    const peerText = peer.getText('content');
    peerText.insert(0, 'a note nobody on this device is typing into. ');

    // The peer appends rather than scatters, so the compaction is worth taking.
    // Scattered edits give a document encoding bigger than the merged row (the
    // inverted ratio counted as `vain`), and against that `compactions > 0` would be
    // untrue of correct code. Adding to the end of a shared note is the ordinary
    // remote session in which the cap has work to do: the document merges the run
    // into one item and the row keeps every frame's item split.
    let compactions = 0;
    /** The size the last real compaction left, which no stand-down can move. */
    let baseline = 0;
    for (let i = 0; i < 6_000; i++) {
      peerText.insert(peerText.length, 'x');
      while (outbound.length > 0) b.socket().push(ROOM, updateFrame(outbound.shift()!));
      const row = rows.room(ROOM)!;
      if (row.compactions > compactions) {
        compactions = row.compactions;
        baseline = row.bytes;
      }
    }

    const row = rows.room(ROOM)!;
    assert.ok(
      row.compactions > 0,
      `6,000 frames a peer typed produced ${row.compactions} compactions and `
      + `${row.compactionsDeferred} stand-downs, and the row is ${row.bytes} B against a `
      + `re-armed ${row.lastCompactedBytes} B. The cap is not holding this row down; it `
      + 'is following it up.',
    );
    assert.ok(
      row.bytes <= TUNING.compactRatio * baseline,
      `the row is ${row.bytes} B against the ${baseline} B a real compaction left, which is `
      + `past ${TUNING.compactRatio}x`,
    );
    assert.ok(
      row.compactionsDeferred <= 1,
      `${row.compactionsDeferred} held compactions stood down in a session where every `
      + 'frame was already in the document by the time the schedule ran. A stand-down '
      + 'is the row and the document disagreeing, and after the ordering fix that is '
      + 'a defect rather than the ordinary case.',
    );
    assert.equal(row.scratchDocs, 0, 'a held row built a transient document');
    assert.equal(
      rowText(rows, ROOM), hot.doc.getText('content').toString(),
      'the row and the document hold different text after 6,000 peer frames',
    );
    hot.drop();
  } finally {
    b.destroy();
  }
});

test('I26: reopening a note that grew while it was closed compacts at the open, not one frame later', () => {
  // The one moment the held schedule is driven by something other than a frame.
  // Every other held compaction runs after the tier has applied the frame that
  // triggered it, so the row and the document hold the same state and the check
  // means what it says. A row that grew while the note was closed arrives at the
  // open already past the ratio; if nothing compacts it there, the first frame finds
  // the trigger already true with that frame appended and not yet folded, so the row
  // is behind the document, the vectors disagree, and the attempt stands down and
  // re-arms on the bigger row: one silent deferral per reopen, on the rooms that most
  // need the cap.
  //
  // The row has to grow in `pending` while the room is cold and land as one jump at
  // the open: a cold fold compacts, so the growth must stay under `foldPendingMax`
  // for the row to reach `attach` past the ratio at all.
  const rows = new RoomLedger({ compactFrames: 1, compactRatio: 4, foldPendingMax: 500 });
  const b = bench({}, rows);
  try {
    // A closed room this client is subscribed to, whose cold handshake has already
    // compacted it once — so the size trigger has a real baseline to be past.
    const writer = new Y.Doc();
    const frames: Uint8Array[] = [];
    writer.on('update', (update: Uint8Array) => { frames.push(update); });
    const writerText = writer.getText('content');
    // One character per frame, so the merged row is bigger than the document's
    // encoding and a compaction has something to do.
    for (let i = 0; i < 300; i++) writerText.insert(writerText.length, 'abcdefghij'[i % 10]!);
    for (const frame of frames.splice(0)) rows.append(ROOM, frame);

    const live = b.roster.ensure(ROOM);
    assert.ok(
      rows.room(ROOM)!.compactions >= 1,
      'the cold handshake did not compact, so there is no baseline to be past',
    );
    const baseline = rows.room(ROOM)!.lastCompactedBytes;
    // Those compactions built transient documents, legitimately — a room with no
    // document has no other way. Nothing after the open may add to the count.
    const scratchWhileCold = rows.room(ROOM)!.scratchDocs;

    // Then a peer edits it, while it is closed here, without ever reaching a fold.
    for (let i = 0; i < 300; i++) writerText.insert(writerText.length, 'x');
    for (const frame of frames.splice(0)) b.socket().push(ROOM, updateFrame(frame));
    assert.ok(rows.room(ROOM)!.pending > 0, 'the growth folded on its own, so the open sees no jump');
    const compactionsBeforeOpen = rows.room(ROOM)!.compactions;

    const hot = b.hydrate(live);
    assert.ok(
      rows.room(ROOM)!.compactions > compactionsBeforeOpen,
      `the row came in past 4x its ${baseline} B baseline and the open did not compact it`,
    );

    // One ordinary peer frame, which is where the deferral would land.
    writerText.insert(0, 'and a peer says something. ');
    for (const frame of frames.splice(0)) b.socket().push(ROOM, updateFrame(frame));

    const row = rows.room(ROOM)!;
    assert.equal(
      row.compactionsDeferred, 0,
      'the first frame after the open found the trigger already true and stood down, '
      + 'which re-arms the cap on the bigger row instead of applying it',
    );
    assert.equal(row.scratchDocs, scratchWhileCold, 'a HELD row built a transient document');
    assert.equal(
      rowText(rows, ROOM), hot.doc.getText('content').toString(),
      'the row and the document hold different text after the reopen',
    );
    hot.drop();
    writer.destroy();
  } finally {
    b.destroy();
  }
});

// ================================================================ the two counters

/** A SyncStep2 carrying a body of this case's choosing — including an unusable one. */
function step2WithBody(body: Uint8Array): Uint8Array {
  const enc = encoding.createEncoder();
  encoding.writeVarUint(enc, MESSAGE_SYNC);
  encoding.writeVarUint(enc, 1);
  encoding.writeVarUint8Array(enc, body);
  return encoding.toUint8Array(enc);
}

test('a SyncStep2 the document refuses still retires the question at the ack', async () => {
  // The two counts are decided by the same bytes and neither trusts the other.
  // `LiveRoom.onPayload` retires its own question from its own parse, above the
  // delegation; `ProviderAck` retires its own from `isSyncStep2` on the raw frame,
  // which reads the two tags and never the body. A Step2 is the server's answer to
  // a question whether or not its payload is usable, so the question is retired and
  // the bytes are refused separately, on the ledger's row, where the merge is paid
  // anyway.
  //
  // This does not reach `MuxRoom`'s catch. On the pinned y-protocols 1.0.6,
  // `readSyncStep2` wraps its own `applyUpdate` in a try/catch (sync.js:81-86), so
  // a Step2 body the document refuses never throws out of `readSyncMessage`. The
  // only throwing branches are a Step1 with an undecodable state vector and an
  // unknown sub-tag, and `LiveRoom.parse` retires nothing for either. A divergence
  // through that catch cannot be built from a frame, so the source rule on
  // `MuxRoom.onPayload` pins it instead.
  //
  // The frame is injected rather than sent, because a well-formed server does not
  // send one; see `assertConserved` for why such a case must not then compare with
  // the wire.
  const b = bench();
  try {
    const live = b.roster.ensure(ROOM);
    const hot = b.hydrate(live);

    // From here the server reads nothing, so the only thing that can confirm the
    // flush below is the frame this case injects.
    b.mux.hold(ROOM);
    const flush = hot.tier.flush(2_000);
    const state = watch(flush);
    await tick();
    assert.equal(state.done, false, 'a flush confirmed against a server that has read nothing');

    const before = b.ledger.room(ROOM)?.malformed ?? 0;
    live.onPayload(step2WithBody(new Uint8Array([0, 2, 9, 9, 9])));

    // The body really is unusable — otherwise everything below passes vacuously.
    b.ledger.fold(ROOM);
    assert.equal(
      b.ledger.room(ROOM)!.malformed, before + 1,
      'the injected body was a VALID update, so this case proves nothing about a refused one',
    );
    assert.equal(live.outstanding, 0, 'the owner did not retire its own question');

    assert.equal(
      await flush, true,
      'a SyncStep2 the document could not read never reached the ack, so the ack and its owner '
      + 'now disagree about what this wire is carrying',
    );
    hot.drop();
  } finally {
    b.destroy();
  }
});

test('the ledger holds ROWS and the roster holds ROOMS, and the two cannot be read as each other', () => {
  // A room nothing is subscribed to, whose bytes this client keeps. The roster says
  // `rooms 0, left 1`; the ledger says `rows 1` and some bytes: two counts of two
  // different things.
  const b = bench();
  try {
    b.mux.seed(ROOM, 'a note this client is about to stop being subscribed to');
    const live = b.roster.ensure(ROOM);
    const hot = b.hydrate(live);
    hot.drop();
    b.roster.evict(ROOM);

    const roster = b.roster.census();
    const ledger = b.ledger.census();
    assert.equal(roster.rooms, 0, 'the roster kept a subscription it had given back');
    assert.equal(roster.left, 1);
    assert.equal(ledger.rows, 1, 'the ledger dropped the row, which is I24\'s re-download');
    assert.ok(ledger.bytes > 0, 'the row is empty, so there is no retained memory to name');
    assert.equal(
      ledger.rows - roster.rooms, 1,
      'rows minus rooms is what is retained for rooms that are gone, and it is the only '
      + 'reading under which the two numbers add up',
    );
  } finally {
    b.destroy();
  }
});
