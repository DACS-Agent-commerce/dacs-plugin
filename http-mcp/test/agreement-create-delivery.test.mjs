import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalize } from '@kynesyslabs/dacs';
import { DEVNET_AGREEMENT_KIND, DEVNET_AGREEMENT_PROFILE, PAID_WRITE_FEE_CEILING_OS,
  createCoordinateStore, createProtocolPurchases, createSqlitePurchaseStore } from '@kynesyslabs/dacs-client';
import { openDurableWalletJournal } from '@kynesyslabs/dacs-client/wallet/durable-journal';
import { createPurchaseEvidenceRecorder } from '@kynesyslabs/dacs-client/purchase/evidence-recorder';
import { PURPOSES } from '../src/wallet/challenges.mjs';
import { transaction } from '../src/store/database.mjs';
import { createFetchedRequestCheck } from '../src/sdk/fetched-request.mjs';
import { createRecoveryRows } from '../src/sdk/purchase-recovery.mjs';
import { relayRecord } from '../src/wallet/relay-record.mjs';
import { deriveDispatchHistory } from '../public/portal/embedded-wallet/effect-records.mjs';
import { recordCreateSigning } from './fixtures/purchase-record.mjs';
import { createEphemeralWallet } from './fixtures/wallet.mjs';
import { rethrowUnsignedSubmission } from './helpers/unsigned-submission.mjs';
import { deliveryWorld, serveDelivery, signedClaim, installedProtocol, composedProtocol, installedBridge, serviceParts, recordWalletCalls, hashOf, MISORDERED_HISTORIES, SIGNED_HASH, openedHistory, signedHistory, startedHistory, HOUR } from './helpers/create-delivery-world.mjs';
import { bridgeReads, openHeldTransport, seedPurchase, testClock } from './helpers/relay-world.mjs';
import { mountEvidence, seedNeverSigned, seedPlannedAgreement } from './helpers/create-evidence-world.mjs';
import { READABLE_FEE_LIMITS, TEST_FEE_LIMIT, UNREADABLE_FEE_LIMITS } from './helpers/fee-limits.mjs';
import { spentProof } from './helpers/spent-proof.mjs';
import { testCreateAdmission } from './helpers/create-grant.mjs';
import { assertSellerRedirected, SELLER_ENDPOINT, serveSeller } from './helpers/seller-connection.mjs';
import { createAnsweringSeller, seedDelegatedPurchase } from './helpers/answering-seller.mjs';
import { createStorageNode } from './helpers/storage-node.mjs';
import { deliveryFlow, JOB, SECOND_JOB } from './helpers/service-flows.mjs';

let held, journalDir;
before(async () => {
  held = await openHeldTransport({ readNode: bridgeReads });
  journalDir = mkdtempSync(join(tmpdir(), 'create-client-journal-'));
  held.journal = openDurableWalletJournal({ path: join(journalDir, 'journal.db'), mode: 'create' });
});
after(async () => { held?.journal.close(); await held?.close(); if (journalDir) rmSync(journalDir, { recursive: true, force: true }); });
function worldFor(t, options) {
  const world = deliveryWorld(options);
  const created = testCreateAdmission({ ...world, now: world.clock.now });
  world.signedAdmission = created.admission;
  world.mintRelay = created.mintRelay;
  t.after(() => world.close());
  return world;
}
function fileFor(t) {
  const dir = mkdtempSync(join(tmpdir(), 'create-delivery-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'app.db');
}
// The tagged test artifact exercises the wallet request boundary only.
const agreement = w => ({ artifact: { artifactType: 'Agreement', jobId: w.request.jobId }, artifactKind: 'Agreement',
  logicalAddress: w.request.logicalAddress, writer: w.request.owner });
const row = w => w.db.prepare('SELECT * FROM agreement_create_deliveries').get();
const count = w => w.db.prepare('SELECT count(*) AS n FROM agreement_create_deliveries').get().n;
const passMint = w => () => w.relayAccess.mint({ operationId: 'purchase', phases: ['rpc'], expiresAt: w.starts.current('purchase').expiresAt });
const relayMint = w => () => (w.mintRelay ?? testCreateAdmission({ ...w, now: w.clock.now }).mintRelay)('purchase', w.starts.current('purchase').expiresAt);
const claimDirect = (w, start = w.start(), consume = () => {}, mintRelay = relayMint(w)) => {
  w.delivery.bindStart({ operationId: 'purchase', start });
  return transaction(w.db, () => w.delivery.claim({ operationId: 'purchase', start, consume, mintRelay }));
};
async function claimedWorld(t, options) {
  const w = worldFor(t, options); await w.send(); const post = await serveDelivery(t, w);
  const answer = await post('claim', await signedClaim(post, w)); assert.equal(answer.status, 200);
  return { w, post, answer: answer.body };
}
const passBody = (w, history = signedHistory, hash = SIGNED_HASH) => {
  const start = { ...w.start(), recovery: true };
  const get = w.starts.get;
  w.starts.get = id => id === start.id ? start : get(id);
  w.starts.current = () => start;
  return { token: 'purchase', start: start.id, hash, history };
};
async function clientAction(work) {
  try { return await work(); } catch (error) {
    if (error.code !== 'profile_not_admitted') throw error;
    throw new Error('profile_not_admitted from @kynesyslabs/dacs-client@0.1.0-alpha.0', { cause: error });
  }
}
async function killAt(t, w, point, challenge) {
  const child = fork(new URL('./fixtures/create-delivery-worker.mjs', import.meta.url), [JSON.stringify({ path: w.path, point, wallet: w.wallet.address,
    journalPath: join(w.path, '..', 'child-journal.db'), ...challenge })], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  let stderr = ''; child.stderr.on('data', chunk => { stderr += chunk; });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  const message = await Promise.race([once(child, 'message').then(([m]) => m), once(child, 'exit').then(() => { throw new Error(stderr || 'child exited before crash point'); })]);
  assert.equal(message.point, point); assert.equal(message.journalCalls, 0);
  // A child that is not blocked at the crash point gets time to finish the claim, so a racing pause cannot pass.
  await new Promise(resolve => setTimeout(resolve, 250));
  assert.equal(child.exitCode, null); assert.equal(child.signalCode, null);
  const exited = once(child, 'exit'); child.kill('SIGKILL'); await exited;
}

test("a purchase at agreement-signing gets exactly one CREATE delivery holding the client's exact request bytes, kind and request hash", async t => {
  const w = worldFor(t); const answer = await w.send();
  assert.equal(answer.error.code, 'outcome_unknown'); assert.equal(count(w), 1);
  assert.equal(Buffer.from(row(w).request_bytes).toString(), canonicalize(w.request));
  assert.equal(row(w).request_hash, hashOf(canonicalize(w.request))); assert.equal(row(w).kind, DEVNET_AGREEMENT_KIND);
  assert.equal(Buffer.from(row(w).delivery_id, 'base64url').length, 16);
  for (const patch of [{ kind: 'unrecognized' }, { profile: 'unrecognized' }, { transaction: 'x'.repeat(65536) }]) assert.equal((await w.send({ ...w.request, ...patch })).error.code, 'delivery_refused');
  assert.equal((await w.delivery.walletFactoryFor('purchase')({}).request({ method: 'sign', params: [] })).error.code, 'delivery_refused');
  assert.equal(count(w), 1);
});

test("the installed client's CREATE limit is saved with the delivery and reaches the page unchanged, also after a restart", async t => {
  const path = fileFor(t), { network } = held.transport.pins, first = deliveryWorld({ path, network }), feeCeilingOs = '4200000001';
  const answer = await installedBridge(first, held).anchor(agreement(first), feeCeilingOs);
  assert.deepEqual([answer.status, answer.code, count(first)], ['indeterminate', 'outcome_unknown', 1]);
  assert.equal(row(first).fee_ceiling_os, feeCeilingOs);
  const { wallet } = first; first.close();
  const w = worldFor(t, { path, seed: false, wallet, network }), post = await serveDelivery(t, w), start = w.start();
  assert.equal((await post('view', { token: 'purchase' })).body.delivery.feeCeilingOs, feeCeilingOs);
  assert.equal((await post('challenge', { token: 'purchase', start: start.id })).body.delivery.feeCeilingOs, feeCeilingOs);
  const claimed = await post('claim', await signedClaim(post, w, start));
  assert.deepEqual([claimed.status, claimed.body.delivery.feeCeilingOs, row(w).fee_ceiling_os], [200, feeCeilingOs, feeCeilingOs]);
  assert.ok(claimed.body.request);
});

test('a CREATE without a readable limit is refused and no delivery is saved', async t => {
  const w = worldFor(t), wallet = w.delivery.walletFactoryFor('purchase')({}), refused = { success: false, error: { code: 'fee_limit_missing' } };
  for (const options of [undefined, null, {}, ...UNREADABLE_FEE_LIMITS.map(feeCeilingOs => ({ feeCeilingOs }))]) {
    assert.deepEqual(await wallet.request({ method: 'sendTransaction', params: [w.request] }, options), refused, JSON.stringify(options));
    assert.equal(count(w), 0);
  }
  for (const feeCeilingOs of READABLE_FEE_LIMITS) {
    const saved = worldFor(t);
    assert.equal((await saved.send(saved.request, { feeCeilingOs })).error.code, 'outcome_unknown');
    assert.equal(row(saved).fee_ceiling_os, feeCeilingOs);
  }
  // The object without a purchase does not say that it keeps a limit, so the client gives it none.
  assert.deepEqual([wallet.enforcesFeeCeiling, Object.hasOwn(w.delivery.walletFactory({}), 'enforcesFeeCeiling')], [true, false]);
});

test('a page that does not repeat the limit cannot claim, and a new page can still claim the same delivery', async t => {
  const w = worldFor(t); await w.send(); const post = await serveDelivery(t, w);
  const { feeCeilingOs, ...old } = await signedClaim(post, w), before = row(w), read = t.mock.method(w.purchases, 'portalOperation');
  const unused = () => { assert.deepEqual(row(w), before); assert.equal(w.db.prepare('SELECT count(*) AS n FROM challenges WHERE consumed_at IS NOT NULL').get().n, 0); };
  assert.deepEqual(await post('claim', old), { status: 400, body: { error: 'invalid_request', message: 'invalid_request' } });
  assert.equal(read.mock.callCount(), 0, 'no state is read'); unused();
  for (const other of ['1', String(BigInt(feeCeilingOs) + 1n)]) {
    assert.deepEqual(await post('claim', { ...old, feeCeilingOs: other }), { status: 409, body: { error: 'fee_limit_changed', message: 'fee_limit_changed' } }); unused();
  }
  assert.deepEqual((await post('claim', { ...old, token: 'wrong', feeCeilingOs: '1' })).body.error, 'not_found', 'the limit is compared for the buyer only');
  const claimed = await post('claim', { ...old, feeCeilingOs });
  assert.equal(claimed.status, 200); assert.ok(claimed.body.request); assert.equal(row(w).state, 'claimed');
});

test("a claim needs the purchase's handoff token and the bound wallet's signature over a challenge from the real challenge service, and another account, wallet or operation is refused not_found with nothing handed out", async t => {
  const w = worldFor(t); await w.send(); const post = await serveDelivery(t, w);
  for (const token of ['wrong', 'another-account', '']) assert.deepEqual((await post('challenge', { token, start: w.start().id })).body, { error: 'not_found', message: 'not_found' });
  seedPurchase(w.db, { operationId: 'other-purchase', accountId: 'other-account', wallet: createEphemeralWallet().address });
  assert.deepEqual((await post('challenge', { token: 'purchase', start: w.start().id }, { id: 'other-purchase' })).body, { error: 'not_found', message: 'not_found' });
  const body = await signedClaim(post, w);
  assert.equal((await post('claim', { ...body, signature: createEphemeralWallet().signHex('different message') })).body.error, 'bad_signature');
  w.db.prepare('DELETE FROM wallets').run();
  assert.deepEqual((await post('claim', body)).body, { error: 'not_found', message: 'not_found' }); assert.equal(row(w).state, 'issued');
});

test("a second claim of the same delivery returns its state and no request bytes, also after a restart", async t => {
  const path = fileFor(t), first = deliveryWorld({ path }); await first.send(); const original = claimDirect(first), wallet = first.wallet; first.close();
  const w = worldFor(t, { path, seed: false, wallet }), post = await serveDelivery(t, w);
  const repeated = await post('claim', { token: 'purchase', challengeId: 'unused', signature: 'unused', ...TEST_FEE_LIMIT });
  assert.deepEqual(repeated.body, { delivery: { id: original.delivery.id, state: 'claimed' } }); assert.equal(count(w), 1);
});

test("a claim past its Start's expiry or for a closed purchase is refused with the delivery's state and no bytes", async t => {
  for (const closed of [false, true]) {
    const w = worldFor(t); await w.send(); const start = w.start(); w.delivery.bindStart({ operationId: 'purchase', start });
    if (closed) w.db.prepare("UPDATE operations SET status = 'cancelled'").run(); else w.clock.at = start.expiresAt;
    let consumed = 0; const answer = transaction(w.db, () => w.delivery.claim({ operationId: 'purchase', start, consume: () => consumed++, mintRelay: relayMint(w) }));
    assert.equal(answer.delivery.state, closed ? 'closed' : 'expired'); assert.equal(answer.request, undefined); assert.equal(consumed, 0);
  }
});

test("two concurrent claims of one delivery hand the request to exactly one of them", async t => {
  const w = worldFor(t); await w.send(); const post = await serveDelivery(t, w), start = w.start();
  const first = await signedClaim(post, w, start), second = await signedClaim(post, w, start);
  const answers = await Promise.all([post('claim', first), post('claim', second)]);
  assert.equal(answers.filter(a => a.body.request).length, 1);
  assert.equal(w.db.prepare('SELECT count(*) AS n FROM challenges WHERE consumed_at IS NOT NULL').get().n, 1);
});

test("the journal capability minted at claim is stored hashed and grants no claim, challenge or pass on its own", async t => {
  const { w, post, answer } = await claimedWorld(t);
  assert.notEqual(row(w).journal_capability_hash, answer.journalCapability);
  assert.equal(w.delivery.admitJournal({ operationId: 'purchase', presented: answer.journalCapability }).id, answer.delivery.id);
  assert.throws(() => w.delivery.admitJournal({ operationId: 'purchase', presented: 'wrong' }), { code: 'not_found' });
  for (const action of ['challenge', 'claim', 'pass']) {
    const body = action === 'challenge' ? { token: 'wrong', start: w.start().id } : action === 'claim' ? { token: 'wrong', challengeId: 'none', signature: 'none', ...TEST_FEE_LIMIT } : passBody(w);
    if (action === 'pass') body.token = 'wrong';
    assert.equal((await post(action, body, { journal: answer.journalCapability })).status, 404);
  }
});

test("the claim returns the relay capability before the wallet's first relay call", async t => {
  const { w, answer } = await claimedWorld(t);
  assert.equal(w.relayAccess.admit({ presented: answer.relayAccess.capability, wallet: w.wallet.address, phase: 'rpc' }).live, true);
  assert.ok(Date.parse(answer.relayAccess.expiresAt) <= row(w).claim_expires_at);
});

test("challenge, claim and pass bodies over 64 KiB, extra or missing members and non-canonical JSON are refused before any state is read", async t => {
  const w = worldFor(t); const post = await serveDelivery(t, w);
  const valid = { challenge: { token: 'purchase', start: 'start' }, claim: { token: 'purchase', challengeId: 'challenge', signature: 'signature', ...TEST_FEE_LIMIT }, pass: { token: 'purchase', start: 'start', hash: SIGNED_HASH, history: [] } };
  w.purchases.portalOperation = () => { throw new Error('state was read'); };
  for (const [action, body] of Object.entries(valid)) for (const raw of [JSON.stringify(body, null, 2), canonicalize({ ...body, extra: true }), '{}', '{"padding":"' + 'x'.repeat(65536) + '"}', 'null', '[]', Buffer.concat([Buffer.from('{"token":"'), Buffer.from([255]), Buffer.from('","start":"start"}')])]) {
    const result = await post(action, raw, { raw: true }); assert.equal(result.status, 400); assert.equal(result.body.error, 'invalid_request');
  }
});

test("the delivery, challenge, claim and pass routes log no capability, challenge signature or request bytes", async t => {
  const { w, post, answer } = await claimedWorld(t); await post('claim', { token: 'purchase', challengeId: 'bad', signature: 'signature-private-value', ...TEST_FEE_LIMIT });
  await post('pass', passBody(w), { journal: answer.journalCapability });
  const logs = w.logger.lines.join('\n');
  for (const value of [answer.journalCapability, answer.relayAccess.capability, answer.request, 'signature-private-value']) assert.equal(logs.includes(value), false);
});

test("a crash after the claim and before the wallet's answer leaves the delivery claimed, with no second claim and no second request delivery", async t => {
  const path = fileFor(t), before = worldFor(t, { path }); before.path = path; await before.send();
  const challenge = before.challenges.issue({ purpose: PURPOSES.AGREEMENT_CREATE_CLAIM, address: before.wallet.address, accountId: 'acct-relay', binding: {} });
  await killAt(t, before, 'committed', { challengeId: challenge.challengeId, signature: before.wallet.signHex(challenge.message) });
  before.close(); const w = worldFor(t, { path, seed: false, wallet: before.wallet });
  assert.equal(row(w).state, 'claimed'); assert.equal(claimDirect(w).request, undefined); assert.equal(count(w), 1);
});

test("the service without Listing eligibility refuses and the installed wallet bridge queues one pending delivery without a claim", async t => {
  const w = worldFor(t, { network: held.transport.pins.network });
  const protocol = composedProtocol(w, held);
  assert.equal(protocol.available, false);
  await assert.rejects(protocol.submitAgreement(w.load()), { code: 'dacs_protocol_unavailable' });
  assert.equal(count(w), 0);
  const calls = recordWalletCalls(w.delivery);
  const result = await installedBridge(w, held).anchor(agreement(w), TEST_FEE_LIMIT.feeCeilingOs);
  assert.deepEqual([result.status, result.code], ['indeterminate', 'outcome_unknown']);
  const operation = w.load();
  assert.deepEqual([operation.status, operation.state.protocol.stage], ['agreement_pending', 'agreement-signing']);
  assert.ok(w.delivery.forOperation(operation.id).id);
  assert.equal(row(w).state, 'issued');
  assert.deepEqual(calls.map(c => [c.id, c.request.method]), [[operation.id, 'sendTransaction']]);
  assert.equal(Buffer.from(row(w).request_bytes).toString(), canonicalize(calls[0].request.params[0]));
  const issued = await held.journal.get('sr2/adapter/' + result.plan.planId);
  assert.deepEqual([issued.stage, issued.writer, issued.logicalAddress], ['handoff-issued', w.request.owner, w.request.logicalAddress]);
  assert.equal(count(w), 1);
});

test("the issued delivery can be claimed once and a bridge recheck without wallet authorization never repeats it", async t => {
  const w = worldFor(t, { network: held.transport.pins.network });
  const calls = recordWalletCalls(w.delivery), bridge = installedBridge(w, held);
  const input = agreement(w);
  assert.equal((await bridge.anchor(input, TEST_FEE_LIMIT.feeCeilingOs)).code, 'outcome_unknown');
  const issued = row(w);
  assert.equal(issued.state, 'issued');
  const post = await serveDelivery(t, w), claim = await signedClaim(post, w);
  const claimed = await post('claim', claim);
  assert.equal(claimed.status, 200);
  assert.ok(claimed.body.request);
  const deliveryId = row(w).delivery_id;
  assert.equal(deliveryId, issued.delivery_id);
  const bytes = Buffer.from(claimed.body.request, 'base64');
  assert.deepEqual(bytes, Buffer.from(issued.request_bytes));
  assert.equal(bytes.toString(), canonicalize(calls[0].request.params[0]));
  const replay = await post('claim', claim);
  assert.deepEqual(replay.body, { delivery: { id: deliveryId, state: 'claimed' } });
  assert.equal(claimed.body.delivery.id, deliveryId);
  assert.equal((await bridge.resume(input)).code, 'authorization-required');
  assert.equal(row(w).delivery_id, deliveryId);
  assert.equal(calls.length, 1);
  assert.equal(count(w), 1);
});

async function signedDelivery(t) {
  const flow = await deliveryFlow(t);
  await serveSeller(t, flow.seller.answer);
  return flow;
}

test("the wallet-request seam records the delivery and returns outcome_unknown at once, and Agreement submission through the installed client resolves to the queued pending operation and its delivery id while every challenge and claim call is withheld", async t => {
  const { w, purchase } = await signedDelivery(t), bought = await purchase(JOB);
  const operation = await clientAction(() => bought.submit().catch(rethrowUnsignedSubmission));
  t.diagnostic(`CREATE delivery ${w.delivery.forOperation(operation.id)?.state} at ${operation.state.protocol.stage}`);
  assert.deepEqual([operation.status, operation.state.protocol.stage], ['agreement_pending', 'agreement-signing']);
  assert.equal(w.delivery.forOperation(operation.id).state, 'issued');
  assert.equal(count(w), 1);
});

test("after submission has resolved, the same delivery is claimed sequentially through the installed client, and a later explicit recheck reconciles it by readback with exactly one delivery", async t => {
  const { w, purchase } = await signedDelivery(t), bought = await purchase(JOB);
  await clientAction(() => bought.submit().catch(rethrowUnsignedSubmission));
  const claimed = await bought.claim(); assert.ok(claimed.body.request);
  await bought.recheck(); assert.equal(count(w), 1);
});

test("after a lost Agreement-submit response, with no process killed, /view readback with only the account session and the handoff token returns the same retained delivery id, and a resubmission records no second delivery", async t => {
  const w = worldFor(t); await w.send(); const post = await serveDelivery(t, w); const view = await post('view', { token: 'purchase' });
  assert.deepEqual(view.body.delivery, { id: row(w).delivery_id, state: 'issued', ...TEST_FEE_LIMIT, retirement: null, canProveUnused: false });
  await w.send(); assert.deepEqual((await post('view', { token: 'purchase' })).body.delivery, view.body.delivery); assert.equal(count(w), 1);
});

test("the challenge route issues an agreement-create-claim challenge binding account, purchase, wallet, terms hash, Agreement hash, current Start, delivery, request hash and expiry, and refuses another account, another purchase or a dead Start", async t => {
  const w = worldFor(t); await w.send(); const post = await serveDelivery(t, w), start = w.start();
  const answer = await post('challenge', { token: 'purchase', start: start.id }); assert.equal(answer.status, 200);
  for (const value of ['purpose: agreement-create-claim', 'account: acct-relay', 'operation: purchase', `address: ${w.wallet.address}`, 'terms-hash: terms', 'agreement-hash: agreement-hash', `start: ${start.id}`, `delivery: ${row(w).delivery_id}`, `request-hash: ${row(w).request_hash}`, `delivery-expires: ${row(w).claim_expires_at}`]) assert.ok(answer.body.message.includes(value), value);
  const newer = w.start(); assert.equal((await post('challenge', { token: 'purchase', start: start.id })).body.error, 'start_not_live');
  assert.equal((await post('challenge', { token: 'purchase', start: newer.id }, { id: 'foreign' })).status, 404);
});

test("a claim whose challenge names another delivery, request hash or Start, an expired challenge, a replayed challenge and the loser of two concurrent claims each fail before any bytes are handed out, and a challenge is consumed only together with the claim's CAS", async t => {
  const w = worldFor(t); await w.send(); const post = await serveDelivery(t, w), start = w.start();
  const body = await signedClaim(post, w, start);
  const stored = JSON.parse(w.db.prepare('SELECT binding FROM challenges WHERE id = ?').get(body.challengeId).binding);
  for (const key of ['delivery', 'request-hash', 'start']) {
    w.db.prepare('UPDATE challenges SET binding = ? WHERE id = ?').run(JSON.stringify({ ...stored, [key]: 'foreign' }), body.challengeId);
    assert.equal((await post('claim', body)).body.error, 'binding_mismatch');
    assert.equal(w.db.prepare('SELECT consumed_at FROM challenges WHERE id = ?').get(body.challengeId).consumed_at, null);
  }
  w.db.prepare('UPDATE challenges SET binding = ? WHERE id = ?').run(JSON.stringify(stored), body.challengeId);
  w.clock.at += 60000; assert.equal((await post('claim', body)).body.error, 'challenge_expired');
  const replayed = await signedClaim(post, w, start);
  w.challenges.verifyAndConsume({ challengeId: replayed.challengeId, purpose: PURPOSES.AGREEMENT_CREATE_CLAIM, expectedBinding: {}, signature: replayed.signature, consumedBy: 'purchase' });
  assert.equal((await post('claim', replayed)).body.error, 'challenge_replayed');
  const fresh = await signedClaim(post, w, start); assert.ok((await post('claim', fresh)).body.request);
  assert.equal((await post('claim', fresh)).body.request, undefined);
});

for (const key of ['agreement-hash', 'terms-hash']) {
  test(`a challenge with another ${key} leaves the challenge unused and the CREATE available for a matching claim`, async t => {
    const w = worldFor(t); await w.send();
    const post = await serveDelivery(t, w), start = w.start();
    const issue = w.challenges.issue;
    t.mock.method(w.challenges, 'issue', input => issue({ ...input, binding: { ...input.binding, [key]: 'foreign' } }), { times: 1 });
    const foreign = await signedClaim(post, w, start), before = row(w);
    assert.deepEqual(await post('claim', foreign), { status: 400, body: { error: 'binding_mismatch', message: 'binding_mismatch' } });
    assert.equal(w.db.prepare('SELECT consumed_at FROM challenges WHERE id = ?').get(foreign.challengeId).consumed_at, null);
    assert.equal(before.state, 'issued');
    assert.deepEqual(row(w), before);
    const claimed = await post('claim', await signedClaim(post, w, start));
    assert.equal(claimed.status, 200);
    assert.equal(claimed.body.request, Buffer.from(before.request_bytes).toString('base64'));
    assert.equal(row(w).state, 'claimed');
  });
}

test("an unclaimed delivery follows the purchase's newer live Start for the same account, wallet and terms, and a claimed delivery never moves to another Start", async t => {
  const w = worldFor(t); await w.send(); const start = w.start(); w.delivery.bindStart({ operationId: 'purchase', start });
  const next = w.start(); assert.equal(w.starts.get(start.id)?.id, start.id);
  assert.equal(w.delivery.bindStart({ operationId: 'purchase', start }), false);
  assert.equal(w.delivery.bindStart({ operationId: 'purchase', start: next }), true); claimDirect(w, next);
  const claimed = row(w); assert.equal(w.delivery.bindStart({ operationId: 'purchase', start: w.start() }), false);
  assert.equal(row(w).start_record_id, claimed.start_record_id);
});

test("a child process killed after the delivery commit and before any response restarts, /view with only the account session and the handoff token returns the retained delivery id, and the challenge and claim then succeed for that one delivery with no replacement delivery", async t => {
  const path = fileFor(t), before = worldFor(t, { path }); before.path = path;
  await killAt(t, before, 'delivery'); before.close();
  const w = worldFor(t, { path, seed: false, wallet: before.wallet });
  const post = await serveDelivery(t, w); const view = await post('view', { token: 'purchase' }); assert.equal(view.body.delivery.id, row(w).delivery_id);
  assert.ok((await post('claim', await signedClaim(post, w))).body.request); assert.equal(count(w), 1);
});

test("with the real app store and the installed public journal, a failure injected after challenge consumption and after the delivery CAS, and a process kill at each commit boundary, leave the consumption, the claimed state and the capability hashes all committed or all rolled back, also for two concurrent claims, and the claim makes no client-journal call", async t => {
  for (const point of ['consumed', 'claimed', 'capabilities', 'committed']) {
    const path = fileFor(t), w = worldFor(t, { path }); w.path = path; await w.send();
    const challenge = w.challenges.issue({ purpose: PURPOSES.AGREEMENT_CREATE_CLAIM, address: w.wallet.address, accountId: 'acct-relay', binding: {} });
    await killAt(t, w, point, { challengeId: challenge.challengeId, signature: w.wallet.signHex(challenge.message) });
    const committed = point === 'committed';
    w.close(); const restarted = worldFor(t, { path, seed: false, wallet: w.wallet });
    assert.equal(row(restarted).state, committed ? 'claimed' : 'issued'); assert.equal(Boolean(row(restarted).journal_capability_hash), committed);
    assert.equal(Boolean(restarted.db.prepare('SELECT consumed_at FROM challenges WHERE id = ?').get(challenge.challengeId).consumed_at), committed);
    assert.equal(restarted.db.prepare('SELECT count(*) AS n FROM relay_capabilities').get().n, committed ? 1 : 0);
  }
  const w = worldFor(t); await w.send(); const start = w.start();
  for (const point of ['consume', 'mint']) {
    const failure = new Error('injected claim failure');
    const challenge = w.challenges.issue({ purpose: PURPOSES.AGREEMENT_CREATE_CLAIM, address: w.wallet.address, accountId: 'acct-relay', binding: {} });
    const consume = () => {
      w.challenges.verifyAndConsume({ challengeId: challenge.challengeId, purpose: PURPOSES.AGREEMENT_CREATE_CLAIM, expectedBinding: {}, signature: w.wallet.signHex(challenge.message), consumedBy: 'purchase' });
      if (point === 'consume') throw failure;
    };
    assert.throws(() => claimDirect(w, start, consume, () => { throw failure; }), error => error === failure);
    assert.equal(row(w).state, 'issued'); assert.equal(row(w).journal_capability_hash, null);
    assert.equal(w.db.prepare('SELECT consumed_at FROM challenges WHERE id = ?').get(challenge.challengeId).consumed_at, null);
  }
});

test("after a server restart, a claimed delivery whose history proves no possible earlier broadcast gets one pass binding from a new live Start with its journal capability, effect authority holds again, a fresh relay capability is returned, and no request bytes, claim or change to the claim binding follow, a delivery with a retained browser-stage broadcast-started on its leased lane is refused signed_relay_recovery_unavailable whatever history it presents, also once its own withheld record is retained, and each pass event binds the retained hash and the canonical presented-history digest also when no dispatch intent exists", async t => {
  for (const leased of [false, true]) for (const history of [signedHistory, [...signedHistory, { seq: 2, kind: 'broadcast-started', stage: 'broadcast', passId: 'pass' }, { seq: 3, kind: 'broadcast-withheld', stage: 'broadcast', passId: 'pass' }]]) {
    const path = fileFor(t);
    const first = await claimedWorld(t, { path }); const answer = first.answer, wallet = first.w.wallet;
    const binding = row(first.w).start_record_id; first.w.close();
    const w = worldFor(t, { path, wallet, seed: false }), post = await serveDelivery(t, w);
    assert.equal(w.delivery.effectAuthority('purchase').reason, 'expired');
    if (!leased) {
      const passed = await post('pass', passBody(w, history), { journal: answer.journalCapability });
      assert.equal(passed.status, 200, JSON.stringify(passed.body)); assert.equal(passed.body.request, undefined); assert.equal(row(w).start_record_id, binding);
      const event = w.delivery.events(answer.delivery.id).at(-1);
      assert.equal(event.body.hash, SIGNED_HASH); assert.equal(event.body.withheldDigest, hashOf(canonicalize(history))); assert.deepEqual(w.delivery.effectAuthority('purchase'), { ok: true });
      assert.equal(w.relayAccess.admit({ presented: passed.body.relayAccess.capability, wallet: w.wallet.address, phase: 'rpc' }).live, true);
      continue;
    }
    // A browser stage exists only on a leased CREATE lane, which refuses recovery passes as readback-only.
    recordCreateSigning(w.db, 'purchase');
    w.delivery.appendEvent({ deliveryId: answer.delivery.id, kind: 'browser-stage', body: { stage: 'broadcast-started', hash: SIGNED_HASH } });
    const body = passBody(w, history), retained = w.delivery.events(answer.delivery.id).length;
    const refused = await post('pass', body, { journal: answer.journalCapability });
    assert.equal(refused.status, 409); assert.equal(refused.body.error, 'signed_relay_recovery_unavailable');
    assert.equal(w.delivery.events(answer.delivery.id).length, retained); assert.equal(w.delivery.effectAuthority('purchase').reason, 'expired');
    w.delivery.appendEvent({ deliveryId: answer.delivery.id, kind: 'browser-stage', body: { stage: 'broadcast-withheld', hash: SIGNED_HASH } });
    const withheld = await post('pass', body, { journal: answer.journalCapability });
    assert.equal(withheld.status, 409); assert.equal(withheld.body.error, 'signed_relay_recovery_unavailable');
    assert.equal(withheld.body.relayAccess, undefined);
    assert.equal(row(w).start_record_id, binding);
  }
});

const stageRecord = (stage, passId = 'p1', hash = SIGNED_HASH) => ({ stage, hash, passId });
const passState = (w, deliveryId) => ({ row: row(w), events: w.delivery.events(deliveryId), authority: w.delivery.effectAuthority('purchase'),
  relay: w.db.prepare('SELECT * FROM relay_capabilities ORDER BY rowid').all() });

test('a signed-only or wholly withheld presented history after a retained browser-stage broadcast-started or dispatch-started with no retained withheld record is refused signed_relay_recovery_unavailable, mints or revokes no relay capability and changes no delivery, event or authority state', async t => {
  const withheldHistory = [...signedHistory, { seq: 2, kind: 'broadcast-started', stage: 'broadcast', passId: 'pass' }, { seq: 3, kind: 'broadcast-withheld', stage: 'broadcast', passId: 'pass' }];
  for (const [stage, history] of [['broadcast-started', signedHistory], ['broadcast-started', withheldHistory], ['dispatch-started', signedHistory]]) {
    const { w, post, answer } = await claimedWorld(t);
    // A browser stage exists only on a leased CREATE lane, which refuses recovery passes as readback-only.
    recordCreateSigning(w.db, 'purchase');
    w.delivery.appendEvent({ deliveryId: answer.delivery.id, kind: 'browser-stage', body: stageRecord(stage) });
    const body = passBody(w, history), before = passState(w, answer.delivery.id);
    const refused = await post('pass', body, { journal: answer.journalCapability });
    assert.equal(refused.status, 409, stage); assert.equal(refused.body.error, 'signed_relay_recovery_unavailable'); assert.equal(refused.body.relayAccess, undefined);
    let minted = 0;
    assert.throws(() => w.delivery.appendPass({ operationId: 'purchase', start: w.starts.current('purchase'), hash: SIGNED_HASH, history, mintRelay: () => { minted += 1; } }),
      { code: 'signed_relay_recovery_unavailable' });
    assert.equal(minted, 0); assert.deepEqual(passState(w, answer.delivery.id), before);
  }
});

test('a retained browser-stage broadcast-started refuses the pass with signed_relay_recovery_unavailable, also once the server retains its own broadcast-withheld or dispatch-withheld record for that hash and attempt, and with a withheld record of another attempt, retained before the intent, naming no hash or following an unknown outcome, or a second intent', async t => {
  for (const stage of ['broadcast-withheld', 'dispatch-withheld']) {
    const { w, post, answer } = await claimedWorld(t), deliveryId = answer.delivery.id, body = passBody(w), options = { journal: answer.journalCapability };
    // A browser stage exists only on a leased CREATE lane, which refuses recovery passes as readback-only.
    recordCreateSigning(w.db, 'purchase');
    w.delivery.appendEvent({ deliveryId, kind: 'browser-stage', body: stageRecord('broadcast-started') });
    assert.equal((await post('pass', body, options)).body.error, 'signed_relay_recovery_unavailable');
    w.delivery.appendEvent({ deliveryId, kind: 'browser-stage', body: stageRecord(stage) });
    const refused = await post('pass', body, options);
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
    assert.equal(refused.body.error, 'signed_relay_recovery_unavailable');
    assert.equal(refused.body.relayAccess, undefined);
  }
  const started = stageRecord('broadcast-started'), withheld = stageRecord('broadcast-withheld');
  for (const records of [[started, stageRecord('broadcast-withheld', 'p2')], [withheld, started], [started, { stage: 'broadcast-withheld', passId: 'p1' }],
    [started, stageRecord('broadcast-unknown'), withheld], [started, started, withheld]]) {
    const { w, post, answer } = await claimedWorld(t);
    recordCreateSigning(w.db, 'purchase');
    for (const record of records) w.delivery.appendEvent({ deliveryId: answer.delivery.id, kind: 'browser-stage', body: record });
    const retained = w.delivery.events(answer.delivery.id).length;
    assert.equal((await post('pass', passBody(w), { journal: answer.journalCapability })).body.error, 'signed_relay_recovery_unavailable', JSON.stringify(records));
    assert.equal(w.delivery.events(answer.delivery.id).length, retained);
  }
});

test("a delivery whose events hold a browser-stage broadcast-accepted or whose presented history holds an earlier possible broadcast, including an unmatched intent followed by a different pass's withheld record, an unknown or unmatched confirmation, a malformed or other-hash history, a pass without the journal capability (a lost claim response), a dead, foreign or other-terms Start, a closed operation and a ninth pass are each refused with nothing appended", async t => {
  const { w, post, answer } = await claimedWorld(t); const body = passBody(w);
  assert.equal((await post('pass', body)).status, 404);
  const options = { journal: answer.journalCapability };
  assert.equal((await post('pass', { ...body, start: 'dead' }, options)).body.error, 'start_not_live');
  const recovery = w.starts.current('purchase');
  for (const patch of [{ accountId: 'another-account' }, { operationId: 'another-operation' }, { termsHash: 'another-terms' }, { wallet: createEphemeralWallet().address }, { expiresAt: w.clock.now() }]) {
    assert.throws(() => w.delivery.appendPass({ operationId: 'purchase', start: { ...recovery, ...patch }, hash: SIGNED_HASH, history: signedHistory }), { code: 'start_not_live' });
  }
  assert.throws(() => w.delivery.appendPass({ operationId: 'purchase', start: { ...recovery, recovery: false }, hash: SIGNED_HASH, history: signedHistory }), { code: 'start_not_recovery' });
  w.db.prepare("UPDATE operations SET status = 'cancelled'").run();
  assert.equal((await post('pass', body, options)).body.error, 'closed');
  w.db.prepare("UPDATE operations SET status = 'agreement_pending'").run();
  const unclaimed = worldFor(t); await unclaimed.send();
  assert.throws(() => unclaimed.delivery.appendPass({ operationId: 'purchase', start: unclaimed.start(), hash: SIGNED_HASH, history: signedHistory }), { code: 'not_claimed' });
  const histories = [[...signedHistory, { seq: 2, kind: 'broadcast-started', stage: 'broadcast', passId: 'old' }, { seq: 3, kind: 'broadcast-withheld', stage: 'broadcast', passId: 'other' }],
    [...signedHistory, { seq: 2, kind: 'confirm-started', stage: 'confirm', passId: 'old' }], [...signedHistory, { seq: 2, kind: 'confirm-acknowledged', stage: 'confirm', passId: 'old' }], [], Array(65).fill(signedHistory[0]), [{ ...signedHistory[0], hash: 'another' }]];
  for (const history of histories) assert.ok((await post('pass', { ...body, history }, { journal: answer.journalCapability })).status >= 400);
  for (let i = 0; i < 8; i++) assert.equal((await post('pass', body, { journal: answer.journalCapability })).status, 200);
  assert.equal((await post('pass', body, { journal: answer.journalCapability })).body.error, 'pass_limit');
  const eventCount = w.delivery.events(answer.delivery.id).length;
  // A browser-stage event exists only on a leased CREATE grant, which refuses passes with signed_relay_recovery_unavailable.
  recordCreateSigning(w.db, 'purchase');
  w.delivery.appendEvent({ deliveryId: answer.delivery.id, kind: 'browser-stage', body: { stage: 'broadcast-accepted' } });
  assert.equal((await post('pass', body, { journal: answer.journalCapability })).body.error, 'signed_relay_recovery_unavailable');
  assert.equal(w.delivery.events(answer.delivery.id).length, eventCount + 1);
});

test('the wallet-request seam records the delivery and returns outcome_unknown at once', async t => {
  const w = worldFor(t); let settled = false; const pending = w.send().then(answer => { settled = true; return answer; });
  assert.equal(count(w), 1); await Promise.resolve(); assert.equal(settled, true); assert.equal((await pending).error.code, 'outcome_unknown');
});

test('another buyer or job gets delivery_unbound and nothing is recorded', async t => {
  const w = worldFor(t), factory = w.delivery.walletFactoryFor('purchase');
  assert.equal(factory({}).getPublicAccount().address, w.wallet.address);
  assert.deepEqual(factory({}).getWriteProfile(), { profile: DEVNET_AGREEMENT_PROFILE, network: 'testnet', transactionKinds: [DEVNET_AGREEMENT_KIND] });
  for (const patch of [{ owner: createEphemeralWallet().claim }, { jobId: 'another-job' }]) assert.equal((await w.send({ ...w.request, ...patch })).error.code, 'delivery_unbound');
  assert.equal(count(w), 0); assert.throws(() => w.delivery.walletFactoryFor('unknown'), { code: 'delivery_unbound' });
});

test('two purchases with different buyers each get their own protocol object', t => {
  const w = worldFor(t), other = createEphemeralWallet(); seedPurchase(w.db, { operationId: 'other', wallet: other.address });
  const a = w.delivery.walletFactoryFor('purchase'), b = w.delivery.walletFactoryFor('other');
  assert.notEqual(installedProtocol(w, held, a), installedProtocol(w, held, b));
  assert.equal(a({}).getPublicAccount().address, w.wallet.address); assert.equal(b({}).getPublicAccount().address, other.address);
});

test('a wallet without getPublicAccount or getWriteProfile fails construction with wallet-required', t => {
  const w = worldFor(t), wallet = w.delivery.walletFactoryFor('purchase')({});
  for (const missing of ['getPublicAccount', 'getWriteProfile']) {
    const incomplete = { ...wallet }; delete incomplete[missing];
    assert.throws(() => installedProtocol(w, held, () => incomplete), error => error.code === 'wallet-required');
  }
});

test('the installed bridge refuses a different writer and accepts its own buyer', async t => {
  const w = worldFor(t, { network: held.transport.pins.network }), other = createEphemeralWallet();
  const calls = recordWalletCalls(w.delivery);
  const bridge = installedBridge(w, held);
  await assert.rejects(bridge.anchor({ ...agreement(w), writer: other.claim }), { code: 'wrong-writer' });
  assert.equal(count(w), 0);
  assert.equal(calls.length, 0);
  assert.equal((await bridge.anchor(agreement(w), TEST_FEE_LIMIT.feeCeilingOs)).code, 'outcome_unknown');
  assert.equal(calls.length, 1);
  assert.equal(count(w), 1);
});

async function signingWorld(t) {
  const w = worldFor(t, { network: held.transport.pins.network }), parts = serviceParts(w, held);
  const purchase = seedPlannedAgreement(w, held, { wallet: w.wallet, jobId: '1'.repeat(26), ...parts }), calls = recordWalletCalls(w.delivery);
  const protocol = composedProtocol(w, held, w.delivery.walletFactoryFor(purchase.id), held.journal, parts), entries = await held.journal.entries();
  assert.equal(protocol.available, true);
  const untouched = async () => {
    assert.deepEqual([calls, count(w)], [[], 0]);
    assert.deepEqual(await held.journal.entries(), entries);
  };
  return { w, purchase, protocol, untouched, sign: wallet => ({ agreementSignature: wallet.signHex(purchase.agreementMessage) }) };
}

test("a second buyer on one available protocol is refused with nothing saved and no wallet request, and the purchase's own buyer is then accepted", async t => {
  const { w, purchase, protocol, untouched, sign } = await signingWorld(t), other = createEphemeralWallet();
  const before = purchase.read(), renamed = structuredClone(before);
  renamed.terms.buyer.wallet = other.address;
  for (const operation of [renamed, before]) await assert.rejects(protocol.submitAgreement(operation, sign(other)), { code: 'bad_signature' });
  assert.deepEqual(purchase.read(), before);
  assert.deepEqual(purchase.history(), ['created']);
  await protocol.submitAgreement(before, sign(w.wallet));
  assert.deepEqual(purchase.read().state.protocol.signatures, { agreement: sign(w.wallet).agreementSignature });
  await untouched();
});

test('a signed Agreement whose seller cannot be reached is saved once and makes no wallet request, also on a later recheck', async t => {
  const { w, purchase, protocol, untouched, sign } = await signingWorld(t);
  await protocol.submitAgreement(purchase.read(), sign(w.wallet));
  await protocol.recheck(purchase.read());
  const { status, state: { protocol: { stage, walletAnchor, attempts } } } = purchase.read();
  assert.deepEqual([status, stage, walletAnchor], ['agreement_pending', 'agreement-signing', undefined]);
  assert.deepEqual(attempts.map(({ step, outcome, dispatched }) => [step, outcome, dispatched]), Array(2).fill(['agreement', 'indeterminate', false]));
  assert.equal(purchase.history().filter(type => type === 'protocol_agreement_signed').length, 1);
  await untouched();
});

test('a second buyer on one protocol object is refused by the client', async t => {
  const { w, purchase } = await signedDelivery(t), { protocol } = await purchase(JOB);
  const second = await purchase(SECOND_JOB, createEphemeralWallet());
  const result = await clientAction(() => protocol.submitAgreement(second.read(), second.signature).catch(rethrowUnsignedSubmission));
  t.diagnostic(`${second.read().status}, ${count(w)} deliveries, ${second.lastAttempt()?.reason}`);
  assert.deepEqual([result.status, result.state.protocol.stage], ['agreement_rejected', 'agreement-rejected']);
  assert.match(second.lastAttempt().reason, /wrong-writer/);
  assert.equal(count(w), 0);
});

test('a kill between the client handoff commit and the delivery commit leaves no delivery, reissues no handoff, and the purchase stays read-back-only', async t => {
  const path = fileFor(t), journalPath = join(path, '..', 'handoff.db');
  const before = worldFor(t, { path, network: held.transport.pins.network });
  const input = agreement(before), wallet = before.wallet;
  before.close();
  const child = fork(new URL('./fixtures/create-handoff-crash.mjs', import.meta.url),
    [JSON.stringify({ path, journalPath, wallet: wallet.address, input })],
    { stdio: ['ignore', 'ignore', 'pipe', 'ipc'], env: { ...process.env, TMPDIR: join(path, '..') } });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  const exited = once(child, 'exit');
  const barrier = await Promise.race([once(child, 'message').then(([message]) => message),
    exited.then(() => { throw new Error(stderr || 'child exited before handoff'); })]);
  assert.equal(barrier.requests, 0);
  child.kill('SIGKILL');
  assert.deepEqual(await exited, [null, 'SIGKILL']);

  const w = worldFor(t, { path, seed: false, wallet });
  const journal = openDurableWalletJournal({ path: journalPath, mode: 'open', expectedJournalId: barrier.journalId });
  t.after(() => journal.close());
  const issued = await journal.get(barrier.key);
  assert.equal(barrier.key, 'sr2/adapter/' + issued.planId);
  assert.deepEqual([issued.stage, issued.writer, issued.logicalAddress], ['handoff-issued', input.writer, input.logicalAddress]);
  const retained = await journal.entries();
  const writes = t.mock.method(journal, 'put');
  assert.equal(count(w), 0);
  const calls = recordWalletCalls(w.delivery);
  const bridge = installedBridge(w, held, 'purchase', journal);
  const protocol = composedProtocol(w, held, w.delivery.walletFactoryFor('purchase'), journal);
  // This protocol is unavailable, so its recheck shows only that it creates no delivery. It does not read the CREATE back.
  assert.equal(protocol.available, false);
  await clientAction(() => protocol.recheck(w.load())); assert.equal(w.delivery.forOperation('purchase'), null);
  for (const result of [await bridge.resume(input), await bridge.anchor(input)]) {
    assert.deepEqual([result.status, result.code, result.plan.planId], ['rejected', 'authorization-required', issued.planId]);
  }
  assert.deepEqual(calls, []);
  assert.deepEqual(await journal.entries(), retained);
  assert.equal(writes.mock.callCount(), 0);
  assert.equal(count(w), 0);
  const post = await serveDelivery(t, w);
  assert.equal((await post('challenge', { token: 'purchase', start: w.start().id })).body.error, 'delivery_missing');
  assert.equal(w.load().status, 'agreement_pending');
});

test('a claim whose answer is lost stays claimed, gets no second delivery and no bytes, and a pass without the journal capability is refused', async t => {
  const { w, post } = await claimedWorld(t); await w.send(); const repeated = await post('claim', { token: 'purchase', challengeId: 'lost', signature: 'lost', ...TEST_FEE_LIMIT });
  assert.deepEqual(Object.keys(repeated.body), ['delivery']); assert.equal(repeated.body.delivery.state, 'claimed'); assert.equal(count(w), 1);
  assert.equal((await post('pass', passBody(w))).status, 404);
});

test('a pass whose answer is lost grants no send and no claim, and a retry is bound by the retained pass history and the limit of eight', async t => {
  const { w, post, answer } = await claimedWorld(t); const body = passBody(w); const options = { journal: answer.journalCapability };
  const lost = await post('pass', body, options), retry = await post('pass', body, options);
  assert.equal(retry.status, 200); assert.equal(retry.body.request, undefined); assert.equal(retry.body.pass.seq, lost.body.pass.seq + 1);
  assert.throws(() => w.relayAccess.admit({ presented: lost.body.relayAccess.capability, wallet: w.wallet.address, phase: 'rpc' }), { code: 'relay_access_denied' });
  for (let i = 2; i < 8; i++) assert.equal((await post('pass', body, options)).status, 200);
  assert.equal((await post('pass', body, options)).body.error, 'pass_limit');
});

test('the server pass verdict equals deriveDispatchHistory for every presented history in the table', async t => {
  // Every history once behind `signed` alone and once behind the `signing-started` a wallet saves before it.
  const histories = [[], startedHistory, ...[signedHistory, openedHistory].flatMap(opening => {
    const behind = (...records) => [...opening, ...records.map((record, index) => ({ seq: opening.length + index + 1, ...record }))];
    return [opening, ...['dispatch', 'confirm', 'broadcast'].map(stage => behind({ kind: 'signed-held', stage, passId: 'held' })), behind({ kind: 'observed', passId: 'observation' }),
      ...['broadcast', 'dispatch', 'confirm'].flatMap(stage => ['withheld', 'unknown', 'acknowledged'].map(phase =>
        behind({ kind: `${stage}-started`, stage, passId: 'attempt' }, { kind: `${stage}-${phase}`, stage, passId: 'attempt' })))];
  })];
  let accepted = 0;
  for (const history of histories) {
    const w = worldFor(t);
    const verdict = deriveDispatchHistory(history), allowed = verdict.signed && verdict.neverDispatched && verdict.confirmation !== 'unknown';
    w.db.prepare('DELETE FROM agreement_create_events').run(); w.db.prepare('DELETE FROM agreement_create_deliveries').run();
    await w.send(); claimDirect(w); const body = passBody(w, history);
    const append = () => transaction(w.db, () => w.delivery.appendPass({ operationId: 'purchase', start: w.starts.current('purchase'), hash: body.hash, history, mintRelay: passMint(w) }));
    if (allowed) { assert.ok(append(), JSON.stringify(history)); accepted += 1; } else assert.throws(append, { code: 'readback_only' }, JSON.stringify(history));
  }
  // Each opening alone, with one of three held sends, or with one attempt that sent nothing or a confirmation that was answered.
  assert.deepEqual([histories.length, accepted], [30, 2 * (1 + 3 + 3 + 1)]);
});

test('a presented history that starts signing in an order no wallet writes is refused history_invalid and appends nothing', async t => {
  const { w, post, answer } = await claimedWorld(t);
  const body = passBody(w), options = { journal: answer.journalCapability }, before = w.delivery.events(answer.delivery.id);
  for (const history of MISORDERED_HISTORIES) {
    const refused = await post('pass', { ...body, history }, options);
    assert.deepEqual([refused.status, refused.body.error], [409, 'history_invalid'], JSON.stringify(history));
  }
  assert.deepEqual(w.delivery.events(answer.delivery.id), before);
});

test('a failed delivery insert propagates its cause and leaves no delivery', async t => {
  const w = worldFor(t); w.db.exec("CREATE TEMP TRIGGER fail_delivery BEFORE INSERT ON agreement_create_deliveries BEGIN SELECT RAISE(ABORT, 'delivery disk failure'); END");
  await assert.rejects(w.send(), /delivery disk failure/); assert.equal(count(w), 0);
});

test('effect gates run before state; a tp1 binding cause answers its own code and any other cause keeps profile_not_admitted', async t => {
  const w = worldFor(t), post = await serveDelivery(t, w);
  w.purchases.portalOperation = () => { throw new Error('state was read'); };
  for (const [patch, error, cause] of [[{ on: false }, 'sdk_purchases_off'], [{ on: true, cause: 'tp1_local_binding_changed' }, 'tp1_local_binding_changed'],
    [{ cause: 'binding_unreadable' }, 'profile_not_admitted', 'binding_unreadable'], [{ cause: null, stopped: true }, 'writes_stopped'],
    [{ stopped: false, held: true }, 'purchase_path_held'], [{ held: undefined }, 'purchase_path_held']]) {
    Object.assign(w.gateState, patch);
    const result = await post('challenge', { token: 'purchase', start: 'start' }); assert.equal(result.status, 409); assert.equal(result.body.error, error);
    if (cause) assert.equal(result.body.cause, cause);
  }
});

test('while the purchase path is held, a saved Agreement CREATE is not handed out by its routes or by the delivery itself, and stays unclaimed', async t => {
  const w = worldFor(t); await w.send(); const post = await serveDelivery(t, w), start = w.start();
  const signed = await signedClaim(post, w, start), saved = row(w);
  w.gateState.held = true;
  let effects = 0;
  const effect = () => { effects += 1; };
  for (const [route, body] of [['challenge', { token: 'purchase', start: start.id }], ['claim', signed], ['pass', { token: 'purchase', start: start.id, hash: SIGNED_HASH, history: [] }]]) {
    const answer = await post(route, body);
    assert.deepEqual([answer.status, answer.body], [409, { error: 'purchase_path_held', message: 'purchase_path_held' }], route);
  }
  assert.throws(() => w.delivery.claim({ operationId: 'purchase', start, consume: effect, mintRelay: effect }), { code: 'purchase_path_held' });
  assert.throws(() => w.delivery.appendPass({ operationId: 'purchase', start, hash: SIGNED_HASH, history: [], mintRelay: effect }), { code: 'purchase_path_held' });
  assert.deepEqual(w.delivery.effectAuthority('purchase'), { ok: false, reason: 'purchase_path_held' });
  assert.equal(effects, 0);
  assert.deepEqual(row(w), saved);
  assert.equal(saved.state, 'issued');
  w.gateState.held = false;
  assert.ok((await post('claim', signed)).body.request, 'only the hold refused it');
});

test('effect authority requires a claimed open purchase and its current unexpired Start', async t => {
  const w = worldFor(t); await w.send(); assert.deepEqual(w.delivery.effectAuthority('purchase'), { ok: false, reason: 'not_claimed' });
  const start = w.start(); claimDirect(w, start); assert.deepEqual(w.delivery.effectAuthority('purchase'), { ok: true });
  w.clock.at = start.expiresAt; assert.equal(w.delivery.effectAuthority('purchase').reason, 'expired'); w.clock.at -= HOUR;
  w.db.prepare("UPDATE operations SET status = 'cancelled'").run(); assert.equal(w.delivery.effectAuthority('purchase').reason, 'closed');
});


test('a Start expiry is clamped to the handoff before any claim can consume its challenge', async t => {
  const w = worldFor(t); await w.send(); const start = w.start();
  w.db.prepare('UPDATE operations SET handoff_expires_at = ?').run(new Date(w.clock.now() + 1000).toISOString());
  w.delivery.bindStart({ operationId: 'purchase', start });
  assert.equal(Number(row(w).claim_expires_at), w.clock.now() + 1000);
  w.clock.at += 1000; let consumed = false;
  const answer = w.delivery.claim({ operationId: 'purchase', start, consume: () => { consumed = true; }, mintRelay: relayMint(w) });
  assert.equal(answer.delivery.state, 'expired'); assert.equal(consumed, false);
});

test('a missing delivery stays absent on authenticated readback and refuses a claim challenge', async t => {
  const w = worldFor(t), post = await serveDelivery(t, w);
  assert.equal((await post('view', { token: 'purchase' })).body.delivery, null);
  assert.equal((await post('challenge', { token: 'purchase', start: w.start().id })).body.error, 'delivery_missing');
  assert.equal(count(w), 0);
});

test('a failed recovery capability mint rolls back the pass and preserves the earlier relay capability', async t => {
  const { w, answer } = await claimedWorld(t), body = passBody(w);
  const before = w.delivery.events(answer.delivery.id);
  w.relayAccess = { ...w.relayAccess, mint: () => { throw new Error('capability store failure'); } };
  const post = await serveDelivery(t, w);
  assert.equal((await post('pass', body, { journal: answer.journalCapability })).status, 500);
  assert.deepEqual(w.delivery.events(answer.delivery.id), before);
  assert.equal(w.relayAccess.admit({ presented: answer.relayAccess.capability, wallet: w.wallet.address, phase: 'rpc' }).live, true);
});

test('a failed Start rebind keeps the previous binding', async t => {
  const w = worldFor(t); await w.send(); const start = w.start(); w.delivery.bindStart({ operationId: 'purchase', start });
  const before = row(w);
  w.db.exec("CREATE TEMP TRIGGER fail_rebind BEFORE UPDATE ON agreement_create_deliveries BEGIN SELECT RAISE(ABORT, 'binding store failure'); END");
  assert.throws(() => w.delivery.bindStart({ operationId: 'purchase', start: w.start() }), /binding store failure/);
  assert.equal(row(w).start_record_id, before.start_record_id); assert.equal(row(w).claim_expires_at, before.claim_expires_at);
});

test('a recovery history whose kind or stage is not a string is refused history_invalid and appends nothing', async t => {
  const { w, post, answer } = await claimedWorld(t), body = passBody(w), options = { journal: answer.journalCapability };
  const before = w.delivery.events(answer.delivery.id).length;
  for (const record of [{ seq: 2, kind: ['dispatch-started'], stage: 'dispatch', passId: 'x' }, { seq: 2, kind: ['observed'], passId: 'x' },
    { seq: 2, kind: 'dispatch-started', stage: ['dispatch'], passId: 'x' }]) {
    const result = await post('pass', { ...body, history: [...signedHistory, record] }, options);
    assert.equal(result.status, 409); assert.equal(result.body.error, 'history_invalid');
  }
  assert.equal(w.delivery.events(answer.delivery.id).length, before);
});

test('the gate refuses any binding cause, reports the write stop before a binding cause, and a refused claim consumes nothing', async t => {
  const w = worldFor(t); await w.send(); const post = await serveDelivery(t, w), claim = await signedClaim(post, w);
  for (const [patch, error, cause] of [[{ cause: 'binding_unreadable' }, 'profile_not_admitted', 'binding_unreadable'], [{ cause: '' }, 'profile_not_admitted', 'binding_unreadable'],
    [{ cause: 'binding_unreadable', stopped: true }, 'writes_stopped'], [{ cause: 'tp1_local_binding_changed', stopped: true }, 'writes_stopped']]) {
    Object.assign(w.gateState, { cause: null, stopped: false }, patch);
    const result = await post('claim', claim);
    assert.equal(result.status, 409); assert.equal(result.body.error, error); assert.equal(result.body.cause, cause);
    assert.equal(result.body.request, undefined); assert.equal(row(w).state, 'issued');
    assert.equal(w.delivery.effectAuthority('purchase').reason, cause ? 'binding_unreadable' : 'writes_stopped');
  }
  Object.assign(w.gateState, { cause: null, stopped: false });
  const granted = await post('claim', claim); assert.equal(granted.status, 200); assert.ok(granted.body.request);
});

test('a number that JSON allows but canonical JSON cannot hold is refused invalid_request, not a server error', async t => {
  const w = worldFor(t); await w.send(); const post = await serveDelivery(t, w);
  for (const [action, raw] of [['challenge', '{"start":1e400,"token":"purchase"}'], ['pass', '{"hash":"x","history":[1e400],"start":"s","token":"purchase"}']]) {
    const result = await post(action, raw, { raw: true });
    assert.equal(result.status, 400); assert.equal(result.body.error, 'invalid_request');
  }
});

test('a server error is logged by the router without any capability or request bytes', async t => {
  const { w, answer } = await claimedWorld(t), body = passBody(w);
  const message = 'capability store failure';
  w.relayAccess = { ...w.relayAccess, mint: () => { throw new Error(message); } };
  const post = await serveDelivery(t, w);
  assert.equal((await post('pass', body, { journal: answer.journalCapability })).status, 500);
  const lines = w.logger.lines.filter(line => line.includes('agreement_create_error'));
  assert.deepEqual(lines.map(line => JSON.parse(line)), [{ level: 'error', event: 'agreement_create_error',
    fields: { code: 'server_error', path: '/portal/api/purchase/:id/agreement-create/pass' } }]);
  // The fixture uses the literal route segment "purchase" as both its id and token.
  for (const line of w.logger.lines) {
    const text = line.replace('/portal/api/purchase/:id/', '');
    for (const secret of [message, w.load().id, body.token, answer.journalCapability, answer.relayAccess.capability, answer.request]) assert.equal(text.includes(secret), false);
  }
});

test('the old offline-agreement broker purpose and statement stay beside the claim purpose', async t => {
  const w = worldFor(t);
  assert.equal(PURPOSES.OFFLINE_AGREEMENT_BROKER, 'offline-agreement-browser-session');
  assert.equal(PURPOSES.AGREEMENT_CREATE_CLAIM, 'agreement-create-claim');
  const issue = purpose => w.challenges.issue({ purpose, address: w.wallet.address, accountId: 'acct-relay', binding: { operation: 'purchase' } }).message;
  assert.match(issue(PURPOSES.OFFLINE_AGREEMENT_BROKER), /one exact SIMULATED Agreement CREATE in this operation\. This is not payment approval\./);
  assert.match(issue(PURPOSES.AGREEMENT_CREATE_CLAIM), /Claim this purchase's one Agreement record request/);
});

test('the delivery doc says an earlier file without unfinished purchases is set aside and one with an unfinished purchase is refused', () => {
  const doc = readFileSync(new URL('../docs/agreement-create-delivery.md', import.meta.url), 'utf8');
  assert.match(doc, /An earlier version's file without an unfinished purchase is set aside when no other process\s+has it open\./);
  assert.match(doc, /A file with an unfinished purchase is refused, and the message names those purchases:/);
  assert.match(doc, /Once every purchase is finished, start this version with the same\s+directory: it sets the older file aside\. While one cannot be finished, start this version\s+with a new data directory and a fresh database instead\./);
});

test('a saved unknown or unmatched confirmation refuses recovery without changing relay access', async t => {
  for (const stages of [[], ['started', 'acknowledged'], ['unknown'], ['started'], ['acknowledged'], ['started', 'unknown'], ['started', 'other']]) {
    const { w, post, answer } = await claimedWorld(t), deliveryId = answer.delivery.id;
    // A browser stage exists only on a leased CREATE lane, which refuses recovery passes as readback-only.
    if (stages.length) recordCreateSigning(w.db, 'purchase');
    for (const phase of stages) w.delivery.appendEvent({ deliveryId, kind: 'browser-stage',
      body: { hash: SIGNED_HASH, stage: phase === 'other' ? 'confirm-acknowledged' : `confirm-${phase}`, passId: phase === 'other' ? 'other' : 'approval' } });
    const body = passBody(w), before = passState(w, deliveryId);
    const response = await post('pass', body, { journal: answer.journalCapability });
    if (!stages.length) {
      assert.equal(response.status, 200); assert.ok(response.body.relayAccess);
    } else {
      assert.equal(response.status, 409); assert.equal(response.body.error, 'signed_relay_recovery_unavailable');
      assert.equal(response.body.relayAccess, undefined); assert.deepEqual(passState(w, deliveryId), before);
    }
  }
});

test('a pass or retirement event without a hash leaves an unleased CREATE grant unsigned, a hashed pass marks it signed, and other hashed events or browser stages make it unknown', async t => {
  for (const [kind, body, expected] of [
    ['pass', { startRecordId: 's', expiresAt: 1, hash: null }, 'unsigned'],
    ['pass', { startRecordId: 's', expiresAt: 1, hash: SIGNED_HASH }, 'signed'],
    ['retirement', { state: 'pending', hash: null }, 'unsigned'],
    ['retirement', { state: 'pending', hash: SIGNED_HASH }, 'unknown'],
    ['browser-stage', { stage: 'broadcast-started', hash: SIGNED_HASH }, 'unknown'],
  ]) {
    const { w, answer } = await claimedWorld(t);
    w.db.prepare('INSERT INTO agreement_create_events (delivery_id, seq, kind, body, created_at) VALUES (?, 1, ?, ?, ?)')
      .run(answer.delivery.id, kind, canonicalize(body), new Date(w.clock.now()).toISOString());
    assert.equal(relayRecord(w.db, 'purchase', 'create').lane, expected, `${kind} ${canonicalize(body)}`);
  }
});

test('after app retirement the installed wallet bridge refuses wallet-fenced for a later CREATE on the same wallet, with the client journal unchanged, and the service without Listing eligibility refuses before that fence', async t => {
  const w = worldFor(t, { network: held.transport.pins.network, jobId: '0'.repeat(26) }), { journal } = held;
  const { pins, transportBinding } = held.transport;
  const { token, capability, planned, wallet } = await seedNeverSigned(w, { chainIdentity: pins.chainIdentity, network: pins.network });
  // The handoff double queues the app request. The test writes the unresolved writer's journal record itself; the
  // next test gets that record from the client's own handoff.
  const scope = canonicalize([new URL(pins.endpoint).origin, pins.chainIdentity, transportBinding.bindingId]);
  const writer = w.request.owner, logicalAddress = w.request.logicalAddress;
  const planId = hashOf(canonicalize([scope, writer, logicalAddress]));
  await journal.put('sr2/adapter/' + planId, { scope, planId, writer, logicalAddress, nonce: planned, stage: 'prepared' });
  await checkRetiredWriter(t, w, { token, capability, planned, wallet });
});

test('app retirement after an issued client handoff leaves the same buyer fenced at the wallet bridge on a new job', async t => {
  const w = worldFor(t, { network: held.transport.pins.network, jobId: '1'.repeat(26) });
  const result = await installedBridge(w, held).anchor(agreement(w), TEST_FEE_LIMIT.feeCeilingOs);
  assert.deepEqual([result.status, result.code], ['indeterminate', 'outcome_unknown']);
  const issued = await held.journal.get('sr2/adapter/' + result.plan.planId);
  assert.equal(issued.stage, 'handoff-issued');
  const post = await serveDelivery(t, w);
  const claim = await post('claim', await signedClaim(post, w));
  assert.equal(claim.status, 200);
  assert.equal(claim.body.delivery.id, row(w).delivery_id);
  await checkRetiredWriter(t, w, { token: 'purchase', capability: claim.body.journalCapability,
    planned: issued.nonce, wallet: w.wallet.address });
});

async function checkRetiredWriter(t, w, { token, capability, wallet }) {
  const { journal } = held;
  const recorder = createPurchaseEvidenceRecorder({ admission: { binding: {}, currentLocal: () => null }, journal });
  const origin = await mountEvidence(t, { ...w, journal, recorder,
    readPurchase: (id, value) => ({ ...w.purchases.portalOperation(id, value), kind: 'purchase' }),
    readRequestProof: async () => spentProof(w.db) });
  const before = await journal.entries();
  const response = await fetch(origin + '/portal/api/purchase/purchase/agreement-create/retire', { method: 'POST',
    headers: { 'x-dacs-create-journal': capability }, body: canonicalize({ token, hash: null, history: [] }) });
  assert.deepEqual(await response.json(), { retirement: { state: 'retired' } });
  assert.deepEqual(await journal.entries(), before);
  seedPurchase(w.db, { operationId: 'second', wallet });
  const terms = { ...w.load().terms, protocol: { jobId: 'second-job' } };
  w.db.prepare("UPDATE operations SET status = 'agreement_pending', terms = ?, job_id = ?, state = ? WHERE id = 'second'")
    .run(JSON.stringify(terms), terms.protocol.jobId, JSON.stringify(w.load().state));
  const calls = recordWalletCalls(w.delivery);
  const protocol = composedProtocol(w, held, w.delivery.walletFactoryFor('second'));
  const bridge = installedBridge(w, held, 'second');
  try {
    await assert.rejects(clientAction(() => protocol.submitAgreement(w.load('second'))), { code: 'dacs_protocol_unavailable' });
    await assert.rejects(bridge.anchor({ ...agreement(w), logicalAddress: 'dacs3:agreement:second-job',
      artifact: { artifactType: 'Agreement', jobId: 'second-job' } }), error => {
      if (error.cause?.code === 'profile_not_admitted') throw error;
      return error.code === 'wallet-fenced';
    });
    assert.deepEqual(calls, []);
    assert.equal(w.delivery.forOperation('second'), null);
  } finally { assert.deepEqual(await journal.entries(), before); }
}

async function checkFencedOrder(t, { w, journal, calls, broadcasts }, first, second, before) {
  const hex = t.mock.method(w.wallet, 'signHex'), bytes = t.mock.method(w.wallet, 'signBytes');
  const signatures = () => [hex.mock.callCount(), bytes.mock.callCount()];
  assert.deepEqual(before.map(([, plan]) => [plan.logicalAddress, plan.stage]), [[`dacs3:agreement:${JOB}`, 'handoff-issued']]);
  try {
    const result = await clientAction(() => second.submit());
    assert.deepEqual([result.status, result.state.protocol.stage, result.state.protocol.walletAnchor], ['agreement_pending', 'agreement-signing', null]);
    assert.match(second.lastAttempt().reason, /wallet-fenced/);
    assert.deepEqual(second.history('protocol_wallet_anchor_not_issued').map(event => event.reason), ['wallet-fenced']);
    assert.deepEqual(signatures(), [0, 0]);
    assert.deepEqual(calls.map(call => call.id), [first.id]);
    assert.equal(w.delivery.forOperation(second.id), null);
    assert.equal(count(w), 1);
    assert.equal(broadcasts(), 0);
  } finally {
    assert.deepEqual(await journal.entries(), before);
    t.diagnostic(`Second CREATE left the journal unchanged, ${second.lastAttempt()?.reason}`);
  }
  return signatures;
}

test('a later CREATE on the same wallet after app retirement still refuses wallet-fenced with the client journal unchanged', async t => {
  const flow = await signedDelivery(t), { w, journal, purchase } = flow;
  // Both Agreements are signed before the first CREATE takes the wallet.
  const first = await purchase(JOB), second = await purchase(SECOND_JOB);
  await first.submit();
  const { token } = first, { body: { journalCapability: capability } } = await first.claim();
  const recorder = createPurchaseEvidenceRecorder({ admission: { binding: {}, currentLocal: () => null }, journal });
  const origin = await mountEvidence(t, { ...w, journal, recorder, now: w.clock.now,
    readPurchase: (id, value) => ({ ...w.purchases.portalOperation(id, value), kind: 'purchase' }),
    readRequestProof: async id => spentProof(w.db, id) });
  const before = await journal.entries();
  const response = await fetch(origin + `/portal/api/purchase/${first.id}/agreement-create/retire`, { method: 'POST',
    headers: { 'x-dacs-create-journal': capability }, body: canonicalize({ token, hash: null, history: [] }) });
  assert.deepEqual(await response.json(), { retirement: { state: 'retired' } });
  assert.deepEqual(await journal.entries(), before);
  await checkFencedOrder(t, flow, first, second, before);
});

// Keep the seller, buyer and node across boots. Reopen the host, including the operation store, wallet journal and client.
async function orderHost(t) {
  const clock = testClock(Math.ceil(Date.now() / 1000) * 1000), node = createStorageNode(clock);
  const dir = mkdtempSync(join(tmpdir(), 'two-orders-')), wallet = createEphemeralWallet();
  const path = join(dir, 'app.db'), journalPath = join(dir, 'journal.db'), addressReads = [];
  let host;
  t.after(async () => { await host?.close(); rmSync(dir, { recursive: true, force: true }); });
  const source = await openHeldTransport({ clock, feeCeilingOs: '1'.padEnd(30, '0'), readNode(url, call) {
    if (url.pathname.startsWith('/storage-program/')) {
      addressReads.push(url.pathname);
      return Response.json({ success: false }, { status: 404 });
    }
    if (call.message === 'getStorageProgramsByOwner') return { result: 200, response: [] };
    return node.readNode(url, call) ?? bridgeReads(url, call);
  } });
  t.after(() => source.close());
  const seller = createAnsweringSeller({ held: source, clock, node });
  const { refused } = await serveSeller(t, seller.answer);
  const { network, endpoint: rpcUrl } = source.transport.pins, requests = [];
  const broadcasts = () => source.nodeRequests.filter(({ body }) => body?.includes('"broadcastTx"')).length;

  async function boot(expectedJournalId) {
    const journal = openDurableWalletJournal({ path: journalPath, mode: expectedJournalId ? 'open' : 'create', expectedJournalId });
    const w = deliveryWorld({ path, seed: false, wallet, clock, network }), { db, ops, delivery } = w;
    const rows = createRecoveryRows({ db, now: clock.now });
    w.gates.deliveryIdFor = id => rows.get(id).delivery_id;
    w.gates.followStart = rows.followStart;
    w.purchases.portalOperation = ops.getByHandoff;
    const calls = recordWalletCalls(delivery), parts = serviceParts(w, source, SELLER_ENDPOINT);
    requests.push(calls);
    const closing = [];
    async function close() {
      for (const stop of closing.splice(0)) await stop();
      w.close();
      journal.close();
    }
    const { admission } = testCreateAdmission({ ...w, now: clock.now });
    const post = await serveDelivery({ after: stop => closing.push(stop) }, { ...w, signedAdmission: admission });
    const recorder = createPurchaseEvidenceRecorder({ admission: { binding: {}, currentLocal: () => null }, journal });
    const check = createFetchedRequestCheck({ delivery, journalOf: () => journal, recorderOf: () => recorder, stopped: () => false, now: clock.now,
      openSource: async () => ({ pins: source.transport.pins, close() {}, async readRpc(route, { params: [call] }) {
        assert.equal(route, '/');
        assert.equal(call.message, 'getStorageProof');
        return { result: 200, response: { asOfBlock: 12, proofs: call.data.storageAddresses.map(storageAddress => ({ storageAddress, record: null })) } };
      } }) });
    function order(id, signature) {
      const read = () => ops.get('acct-relay', id);
      const protocol = createProtocolPurchases({ db, ops, admission: source.admission, now: clock.now, feeCeilingOs: PAID_WRITE_FEE_CEILING_OS,
        coordinates: createCoordinateStore({ db }), store: createSqlitePurchaseStore(), ...parts, onAgreementCreateClaimed: delivery.onAgreementCreateClaimed,
        dacsProtocol: { sellerTransport: parts.sellerTransport, walletAgreement: { rpcUrl, network, journal, sourceCapability: source.transport,
          walletFactory: delivery.walletFactoryFor(id), readAgreementDelivery: delivery.releaseRecord, signer: null } } });
      assert.equal(protocol.available, true);
      const ask = work => {
        assertSellerRedirected();
        return delivery.askClient({ operationId: id, journal, ask: work, readBack: read });
      };
      return { id, read, lastAttempt: () => read().state.protocol.attempts.at(-1),
        history: type => ops.history(id).filter(event => event.type === type).map(event => event.data),
        submit: () => ask(() => protocol.submitAgreement(read(), signature)),
        recheck: () => ask(() => protocol.recheck(read())),
        release: () => protocol.retireUnsentAgreementPlan(read()) };
    }
    async function purchase(jobId) {
      const seeded = await seedDelegatedPurchase(w, source, seller, { wallet, jobId, endpoint: SELLER_ENDPOINT, ...parts });
      rows.create({ operationId: seeded.id, accountId: seeded.read().accountId, wallet: wallet.address, accounts: w.accounts,
        currentBindingDigest: () => hashOf(canonicalize(source.admission.binding)) });
      return { ...order(seeded.id, { agreementSignature: wallet.signHex(seeded.agreementMessage) }), token: seeded.token };
    }
    async function claimFirst(first) {
      const start = w.starts.issue(first.read(), wallet.address);
      const claim = await post('claim', await signedClaim(post, w, start, first), first);
      assert.equal(claim.status, 200);
      assert.equal(claim.body.delivery.state, 'claimed');
    }
    async function retire(first) {
      assert.equal(await check.retireFetched(first.id, true), true);
      assert.equal(first.read().status, 'cancelled');
      const record = delivery.releaseRecord({ operationId: first.id, accountId: first.read().accountId });
      assert.equal(record.delivery.signer, 'closed-unused');
      return record.delivery.mark;
    }
    return { w, journal, calls, broadcasts, close, purchase, order, claimFirst, retire };
  }
  host = await boot();
  return { host, refused, addressReads, requests: () => requests.flat(),
    async restart() {
      const { journalId } = host.journal;
      await host.close();
      host = await boot(journalId);
      return host;
    } };
}

for (const restart of [false, true]) test('the fenced second order gets one CREATE on recheck after the first closes unused' + (restart ? ' across host restart' : ''), async t => {
  const flow = await orderHost(t), { host } = flow;
  const first = await host.purchase(JOB), second = await host.purchase(SECOND_JOB);
  await first.submit();
  await host.claimFirst(first);
  const before = await host.journal.entries();
  // While the first request is live, the client cannot retire it automatically on the second submission.
  const signatures = await checkFencedOrder(t, host, first, second, before);
  const mark = await host.retire(first);
  assert.deepEqual(await host.journal.entries(), before);
  const current = restart ? await flow.restart() : host;
  const owner = restart ? current.order(first.id) : first, waiting = restart ? current.order(second.id) : second;
  assert.deepEqual(await current.journal.entries(), before);
  assert.match(waiting.lastAttempt().reason, /wallet-fenced/);
  assert.equal(current.w.delivery.forOperation(waiting.id), null);
  assert.deepEqual(signatures(), [0, 0]);
  flow.addressReads.length = 0;
  assert.equal((await owner.release()).retired, true);
  assert.ok(flow.addressReads.includes('/storage-program/' + mark.nativeAddress));
  assert.equal((await current.journal.get('sr2/adapter/' + mark.planId)).stage, 'denied-unsigned');
  assert.deepEqual(owner.history('protocol_wallet_anchor_not_issued').map(event => event.hostDeliveryId), [mark.deliveryId]);
  assert.deepEqual(flow.requests().map(call => call.id), [first.id]);
  assert.equal(current.w.delivery.forOperation(waiting.id), null);
  await waiting.recheck();
  const issued = current.w.delivery.forOperation(waiting.id);
  assert.equal(issued?.state, 'issued', waiting.lastAttempt().reason);
  assert.notEqual(issued.requestHash, mark.requestHash);
  assert.deepEqual([waiting.read().status, waiting.read().state.protocol.stage], ['agreement_pending', 'agreement-signing']);
  const claims = waiting.history('protocol_wallet_anchor_claimed');
  assert.deepEqual(claims.map(claim => [claim.requestHash, claim.nonce]), [[issued.requestHash, mark.nonce]]);
  assert.equal(waiting.history('protocol_agreement_signed').length, 1);
  assert.deepEqual(signatures(), [0, 0]);
  assert.deepEqual(flow.requests().map(({ id, request }) => [id, request.method]), [[first.id, 'sendTransaction'], [second.id, 'sendTransaction']]);
  assert.equal(count(current.w), 2);
  assert.equal(current.broadcasts(), 0);
  assert.deepEqual(flow.refused, []);
});

test("effect authority for a held purchase is refused recovery_held", async t => {
  const { w } = await claimedWorld(t);
  w.gates.recoveryHeld = id => id === 'purchase';
  assert.deepEqual(w.delivery.effectAuthority('purchase'), { ok: false, reason: 'recovery_held' });
  w.gateState.stopped = true;
  assert.equal(w.delivery.effectAuthority('purchase').reason, 'writes_stopped');
});

test("the delivery record takes the reserved delivery id, and a purchase with no row cannot record a delivery", async t => {
  const { recoveryWorld, signingPurchase } = await import('./helpers/switch-on-world.mjs');
  const world = await recoveryWorld(t), { args, send } = await signingPurchase(world);
  await assert.rejects(send(), { code: 'recovery_row_missing' });
  assert.equal(count(world.h.app), 0);
  const { deliveryId, startId } = world.reserve(args);
  assert.equal((await send()).error.code, 'outcome_unknown');
  assert.equal(row(world.h.app).delivery_id, deliveryId);
  const { ops, switchOn } = world.h.app.services;
  const operation = ops.getByHandoff(args.operationId, args.token);
  const start = switchOn.starts.issue(operation, world.wallet);
  assert.equal(start.id, startId);
  assert.ok(switchOn.delivery.bindStart({ operationId: operation.id, start }));
  assert.equal(row(world.h.app).start_record_id, startId);
  const next = switchOn.starts.issue(operation, world.wallet);
  assert.ok(switchOn.delivery.bindStart({ operationId: operation.id, start: next }));
  assert.notEqual(next.id, startId);
  assert.equal(world.h.app.db.prepare('SELECT start_id FROM purchase_session_recovery').get().start_id, next.id);
});

test("binding a Start moves the row's Start id with the delivery in one transaction; with the row missing or not active, the public challenge route answers `start_not_live` and both the delivery row and the recovery row are unchanged; any other error from the row update is rethrown", async t => {
  const { createRecoveryRows } = await import('../src/sdk/purchase-recovery.mjs');
  const w = deliveryWorld(), { db, gates, delivery } = w;
  t.after(w.close);
  const rows = createRecoveryRows({ db, now: w.clock.now });
  gates.followStart = rows.followStart;
  await w.send();
  db.prepare("INSERT INTO purchase_session_recovery VALUES ('purchase', 'acct-relay', ?, 'link-challenge', 'binding', ?, 'first', 'active', 1, 'created', 'updated')")
    .run(w.wallet.address, row(w).delivery_id);
  const post = await serveDelivery(t, w), start = w.start();
  assert.equal((await post('challenge', { token: 'purchase', start: start.id })).status, 200);
  assert.deepEqual([row(w).start_record_id, rows.get('purchase').start_id, rows.get('purchase').revision], [start.id, start.id, 2]);
  const failure = new Error('row update failed');
  gates.followStart = () => { throw failure; };
  assert.throws(() => delivery.bindStart({ operationId: 'purchase', start: w.start() }), error => error === failure);
  assert.equal(row(w).start_record_id, start.id);
  gates.followStart = rows.followStart;
  rows.markTerminal('purchase');
  for (const state of ['terminal', 'missing']) {
    if (state === 'missing') db.exec('DELETE FROM purchase_session_recovery');
    const before = [row(w), rows.get('purchase')];
    assert.equal((await post('challenge', { token: 'purchase', start: w.start().id })).body.error, 'start_not_live');
    assert.deepEqual([row(w), rows.get('purchase')], before);
  }
});

test('delivery.retire called directly with a started history and the whole proof stays pending-retirement', async t => {
  const w = worldFor(t);
  const { lane, deliveryId } = await seedNeverSigned(w);
  const result = w.delivery.retire({ operationId: 'purchase', hash: null, history: startedHistory, lane,
    proof: spentProof(w.db) });
  assert.deepEqual(result, { state: 'pending-retirement' });
  const events = w.delivery.events(deliveryId);
  assert.equal(events.length, 1);
  assert.deepEqual([events[0].kind, events[0].body.state, events[0].body.hash, events[0].body.historyDigest],
    ['retirement', 'pending', null, hashOf(canonicalize(startedHistory))]);
});
