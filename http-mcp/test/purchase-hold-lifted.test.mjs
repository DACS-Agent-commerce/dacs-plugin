// Behind the purchase hold: with the hold lifted in this process only, a purchase outside the Agreement mode is still
// refused for good at every step, and an Agreement purchase reaches the client, so the hold is what stopped it.
import test from 'node:test';
import assert from 'node:assert/strict';
import './helpers/lift-purchase-hold.mjs';

const { linkedUser } = await import('./helpers/flows.mjs');
const { accountOf, postJson, prepareArgs, seedHandoffPurchase } = await import('./helpers/switch-on-world.mjs');
const { SAVED_PURCHASES, PORTAL_STEPS, STORED_PAYMENT, acceptingWorld } = await import('./helpers/purchase-hold-world.mjs');
const { PURCHASE_SERVICE_ACTIVE } = await import('../src/sdk/activation-seams.mjs');

const ON_SAVED = PURCHASE_SERVICE_ACTIVE.filter((name) => name !== 'prepare');
const refusal = (work) => work.then(() => assert.fail('the call was not refused'), (error) => error);

test('without the hold, prepare without the Agreement mode and every step on a purchase saved without it are still refused agreement_mode_required, with no session, read, request or write', async (t) => {
  const { h, node, observe, listing } = await acceptingWorld(t);
  const user = await linkedUser(h), accountId = accountOf(h, user), reads = node.reads.length;
  const older = { ...prepareArgs(h, user), ...listing };
  delete older.protocol;
  await assert.rejects(h.app.services.purchases.prepare(older), { code: 'agreement_mode_required' });
  for (const [kind, protocol, code] of SAVED_PURCHASES.filter(([, , refused]) => refused === 'agreement_mode_required')) {
    for (const status of ['awaiting_approval', 'approved', 'payment_handoff']) {
      const purchase = seedHandoffPurchase(h, { accountId, wallet: user.wallet.address, key: `${kind} ${status}`, status, protocol, state: { payment: STORED_PAYMENT } });
      const check = observe();
      for (const name of ON_SAVED) await assert.rejects(h.app.services.purchases[name]({ operationId: purchase.id, token: purchase.token }), { code }, `${kind}, ${status}: ${name}`);
      for (const step of PORTAL_STEPS) {
        const answer = await postJson(h, `/portal/api/purchase/${purchase.id}/${step}`, { token: purchase.token, address: user.wallet.address, challengeId: 'challenge', signature: 'signature', key: 'lane' }, { origin: h.origin });
        assert.deepEqual([answer.status, answer.body.error], [409, code], `${kind}, ${status}: ${step}`);
      }
      check(0);
    }
  }
  assert.equal(node.reads.length, reads, 'no buyer session was bound');
});

test('without the hold, prepare in the Agreement mode and each step on an approved Agreement purchase bind a buyer session and are answered by the client', async (t) => {
  const { h, node, listing } = await acceptingWorld(t);
  const user = await linkedUser(h), reads = node.reads.length;
  const prepared = await refusal(h.app.services.purchases.prepare({ ...prepareArgs(h, user), ...listing }));
  assert.doesNotMatch(String(prepared.code), /purchase_path_held|agreement_mode_required/);
  assert.ok(node.reads.length > reads, 'a buyer session was bound');
  const purchase = seedHandoffPurchase(h, { accountId: accountOf(h, user), wallet: user.wallet.address, status: 'approved' });
  for (const name of ON_SAVED) {
    const { code } = await refusal(h.app.services.purchases[name]({ operationId: purchase.id, token: purchase.token }));
    assert.doesNotMatch(String(code), /purchase_path_held|agreement_mode_required/, name);
  }
});
