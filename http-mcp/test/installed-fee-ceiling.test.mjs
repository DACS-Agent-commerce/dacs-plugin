import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PAID_WRITE_FEE_CEILING_OS } from '@kynesyslabs/dacs-client';
import { openDurableWalletJournal } from '@kynesyslabs/dacs-client/wallet/durable-journal';
import './helpers/lift-purchase-hold.mjs';

// These cases look behind the purchase hold; purchase-hold.test.mjs covers the hold itself.
const { createEphemeralWallet } = await import('./fixtures/wallet.mjs');
const { deliveryWorld, hashOf, installedProtocol } = await import('./helpers/create-delivery-world.mjs');
const { databaseRows } = await import('./helpers/database-rows.mjs');
const { agreementModeServer, nativeTerms } = await import('./helpers/installed-purchases.mjs');
const { openHeldTransport } = await import('./helpers/relay-world.mjs');
const { NODE_ORIGIN, accountOf, seedHandoffPurchase, switchOnHarness, tp1Node } = await import('./helpers/switch-on-world.mjs');

const OS_PER_DEM = 10n ** 9n;
const ceilingDem = BigInt(PAID_WRITE_FEE_CEILING_OS) / OS_PER_DEM;
let held, journalDir;
before(async () => {
  held = await openHeldTransport();
  journalDir = mkdtempSync(join(tmpdir(), 'delivery-fees-'));
  held.journal = openDurableWalletJournal({ path: join(journalDir, 'journal.db'), mode: 'create' });
});
after(async () => {
  held?.journal?.close();
  await held?.close();
  if (journalDir) rmSync(journalDir, { recursive: true, force: true });
});

test("a network fee above the delivery world's ceiling refuses an Agreement submission with write-fee-cap before any delivery is recorded", async t => {
  const world = deliveryWorld({ networkFeeOs: BigInt(PAID_WRITE_FEE_CEILING_OS) + 1n });
  t.after(world.close);
  const rows = databaseRows(world.db);
  const protocol = installedProtocol(world, held);
  await assert.rejects(protocol.submitAgreement(world.load()), error => error.code === 'write-fee-cap' && error.cause === undefined);
  assert.equal(world.chain.feeReads, 1);
  assert.equal(world.delivery.forOperation('purchase'), null);
  assert.equal(databaseRows(world.db), rows);
});

test("the switch-on node answers the public reader's fee and balance reads with the fees and balance it is given", async t => {
  const node = tp1Node({ fees: { networkFee: 4, rpcFee: 2, additionalFee: 1 }, balanceOs: '5000000000' });
  const { h } = await switchOnHarness(t, { node });
  const { chain } = h.app.services;
  assert.equal(await chain.getTransactionFees(), 8n * OS_PER_DEM);
  assert.equal(await chain.getAddressBalance(createEphemeralWallet().address), 5_000_000_000n);
  assert.equal(node.reads[0], 'getBlockByNumber');
  assert.deepEqual(node.reads.filter(name => name !== 'getBlockByNumber'), ['getNetworkParameters', 'getAddressInfo']);
});

// An approved Agreement purchase. The server holds its payment, so these cases ask the client service of the session.
function approvedHandoff({ h, user, held }, key, { missingCreate = false } = {}) {
  const buyer = { accountId: accountOf(h, user), wallet: user.wallet.address };
  // Retain the signed CREATE charge as the client reads it. Storage, gas and the two fees cost 6 DEM in all.
  const content = { from: buyer.wallet, transaction_fee: { network_fee: 1, rpc_fee: 1, additional_fee: 0 },
    gcr_edits: [3, 1].map(amount => ({ type: 'balance', operation: 'remove', account: buyer.wallet, amount })) };
  const hash = hashOf(JSON.stringify(content));
  const agreement = { signedProjection: { hash, content }, anchorReceipt: { transactionRef: { value: hash } } };
  const state = missingCreate ? undefined : { protocol: { agreement } };
  const { id, token } = seedHandoffPurchase(h, { ...buyer, key, state });
  const terms = nativeTerms(held, { ...buyer, priceOs: String((ceilingDem + 2n) * OS_PER_DEM) });
  h.app.db.prepare("UPDATE operations SET status = 'approved', terms = ? WHERE id = ?").run(JSON.stringify(terms), id);
  return { operationId: id, token };
}

// Reserve one DEM each for gas and the RPC fee.
const feesFor = totalDem => ({ networkFee: Number(totalDem) - 2, rpcFee: 1 });
const settle = call => call.then(() => ({}), error => ({ error }));

test('with the switch on, a payment handoff for an item priced above the fee ceiling is not refused by the ceiling when the payment fee is within or exactly at the balance after CREATE', async t => {
  const world = await agreementModeServer(t), { node, service } = world;
  const remaining = ceilingDem - 6n;
  for (const fee of [3n, remaining]) {
    node.fees = feesFor(fee);
    const request = approvedHandoff(world, `fee-${fee}`);
    const start = node.reads.length;
    // The handoff goes on to the Listing. The chain has none for this purchase, which shows no change of its terms.
    const { operation, payload, refused } = await service.prepareHandoff(request);
    assert.deepEqual([operation.status, payload, refused], ['approved', null, 'listing_recheck_unavailable']);
    assert.equal(node.reads.slice(start).filter(name => name === 'getNetworkParameters').length, 1);
  }
  for (const [fee, missingCreate] of [[remaining + 1n, false], [ceilingDem, false], [3n, true]]) {
    node.fees = feesFor(fee);
    const request = approvedHandoff(world, `refuse-${fee}`, { missingCreate });
    const rows = databaseRows(world.h.app.db);
    await assert.rejects(service.prepareHandoff(request), { code: 'write-fee-cap' });
    assert.equal(databaseRows(world.h.app.db), rows);
  }
});

test('with the switch on, a network fee above the fee ceiling refuses the payment handoff with write-fee-cap before any send, row or history entry', async t => {
  const node = tp1Node({ fees: feesFor(ceilingDem + 1n) }), world = await agreementModeServer(t, { node }), { h, origins, service } = world;
  const request = approvedHandoff(world, 'over-limit');
  const { clientJournal, ops, switchOn } = h.app.services;
  const { journal } = switchOn.createSwitchOnEvidencePorts({ journal: clientJournal });
  assert.equal(journal, clientJournal);
  const rows = databaseRows(h.app.db), history = ops.history(request.operationId);
  const entries = await journal.entries();
  // The handoff reads the wallet's lane before the fee. Unchanged entries alone would miss a write of the same value.
  const calls = ['put', 'appendUnderLock', 'close'].map(name => [name, t.mock.method(journal, name).mock]);
  const reads = node.reads.length;
  const { error } = await settle(service.prepareHandoff(request));
  for (const [name, spy] of calls) {
    spy.restore();
    assert.equal(spy.callCount(), 0, `handoff called journal.${name}`);
  }
  assert.equal(error.code, 'write-fee-cap');
  assert.equal(error.cause, undefined);
  assert.deepEqual(node.reads.slice(reads).filter(name => name !== 'getBlockByNumber'), ['getNetworkParameters']);
  const allowed = [NODE_ORIGIN, new URL(h.chain.url).origin, new URL(h.directory.url).origin];
  assert.ok(origins.every(origin => allowed.includes(origin)));
  assert.equal(databaseRows(h.app.db), rows);
  assert.deepEqual(ops.history(request.operationId), history);
  assert.deepEqual(await clientJournal.entries(), entries);
  assert.equal(ops.getByHandoff(request.operationId, request.token).status, 'approved');
});
