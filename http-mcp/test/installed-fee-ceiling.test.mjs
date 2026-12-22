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
const { deliveryWorld, installedProtocol } = await import('./helpers/create-delivery-world.mjs');
const { databaseRows } = await import('./helpers/database-rows.mjs');
const { linkedUser } = await import('./helpers/flows.mjs');
const { openHeldTransport } = await import('./helpers/relay-world.mjs');
const { NODE_ORIGIN, accountOf, capturedClient, openClientService, outsideRecovery, recoveryRow, seedHandoffPurchase, switchOnHarness, tp1Node } = await import('./helpers/switch-on-world.mjs');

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

// An approved purchase of the older route. The server refuses it, so these cases ask the client service the server composed.
function approvedHandoff(h, user, key) {
  const buyer = { accountId: accountOf(h, user), wallet: user.wallet.address };
  const { id, token } = seedHandoffPurchase(h, { ...buyer, key });
  const terms = { buyer, price: { amountOs: String((ceilingDem + 2n) * OS_PER_DEM) } };
  h.app.db.prepare("UPDATE operations SET status = 'approved', terms = ? WHERE id = ?").run(JSON.stringify(terms), id);
  return { operationId: id, token };
}

// Reserve one DEM each for gas and the RPC fee.
const feesFor = totalDem => ({ networkFee: Number(totalDem) - 2, rpcFee: 1 });
const settle = call => call.then(() => ({}), error => ({ error }));

test('with the switch on, a payment handoff for an item priced above the fee ceiling is not refused by the ceiling when the network fee is within it or equal to it', async t => {
  const { services, purchaseClientNamespace } = capturedClient();
  const { h, node } = await switchOnHarness(t, { appOptions: { purchaseClientNamespace } });
  const user = await linkedUser(h);
  const service = await openClientService(h, user, services);
  for (const fee of [3n, ceilingDem]) {
    node.fees = feesFor(fee);
    const request = approvedHandoff(h, user, `fee-${fee}`);
    const start = node.reads.length;
    const { error } = await settle(service.prepareHandoff(request));
    assert.notEqual(error?.code, 'write-fee-cap');
    assert.equal(node.reads.slice(start).filter(name => name === 'getNetworkParameters').length, 1);
  }
});

test('with the switch on, a network fee above the fee ceiling refuses the payment handoff with write-fee-cap before any send, payment row or history entry', async t => {
  const node = tp1Node({ fees: feesFor(ceilingDem + 1n) });
  const { services, purchaseClientNamespace } = capturedClient();
  const { h, origins } = await switchOnHarness(t, { node, appOptions: { purchaseClientNamespace } });
  const user = await linkedUser(h), service = await openClientService(h, user, services);
  const request = approvedHandoff(h, user, 'over-limit');
  const { clientJournal, ops, switchOn } = h.app.services;
  const { journal } = switchOn.createSwitchOnEvidencePorts({ journal: clientJournal });
  assert.equal(journal, clientJournal);
  const rows = outsideRecovery(h), history = ops.history(request.operationId);
  const entries = await journal.entries();
  // Unchanged entries alone would miss a read or a write of the same value.
  const calls = ['get', 'put', 'entries', 'withWalletLock', 'close'].map(name => [name, t.mock.method(journal, name).mock]);
  const { error } = await settle(service.prepareHandoff(request));
  for (const [name, spy] of calls) {
    spy.restore();
    assert.equal(spy.callCount(), 0, `handoff called journal.${name}`);
  }
  assert.equal(error.code, 'write-fee-cap');
  assert.equal(error.cause, undefined);
  assert.deepEqual(node.reads.filter(name => name !== 'getBlockByNumber'), ['getNetworkParameters']);
  const allowed = [NODE_ORIGIN, new URL(h.chain.url).origin, new URL(h.directory.url).origin];
  assert.ok(origins.every(origin => allowed.includes(origin)));
  assert.deepEqual(outsideRecovery(h), rows);
  const reservation = recoveryRow(h, request.operationId);
  assert.ok(reservation, 'the admitted handoff must reserve the purchase even when the fee is refused');
  assert.deepEqual([reservation.state, reservation.revision], ['active', 1]);
  assert.deepEqual(ops.history(request.operationId), history);
  assert.deepEqual(await clientJournal.entries(), entries);
  assert.equal(ops.getByHandoff(request.operationId, request.token).status, 'approved');
});
