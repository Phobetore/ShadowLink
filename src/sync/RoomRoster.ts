// src/sync/RoomRoster.ts
// The set of rooms this client is subscribed to, on either tier (P3 spec §1.1,
// §2; slice-4 plan Q1's state table).
//
// WHAT THIS IS AT THIS SLICE. A map from room name to `LiveRoom`, and the two
// lifetime decisions nobody else may make: which rooms have a subscription, and
// when one is given back. It is deliberately ON-DEMAND ONLY — `ensure(room)` is
// called by the transport when a borrower asks the registry for a room, and there
// is no `want()`, no interest set and no window yet. Subscribe-all is the unit
// that carries all of this slice's risk and it lands alone, after everything here
// is indistinguishable from master on every recorded value.
//
// ⚠ WHY THE LEAVE IS HERE AND NOT IN `LiveRoom.detach`. Eviction and departure are
// two different events that slice 3 could not tell apart, because `RoomEntry.open`
// dialled and `RoomEntry.destroy` hung up. Evicting a room to the ledger is not a
// wire event: this client still wants every frame for it. LEAVING is a wire event
// and it is the roster's, once, at the end of the room's life. Keeping the two in
// separate objects is what lets `keepPastZero` be one flag rather than a rewrite:
// today it is false, so a room whose last borrower let go is left exactly as
// master leaves it and every recorded wire value stays master's; the unit that
// turns subscribe-all on sets it true and the leave moves to the tombstone.
//
// ⚠ AND WHY THE HOT SET IS BOUNDED BY CONSTRUCTION RATHER THAN BY A CACHE. There
// is deliberately no warm tier and no `hot, refs === 0` state. At refcount zero the
// room is evicted to the ledger and the registry's entry is destroyed exactly as
// today, so the `Awareness` is rebuilt at zero with its constructor's `{}`, the
// departure still runs while the subscription is up, and `docsBuilt` still means
// "went to zero and was asked again". An LRU of unleased documents plus a pin list
// is two mechanisms and a second copy of the truth, bought for one 0.07 ms hydrate
// per reopen. `HOT_DOCS_MAX` is therefore a REPORTED ceiling and the LRU belongs
// to the slice where a warm document first buys something.
//
// The census below reports `hot` INSTANTANEOUSLY and reports no high-water mark,
// deliberately. A peak this object could maintain would have to be sampled either
// at `ensure` — which is before the document exists — or inside `census`, which
// makes "the most this poll happened to see" wear the name of "the most there ever
// were". The unit that ships the diagnostic decides how it is sampled and says so
// in the tooltip; a number that is wrong in a way its own name hides is worse than
// no number.
//
// No `obsidian` import, no node builtins, no port, no registry, no device state,
// and nothing from the awareness protocol: see `banned-calls.test.ts`'s cold-tier
// rule, and I27 for why a file that cannot NAME the protocol is the check.

import type { MuxLink } from './MuxLink.ts';
import type { RoomLedger } from './RoomLedger.ts';
import { LiveRoom } from './LiveRoom.ts';

/** O(rooms) integer reads, no allocation per room. */
export interface RosterCensus {
  /** Rooms with a subscription, on either tier. */
  readonly rooms: number;
  /** Of those, the ones holding a document right now. */
  readonly hot: number;
  readonly cold: number;
  /**
   * Rooms whose last borrower let go and which were therefore LEFT.
   *
   * The one number that says what `keepPastZero` is doing: it rises once per
   * release while the flag is false and stops rising the moment it is true, so
   * "the leave moved to the tombstone" is a value a test reads rather than a
   * behaviour it infers from the absence of a frame.
   */
  readonly left: number;
}

export class RoomRoster {
  /**
   * ⚠ FALSE UNTIL SUBSCRIBE-ALL. With it false the roster leaves at refcount zero,
   * which is master's wire exactly: one leave per room the last borrower released,
   * `link.roomCount` back to zero, `81b` and `81g` unmoved. Turning it true is the
   * whole of the behaviour change subscribe-all makes, and it is one flag so that
   * the mutation sweep can attribute a regression to the commit that flipped it.
   *
   * ⚠ AND IT IS LOAD-BEARING FOR I17, NOT ONLY FOR THE LEAVE. While it is false the
   * refcount-zero eviction DISPOSES the `LiveRoom`, so the next `ensure` builds a
   * fresh one whose `outstandingStep1s` starts at zero — and a reply the server
   * still owes the dead incarnation then retires the new ack's seed. That is I17's
   * premature confirmation, and `LiveRoom`'s "the count is kept at the one object
   * that sees every frame both ways" is true of a ROOM and not of a room NAME on a
   * connection: this flag is what decides which of the two the object is.
   *
   * It is master's behaviour exactly, reproduced at `9a4ecc8`, so it is neither a
   * regression nor this unit's to fix — the unit that flips this flag inherits it,
   * and inherits it as the reason the flag closes a seam rather than merely moving
   * a leave.
   */
  keepPastZero = false;

  private readonly rooms = new Map<string, LiveRoom>();
  private left = 0;

  constructor(
    private readonly link: MuxLink,
    readonly ledger: RoomLedger,
  ) {}

  /**
   * The room's `LiveRoom`, subscribing it if this is the first time it is asked
   * for.
   *
   * Called from `MuxRoomTransport.open`, which is inside `RoomRegistry.acquire`.
   * Subscribing is what fires the cold handshake when the link is already up, so a
   * room asked for on a live link has a question on the wire before the caller's
   * next statement — which is exactly the state `attach` is written to hydrate
   * into, and exactly the state I17's seam is about.
   */
  ensure(room: string): LiveRoom {
    let live = this.rooms.get(room);
    if (live === undefined) {
      live = new LiveRoom(this.link, this.ledger, room);
      this.rooms.set(room, live);
    }
    return live;
  }

  /** The `LiveRoom` for `room`, or undefined if this client is not subscribed. */
  get(room: string): LiveRoom | undefined {
    return this.rooms.get(room);
  }

  /**
   * The last borrower of `room`'s document let go.
   *
   * Two steps, and they are two because they are two events. `detach` is the
   * switchover: the tier goes, the document's state is reconciled into the ledger,
   * the subscription stays and every frame for the room keeps arriving. The leave
   * that follows is a wire event, and it happens only while `keepPastZero` is
   * false — which is master's behaviour, kept deliberately so that nothing in this
   * unit is visible from the server.
   */
  evict(room: string): void {
    const live = this.rooms.get(room);
    if (live === undefined) return;
    live.detach();
    if (this.keepPastZero) return;
    this.rooms.delete(room);
    this.left += 1;
    live.dispose();
  }

  roomNames(): string[] {
    return [...this.rooms.keys()].sort();
  }

  census(): RosterCensus {
    let hot = 0;
    for (const live of this.rooms.values()) if (live.isHot) hot += 1;
    return {
      rooms: this.rooms.size,
      hot,
      cold: this.rooms.size - hot,
      left: this.left,
    };
  }

  /** Give every subscription back. The link and the ledger outlive this object. */
  destroy(): void {
    for (const live of this.rooms.values()) live.dispose();
    this.rooms.clear();
  }
}
