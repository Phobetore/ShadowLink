// src/sync/RoomLedger.ts
// The cold tier: what this client holds for a room it is subscribed to but has
// not hydrated (P3 spec §1.1 "two tiers", I24, I25, I26).
//
// WHAT THIS IS. Bytes and integers, keyed by room name. A cold room has no
// `Y.Doc`, no `Awareness`, no interval and no `RoomEntry`; what it has is an
// update blob, a short list of frames not yet merged into it, and a dozen
// counters. That is the whole of the tier, and it is why 2,000 subscribed rooms
// cost about a megabyte on top of the tree instead of 2,000 documents.
//
// It imports `yjs` and nothing else — no port, no `DeviceState`, no awareness
// protocol, no registry. Nothing here can reach a file, a socket or a document
// this client did not construct in this call. That is checked by
// `banned-calls.test.ts` rather than promised here.
//
// ⚠ APPEND IS A PUSH, AND FOLD IS WHERE THE MERGE HAPPENS. This is the one
// structural decision the file exists to hold. `Y.mergeUpdates` costs O(blob),
// so merging on arrival makes every remote keystroke in a 2,000-room vault a
// full re-encode of that room's history; at 500 keystrokes the blob is already
// 3,884 B and it grows linearly forever. Appending to an array is O(1) whatever
// the blob weighs, and the merge is then paid once per read, or once per
// `LEDGER_FOLD_PENDING_MAX` frames, whichever comes first. Do not "simplify"
// this back into a merge per frame.
//
// ⚠ AN UNKNOWN OR EMPTY ROOM ANSWERS FROM A CONSTANT. `EMPTY_UPDATE` is what
// `Y.encodeStateAsUpdate(new Y.Doc())` returns, verified byte-for-byte by the
// harness, so a Step1 for a room this client has never heard of is answered
// without building a document. A second document for one room is the S10 defect
// class this whole design removes (`one-doc-per-room.test.ts`), and "it was only
// a throwaway" is exactly how the first one got here.
//
// THE ONE DOCUMENT THIS FILE MAY BUILD is the transient in `compactIfDue`: it is
// never connected to anything, it is constructed from the ledger's own bytes, it
// is destroyed in the same call, and there is at most one alive at a time
// because the call is synchronous. It is on `MAY_BUILD_A_DOC` with that
// justification, and the allowlist pins the count at exactly one so that
// answering a Step1 from a fresh document instead of from the constant is a test
// failure rather than a review question.
//
// ⚠ AND IT IS BUILT FOR COLD ROOMS ONLY. Building one for a room that already HAS
// a document is not a second copy of the truth — it is destroyed in the call — but
// it is a full hydrate-and-encode of that room's whole history on the UI thread,
// which is what a keystroke would be waiting on. `setDocHold` is how the file is
// told, `scratchDocs` is how a test reads how often it happened, and the
// measurement is in `setDocHold`'s own comment.
//
// WHAT THE LEDGER IS NOT (I25). It is a cache. Losing it costs a re-download and
// may downgrade an offline merge from operation-level to text-level; it may never
// cost a byte, because the `.md` file is the backstop. Nothing here is evidence
// about what is on this disk — that is `contentHash`'s job and only its. So every
// path that could discard bytes either verifies first or unions, and every branch
// that gave up something is counted.

import * as Y from 'yjs';

/**
 * The update every room starts from, and the answer an unknown room gives.
 *
 * `Y.encodeStateAsUpdate(new Y.Doc())` is `[0, 0]` — no structs, no delete set —
 * and the harness asserts that rather than trusting this comment. Sharing one
 * instance across every row is deliberate and safe: no yjs API mutates an update
 * it is handed, and neither does anything here. Nothing may start mutating one.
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
  /** `bytes.byteLength` — the compacted-or-merged blob this room is holding. */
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
   * Transient documents `compactIfDue` built for this room — THE cost of the cold
   * schedule, and the number that says whether a room paid it while it was HOT.
   *
   * ⚠ IT IS THE INSTRUMENT THE HOT-PATH COST DID NOT HAVE. A room with a document
   * compacting from a scratch one is a fold plus a full hydrate-and-encode on the
   * thread the keystroke is waiting on — 46-160 ms per compaction on the rows
   * `setDocHold` tabulates, which is where the numbers live rather than repeated
   * here. It was invisible to two review lenses and to 1,179 tests because every
   * counter in this file says what the BYTES did and none of them said what the
   * CALL cost. This one names the expensive line itself, so "a keystroke built a
   * document" is a value a test reads rather than a duration it has to race.
   */
  readonly scratchDocs: number;
  /**
   * Compactions whose scratch document refused the row's own bytes. Must stay 0.
   *
   * Unreachable by the induction in `fold` and cross-checked on every history the
   * differential harness generates: `bytes` only ever advances through a merge
   * that succeeded, so a document cannot refuse it. Counted rather than thrown
   * because the alternative was a throw out of `append` — see `compactIfDue`.
   */
  readonly compactionsFailed: number;
  /** Reconciles where the document and the bytes disagreed and were unioned. */
  readonly divergences: number;
  /** Reconciles where the document refused to encode and only the fold happened. */
  readonly evictFallbacks: number;
  /** Step1s answered with nothing, because the asking state vector would not decode. */
  readonly answersRefused: number;
  /** Times the row went back to EMPTY, which is I24's full re-download. */
  readonly resets: number;
  /** What the last compaction produced, and what the ratio trigger measures against. */
  readonly lastCompactedBytes: number;
}

/** The whole ledger's counters: O(rows) integer reads, no allocation per row. */
export interface LedgerCensus {
  /**
   * ROWS held, which is NOT the roster's `rooms` and must never be drawn as it.
   *
   * ⚠ THE TWO NUMBERS DESCRIBE THE SAME MEMORY AND DO NOT ADD UP. A row survives
   * the subscription: with `keepPastZero` false the roster leaves at refcount zero
   * and reports `rooms 0, left 150` while this says `rows 150` and some megabytes,
   * because the ledger RETAINS what it holds for a room nobody is subscribed to
   * (`destroy` is the only thing that drops a row). That retention is the
   * ledger-only state of the plan's Q1 table and it is deliberate — it is what
   * makes reopening a note a hydrate rather than a download — but under the name
   * `rooms` it read as a second count of the same thing, and the next diagnostic
   * to draw it would have labelled retained bytes as live subscriptions.
   *
   * So: `rows` is what this file holds, `rooms` is what the ROSTER is subscribed
   * to, `rows - rooms` is what is retained for rooms that are gone, and the two
   * names can no longer be read as each other.
   *
   * ⚠ `rows - rooms` IS EXACT ONLY ONCE EVERY SUBSCRIBED ROOM HAS TAKEN A FRAME. A
   * row is created by the first `append`, not by the subscription, so a room the
   * roster holds and nothing has sent anything for has no row: the difference reads
   * one LOW per such room, measured `rows 0, rooms 3, rows - rooms -3` for three
   * subscribed rooms whose cold handshake had not yet been answered, climbing by one
   * as each takes its first frame. That is not a rounding error at the scale this is
   * being built for — U5's 2,000 cold rooms are
   * mostly in exactly that state at startup, so the difference there is a large
   * negative number and NOT a count of retained rooms. Anything that draws this as
   * "retained" must say so against rooms that have received a frame.
   */
  readonly rows: number;
  /** THE shipped heap number: `Σ bytes.byteLength + Σ pendingBytes`, exact. */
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
  readonly divergences: number;
  readonly evictFallbacks: number;
  readonly answersRefused: number;
  readonly resets: number;
}

/**
 * The three numbers this ledger is tuned by.
 *
 * REQUIRED, not defaulted, on `fakes.ts`'s precedent for the same reason: a
 * threshold a test cannot set is a threshold no test can reach the boundary of,
 * and both of I26's triggers have to be pinned on both sides. The shipped values
 * are `LEDGER_COMPACT_FRAMES`, `LEDGER_COMPACT_RATIO` and
 * `LEDGER_FOLD_PENDING_MAX` in `src/tree/constants.ts`, which this file
 * deliberately does not import — it imports `yjs` and nothing else.
 */
export interface RoomLedgerOptions {
  /** I26's frame trigger: frames since the last compaction. */
  readonly compactFrames: number;
  /** I26's size trigger, as a multiple of the LAST COMPACTED size. See the constant. */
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
  lastCompactedBytes: number;
  framesAtLastCompaction: number;
  /** A hydrated document is holding this room. See `setDocHold`. */
  docHold: boolean;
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
    docHold: false,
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
   * ⚠ NOTHING IS VALIDATED HERE, ON PURPOSE. Deciding whether a frame is
   * well-formed costs a merge, and a merge on arrival is the O(blob)-per-keystroke
   * shape this tier exists to avoid. A malformed frame is refused at the fold
   * instead, where the merge is being paid anyway, and it is counted there — so
   * `frames` is what arrived and `malformed` is what could not be used, and the
   * two never quietly become one number.
   *
   * A duplicate is appended like anything else: `Y.mergeUpdates` is idempotent, so
   * re-delivering a frame the row already holds changes no byte of the result.
   * That is why this may be a push rather than a set membership test.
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
   * compact if either of I26's triggers has come round.
   *
   * ⚠ NO FRAME CAN MAKE THIS THROW, which is the property its callers need: one
   * of them is a frame handler, and a throw out of a frame handler is a frame with
   * no accounted destination — slice 3's defect class. A merge that refuses the
   * whole batch drops into the isolation pass below, which finds the frames it
   * refuses one at a time and counts them.
   *
   * AND `compactIfDue` NO LONGER LEAVES ANYTHING FOR A CALLER TO CONTAIN. It
   * hydrates the row's bytes into a scratch document, and bytes the merge accepted
   * but a document refuses used to come out of here as an exception, to be counted
   * one level up at the link's `handlerThrew`. That branch has its own catch now: it
   * counts the refusal in `compactionsFailed`, keeps the bytes, and re-arms both
   * triggers. The state is still unreachable by the induction above and the
   * differential harness still cross-checks the two APIs on every history it
   * generates — what changed is that unreachability is no longer the only thing
   * between a refused hydrate and a frame with no accounted destination. The branch
   * is still unreachable from a frame and so still has no case of its own; what it
   * leaves behind is measured with an injected refusal, on both triggers, and the
   * half of that invariant a frame CAN reach is pinned in the differential harness.
   */
  fold(room: string): void {
    const row = this.rows.get(room);
    if (row === undefined) return;
    if (row.pending.length > 0) {
      const batch = row.pending;
      row.pending = [];
      row.pendingBytes = 0;
      try {
        row.bytes = Y.mergeUpdates([row.bytes, ...batch]);
        row.folded += batch.length;
      } catch {
        // One of them is malformed and the batch merge cannot say which. Merge
        // them in one at a time: the accumulator only ever advances through a
        // merge that SUCCEEDED, so `bytes` is well-formed by induction from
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
    this.compactIfDue(room);
  }

  /**
   * A hydrated document is holding this room, or has given it back. THE one thing
   * the cold tier is told about the hot one, and it is a boolean and not a `Y.Doc`.
   *
   * ⚠ WHILE IT IS HELD THIS FILE BUILDS NO TRANSIENT DOCUMENT FOR THE ROOM, and
   * that is the whole of it. `compactIfDue` exists because a room with no document
   * cannot be compacted any other way; a room that HAS one is compacted by
   * `reconcileFromDoc` at eviction. Running the cold schedule as well meant a hot
   * room paid a fold PLUS a hydrate-and-encode of its whole history on the thread
   * the keystroke is waiting on, every `compactFrames` frames — its own keystrokes
   * or a peer's — and paid it again at `attach` and a third time inside
   * `reconcileFromDoc`'s own fold.
   *
   * Measured against master as the control (no ledger in the loop), on fragmented
   * histories, 5,000 keystrokes on one held note:
   *
   *      row      worst keystroke      total typing      hot compactions
   *   365 KB   51.9 ms -> 22.5 ms   432 ms -> 180 ms   10, of which 10 vain
   *   713 KB   88.7 ms -> 28.4 ms   683 ms -> 239 ms   10, of which  9 vain
   *  1417 KB  238.1 ms -> 76.0 ms  1407 ms -> 479 ms   10, of which 10 vain
   *
   * The row after eviction is byte-identical either way, which is what "vain"
   * means here: those compactions cost 46-160 ms each and changed nothing.
   *
   * ⚠ A RECORDED DEVIATION FROM THE PLAN, AND THE MEASUREMENT IS WHY. Q4 and the
   * I26 risk row both say hot rooms "compact from their own doc (0.04 ms, no
   * transient doc)" — pass the live document in rather than skip. That figure does
   * not survive a fragmented history: one `reconcileFromDoc` on the held document
   * costs 30 ms at 365 KB and 156 ms at 1.4 MB, because encoding a fragmented
   * document and taking two state vectors over a megabyte-scale blob is not free.
   * It would have replaced a 46-160 ms transient build with a 30-156 ms encode on
   * the same thread, at the same frequency. Skipping is the shape that deletes
   * rather than moves, and eviction compacts the room anyway.
   *
   * ⚠ AND THE ROW IS A JOURNAL WHILE IT IS HELD, NOT A LIABILITY. It keeps growing
   * — `append` still records every frame, which is what makes a lost frame
   * unrepresentable (`LiveRoom` (a)) — and the eviction reconcile collapses it in
   * one step. What is deferred is the SCHEDULE, not the recording, and the
   * deferral does not compound: closing a note after 5,000 keystrokes cost 12-44 ms
   * against 17-39 ms for the same note closed after 600.
   *
   * A room this ledger has never held is not created just to say the hold is off.
   */
  setDocHold(room: string, held: boolean): void {
    const row = held ? this.rowFor(room) : this.rows.get(room);
    if (row !== undefined) row.docHold = held;
  }

  /**
   * Put a room back to where a client that had never heard of it would be (I24).
   *
   * The only caller is the hydrate that could not parse the bytes it held: the row
   * is worthless, the next handshake asks from an EMPTY state vector, and what
   * comes back is a full re-download and never a seed. The lifetime counters
   * survive, because "this room has been reset twice this session" is the
   * diagnostic; the conservation triple does not, because it describes frames that
   * are no longer represented anywhere.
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
   * The returned array is the row's own and MUST NOT be mutated. Every yjs API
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
   * An unknown room answers from the constant, which is `[0]` — the state vector
   * of nothing, which is I24's full re-download.
   */
  stateVector(room: string): Uint8Array {
    return Y.encodeStateVectorFromUpdate(this.bytes(room));
  }

  /**
   * The update to send in reply to a peer's SyncStep1, computed from bytes.
   *
   * An unknown or empty room answers `diffUpdate(EMPTY_UPDATE, theirs)`, which is
   * `[0, 0]` — a valid, empty SyncStep2. Never `new Y.Doc()`: see the header.
   *
   * ⚠ RETURNS NULL RATHER THAN THROWING when the ASKING state vector will not
   * decode. That is a frame from the wire and it can be anything; the room's own
   * bytes were accepted by the merge and are not in question. Replying nothing is
   * safe because a Step1 is a question and the peer asks again — the alternative,
   * a throw out of a frame handler, loses the frames behind it too.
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
   * Take a hydrated document's own encoding back into the row. THE one function
   * eviction and hot compaction share, and where I25 lives.
   *
   * Four branches, all counted, all reachable:
   *
   *  * the state vectors AGREE and the document's encoding is SMALLER — it
   *    replaces the bytes. This is a compaction that cost no transient document,
   *    which is why a hot room never needs one;
   *  * they agree and it is NOT smaller — the bytes are kept and the attempt is
   *    counted vain, by exactly the rule `compactIfDue` uses. ⚠ THE PLAN CALLED
   *    THIS BRANCH "REPLACE, A FREE COMPACTION" AND MEASUREMENT SAYS IT IS NOT
   *    ALWAYS ONE. A document encoding is smaller than the merged frame history
   *    for typing (0.11x at 500 keystrokes) and BIGGER for editing that splits
   *    items: 200 scattered single-character deletes over a bulk insert merge to
   *    463 B and encode to 2,026 B. Replacing unconditionally would make every
   *    eviction of such a room grow the ledger by 4x, silently, on the path whose
   *    whole justification is that it is free. Both encodings hold the same state
   *    — the state vectors just agreed — so keeping the smaller loses nothing;
   *  * they DISAGREE — something is on one side and not the other. Both are kept:
   *    `mergeUpdates` of everything, so whichever side is ahead wins and nothing
   *    is discarded, and `divergences` names the fact that they had drifted. A
   *    union rather than an assignment is the whole of I25 in this file: an
   *    assignment in either direction is a byte of user content decided by a
   *    guess;
   *  * the encode THROWS — the pending frames are folded and the bytes are left
   *    exactly as they were, which costs a re-download at worst. `evictFallbacks`
   *    counts it, so an eviction path that has quietly stopped working is a number
   *    rather than a silence.
   *
   * The agreement test is a BYTE comparison of the two state vectors, and the
   * harness pins that it holds across delivery orders and across several writing
   * clients. It is allowed to be wrong in exactly one direction: a state vector
   * that encoded differently for the same state would read as a divergence, and a
   * divergence unions. The cost of being wrong is a compaction not taken and a
   * counter that rose; the cost of the other direction would be content.
   */
  reconcileFromDoc(room: string, doc: Y.Doc): ReconcileOutcome {
    this.fold(room);
    const row = this.rowFor(room);

    let compact: Uint8Array;
    try {
      compact = Y.encodeStateAsUpdate(doc);
    } catch {
      row.evictFallbacks += 1;
      return 'folded';
    }

    // `fold` emptied `pending`, so the row is exactly `bytes` at this point.
    if (sameBytes(Y.encodeStateVectorFromUpdate(compact), Y.encodeStateVectorFromUpdate(row.bytes))) {
      row.framesAtLastCompaction = row.frames;
      if (compact.byteLength >= row.bytes.byteLength) {
        row.compactionsVain += 1;
        row.lastCompactedBytes = row.bytes.byteLength;
        return 'verified';
      }
      row.bytes = compact;
      row.compactions += 1;
      row.lastCompactedBytes = compact.byteLength;
      return 'compacted';
    }

    row.divergences += 1;
    row.bytes = Y.mergeUpdates([row.bytes, compact]);
    return 'unioned';
  }

  // ---------------------------------------------------------------- I26

  /**
   * Compact the room's bytes if either of I26's triggers has come round. Returns
   * whether the bytes actually shrank.
   *
   * ⚠ THE SIZE TRIGGER MEASURES AGAINST THE LAST COMPACTED SIZE, NOT AGAINST
   * PROJECTED TEXT, and that is a deliberate deviation from I26 as written.
   * Projecting a cold room's text means hydrating a document for it, which is the
   * one thing this tier exists not to do; at 2,000 rooms it is ~137 ms and ~173 MB
   * of transient allocation per sweep, spent to decide whether to spend it. The
   * last compacted size is an encoding of exactly that text and its tombstones, so
   * it is the same order, and the row already holds it. `LEDGER_COMPACT_RATIO`
   * carries the same note.
   *
   * The size trigger is disarmed until a first compaction has established a
   * baseline, so a fresh room is not compacted against `EMPTY_UPDATE`'s two bytes
   * on its first frame.
   *
   * ⚠ A COMPACTION THAT DOES NOT SHRINK IS DISCARDED AND COUNTED. `mergeUpdates`
   * of many small frames can be SMALLER than the document encoding of the same
   * state: measured on this yjs, 200 scattered single-character deletes over a
   * bulk insert merge to 463 B and encode to 2,026 B — 4.4x the wrong way. Taking
   * the compaction there would grow the very number it is scheduled to shrink, and
   * then schedule itself again forever. Both triggers are re-armed from the size
   * the row kept, so the room is left alone until it genuinely moves.
   *
   * ⚠ AND IT IS THE COLD SCHEDULE ONLY. A room a document is holding returns here
   * at once: see `setDocHold` for the measurement, and `reconcileFromDoc` for what
   * compacts it instead.
   */
  compactIfDue(room: string): boolean {
    const row = this.rows.get(room);
    if (row === undefined) return false;
    if (row.docHold) return false;

    const byFrames = row.frames - row.framesAtLastCompaction >= this.compactFrames;
    const bySize = row.lastCompactedBytes > 0
      && row.bytes.byteLength > this.compactRatio * row.lastCompactedBytes;
    if (!byFrames && !bySize) return false;

    // The file's ONE transient document (see the header): built from the ledger's
    // own bytes, connected to nothing, destroyed in this call, one at a time.
    const scratch = new Y.Doc();
    row.scratchDocs += 1;
    let compacted: Uint8Array;
    try {
      Y.applyUpdate(scratch, row.bytes);
      compacted = Y.encodeStateAsUpdate(scratch);
    } catch {
      // ⚠ THE THROW THE PLAN'S "A SWAP THAT THROWS, EXHAUSTIVELY" MISSED, and it
      // is caught HERE because this is where the scratch document is built. Both
      // call sites are unaccounted without it: inside `append` this runs ABOVE the
      // delegation, so a throw takes the frame's whole destination with it and the
      // document misses it until the next hydrate; inside `attach` step 1 it is
      // OUTSIDE that method's catch, so nothing counts it, `hydrateFailed` stays 0
      // — and the throw is deterministic on the same bytes, so the room could not
      // be opened again for the rest of the session.
      //
      // Unreachable on the pinned yjs and the differential harness cross-checks it
      // on every history it generates: `bytes` advances only through a merge that
      // SUCCEEDED, so a document cannot refuse what is in the row. If it happened
      // anyway the bytes are KEPT — a compaction is an optimisation and never
      // evidence (I25) — and BOTH triggers are re-armed from the size the row kept,
      // by the same call the vain branch below makes, because the same bytes throw
      // the same way and retrying is a storm rather than a recovery.
      //
      // ⚠ RE-ARMING THE FRAME BASELINE ALONE IS NOT ENOUGH, AND THE DIFFERENCE IS
      // MEASURED. Left where it was, `lastCompactedBytes` makes `bytes > ratio x
      // lastCompactedBytes` a predicate that never stops being true: with an
      // injected refusal at `foldPendingMax = 5`, 100 appended frames gave
      // `compactionsFailed 14, scratchDocs 14` across the 20 folds — a scratch
      // document built and refused on every fold past the ratio, for ever, against
      // `scratchDocs 1` and no refusals unmutated. The frame trigger alone looks
      // quiet because it re-arms itself here; the size trigger has nothing to re-arm
      // it but this line. And `fold` is reached from `bytes()`, `stateVector()` and
      // `answerStep1()` as well, so on a cold room that is a hydrate-and-encode of
      // the whole row per peer Step1 answered — the storm this branch exists to
      // prevent, moved rather than closed.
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
   * Both of I26's triggers, re-armed from the size the row KEPT and the frames it
   * has now. Every branch of a compaction attempt ends here, whichever way it went.
   *
   * ⚠ THE TWO LINES ARE ONE FUNCTION BECAUSE ARMING ONE OF THEM IS A STORM. The
   * frame trigger re-arms itself the moment it fires; the size trigger's predicate
   * is `bytes > ratio x lastCompactedBytes`, which stays true for ever unless
   * something moves the baseline — so a branch that advanced only the frame count
   * left the row rebuilding and discarding a scratch document on every fold. That
   * is measured in the catch above. A refusal, a vain attempt and a real compaction
   * differ in what they did to the bytes and in nothing else, so they cannot differ
   * in what they leave armed.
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
   * `bytes` is EXACT — the sum of what the rows are holding, not an estimate and
   * not a runtime heap reading. `process.memoryUsage().heapUsed` does not see an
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
      divergences,
      evictFallbacks,
      answersRefused,
      resets,
    };
  }

  /** Drop every row. Rows are otherwise RETAINED, including for tombstoned rooms. */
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
