// src/sync/RoomRoster.ts
// The set of rooms this client is subscribed to, on either tier.
//
// A map from room name to `LiveRoom`, and the two lifetime decisions nobody else
// may make: which rooms have a subscription, and when one is given back. It is
// on-demand only: `ensure(room)` is called by the transport when a borrower asks
// the registry for a room, and there is no `want()`, no interest set and no
// window.
//
// Why the leave is here and not in `LiveRoom.detach`: evicting a room to the
// ledger is not a wire event, since this client still wants every frame for it.
// Leaving is a wire event, and it is the roster's, once, at the end of the room's
// life. Keeping the two in separate objects is what lets `keepPastZero` be one
// flag.
//
// The hot set is bounded by construction rather than by a cache. There is no warm
// tier and no `hot, refs === 0` state: at refcount zero the room is evicted to the
// ledger and the registry's entry is destroyed, so the `Awareness` is rebuilt at
// zero with its constructor's `{}`, the departure still runs while the
// subscription is up, and `docsBuilt` still means "went to zero and was asked
// again". An LRU of unleased documents plus a pin list would be two mechanisms and
// a second copy of the truth, bought for one 0.07 ms hydrate per reopen, so
// `HOT_DOCS_MAX` is a reported ceiling, not an enforced one.
//
// The census reports `hot` instantaneously and keeps no high-water mark. A peak
// kept here would be sampled either at `ensure`, before the document exists, or
// inside `census`, where "the most this poll happened to see" would wear the name
// of "the most there ever were". A number wrong in a way its own name hides is
// worse than no number.
//
// No `obsidian` import, no node builtins, no port, no registry, no device state,
// and nothing from the awareness protocol (`banned-calls.test.ts`'s cold-tier
// rule). A shared `Awareness` must have exactly one writer, and a second one's
// write succeeds silently, so a file that cannot name the protocol is the check.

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
   * Rooms whose last borrower let go and which were therefore left.
   *
   * The number that says what `keepPastZero` is doing: it rises once per release
   * while the flag is false and stops rising while it is true, so whether
   * refcount zero leaves is a value a test reads rather than a behaviour inferred
   * from the absence of a frame.
   */
  readonly left: number;
}

export class RoomRoster {
  /**
   * While false the roster leaves at refcount zero: one leave per room the last
   * borrower released, and `link.roomCount` back to zero. Setting it true keeps
   * the subscription past zero, which is the whole of subscribe-all's wire change.
   *
   * It also decides a confirmation seam, not only the leave. While it is false the
   * refcount-zero eviction disposes the `LiveRoom`, so the next `ensure` builds a
   * fresh one whose `outstandingStep1s` starts at zero, and a reply the server
   * still owes the disposed one then retires the new ack's seed: a publish can be
   * confirmed before the server has read it. `LiveRoom` keeps the count at the one
   * object that sees every frame both ways, which is true of a room and not of a
   * room name on a connection; this flag decides which of the two the object is.
   * The seam is open in this build, and setting the flag is what closes it.
   */
  keepPastZero = false;

  private readonly rooms = new Map<string, LiveRoom>();
  private left = 0;

  constructor(
    private readonly link: MuxLink,
    readonly ledger: RoomLedger,
  ) {}

  /**
   * The room's `LiveRoom`, subscribing it the first time it is asked for.
   *
   * Called from `MuxRoomTransport.open`, inside `RoomRegistry.acquire`.
   * Subscribing fires the cold handshake when the link is already up, so a room
   * asked for on a live link has a question on the wire before the caller's next
   * statement: the state `attach` hydrates into, and the one in which a reply owed
   * to another question can confirm a flush too early.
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
   * Two steps because they are two events. `detach` is the switchover: the tier
   * goes, the document's state is reconciled into the ledger, the subscription
   * stays and every frame for the room keeps arriving. The leave that follows is a
   * wire event, and it happens only while `keepPastZero` is false.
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
