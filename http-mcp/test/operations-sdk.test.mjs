// operations.mjs takes canonicalize from the core package and the seller-session transition from the client.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createOperationStore, requestHashOf } from '../src/operations.mjs';
import { openDatabase } from '../src/store/database.mjs';

// sha256 of the request's RFC 8785 text, computed outside the repository for each request; for the last four with the Python package rfc8785 0.1.4.
const REQUEST_HASH_VECTORS = [
  [{ listingId: 'listing-1', version: 1, seller: 'seller.example', wallet: 'wallet-buyer' }, '070816b317ecf5b8a30e22475bdfe5992280e139053d529a4750c85a93f6bb0c'],
  [{ wallet: 'wallet-buyer', listingId: 'listing-1', version: 1, seller: 'seller.example', protocol: 'offline-agreement' }, 'e99a5cabacd676452e1bdef96d6109291f68ee9f72216c89d9df58ad1e864ba1'],
  [{ identity: { b: [3, 2, 1], a: 'été', z: null }, count: 10 }, 'a7dd1c68226a3a3207db452e38cbf5ca1961bca72d5204d658be2cc62911434e'],
  // Where implementations differ: keys sorted by UTF-16 unit, not by code point; number forms; control characters; empty members.
  [{ '\ufb33': 1, '\u{1f600}': 2, '\u20ac': 3, a: 4 }, '69e762c2274e63e676ff27fc63f19de2094147c718c53d281d21445fc3496302'],
  [{ n: [0.000001, 1e-7, -0, 333333333.3333333, 5e-324, 9007199254740991] }, '83dd639ef64f1e97674b69d5db8fe40b327b03b6438313932e7c3f417a8d7cd4'],
  [{ s: '\u0000\b\t\n\u000b\f\r\u001f\u007f"\\/\u2028' }, '05ffce2ea8c13ddbaea07b77dc6e9ae7184886b88b18b5c39626f6fd3b8ab455'],
  [{ o: {}, a: [], n: [[], {}, [{}]], '': '' }, 'cd6e22f44ae402ee19940c3e248b76c0a82817b6a1d9dd8e24d50cfb9f547d0b'],
];

test('operation request hashes are unchanged after canonicalize moves to core', () => {
  for (const [request, expected] of REQUEST_HASH_VECTORS) assert.equal(requestHashOf(request), expected);
});

test('the client\'s seller-session transition keeps the session lifetime markers', (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  let clock = Date.UTC(2026, 0, 1);
  const ops = createOperationStore({ db, handoffSecret: 'h'.repeat(40), now: () => clock });
  db.prepare("INSERT INTO accounts (id, auth_issuer, auth_subject, created_at) VALUES ('account', 'issuer', 'subject', 'then')").run();
  const { operation } = ops.createIdempotent({
    accountId: 'account', kind: 'purchase', idempotencyKey: 'session-key', request: { session: 1 }, status: 'awaiting_approval', terms: {}, termsHash: 'terms-hash',
    expiresAt: new Date(clock + 3_600_000).toISOString(),
    state: { protocol: { sessionDelegation: { payload: { expiresAt: clock + 7_200_000 } } } },
  });

  clock += 1_000;
  const ended = ops.transition(operation.id, 'awaiting_approval', 'expired');
  assert.equal(ended.state.protocol.sellerSessionFinalAt, clock);

  const endedAt = clock;
  clock += 5_000;
  const stillEnded = ops.transition(operation.id, 'expired', 'superseded');
  assert.equal(stillEnded.state.protocol.sellerSessionFinalAt, endedAt, 'the first end time stays');
  assert.deepEqual(stillEnded.state.protocol.sessionDelegation, ended.state.protocol.sessionDelegation);

  clock += 5_000;
  const reopened = ops.transition(operation.id, 'superseded', 'awaiting_approval');
  assert.equal(reopened.state.protocol.sellerSessionFinalAt, undefined, 'a return to unresolved work clears the marker');
});
