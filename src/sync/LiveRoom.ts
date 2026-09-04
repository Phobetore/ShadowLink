// src/sync/LiveRoom.ts
// One subscribed room, on either tier, for the room's whole life (P3 spec §1.1,
// §2 "the switch", I17, I24, I25, I27; slice-4 plan Q2).
//
// WHAT THIS IS. The handler `MuxLink` holds for a room, and the owner of that
// room's subscription. It has a `tier` field which is a `MuxRoom` while the room
// is hot and null while it is cold, and the whole of hydration and eviction is
// assigning that field. Nothing else about the room moves: not the subscription,
// not the link's map entry, not the counters, not the frame stream.
//
// WHY THE SEAM IS HERE AND NOT IN THE REGISTRY. Slice 3 had subscription lifetime
// and document lifetime as one thing, because `RoomEntry.open` dialled and
// `RoomEntry.destroy` hung up. They are not one thing. A room this client is
// subscribed to is a room every frame for which is ours whether or not a document
// exists to apply it to; a document is what a BORROWER needs. So the two are split
// along the object that owns each: `RoomEntry` still owns the document, the
// awareness and the presence holder exactly as it did, and this object owns the
// subscription. `attach` and `detach` are what the transport's `open` and
// `destroy` became.
//
// ⚠ WHAT MAKES A LOST FRAME UNREPRESENTABLE. Four properties, and each one is a
// thing to point at rather than a promise:
//
//  (a) THE LEDGER NEVER STOPS RECORDING. Every inbound sync payload is appended
//      FIRST, before any tier-dependent branch — look at `onPayload`: the append
//      is above the `tier === null` test, not inside either arm of it. Every LOCAL
//      update on a hot document is appended by this object's own `doc.on('update')`
//      listener. So the hot document is `hydrate(bytes) + frames since attach` and
//      the row is `bytes + pending` over the same frames, and there is no
//      interleaving in which a frame for a subscribed room has zero accounted
//      destinations. Eviction's encode is then a COMPACTION that may fail without
//      costing anything (I25), rather than the sole carrier of what the room holds.
//
//  (b) THE LINK'S MAP ENTRY IS WRITTEN ONCE AND DELETED ONCE. The subscribe is in
//      the constructor and the unsubscribe is in `dispose`, which the ROSTER calls
//      at the tombstone. `attach` and `detach` touch neither, so `MuxLink`'s
//      `handler === undefined` sink is unreachable for a room between the two —
//      and that sink is where a keystroke goes when a room rebuilds its
//      subscription around a fresh document.
//
//  (c) THE SWITCH HAS NO INTERIOR FROM OUTSIDE, AND WHAT CAN LAND INSIDE IT IS
//      REENTRANCY. Socket messages are separate tasks, so no external frame lands
//      between two statements of `attach`. But the handshake `attach` writes is
//      answered SYNCHRONOUSLY by `FakeMuxSocket`, on the caller's own stack, so a
//      SyncStep2 arrives while `attach` is still running. That is the injected
//      frame, and it is injected by the fake's construction rather than by a hook
//      this file ships for a test's benefit: a version of `attach` that handshakes
//      before it assigns `tier` appends that Step2 and never applies it, and the
//      document is empty for ever after.
//
//  (d) CONSERVATION IS A NUMBER PER ROOM. `frames` equals the sum of the seven
//      outcomes below, at this object; `hotSyncDelivered === hotSyncFrames` while
//      the room is hot; `frames === FakeMux.framesTo(room)` at the wire. A hydrate
//      that throws is visible in three places rather than none.
//
// ⚠ AND THE ROOM CARRIES NO `Awareness` WHILE IT IS COLD. That is the structural
// half of I27's defence and it is why this file imports nothing from
// `y-protocols/awareness` and takes no awareness argument: `setLocalStateField`
// succeeds silently against a null state, so a second announcer is a defect with
// no error, no wire traffic and every local assertion still true. A file that
// cannot NAME the protocol cannot become the second announcer by accident.
// `banned-calls.test.ts` refuses the import; this comment is only why.
//
// No `obsidian` import, no node builtins, no port, no registry, no device state.

import * as Y from 'yjs';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';

import type { MuxLink, MuxSubscription } from './MuxLink.ts';
import type { RoomLedger } from './RoomLedger.ts';

/** y-websocket's outer message tags, at the installed 1.5.4. */
const MESSAGE_SYNC = 0;

/** y-protocols' sync sub-tags. */
const SYNC_STEP1 = 0;
const SYNC_STEP2 = 1;
const SYNC_UPDATE = 2;

/**
 * The origin stamped on the hydrate, so it can never be mistaken for a keystroke.
 *
 * The hydrate runs before any listener exists, so nothing can observe it today.
 * It is stamped anyway because the mutation that moves `applyUpdate` below
 * `tier = make(...)` is the one this ordering exists to refuse, and under it the
 * hot tier's own `doc.on('update')` fires with THIS origin and writes the entire
 * ledger back to the server as one Update frame. Naming the origin is what makes
 * that mutant's frame identifiable rather than merely large.
 */
const HYDRATE: unique symbol = Symbol('LiveRoom.hydrate');

/**
 * What this room's HOT tier has to be able to do.
 *
 * Structural on purpose: `MuxRoom` satisfies it as it stands, and stating it here
 * rather than importing the class is what keeps this file free of the awareness
 * protocol, the ack and the sync protocol's document half. The tier is built by a
 * factory the caller supplies, so `MuxRoomTransport` remains the only file in the
 * plugin that constructs one (`one-doc-per-room.test.ts`, lock 2).
 */
export interface HotTier {
  readonly synced: boolean;
  on(event: 'sync', handler: (isSynced: boolean) => void): void;
  off(event: 'sync', handler: (isSynced: boolean) => void): void;
  flush(ms: number): Promise<boolean>;
  destroy(): void;
  onLinkOpen(): void;
  onLinkClose(): void;
  onPayload(payload: Uint8Array): void;
  onProbe(): void;
}

/**
 * Builds the hot tier over the subscription this room already holds.
 *
 * The `owner` argument is this object, and the only thing a caller reads off it is
 * `outstanding` — the count `ProviderAck` is seeded from. See `MuxRoomCarrier`.
 */
export type HotTierFactory = (sub: MuxSubscription, owner: LiveRoom) => HotTier;

/** What one frame was DONE with. Exactly one per frame; they sum to `frames`. */
export interface LiveRoomCensus {
  readonly room: string;
  readonly hot: boolean;
  readonly coldSynced: boolean;
  readonly outstanding: number;
  /** Every frame the link delivered for this room, on either tier. */
  readonly frames: number;
  /** Frames handed to the hot tier. */
  readonly hotFrames: number;
  /** Sync updates recorded into the ledger while cold. */
  readonly merged: number;
  /** Cold SyncStep1s answered from the ledger's bytes. */
  readonly answered: number;
  /** Cold SyncStep1s whose asking state vector the ledger would not decode. */
  readonly refused: number;
  /** Awareness and query-awareness frames dropped because a cold room has none. */
  readonly presenceDropped: number;
  /** Frames that did not decode as a tagged y-websocket message at all. */
  readonly malformed: number;
  /** Frames with a tag this client has nothing to do with while cold (auth). */
  readonly ignored: number;
  /**
   * Sync frames seen since the last `attach`, and how many reached the tier.
   *
   * ⚠ DELIVERED, NOT "APPLIED", AND THE WORD IS THE HONEST ONE. What a document
   * does with a frame is the document's business: a frame the merge refuses is
   * counted `malformed` on the LEDGER's row, where the merge is being paid anyway,
   * and the differential harness pins that the ledger is neither stricter nor
   * looser than a `Y.Doc` on the same bytes. Calling this "applied" would put a
   * claim about the document behind a counter that only knows about a call.
   */
  readonly hotSyncFrames: number;
  readonly hotSyncDelivered: number;
  /** Local updates on the hot document appended to the ledger by this object. */
  readonly localUpdates: number;
  readonly hydrates: number;
  readonly hydrateFailed: number;
  readonly evicts: number;
  /** SyncStep1s this room wrote on the current connection. */
  readonly step1sWritten: number;
  /**
   * I17's diagnostic, and it must stay zero: a tier that tried to LEAVE the room
   * it was evicted from. External-subscription mode does not, and the roster is
   * the only thing that may.
   */
  readonly tierLeaveAttempts: number;
  /**
   * J — "changed while closed here, this session". Updates and non-empty
   * SyncStep2s that arrived while this room was COLD and AFTER its first completed
   * handshake this session. A cold-storm Step2 delivering history the file already
   * reflects is not drift, which is why the first handshake does not count.
   */
  readonly mergedSinceSync: number;
}

/** A decoded frame header, and the payload's body if it has one. */
interface Parsed {
  tag: number;
  /** The sync sub-tag, or -1 when the outer tag is not `MESSAGE_SYNC`. */
  sub: number;
  body: Uint8Array;
}

const NO_BODY = new Uint8Array(0);

/**
 * Read the two tags and the body, and NOTHING else.
 *
 * Total: anything that does not decode answers null and is counted `malformed`
 * one level up. A throw out of a frame handler is a frame with no accounted
 * destination and takes the frames behind it with it, which is slice 3's class of
 * defect rather than a style preference.
 */
function parse(payload: Uint8Array): Parsed | null {
  try {
    const dec = decoding.createDecoder(payload);
    const tag = decoding.readVarUint(dec);
    if (tag !== MESSAGE_SYNC) return { tag, sub: -1, body: NO_BODY };
    const sub = decoding.readVarUint(dec);
    if (sub !== SYNC_STEP1 && sub !== SYNC_STEP2 && sub !== SYNC_UPDATE) return null;
    return { tag, sub, body: decoding.readVarUint8Array(dec) };
  } catch {
    return null;
  }
}

/** Is this payload a QUESTION — a SyncStep1 this client is writing? */
function isStep1(payload: Uint8Array): boolean {
  const parsed = parse(payload);
  return parsed !== null && parsed.tag === MESSAGE_SYNC && parsed.sub === SYNC_STEP1;
}

function step1Frame(stateVector: Uint8Array): Uint8Array {
  const enc = encoding.createEncoder();
  encoding.writeVarUint(enc, MESSAGE_SYNC);
  encoding.writeVarUint(enc, SYNC_STEP1);
  encoding.writeVarUint8Array(enc, stateVector);
  return encoding.toUint8Array(enc);
}

function step2Frame(update: Uint8Array): Uint8Array {
  const enc = encoding.createEncoder();
  encoding.writeVarUint(enc, MESSAGE_SYNC);
  encoding.writeVarUint(enc, SYNC_STEP2);
  encoding.writeVarUint8Array(enc, update);
  return encoding.toUint8Array(enc);
}

export class LiveRoom {
  readonly room: string;

  /** The `MuxRoom` while this room is hot; null while it is cold. THE tier field. */
  private tier: HotTier | null = null;
  /** The hot document, held only so `detach` can encode it. Never constructed here. */
  private doc: Y.Doc | null = null;

  private readonly link: MuxLink;
  private readonly ledger: RoomLedger;

  /**
   * The subscription, taken once in the constructor and given back once in
   * `dispose`. Neither `attach` nor `detach` may touch it: see (b) in the header.
   */
  private readonly subscription: MuxSubscription;

  /**
   * SyncStep1s written on the CURRENT connection minus SyncStep2s received on it.
   *
   * ⚠ IT COUNTS THE ACK'S QUESTIONS TOO, and that is the whole reason the tier is
   * handed `carrier` below rather than the raw subscription. `ProviderAck` writes
   * its flush's SyncStep1 through `RoomSocketView.send`, which writes through the
   * subscription it was given; a count that saw only this object's own writes
   * would make the value 2 — a re-hydrate with a timed-out flush's question still
   * in flight — unreachable, and I17's seam would reopen with every test green.
   *
   * ⚠ AND IT IS RESET ON CLOSE, HERE. `MuxRoom.onLinkClose` detaches the ack
   * without re-seeding it, so an owner that carried a stale non-zero across a
   * reconnect would write no re-handshake at all on the next connect and the room
   * would silently never re-sync — I24 broken quietly. The reset lives in this
   * object because this object is the only one that sees both directions.
   *
   * ⚠ AND IT IS KEPT FOR AS LONG AS THIS OBJECT LIVES, WHICH IS NOT THE SAME AS
   * "FOR AS LONG AS THE ROOM DOES". Everything above is true of an object that
   * outlives its documents; it is NOT true across a `dispose`. While
   * `RoomRoster.keepPastZero` is false — which is this build — a refcount-zero
   * eviction disposes this object, and the next `ensure` builds a new one counting
   * from zero, so a reply the server still owes the dead incarnation retires the
   * new ack's seed. That is master's behaviour exactly, reproduced at `9a4ecc8`,
   * and it is the flag's to close rather than this field's. Read the claim as "the
   * one object that sees every frame both ways FOR THIS INCARNATION"; what makes
   * the incarnation the whole room is `keepPastZero`, and its own comment carries
   * the rest.
   */
  private outstandingStep1s = 0;

  /** True from a SyncStep2 on THIS connection until the connection ends (I24). */
  private coldSyncedOnThisConnection = false;

  /** Whether any handshake has ever completed this session. J's gate. */
  private handshakeCompleted = false;

  private frames = 0;
  private hotFrames = 0;
  private merged = 0;
  private answered = 0;
  private refused = 0;
  private presenceDropped = 0;
  private malformed = 0;
  private ignored = 0;
  private hotSyncFrames = 0;
  private hotSyncDelivered = 0;
  private localUpdates = 0;
  private hydrates = 0;
  private hydrateFailed = 0;
  private evicts = 0;
  private step1sWritten = 0;
  private tierLeaveAttempts = 0;
  private mergedSinceSync = 0;

  private disposed = false;

  /**
   * The subscription the TIER is handed: this room's own `send`, so every frame
   * the tier and its ack write is counted here before it reaches the link.
   *
   * ⚠ `unsubscribe` IS A NO-OP AND IS COUNTED. External-subscription mode never
   * calls it — that is the mode's defining property — so a non-zero
   * `tierLeaveAttempts` means a tier has started writing leaves for a room it was
   * merely evicted from, which is the wire event eviction must not be. Acting on
   * it here would break (b); silently swallowing it would hide it.
   */
  private readonly carrier: MuxSubscription;

  private readonly onLocalUpdate = (update: Uint8Array, origin: unknown): void => {
    // A frame that came off the wire is already in the ledger — `onPayload`
    // appended it before it ever reached the tier — and the hydrate is the ledger
    // itself. Everything else is this client's own typing.
    if (origin === this.tier || origin === HYDRATE) return;
    this.localUpdates += 1;
    this.ledger.append(this.room, update);
    // ⚠ THE SCHEDULE, AND IT IS SOUND HERE FOR FREE. A `'update'` listener fires
    // AFTER the transaction that produced the update has been applied, so the
    // document already holds what was just appended. See `onPayload` for the remote
    // half, where the ordering has to be arranged rather than inherited.
    this.ledger.compactIfDue(this.room);
  };

  constructor(link: MuxLink, ledger: RoomLedger, room: string) {
    this.link = link;
    this.ledger = ledger;
    this.room = room;

    this.carrier = {
      room,
      send: (payload) => this.write(payload),
      unsubscribe: () => { this.tierLeaveAttempts += 1; },
    };

    // ⚠ `subscribe` fires `onOpen` SYNCHRONOUSLY when the link is already up,
    // which is the right contract — a room joining a live link must handshake at
    // once rather than on the next reconnect — but it lands before
    // `this.subscription` exists, and the cold handshake writes THROUGH it. So the
    // first one is deferred to the end of this constructor rather than dropped.
    // `MuxRoom` makes the same dance for the same reason.
    let constructed = false;
    let deferredOpen = false;
    this.subscription = link.subscribe(room, {
      onOpen: () => {
        if (constructed) this.onOpen();
        else deferredOpen = true;
      },
      onPayload: (payload) => { this.onPayload(payload); },
      onClose: () => { this.onClose(); },
      onProbe: () => { this.onProbe(); },
    });
    constructed = true;
    if (deferredOpen) this.onOpen();
  }

  // ---------------------------------------------------------- what the tier reads

  /**
   * `MuxRoomCarrier.outstandingStep1s` — the honest count of the questions this
   * wire is carrying for this room, read by the hot tier before it decides whether
   * to write its handshake and by `ProviderAck` when it seeds itself.
   */
  get outstanding(): number {
    return this.outstandingStep1s;
  }

  get isHot(): boolean {
    return this.tier !== null;
  }

  /** I24's per-room, per-connection answer for a room with no document. */
  get coldSynced(): boolean {
    return this.coldSyncedOnThisConnection && this.link.connected;
  }

  census(): LiveRoomCensus {
    return {
      room: this.room,
      hot: this.tier !== null,
      coldSynced: this.coldSynced,
      outstanding: this.outstandingStep1s,
      frames: this.frames,
      hotFrames: this.hotFrames,
      merged: this.merged,
      answered: this.answered,
      refused: this.refused,
      presenceDropped: this.presenceDropped,
      malformed: this.malformed,
      ignored: this.ignored,
      hotSyncFrames: this.hotSyncFrames,
      hotSyncDelivered: this.hotSyncDelivered,
      localUpdates: this.localUpdates,
      hydrates: this.hydrates,
      hydrateFailed: this.hydrateFailed,
      evicts: this.evicts,
      step1sWritten: this.step1sWritten,
      tierLeaveAttempts: this.tierLeaveAttempts,
      mergedSinceSync: this.mergedSinceSync,
    };
  }

  // ---------------------------------------------------------- THE SWITCH

  /**
   * Cold to hot, one synchronous call, in this order and for these reasons.
   *
   * 1. FOLD. The pending frames become bytes, so what step 2 applies is everything
   *    this room has ever been told.
   * 2. HYDRATE, into the registry's fresh document, BEFORE any listener exists. If
   *    a listener existed the whole ledger would be echoed to the server as a local
   *    update on every note open. If this throws the bytes were corrupt: the row
   *    goes back to EMPTY so the next handshake is a full re-download from state
   *    vector `[0]` and never a seed (I24), the failure is counted, and it is
   *    RETHROWN — `RoomRegistry.acquire` deletes the half-built entry on a throw,
   *    which is the cleanup this path wants. The frame stream is untouched and the
   *    room is still subscribed.
   * 3. THE TIER, over the EXISTING subscription. Its constructor registers its own
   *    document and awareness listeners and its ack, and subscribes to nothing.
   * 4. THIS OBJECT'S OWN local-update listener, which is (a)'s second half.
   * 5. THE FLIP IS COMPLETE AT STEP 3 — `onPayload` delegates from the assignment
   *    onwards, so a frame arriving during steps 4-6 is both appended and applied.
   * 6. THE HANDSHAKE, if the link is up, and it is the tier's own: it writes a
   *    SyncStep1 only when nothing is outstanding, and `ProviderAck` seeds itself
   *    with the true count either way (I17). The cold handshake's state vector
   *    equals the hydrated document's — the differential harness pins that — so an
   *    in-flight cold answer is a valid answer for this document.
   *
   * ⚠ NEITHER THIS NOR `detach` CONTAINS AN `await`, A `.then(`, A
   * `queueMicrotask`, A `setTimeout` OR AN `unsubscribe`, and a source rule in
   * `LiveRoom.test.ts` refuses each of them. The absence is the property: a switch
   * with no suspension point has no interior for an external frame to land in.
   */
  attach(doc: Y.Doc, make: HotTierFactory): HotTier {
    if (this.tier !== null) {
      // The same refusal `MuxLink.subscribe` makes, one level up. A room that is
      // already subscribed and already hydrated cannot be hydrated a second time
      // around a second document: that is the S10 split with the registry's own
      // guarantee picked.
      throw new Error(`LiveRoom: ${this.room} is already subscribed and hydrated on this link`);
    }

    // ⚠ THE HOLD IS TAKEN BEFORE THE FOLD, AND THE FOLD IS WHY. `fold` ends in
    // `compactIfDue` for a COLD row, so without this line OPENING a note built a
    // transient document from the row and encoded it — one statement before handing
    // the same bytes to a real document that gets encoded again at eviction. From
    // here until `detach` the row is a journal and the DOCUMENT is what compacts it,
    // and the fold below therefore merges without scheduling anything.
    this.ledger.setDocHold(this.room, doc);
    this.ledger.fold(this.room);
    try {
      Y.applyUpdate(doc, this.ledger.bytes(this.room), HYDRATE);
    } catch (err) {
      // Nothing is holding this room after all: the hold is given back on the way
      // out, or a row whose bytes no document will ever accept would also never be
      // compacted again.
      this.ledger.setDocHold(this.room, null);
      this.ledger.resetToEmpty(this.room);
      this.coldSyncedOnThisConnection = false;
      this.hydrateFailed += 1;
      throw err;
    }

    // ⚠ COUNTED AFTER THE HYDRATE AND BEFORE `make`, WHICH IS ONE OFF FOR THE THROW
    // BELOW. A `make` that throws leaves `hydrates` already raised for an attach that
    // did not complete, so the residual named there over-counts by exactly one per
    // occurrence. It is raised here rather than at the end because the thing it
    // counts — the `applyUpdate` above — has happened by this line and a count taken
    // after `make` would under-report a hydrate that really was paid for.
    this.hydrates += 1;
    this.hotSyncFrames = 0;
    this.hotSyncDelivered = 0;
    this.doc = doc;
    // ⚠ AND NOTHING HERE DRIVES I26's SCHEDULE, DELIBERATELY. `attach` used to reach
    // it through `fold`, one statement BEFORE the hydrate — so the ledger was asked
    // to compare the row against an empty document, and the branch that caught that
    // was a short-circuit apologising for the ordering. A held row's schedule is now
    // driven from exactly the two places where the document is known to already hold
    // what was appended: this object's `'update'` listener and `onPayload` below the
    // tier delegation. Arming it here as well was measured redundant — the handshake
    // three lines down is answered synchronously, and that answer drives the
    // schedule itself — and a third caller with no failure a test can express is a
    // rule with an exception in it.
    // ⚠ THE ONE PATH THAT LEAVES THE HOLD TAKEN, NAMED RATHER THAN GUARDED. Every
    // step from here on leaves `tier !== null` or throws before assigning it, and
    // `detach` gives the hold back unconditionally — so the hold is released by the
    // eviction, by `dispose`, and by `RoomRoster.destroy`. The exception is `make`
    // itself throwing: `tier` stays null, this method propagates, and
    // `RoomRegistry.acquire` deletes its half-built entry without ever reaching a
    // connection to destroy, so nothing calls `detach`.
    //
    // What that costs is ONE room's FRAME trigger until it is opened again or the
    // roster is destroyed — the row still folds, so `pending` stays bounded and no
    // frame is lost, and the size trigger stays armed, so I26's cap is not lost with
    // it. What it also costs, now that the hold is the document and not a flag, is
    // the ledger keeping a reference to THIS document for that long: the row would
    // compact from a document nobody is editing any more. Both end the same way and
    // it is the ordinary way — re-opening the note replaces the reference and
    // re-takes the hold — and a guard here would be a second catch for a branch no
    // test can reach, on a method whose half-attached state (a `doc` set with no
    // `tier`) is master's shape and not this line's.
    this.tier = make(this.carrier, this);
    doc.on('update', this.onLocalUpdate);
    if (this.link.connected) this.tier.onLinkOpen();
    return this.tier;
  }

  /**
   * Hot to cold, the seam backwards.
   *
   * The tier is nulled FIRST, on `RoomEntry.reopen`'s own precedent ("dead before
   * the dial"): every step below is fallible in principle and nothing may be able
   * to observe this room pointing at a tier that has been torn down.
   *
   * `tier.destroy()` takes the ack, the listeners and the socket view down and
   * KEEPS THE SUBSCRIPTION — that is what external-subscription mode is for, and
   * leaving here would make eviction a wire event with the frames between the
   * leave and the next subscribe gone and nothing counting them.
   *
   * `reconcileFromDoc` is the last step and the only fallible one: verify-then-keep
   * the smaller encoding, or UNION on divergence, or fold-only when the encode
   * throws. Every branch is counted in the ledger's row, and none of them can
   * discard a byte (I25).
   *
   * ⚠ `outstanding` AND `coldSynced` ARE DELIBERATELY UNTOUCHED. They are
   * properties of the CONNECTION, not of the tier; carrying the hot ack's open
   * questions into the cold count is exactly what seeds the next `attach`
   * correctly.
   *
   * ⚠ AND THE HOLD IS GIVEN BACK AFTER THE RECONCILE, NOT BEFORE. `reconcileFromDoc`
   * folds first, and a fold on a released row ends in `compactIfDue` — which would
   * build a transient document from the bytes one statement before this encodes the
   * real one, the eviction half of item 1's double cost. Released afterwards, the
   * room is cold from the instant it is genuinely cold and the cold schedule
   * re-arms on the next frame it actually receives.
   */
  detach(): void {
    const tier = this.tier;
    const doc = this.doc;
    this.tier = null;
    this.doc = null;
    if (doc !== null) doc.off('update', this.onLocalUpdate);
    if (tier !== null) tier.destroy();
    if (doc !== null) this.ledger.reconcileFromDoc(this.room, doc);
    this.ledger.setDocHold(this.room, null);
    if (tier !== null) this.evicts += 1;
  }

  /**
   * The room is finished with: give the subscription back, which is the LEAVE.
   *
   * The roster's call and nobody else's, at the tombstone or at refcount zero
   * while `keepPastZero` is false. `MuxRoom.destroy()` in external mode writes no
   * leave precisely so this is the one place a leave for this room can come from,
   * and U2's handoff is blunt about the cost of forgetting it: nothing reports the
   * leak, which is one subscription per departed room until the link is destroyed.
   */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.detach();
    this.subscription.unsubscribe();
  }

  // ---------------------------------------------------------- the link's handler

  /**
   * The link is up, and this room re-handshakes from what it holds (I24).
   *
   * Hot: the tier's own handshake, which re-epochs the ack and writes its SyncStep1
   * only when nothing is outstanding. Cold: a SyncStep1 carrying the state vector
   * of the ledger's bytes — 22 bytes, no document, and the thing the server always
   * answers.
   */
  onOpen(): void {
    const tier = this.tier;
    if (tier !== null) {
      tier.onLinkOpen();
      return;
    }
    this.handshakeCold();
  }

  /**
   * The connection went away.
   *
   * ⚠ THE RESET IS FIRST AND IT IS THE POINT. See `outstandingStep1s`: a stale
   * count carried across a reconnect makes the next `onOpen` write nothing, and a
   * room that never re-handshakes never syncs again with no error anywhere.
   */
  onClose(): void {
    this.outstandingStep1s = 0;
    this.coldSyncedOnThisConnection = false;
    this.tier?.onLinkClose();
  }

  /**
   * The link has heard nothing and wants proof of life.
   *
   * Hot: the tier touches its own awareness, which `DocHub` echoes back. Cold: a
   * cold room has no awareness to touch and says nothing, so the link's rotation
   * reaches another room. The cold probe — a SyncStep1 written when nothing is
   * outstanding — belongs to the unit that makes cold rooms long-lived; until
   * then every cold room in this build is one the transport is about to hydrate.
   */
  onProbe(): void {
    this.tier?.onProbe();
  }

  /**
   * One frame for this room, from the link's one handler.
   *
   * ⚠ THE APPEND IS ABOVE THE TIER BRANCH, NOT INSIDE EITHER ARM OF IT. That is
   * (a), and it is the single most load-bearing line ordering in this file: a
   * version that appended only when cold loses every remote keystroke a hot
   * document received the moment that document is evicted with a failing encode,
   * and a version that appended after delegating loses the frame that arrives
   * while the tier is being built.
   *
   * Every frame leaves with exactly ONE outcome, and the seven of them sum to
   * `frames`. A frame that decodes as nothing is `malformed` and is never fatal:
   * the link is carrying other rooms.
   */
  onPayload(raw: Uint8Array): void {
    this.frames += 1;
    const parsed = parse(raw);
    if (parsed === null) {
      this.malformed += 1;
      return;
    }

    const isSync = parsed.tag === MESSAGE_SYNC;
    const isUpdate = isSync && (parsed.sub === SYNC_STEP2 || parsed.sub === SYNC_UPDATE);

    if (isUpdate) {
      // (a) — first, before anything can branch on which tier this room is on.
      this.ledger.append(this.room, parsed.body);
      const answeredBefore = this.handshakeCompleted;
      if (parsed.sub === SYNC_STEP2) {
        this.outstandingStep1s = Math.max(0, this.outstandingStep1s - 1);
        this.coldSyncedOnThisConnection = true;
        this.handshakeCompleted = true;
      }
      // J counts only what arrived after this room's first completed handshake,
      // and only while it was closed: a cold-storm Step2 delivering history the
      // file already reflects is not drift.
      if (answeredBefore && this.tier === null && parsed.body.byteLength > 0) {
        this.mergedSinceSync += 1;
      }
    }

    const tier = this.tier;
    if (tier !== null) {
      this.hotFrames += 1;
      if (isUpdate) this.hotSyncFrames += 1;
      tier.onPayload(raw);
      if (isUpdate) this.hotSyncDelivered += 1;
      // ⚠ I26's SCHEDULE FOR A HELD ROW RUNS HERE, AFTER THE TIER HAS APPLIED THE
      // FRAME, AND THE ORDER IS THE WHOLE POINT. The append above is deliberately
      // ABOVE this delegation — that is (a), and it must not move — which leaves the
      // row exactly one frame ahead of the document for the length of this method.
      // A schedule that ran inside the append therefore compared a row that had the
      // frame against a document that did not; on a DELETE-only frame that
      // difference is invisible to a state vector, and the row was replaced by an
      // encoding missing the deletion it had just journaled. Measured at shipped
      // tuning, 9 of 9 seeds, 20,000 characters resurrected with every counter
      // reading success. Below the delegation the two hold the same frames, the
      // check means what it says, and no attempt has to stand down — which is also
      // what puts the cap back: `compactions 0, deferred 2` over 6,000 all-remote
      // keystrokes before, with the row at 3.58x a baseline the stand-downs moved.
      //
      // It costs two integer comparisons on a frame that is not due, and the row's
      // size only ever changes at a fold, so nothing is measured more often than it
      // used to be.
      if (isUpdate) this.ledger.compactIfDue(this.room);
      return;
    }

    if (isUpdate) {
      this.merged += 1;
      return;
    }
    if (isSync && parsed.sub === SYNC_STEP1) {
      this.answerColdStep1(parsed.body);
      return;
    }
    // Tag 1 is an awareness update and tag 3 is a query for one. A cold room has
    // no `Awareness`, so both are dropped at ~zero cost — which is the whole
    // reason the cold probe is a 22-byte SyncStep1 rather than an awareness echo,
    // and the reason 2,000 cold rooms cost no renewal every 15 seconds.
    if (parsed.tag === 1 || parsed.tag === 3) {
      this.presenceDropped += 1;
      return;
    }
    this.ignored += 1;
  }

  // ---------------------------------------------------------- the cold protocol

  /**
   * Answer a peer's SyncStep1 from the ledger's bytes, with no document anywhere.
   *
   * A state vector that will not decode is a frame from the wire and can be
   * anything: the ledger answers null, counts `answersRefused`, and this writes
   * nothing. A SyncStep1 is a QUESTION and the peer asks it again, so replying
   * nothing costs a round trip; throwing out of a frame handler would cost the
   * frames behind it.
   */
  private answerColdStep1(theirStateVector: Uint8Array): void {
    const answer = this.ledger.answerStep1(this.room, theirStateVector);
    if (answer === null) {
      this.refused += 1;
      return;
    }
    this.answered += 1;
    this.write(step2Frame(answer));
  }

  /**
   * The cold handshake: 22 bytes and no document (spec §2, I24).
   *
   * ⚠ ONLY WHEN NOTHING IS OUTSTANDING. Two SyncStep1s on one wire are
   * indistinguishable coming back — `ProviderAck` identifies an answer positionally
   * — and the outstanding question is the same question, asked from the same state
   * vector over the same ordered socket. Asking again buys nothing and costs the
   * ack every way of telling the two replies apart, which is I17's premature
   * confirmation.
   */
  private handshakeCold(): void {
    if (!this.link.connected) return;
    if (this.outstandingStep1s !== 0) return;
    this.write(step1Frame(this.ledger.stateVector(this.room)));
  }

  /**
   * Every byte this room writes, from either tier, goes through here.
   *
   * ⚠ THE COUNT IS RAISED BEFORE THE WRITE AND ROLLED BACK IF THE WRITE DID NOT
   * HAPPEN. `FakeMuxSocket` — and a real peer — can answer SYNCHRONOUSLY inside
   * `send`, so a count raised afterwards would be decremented to zero by that
   * answer and then raised, leaving the question outstanding for ever. That is the
   * same trap `ProviderAck.flush` documents at its own send, from the same cause,
   * and it is the one that turns "a warmer handshake" into "this room stops
   * handshaking".
   */
  private write(payload: Uint8Array): boolean {
    const question = isStep1(payload);
    if (question) {
      this.outstandingStep1s += 1;
      this.step1sWritten += 1;
    }
    const sent = this.subscription.send(payload);
    if (!sent && question) {
      this.outstandingStep1s = Math.max(0, this.outstandingStep1s - 1);
      this.step1sWritten -= 1;
    }
    return sent;
  }
}
