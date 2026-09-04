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
// ⚠ A HELD ROOM IS STILL BOUNDED, AND IT IS BOUNDED FROM THE DOCUMENT IT ALREADY
// HAS. The hold suppresses the transient document and I26's FRAME trigger; it does
// not suppress I26. The size trigger stays armed for a held row and compacts it
// from the live document — no hydrate, no second copy, and the document is the
// caller's own. `setDocHold` carries the measurement.
//
// ⚠ AND A HELD ROW'S SCHEDULE IS RUN BY THE DOCUMENT'S HOLDER, NOT BY `fold`. This
// is the one thing about this file that a caller has to know. `LiveRoom.onPayload`
// appends every inbound frame BEFORE it hands it to the document — that is what
// makes a lost frame unrepresentable and it must not move — so inside that append
// the row is one frame ahead of the document, and a compaction decided there is
// decided against a document that has not caught up. `fold` therefore merges and
// stops while a row is held, and `compactIfDue` is called by `LiveRoom` once the
// document has taken the frame. See `fold` and `compactFromHeldDoc`.
//
// ⚠ AND A STATE VECTOR IS NOT A STATE. THIS IS THE GENERAL FACT AND EVERY LATER
// SLICE WILL MEET IT. A Yjs state vector covers STRUCT CLOCKS; the delete set is
// not in it. So "the state vectors agree" is not "the two sides hold the same
// text", and a frame that only DELETES moves no vector at all. Every
// verify-then-replace here therefore merges the row's own diff into the
// replacement instead of trusting the comparison — `reconcileFromDoc` carries the
// measurement, and `compactFromHeldDoc` follows the same rule. Any future
// verify-then-replace on this ledger must merge the diff, compare delete sets, or
// know from its caller that the frame is already in the document.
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
  /**
   * Held compactions that stood down because the row and the document disagreed.
   *
   * ⚠ IT SHOULD BE ZERO, AND IT USED TO BE THE ORDINARY CASE. A held row is
   * compacted from the live document, and that is only safe when the two hold the
   * same state. They used to differ by exactly one frame at every remote-triggered
   * fold — `onPayload` appends before it delegates (`LiveRoom` (a), which must not
   * move), so the schedule ran before the tier applied the frame that triggered it —
   * and every attempt in a peer-typed session stood down: measured `compactions 0,
   * deferred 2` over 6,000 all-remote keystrokes at shipped tuning, with the row at
   * 3.58x a baseline the stand-downs themselves had moved. The held schedule is now
   * driven from BELOW that delegation, so the two agree at every attempt.
   *
   * ⚠ AND IT IS NOT THE INSTRUMENT FOR THE DEFECT THAT DEFERRAL WAS COVERING FOR. A
   * delete-only frame moves no state vector, so a row one deletion ahead of its
   * document does NOT stand down here — it passes, and the replacement used to drop
   * the deletion. That is `compactFromHeldDoc`'s merge, not this counter, and the
   * case that reads it asserts TEXT.
   *
   * So: this number CLIMBING is a room whose row and document have genuinely drifted
   * on STRUCTS, which after the ordering fix is a defect rather than the schedule
   * working. `LiveRoom.test.ts` asserts it stays at or below one across an
   * all-remote session.
   *
   * ⚠ At or below one, not at zero. A reopen defers exactly once by design — see
   * `compactFromHeldDoc` for why the hold is taken before the hydrate and why the
   * line that would close it is waiting for an instrument that can express an
   * offline reopen. A room sitting at 1 is that; a room counting upward is not.
   */
  readonly compactionsDeferred: number;
  /** Reconciles where the document and the bytes disagreed and were unioned. */
  readonly divergences: number;
  /** Reconciles where the document refused to encode and only the fold happened. */
  readonly evictFallbacks: number;
  /** Step1s answered with nothing, because the asking state vector would not decode. */
  readonly answersRefused: number;
  /** Times the row went back to EMPTY, which is I24's full re-download. */
  readonly resets: number;
  /**
   * What the last compaction ATTEMPT left the row at, and what the ratio trigger
   * measures against. Every branch of an attempt sets it — see `rearm`.
   */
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
   * ⚠ `rows - rooms` IS NEGATIVE AT STARTUP, BY ONE PER SUBSCRIBED ROOM THAT HAS NOT
   * YET TAKEN A FRAME. Not approximate, not noisy: negative, and by a known amount. A
   * row is created by the first `append` and not by the subscription, so a room the
   * roster holds and nothing has sent anything for has no row at all — measured
   * `rows 0, rooms 3, rows - rooms -3` for three subscribed rooms whose cold
   * handshake had not been answered, climbing by one as each takes its first frame.
   * U5's 2,000 cold rooms are mostly in exactly that state at startup, so the
   * difference there is about -2,000 and it is not a count of anything retained.
   * Anything that draws this as "retained" must draw it only over rooms that have
   * received a frame.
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
  readonly compactionsDeferred: number;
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
   *
   * ⚠ AND A HELD ROW FOLDS WITHOUT SCHEDULING, BECAUSE THE SCHEDULE IS THE
   * DOCUMENT-HOLDER'S TO RUN AND THIS IS THE WRONG MOMENT FOR IT. The fold that a
   * remote frame triggers runs INSIDE `LiveRoom.onPayload`'s append, which is
   * deliberately above the tier delegation (property (a), and it must stay there) —
   * so at this line the row holds a frame the document has not applied yet. That is
   * survivable for the frame trigger and fatal for the check `compactFromHeldDoc`
   * makes: a delete-only frame moves no state vector, the check passes, and the row
   * is replaced by an encoding of a document that is missing the deletion. Measured
   * at shipped tuning, 9 of 9 seeds, 20,000 characters resurrected with
   * `compactions` rising and every other counter still. So the held schedule is run
   * by `LiveRoom` AFTER the tier has applied the frame, where the two genuinely
   * agree, and the row's size is the same either way because it only ever changes
   * at a fold.
   */
  fold(room: string): void {
    const row = this.rows.get(room);
    if (row === undefined) return;
    this.foldPending(row);
    if (row.heldDoc === null) this.compactIfDue(room);
  }

  /**
   * The merge half of `fold`, without I26's schedule.
   *
   * ⚠ SPLIT OUT SO EVICTION DOES NOT PAY FOR THE SCHEDULE TWICE. `reconcileFromDoc`
   * IS a compaction from the document, and it used to fold through the scheduling
   * path one statement before doing it — harmless while a held row skipped the
   * schedule outright, and a second full encode of the same document the moment a
   * held row started honouring the ratio trigger. Closing a defect by moving its
   * cost one line down is not closing it.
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

  /**
   * The document holding this room, or `null` when it is given back. THE one thing
   * the cold tier is told about the hot one.
   *
   * ⚠ IT IS THE DOCUMENT AND NOT A BOOLEAN, AND THE DIFFERENCE IS I26's BOUND. A
   * flag can only say "skip"; a held row that skips both triggers is bounded by
   * nothing but the length of the session. The reference is what lets the size
   * trigger stay armed for a held room and compact it from the document the caller
   * already has — no transient, no hydrate, and nothing here writes into it. The
   * ledger still constructs exactly one document, in `compactIfDue`, and it is still
   * for cold rooms only.
   *
   * ⚠ WHILE IT IS HELD THIS FILE BUILDS NO TRANSIENT DOCUMENT FOR THE ROOM, and
   * I26's FRAME trigger is what that costs. `compactIfDue` builds one because a room
   * with no document cannot be compacted any other way; a room that HAS one is
   * compacted from it. Running the cold schedule as well meant a hot room paid a
   * fold PLUS a hydrate-and-encode of its whole history on the thread the keystroke
   * is waiting on, every `compactFrames` frames — its own keystrokes or a peer's —
   * and paid it again at `attach` and a third time inside `reconcileFromDoc`'s own
   * fold.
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
   * ⚠ Q4 IS RIGHT ABOUT THE TRIGGER AND WRONG ABOUT ITS PRICE, AND THE PRICE IS ONLY
   * A PROBLEM AT THE OTHER TRIGGER'S FREQUENCY. Q4 and the I26 risk row say a hot
   * room should "compact from their own doc (0.04 ms, no transient doc)". The
   * 0.04 ms does not survive a fragmented history. One held compaction, timed, with
   * `scratchDocs` 0 throughout:
   *
   *   clean 1.4 MB    3.6 ms  and takes nothing — a clean row already IS the encoding
   *   frag   365 KB  35.4 ms  370,247 B -> 361,335 B
   *   frag  1.4 MB   75.0 ms  1,534,589 B -> 1,481,593 B
   *
   * What the previous round measured and rightly rejected was that cost at the FRAME
   * trigger's frequency — every `compactFrames` frames, for ever. At the SIZE
   * trigger's it is once per quadrupling, which on a real row is not once in a
   * session: over 20,000 keystrokes on a held note the trigger fired ZERO times at
   * 1.4 MB clean, 365 KB fragmented and 1.4 MB fragmented, and once or twice on a
   * 13 KB note, where the whole document is small enough that the encode is free.
   * Paired against skipping both triggers — same rows, same keystrokes, same seeds —
   * total typing moved 1048 -> 1086, 912 -> 895, 2166 -> 2034 and 591 -> 579 ms.
   * Noise, in both directions.
   *
   * ⚠ AND SKIPPING BOTH TRIGGERS LEAVES THE ROW BOUNDED BY NOTHING AT ALL. That is
   * not an argument, it is `lastCompactedBytes` read off a held row: with both
   * triggers skipped it is 0 at every size, so the predicate that caps the row is
   * disarmed for as long as the note stays open, and the only bound left is the
   * length of the session. With the size trigger honoured the same rows sat between
   * 1.06x and 1.95x their baseline.
   *
   * ⚠ AND THE ROW IS A JOURNAL WHILE IT IS HELD. It keeps growing — `append` still
   * records every frame, which is what makes a lost frame unrepresentable
   * (`LiveRoom` (a)) — and the eviction reconcile collapses it in one step. What the
   * hold defers is the FRAME trigger; it defers neither the recording nor the cap.
   *
   * ⚠ THE DEFERRAL DOES NOT COMPOUND, BUT IT IS NOT FLAT EITHER — IT IS LINEAR, AND
   * THIS IS THE SLOPE. The claim that it "does not compound" came from two points
   * (12-44 ms after 5,000 keystrokes against 17-39 ms after 600) whose ranges
   * overlapped, which reads as flat and is not. Closing a held note, minimum of five
   * samples at 5k / 10k / 20k / 40k keystrokes:
   *
   *   clean 1.4 MB   12.2  20.5  37.0  66.7 ms    ~1.5 ms per 1,000 keystrokes
   *   frag   365 KB  20.5  25.6  36.1  57.8 ms    ~1.0 ms per 1,000 keystrokes
   *
   * Straight lines, and the slope is NOT note-size independent: the bigger row's is
   * steeper, because each keystroke adds bytes to the row that the close then has to
   * encode. The intercept is the row's own size. This is a real synchronous cost at
   * close and it is not a wash against anything — master holds no ledger, so master's
   * close does none of it.
   *
   * A room this ledger has never held is not created just to say the hold is off.
   */
  setDocHold(room: string, doc: Y.Doc | null): void {
    const row = doc !== null ? this.rowFor(room) : this.rows.get(room);
    if (row !== undefined) row.heldDoc = doc;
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
   *
   * ⚠ AND A STATE VECTOR IS NOT A STATE. THIS IS THE FACT THE FILE MOST NEEDS TO
   * CARRY, AND IT OUTLIVES EVERY CALLER HERE. In Yjs a state vector covers STRUCT
   * CLOCKS and nothing else — the delete set is not in it. So two sides can hold
   * byte-identical state vectors and different text, and a frame that only DELETES
   * moves no clock at all. "Verify then replace" was therefore never verifying what
   * it was replacing; it was safe only while both sides happened to hold identical
   * FRAME SETS, which at eviction they do and on the held schedule they did not.
   * Measured: 193 of 300 random histories reached "vectors agree, row one
   * delete-only frame ahead", and the encoding replaced the row in every one of them.
   *
   * So the replacement is not `compact`. It is `compact` MERGED WITH the row's own
   * diff against the document's state vector — and `diffUpdate` writes the source
   * update's WHOLE delete set, so whatever the row knew is deleted survives the
   * replacement whether or not the document has heard of it. That candidate is a
   * superset of both sides by construction: it is a union that is also compact, so
   * I25's "verifies first or unions" is true of this branch without qualification.
   * Measured at the same frame: row 29,141 B, plain encoding 12,598 B, candidate
   * 12,646 B and text-equal to the row — 48 bytes, and 8-10 bytes on the smaller
   * histories the differential harness generates. Text lost in 0 of 300.
   *
   * The two shapes not taken, measured against it rather than argued about:
   * comparing the DELETE SETS as well as the vectors detects the same gap (20
   * entries against 8) but costs a full decode of the row — cheaper at 196 KB
   * (4.19 ms against 8.27) and DEARER at 743 KB (33.33 against 22.09) — and on
   * detection it can only union, and the union available to it is
   * `mergeUpdates([row, compact])`, measured 94,036 B against a row of 94,026 and
   * an encoding of 71,046: bigger than both sides, so the compaction is defeated and
   * the trigger re-arms on a larger row for ever, which is the vacuous cap this
   * round is also here to close. Having `LiveRoom` declare that the trigger frame is
   * already in the document is what the ordering fix makes unnecessary on the held
   * path, and it does nothing at all for eviction, which is this function's other
   * caller — it puts a correctness precondition in a caller's hands with no way for
   * this file to check it.
   *
   * ⚠ WHAT THE "KEEP THE SMALLER" BRANCH STILL RESTS ON, SAID OUT LOUD. Keeping the
   * row is safe only while the row is not MISSING something the document has, and
   * that is property (a) in `LiveRoom` rather than anything checkable here: every
   * inbound frame is appended before it is delegated and every local update is
   * appended by the room's own listener, so the row is never behind the document.
   * Any future path that can hand this function a document that is AHEAD on
   * deletions must union rather than keep, and it will not be a state vector that
   * tells it so.
   */
  reconcileFromDoc(room: string, doc: Y.Doc): ReconcileOutcome {
    // `foldPending` and NOT `fold`: this call is the compaction, and folding through
    // I26's schedule would encode the same document twice for a held row.
    const row = this.rowFor(room);
    this.foldPending(row);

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
   * ⚠ THE TRANSIENT DOCUMENT IS THE COLD SCHEDULE ONLY; THE SIZE TRIGGER IS NOT. A
   * room a document is holding skips the FRAME trigger and compacts from that
   * document instead of from a scratch one — see `compactFromHeldDoc` just below,
   * and `setDocHold` for what each of those two decisions costs.
   *
   * ⚠ WHO CALLS THIS, AND WHEN, IS PART OF ITS CONTRACT WHEN THE ROW IS HELD. `fold`
   * calls it for a COLD row and deliberately does not for a held one; a held row's
   * caller must call it only once the held document has taken whatever was just
   * appended, because `compactFromHeldDoc` compares the two and a row that is one
   * frame ahead is a row whose deletion the comparison cannot see. `LiveRoom` does
   * that from below its tier delegation and from its own `'update'` listener, and
   * nowhere else.
   */
  compactIfDue(room: string): boolean {
    const row = this.rows.get(room);
    if (row === undefined) return false;
    const held = row.heldDoc;

    if (held !== null && row.lastCompactedBytes === 0) {
      // ⚠ A HELD ROW WITH NO BASELINE HAS NO TRIGGER AT ALL, so the hold arms one
      // rather than inheriting the cold rule's silence. The frame trigger is skipped
      // while held and the size trigger is disarmed until something establishes a
      // baseline, which for a note opened before it was ever compacted is never —
      // and a row bounded by neither trigger is bounded by the length of the session.
      //
      // The baseline is the size the row is at NOW, which is the same rule the vain
      // branch below uses: `lastCompactedBytes` is what the last attempt LEFT, not
      // what some compaction produced. It runs at the first update the held room
      // takes — its own or a peer's — so the pending frames behind it are in and it
      // is the row's true size. Arming is not compacting: this call takes nothing,
      // and the next quadrupling fires.
      this.rearm(row);
      return false;
    }

    // The frame trigger is the cold schedule's. It exists to catch a row that has
    // taken many small frames without growing much, and on a held row it is what
    // bought a hydrate-and-encode every `compactFrames` frames — `setDocHold` has
    // the numbers. The SIZE trigger is I26's bound itself and is honoured on both.
    const byFrames = held === null
      && row.frames - row.framesAtLastCompaction >= this.compactFrames;
    const bySize = row.lastCompactedBytes > 0
      && row.bytes.byteLength > this.compactRatio * row.lastCompactedBytes;
    if (!byFrames && !bySize) return false;

    if (held !== null) return this.compactFromHeldDoc(row, held);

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
   * I26's size trigger for a room a document is HOLDING: compact the row from that
   * document, with no transient one anywhere.
   *
   * The rule is `reconcileFromDoc`'s, minus its union. Encode the held document,
   * compare the two state vectors BYTE for byte, and keep whichever encoding is
   * smaller — both hold the same state once the vectors agree, so keeping the
   * smaller loses nothing and a document encoding is not always the smaller one
   * (`reconcileFromDoc` has the 4.4x-the-wrong-way measurement).
   *
   * ⚠ IT STANDS DOWN ON DISAGREEMENT RATHER THAN UNIONING, AND THAT IS THE
   * DIFFERENCE FROM EVICTION. A union is correct and keeps every byte, but it is not
   * a COMPACTION — merging a fragmented row with a compact encoding keeps the
   * fragmentation and grows the row, so a schedule that unioned would fire again on
   * the result, for ever. Eviction may union because eviction happens once. Here the
   * attempt is counted in `compactionsDeferred` and both triggers re-arm, which
   * defers the compaction by another quadrupling instead of dropping it, and the
   * eviction reconcile unions whatever is still apart.
   *
   * ⚠ A STAND-DOWN IS NOW A DEFECT SIGNAL AND NOT THE ORDINARY CASE. It used to be
   * ordinary — `LiveRoom.onPayload` appends above the tier delegation, so a fold
   * triggered by a remote frame ran one frame ahead of the document, and every
   * attempt in a peer-typed session stood down: measured `compactions 0, deferred 2`
   * over 6,000 all-remote keystrokes at shipped tuning, with the row at 3.58x a
   * baseline the stand-down itself had moved. The caller now runs this schedule
   * AFTER the tier has applied the frame (`fold`'s note), so the two agree at every
   * attempt and `compactionsDeferred` sitting near zero is the assertion that says
   * the cap is landing rather than following the row up.
   *
   * ⚠ ONE STAND-DOWN IS ORDINARY AND IS NOT A DEFECT: a REOPEN. `attach` takes the
   * hold before the hydrate, so the first attempt on a reopened row can find the
   * document still behind it and defer exactly once, re-arming the cap at the
   * uncompacted size. Bounded — one quadrupling — and measured on correct code, so
   * a room reading exactly 1 after a reopen is this and nothing else. Running the
   * schedule after the hydrate would close it, and it is left undone deliberately:
   * a connected fake answers on the caller's stack and cannot express the ABSENCE
   * that makes the case, so the line would ship unpinned. It needs an OFFLINE
   * reopen case, and that belongs with the unit that has one.
   *
   * ⚠ THE STATE VECTORS ARE COMPARED BEFORE THE ENCODE, NOT AFTER. Encoding a
   * fragmented held document is 35-75 ms, and paying it to then discover the two
   * sides disagree is the whole cost thrown away. The document's own vector is
   * O(clients) — 0.00-0.01 ms measured against 2.6-6.0 ms for the encode — and it is
   * byte-identical to the vector of the encoding it would have produced on all 300
   * random multi-client, shuffled-delivery histories the probe generated. If it ever
   * is not, the cost is a compaction deferred and counted, never a byte.
   *
   * ⚠ AND THE REPLACEMENT CARRIES THE ROW'S DELETE SET, BECAUSE THE VECTORS DO NOT.
   * See `reconcileFromDoc`: agreeing state vectors are agreeing struct clocks and
   * say nothing about deletions, so the encoding is merged with the row's own diff
   * before it replaces anything. On the histories this file is tuned against that
   * costs 8-10 bytes, and nothing at all when the row holds no deletion the document
   * does not.
   *
   * ⚠ NOTHING HERE WRITES INTO THE DOCUMENT. It is encoded and its state vector is
   * read; the row is the only thing that changes.
   *
   * ⚠ AND THE PROPERTY THAT PROTECTS DELETED TEXT IS ABOUT `bytes` UNION `pending`,
   * NOT ABOUT `bytes` ALONE. Every branch above leaves `row.bytes` where it was and
   * every one of them is reached with frames still in `pending` — so a stand-down or
   * a vain attempt can leave `bytes` WITHOUT a deletion the document already has.
   * That is safe only because `pending` still holds the frame and every reader
   * (`bytes()`, `stateVector()`, `answerStep1()`) folds before it answers. A future
   * reader that takes `row.bytes` directly is reading a fact this function does not
   * maintain.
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
      // The same arm `reconcileFromDoc` counts: a document that will not encode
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
