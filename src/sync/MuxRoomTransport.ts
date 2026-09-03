// src/sync/MuxRoomTransport.ts
// `RoomTransport` over the vault's ONE socket (P3 spec §1.1, §2, §9 slices 3-4).
//
// This is the file where the socket count actually falls. Slice 2 put `_tree` on
// `MuxLink` and left every note on its own `WebsocketProvider`, so a vault with a
// note open still cost two sockets and a vault with the publish queue running cost
// one more per room in flight. From here a note's room is a SUBSCRIPTION on the
// link the tree is already using, and the second, third and two-thousandth room
// cost no second socket — which structural case `80d` measured at the socket
// factory before anything depended on it.
//
// ⚠ WHAT SLICE 4 CHANGED, AND IT IS ONE SENTENCE: `open` is now HYDRATE and
// `destroy()` is now EVICT. The subscription is taken by the room's `LiveRoom`
// when the roster first hears the name and given back when the roster is finished
// with it; what this adapter does is put the registry's document on the tier over
// that subscription, and take it off again. Slice 3's coupling — open dials, destroy
// hangs up — was never a property anything needed; it was the accident of the two
// lifetimes having started together. The frames that used to fall between an
// unsubscribe and the next subscribe are the keystrokes nothing counted.
//
// It is still deliberately almost nothing. `MuxRoom` satisfies `RoomConnection` as
// it stands — `synced`, `on('sync')`, `off('sync')`, `flush(ms)`, `destroy()`, all
// shipped in slice 2 and all tested against the real server — so the whole of this
// adapter is "hand it the registry's document and the registry's awareness instead
// of letting it make its own, over a subscription somebody else owns". The
// document and the awareness are the registry's for the reason they always were:
// the connection under a live room can be REPLACED (an old server), and a document
// that moved when that happened would take the editor's binding with it.
//
// ⚠ AND IT IS THE ONLY FILE THAT CONSTRUCTS A `MuxRoom`, which lock 2 of
// `one-doc-per-room.test.ts` holds by scanning source. The factory closure below is
// why: `LiveRoom` needs a tier and must not know what a tier is made of, so the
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
   * Exposed because the units after this one need it: subscribe-all drives
   * `want()` from the tree diff, and the diagnostic reads both censuses on the
   * 1 Hz poll. Nothing reaches them through the registry, which is right — the
   * registry owns documents and knows nothing about a wire.
   */
  readonly roster: RoomRoster;

  constructor(private readonly link: MuxLink) {
    // The thresholds are the shipped constants, passed rather than defaulted:
    // `RoomLedger` takes them as required arguments precisely so a test can set
    // them and reach both of I26's triggers at their boundary, and a file that
    // imported them would not be the pure function the differential harness
    // treats it as.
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
    // ⚠ `awareness` is PASSED, so `MuxRoom.ownsAwareness` is false and the room
    // will not destroy it. The registry built it and the registry destroys it,
    // which is the same rule `LegacyTreeTransport` already follows for the probe.
    //
    // ⚠ AND `outstandingStep1s` READS THE LIVE ROOM RATHER THAN A NUMBER. It is a
    // thunk because the count moves between the moment this closure is written and
    // the moment `ProviderAck.attach` reads it — the tier's own handshake, the
    // cold handshake still in flight, and a timed-out flush's question carried
    // across an eviction are all in it (I17).
    const tier = live.attach(doc, (sub, owner) => new MuxRoom(this.link, room, doc, {
      awareness,
      subscription: { sub, outstandingStep1s: () => owner.outstanding },
    }));

    return {
      get synced(): boolean { return tier.synced; },
      on: (event, handler) => { tier.on(event, handler); },
      off: (event, handler) => { tier.off(event, handler); },
      flush: (ms) => tier.flush(ms),
      // ⚠ EVICT, NOT DESTROY-THE-SUBSCRIPTION. The roster decides whether the room
      // is also LEFT; today it is, at refcount zero, which is master's wire.
      destroy: () => { this.roster.evict(room); },
    };
  }
}
