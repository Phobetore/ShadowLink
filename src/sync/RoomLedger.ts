// src/sync/RoomLedger.ts
// The cold tier: what this client holds for a room it is subscribed to but has
// not hydrated.
//
// Bytes and integers, keyed by room name. A cold room has no `Y.Doc`, no
// `Awareness`, no interval and no `RoomEntry`: it has an update blob, a short
// list of frames not yet merged into it, and a dozen counters. That is why 2,000
// subscribed rooms cost about a megabyte on top of the tree instead of 2,000
// documents.
//
// It imports `yjs` and nothing else, so nothing here can reach a file, a socket
// or a document this client did not construct in this call. `banned-calls.test.ts`
// checks that.
//
// Append is a push, and fold is where the merge happens. `Y.mergeUpdates` costs
// O(blob), so merging on arrival would make every remote keystroke a full
// re-encode of that room's history. Appending is O(1) whatever the blob weighs,
// and the merge is paid once per read or once per `LEDGER_FOLD_PENDING_MAX`
// frames, whichever comes first. Do not turn this back into a merge per frame.
//
// An unknown or empty room answers from a constant. `EMPTY_UPDATE` is what
// `Y.encodeStateAsUpdate(new Y.Doc())` returns (the harness checks it byte for
// byte), so a Step1 for a room this client has never heard of is answered
// without building a document. A second document for one room is what
// `one-doc-per-room.test.ts` forbids.
//
// The one document this file may build is the transient in `compactIfDue`: built
// from the ledger's own bytes, connected to nothing, destroyed in the same call,
// and at most one alive at a time because the call is synchronous. It is on
// `MAY_BUILD_A_DOC`, and the allowlist pins the count at exactly one, so answering
// a Step1 from a fresh document instead of from the constant fails a test.
//
// It is built for cold rooms only. For a room that already has a document it would
// be a full hydrate-and-encode of the room's history on the UI thread, which a
// keystroke would wait on. `setDocHold` tells the ledger which rooms have a
// document, and `scratchDocs` counts how often a transient was built.
//
// A held room is still bounded: the hold suppresses the transient document and the
// frame trigger, not the size trigger, which compacts a held row from the caller's
// live document.
//
// A held row's compaction schedule is run by the document's holder, not by `fold`.
// `LiveRoom.onPayload` appends every inbound frame before it hands it to the
// document (that is what makes a lost frame unrepresentable, and it must not move),
// so inside that append the row is one frame ahead of the document. `fold`
// therefore only merges while a row is held, and `LiveRoom` calls `compactIfDue`
// once the document has taken the frame.
//
// A state vector is not a state. A Yjs state vector covers struct clocks; the
// delete set is not in it. Agreeing state vectors do not mean the same text, and a
// frame that only deletes moves no vector at all. So every verify-then-replace here
// merges the row's own diff into the replacement instead of trusting the
// comparison. Any new verify-then-replace on this ledger must do the same, compare
// delete sets, or know from its caller that the frame is already in the document.
//
// The ledger is a cache. Losing it costs a re-download and may downgrade an
// offline merge from operation-level to text-level; it may never cost a byte,
// because the `.md` file is the backstop. Nothing here is evidence about what is
// on this disk: that is `contentHash`'s job and only its. So every path that could
// discard bytes either verifies first or unions, and every branch that gave up
// something is counted.

import * as Y from 'yjs';

/**
 * The update every room starts from, and the answer an unknown room gives.
 *
 * `Y.encodeStateAsUpdate(new Y.Doc())` is `[0, 0]` (no structs, no delete set),
 * and the harness asserts it. One instance is shared across every row: no yjs API
 * mutates an update it is handed, and nothing here may either.
 */
export const EMPTY_UPDATE: Uint8Array = new Uint8Array([0, 0]);

/** What `reconcileFromDoc` did, which is the part a census has to be able to say. */
export type ReconcileOutcome =
  /** State vectors agreed and the document's encoding was smaller: it replaced the bytes. */
  | 'compacted'
  /** They agreed and it was not smaller, so the bytes were kept. See `compactIfDue`. */
  | 'verified'
  /** They did not agree: the two were merged, so whichever side was ahead won and nothing was dropped. */
  | 'unioned'
  /** The encode threw: the pending frames were folded and the bytes were left alone. */
  | 'folded';

/** One room's counters, as integers a census can read without touching a byte. */
export interface LedgerRoomCensus {
  /** `bytes.byteLength`: the compacted-or-merged blob this room is holding. */
  readonly bytes: number;
  /** How many frames are appended but not yet merged into `bytes`. */
  readonly pending: number;
  /** What those frames weigh. */
  readonly pendingBytes: number;
  /** Every frame ever appended for this room, including ones later found malformed. */
  readonly frames: number;
  /** Frames merged into `bytes`. */
  readonly folded: number;
  /** Frames the merge refused. Not folded, not applied, never silently dropped. */
  readonly malformed: number;
  /** Compactions that actually shrank the bytes, from either tier. */
  readonly compactions: number;
  /** Compactions attempted that did not shrink, and were therefore discarded. */
  readonly compactionsVain: number;
  /**
   * Transient documents `compactIfDue` built for this room: the cost of the cold
   * schedule. For a room that has a document, each one is a fold plus a full
   * hydrate-and-encode on the thread the keystroke waits on, 46-160 ms per
   * compaction on fragmented rows of 365 KB to 1.4 MB. The other counters say what
   * the bytes did, not what the call cost; this one lets a test read "a keystroke
   * built a document" as a value instead of racing a duration.
   */
  readonly scratchDocs: number;
  /**
   * Compactions whose scratch document refused the row's own bytes. Must stay 0.
   *
   * Unreachable by the induction in `foldPending`, and the differential harness
   * cross-checks it on every history it generates: `bytes` only ever advances
   * through a merge that succeeded, so a document cannot refuse it. Counted rather
   * than thrown so that `append` cannot throw; see `compactIfDue`.
   */
  readonly compactionsFailed: number;
  /**
   * Held compactions that stood down because the row and the document disagreed.
   * Should be zero.
   *
   * A held row is compacted from the live document, which is only safe when the two
   * hold the same state. `LiveRoom` runs the held schedule after the document has
   * taken the frame, so they agree at every attempt, and a climbing value means the
   * row and the document have genuinely drifted on structs. `LiveRoom.test.ts`
   * asserts it stays at or below one across an all-remote session.
   *
   * It does not catch a row one deletion ahead of its document: a delete-only frame
   * moves no state vector, so that case passes the check. `compactFromHeldDoc`'s
   * merge covers it, and the case that tests it asserts text.
   */
  readonly compactionsDeferred: number;
  /** Reconciles where the document and the bytes disagreed and were unioned. */
  readonly divergences: number;
  /** Reconciles where the document refused to encode and only the fold happened. */
  readonly evictFallbacks: number;
  /** Step1s answered with nothing, because the asking state vector would not decode. */
  readonly answersRefused: number;
  /** Times the row went back to empty, which means a full re-download. */
  readonly resets: number;
  /**
   * What the last compaction attempt left the row at, and what the ratio trigger
   * measures against. Every branch of an attempt sets it; see `rearm`.
   */
  readonly lastCompactedBytes: number;
}

/** The whole ledger's counters: O(rows) integer reads, no allocation per row. */
export interface LedgerCensus {
  /**
   * Rows held, which is not the roster's `rooms` and must never be drawn as it.
   *
   * A row survives the subscription: with `keepPastZero` false the roster leaves at
   * refcount zero and reports `rooms 0, left 150` while this says `rows 150` and
   * some megabytes, because the ledger retains what it holds for a room nobody is
   * subscribed to (`destroy` is the only thing that drops a row). That is
   * deliberate: it makes reopening a note a hydrate rather than a download. So
   * `rows` is what this file holds, `rooms` is what the roster is subscribed to, and
   * `rows - rooms` is what is retained for rooms that are gone.
   *
   * Except at startup, where `rows - rooms` is negative by one per subscribed room
   * that has not yet taken a frame: a row is created by the first `append`, not by
   * the subscription. With 2,000 cold rooms at startup the difference is about
   * -2,000 and counts nothing retained. Anything that draws it as "retained" must
   * draw it only over rooms that have received a frame.
   */
  readonly rows: number;
  /** The shipped heap number: `Σ bytes.byteLength + Σ pendingBytes`, exact. */
  readonly bytes: number;
  readonly storedBytes: number;
  readonly pendingBytes: number;
  readonly pending: number;
  readonly frames: number;
  readonly folded: number;
  readonly malformed: number;
  readonly compactions: number;
  readonly compactionsVain: number;
  readonly scratchDocs: number;
  readonly compactionsFailed: number;
  readonly compactionsDeferred: number;
  readonly divergences: number;
  readonly evictFallbacks: number;
  readonly answersRefused: number;
  readonly resets: number;
}

/**
 * The three numbers this ledger is tuned by.
 *
 * Required, not defaulted, as in `fakes.ts`: a threshold a test cannot set is a
 * threshold no test can reach the boundary of, and both compaction triggers have
 * to be pinned on both sides. The shipped values are `LEDGER_COMPACT_FRAMES`,
 * `LEDGER_COMPACT_RATIO` and `LEDGER_FOLD_PENDING_MAX` in `src/tree/constants.ts`,
 * which this file does not import: it imports `yjs` and nothing else.
 */
export interface RoomLedgerOptions {
  /** The frame trigger: frames since the last compaction. */
  readonly compactFrames: number;
  /** The size trigger, as a multiple of the last compacted size. See the constant. */
  readonly compactRatio: number;
  /** How many appended frames may sit unfolded before `append` folds them anyway. */
  readonly foldPendingMax: number;
}

interface Row {
  bytes: Uint8Array;
  pending: Uint8Array[];
  pendingBytes: number;
  frames: number;
  folded: number;
  malformed: number;
  compactions: number;
  compactionsVain: number;
  scratchDocs: number;
  compactionsFailed: number;
  divergences: number;
  evictFallbacks: number;
  answersRefused: number;
  resets: number;
  compactionsDeferred: number;
  lastCompactedBytes: number;
  framesAtLastCompaction: number;
  /** The hydrated document holding this room, or null when it is cold. See `setDocHold`. */
  heldDoc: Y.Doc | null;
}

function newRow(): Row {
  return {
    bytes: EMPTY_UPDATE,
    pending: [],
    pendingBytes: 0,
    frames: 0,
    folded: 0,
    malformed: 0,
    compactions: 0,
    compactionsVain: 0,
    scratchDocs: 0,
    compactionsFailed: 0,
    divergences: 0,
    evictFallbacks: 0,
    answersRefused: 0,
    resets: 0,
    lastCompactedBytes: 0,
    framesAtLastCompaction: 0,
    compactionsDeferred: 0,
    heldDoc: null,
  };
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false;
  return true;
}

export class RoomLedger {
  private readonly rows = new Map<string, Row>();

  private readonly compactFrames: number;
  private readonly compactRatio: number;
  private readonly foldPendingMax: number;

  constructor(options: RoomLedgerOptions) {
    this.compactFrames = options.compactFrames;
    this.compactRatio = options.compactRatio;
    this.foldPendingMax = options.foldPendingMax;
  }

  // ---------------------------------------------------------------- writing

  /**
   * Record one inbound update for a room. O(1), whatever the room weighs.
   *
   * Nothing is validated here, on purpose: deciding whether a frame is well-formed
   * costs a merge, and a merge on arrival is the O(blob)-per-keystroke cost this
   * tier exists to avoid. A malformed frame is refused and counted at the fold,
   * where the merge is paid anyway, so `frames` is what arrived and `malformed` is
   * what could not be used.
   *
   * A duplicate is appended like anything else: `Y.mergeUpdates` is idempotent, so
   * re-delivering a frame the row already holds changes no byte of the result.
   */
  append(room: string, update: Uint8Array): void {
    const row = this.rowFor(room);
    row.frames += 1;
    row.pending.push(update);
    row.pendingBytes += update.byteLength;
    if (row.pending.length >= this.foldPendingMax) this.fold(room);
  }

  /**
   * Merge everything appended since the last fold into the room's bytes, then
   * compact if either trigger has come round.
   *
   * No frame can make this throw. One caller is a frame handler, and a throw out of
   * a frame handler is a frame with no accounted destination. A merge that refuses
   * the whole batch falls to the one-at-a-time pass in `foldPending`, which counts
   * each frame it refuses; a document that refuses the row's bytes during a
   * compaction is caught and counted in `compactIfDue`.
   *
   * A held row folds without scheduling. The fold a remote frame triggers runs
   * inside `LiveRoom.onPayload`'s append, before the document has applied that
   * frame, so a compaction decided here would compare the row against a document
   * one frame behind. `LiveRoom` runs the held schedule after the document has taken
   * the frame. The row's size is the same either way, since it only changes at a
   * fold.
   */
  fold(room: string): void {
    const row = this.rows.get(room);
    if (row === undefined) return;
    this.foldPending(row);
    if (row.heldDoc === null) this.compactIfDue(room);
  }

  /**
   * The merge half of `fold`, without the compaction schedule. `reconcileFromDoc`
   * is itself a compaction from the document; folding through the schedule first
   * would encode the same held document twice.
   */
  private foldPending(row: Row): void {
    if (row.pending.length === 0) return;
    const batch = row.pending;
    row.pending = [];
    row.pendingBytes = 0;
    try {
      row.bytes = Y.mergeUpdates([row.bytes, ...batch]);
      row.folded += batch.length;
    } catch {
      // One of them is malformed and the batch merge cannot say which. Merge
      // them in one at a time: the accumulator only ever advances through a
      // merge that succeeded, so `bytes` is well-formed by induction from
      // `EMPTY_UPDATE` and a refusal here is always the frame's fault.
      let acc = row.bytes;
      for (let i = 0; i < batch.length; i++) {
        try {
          acc = Y.mergeUpdates([acc, batch[i]]);
          row.folded += 1;
        } catch {
          row.malformed += 1;
        }
      }
      row.bytes = acc;
    }
  }

  /**
   * The document holding this room, or `null` when it is given back. The one thing
   * the cold tier is told about the hot one.
   *
   * It is the document and not a boolean: a flag could only say "skip", and a held
   * row that skips both triggers is bounded by nothing but the length of the
   * session. The reference lets the size trigger stay armed for a held room and
   * compact it from the caller's document, with no transient document, no hydrate,
   * and no write into it.
   *
   * While a room is held, the frame trigger is skipped and no transient document is
   * built for it. On a held room the frame trigger would add a hydrate-and-encode of
   * the room's whole history to the keystroke thread every `compactFrames` frames,
   * its own keystrokes or a peer's. Measured on fragmented rows of 365 KB to 1.4 MB
   * over 5,000 keystrokes, that made the worst keystroke and total typing two to
   * three times slower, at 46-160 ms per compaction, and almost every one of those
   * compactions was vain: the row after eviction was byte-identical either way.
   *
   * The size trigger fires once per quadrupling, which on a real row may not happen
   * once in a session. One held compaction costs 3.6 ms on a clean 1.4 MB row (which
   * already is the encoding) and 35-75 ms on fragmented rows of 365 KB to 1.4 MB.
   * Over 20,000 keystrokes, honouring it changed total typing time by noise and kept
   * the rows between 1.06x and 1.95x their baseline.
   *
   * While held, the row is a journal: `append` still records every frame, and the
   * eviction reconcile collapses it in one step. Closing a held note therefore costs
   * time linear in the keystrokes since it opened, about 1-1.5 ms per 1,000
   * keystrokes plus a part set by the row's size (12-67 ms from 5,000 to 40,000
   * keystrokes on a clean 1.4 MB row), and steeper for bigger rows. That is a real
   * synchronous cost at close.
   *
   * A room this ledger has never held is not created just to say the hold is off.
   */
  setDocHold(room: string, doc: Y.Doc | null): void {
    const row = doc !== null ? this.rowFor(room) : this.rows.get(room);
    if (row !== undefined) row.heldDoc = doc;
  }

  /**
   * Put a room back to where a client that had never heard of it would be.
   *
   * The only caller is the hydrate that could not parse the bytes it held: the row
   * is worthless, the next handshake asks from an empty state vector, and what
   * comes back is a full re-download and never a seed. The lifetime counters
   * survive, because "this room has been reset twice this session" is the
   * diagnostic; the conservation triple (`frames`, `folded`, `malformed`) does not,
   * because it describes frames that are no longer represented anywhere.
   */
  resetToEmpty(room: string): void {
    const row = this.rowFor(room);
    row.bytes = EMPTY_UPDATE;
    row.pending = [];
    row.pendingBytes = 0;
    row.frames = 0;
    row.folded = 0;
    row.malformed = 0;
    row.lastCompactedBytes = 0;
    row.framesAtLastCompaction = 0;
    row.resets += 1;
  }

  // ---------------------------------------------------------------- reading

  /**
   * The room's stored update, folded.
   *
   * The returned array is the row's own and must not be mutated. Every yjs API
   * that takes an update treats it as read-only, and so does everything here; a
   * copy per read at 2,000 rooms is the tier's budget spent on a defensive habit.
   */
  bytes(room: string): Uint8Array {
    this.fold(room);
    const row = this.rows.get(room);
    return row === undefined ? EMPTY_UPDATE : row.bytes;
  }

  /**
   * What this client would ask a server for, for this room, without hydrating it.
   *
   * An unknown room answers from the constant, whose state vector is `[0]`: the
   * state vector of nothing, which asks for a full re-download.
   */
  stateVector(room: string): Uint8Array {
    return Y.encodeStateVectorFromUpdate(this.bytes(room));
  }

  /**
   * The update to send in reply to a peer's SyncStep1, computed from bytes.
   *
   * An unknown or empty room answers `diffUpdate(EMPTY_UPDATE, theirs)`, which is
   * `[0, 0]`, a valid, empty SyncStep2. Never `new Y.Doc()`: see the header.
   *
   * Returns null rather than throwing when the asking state vector will not decode.
   * That is a frame from the wire and it can be anything; the room's own bytes were
   * accepted by the merge and are not in question. Replying nothing is safe because
   * a Step1 is a question and the peer asks again, while a throw out of a frame
   * handler loses the frames behind it too.
   */
  answerStep1(room: string, theirStateVector: Uint8Array): Uint8Array | null {
    const bytes = this.bytes(room);
    try {
      return Y.diffUpdate(bytes, theirStateVector);
    } catch {
      const row = this.rowFor(room);
      row.answersRefused += 1;
      return null;
    }
  }

  // ---------------------------------------------------------------- the seam

  /**
   * Take a hydrated document's own encoding back into the row. The one function
   * eviction and hot compaction share.
   *
   * Four branches, all counted, all reachable:
   *
   *  * the state vectors agree and the replacement (the encoding merged with the
   *    row's diff, below) is smaller: it replaces the bytes. That is a compaction
   *    that cost no transient document, which is why a hot room never needs one;
   *  * they agree and it is not smaller: the bytes are kept and the attempt is
   *    counted vain, by the rule `compactIfDue` uses. A document encoding is smaller
   *    than the merged frame history for typing (0.11x at 500 keystrokes) and bigger
   *    for editing that splits items: 200 scattered single-character deletes over a
   *    bulk insert merge to 463 B and encode to 2,026 B. Replacing unconditionally
   *    would grow such a room's row 4x at every eviction. Both hold the same state,
   *    so keeping the smaller loses nothing;
   *  * they disagree: something is on one side and not the other. Both are kept,
   *    with `mergeUpdates` of everything, so whichever side is ahead wins and
   *    nothing is discarded, and `divergences` counts it. An assignment in either
   *    direction would be user content decided by a guess;
   *  * the encode or the merge throws: the pending frames are folded and the bytes
   *    are left as they were, which costs a re-download at worst. `evictFallbacks`
   *    counts it, so an eviction path that has stopped working is a number rather
   *    than a silence.
   *
   * The agreement test is a byte comparison of the two state vectors, and the
   * harness pins that it holds across delivery orders and several writing clients.
   * It may be wrong in one direction only: a state vector encoded differently for
   * the same state reads as a divergence, which unions. That costs a compaction not
   * taken and a counter that rose, never content.
   *
   * A state vector covers struct clocks and not the delete set, so two sides can
   * hold byte-identical state vectors and different text, and a frame that only
   * deletes moves no clock. The replacement is therefore the encoding merged with
   * the row's diff against the document's state vector. `diffUpdate` writes the
   * source update's whole delete set, so every deletion the row knows survives the
   * replacement whether or not the document has it. That candidate is a superset of
   * both sides and still compact: measured 48 bytes over the plain encoding on a
   * 29 KB row, and 8-10 bytes on the differential harness's smaller histories.
   *
   * Comparing the delete sets as well would detect the same gap, but it costs a
   * full decode of the row, and on detection it could only union. That union,
   * `mergeUpdates([row, compact])`, is bigger than either side, so the compaction
   * would be defeated and the trigger would re-arm on a larger row each time.
   *
   * Keeping the row in the "not smaller" branch is safe only while the row is never
   * missing something the document has. That holds because `LiveRoom` appends every
   * inbound frame before handing it to the document and appends every local update
   * from the room's own listener; nothing here can check it. A path that can hand
   * this function a document ahead of the row on deletions must union rather than
   * keep, and no state vector will tell it so.
   */
  reconcileFromDoc(room: string, doc: Y.Doc): ReconcileOutcome {
    // `foldPending`, not `fold`: this call is the compaction, and folding through
    // the schedule would encode the same document twice for a held row.
    const row = this.rowFor(room);
    this.foldPending(row);

    let compact: Uint8Array;
    try {
      compact = Y.encodeStateAsUpdate(doc);
    } catch {
      row.evictFallbacks += 1;
      return 'folded';
    }

    // `foldPending` emptied `pending`, so the row is exactly `bytes` at this point.
    if (sameBytes(Y.encodeStateVectorFromUpdate(compact), Y.encodeStateVectorFromUpdate(row.bytes))) {
      row.framesAtLastCompaction = row.frames;
      if (compact.byteLength >= row.bytes.byteLength) {
        row.compactionsVain += 1;
        row.lastCompactedBytes = row.bytes.byteLength;
        return 'verified';
      }
      let candidate: Uint8Array;
      try {
        candidate = Y.mergeUpdates([compact, Y.diffUpdate(row.bytes, Y.encodeStateVector(doc))]);
      } catch {
        // The row is kept exactly as it was, which is the same cost as an encode
        // that threw: a re-download at worst, never a byte.
        row.evictFallbacks += 1;
        return 'folded';
      }
      if (candidate.byteLength >= row.bytes.byteLength) {
        row.compactionsVain += 1;
        row.lastCompactedBytes = row.bytes.byteLength;
        return 'verified';
      }
      row.bytes = candidate;
      row.compactions += 1;
      row.lastCompactedBytes = candidate.byteLength;
      return 'compacted';
    }

    row.divergences += 1;
    row.bytes = Y.mergeUpdates([row.bytes, compact]);
    return 'unioned';
  }

  // ---------------------------------------------------------------- compaction

  /**
   * Compact the room's bytes if either trigger has come round. Returns whether the
   * bytes actually shrank.
   *
   * The frame trigger fires after `compactFrames` frames since the last compaction,
   * for cold rows only. The size trigger fires when the bytes exceed `compactRatio`
   * times the last compacted size. It measures against that size and not against
   * the projected text, because projecting a cold room's text means hydrating a
   * document for it, which this tier exists not to do: at 2,000 rooms that is
   * ~137 ms and ~173 MB of transient allocation per sweep, spent to decide whether
   * to spend it. The last compacted size is an encoding of exactly that text and its
   * tombstones, so it is the same order, and the row already holds it.
   * `LEDGER_COMPACT_RATIO` carries the same note.
   *
   * The size trigger is disarmed until a first compaction has established a
   * baseline, so a fresh room is not compacted against `EMPTY_UPDATE`'s two bytes
   * on its first frame.
   *
   * A compaction that does not shrink is discarded and counted. `mergeUpdates` of
   * many small frames can be smaller than the document encoding of the same state
   * (463 B against 2,026 B, see `reconcileFromDoc`). Taking it would grow the very
   * number it is scheduled to shrink, and then schedule itself again forever. Both
   * triggers are re-armed from the size the row kept, so the room is left alone
   * until it genuinely moves.
   *
   * A held row skips the frame trigger and compacts from its document instead of a
   * scratch one: see `compactFromHeldDoc`, and `setDocHold` for the costs. `fold`
   * calls this for a cold row and deliberately not for a held one. A held row's
   * caller must call it only once the held document has taken whatever was just
   * appended, because `compactFromHeldDoc` compares the two. `LiveRoom` does that
   * from below its tier delegation and from its own `'update'` listener, and
   * nowhere else.
   */
  compactIfDue(room: string): boolean {
    const row = this.rows.get(room);
    if (row === undefined) return false;
    const held = row.heldDoc;

    if (held !== null && row.lastCompactedBytes === 0) {
      // A held row with no baseline has no trigger at all: the frame trigger is
      // skipped while held, and the size trigger stays disarmed until a baseline
      // exists, which for a note opened before it was ever compacted is never. So
      // the hold arms one from the row's size now, the same rule the vain branch
      // below uses. This runs at the first update the held room takes, its own or a
      // peer's, so the pending frames are in and it is the row's true size. Arming
      // is not compacting: this call takes nothing, and the next quadrupling fires.
      this.rearm(row);
      return false;
    }

    // The frame trigger is the cold schedule's: it catches a row that has taken many
    // small frames without growing much. On a held row it would cost a
    // hydrate-and-encode every `compactFrames` frames (see `setDocHold`). The size
    // trigger is the bound itself and applies to both.
    const byFrames = held === null
      && row.frames - row.framesAtLastCompaction >= this.compactFrames;
    const bySize = row.lastCompactedBytes > 0
      && row.bytes.byteLength > this.compactRatio * row.lastCompactedBytes;
    if (!byFrames && !bySize) return false;

    if (held !== null) return this.compactFromHeldDoc(row, held);

    // The file's one transient document (see the header): built from the ledger's
    // own bytes, connected to nothing, destroyed in this call, one at a time.
    const scratch = new Y.Doc();
    row.scratchDocs += 1;
    let compacted: Uint8Array;
    try {
      Y.applyUpdate(scratch, row.bytes);
      compacted = Y.encodeStateAsUpdate(scratch);
    } catch {
      // Unreachable on the pinned yjs, and the differential harness cross-checks it
      // on every history it generates: `bytes` advances only through a merge that
      // succeeded, so a document cannot refuse what is in the row. It is caught here
      // because neither caller would account for it: inside `append` this runs
      // before the frame reaches the document, so a throw takes the frame's whole
      // destination with it; inside `attach` it is outside that method's catch, so
      // nothing counts it, and the room could not be opened again for the session.
      //
      // The bytes are kept (a compaction is an optimisation and never evidence),
      // and both triggers are re-armed from the size the row kept, because the same
      // bytes throw the same way and retrying is a storm rather than a recovery.
      // Re-arming only the frame baseline is not enough: `bytes > ratio x
      // lastCompactedBytes` would stay true, and with an injected refusal a scratch
      // document was built and refused on every fold past the ratio. `fold` is also
      // reached from `bytes()`, `stateVector()` and `answerStep1()`, so on a cold
      // room that would be a hydrate-and-encode of the whole row per Step1 answered.
      row.compactionsFailed += 1;
      this.rearm(row);
      return false;
    } finally {
      scratch.destroy();
    }

    if (compacted.byteLength >= row.bytes.byteLength) {
      row.compactionsVain += 1;
      this.rearm(row);
      return false;
    }

    row.bytes = compacted;
    row.compactions += 1;
    this.rearm(row);
    return true;
  }

  /**
   * The size trigger for a room a document is holding: compact the row from that
   * document, with no transient one anywhere.
   *
   * The rule is `reconcileFromDoc`'s, minus its union: compare the two state vectors
   * byte for byte, encode the held document, merge in the row's diff, and keep
   * whichever is smaller. Both hold the same state once the vectors agree, and a
   * document encoding is not always the smaller one (see `reconcileFromDoc`).
   *
   * It stands down on disagreement rather than unioning. A union keeps every byte
   * but is not a compaction: merging a fragmented row with a compact encoding keeps
   * the fragmentation and grows the row, so a schedule that unioned would fire again
   * on the result forever. Eviction may union because eviction happens once. Here
   * the attempt is counted in `compactionsDeferred` and both triggers re-arm, which
   * defers the compaction by another quadrupling instead of dropping it, and the
   * eviction reconcile unions whatever is still apart. The caller runs this after
   * the document has applied the frame (see `fold`), so a stand-down is a defect
   * signal and not the ordinary case.
   *
   * The state vectors are compared before the encode, not after. Encoding a
   * fragmented held document takes 35-75 ms, while the document's own vector is
   * O(clients), under 0.01 ms. It was byte-identical to the vector of the encoding
   * it would have produced on 300 random multi-client, shuffled-delivery histories;
   * if it ever is not, the cost is a compaction deferred and counted, never a byte.
   *
   * The replacement carries the row's delete set, because the state vectors do not
   * (see `reconcileFromDoc`). On the histories this file is tuned against that costs
   * 8-10 bytes, and nothing when the row holds no deletion the document lacks.
   *
   * Nothing here writes into the document: it is encoded and its state vector is
   * read; the row is the only thing that changes.
   *
   * The property that protects deleted text is about `bytes` plus `pending`, not
   * `bytes` alone. `row.bytes` can lack a deletion the document already has while
   * `pending` holds the frame, so every reader (`bytes()`, `stateVector()`,
   * `answerStep1()`) folds before it answers. A reader that takes `row.bytes`
   * directly is reading a fact this function does not maintain.
   */
  private compactFromHeldDoc(row: Row, doc: Y.Doc): boolean {
    const docStateVector = Y.encodeStateVector(doc);
    if (!sameBytes(docStateVector, Y.encodeStateVectorFromUpdate(row.bytes))) {
      row.compactionsDeferred += 1;
      this.rearm(row);
      return false;
    }

    let candidate: Uint8Array;
    try {
      const compact = Y.encodeStateAsUpdate(doc);
      if (compact.byteLength >= row.bytes.byteLength) {
        // Not smaller before the delete set is even added to it, so it cannot be
        // smaller after: the merge below is skipped rather than built and thrown away.
        row.compactionsVain += 1;
        this.rearm(row);
        return false;
      }
      candidate = Y.mergeUpdates([compact, Y.diffUpdate(row.bytes, docStateVector)]);
    } catch {
      // Counted as `reconcileFromDoc` counts it: a document that will not encode
      // leaves the bytes exactly as they were, which costs a re-download at worst.
      row.evictFallbacks += 1;
      this.rearm(row);
      return false;
    }

    if (candidate.byteLength >= row.bytes.byteLength) {
      row.compactionsVain += 1;
      this.rearm(row);
      return false;
    }

    row.bytes = candidate;
    row.compactions += 1;
    this.rearm(row);
    return true;
  }

  /**
   * Re-arm both triggers from the size the row kept and the frames it has now.
   * Every branch of a compaction attempt ends here, whichever way it went.
   *
   * They are re-armed together because re-arming only the frame count is a storm:
   * the size trigger's predicate `bytes > ratio x lastCompactedBytes` stays true
   * until something moves the baseline, so the row would rebuild and discard a
   * scratch document on every fold (see the catch in `compactIfDue`). A refusal, a
   * vain attempt and a real compaction differ only in what they did to the bytes,
   * so they leave the same triggers armed.
   */
  private rearm(row: Row): void {
    row.framesAtLastCompaction = row.frames;
    row.lastCompactedBytes = row.bytes.byteLength;
  }

  // ---------------------------------------------------------------- the census

  /** One room's numbers, or `undefined` for a room this ledger has never held. */
  room(room: string): LedgerRoomCensus | undefined {
    const row = this.rows.get(room);
    if (row === undefined) return undefined;
    return {
      bytes: row.bytes.byteLength,
      pending: row.pending.length,
      pendingBytes: row.pendingBytes,
      frames: row.frames,
      folded: row.folded,
      malformed: row.malformed,
      compactions: row.compactions,
      compactionsVain: row.compactionsVain,
      scratchDocs: row.scratchDocs,
      compactionsFailed: row.compactionsFailed,
      compactionsDeferred: row.compactionsDeferred,
      divergences: row.divergences,
      evictFallbacks: row.evictFallbacks,
      answersRefused: row.answersRefused,
      resets: row.resets,
      lastCompactedBytes: row.lastCompactedBytes,
    };
  }

  /** Every room this ledger holds a row for, in insertion order. */
  roomNames(): string[] {
    return [...this.rows.keys()];
  }

  /**
   * The whole ledger, summed.
   *
   * `bytes` is exact: the sum of what the rows are holding, not an estimate and not
   * a runtime heap reading. `process.memoryUsage().heapUsed` does not see an
   * update's backing store at all and `arrayBuffers` was measured under-reporting
   * by ~30%, so the number this ships is the one it can add up itself.
   */
  census(): LedgerCensus {
    let storedBytes = 0;
    let pendingBytes = 0;
    let pending = 0;
    let frames = 0;
    let folded = 0;
    let malformed = 0;
    let compactions = 0;
    let compactionsVain = 0;
    let scratchDocs = 0;
    let compactionsFailed = 0;
    let compactionsDeferred = 0;
    let divergences = 0;
    let evictFallbacks = 0;
    let answersRefused = 0;
    let resets = 0;

    for (const row of this.rows.values()) {
      storedBytes += row.bytes.byteLength;
      pendingBytes += row.pendingBytes;
      pending += row.pending.length;
      frames += row.frames;
      folded += row.folded;
      malformed += row.malformed;
      compactions += row.compactions;
      compactionsVain += row.compactionsVain;
      scratchDocs += row.scratchDocs;
      compactionsFailed += row.compactionsFailed;
      compactionsDeferred += row.compactionsDeferred;
      divergences += row.divergences;
      evictFallbacks += row.evictFallbacks;
      answersRefused += row.answersRefused;
      resets += row.resets;
    }

    return {
      rows: this.rows.size,
      bytes: storedBytes + pendingBytes,
      storedBytes,
      pendingBytes,
      pending,
      frames,
      folded,
      malformed,
      compactions,
      compactionsVain,
      scratchDocs,
      compactionsFailed,
      compactionsDeferred,
      divergences,
      evictFallbacks,
      answersRefused,
      resets,
    };
  }

  /** Drop every row. Rows are otherwise retained, including for tombstoned rooms. */
  destroy(): void {
    this.rows.clear();
  }

  private rowFor(room: string): Row {
    let row = this.rows.get(room);
    if (row === undefined) {
      row = newRow();
      this.rows.set(room, row);
    }
    return row;
  }
}
