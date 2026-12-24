// The enabled app with its real durable wallet journal and its mounted Agreement CREATE routes, driven through the admitted-session
// world, and the way of each paid action through the app to the purchase client.
import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalize } from '@kynesyslabs/dacs';
import * as installedClient from '@kynesyslabs/dacs-client';

const { admittedSessionWorld, measureBodies, postBrowserStage } = await import('./helpers/admitted-session.mjs');
const { claimEvidence, finishedRecord, largeAgreement } = await import('./helpers/create-evidence-world.mjs');
const { tokenFrom } = await import('./helpers/flows.mjs');
const { FIXTURE_CHAIN } = await import('./helpers/switch-on-world.mjs');
const { PURCHASE_SERVICE_ACTIVE, SESSION_RENEWALS } = await import('../src/sdk/activation-seams.mjs');
const { AGREEMENT_PROFILE } = await import('../src/sdk/purchase-hold.mjs');
const { AGREEMENT_CREATE_FINISH_HEADROOM_BYTES: headroom, AGREEMENT_CREATE_JOURNAL_MAX_BYTES: maximum } = await import('../public/portal/agreement-create-limits.mjs');

/** A purchase in `world` whose wallet has fetched a CREATE request of the largest supported size, with the wallet's own record of it. */
async function claimedLargest(world) {
  const { switchOn, clientJournal: journal } = world.h.app.services, { request, record, address } = await largeAgreement(false);
  const claimed = await claimEvidence({ h: world.h, clock: { now: Date.now }, ports: switchOn.createSwitchOnEvidencePorts({ journal }) }, { request, record, address });
  return { claimed, record, seed: { operationId: claimed.id, handoffToken: claimed.token, delivery: { journalCapability: claimed.capability } } };
}

const PAID_MEMBERS = PURCHASE_SERVICE_ACTIVE.filter((name) => name !== 'prepare' && !SESSION_RENEWALS.includes(name));
const ENTERED = { code: 'client_entry_reached' };

/**
 * The enabled app over the installed client whose paid members, all but `prepare`, stop at their entry: each records its call in
 * `entered` and refuses with its own code, so nothing behind it runs. `orderAt(status, options)` prepares one purchase of a buyer of
 * its own and saves `status` on it, with a seller commitment when `committed`; `effects()` is what no refused action may change.
 */
async function entryWorld(t) {
  const entered = [], stopAt = (member) => async (args) => { entered.push([member, args]); throw new installedClient.OperationError(ENTERED.code, 'the test client entry was reached'); };
  const purchaseClientNamespace = { ...installedClient, createPurchaseService(options) {
    const service = installedClient.createPurchaseService(options);
    return options.passiveOnly === true ? service : { ...service, ...Object.fromEntries(PAID_MEMBERS.map((member) => [member, stopAt(member)])) };
  } };
  const world = await admittedSessionWorld(t, { appOptions: { purchaseClientNamespace } });
  async function orderAt(status, { committed = false } = {}) {
    const buyer = await world.linkBuyer(), { prepared: { id: operationId }, approvalUrl } = await world.openSession(buyer), { db, services: { ops } } = world.h.app;
    const { state } = ops.get(buyer.accountId, operationId), at = new Date().toISOString();
    if (committed) Object.assign(state.protocol, { stage: 'seller-committed', commitment: { contentHash: 'c'.repeat(64), committedAt: at, verifiedAt: at } });
    db.prepare('UPDATE operations SET status = ?, state = ? WHERE id = ?').run(status, JSON.stringify(state), operationId);
    return { buyer, operationId, token: tokenFrom(approvalUrl), stored: () => world.h.app.services.ops.get(buyer.accountId, operationId) };
  }
  const effects = () => [world.counters.walletRequests, world.counters.sellerRequests, world.node.writes.length, world.captured.bridges.length];
  return { world, entered, orderAt, effects };
}

test('no paid action of the enabled app answers the held refusal once the hold is lifted', async (t) => {
  const { world, entered, orderAt, effects } = await entryWorld(t), { purchases } = world.h.app.services;
  // The purchase each action meets, and how often the app verifies its Listing anew before the client is asked: once for a new order
  // step, and never for a step of a committed purchase or one that reaches no seller.
  const committed = true, byAccount = true, cases = [
    ['issueApprovalChallenge', 'awaiting_approval', { committed }, 1], ['agreementDelegation', 'agreement_pending', {}, 1], ['agreementIdentity', 'agreement_pending', {}, 1],
    ['agreementIdentityAccept', 'agreement_pending', {}, 1], ['agreementContextAccept', 'agreement_pending', {}, 1], ['agreementPlan', 'agreement_pending', {}, 1],
    ['agreementSubmit', 'agreement_pending', {}, 1], ['protocolRecheck', 'agreement_pending', {}, 1], ['protocolRecheck', 'payment_uncertain', { committed }, 0],
    ['protocolRecheck', 'settled_verified', { committed }, 0], ['completionRequest', 'settled_verified', { committed }, 0], ['completionCountersign', 'settled_verified', { committed }, 0],
    ['approve', 'awaiting_approval', { committed }, 0], ['prepareHandoff', 'approved', { committed }, 0], ['nativePaymentLane', 'payment_handoff', { committed }, 0],
    ['reportWalletResult', 'payment_handoff', {}, 0], ['reportWalletResult', 'payment_handoff', { committed }, 0], ['cancel', 'agreement_pending', { byAccount }, 0],
    ['cancel', 'payment_handoff', { committed, byAccount }, 0], ['retireUnsentAgreementPlan', 'cancelled', { byAccount }, 0]];
  assert.deepEqual([...new Set(cases.map(([member]) => member))].sort(), [...PAID_MEMBERS].sort(), 'every paid member is asked');
  for (const [member, status, { committed: isCommitted, byAccount: owned }, verified] of cases) {
    const name = `${member} at ${status}`, { buyer, operationId, token, stored } = await orderAt(status, { committed: isCommitted });
    assert.equal(stored().terms.protocol.profile, AGREEMENT_PROFILE);
    const args = owned ? { accountId: buyer.accountId, operationId } : { operationId, token }, before = [effects(), stored()], checked = world.verifierCalls.length;
    entered.length = 0;
    await assert.rejects(purchases[member](args), ENTERED, name);
    assert.deepEqual([entered, world.verifierCalls.length - checked], [[[member, args]], verified], name);
    assert.deepEqual([effects(), stored()], before, `${name}: nothing else happened`);
  }
  const { operationId, token } = await orderAt('awaiting_approval', { committed });
  entered.length = 0;
  for (const member of SESSION_RENEWALS) await assert.rejects(purchases[member]({ operationId, token }), { code: 'session_gone_reapprove' }, member);
  assert.deepEqual(entered, [], 'the client has no renewal, and nothing else is asked');
});

test('lifting the hold keeps the startup binding, wallet ownership and stop refusals', async (t) => {
  const { world, entered, orderAt, effects } = await entryWorld(t), orders = [];
  for (let count = 0; count < 3; count += 1) orders.push(await orderAt('awaiting_approval', { committed: true }));
  const [first, second, third] = orders, before = effects(), rows = orders.map(({ stored }) => stored());
  const challenge = ({ buyer, operationId, token }) => world.h.app.services.purchases.issueApprovalChallenge({ operationId, token, address: buyer.wallet });
  await assert.rejects(challenge(first), ENTERED, 'the state and the policy of these purchases refuse nothing');
  const killPath = join(world.h.dataDir, 'KILL');
  writeFileSync(killPath, '');
  await assert.rejects(challenge(second), { code: 'writes_stopped' });
  rmSync(killPath);
  world.h.app.db.prepare('DELETE FROM wallets WHERE address = ?').run(second.buyer.wallet);
  await assert.rejects(challenge(second), { code: 'not_found' });
  world.node.chainIdentity = FIXTURE_CHAIN;
  await world.restart();
  const { ok, failureCode } = world.h.app.services.switchOn.startupResult;
  assert.deepEqual([ok, /^tp1_/.test(failureCode)], [false, true], failureCode);
  await assert.rejects(challenge(third), { code: failureCode });
  assert.deepEqual([entered.length, effects(), orders.map(({ stored }) => stored())], [1, before, rows], 'only the first challenge reached the client, and nothing was asked, sent or changed');
});

test('both browser stages of the largest wallet record are stored once through the mounted journal route, and only with the capability of the claim', async (t) => {
  const world = await admittedSessionWorld(t), { claimed, record, seed } = await claimedLargest(world), { lane } = record, accepted = { ...record, stage: 'broadcast-accepted' };
  // The wallet journal keeps an accepted record as waiting for its readback.
  const waiting = { ...record, stage: 'sr2-readback-pending' };
  const foreign = { ...seed, delivery: { journalCapability: 'x'.repeat(43) } };
  assert.deepEqual(await postBrowserStage(world, foreign, { lane, record }), { status: 404, body: { error: 'not_found', message: 'not_found' } });
  assert.deepEqual([claimed.events(), await claimed.current()], [[], undefined], 'a refused stage is not stored');
  assert.deepEqual(await postBrowserStage(world, seed, { lane, record }), { status: 200, body: { record, stored: true } });
  assert.deepEqual(await postBrowserStage(world, seed, { lane, record: accepted }), { status: 200, body: { record: waiting, stored: true } });
  assert.deepEqual(await postBrowserStage(world, seed, { lane, record: accepted }), { status: 200, body: { record: waiting, stored: false } });
  assert.deepEqual([claimed.events().map(({ stage }) => stage), await claimed.current()], [['broadcast-started', 'broadcast-accepted'], waiting]);
  assert.deepEqual([world.counters.walletRequests, world.counters.writes], [0, {}], 'storing a stage asks no wallet and writes nothing to the node');
});

test('the largest browser record fits the journal limit, and its finished value fits the stored value limit', async (t) => {
  const world = await admittedSessionWorld(t), { claimed, record, seed } = await claimedLargest(world);
  const { issued, finished } = await measureBodies(world, seed);
  assert.equal(finished, null, 'nothing is finished yet');
  assert.deepEqual(issued.map(({ shape }) => shape), ['quotes up to the request limit', 'escaped schemaUrl']);
  assert.equal(Math.max(...issued.map(({ bytes }) => bytes)), maximum, 'the limit is the body of the larger shape');
  await postBrowserStage(world, seed, { lane: record.lane, record });
  await postBrowserStage(world, seed, { lane: record.lane, record: { ...record, stage: 'broadcast-accepted' } });
  assert.equal((await measureBodies(world, seed)).finished, null, 'an accepted record has no receipt yet');
  const value = finishedRecord(record), journal = world.h.app.services.clientJournal;
  await journal.withWalletLock(claimed.key, () => journal.put(claimed.key, value));
  const measured = await measureBodies(world, seed);
  assert.deepEqual(measured, { issued, finished: Buffer.byteLength(canonicalize(value)) });
  assert.ok(measured.finished > maximum - headroom && measured.finished <= maximum + headroom);
});
