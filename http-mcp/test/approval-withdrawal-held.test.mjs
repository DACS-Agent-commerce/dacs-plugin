// The withdrawal route on the shipped server, whose purchase path is held: it only takes an approval back, so it answers there.
import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalize } from '@kynesyslabs/dacs';
import { DEVNET_AGREEMENT_KIND, agreementRequestHash } from '@kynesyslabs/dacs-client';
import { admittedSessionWorld } from './helpers/admitted-session.mjs';
import { startHarness } from './helpers/harness.mjs';
import { linkedUser } from './helpers/flows.mjs';
import { accountOf, postJson, seedHandoffPurchase, switchOnHarness, tp1Node } from './helpers/switch-on-world.mjs';
import { purchasePathHeld } from '../src/sdk/purchase-hold.mjs';
import { RELAY_PHASES } from '../src/wallet/relay-access.mjs';

const rowOf = (h, id) => ({ ...h.app.db.prepare('SELECT * FROM operations WHERE id = ?').get(id) });
const post = (h, id, route, token) => postJson(h, `/portal/api/purchase/${id}/${route}`, { token, challengeId: 'TEST-challenge', signature: 'TEST-signature' });

test('a buyer can withdraw an approval while purchases are held', async (t) => {
  assert.equal(purchasePathHeld(), true);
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
  for (const { operationId, handoffToken } of [open, handed]) {
    for (const route of ['approve', 'handoff']) {
      const answer = await post(h, operationId, route, handoffToken);
      assert.deepEqual([answer.status, answer.body.error], [409, 'purchase_path_held'], 'the hold answers first and stays closed');
    }
  }
  assert.deepEqual([world.captured.protocols.length, world.counters.walletRequests, world.counters.sellerRequests, world.counters.writes], [0, 0, 0, {}], 'no buyer session, wallet request, seller request or node write');
});

test('while purchases are held, the answer names no step that the hold refuses', async (t) => {
  const world = await admittedSessionWorld(t, { settings: { intentApproval: 'on', portalAutoAdvance: 'off' } }), { h } = world, buyer = await world.linkBuyer();
  for (const [state, note] of [['issued', 'This purchase cannot go on. No wallet fetched its request.'], ['claimed', 'This purchase cannot go on, and the wallet that fetched its request stays locked for it.']]) {
    const { operationId, handoffToken } = await world.seedPurchase({ ...buyer, status: 'agreement_pending' }), { account_id: account, terms_hash: terms, job_id: jobId } = rowOf(h, operationId);
    const request = { kind: DEVNET_AGREEMENT_KIND, artifactKind: 'Agreement', network: 'demos-testnet', owner: 'did:demos:agent:' + buyer.wallet.slice(2), jobId, logicalAddress: 'agreement', contentHash: 'content', envelopeHash: 'envelope',
      transaction: { content: [state] } };
    const hash = agreementRequestHash(request), at = new Date().toISOString(), ends = Date.now() + 60_000;
    h.app.db.prepare(`INSERT INTO agreement_create_deliveries (delivery_id, operation_id, account_id, wallet, terms_hash, kind, request_bytes, request_hash, fee_ceiling_os, state, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, '1', 'issued', ?)`).run(`TEST-${state}`, operationId, account, buyer.wallet, terms, DEVNET_AGREEMENT_KIND, Buffer.from(canonicalize(request)), hash, at);
    // A wallet fetches a request with a Start, and its CREATE grant is saved with the fetch.
    if (state === 'claimed') {
      h.app.db.prepare("UPDATE agreement_create_deliveries SET state = 'claimed', start_record_id = 'TEST-start', claim_expires_at = ?, claimed_at = ?, journal_capability_hash = ? WHERE operation_id = ?")
        .run(String(ends), at, 'ab'.repeat(32), operationId);
      const relay = h.app.services.switchOn.relayAccess.mint({ operationId, phases: RELAY_PHASES });
      h.app.db.prepare(`INSERT INTO signed_relay_grants (capability_hash, operation_id, account_id, wallet, kind, approved_hash, issuer, expires_at)
        VALUES (?, ?, ?, ?, 'create', ?, 'claim', ?)`).run(relay.capabilityHash, operationId, account, buyer.wallet, hash, ends);
    }
    assert.deepEqual((await post(h, operationId, 'withdraw-approval', handoffToken)).body, { withdrawn: true, note });
  }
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
