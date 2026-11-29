// src/sync/LiveRoom.ts
// One subscribed room, on either tier, for the room's whole life.
//
// The handler `MuxLink` holds for a room, and the owner of that room's
// subscription. `tier` is a `MuxRoom` while the room is hot and null while it is
// cold, and hydration and eviction are nothing but assigning that field: the
// subscription, the link's map entry, the counters and the frame stream stay put.
//
// Subscription lifetime and document lifetime are separate. Every frame for a
// subscribed room is ours whether or not a document exists to apply it to; a
// document is what a borrower needs. So `RoomEntry` owns the document, the
// awareness and the presence holder, and this object owns the subscription.
//
// Why a frame cannot be lost:
//
//  (a) The ledger never stops recording. Every inbound sync payload is appended
//      first, above the `tier === null` test in `onPayload`, and every local
//      update on a hot document is appended by this object's own
//      `doc.on('update')` listener. So the hot document is `hydrate(bytes) +
//      frames since attach`, the row is `bytes + pending` over the same frames,
//      and no frame for a subscribed room is ever without a destination.
//      Eviction's encode is then a compaction that may fail without losing
//      anything, not the only carrier of what the room holds.
//
//  (b) The link's map entry is written once and deleted once: the subscribe is in
//      the constructor, the unsubscribe in `dispose`, which the roster calls at the
//      tombstone. `attach` and `detach` touch neither, so `MuxLink`'s
//      `handler === undefined` sink, where a keystroke goes when a room rebuilds
//      its subscription around a fresh document, is unreachable in between.
//
//  (c) No external frame can land inside the switch, only a reentrant one. Socket
//      messages are separate tasks, so nothing lands between two statements of
//      `attach`. But `FakeMuxSocket` answers the handshake `attach` writes
//      synchronously, on the caller's stack, so a SyncStep2 arrives while `attach`
//      is still running. An `attach` that handshakes before it assigns `tier`
//      appends that Step2 and never applies it, and the document stays empty.
//
//  (d) Conservation is a number per room. `frames` equals the sum of the seven
//      outcomes below, at this object; `hotSyncDelivered === hotSyncFrames` while
//      the room is hot; `frames === FakeMux.framesTo(room)` at the wire. A hydrate
//      that throws is visible in three places.
//
// The room carries no `Awareness` while it is cold, which is why this file
// imports nothing from `y-protocols/awareness` and takes no awareness argument.
// `setLocalStateField` succeeds silently against a null state, so a second
// announcer is a defect with no error, no wire traffic and every local assertion
// still true; a file that cannot name the protocol cannot become one by accident.
// `banned-calls.test.ts` refuses the import.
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
 * The hydrate runs before any listener exists, so nothing observes it. It is
 * stamped anyway: with `applyUpdate` moved below `tier = make(...)`, the hot
 * tier's own `doc.on('update')` would fire with this origin and send the whole
 * ledger back to the server as one Update frame, and the origin makes that frame
 * identifiable rather than merely large.
 */
const HYDRATE: unique symbol = Symbol('LiveRoom.hydrate');

/**
 * What this room's hot tier has to be able to do.
 *
 * Structural on purpose: `MuxRoom` satisfies it, and declaring it here rather
 * than importing the class keeps this file free of the awareness protocol, the
 * ack and the sync protocol's document half. The caller supplies the factory, so
 * `MuxRoomTransport` remains the only file in the plugin that constructs a tier
 * (`one-doc-per-room.test.ts`, lock 2).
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

/** What each frame was done with. Exactly one outcome per frame; they sum to `frames`. */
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
   * Delivered, not applied: this counter only knows about a call. A frame the
   * merge refuses is counted `malformed` on the ledger's row, where the merge is
   * paid anyway, and `ledger-differential.test.ts` pins that the ledger is neither
   * stricter nor looser than a `Y.Doc` on the same bytes.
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
   * Must stay zero: a tier that tried to leave the room it was evicted from.
   * External-subscription mode does not, and only the roster may leave.
   */
  readonly tierLeaveAttempts: number;
  /**
   * "Changed while closed here, this session": updates and non-empty SyncStep2s
   * that arrived while this room was cold and after its first completed handshake
   * this session. The first handshake does not count, because a cold-storm Step2
   * delivering history the file already reflects is not drift.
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
 * Read the two tags and the body, and nothing else.
 *
 * Total: anything that does not decode answers null and is counted `malformed`
 * one level up. A throw out of a frame handler is a frame with no accounted
 * destination, and it takes the frames behind it with it.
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

/** Is this payload a question: a SyncStep1 this client is writing? */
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

  /** The `MuxRoom` while this room is hot; null while it is cold. */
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
   * SyncStep1s written on the current connection minus SyncStep2s received on it.
   *
   * It counts the ack's questions too, which is why the tier is handed `carrier`
   * below rather than the raw subscription. `ProviderAck` writes its flush's
   * SyncStep1 through `RoomSocketView.send`, which writes through the subscription
   * it was given. A count that saw only this object's own writes could never reach
   * 2 (a re-hydrate with a timed-out flush's question still in flight), so the ack
   * would be seeded too low and could confirm early, with every test green.
   *
   * It is reset on close, here. `MuxRoom.onLinkClose` detaches the ack without
   * re-seeding it, so a stale non-zero carried across a reconnect would suppress
   * the next connect's re-handshake and the room would silently never re-sync.
   * The reset lives here because this object is the only one that sees both
   * directions.
   *
   * It lasts as long as this object, which is not always as long as the room.
   * While `RoomRoster.keepPastZero` is false, as in this build, a refcount-zero
   * eviction disposes this object and the next `ensure` builds a new one counting
   * from zero, so a reply the server still owes the disposed object retires the
   * new ack's seed. Closing that is `keepPastZero`'s job, not this field's; its
   * own comment has the rest.
   */
  private outstandingStep1s = 0;

  /** True from a SyncStep2 on this connection until the connection ends. */
  private coldSyncedOnThisConnection = false;

  /** Whether any handshake has completed this session; gates `mergedSinceSync`. */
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
   * The subscription the tier is handed: this room's own `send`, so every frame
   * the tier and its ack write is counted here before it reaches the link.
   *
   * `unsubscribe` is a counted no-op. External-subscription mode never calls it,
   * so a non-zero `tierLeaveAttempts` means a tier is writing leaves for a room it
   * was only evicted from, and eviction must never be a wire event. Acting on it
   * here would break (b); swallowing it silently would hide it.
   */
  private readonly carrier: MuxSubscription;

  private readonly onLocalUpdate = (update: Uint8Array, origin: unknown): void => {
    // A frame from the wire is already in the ledger (`onPayload` appended it
    // before the tier saw it), and the hydrate is the ledger itself. Everything
    // else is this client's own typing.
    if (origin === this.tier || origin === HYDRATE) return;
    this.localUpdates += 1;
    this.ledger.append(this.room, update);
    // An `'update'` listener fires after its transaction has been applied, so the
    // document already holds what was just appended. For remote frames `onPayload`
    // has to arrange that ordering itself.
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

    // `subscribe` fires `onOpen` synchronously when the link is already up, so a
    // room joining a live link handshakes at once rather than on the next
    // reconnect. That call lands before `this.subscription` exists, and the cold
    // handshake writes through it, so it is deferred to the end of this
    // constructor rather than dropped. `MuxRoom` does the same for the same reason.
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
   * `MuxRoomCarrier.outstandingStep1s`: the questions this wire is carrying for
   * this room, read by the hot tier before it decides whether to write its
   * handshake and by `ProviderAck` when it seeds itself.
   */
  get outstanding(): number {
    return this.outstandingStep1s;
  }

  get isHot(): boolean {
    return this.tier !== null;
  }

  /** Whether this room has synced on the current connection, without a document. */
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

  // ---------------------------------------------------------- the switch

  /**
   * Cold to hot, in one synchronous call, in this order:
   *
   * 1. Fold. The pending frames become bytes, so step 2 applies everything this
   *    room has ever been told.
   * 2. Hydrate the registry's fresh document, before any listener exists: with a
   *    listener, the whole ledger would be echoed to the server as a local update
   *    on every note open. A throw means the bytes were corrupt: the row goes back
   *    to empty so the next handshake is a full re-download from state vector
   *    `[0]` and never a seed, the failure is counted, and it is rethrown, because
   *    `RoomRegistry.acquire` deletes the half-built entry on a throw. The frame
   *    stream is untouched and the room is still subscribed.
   * 3. The tier, over the existing subscription. Its constructor registers its own
   *    document and awareness listeners and its ack, and subscribes to nothing.
   *    `onPayload` delegates from this assignment on, so a frame arriving during
   *    the steps below is both appended and applied.
   * 4. This object's own local-update listener, the second half of (a).
   * 5. The handshake, if the link is up, and it is the tier's own: it writes a
   *    SyncStep1 only when nothing is outstanding, and `ProviderAck` seeds itself
   *    with the true count either way. The cold handshake's state vector equals the
   *    hydrated document's (the differential harness pins that), so an in-flight
   *    cold answer is a valid answer for this document.
   *
   * Neither this nor `detach` contains an `await`, a `.then(`, a `queueMicrotask`,
   * a `setTimeout` or an `unsubscribe`, and a source rule in `LiveRoom.test.ts`
   * refuses each of them: a switch with no suspension point has no interior for an
   * external frame to land in.
   */
  attach(doc: Y.Doc, make: HotTierFactory): HotTier {
    if (this.tier !== null) {
      // The refusal `MuxLink.subscribe` makes, one level up: a room already
      // subscribed and hydrated cannot be hydrated again around a second document.
      throw new Error(`LiveRoom: ${this.room} is already subscribed and hydrated on this link`);
    }

    // The hold is taken before the fold because `fold` ends in `compactIfDue` for
    // a cold row, which would build a transient document from the row and encode
    // it just before the same bytes go to a real document that is encoded again at
    // eviction. From here until `detach` the row is a journal and the document is
    // what compacts it, so the fold below merges without scheduling anything.
    this.ledger.setDocHold(this.room, doc);
    this.ledger.fold(this.room);
    try {
      Y.applyUpdate(doc, this.ledger.bytes(this.room), HYDRATE);
    } catch (err) {
      // Give the hold back: otherwise a row whose bytes no document will ever
      // accept would never be compacted again.
      this.ledger.setDocHold(this.room, null);
      this.ledger.resetToEmpty(this.room);
      this.coldSyncedOnThisConnection = false;
      this.hydrateFailed += 1;
      throw err;
    }

    // Counted here, after the `applyUpdate` it counts and before `make`, so a
    // `make` that throws leaves `hydrates` one above the attaches that completed.
    this.hydrates += 1;
    this.hotSyncFrames = 0;
    this.hotSyncDelivered = 0;
    this.doc = doc;
    // Nothing here drives the held row's compaction schedule. It runs only where
    // the document is known to already hold what was appended: this object's
    // `'update'` listener, and `onPayload` below the tier delegation. The handshake
    // below is answered synchronously, and that answer drives the schedule itself.
    //
    // The one path that leaves the hold taken is `make` throwing: `tier` stays
    // null, this method propagates, and `RoomRegistry.acquire` deletes its
    // half-built entry without reaching a connection to destroy, so nothing calls
    // `detach`, which is what gives the hold back on eviction, on `dispose` and on
    // `RoomRoster.destroy`. Until the note is opened again or the roster is
    // destroyed, that room loses its frame trigger (the row still folds, so
    // `pending` stays bounded and no frame is lost, and the size trigger stays
    // armed, so the row's size cap holds), and the ledger keeps a reference to this
    // document, so the row would compact from a document nobody is editing.
    // Re-opening the note replaces the reference and re-takes the hold. It is left
    // unguarded because no test can reach the branch.
    this.tier = make(this.carrier, this);
    doc.on('update', this.onLocalUpdate);
    if (this.link.connected) this.tier.onLinkOpen();
    return this.tier;
  }

  /**
   * Hot to cold.
   *
   * The tier is nulled first, as `RoomEntry.reopen` does ("dead before the
   * dial"): every step below is fallible in principle, and nothing may observe
   * this room pointing at a tier that has been torn down.
   *
   * `tier.destroy()` takes down the ack, the listeners and the socket view and
   * keeps the subscription. That is what external-subscription mode is for: a
   * leave here would make eviction a wire event, and the frames between the leave
   * and the next subscribe would be gone with nothing counting them.
   *
   * `reconcileFromDoc` is the fallible step: it keeps the smaller encoding once
   * verified, takes the union on divergence, or only folds when the encode throws.
   * Every branch is counted in the ledger's row, and none of them can discard a
   * byte.
   *
   * `outstanding` and `coldSynced` are left alone on purpose. They belong to the
   * connection, not to the tier, and carrying the hot ack's open questions into
   * the cold count is what seeds the next `attach` correctly.
   *
   * The hold is given back after the reconcile. `reconcileFromDoc` folds first,
   * and a fold on a released row ends in `compactIfDue`, which would build a
   * transient document from the bytes just before this encodes the real one.
   * Released afterwards, the cold schedule re-arms on the next frame the room
   * receives.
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
   * The room is finished with: give the subscription back, which is the leave.
   *
   * Only the roster calls this, at the tombstone or at refcount zero while
   * `keepPastZero` is false. `MuxRoom.destroy()` in external mode writes no leave
   * so that this is the one place a leave for this room can come from. Forgetting
   * it leaks one subscription per departed room until the link is destroyed, and
   * nothing reports the leak.
   */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.detach();
    this.subscription.unsubscribe();
  }

  // ---------------------------------------------------------- the link's handler

  /**
   * The link is up, and this room re-handshakes from what it holds.
   *
   * Hot: the tier's own handshake, which re-epochs the ack and writes its SyncStep1
   * only when nothing is outstanding. Cold: a SyncStep1 carrying the state vector
   * of the ledger's bytes: 22 bytes, no document, and always answered by the
   * server.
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
   * The reset comes first and is the point (see `outstandingStep1s`): a stale
   * count carried across a reconnect makes the next `onOpen` write nothing, and a
   * room that never re-handshakes never syncs again, with no error anywhere.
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
   * reaches another room. No cold probe is written, because every cold room in
   * this build is one the transport is about to hydrate.
   */
  onProbe(): void {
    this.tier?.onProbe();
  }

  /**
   * One frame for this room, from the link's one handler.
   *
   * The append is above the tier branch, not inside either arm of it. That is
   * (a), and it is the most load-bearing ordering in this file: appending only
   * when cold would lose every remote keystroke a hot document received as soon as
   * it is evicted with a failing encode, and appending after delegating would lose
   * the frame that arrives while the tier is being built.
   *
   * Every frame leaves with exactly one outcome, and the seven outcomes sum to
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
      // (a): first, before anything can branch on which tier this room is on.
      this.ledger.append(this.room, parsed.body);
      const answeredBefore = this.handshakeCompleted;
      if (parsed.sub === SYNC_STEP2) {
        this.outstandingStep1s = Math.max(0, this.outstandingStep1s - 1);
        this.coldSyncedOnThisConnection = true;
        this.handshakeCompleted = true;
      }
      // `mergedSinceSync` counts only what arrives after this room's first
      // completed handshake, and only while it is cold: a cold-storm Step2
      // delivering history the file already reflects is not drift.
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
      // A held row's compaction check runs here, after the tier has applied the
      // frame. The append stays above the delegation, as (a) requires, so until
      // this line the row is one frame ahead of the document. A check inside the
      // append would compare a row holding the frame against a document that does
      // not; on a delete-only frame a state vector cannot see the difference, and
      // the row would be replaced by an encoding missing the deletion it had just
      // journaled. Here the two hold the same frames, so no compaction has to stand
      // down and the row's size stays capped. A frame that is not due costs two
      // integer comparisons.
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
    // no `Awareness`, so both are dropped at ~zero cost, and 2,000 cold rooms cost
    // no awareness renewal every 15 seconds.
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
   * nothing. A SyncStep1 is a question and the peer asks it again, so replying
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
   * The cold handshake: 22 bytes and no document.
   *
   * Only when nothing is outstanding. Two SyncStep1s on one wire are
   * indistinguishable coming back (`ProviderAck` identifies an answer by
   * position), and the outstanding question is the same question, asked from the
   * same state vector over the same ordered socket. Asking again buys nothing and
   * leaves the ack no way to tell the two replies apart, so it could confirm
   * early.
   */
  private handshakeCold(): void {
    if (!this.link.connected) return;
    if (this.outstandingStep1s !== 0) return;
    this.write(step1Frame(this.ledger.stateVector(this.room)));
  }

  /**
   * Every byte this room writes, from either tier, goes through here.
   *
   * The count is raised before the write and rolled back if the write did not
   * happen. `FakeMuxSocket`, and a real peer, can answer synchronously inside
   * `send`, so a count raised afterwards would be decremented by that answer and
   * then raised, leaving the question outstanding for ever and the room unable to
   * handshake again. `ProviderAck.flush` documents the same trap at its own send.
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
