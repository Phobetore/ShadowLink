// src/tree/constants.test.ts
// Relationships between the tuning constants, which no single value can express.
//
// Several of these values are only safe relative to each other, and nothing
// fails when an ordering between them is inverted: the pass still runs, the suite
// still passes, and the damage shows up as a file that never arrives. So the
// orderings are asserted here, in terms of the behaviour they buy.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  AUTOFETCH_MAX_BYTES,
  AUTOFETCH_MAX_BYTES_MOBILE,
  AUTOFETCH_SESSION_BUDGET,
  AUTOFETCH_SESSION_BUDGET_MOBILE,
  BLOB_MAX_BYTES,
  BLOB_MAX_BYTES_MOBILE,
} from './constants.ts';
import { fetchVerdict, type FetchLimits } from '../sync/FetchPolicy.ts';

const DESKTOP: FetchLimits = {
  memoryCapBytes: BLOB_MAX_BYTES,
  autofetchMaxBytes: AUTOFETCH_MAX_BYTES,
  sessionBudgetBytes: AUTOFETCH_SESSION_BUDGET,
};

const MOBILE: FetchLimits = {
  memoryCapBytes: BLOB_MAX_BYTES_MOBILE,
  autofetchMaxBytes: AUTOFETCH_MAX_BYTES_MOBILE,
  sessionBudgetBytes: AUTOFETCH_SESSION_BUDGET_MOBILE,
};

const PLATFORMS: Array<[string, FetchLimits]> = [['desktop', DESKTOP], ['mobile', MOBILE]];

// The livelock this ordering keeps unreachable.
//
// `fetchVerdict` consults the per-file ceiling before the session budget, and the
// two refusals are recorded differently: `needsApproval` is persisted as
// `fetchDeferred`, while `sessionBudget` is written nowhere, because it is a
// statement about this session rather than about the file.
//
// That asymmetry is only sound while the per-file ceiling is the tighter of the
// two. Raise `AUTOFETCH_MAX_BYTES` above `AUTOFETCH_SESSION_BUDGET` (or lower the
// budget under the ceiling) and a band opens where a single file is larger than
// the whole session allowance yet under the per-file ceiling. Such a file is
// refused `sessionBudget` on every pass of every session, since the budget resets
// to zero and the file alone still does not fit, and because that refusal is
// never recorded, nothing on disk remembers the file exists.
//
// A file over the per-file ceiling also never arrives on its own, but it is a
// supported state because it is recorded: that is what lets a download button
// know the attachment exists, and how big it is, with no pass running.
test('the per-file ceiling is at or under the session budget, on both platforms', () => {
  assert.ok(
    AUTOFETCH_MAX_BYTES <= AUTOFETCH_SESSION_BUDGET,
    `desktop: the auto-fetch ceiling (${AUTOFETCH_MAX_BYTES}) must not exceed the session `
    + `budget (${AUTOFETCH_SESSION_BUDGET})`,
  );
  assert.ok(
    AUTOFETCH_MAX_BYTES_MOBILE <= AUTOFETCH_SESSION_BUDGET_MOBILE,
    `mobile: the auto-fetch ceiling (${AUTOFETCH_MAX_BYTES_MOBILE}) must not exceed the `
    + `session budget (${AUTOFETCH_SESSION_BUDGET_MOBILE})`,
  );
});

// The same property stated as behaviour, so it survives a re-tune that edits the
// numbers above without reading them: on a session that has spent nothing, the
// budget must be unreachable. Every byte count it could otherwise refuse has
// already been turned away by a ceiling that leaves a record behind.
test('a fresh session can never reach the session-budget refusal', () => {
  for (const [name, limits] of PLATFORMS) {
    // The smallest file the budget alone could refuse on an unspent session.
    const justOverBudget = limits.sessionBudgetBytes + 1;
    assert.notEqual(
      fetchVerdict(justOverBudget, limits, false, 0),
      'sessionBudget',
      `${name}: ${justOverBudget} bytes is refused by the budget before any ceiling records it`,
    );

    // …and the first file over the per-file ceiling still lands on the recorded
    // refusal rather than the unrecorded one.
    assert.equal(
      fetchVerdict(limits.autofetchMaxBytes + 1, limits, false, 0),
      'needsApproval',
      `${name}: the first file over the auto-fetch ceiling must be the persisted refusal`,
    );
  }
});

// The auto-fetch ceiling sits far below the memory cap because the two answer
// different questions: "would the user expect this to arrive on its own" against
// "could this device hold it at all". Raise it past the cap and the ceiling
// becomes dead code: `fetchVerdict` tests the cap first, so every file that would
// have been offered as a download is refused `tooLarge` instead, the one refusal
// with no remedy on this device, because an approval is not more memory.
test('the per-file ceiling stays under the memory cap, on both platforms', () => {
  for (const [name, limits] of PLATFORMS) {
    assert.ok(
      limits.autofetchMaxBytes <= limits.memoryCapBytes,
      `${name}: the auto-fetch ceiling (${limits.autofetchMaxBytes}) must not exceed the `
      + `memory cap (${limits.memoryCapBytes})`,
    );
    // "Not tooLarge" rather than "yes" on purpose: the claim here is only that the
    // cap does not swallow the ceiling. Whether such a file is fetched also depends
    // on the budget, which the test above covers; a memory-cap assertion that
    // failed for a budget reason would send the reader to the wrong constant.
    assert.notEqual(
      fetchVerdict(limits.autofetchMaxBytes, limits, false, 0),
      'tooLarge',
      `${name}: the memory cap refuses a file at the auto-fetch ceiling, so the ceiling `
      + 'is dead code and every deferred attachment becomes an unfixable "too large"',
    );
  }
});

// Mobile is the tighter device in every direction; inverting one of these would
// quietly describe a phone with more headroom than a desktop.
test('every mobile ceiling is at or under its desktop counterpart', () => {
  assert.ok(BLOB_MAX_BYTES_MOBILE <= BLOB_MAX_BYTES, 'memory cap');
  assert.ok(AUTOFETCH_MAX_BYTES_MOBILE <= AUTOFETCH_MAX_BYTES, 'auto-fetch ceiling');
  assert.ok(AUTOFETCH_SESSION_BUDGET_MOBILE <= AUTOFETCH_SESSION_BUDGET, 'session budget');
});
