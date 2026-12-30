// A payment that was approved and saved, and whose step ended before its claim. A later step of the same process takes it over: it is the same
// payment, inside the approval's own time, with a fresh permit, and it is claimed once.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createAnchoredTemplate, openFromTemplate, settle } from '../helpers/pay-world.mjs';

const { canReadIssuance } = await import('../../src/purchase-store.mjs');
const { OperationError } = await import('@kynesyslabs/dacs-client');
const MINUTE = 60_000, SLOT = '2:payment';

let template = null;
const open = async t => { const { world, anchored } = await openFromTemplate(t, await (template ??= createAnchoredTemplate(t))); return { world, anchored, id: anchored.id, start: world.effects() }; };
const resume = (world, id) => settle(world.payDriver.resume({ purchaseId: id }));
const kinds = world => world.pages.map(({ kind }) => kind);
/** What was done for the payment: pages, claims, proofs given to the client, and transactions signed and sent. */
const done = (world, start) => [kinds(world), world.count('guard.claimPreparedWrite'), world.count('service.approve'), world.effects().signatures - start.signatures, world.effects().broadcasts - start.broadcasts];
const PAGES = ['pay-approval', 'payment'];
/** Pay until the permit is there and stop right before the claim. The saved payment stays approved, and the stop is over afterwards. */
async function stopBeforeClaim({ world, anchored, id, start }) {
  world.on('wallet.authorizePaidWrite', async run => { const permit = await run(); world.stop('kill'); return permit; });
  const { value } = await world.pay(anchored), { slots, approval2, entry, held } = await world.saved(id);
  world.on('wallet.authorizePaidWrite');
  assert.deepEqual([value.outcome.code, world.readers.operation(id).status, slots[SLOT].writeState, approval2.closed, entry.payment, held], ['writes_stopped', 'payment_handoff', 'approved', false, 'approved', ['anchor', 'payment']]);
  assert.deepEqual(done(world, start), [PAGES, 0, 1, 0, 0]);
  world.stop(null);
}

test('the next call of the same process takes over a payment that was saved and not claimed, and pays it once', async t => {
  const at = await open(t), { world, id, start } = at;
  await stopBeforeClaim(at);
  const { code, value } = await resume(world, id);
  assert.deepEqual([code, value.status, done(world, start)], [null, 'settled_verified', [PAGES, 1, 1, 1, 1]]);
  assert.deepEqual([world.count('guard.recordPreparedWrite'), world.count('guard.refreshPreparedWrite'), (await world.saved(id)).entry.payment], [1, 1, 'done']);
  assert.deepEqual([(await resume(world, id)).value.status, done(world, start)], ['settled_verified', [PAGES, 1, 1, 1, 1]]);
});

test('two stops in a row before the claim still lead to one payment', async t => {
  const at = await open(t), { world, id, start } = at;
  await stopBeforeClaim(at);
  world.on('wallet.authorizePaidWrite', async run => { const permit = await run(); world.stop('kill'); return permit; });
  assert.equal((await resume(world, id)).value.outcome.code, 'writes_stopped');
  world.on('wallet.authorizePaidWrite');
  world.stop(null);
  assert.deepEqual([(await resume(world, id)).value.status, done(world, start)], ['settled_verified', [PAGES, 1, 1, 1, 1]]);
});

test('a payment that is taken over with another fee is shown on a new page before it is claimed', async t => {
  const at = await open(t), { world, id, start } = at;
  await stopBeforeClaim(at);
  world.node.networkFee += 1;
  const { value } = await resume(world, id);
  assert.deepEqual([value.status, done(world, start)], ['settled_verified', [[...PAGES, 'payment'], 1, 1, 1, 1]]);
});

test('a payment that was not claimed inside the time of its approval is never claimed, and the next call ends the purchase', async t => {
  const at = await open(t), { world, id, start } = at;
  await stopBeforeClaim(at);
  world.advance(6 * MINUTE);
  const { value } = await resume(world, id);
  assert.deepEqual([value.outcome.code, value.outcome.cause, world.readers.operation(id).status, done(world, start)], ['order_recorded_never_paid', canReadIssuance ? undefined : 'approval_write_spent', 'cancelled', [PAGES, 0, 1, 0, 0]]);
  assert.deepEqual([(await resume(world, id)).value.outcome.code, done(world, start)], ['order_recorded_never_paid', [PAGES, 0, 1, 0, 0]]);
});

test('a later call can claim a payment after the guard confirms the earlier step left it approved', async t => {
  const { world, anchored, id, start } = await open(t);
  // The first step checks the reservation while the approval and handoff remain open.
  world.on('guard.claimPreparedWrite', async run => {
    world.on('lane.egressAllowed', (check, { stage }) => { if (stage === 'payment') throw new OperationError('purchase_reservation_invalid', 'purchase_reservation_invalid'); return check(); });
    try { return await run(); } finally { world.on('lane.egressAllowed'); }
  });
  world.on('guard.closeBinding', async () => { throw new OperationError('rpc_unavailable', 'rpc_unavailable'); });
  world.on('service.cancel', async () => { throw new OperationError('rpc_unavailable', 'rpc_unavailable'); });
  await world.pay(anchored);
  const { slots, approval2 } = await world.saved(id);
  assert.deepEqual([slots[SLOT].writeState, approval2.closed, done(world, start)], ['approved', false, [PAGES, 1, 1, 0, 0]]);
  assert.deepEqual([world.count('guard.closeBinding'), world.count('service.cancel'), (await world.saved(id)).held], [0, 0, ['anchor', 'payment']]);
  for (const label of ['guard.claimPreparedWrite', 'guard.closeBinding', 'service.cancel']) world.on(label);
  const { value } = await resume(world, id);
  assert.deepEqual([value.status, world.readers.operation(id).status, done(world, start)], ['settled_verified', 'settled_verified', [PAGES, 2, 1, 1, 1]]);
  assert.deepEqual([world.count('guard.refreshPreparedWrite'), (await world.saved(id)).entry.payment], [1, 'done']);
  assert.deepEqual([(await resume(world, id)).value.status, done(world, start)], ['settled_verified', [PAGES, 2, 1, 1, 1]]);
});
