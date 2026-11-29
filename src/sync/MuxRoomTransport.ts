// src/sync/MuxRoomTransport.ts
// `RoomTransport` over the vault's one socket.
//
// A note's room is a subscription on the link the tree already uses, so the
// second, third and two-thousandth room cost no extra socket.
//
// `open` hydrates and `destroy()` evicts. The subscription is taken by the room's
// `LiveRoom` when the roster first hears the name and given back when the roster
// is finished with it; this adapter only puts the registry's document on the tier
// over that subscription, and takes it off again. Tying the subscription to
// open/destroy instead would lose the updates that arrive between an unsubscribe
// and the next subscribe.
//
// `MuxRoom` already satisfies `RoomConnection` (`synced`, `on('sync')`,
// `off('sync')`, `flush(ms)`, `destroy()`), so this adapter only hands it the
// registry's document and awareness instead of letting it make its own. They are
// the registry's because the connection under a live room can be replaced (an old
// server), and a document that moved when that happened would take the editor's
// binding with it.
//
// This is the only file that constructs a `MuxRoom` for a note, and
// `one-doc-per-room.test.ts` checks by scanning source which files may open a
// room. `LiveRoom` needs a tier and must not know what a tier is made of, so the
// construction stays here and travels as a function.
//
// No `obsidian` import, no node builtins.

import type * as Y from 'yjs';
import type * as awarenessProtocol from 'y-protocols/awareness';

import {
  LEDGER_COMPACT_FRAMES, LEDGER_COMPACT_RATIO, LEDGER_FOLD_PENDING_MAX,
} from '../tree/constants.ts';
import type { MuxLink } from './MuxLink.ts';
import { MuxRoom } from './MuxRoom.ts';
import { RoomLedger } from './RoomLedger.ts';
import { RoomRoster } from './RoomRoster.ts';
import type { RoomConnection, RoomTransport } from './RoomRegistry.ts';

export class MuxRoomTransport implements RoomTransport {
  /**
   * The rooms this client is subscribed to, and their bytes.
   *
   * Public so the roster and its census can be reached directly. Nothing reaches
   * them through the registry, which owns documents and knows nothing about a
   * wire.
   */
  readonly roster: RoomRoster;

  constructor(private readonly link: MuxLink) {
    // The thresholds are the shipped constants, passed rather than defaulted:
    // `RoomLedger` takes them as required arguments so a test can set them and
    // reach both compaction triggers (frame count and size) at their boundary, and
    // so it stays the pure function the differential harness treats it as.
    this.roster = new RoomRoster(link, new RoomLedger({
      compactFrames: LEDGER_COMPACT_FRAMES,
      compactRatio: LEDGER_COMPACT_RATIO,
      foldPendingMax: LEDGER_FOLD_PENDING_MAX,
    }));
  }

  open(
    room: string,
    doc: Y.Doc,
    awareness: awarenessProtocol.Awareness,
  ): RoomConnection {
    const live = this.roster.ensure(room);
    // `awareness` is passed, so `MuxRoom.ownsAwareness` is false and the room will
    // not destroy it: the registry built it and the registry destroys it, the same
    // rule `LegacyTreeTransport` follows for the probe.
    //
    // `outstandingStep1s` is a thunk over the live room rather than a number,
    // because the count moves between the moment this closure is written and the
    // moment `ProviderAck.attach` reads it: the tier's own handshake, the cold
    // handshake still in flight, and a timed-out flush's question carried across
    // an eviction are all in it.
    const tier = live.attach(doc, (sub, owner) => new MuxRoom(this.link, room, doc, {
      awareness,
      subscription: { sub, outstandingStep1s: () => owner.outstanding },
    }));

    return {
      get synced(): boolean { return tier.synced; },
      on: (event, handler) => { tier.on(event, handler); },
      off: (event, handler) => { tier.off(event, handler); },
      flush: (ms) => tier.flush(ms),
      // Evict, not destroy the subscription. The roster decides whether the room
      // is also left, which it does at refcount zero.
      destroy: () => { this.roster.evict(room); },
    };
  }
}
