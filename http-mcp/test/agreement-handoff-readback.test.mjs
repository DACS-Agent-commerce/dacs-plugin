import assert from 'node:assert/strict';
import test from 'node:test';
import { deriveStorageAddress } from '@kynesyslabs/dacs-client';
import { openInstalledPurchases } from './helpers/installed-purchases.mjs';

test('one owned Agreement at approval and handoff yields one payment request', async t => {
  const { purchase } = await openInstalledPurchases(t);
  await purchase.submit();
  const answer = await purchase.approve();
  assert.equal(purchase.status(), 'payment_handoff');
  assert.ok(answer.payload);
  assert.equal(answer.payload.signature, null);
  assert.equal(purchase.history('payment_handoff').length, 1);
});

test('a second owned Agreement after approval holds the payment at handoff', async t => {
  const { purchase, buyer, node, opened } = await openInstalledPurchases(t);
  await purchase.submit();
  assert.equal(purchase.status(), 'awaiting_approval');
  const { nativeAddress } = purchase.read().state.protocol.agreement.anchorReceipt;
  const { readNode } = node;
  const original = readNode({ pathname: '/storage-program/' + nativeAddress }, {});
  assert.equal(original.owner, buyer.address);
  const { programName } = original;
  const storageAddress = deriveStorageAddress(buyer.address, programName, node.nonceOf(buyer.address) + 1);
  assert.notEqual(storageAddress, nativeAddress);

  // Keep the original in place. The node lists and serves the same Agreement at a second address only once approval is saved.
  const observed = [];
  t.mock.method(node, 'readNode', (url, call) => {
    const result = readNode(url, call);
    if (purchase.status() !== 'approved') return result;
    if (call.message === 'searchStoragePrograms' && call.data.query === programName) {
      observed.push(result.response.map(row => row.storageAddress));
      result.response.push({ storageAddress, programName });
    }
    if (url.pathname === '/storage-program/' + storageAddress) {
      observed.push(storageAddress);
      const createdByTx = 'b'.repeat(64);
      return { ...original, storageAddress, createdByTx, interactionTxs: [createdByTx] };
    }
    return result;
  });
  const approval = t.mock.method(buyer, 'signHex');
  const sign = t.mock.method(buyer, 'signBytes');
  const before = node.reads.length;
  const answer = await purchase.approve();
  assert.deepEqual(observed, [[nativeAddress], storageAddress]);
  assert.deepEqual(purchase.history('commitment_recheck_refused'), [{ stage: 'handoff', reason: 'agreement_unverified' }]);
  assert.equal(purchase.status(), 'approved');
  assert.equal(answer.refused, 'agreement_unverified');
  assert.equal(answer.payload, null);
  assert.equal(answer.relay, undefined);
  assert.equal(opened.coordinates.get(purchase.id), null);
  assert.deepEqual(purchase.history('payment_handoff'), []);
  assert.equal(approval.mock.callCount(), 1);
  assert.equal(sign.mock.callCount(), 0);
  assert.deepEqual(node.reads.slice(before).filter(name => ['confirmTx', 'broadcastTx'].includes(name)), []);
});
