// src/sync/ledger-differential.test.ts
// The differential harness the P3 spec asks for by name (§7, "A differential
// harness"), plus the cases that pin `RoomLedger`'s own branches.
//
// WHY THIS FILE IS THE UNIT'S REAL DELIVERABLE. `RoomLedger` answers a peer's
// handshake, reports what this client holds, and decides what to keep at an
// eviction, all WITHOUT a document. It does that through three yjs APIs —
// `mergeUpdates`, `encodeStateVectorFromUpdate` and `diffUpdate` — which are far
// less travelled than `doc.applyUpdate` and are now load-bearing for every closed
// note in the vault. Nothing in this repo has ever cross-checked them.
//
// So every doc-free answer here is computed a second time the expensive way, on
// the same inputs, and the two are compared:
//
//   sv       `encodeStateVectorFromUpdate(bytes)`  vs  `encodeStateVector(doc)`
//   diff     `diffUpdate(bytes, sv)`               vs  `encodeStateAsUpdate(doc, sv)`
//   merge    text of merged bytes                  vs  text of sequential applies
//
// ⚠ AND THE MIDDLE ONE IS NOT A BYTE COMPARISON, WHICH IS A FINDING RATHER THAN A
// CONVENIENCE. Measured on this yjs: for a three-frame history and an empty asking
// state vector, `diffUpdate` returns 31 bytes where `encodeStateAsUpdate` returns
// 23 — the doc-free answer carries the history's own framing, the doc-based one
// carries the document's compacted runs. They are different ENCODINGS of the same
// information, so the assertion has to be about what they DO: apply each to a peer
// that is genuinely at the asking state vector, and require that both peers land
// on the same text and the same state vector as the full document. A byte
// comparison here would have been written, would have failed, and would have been
// "fixed" by weakening it to a length check.
//
// The other half of the file is the ledger's own branches, and the rule is that
// every one of them is REACHABLE by a test rather than argued for in a comment:
// the malformed frame, both of I26's triggers at their boundary in both
// directions, the compaction that would grow the bytes, the three arms of
// `reconcileFromDoc` including the one where the document refuses to encode, and
// the conservation identity that says no frame went anywhere unaccounted.
//
// `SL_LEDGER_ROOMS` scales the storm case: 250 by default so `npm test` stays a
// unit suite, on `server/test/mux.test.js`'s `SL_MUX_ROOMS` precedent.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as Y from 'yjs';

import { EMPTY_UPDATE, RoomLedger, type RoomLedgerOptions } from './RoomLedger.ts';

const ROOMS = Number(process.env.SL_LEDGER_ROOMS ?? 250);

/** The shipped values, so the default case is the shipped schedule. */
const SHIPPED: RoomLedgerOptions = {
  compactFrames: 500,
  compactRatio: 4,
  foldPendingMax: 500,
};

/** A schedule that never compacts, for the cases that are about the merge alone. */
const NEVER: RoomLedgerOptions = {
  compactFrames: 1_000_000,
  compactRatio: 1_000_000,
  foldPendingMax: 1_000_000,
};

function room(n: number): string {
  return `n_${String(n).padStart(22, 'a')}`;
}

// ================================================================ the doc-based twin

/**
 * The expensive answer to every question the ledger answers cheaply.
 *
 * This is the ORACLE, and it is deliberately the most obvious implementation
 * anybody would write if heap were free: one `Y.Doc` per room, `applyUpdate` per
 * frame, and the document's own encoders for everything else. Its whole value is
 * that it shares no code with the thing it is checking.
 */
class DocOracle {
  private readonly docs = new Map<string, Y.Doc>();
  /** Frames the document REFUSED, which is the other half of the malformed claim. */
  readonly refused: string[] = [];

  append(name: string, update: Uint8Array): void {
    try {
      Y.applyUpdate(this.doc(name), update);
    } catch {
      this.refused.push(name);
    }
  }

  doc(name: string): Y.Doc {
    let doc = this.docs.get(name);
    if (doc === undefined) {
      doc = new Y.Doc();
      this.docs.set(name, doc);
    }
    return doc;
  }

  stateVector(name: string): Uint8Array {
    return Y.encodeStateVector(this.doc(name));
  }

  answerStep1(name: string, theirs: Uint8Array): Uint8Array {
    return Y.encodeStateAsUpdate(this.doc(name), theirs);
  }

  text(name: string): string {
    return this.doc(name).getText('content').toString();
  }

  destroy(): void {
    for (const doc of this.docs.values()) doc.destroy();
    this.docs.clear();
  }
}

/** The text an update encodes, read the only way a text can be read. */
function textOf(update: Uint8Array): string {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, update);
  const text = doc.getText('content').toString();
  doc.destroy();
  return text;
}

/** A document holding exactly these frames, in this order. */
function replay(frames: readonly Uint8Array[]): Y.Doc {
  const doc = new Y.Doc();
  for (const frame of frames) Y.applyUpdate(doc, frame);
  return doc;
}

/**
 * A `Y.Doc` whose encode THROWS — the instrument `reconcileFromDoc`'s third arm
 * needs, and the one the spec's §7 asks for by name ("a store double whose encode
 * can THROW").
 *
 * It is a REAL document with a real history, not a duck-typed stand-in: the point
 * of the case is that the ledger caught a refusal from the encoder it actually
 * calls, on an object it would actually be handed, and kept the bytes it already
 * had. A `{}` cast to `Y.Doc` would prove that yjs throws on garbage, which is not
 * the claim.
 */
function refusingDoc(reason: string): Y.Doc {
  const doc = new Y.Doc();
  doc.getText('content').insert(0, 'bytes that will never be encoded');
  Object.defineProperty(doc, 'store', {
    configurable: true,
    get(): never { throw new Error(reason); },
  });
  return doc;
}

// ================================================================ histories

/** Deterministic, so a failing seed is a failing seed on every machine. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface History {
  /** Every update the writing document emitted, in the order it emitted them. */
  readonly frames: Uint8Array[];
  /** What the writer ended up holding. */
  readonly text: string;
}

/**
 * One room's worth of edits, as the frames a peer would have seen.
 *
 * The mix is deliberate: single-character typing (the common case and the one
 * `mergeUpdates` grows on), bulk inserts (a paste, a projection), scattered
 * single-character deletes (the shape that makes a COMPACTION bigger than the
 * merge) and bulk deletes (a cut).
 */
function history(seed: number, ops: number): History {
  const doc = new Y.Doc();
  const frames: Uint8Array[] = [];
  doc.on('update', (update: Uint8Array) => { frames.push(update); });
  const text = doc.getText('content');
  const next = rng(seed);

  for (let i = 0; i < ops; i++) {
    const roll = next();
    const len = text.length;
    if (roll < 0.55 || len === 0) {
      text.insert(Math.floor(next() * (len + 1)), 'abcdefghij'[Math.floor(next() * 10)]);
    } else if (roll < 0.75) {
      text.insert(Math.floor(next() * (len + 1)), 'lorem ipsum dolor sit amet ');
    } else if (roll < 0.92) {
      text.delete(Math.floor(next() * len), 1);
    } else {
      const at = Math.floor(next() * len);
      text.delete(at, Math.min(len - at, 1 + Math.floor(next() * 20)));
    }
  }

  const out = { frames, text: text.toString() };
  doc.destroy();
  return out;
}

/**
 * Plain typing: one character at the end, `ops` times, which is the shape the
 * spec's own I26 measurement used.
 *
 * ⚠ IT IS A SEPARATE GENERATOR BECAUSE COMPACTION IS HISTORY-DEPENDENT, and that
 * is a finding rather than a fixture convenience. Measured on this yjs: the
 * document encoding of 500 appended keystrokes is 0.11x the merged frames, and the
 * document encoding of 60 random-POSITION edits is 0.98x — while a bulk insert
 * cut up by 100 scattered single-character deletes encodes to 4.4x the merged
 * frames, because the document has to carry every split the deletes made. So every
 * case below that asserts "the compaction shrank" uses typing, and the cases that
 * assert "it did not, and was refused" use the shapes that do not.
 */
function typing(ops: number): History {
  const doc = new Y.Doc();
  const frames: Uint8Array[] = [];
  doc.on('update', (update: Uint8Array) => { frames.push(update); });
  const text = doc.getText('content');
  for (let i = 0; i < ops; i++) text.insert(text.length, 'abcdefghij'[i % 10]);
  const out = { frames, text: text.toString() };
  doc.destroy();
  return out;
}

/** A shuffle with the same seed discipline, for the out-of-order cases. */
function shuffled<T>(items: readonly T[], seed: number): T[] {
  const out = [...items];
  const next = rng(seed);
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(next() * (i + 1));
    const swap = out[i];
    out[i] = out[j];
    out[j] = swap;
  }
  return out;
}

// ================================================================ §7's three assertions

test('the ledger\'s state vector is the document\'s, byte for byte', () => {
  // §7 assertion one. Byte equality is claimed here and NOT for the diff below,
  // and the difference is real rather than a style choice: a state vector is a
  // canonical map of client to clock, so two encoders of the same state must agree
  // exactly, and this is what `reconcileFromDoc` compares to decide whether it may
  // replace bytes or must union them.
  for (let seed = 1; seed <= 24; seed++) {
    const h = history(seed, 40);
    const ledger = new RoomLedger(NEVER);
    const name = room(seed);
    for (const frame of h.frames) ledger.append(name, frame);

    const doc = replay(h.frames);
    assert.deepEqual(
      ledger.stateVector(name),
      Y.encodeStateVector(doc),
      `seed ${seed}: the doc-free state vector is not the document's`,
    );
    assert.equal(textOf(ledger.bytes(name)), h.text, `seed ${seed}: the bytes lost text`);
    doc.destroy();
    ledger.destroy();
  }
});

test('the ledger\'s answer to a Step1 brings a peer exactly where the document would', () => {
  // §7 assertion two, stated as EFFECT rather than as bytes — see the header. The
  // asking state vectors are taken from real peers at real points in the history,
  // including a peer that has everything (the answer must be empty of content) and
  // a peer that has nothing (I24's full re-download).
  let compared = 0;
  let differedByBytes = 0;

  for (let seed = 1; seed <= 16; seed++) {
    const h = history(seed, 40);
    const name = room(seed);
    const ledger = new RoomLedger(NEVER);
    for (const frame of h.frames) ledger.append(name, frame);
    const full = replay(h.frames);

    for (const cut of [0, 1, Math.floor(h.frames.length / 2), h.frames.length]) {
      const peer = replay(h.frames.slice(0, cut));
      const asking = Y.encodeStateVector(peer);

      const docFree = ledger.answerStep1(name, asking);
      const docBased = Y.encodeStateAsUpdate(full, asking);
      assert.notEqual(docFree, null, `seed ${seed} cut ${cut}: the ledger refused a valid ask`);
      compared += 1;
      if (docFree!.byteLength !== docBased.byteLength) differedByBytes += 1;

      const viaLedger = replay(h.frames.slice(0, cut));
      Y.applyUpdate(viaLedger, docFree as Uint8Array);
      const viaDoc = replay(h.frames.slice(0, cut));
      Y.applyUpdate(viaDoc, docBased);

      assert.equal(
        viaLedger.getText('content').toString(), h.text,
        `seed ${seed} cut ${cut}: the doc-free answer did not converge the peer`,
      );
      assert.equal(
        viaDoc.getText('content').toString(), h.text,
        `seed ${seed} cut ${cut}: the ORACLE did not converge the peer either`,
      );
      assert.deepEqual(
        Y.encodeStateVector(viaLedger), Y.encodeStateVector(viaDoc),
        `seed ${seed} cut ${cut}: the two answers left the peer in different states`,
      );

      peer.destroy();
      viaLedger.destroy();
      viaDoc.destroy();
    }
    full.destroy();
    ledger.destroy();
  }

  assert.ok(compared >= 64, `the differential compared ${compared} answers`);
  // The finding this file's header records. If this ever drops to zero the two
  // encoders have converged, and the effect-based assertion above could be
  // tightened to bytes — but nobody may assume that without measuring it again.
  assert.ok(
    differedByBytes > 0,
    'the two encoders produced byte-identical answers everywhere, which is not what '
    + 'was measured when this harness was written; re-read the header before relying '
    + 'on it',
  );
});

test('merging updates and applying them one by one reach the same text', () => {
  // §7 assertion three. The ledger's whole shape rests on this: it never applies a
  // frame anywhere, it only merges, and "merge then apply" has to be the same
  // thing as "apply then apply" or a closed note reopens missing an edit.
  for (let seed = 1; seed <= 24; seed++) {
    const h = history(seed, 30);
    let merged: Uint8Array = EMPTY_UPDATE;
    for (const frame of h.frames) merged = Y.mergeUpdates([merged, frame]);

    const sequential = replay(h.frames);
    assert.equal(textOf(merged), sequential.getText('content').toString(), `seed ${seed}`);
    assert.deepEqual(Y.encodeStateVectorFromUpdate(merged), Y.encodeStateVector(sequential));
    sequential.destroy();
  }
});

// ================================================================ the frame stream

test('a malformed frame is refused by the merge, and the document refuses it too', () => {
  // The agreement the plan asks for by name: the ledger must not be STRICTER than
  // a document (it would drop frames a hot room would have accepted) and it must
  // not be LOOSER (it would store bytes no document can hydrate, which is the one
  // state `fold`'s induction rests on not existing).
  const malformed = [
    new Uint8Array([0, 2, 9, 9, 9]),
    new Uint8Array([1]),
    new Uint8Array([255, 255, 255]),
    new Uint8Array([1, 1, 1]),
  ];

  for (const frame of malformed) {
    assert.throws(() => Y.mergeUpdates([EMPTY_UPDATE, frame]), 'the merge accepted it');
    const doc = new Y.Doc();
    assert.throws(() => Y.applyUpdate(doc, frame), 'the document accepted what the merge refused');
    doc.destroy();
  }

  // And through the ledger, with good frames on both sides of the bad one.
  const h = history(7, 12);
  const name = room(7);
  const ledger = new RoomLedger(NEVER);
  const oracle = new DocOracle();

  const stream = [...h.frames];
  stream.splice(4, 0, malformed[0]);
  stream.splice(9, 0, malformed[1]);
  for (const frame of stream) {
    ledger.append(name, frame);
    oracle.append(name, frame);
  }

  const census = ledger.room(name);
  assert.equal(textOf(ledger.bytes(name)), h.text, 'the good frames still made the text');
  assert.equal(oracle.text(name), h.text, 'and the oracle agrees the bad ones were droppable');
  assert.equal(census!.frames, stream.length, 'every arrival was counted');
  assert.equal(ledger.room(name)!.malformed, 2, 'and exactly the two bad ones were refused');
  assert.equal(ledger.room(name)!.folded, h.frames.length, 'the rest were folded');
  assert.equal(oracle.refused.length, 2, 'the document refused the same two');

  ledger.destroy();
  oracle.destroy();
});

test('re-appending a frame changes nothing, in either order', () => {
  // The fake's `duplicate()` knob, asked of the ledger. `append` is a push with no
  // membership test, so idempotence is `mergeUpdates`' and has to be measured
  // rather than assumed — and it is what lets the push be a push.
  const h = history(11, 25);
  const name = room(11);

  const orders: Array<{ label: string; frames: Uint8Array[] }> = [
    { label: 'in order', frames: [...h.frames] },
    { label: 'every frame twice', frames: h.frames.flatMap((f) => [f, f]) },
    { label: 'the whole stream twice', frames: [...h.frames, ...h.frames] },
    { label: 'the whole stream, then reversed', frames: [...h.frames, ...[...h.frames].reverse()] },
    { label: 'reversed, then in order', frames: [...[...h.frames].reverse(), ...h.frames] },
  ];

  const first = new RoomLedger(NEVER);
  for (const frame of orders[0].frames) first.append(name, frame);
  const expected = first.bytes(name);

  for (const { label, frames } of orders) {
    const ledger = new RoomLedger(NEVER);
    for (const frame of frames) ledger.append(name, frame);
    assert.equal(textOf(ledger.bytes(name)), h.text, `${label}: the text moved`);
    assert.deepEqual(
      ledger.stateVector(name), Y.encodeStateVectorFromUpdate(expected),
      `${label}: the state vector moved`,
    );
    assert.equal(ledger.room(name)!.malformed, 0, `${label}: a duplicate was called malformed`);
    assert.equal(
      ledger.room(name)!.folded, frames.length,
      `${label}: a duplicate went unaccounted`,
    );
    ledger.destroy();
  }
  first.destroy();
});

test('frames delivered out of order fold to the same bytes as frames in order', () => {
  // `hold`/`release` on one room while another kept flowing is a shipped capability
  // of the fake, so a shuffled stream is a real arrival order rather than a
  // hypothetical one.
  for (let seed = 1; seed <= 12; seed++) {
    const h = history(seed, 30);
    const name = room(seed);

    const ordered = new RoomLedger(NEVER);
    for (const frame of h.frames) ordered.append(name, frame);

    const jumbled = new RoomLedger(NEVER);
    for (const frame of shuffled(h.frames, seed * 31)) jumbled.append(name, frame);

    assert.equal(textOf(jumbled.bytes(name)), h.text, `seed ${seed}: out of order lost text`);
    assert.deepEqual(
      jumbled.stateVector(name), ordered.stateVector(name),
      `seed ${seed}: out of order reached a different state`,
    );
    ordered.destroy();
    jumbled.destroy();
  }
});

test('an unknown room answers from the constant, and holds no row for having been asked', () => {
  // The S10 lock in behavioural form. `EMPTY_UPDATE` is asserted to BE what an
  // empty document encodes to, so the constant is not merely a plausible pair of
  // bytes somebody typed.
  const empty = new Y.Doc();
  assert.deepEqual(EMPTY_UPDATE, Y.encodeStateAsUpdate(empty), 'EMPTY_UPDATE is not an empty doc');
  assert.deepEqual([...EMPTY_UPDATE], [0, 0]);

  const ledger = new RoomLedger(SHIPPED);
  const name = room(99);
  assert.deepEqual(ledger.stateVector(name), Y.encodeStateVector(empty), 'sv of nothing');
  assert.deepEqual(
    ledger.answerStep1(name, Y.encodeStateVector(empty)), Y.encodeStateAsUpdate(empty, Y.encodeStateVector(empty)),
    'an unknown room answered something an empty document would not have',
  );
  assert.deepEqual(ledger.roomNames(), [], 'reading an unknown room allocated a row for it');
  assert.equal(ledger.census().rows, 0);
  assert.equal(ledger.room(name), undefined);

  empty.destroy();
  ledger.destroy();
});

test('a Step1 whose state vector will not decode is answered with nothing, and counted', () => {
  // A state vector is a frame from the wire and can be anything. Replying nothing
  // is safe because a Step1 is a question the peer will ask again; throwing out of
  // a frame handler would take the frames behind it too.
  const h = history(3, 10);
  const name = room(3);
  const ledger = new RoomLedger(NEVER);
  for (const frame of h.frames) ledger.append(name, frame);

  assert.equal(ledger.answerStep1(name, new Uint8Array([255, 255, 255, 255])), null);
  assert.equal(ledger.room(name)!.answersRefused, 1);
  assert.equal(ledger.census().answersRefused, 1);

  // And the room is untouched: the next honest ask is answered.
  const peer = new Y.Doc();
  const answer = ledger.answerStep1(name, Y.encodeStateVector(peer));
  assert.notEqual(answer, null);
  Y.applyUpdate(peer, answer as Uint8Array);
  assert.equal(peer.getText('content').toString(), h.text);
  peer.destroy();
  ledger.destroy();
});

// ================================================================ I26, both triggers

test('the frame trigger fires at the threshold and not one frame before it (I26)', () => {
  const threshold = 60;
  const options: RoomLedgerOptions = {
    compactFrames: threshold, compactRatio: 1_000_000, foldPendingMax: 1_000_000,
  };
  const h = typing(threshold + 5);
  const name = room(5);

  const below = new RoomLedger(options);
  for (let i = 0; i < threshold - 1; i++) below.append(name, h.frames[i]);
  below.fold(name);
  assert.equal(below.room(name)!.compactions, 0, 'compacted one frame early');
  assert.equal(below.room(name)!.compactionsVain, 0);
  const uncompacted = below.room(name)!.bytes;

  const at = new RoomLedger(options);
  for (let i = 0; i < threshold; i++) at.append(name, h.frames[i]);
  at.fold(name);
  assert.equal(at.room(name)!.compactions, 1, 'did not compact at the threshold');
  assert.ok(
    at.room(name)!.bytes < uncompacted,
    `compaction did not shrink: ${at.room(name)!.bytes} vs ${uncompacted}`,
  );
  assert.equal(at.room(name)!.lastCompactedBytes, at.room(name)!.bytes);

  // And the text survived it, which is the only reason any of this is allowed.
  const expected = replay(h.frames.slice(0, threshold));
  assert.equal(textOf(at.bytes(name)), expected.getText('content').toString());
  assert.deepEqual(at.stateVector(name), Y.encodeStateVector(expected));

  // The trigger re-arms rather than latching: it does not fire again on the next
  // fold, and it does fire again a threshold later.
  at.fold(name);
  assert.equal(at.room(name)!.compactions, 1, 'compacted again with no new frames');

  expected.destroy();
  below.destroy();
  at.destroy();
});

test('the size trigger fires the first fold past the ratio, and not while under it (I26)', () => {
  // ⚠ THE RATIO IS AGAINST THE LAST COMPACTED SIZE, not against projected text —
  // the recorded deviation from I26 as written, because a cold room has no
  // projected text without the document the tier exists not to build. What this
  // case pins is that the deviation is a SCHEDULE and not a suggestion: the
  // predicate is checked at EVERY fold, it is strict, and it is disarmed until a
  // baseline exists.
  //
  // The baseline is established through `reconcileFromDoc` rather than through the
  // frame trigger, so this case has exactly one trigger armed and nothing to
  // attribute a firing to but the size.
  const ratio = 4;
  const name = room(6);
  const h = typing(2_000);
  const ledger = new RoomLedger({
    compactFrames: 1_000_000, compactRatio: ratio, foldPendingMax: 1,
  });

  // Before any compaction the size trigger is DISARMED, or a fresh room would
  // compact against EMPTY_UPDATE's two bytes on its very first frame.
  for (let i = 0; i < 40; i++) ledger.append(name, h.frames[i]);
  assert.equal(ledger.room(name)!.compactions, 0, 'the size trigger fired with no baseline');
  assert.equal(ledger.room(name)!.compactionsVain, 0);

  const doc = replay(h.frames.slice(0, 40));
  assert.equal(ledger.reconcileFromDoc(name, doc), 'compacted');
  doc.destroy();
  const baseline = ledger.room(name)!.lastCompactedBytes;
  assert.ok(baseline > 0 && baseline === ledger.room(name)!.bytes);

  // Now one frame at a time, checking BOTH sides of the boundary at every step:
  // under the ratio nothing may fire, and the step that fires must be the one that
  // took the bytes past it.
  let firedAt = -1;
  for (let i = 40; i < h.frames.length; i++) {
    const before = ledger.bytes(name).slice();
    const compactionsBefore = ledger.room(name)!.compactions;
    ledger.append(name, h.frames[i]);                 // foldPendingMax 1, so this folds
    const now = ledger.room(name)!;

    if (now.compactions === compactionsBefore && now.compactionsVain === 0) {
      assert.ok(
        now.bytes <= ratio * baseline,
        `no compaction at ${now.bytes} B against a ${baseline} B baseline, which is past `
        + `${ratio}x — the size trigger did not fire when it was due`,
      );
      continue;
    }

    firedAt = i;
    const wouldHaveBeen = Y.mergeUpdates([before, h.frames[i]]).byteLength;
    assert.ok(
      wouldHaveBeen > ratio * baseline,
      `compacted at ${wouldHaveBeen} B against a ${baseline} B baseline, which is inside `
      + `${ratio}x — the size trigger fired early`,
    );
    break;
  }

  assert.ok(firedAt > 40, 'the size trigger never fired at all');
  assert.equal(textOf(ledger.bytes(name)), replayText(h.frames.slice(0, firedAt + 1)));
  assert.ok(ledger.room(name)!.bytes < ratio * baseline, 'the compaction left it over the band');
  ledger.destroy();
});

function replayText(frames: readonly Uint8Array[]): string {
  const doc = replay(frames);
  const text = doc.getText('content').toString();
  doc.destroy();
  return text;
}

test('a compaction that would GROW the bytes is discarded, counted, and not retried', () => {
  // The inverted ratio, and it is measured rather than imagined. A bulk insert
  // followed by scattered single-character deletes merges to 463 B and encodes to
  // 2,026 B on this yjs — 4.4x the WRONG way, because the document has to carry
  // every split the deletes made. Taking that compaction would grow the number it
  // was scheduled to shrink and then schedule itself again, forever.
  const doc = new Y.Doc();
  const frames: Uint8Array[] = [];
  doc.on('update', (u: Uint8Array) => { frames.push(u); });
  const text = doc.getText('content');
  text.insert(0, 'a'.repeat(200));
  for (let i = 0; i < 100; i++) text.delete(i, 1);
  const expected = text.toString();
  doc.destroy();

  const name = room(8);
  const ledger = new RoomLedger({
    compactFrames: frames.length, compactRatio: 4, foldPendingMax: 1_000_000,
  });
  for (const frame of frames) ledger.append(name, frame);
  const merged = (() => { let b: Uint8Array = EMPTY_UPDATE; for (const f of frames) b = Y.mergeUpdates([b, f]); return b; })();
  const wouldBe = Y.encodeStateAsUpdate(replay(frames));
  assert.ok(
    wouldBe.byteLength > merged.byteLength,
    `this history no longer inverts the ratio: merged ${merged.byteLength}, `
    + `compacted ${wouldBe.byteLength}. Find one that does, or the case is vacuous.`,
  );

  ledger.fold(name);
  const after = ledger.room(name)!;
  assert.equal(after.compactionsVain, 1, 'a growing compaction was not counted vain');
  assert.equal(after.compactions, 0, 'a growing compaction was taken');
  assert.equal(after.bytes, merged.byteLength, 'the bytes grew anyway');
  assert.equal(textOf(ledger.bytes(name)), expected, 'and the text is still right');

  // Not retried: the next fold does not try again, because both triggers were
  // re-armed from the size the row KEPT.
  ledger.fold(name);
  ledger.stateVector(name);
  assert.equal(ledger.room(name)!.compactionsVain, 1, 'it tried again immediately');
  assert.equal(ledger.room(name)!.compactions, 0);
  ledger.destroy();
});

test('compacting a room that is already compact shrinks nothing, and says so', () => {
  // The other vain shape, and the commoner one: a stream of DUPLICATES, which the
  // fake can produce by name. The frame count climbs to the trigger, the bytes do
  // not move because `mergeUpdates` is idempotent, and the compaction that comes
  // round finds there is nothing left to do.
  const threshold = 12;
  const h = typing(threshold);
  const name = room(13);
  const ledger = new RoomLedger({
    compactFrames: threshold, compactRatio: 1_000_000, foldPendingMax: 1_000_000,
  });

  for (const frame of h.frames) ledger.append(name, frame);
  ledger.fold(name);
  assert.equal(ledger.room(name)!.compactions, 1, 'the room was never compacted in the first place');
  const compact = ledger.room(name)!.bytes;

  for (let i = 0; i < threshold; i++) ledger.append(name, h.frames[i % h.frames.length]);
  ledger.fold(name);

  const after = ledger.room(name)!;
  assert.equal(after.bytes, compact, 'duplicates changed the bytes');
  assert.equal(after.compactionsVain, 1, 'a compaction that shrank nothing was counted as a win');
  assert.equal(after.compactions, 1, 'and it was counted twice');
  assert.equal(textOf(ledger.bytes(name)), h.text);
  ledger.destroy();
});

// ================================================================ reconcileFromDoc — I25

test('reconcile replaces the bytes when the state vectors agree, and calls it a compaction', () => {
  const h = typing(120);
  const name = room(21);
  const ledger = new RoomLedger(NEVER);
  for (const frame of h.frames) ledger.append(name, frame);
  const before = ledger.bytes(name).byteLength;

  const doc = replay(h.frames);
  assert.equal(ledger.reconcileFromDoc(name, doc), 'compacted');

  const after = ledger.room(name)!;
  assert.equal(after.divergences, 0, 'agreeing state vectors were called a divergence');
  assert.equal(after.evictFallbacks, 0);
  assert.equal(after.compactions, 1, 'the free compaction was not counted');
  assert.ok(after.bytes < before, `evicting did not compact: ${after.bytes} vs ${before}`);
  assert.equal(after.lastCompactedBytes, after.bytes, 'the ratio baseline was not moved');
  assert.equal(textOf(ledger.bytes(name)), h.text);
  assert.deepEqual(ledger.stateVector(name), Y.encodeStateVector(doc));

  doc.destroy();
  ledger.destroy();
});

test('reconcile KEEPS the bytes when the document would encode bigger, and says so', () => {
  // ⚠ THE BRANCH THE PLAN DID NOT HAVE, and it exists because the measurement
  // disagreed with the plan. "State vectors agree, so replace — a free compaction"
  // is true for typing and FALSE for editing that splits items: a bulk insert cut
  // up by scattered single-character deletes merges to 463 B and encodes to
  // 2,026 B. Replacing unconditionally would make every eviction of such a room
  // grow the ledger 4x, on the path whose whole justification is that it is free.
  //
  // The state vectors agreed, so both encodings hold the same state and keeping
  // either is correct. Keeping the smaller is the rule `compactIfDue` already had.
  const doc = new Y.Doc();
  const frames: Uint8Array[] = [];
  doc.on('update', (u: Uint8Array) => { frames.push(u); });
  const text = doc.getText('content');
  text.insert(0, 'a'.repeat(200));
  for (let i = 0; i < 100; i++) text.delete(i, 1);

  const name = room(25);
  const ledger = new RoomLedger(NEVER);
  for (const frame of frames) ledger.append(name, frame);
  const before = ledger.bytes(name).slice();
  assert.ok(
    Y.encodeStateAsUpdate(doc).byteLength > before.byteLength,
    'this history no longer inverts the ratio; the case is vacuous',
  );

  assert.equal(ledger.reconcileFromDoc(name, doc), 'verified');
  const after = ledger.room(name)!;
  assert.equal(after.bytes, before.byteLength, 'the eviction grew the ledger');
  assert.equal(after.compactions, 0, 'a compaction that grew the bytes was counted as one');
  assert.equal(after.compactionsVain, 1, 'and it was not counted vain either');
  assert.equal(after.divergences, 0);
  assert.equal(textOf(ledger.bytes(name)), text.toString(), 'and the text is still right');
  assert.deepEqual(ledger.stateVector(name), Y.encodeStateVector(doc));

  doc.destroy();
  ledger.destroy();
});

test('reconcile UNIONS when the document is ahead, and keeps what only it had', () => {
  // The hot room that took edits the ledger's own listener never saw — the exact
  // failure a mutant produces by removing the local-origin append. The union is
  // what makes that a counted divergence instead of lost content.
  const h = history(22, 60);
  const name = room(22);
  const ledger = new RoomLedger(NEVER);
  for (const frame of h.frames) ledger.append(name, frame);

  const doc = replay(h.frames);
  doc.getText('content').insert(0, 'ONLY THE DOCUMENT SAW THIS ');
  const expected = doc.getText('content').toString();

  assert.equal(ledger.reconcileFromDoc(name, doc), 'unioned');
  assert.equal(ledger.room(name)!.divergences, 1, 'the drift was not counted');
  assert.equal(ledger.room(name)!.compactions, 0, 'a union was called a compaction');
  assert.equal(textOf(ledger.bytes(name)), expected, 'the document-only edit was discarded');
  assert.deepEqual(ledger.stateVector(name), Y.encodeStateVector(doc));

  doc.destroy();
  ledger.destroy();
});

test('reconcile UNIONS when the LEDGER is ahead, and discards nothing either way', () => {
  // The other direction, and the one an assignment would silently destroy: a
  // remote frame that arrived while the document was being torn down. Whichever
  // side is ahead wins because neither side is trusted — that is I25 as structure.
  const h = history(23, 60);
  const name = room(23);
  const ledger = new RoomLedger(NEVER);
  for (const frame of h.frames) ledger.append(name, frame);

  // A frame the document never saw, made by a genuinely different writer.
  const peer = replay(h.frames);
  const late: Uint8Array[] = [];
  peer.on('update', (u: Uint8Array) => { late.push(u); });
  peer.getText('content').insert(0, 'ONLY THE LEDGER SAW THIS ');
  const expected = peer.getText('content').toString();
  for (const frame of late) ledger.append(name, frame);

  const doc = replay(h.frames);                      // still behind
  assert.equal(ledger.reconcileFromDoc(name, doc), 'unioned');
  assert.equal(ledger.room(name)!.divergences, 1);
  assert.equal(textOf(ledger.bytes(name)), expected, 'the ledger-only edit was discarded');
  assert.deepEqual(
    ledger.stateVector(name), Y.encodeStateVector(peer),
    'the union did not carry both sides',
  );

  peer.destroy();
  doc.destroy();
  ledger.destroy();
});

test('reconcile folds and counts a fallback when the document refuses to encode', () => {
  const h = history(24, 40);
  const name = room(24);
  const ledger = new RoomLedger(NEVER);
  for (const frame of h.frames) ledger.append(name, frame);
  assert.ok(ledger.room(name)!.pending > 0, 'nothing was pending, so the fold proves nothing');

  const doc = refusingDoc('the store is torn');
  assert.equal(ledger.reconcileFromDoc(name, doc), 'folded', 'the refusal escaped');

  const after = ledger.room(name)!;
  assert.equal(after.evictFallbacks, 1, 'the fallback was not counted');
  assert.equal(after.divergences, 0, 'a refusal was called a divergence');
  assert.equal(after.compactions, 0);
  assert.equal(after.pending, 0, 'the pending frames were not folded');
  assert.equal(textOf(ledger.bytes(name)), h.text, 'a refused encode cost bytes');
  ledger.destroy();
});

// ============================================ a state vector is not a state (I25)

/**
 * A typed history, plus ONE more frame that only DELETES — no structs, no clock.
 *
 * ⚠ THE FRAME THIS FIXTURE EXISTS FOR IS THE ONE NO STATE VECTOR CAN SEE. In Yjs a
 * state vector covers struct clocks and the delete set is not in it, so a peer's
 * backspace moves nothing a vector comparison can compare. Everything downstream of
 * "the state vectors agree, so both sides hold the same state" is false in exactly
 * this case, and it is not exotic: it is a peer pressing backspace.
 *
 * Typing rather than scattered editing, because these cases are about the branch
 * that REPLACES, and only typing makes the document's encoding the smaller one
 * (0.11x; see `typing`).
 */
function typingThenOneDelete(ops: number, cut: number): {
  frames: Uint8Array[];
  deleteFrame: Uint8Array;
  /** The text a side that took the delete frame holds. */
  text: string;
  /** The text a side that did NOT take it holds. */
  textWithout: string;
} {
  const doc = new Y.Doc();
  const frames: Uint8Array[] = [];
  doc.on('update', (update: Uint8Array) => { frames.push(update); });
  const text = doc.getText('content');
  for (let i = 0; i < ops; i++) text.insert(text.length, 'abcdefghij'[i % 10]);
  const before = frames.splice(0);
  const textWithout = text.toString();
  text.delete(0, cut);
  assert.equal(frames.length, 1, 'the cut wrote more than one frame');
  const deleteFrame = frames[0]!;
  assert.equal(
    Y.decodeUpdate(deleteFrame).structs.length, 0,
    'the cut carried structs, so it moves the state vector and these cases are vacuous',
  );
  const out = { frames: before, deleteFrame, text: text.toString(), textWithout };
  doc.destroy();
  return out;
}

test('reconcile keeps a DELETION the document has not heard of, which no state vector reports', () => {
  // ⚠ THE PREMISE UNDER "VERIFY THEN REPLACE", TESTED DIRECTLY. `reconcileFromDoc`
  // compares state vectors and then replaces the row with the document's encoding.
  // That was only ever safe because both sides happened to hold identical FRAME
  // SETS — at eviction they do. Hand it a row one delete-only frame ahead and the
  // vectors still agree, the replacement is still taken, and the deletion is gone
  // from the row: measured over 300 random histories, 193 reached this state and the
  // replacement lost text in every one of them.
  //
  // The row is what `attach` hydrates the next open from and what a peer's Step1 is
  // answered from, so what this case is really asserting is that a closed note does
  // not hand back text its owner deleted.
  const h = typingThenOneDelete(400, 300);
  const name = room(26);
  const ledger = new RoomLedger(NEVER);
  for (const frame of h.frames) ledger.append(name, frame);
  ledger.append(name, h.deleteFrame);

  // The document holds every frame EXCEPT the delete, which is the whole fixture.
  const doc = replay(h.frames);
  assert.deepEqual(
    ledger.stateVector(name), Y.encodeStateVector(doc),
    'the two sides differ by something a state vector CAN see, so this case is not '
    + 'about the delete set at all',
  );
  const rowBefore = ledger.bytes(name).byteLength;
  assert.ok(
    Y.encodeStateAsUpdate(doc).byteLength < rowBefore,
    'the document would not encode smaller, so the replacing branch is never reached',
  );

  assert.equal(ledger.reconcileFromDoc(name, doc), 'compacted');
  const after = ledger.room(name)!;
  assert.equal(after.divergences, 0, 'the state vectors agreed; this was not a divergence');
  assert.equal(after.compactions, 1);
  assert.ok(after.bytes < rowBefore, `the row did not shrink: ${after.bytes} vs ${rowBefore}`);
  assert.equal(
    textOf(ledger.bytes(name)), h.text,
    'the row came back holding text the delete frame had removed. Equal state vectors '
    + 'are equal STRUCT CLOCKS and nothing else — the replacement has to carry the '
    + 'row\'s own delete set, or a peer\'s backspace is undone by a compaction.',
  );
  assert.notEqual(h.text, h.textWithout, 'the fixture deleted nothing');

  doc.destroy();
  ledger.destroy();
});

test('the HELD schedule keeps a DELETION the document has not heard of, on the same rule', () => {
  // The same premise at I26's schedule rather than at eviction. `compactFromHeldDoc`
  // is the other verify-then-replace in this file and it inherited the same false
  // reading of a state vector; the ordering fix in `LiveRoom` means a held row and
  // its document now hold the same frames whenever this runs, and this case is what
  // says the replacement is sound WITHOUT that guarantee — because the next caller
  // to reach it may not carry one.
  const h = typingThenOneDelete(400, 300);
  const name = room(27);
  const ledger = new RoomLedger({
    compactFrames: Number.MAX_SAFE_INTEGER, compactRatio: 1,
    foldPendingMax: Number.MAX_SAFE_INTEGER,
  });

  // Half the history, then a hold, so the size trigger has a baseline to fire past.
  const half = Math.floor(h.frames.length / 2);
  for (const frame of h.frames.slice(0, half)) ledger.append(name, frame);
  const doc = replay(h.frames);
  ledger.setDocHold(name, doc);
  assert.equal(ledger.compactIfDue(name), false, 'the arming call compacted something');
  assert.ok(ledger.room(name)!.lastCompactedBytes > 0, 'the hold armed no baseline');

  // The rest of the history, and then the frame the document will never see.
  for (const frame of h.frames.slice(half)) ledger.append(name, frame);
  ledger.append(name, h.deleteFrame);
  ledger.fold(name);
  assert.deepEqual(ledger.stateVector(name), Y.encodeStateVector(doc));

  const rowBefore = ledger.bytes(name).byteLength;
  assert.equal(ledger.compactIfDue(name), true, 'the size trigger did not fire, so nothing was replaced');

  const after = ledger.room(name)!;
  assert.equal(after.compactions, 1);
  assert.equal(after.compactionsDeferred, 0, 'the vectors agreed; nothing should have stood down');
  assert.ok(after.bytes < rowBefore, `the row did not shrink: ${after.bytes} vs ${rowBefore}`);
  assert.equal(after.scratchDocs, 0, 'a held row built a transient document');
  assert.equal(
    textOf(ledger.bytes(name)), h.text,
    'the held compaction put back text the row had journaled as deleted',
  );

  doc.destroy();
  ledger.destroy();
});

test('a room evicted, re-fed and evicted again keeps everything, across fifty cycles', () => {
  // The whole seam, run until an off-by-one would show. Nothing here is allowed to
  // discard: after every cycle the ledger's text is the text of every frame it has
  // ever been handed.
  const name = room(31);
  const ledger = new RoomLedger(SHIPPED);
  const all: Uint8Array[] = [];

  for (let cycle = 0; cycle < 50; cycle++) {
    const doc = replay(all);
    const fresh: Uint8Array[] = [];
    doc.on('update', (u: Uint8Array) => { fresh.push(u); });
    doc.getText('content').insert(doc.getText('content').length, `cycle ${cycle} `);

    // Half the cycles let the ledger see the edit as the LiveRoom's own listener
    // would; half hide it, so the eviction has to find it in the document.
    if (cycle % 2 === 0) for (const frame of fresh) ledger.append(name, frame);
    all.push(...fresh);

    ledger.reconcileFromDoc(name, doc);
    assert.equal(
      textOf(ledger.bytes(name)), doc.getText('content').toString(),
      `cycle ${cycle}: the eviction lost the cycle's edit`,
    );
    doc.destroy();
  }

  const census = ledger.room(name)!;
  assert.equal(census.divergences, 25, 'the hidden edits were not counted as drift');
  assert.equal(census.evictFallbacks, 0);
  ledger.destroy();
});

// ================================================================ conservation, and the storm

test('every frame is folded, pending or malformed — never merely gone', () => {
  // The identity that makes "a frame was lost" a thing this ledger can be asked
  // rather than a thing a reviewer has to reason about.
  const ledger = new RoomLedger({ compactFrames: 40, compactRatio: 4, foldPendingMax: 16 });
  const oracle = new DocOracle();
  const bad = new Uint8Array([0, 2, 9, 9, 9]);
  let appended = 0;

  for (let seed = 1; seed <= 20; seed++) {
    const name = room(seed);
    const h = history(seed, 45);
    const stream = seed % 3 === 0 ? [...h.frames.slice(0, 6), bad, ...h.frames.slice(6)] : h.frames;
    for (const frame of stream) {
      ledger.append(name, frame);
      oracle.append(name, frame);
      appended += 1;
    }
    if (seed % 2 === 0) ledger.fold(name);

    const row = ledger.room(name)!;
    assert.equal(
      row.frames, row.folded + row.pending + row.malformed,
      `${name}: ${row.frames} frames, ${row.folded} folded, ${row.pending} pending, `
      + `${row.malformed} malformed`,
    );
    assert.equal(textOf(ledger.bytes(name)), oracle.text(name), `${name}: text diverged`);
  }

  const census = ledger.census();
  assert.equal(census.frames, appended, 'the census lost an arrival');
  assert.equal(census.frames, census.folded + census.pending + census.malformed);
  assert.equal(census.malformed, 6, 'the malformed frames were not all found');
  assert.equal(census.rows, 20);

  // ⚠ THE BRANCH THAT MUST STAY UNREACHABLE, ASSERTED WHERE IT WOULD FIRST BE
  // REACHED. `compactIfDue` hydrates the row's own bytes into a scratch document,
  // and this harness is the only thing in the build that drives that line over
  // thousands of generated histories including deliberately malformed frames. The
  // induction says it cannot throw — `bytes` advances only through a merge that
  // SUCCEEDED — and the counter is what turns "cannot" into a value rather than an
  // argument. A non-zero here means the induction is wrong and the two APIs have
  // diverged, which is exactly what this file exists to notice.
  assert.equal(
    census.compactionsFailed, 0,
    'a scratch document refused the row\'s own bytes: the merge and `Y.Doc` disagree '
    + 'about what is well-formed, which is the premise every path here rests on',
  );
  // Every transient document built ends in exactly one accounted outcome. It is an
  // inequality and not an equality because `reconcileFromDoc` reaches the same two
  // counters from the HOT side without building anything — which is the whole of
  // why a room with a document needs no transient one.
  assert.ok(
    census.scratchDocs <= census.compactions + census.compactionsVain + census.compactionsFailed,
    'a transient document was built for a compaction that was neither taken, nor counted '
    + 'vain, nor counted failed',
  );

  // And the shipped heap number is a sum of what is actually held.
  let sum = 0;
  for (const name of ledger.roomNames()) {
    const row = ledger.room(name)!;
    sum += row.bytes + row.pendingBytes;
  }
  assert.equal(census.bytes, sum, 'the census byte total is not the rows\' total');
  assert.equal(census.bytes, census.storedBytes + census.pendingBytes);

  ledger.destroy();
  oracle.destroy();
});

test('a compaction attempt leaves BOTH of I26\'s triggers armed from the size the row kept', () => {
  // ⚠ THE INVARIANT ONE BRANCH BROKE, PINNED WHERE EVERY BRANCH PASSES THROUGH IT.
  // `framesAtLastCompaction` re-arms itself the instant the frame trigger fires, so a
  // branch that advanced only that one still read as quiet from every counter this
  // file had. `lastCompactedBytes` has nothing to re-arm it but the attempt, and
  // `bytes > ratio x lastCompactedBytes` is strict and PERMANENT once true: leave the
  // baseline behind and the row rebuilds and discards a scratch document on every
  // fold thereafter — and `fold` is reached from `bytes()`, `stateVector()` and
  // `answerStep1()` as well as from `append`, so on a cold room that is a full
  // hydrate-and-encode per peer Step1 answered.
  //
  // A frame can reach the vain branch and the real one. It cannot reach the refused
  // one — the induction above says a document cannot refuse bytes the merge accepted
  // — so that branch is measured with an injected refusal instead. This is the half a
  // generated history drives, and it is the half that would have caught the defect.
  //
  // Only the SIZE baseline is asserted, because it is the only one of the two the
  // census carries and because it is the one nothing else re-arms. The frame baseline
  // is pinned from the other side, by the size-trigger case above: a row that kept
  // firing on frames it had already compacted against would fire inside the ratio
  // there and fail it.
  const ratio = 4;
  const ledger = new RoomLedger({ compactFrames: 30, compactRatio: ratio, foldPendingMax: 8 });
  let attempts = 0;

  for (let seed = 1; seed <= 20; seed++) {
    const name = room(seed);
    const h = history(seed, 120);
    let seen = 0;
    for (const frame of h.frames) {
      ledger.append(name, frame);
      const row = ledger.room(name)!;
      const now = row.compactions + row.compactionsVain + row.compactionsFailed;
      if (now === seen) continue;
      seen = now;
      attempts += 1;
      assert.equal(
        row.lastCompactedBytes, row.bytes,
        `${name}: an attempt left the size trigger armed at ${row.lastCompactedBytes} B while `
        + `the row is ${row.bytes} B. That predicate never stops being true, so every later `
        + 'fold of this room rebuilds and discards a scratch document.',
      );
    }
  }

  assert.ok(attempts > 20, `only ${attempts} compaction attempts — the case proves nothing`);
  ledger.destroy();
});

test(`the whole ledger agrees with ${ROOMS} documents, and reports its own bytes exactly`, () => {
  // The storm, at `SL_LEDGER_ROOMS` (250 by default; the DoD runs it at 2,000).
  // Every room is checked against its own document, because "2,000 rooms finished"
  // and "2,000 rooms are correct" are different claims and only the second is
  // worth anything.
  const ledger = new RoomLedger(SHIPPED);
  const expected = new Map<string, string>();
  let frames = 0;

  for (let i = 0; i < ROOMS; i++) {
    const name = room(i);
    const h = history(i + 1, 8 + (i % 24));
    for (const frame of h.frames) ledger.append(name, frame);
    expected.set(name, h.text);
    frames += h.frames.length;
  }

  for (const [name, text] of expected) {
    assert.equal(textOf(ledger.bytes(name)), text, `${name} did not survive the storm`);
  }

  const census = ledger.census();
  assert.equal(census.rows, ROOMS);
  assert.equal(census.frames, frames);
  assert.equal(census.malformed, 0);
  assert.equal(census.frames, census.folded + census.pending + census.malformed);

  let sum = 0;
  for (const name of ledger.roomNames()) sum += ledger.bytes(name).byteLength;
  assert.equal(census.pending, 0, 'reading every room should have folded every room');
  assert.equal(census.bytes, sum, 'the census disagrees with the bytes it is holding');

  ledger.destroy();
});

test('a room reset to EMPTY re-asks from nothing, and keeps its lifetime counters (I24)', () => {
  const h = typing(30);
  const name = room(41);
  const ledger = new RoomLedger({ compactFrames: 10, compactRatio: 4, foldPendingMax: 1_000_000 });
  for (const frame of h.frames) ledger.append(name, frame);
  ledger.fold(name);
  assert.ok(ledger.room(name)!.compactions >= 1);

  ledger.resetToEmpty(name);
  const after = ledger.room(name)!;
  const empty = new Y.Doc();
  assert.deepEqual(ledger.stateVector(name), Y.encodeStateVector(empty), 'not a full re-download');
  assert.equal(after.frames, 0);
  assert.equal(after.folded, 0);
  assert.equal(after.pending, 0);
  assert.equal(after.malformed, 0);
  assert.equal(after.lastCompactedBytes, 0, 'the ratio baseline outlived the bytes it described');
  assert.equal(after.resets, 1);
  assert.ok(after.compactions >= 1, 'the lifetime counters were reset too');
  assert.equal(after.frames, after.folded + after.pending + after.malformed);

  // And it takes frames again exactly as a room nobody had ever heard of.
  for (const frame of h.frames) ledger.append(name, frame);
  assert.equal(textOf(ledger.bytes(name)), h.text);

  empty.destroy();
  ledger.destroy();
});
