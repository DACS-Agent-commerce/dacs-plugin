// When a page action is refused, the saved end of its seller session is looked up only if that end can be the reason.
import test from 'node:test';
import assert from 'node:assert/strict';
import './helpers/lift-purchase-hold.mjs';

const { OperationError, SellerRefusedError } = await import('@kynesyslabs/dacs-client');
const { sessionError } = await import('../src/portal/start-disposition.mjs');
const { openDatabase } = await import('../src/store/database.mjs');
const { purchaseOperation, purchaseService, startPortal } = await import('./helpers/portal-world.mjs');
const { BUYER } = await import('./helpers/relay-world.mjs');

const reasonOf = code => `${code}: TEST ended`;
/** The purchase after the client saved the end of its seller session. The client throws the reason saved with it. */
const endedWith = (code, more = {}) => ({ ...purchaseOperation('op-relay', 'agreement_rejected'), state: { protocol: { stage: 'bootstrap-failed',
  attempts: [{ at: '2026-01-01T00:00:00.000Z', step: 'agreement-context', outcome: 'rejected', reason: reasonOf(code) }],
  bootstrapEnd: { kind: 'failed-bootstrap', code, status: 429, ...more } } } });

/** A purchase in its seller session whose link is live, as the operation store returns it. */
function livePurchase() {
  const now = Date.now();
  return { ...purchaseOperation('op-relay', 'agreement_pending'), kind: 'purchase', state: { protocol: { stage: 'identity', attempts: [] } },
    createdAt: new Date(now).toISOString(), handoffExpiresAt: new Date(now + 3_600_000).toISOString() };
}

/** Posts agreement/identity to a page router whose client throws `error`, and counts the look-ups after it. */
async function refusedStep(t, { error, end, operation = livePurchase(), find }) {
  const db = openDatabase(':memory:'), lookups = [];
  const { service, calls } = purchaseService({ operation, answers: { agreementIdentity: () => Promise.reject(error) } });
  if (find) service.portalOperation = find;
  const portal = await startPortal({ db, purchases: service, operations: { getByHandoff(...args) { lookups.push(args); return end; } } });
  t.after(async () => { await portal.close(); db.close(); });
  const { status, body } = await portal.post('agreement/identity', { address: BUYER });
  return { status, body, lookups, asked: calls.filter(({ name }) => name === 'agreementIdentity').length };
}

test('a saved end of the seller session is still told as the seller\'s, also with a code that this server uses itself', async (t) => {
  for (const code of ['seller_rate_limited', 'not_found', 'purchase_path_held']) await t.test(code, async (t) => {
    const { status, body, lookups, asked } = await refusedStep(t, { error: new OperationError(code, reasonOf(code)), end: endedWith(code) });
    assert.deepEqual([status, body.error, body.message, lookups, asked], [409, 'seller_refused', 'the seller refused this request', [['op-relay', 'handoff-token']], 1]);
  });
});

test('an end that this server saved itself, or one with another code, leaves the refusal as it is', async (t) => {
  for (const end of [endedWith('seller_rate_limited', { local: true }), endedWith('listing_withdrawn'), null]) {
    const { status, body, lookups } = await refusedStep(t, { error: new OperationError('seller_rate_limited', 'TEST own'), end });
    assert.deepEqual([status, body.error, lookups.length], [409, 'seller_rate_limited', 1]);
  }
});

test('an unknown purchase or a wrong token is refused without a second read', async (t) => {
  let reads = 0;
  const find = () => { reads += 1; throw new OperationError('not_found', 'unknown or invalid approval link'); };
  const { status, body, lookups, asked } = await refusedStep(t, { error: new Error('TEST not reached'), end: endedWith('not_found'), find });
  assert.deepEqual([status, body.error, reads, lookups, asked], [404, 'not_found', 1, [], 0]);
});

test('an error that carries the seller\'s status, or none of a purchase, is passed on without a read', () => {
  const read = () => assert.fail('unexpected read');
  for (const error of [new OperationError('not_found', 'TEST', { status: 404 }), new SellerRefusedError('not_found', 'TEST', 404), new Error('TEST')]) assert.equal(sessionError(error, read), error);
});
