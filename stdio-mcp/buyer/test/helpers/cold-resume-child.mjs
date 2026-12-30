// One process of a purchase that is bought in a first process and continued in a second one. The purchase switch is read once in a process, so a
// test file that checks the shipped hold runs these with the test activation in processes of their own.
import { readFileSync } from 'node:fs';
import { createPayWorld, settle, START } from './pay-world.mjs';

/** Everything that asks, signs, sends, reserves or frees. A purchase that is only read back calls none of it. */
const NEVER = ['service.cancel', 'service.approve', 'service.prepareHandoff', 'service.nativePaymentLane', 'guard.closeBinding', 'guard.recordApproval2', 'guard.claimPreparedWrite',
  'lane.reserveForPurchase', 'lane.releaseUnsentStart', 'lane.rolloverIfDue', 'page.prepare', 'wallet.request'];
const { mode, home, listingId, id } = JSON.parse(process.argv[2]);
const world = await createPayWorld({ after() {}, mock: { method(target, name, fn) { target[name] = fn; } } }, { home, startAt: mode === 'buy' ? START : START + 120_000 });
/** The saved terms and the saved end of the purchase. */
const savedOf = purchaseId => { const { terms, expiresAt, status } = world.readers.operation(purchaseId); return { terms, expiresAt, status }; };
/** Everything saved about the money of the purchase, and everything that left the wallet. */
const money = async () => JSON.stringify([await world.saved(id), readFileSync(world.ledgerFile, 'utf8'), world.effects()], (_, value) => typeof value === 'bigint' ? String(value) : value);

let result;
if (mode === 'buy') {
  let lateNonces = 0;
  world.node.onCall = async ({ message }) => { if (message === 'getAddressNonce') { lateNonces++; await new Promise(resolve => setTimeout(resolve, 50)); } };
  const { code, value } = await world.buy(listingId);
  result = { code, id: value?.purchaseId, status: value?.status, isLate: lateNonces > 0, pages: world.pages.map(({ kind }) => kind), broadcasts: world.node.broadcasts, saved: value && savedOf(value.purchaseId) };
} else {
  // A fresh read of the Listing would give other terms and another end, and is an error here.
  world.verifierState.override = () => { throw new Error('the Listing was read again'); };
  const before = await money(), { code, value } = await settle(world.payDriver.resume({ purchaseId: id }));
  result = { code, id: value?.purchaseId, status: value?.status, saved: savedOf(id), pages: world.pages.length, listingReads: world.count('host.getListing') + world.verifierState.verifyCount,
    called: NEVER.filter(name => world.count(name)), broadcasts: world.node.broadcasts, isMoneyKept: await money() === before };
}
await world.close();
process.stdout.write(JSON.stringify(result) + '\n', () => process.exit(0));
