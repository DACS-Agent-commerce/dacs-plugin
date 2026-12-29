import test from 'node:test';
import assert from 'node:assert/strict';
import { savedPayment } from './helpers/web-key-payment.mjs';
import { endCancelled } from './helpers/payment-close-world.mjs';
import { leaseId, leaseHash, ended } from './helpers/lease-return.mjs';
import { createLeaseRecords } from '../public/portal/embedded-wallet/lease-records.mjs';
import { createFakeIndexedDb } from './helpers/indexeddb-double.mjs';
import { createFakeLocks } from './helpers/wallet-fence-doubles.mjs';

test('only the live writer restores the exact grant, then the checked cancellation opens the next purchase', async t => {
  const { capability, parts, giveBack, input, second, buyer, opened, id } = await savedPayment(t);
  const lane = JSON.stringify(['pay', id, 1]), passId = 'original';
  const scope = { address: buyer.address, lane, network: input.network, chainIdentity: input.chainIdentity,
    bindingUrl: 'https://plugin.test/binding', indexedDB: createFakeIndexedDb(), locks: createFakeLocks() };
  const writer = createLeaseRecords(scope), tab = createLeaseRecords({ ...scope, indexedDB: scope.indexedDB.restart() });
  const history = async () => ({ lane, hash: null, records: [{ kind: 'signing-started', passId }] });
  await writer.ask(passId, capability);
  await writer.granted(passId, leaseId);
  await assert.rejects(tab.callKey(passId), { code: 'eb_lease_unknown' });
  const restore = await writer.callKey(passId);
  assert.equal(await tab.giveBack(history, giveBack), 'key-called');
  const held = async () => {
    assert.throws(() => parts.closePayment(input), { code: 'payment_close_refused' });
    await assert.rejects(second.submit(), { code: 'unresolved_payment' });
  };
  await held();
  await restore();
  await assert.rejects(restore(), { code: 'eb_lease_unknown' });
  await held();
  let requests = 0;
  assert.equal(await writer.giveBack(history, async (request, access) => {
    assert.equal(access, capability);
    assert.deepEqual(request, { phase: 'give-back', address: buyer.address, leaseHash });
    requests++;
    const answer = await giveBack();
    assert.deepEqual(answer, ended);
    return answer;
  }), 'ended');
  assert.equal(requests, 1);
  assert.equal(parts.closePayment(input), 'closed');
  await assert.rejects(second.submit(), { code: 'unresolved_payment' });
  assert.equal(endCancelled(parts, input).status, 'cancelled');
  assert.deepEqual(opened.coordinates.unresolvedForSender(buyer.address, second.id, ['payment_handoff', 'payment_uncertain']), []);
  assert.notEqual(second.read().terms.listing.listingId, 'earlier-listing');
  assert.equal((await second.submit()).operation.id, second.id);
});
