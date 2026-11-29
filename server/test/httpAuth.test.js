// server/test/httpAuth.test.js
// The bearer check that guards every blob route. Two properties are load-bearing:
//
//  * the key travels in a header and nowhere else. A blob endpoint is hit hundreds
//    of times per session, and a query string lands in access logs, proxy logs and
//    browser history, so `?t=<key>` must not authorize here.
//  * a failed auth answers before a single byte of body is read. The hostile
//    request below throws from every stream method, so a check that so much as
//    attaches a `data` listener before deciding fails here, rather than buffering
//    an unauthenticated 100 MB upload in production.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { authorizeBearer } from '../httpAuth.js';

const KEY = 'sk_0123456789abcdef0123456789abcdef';
const isValidKey = (candidate) => candidate === KEY;

/**
 * An `IncomingMessage` that is only safe to read headers from. Every method that
 * could consume the body throws, so the check surviving proves it never read one.
 */
function hostileRequest(headers, url = '/blob/ws1/' + 'a'.repeat(64)) {
  const explode = (name) => () => {
    throw new Error(`the body was touched via ${name}() before auth decided`);
  };
  return {
    url,
    method: 'PATCH',
    headers,
    on: explode('on'),
    once: explode('once'),
    addListener: explode('addListener'),
    read: explode('read'),
    resume: explode('resume'),
    pipe: explode('pipe'),
    setEncoding: explode('setEncoding'),
    [Symbol.asyncIterator]: explode('asyncIterator'),
  };
}

test('a correct bearer header authorizes', () => {
  const result = authorizeBearer(hostileRequest({ authorization: `Bearer ${KEY}` }), isValidKey);
  assert.deepEqual(result, { ok: true });
});

test('the bearer scheme is matched case-insensitively (RFC 7235)', () => {
  for (const scheme of ['bearer', 'BEARER', 'BeArEr']) {
    const result = authorizeBearer(hostileRequest({ authorization: `${scheme} ${KEY}` }), isValidKey);
    assert.deepEqual(result, { ok: true }, `scheme "${scheme}" must authorize`);
  }
});

test('a missing Authorization header is 401', () => {
  assert.deepEqual(authorizeBearer(hostileRequest({}), isValidKey), { ok: false, code: 401 });
});

test('a wrong key is 401', () => {
  const result = authorizeBearer(hostileRequest({ authorization: 'Bearer sk_nope' }), isValidKey);
  assert.deepEqual(result, { ok: false, code: 401 });
});

test('a malformed header is 401', () => {
  const malformed = [
    KEY,                       // no scheme at all
    `Basic ${KEY}`,            // wrong scheme
    `Token ${KEY}`,
    'Bearer',                  // scheme, no credential
    'Bearer ',
    `Bearer ${KEY} extra`,     // a credential is one token
    `Bearerx ${KEY}`,
    '',
  ];
  for (const authorization of malformed) {
    assert.deepEqual(
      authorizeBearer(hostileRequest({ authorization }), isValidKey),
      { ok: false, code: 401 },
      `"${authorization}" must not authorize`,
    );
  }
});

test('a non-string header value is 401 rather than a crash', () => {
  for (const authorization of [undefined, null, 123, [`Bearer ${KEY}`], {}]) {
    assert.deepEqual(
      authorizeBearer(hostileRequest({ authorization }), isValidKey),
      { ok: false, code: 401 },
    );
  }
});

test('a request with no headers object at all is 401 rather than a crash', () => {
  assert.deepEqual(authorizeBearer({ url: '/blob/w/x' }, isValidKey), { ok: false, code: 401 });
  assert.deepEqual(authorizeBearer(null, isValidKey), { ok: false, code: 401 });
});

test('the key in a query parameter does NOT authorize (§6.2)', () => {
  const req = hostileRequest({}, `/blob/ws1/${'a'.repeat(64)}?t=${KEY}`);
  assert.deepEqual(authorizeBearer(req, isValidKey), { ok: false, code: 401 });
});

test('the body is never read, on success or on failure', () => {
  // hostileRequest throws from every stream method; reaching the assertions means
  // neither branch touched one.
  assert.doesNotThrow(() => authorizeBearer(hostileRequest({}), isValidKey));
  assert.doesNotThrow(() => authorizeBearer(hostileRequest({ authorization: 'Bearer x' }), isValidKey));
  assert.doesNotThrow(
    () => authorizeBearer(hostileRequest({ authorization: `Bearer ${KEY}` }), isValidKey),
  );
});

test('the validator is called with the credential exactly as sent', () => {
  const seen = [];
  authorizeBearer(hostileRequest({ authorization: `Bearer ${KEY}` }), (k) => {
    seen.push(k);
    return true;
  });
  assert.deepEqual(seen, [KEY]);
});

test('the validator is never called for a header that is not a bearer credential', () => {
  // Calling `Auth.validateServerKey` with junk is not dangerous, but not calling it
  // keeps the parse and the comparison separable, and gives an "empty key means
  // unset means allow" bug no route in.
  let calls = 0;
  const count = () => { calls += 1; return true; };
  for (const authorization of ['', 'Bearer', 'Basic abc', 'Bearer  ']) {
    authorizeBearer(hostileRequest({ authorization }), count);
  }
  assert.equal(calls, 0);
});
