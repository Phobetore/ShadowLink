// server/test/docHubUntouched.test.js
// The mux relies on an unmodified `DocHub`. This re-checks that on every run, on
// every platform, with no git and no network: change one byte of DocHub and
// `npm test` fails with a message that says why. CI also runs
// `server/tools/check-dochub.mjs` as a script so it can ask git directly.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  checkDocHubContent, gitBlobSha1, committedBytes,
  DOCHUB_BLOB_SHA1, DOCHUB_PATH,
} from '../tools/check-dochub.mjs';

test('server/DocHub.js is byte-identical to the version P3 slice 1 measured', () => {
  const { ok, actual, expected } = checkDocHubContent();
  assert.equal(
    ok, true,
    `server/DocHub.js hashes to ${actual}, expected ${expected}.\n`
    + 'The P3 mux is additive by construction: it hands duck-typed virtual\n'
    + 'connections to the SHIPPED class. DocHub is not a mux slice\'s to change.',
  );
});

test('the pin is git\'s own blob id, so CI and a developer are asking one question', () => {
  // If this ever disagrees with `git rev-parse HEAD:server/DocHub.js`, the pin
  // and git are measuring different things. The empty blob proves the hash
  // function itself is git's, independent of DocHub.
  assert.equal(gitBlobSha1(Buffer.alloc(0)), 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391');
  assert.equal(gitBlobSha1(Buffer.from('hello\n', 'utf8')), 'ce013625030ba8dba906f756967f9e9ca394464a');
  assert.equal(gitBlobSha1(committedBytes(DOCHUB_PATH)), DOCHUB_BLOB_SHA1);
});

test('the pin reads DocHub through a line-ending normalization, not raw', () => {
  // The working tree is CRLF on Windows and LF on Linux CI, so a hash over the
  // bytes on disk would report "DocHub was modified" on one of the two.
  const normalized = committedBytes(DOCHUB_PATH);
  assert.equal(
    normalized.includes(0x0d), false,
    'the normalized bytes still hold a CR: the pin is platform-dependent',
  );
});
