// A withdrawal in every state of a purchase's Agreement CREATE, and each way to ask the server again after it. Then when the
// purchase client reads back the CREATE of a withdrawn purchase. The client is the installed one behind the mounted routes.
import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

const { installedStart } = await import('./helpers/installed-start-world.mjs');
const { ACTIONS, STATES, facts, nextPurchase, runCell } = await import('./helpers/sign-repeat-matrix.mjs');

const OVER = 'This purchase has ended. Open the saved purchase to see where it stands.';
const NO_SELLER_STEP = 'proposal-publication: the current purchase approval does not authorize this seller request';
const UNFETCHED = 'a challenge of an older Start', UNREPORTED = 'fetched, nothing reported';

for (const [state, { status, next }] of Object.entries(STATES)) for (const action of Object.keys(ACTIONS)) test(`${state}, asked to withdraw: ${action}`, async t => {
  const { w, withdrawal, before, answer, after, calls } = await runCell(t, state, action, { withdraw: true });
  const recheck = action.endsWith('re-check'), handedOut = next === 'payment', unfetched = state === UNFETCHED;
  assert.deepEqual([withdrawal.http, withdrawal.withdrawn ?? withdrawal.error], handedOut ? [409, 'invalid_state'] : [200, true]);
  assert.equal(before.status, status, 'the withdrawal alone leaves the purchase as it is');
  // A fetched CREATE is the client's to read back. It asks the seller first, which the withdrawal refuses, so the purchase stays open.
  const asksClient = recheck && ![UNFETCHED, UNREPORTED].includes(state);
  const changed = unfetched ? { status: 'cancelled', plan: 'denied-unsigned' } : asksClient && status === 'agreement_pending' ? { attempt: NO_SELLER_STEP }
    : recheck && state === 'paid, nothing reported' ? { status: 'broadcast_reported' } : {};
  assert.deepEqual(after, { ...before, ...changed }, 'nothing was signed, saved, sent or handed out');
  if (unfetched && !recheck) assert.deepEqual([answer.error, answer.message], ['intent_refused', OVER]);
  else assert.deepEqual([answer.http, answer.error ?? answer.status], action === 'sign step' ? [409, 'intent_refused'] : [200, after.status]);
  assert.equal(calls.client, asksClient ? 1 : 0);
  if (!handedOut) assert.equal(calls.seller, 0, 'the seller is not asked for a withdrawn purchase');
  if (status === 'agreement_pending') assert.deepEqual(calls.node.filter(read => read !== 'getAddressNonce'), [], 'no CREATE is looked up while the purchase is open');
  assert.equal(await nextPurchase(w), unfetched ? 'nothing' : next);
});

const OVER_BY = {
  async cancel(w) { assert.equal((await w.purchase.cancel()).operation.status, 'cancelled'); return 'cancelled'; },
  'the end of its time': async w => {
    const over = Date.parse(w.purchase.read().expiresAt);
    w.db.prepare('UPDATE operations SET handoff_expires_at = ? WHERE id = ?').run(new Date(over + 3_600_000).toISOString(), w.purchase.id);
    w.clock.at = over;
    return 'expired';
  },
};
for (const [how, end] of Object.entries(OVER_BY)) for (const [state, plans] of Object.entries({
  'the signed record is stored': ['handoff-issued', 'authorization-issued'],
  'broadcast, not visible': ['handoff-issued', 'authorization-issued', 'verified'],
  'broadcast and visible': ['handoff-issued', 'verified'],
})) test(`${state}, withdrawn: the client reads the CREATE back once the purchase is over by ${how}`, async t => {
  const w = await installedStart(t), seen = [];
  const check = async () => { await w.recheck({ resume: true }); seen.push(await w.planStage()); };
  await STATES[state].reach(w);
  assert.equal((await w.post('withdraw-approval')).withdrawn, true);
  await check();
  const { sent, payouts, signatures } = await facts(w), status = await end(w);
  await check();
  if (state === 'broadcast, not visible') { w.node.show(); await check(); }
  assert.deepEqual([seen, w.purchase.status()], [plans, status]);
  const { protocol } = w.purchase.read().state, after = await facts(w), settled = plans.at(-1) === 'verified';
  assert.deepEqual([Boolean(protocol.walletAnchorReceipt), after.sent, after.payouts, after.signatures], [settled, sent, payouts, signatures], 'read back, and nothing sent');
  // The time of the other purchase is over too, so only the cancelled one is followed by another.
  if (status === 'cancelled') assert.equal(await nextPurchase(w), settled ? 'nothing' : 'create');
});
