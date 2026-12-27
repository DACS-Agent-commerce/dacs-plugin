import test from 'node:test';
import assert from 'node:assert/strict';
import { boundaryAnswer, EmbeddedWalletError } from '../public/portal/embedded-wallet/outcome-classes.mjs';
await import('./helpers/lift-purchase-hold.mjs');
const { signedWorld } = await import('./helpers/signed-relay-world.mjs');
const { gatedRelay } = await import('./helpers/gated-relay.mjs');

const started = { lane: '["pay","purchase"]', kinds: ['signing-started'] };
const busy = (extra = {}) => Object.assign(new EmbeddedWalletError('relay_busy', ''), { fromRelay: true, atSignature: true, leaseGranted: false }, extra);

test('a busy signature request with no lease names the next step for its kind of request', () => {
  for (const [kind, next] of [
    ['pay', /Nothing was signed or paid in this step\. Cancel this purchase in ChatGPT\./],
    ['create', /Nothing was signed or paid in this step\. Check the purchase page again\./],
  ]) {
    const answer = boundaryAnswer(busy(), { ...started, lane: JSON.stringify([kind, 'purchase']) });
    assert.deepEqual([answer.state, answer.code], ['withheld', 'relay_busy']);
    assert.match(answer.message, next);
  }
});

test('a signature request with a possible lease or an uncertain history stays unknown', () => {
  for (const extra of [{ leaseGranted: true }, { leaseGranted: undefined }, { leaseId: 'issued' }, { atSignature: false },
    { fromRelay: false }, { code: 'journal_capacity' }, { code: 'signed_relay_payment_window_ended' }]) {
    const answer = boundaryAnswer(busy(extra), started);
    assert.deepEqual([answer.state, answer.code], ['unknown', 'outcome_unknown']);
  }
  for (const history of [{}, { kinds: [] }, { kinds: ['signing-started', 'signed'] }, { ...started, hash: 'a'.repeat(64) }]) {
    assert.equal(boundaryAnswer(busy(), history).state, 'unknown');
  }
  assert.equal(boundaryAnswer(new Error('no reply'), started).state, 'unknown');
});

test('the busy reply marks only a signature that has no prior admission or saved lease', async t => {
  const s = await signedWorld(t), admission = s.w.admission;
  let read;
  s.w.admission = Object.create(admission, { signatureNotAdmitted: { value: access => read?.(access) } });
  const g = await gatedRelay(s, { busyWaitMs: 500 });
  const a = g.buyer('first'), b = g.buyer('next');
  const first = await a.bind(), next = await b.bind();
  const leased = await a.signature(first.body.binding);
  assert.equal(leased.status, 200);
  s.state.opened.push(() => g.release(a.wallet.address, leased.body.leaseId));
  const before = b.admissions();
  const unmarked = await b.signature(next.body.binding);
  assert.deepEqual([unmarked.status, unmarked.body.error, unmarked.body.leaseGranted], [409, 'relay_busy', undefined]);
  read = admission.signatureNotAdmitted ?? (access => {
    const grant = s.w.db.prepare('SELECT * FROM signed_relay_grants WHERE capability_hash=?').get(access.capabilityHash);
    const admitted = phase => s.w.db.prepare('SELECT 1 FROM signed_relay_auth WHERE capability_hash=? AND phase=?').get(access.capabilityHash, phase);
    return grant?.operation_id === access.operationId && grant.lease_hash === null && grant.confirmed_hash === null
      && Boolean(admitted('bind')) && !admitted('signature');
  });
  const again = await a.signature(first.body.binding);
  assert.deepEqual([again.status, again.body.error, again.body.leaseGranted], [409, 'relay_busy', undefined]);
  const refused = await b.signature(next.body.binding);
  assert.deepEqual([refused.status, refused.body.error, refused.body.leaseGranted], [409, 'relay_busy', false]);
  assert.deepEqual([b.admissions(), b.grant().lease_hash, s.node.confirms, s.node.broadcasts], [before, null, [], []]);
});
