// The withdrawal route on the shipped server: it only takes an approval back.
import test from 'node:test';
import assert from 'node:assert/strict';
import { admittedSessionWorld } from './helpers/admitted-session.mjs';
import { startHarness } from './helpers/harness.mjs';
import { linkedUser } from './helpers/flows.mjs';
import { accountOf, postJson, seedHandoffPurchase, switchOnHarness, tp1Node } from './helpers/switch-on-world.mjs';

const rowOf = (h, id) => ({ ...h.app.db.prepare('SELECT * FROM operations WHERE id = ?').get(id) });
const post = (h, id, route, token) => postJson(h, `/portal/api/purchase/${id}/${route}`, { token, challengeId: 'TEST-challenge', signature: 'TEST-signature' });

test('a buyer can take an approval back before the payment is handed out, and not after it', async (t) => {
  const world = await admittedSessionWorld(t), { h } = world, buyer = await world.linkBuyer();
  const open = await world.seedPurchase({ ...buyer, status: 'awaiting_approval' }), handed = await world.seedPurchase({ ...buyer, status: 'payment_handoff' });
  h.app.services.coordinates.save({ operationId: handed.operationId, kind: 'dem-transfer', network: 'demos-testnet', from: buyer.wallet, nonceFence: 1, expectedNonce: 2, target: `0x${'b'.repeat(64)}`, amountOs: '1', payload: {} });
  const before = [rowOf(h, open.operationId), rowOf(h, handed.operationId)], from = Date.now();

  const withdrawal = await post(h, open.operationId, 'withdraw-approval', open.handoffToken);
  assert.deepEqual([withdrawal.status, withdrawal.body], [200, { withdrawn: true }]);
  const { withdrawn_at: at } = rowOf(h, open.operationId);
  assert.deepEqual([new Date(at).toISOString(), Date.parse(at) >= from && Date.parse(at) <= Date.now()], [at, true]);
  assert.deepEqual(rowOf(h, open.operationId), { ...before[0], withdrawn_at: at });

  const refused = await post(h, handed.operationId, 'withdraw-approval', handed.handoffToken);
  assert.deepEqual([refused.status, refused.body.error, rowOf(h, handed.operationId)], [409, 'invalid_state', before[1]]);
  assert.deepEqual([world.captured.protocols.length, world.counters.walletRequests, world.counters.sellerRequests, world.counters.writes], [0, 0, 0, {}], 'no buyer session, wallet request, seller request or node write');
});

test('a server without an approval to read withdraws nothing', async (t) => {
  const off = async () => {
    const h = await startHarness();
    t.after(() => h.close());
    return h;
  };
  const failed = async () => (await switchOnHarness(t, { node: tp1Node({ mode: 'unreachable' }) })).h;
  for (const [state, start] of [['purchases are off', off], ['the startup binding failed', failed]]) {
    const h = await start(), user = await linkedUser(h), { id, token } = seedHandoffPurchase(h, { accountId: accountOf(h, user), wallet: user.wallet.address });
    const before = rowOf(h, id), answer = await post(h, id, 'withdraw-approval', token);
    assert.deepEqual([answer.status, answer.body.error, rowOf(h, id)], [503, 'not_configured', before], state);
  }
});
