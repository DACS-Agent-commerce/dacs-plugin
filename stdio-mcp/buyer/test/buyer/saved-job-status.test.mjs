// The saved purchase of a job over the real purchase store and the installed client: its status and its deadline are the ones in the store at each
// read, as the client's own operations reader gives them.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { test } from 'node:test';
import { approve, awaitingApproval, createWorld, prepare, releaseGuard } from './purchase-world.mjs';

const { canReadIssuance, createAuthorityJobLookup } = await import('../../src/purchase-store.mjs');

test('the saved purchase of a job has its status and its deadline as saved, before and after its end and after a restart', async t => {
  const world = await createWorld(t);
  await world.open();
  const { id, terms: { protocol: { jobId } } } = await prepare(world, 'status');
  const read = () => createAuthorityJobLookup({ db: world.store.db, accountId: world.accountId, ownClaim: world.wallet.claim }).findByJobId(jobId);
  const asSaved = () => { const { accountId, status, expiresAt, terms, state } = world.readers.operation(id); return { id, accountId, status, expiresAt, terms, state }; };
  const open = read();
  assert.deepEqual(open, asSaved());
  assert.equal(open.status, 'agreement_pending');
  assert.equal(new Date(open.expiresAt).toISOString(), open.expiresAt);

  // The deadline comes from the row and not from the terms, which keep the first one.
  const sooner = new Date(Date.parse(open.expiresAt) - 60_000).toISOString();
  world.store.db.prepare('UPDATE operations SET expires_at = ? WHERE id = ?').run(sooner, id);
  assert.deepEqual([read().expiresAt, read().terms.approvalExpiresAt], [sooner, open.terms.approvalExpiresAt]);

  assert.equal((await world.service.cancel({ accountId: world.accountId, operationId: id })).cancelled, true);
  for (const phase of ['ended', 'restarted']) {
    assert.deepEqual(read(), asSaved(), phase);
    assert.equal(read().status, 'cancelled', phase);
    if (phase === 'ended') { world.close(); await world.open(); }
  }
});

const paymentKey = new URL('./payment-key.mjs', import.meta.resolve('@kynesyslabs/dacs-client/node-wallet'));
test('the issued payment reaches the transaction key once through the saved job', {
  skip: !canReadIssuance && !existsSync(paymentKey) && 'The released client has no payment-key guard.',
}, async t => {
  const { duringPayment, paymentKeyCall } = await import(paymentKey);
  const { checkBuyerSignature, paymentAgreement } = await import(new URL('./buyer-signature.mjs', paymentKey));
  const { walletLaneKey } = await import('@kynesyslabs/dacs-client/wallet/durable-journal');
  const world = await createWorld(t);
  await world.open();
  const { id, operation } = await awaitingApproval(world, 'lookup');
  const { jobId } = operation.terms.protocol;
  const purchases = createAuthorityJobLookup({ db: world.store.db, accountId: world.accountId, ownClaim: world.wallet.claim });
  await approve(world, id);
  const { payload, payloadHash } = world.store.coordinates.get(id);

  // The fixture retains only the deadline. Include the Agreement fields the wallet reads to find the job and check the payee.
  const { lane, walletJournal: journal } = world;
  const key = walletLaneKey(lane), retained = await journal.get(key);
  const create = retained.signedTransaction.content.data[1];
  create.metadata = { artifactKind: 'Agreement' };
  create.data.jobId = jobId;
  create.data.terms.payoutBindings = [{ payeeAddress: payload.content.to }];
  await journal.withWalletLock(key, () => journal.put(key, { ...retained, lane }));
  await releaseGuard(world, id);
  const { protocol } = purchases.findByJobId(jobId).state;
  assert.equal(protocol.nativePaymentLaneIssued, true);
  assert.equal(protocol.nativePaymentRequestHash, payloadHash);

  const source = world.input.dacsProtocol.nativeAgreementPayment;
  const buyer = { journal, pins: source.pins, purchases, stopped: world.input.stopped };
  const sign = t.mock.fn(() => 'counted');
  const answer = await duringPayment(source, purchases, { method: 'sendTransaction', params: [payload] }, async () => {
    const observed = await paymentAgreement(buyer, payload.content);
    const check = () => checkBuyerSignature(buyer, payload.content, observed, world.clock);
    return paymentKeyCall(source, payload.content, check, () => {
      check();
      return { result: sign() };
    }, observed);
  });
  assert.deepEqual(answer, { result: 'counted' });
  assert.equal(sign.mock.callCount(), 1);
  assert.equal(purchases.findByJobId(jobId).id, id);
});
