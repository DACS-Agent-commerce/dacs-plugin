// Start at the saved payment handoff. The next order uses the installed purchase service
// with the same wallet, store and payment coordinates as the one that lost permission.
import assert from 'node:assert/strict';
import { contentHash } from '@kynesyslabs/dacs';
import { AGREEMENT_PROFILE } from '../../src/sdk/purchase-hold.mjs';
import { openInstalledPurchases } from './installed-purchases.mjs';
import { BINDING_DIGEST, closeInput, closeParts, otherBuyer, payGrant } from './payment-close-world.mjs';
import { leaseHash, leaseId, returning } from './lease-return.mjs';

export async function savedPayment(t) {
  const { opened, buyer, held, second } = await openInstalledPurchases(t);
  // The cancellation trigger compares the relay admissions to SQLite wall time.
  const { db, world } = opened, now = Date.now, { network, chainIdentity } = held.transport.pins;
  const accountId = second.read().accountId, id = 'web-payment';
  const parts = closeParts(db, { now });
  const ends = [];
  const admission = returning(world, now, async request => { ends.push(request); return { ended: true }; });
  const user = await otherBuyer({ db, id, wallet: buyer, accountId, now, network, admission });
  const saved = JSON.parse(parts.one('SELECT terms FROM operations WHERE id=?', id).terms);
  const terms = { ...saved, seller: { ...saved.seller, claim: 'did:demos:agent:' + saved.seller.payee.slice(2) },
    listing: { listingId: 'earlier-listing', version: '1' },
    domain: { network, mode: 'public-chain-read', chainIdentity }, protocol: { profile: AGREEMENT_PROFILE } };
  parts.run('UPDATE operations SET terms=?, terms_hash=? WHERE id=?', JSON.stringify(terms), contentHash(terms), id);
  parts.run('UPDATE approvals SET terms_hash=? WHERE operation_id=?', contentHash(terms), id);
  parts.rows.create({ operationId: id, accountId, wallet: buyer.address, accounts: parts.accounts, currentBindingDigest: () => BINDING_DIGEST });
  const step = payGrant({ db, admission, now }, user);
  step.bind();
  step.signature(user.transfer);
  step.lease(leaseId);
  const access = world.relayAccess.admit({ presented: step.relay.capability, wallet: buyer.address, phase: 'readback' });
  const giveBack = async () => {
    const reply = await admission.giveBackLease({ access, address: buyer.address, leaseHash });
    assert.deepEqual(ends, [{ address: buyer.address, leaseHash }]);
    return reply;
  };
  return { capability: step.relay.capability, parts, input: await closeInput(db, id), giveBack, second, buyer, opened, id };
}
