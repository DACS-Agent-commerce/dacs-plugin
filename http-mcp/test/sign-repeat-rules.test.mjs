// What a repeated Agreement sign step and a re-check may answer from the saved request, and what they leave to the purchase client.
// The purchase client is the installed one, with its own service, journal and store.
import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

const { nextPurchase } = await import('./helpers/sign-repeat-matrix.mjs');
const { readsClaimedCreate } = await import('./helpers/switch-on-world.mjs');
const { installedStart } = await import('./helpers/installed-start-world.mjs');
const { createAgreementCreateDelivery, CLOSED_PURCHASE_STATUSES } = await import('../src/portal/agreement-create-delivery.mjs');
const { createSignedLaneReader } = await import('../src/wallet/signed-relay-admission.mjs');
const { payableParts, seedDelegatedPurchase } = await import('./helpers/answering-seller.mjs');
const { serviceParts } = await import('./helpers/create-delivery-world.mjs');
const { SELLER_ENDPOINT } = await import('./helpers/seller-connection.mjs');

const OPEN_GATES = { purchasesOn: () => true, bindingCause: () => null, stopped: () => false, pathHeld: () => false };
const SUSPENSION = { id: '5d1f0f5e-0000-4000-8000-000000000001', cause: 'writes_stopped', path: '/dacs/v1/agreements/proposals', at: '2026-01-01T00:00:00.000Z' };

/** The world after a click on Start whose signed step was taken: the request is saved and waits for the wallet. */
async function waiting(t) {
  const w = await installedStart(t);
  await w.clickStart();
  assert.deepEqual([w.purchase.status(), w.saved().map(({ state }) => state), w.submits.length], ['agreement_pending', ['issued'], 1]);
  return w;
}
const run = (w, sql, ...values) => assert.equal(w.db.prepare(sql).run(...values).changes, 1, sql);
/** Writes members of the purchase's saved protocol progress. */
function patch(w, members) {
  const { state } = w.purchase.read();
  run(w, 'UPDATE operations SET state = ? WHERE id = ?', JSON.stringify({ ...state, protocol: { ...state.protocol, ...members } }), w.purchase.id);
}
const sign = (w, body = {}, as) => w.post('intent/sign', { intent: w.record()?.id, ...body }, as);
/** Everything the purchase, its history, its delivery and its pause have on record. */
const onRecord = w => ['operations', 'operation_events', 'agreement_create_deliveries', 'agreement_create_events', 'stop_suspensions'].map(table => w.db.prepare(`SELECT * FROM ${table}`).all());
const asked = w => [w.submits.length, w.rechecks.length];

test('a saved request waits for its wallet only while the purchase, its claim and the request agree', async t => {
  const w = await waiting(t), { db, purchase, clock } = w, { id } = purchase, [row] = w.saved(), start = w.record().id;
  const reader = (gates = {}) => createAgreementCreateDelivery({ db, starts: w.starts, signedLane: createSignedLaneReader({ db }), now: clock.now, gates: { ...OPEN_GATES, ...gates } }).awaitsFetch(id);
  const operation = (column, value) => () => run(w, `UPDATE operations SET ${column} = ? WHERE id = ?`, value, id);
  const delivery = values => () => { for (const [column, value] of Object.entries(values)) run(w, `UPDATE agreement_create_deliveries SET ${column} = ? WHERE operation_id = ?`, value, id); };
  const protocol = members => () => patch(w, members);
  const CLAIM = "operation_id = ? AND type = 'protocol_wallet_anchor_claimed'", claim = db.prepare(`SELECT * FROM operation_events WHERE ${CLAIM}`).get(id);
  const past = new Date(clock.now()).toISOString(), later = String(clock.now() + 60_000);
  const { terms } = purchase.read(), otherWallet = JSON.stringify({ ...terms, buyer: { ...terms.buyer, wallet: w.seller.wallet.address } });
  const refused = {
    ...Object.fromEntries([...CLOSED_PURCHASE_STATUSES, 'awaiting_approval'].map(status => [`the purchase is ${status}`, operation('status', status)])),
    'the time to approve is over': operation('expires_at', past),
    'the approval link is over': operation('handoff_expires_at', past),
    'the approval was withdrawn': operation('withdrawn_at', past),
    'the purchase is at another step': protocol({ stage: 'agreement' }),
    'no Agreement signature is saved': protocol({ signatures: null }),
    'the client saved no claim mark': protocol({ walletAnchorClaimed: false }),
    'the CREATE was read back': protocol({ walletAnchorReceipt: { nativeAddress: 'TEST' } }),
    'the seller steps are paused': protocol({ sellerSuspension: SUSPENSION }),
    'the seller session ended': protocol({ bootstrapEnd: { reason: 'TEST' } }),
    'the saved purchase cannot be read': operation('state', '{'),
    'the request was fetched': delivery({ state: 'claimed' }),
    'no request is saved': () => { db.exec('DROP TRIGGER agreement_create_deliveries_no_delete'); run(w, 'DELETE FROM agreement_create_deliveries WHERE operation_id = ?', id); },
    'the request is of another purchase': delivery({ operation_id: w.second.id }),
    'the request is of another account': delivery({ account_id: 'acct_other' }),
    'the request is for another wallet': operation('terms', otherWallet),
    'the request is for other terms': delivery({ terms_hash: '0'.repeat(64) }),
    'the request bytes are not the hashed ones': delivery({ request_bytes: Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(row.request_bytes)), jobId: 'TEST-other' })) }),
    'the request bytes cannot be read': delivery({ request_bytes: Buffer.from('{') }),
    'the client has no claim on record': () => run(w, `DELETE FROM operation_events WHERE ${CLAIM}`, id),
    'the client has two claims on record': () => run(w, 'INSERT INTO operation_events (operation_id, seq, at, type, data) VALUES (?, ?, ?, ?, ?)', id, 9999, claim.at, claim.type, claim.data),
    'the client claimed another request': () => run(w, `UPDATE operation_events SET data = ? WHERE ${CLAIM}`, JSON.stringify({ ...JSON.parse(claim.data), requestHash: '0'.repeat(64) }), id),
  };
  const undo = change => { db.exec('SAVEPOINT change'); try { change(); return reader(); } finally { db.exec('ROLLBACK TO change'); db.exec('RELEASE change'); } };
  assert.equal(reader(), true);
  assert.equal(undo(delivery({ start_record_id: start, claim_expires_at: later })), true, 'the open Start holds the request');
  assert.equal(undo(delivery({ start_record_id: 'TEST-another-start', claim_expires_at: later })), true, 'another Start holds the request');
  assert.equal(undo(delivery({ start_record_id: start, claim_expires_at: String(clock.now()) })), true, 'the Start that holds it is over');
  assert.deepEqual(Object.entries(refused).filter(([, change]) => undo(change) !== false).map(([name]) => name), []);
  const closedGates = { 'purchases are off': { purchasesOn: () => false }, 'writes are stopped': { stopped: () => true }, 'a binding cause': { bindingCause: () => 'TEST' },
    'the purchase path is held': { pathHeld: () => true }, 'the purchase is held for readback': { recoveryHeld: () => true }, 'a hold that cannot be read': { recoveryHeld() { throw new Error('TEST'); } } };
  assert.deepEqual(Object.entries(closedGates).filter(([, gates]) => reader(gates) !== false).map(([name]) => name), []);
  assert.equal(reader(), true, 'every change was undone');
});

for (const status of ['agreement_rejected', 'cancelled', 'expired']) test(`a purchase that is ${status} is not shown as going on by either step`, async t => {
  const w = await waiting(t);
  w.ops.transition(w.purchase.id, 'agreement_pending', status);
  const answer = await sign(w), view = await w.recheck();
  assert.deepEqual([answer.http, answer.error, answer.message], [409, 'intent_refused', 'This purchase has ended. Open the saved purchase to see where it stands.']);
  assert.deepEqual([view.http, view.status, w.purchase.status()], [200, status, status]);
  assert.deepEqual([asked(w), w.sent()], [[1, 1], [0, 0]], 'the client decides the re-check');
});

async function mismatched(t, step) {
  const w = await waiting(t);
  run(w, 'UPDATE agreement_create_deliveries SET terms_hash = ? WHERE operation_id = ?', '0'.repeat(64), w.purchase.id);
  assert.deepEqual([asked(w), w.attempt()], [[1, 0], 'agreement-anchor: outcome_unknown']);
  const answer = await step(w);
  // A conflicting delivery blocks signing before submission. A re-check still reads the client.
  assert.deepEqual(asked(w), step === sign ? [1, 0] : [1, 1]);
  return { w, answer };
}

async function startFreshPurchase(w, jobId) {
  const seeded = await seedDelegatedPurchase(w.opened.world, w.held, w.seller, {
    wallet: w.buyer, jobId, accountId: w.purchase.read().accountId,
    protocolTerms: payableParts(w.held).terms, ...serviceParts(w.opened.world, w.held, SELLER_ENDPOINT),
  });
  assert.equal(w.ops.get(w.purchase.read().accountId, seeded.id).terms.listing.listingId, w.purchase.read().terms.listing.listingId);
  const askedBefore = w.requests;
  const refused = await w.opened.service.agreementSubmit({
    operationId: seeded.id, token: seeded.token, agreementSignature: w.buyer.signHex(seeded.agreementMessage),
  }).then(() => w.ops.get(w.purchase.read().accountId, seeded.id).state.protocol.attempts.at(-1).reason, ({ code }) => code);
  if (w.requests > askedBefore) return 'nothing';
  return { 'agreement-anchor: wallet anchor: wallet-fenced: another unresolved wallet handoff owns the nonce lane': 'create', unresolved_payment: 'payment' }[refused] ?? refused;
}

for (const [name, step] of [['sign step', sign], ['re-check', w => w.recheck()]]) test(`a ${name} keeps a mismatched request on hold`, async t => {
  const { w, answer } = await mismatched(t, step);
  const pending = readsClaimedCreate(w.opened.protocol);
  assert.deepEqual([w.purchase.status(), w.requests, w.sent()], [pending ? 'agreement_pending' : 'agreement_rejected', 1, [0, 0]]);
  if (pending) {
    assert.equal(w.attempt(), step === sign ? 'agreement-anchor: outcome_unknown' : 'agreement-anchor: authorization-required');
    assert.deepEqual([answer.http, answer.error ?? answer.status], step === sign ? [409, 'intent_refused'] : [200, 'agreement_pending']);
    if (step === sign) assert.equal(answer.message, 'The Agreement signature status is unknown. This purchase stays on hold. Check the saved purchase. Do not sign again.');
    assert.equal((await w.fetchRequest()).error, 'claim_conflict');
    assert.equal(await nextPurchase(w), 'create');

    // While the saved request is not the purchase's own, its record ends nothing and frees nothing. The whole record does.
    const matching = w => run(w, 'UPDATE agreement_create_deliveries SET terms_hash = ? WHERE operation_id = ?', w.purchase.read().termsHash, w.purchase.id);
    const { w: cancelling } = await mismatched(t, step);
    const heldRecord = onRecord(cancelling), held = await cancelling.post('decline', { page: 'agreement' });
    assert.deepEqual([held.http, held.status, held.ended?.state, held.walletRelease, cancelling.ended, onRecord(cancelling)], [200, 'agreement_pending', 'record-unreadable', undefined, [], heldRecord]);
    matching(cancelling);
    const cancelled = await cancelling.post('decline', { page: 'agreement' });
    assert.deepEqual([cancelled.http, cancelled.status, cancelled.ended?.state, cancelled.walletRelease],
      [200, 'cancelled', 'ended', { state: 'free', purchaseId: cancelling.purchase.id }]);
    assert.deepEqual([cancelling.purchase.status(), cancelling.purchase.history('cancelled').length, cancelling.ended, cancelling.sent()],
      ['cancelled', 1, ['agreement'], [0, 0]]);
    const cancelledRecord = onRecord(cancelling);
    const secondCancel = await cancelling.post('decline', { page: 'agreement' });
    assert.deepEqual([secondCancel.http, secondCancel.status, onRecord(cancelling)], [200, 'cancelled', cancelledRecord]);
    assert.equal(cancelling.second.read().terms.listing.listingId, cancelling.purchase.read().terms.listing.listingId);
    assert.deepEqual([await nextPurchase(cancelling), cancelling.requests], ['nothing', 2]);

    const { w: lapsing } = await mismatched(t, step);
    const lapsedAt = Date.parse(lapsing.purchase.read().expiresAt);
    run(lapsing, 'UPDATE operations SET handoff_expires_at = ? WHERE id = ?', new Date(lapsedAt + 3600_000).toISOString(), lapsing.purchase.id);
    lapsing.clock.at = lapsedAt;
    const lapsed = await lapsing.post('view');
    assert.deepEqual([lapsed.http, lapsed.status, lapsed.evidence?.outcomeUnknown, lapsed.walletRelease, lapsing.ended, lapsing.sent()], [200, 'agreement_pending', true, undefined, [], [0, 0]]);
    assert.equal(await startFreshPurchase(lapsing, '5'.repeat(26)), 'create');

    const { w: expiring } = await mismatched(t, step);
    matching(expiring);
    const over = Date.parse(expiring.purchase.read().expiresAt), later = new Date(over + 3600_000).toISOString();
    run(expiring, 'UPDATE operations SET handoff_expires_at = ? WHERE id = ?', later, expiring.purchase.id);
    expiring.clock.at = over;
    const expired = await expiring.post('view');
    assert.deepEqual([expired.http, expired.status, expired.ended?.state, expired.walletRelease],
      [200, 'expired', 'ended', { state: 'free', purchaseId: expiring.purchase.id }]);
    assert.deepEqual([expiring.purchase.status(), expiring.purchase.history('expired').length, expiring.ended, expiring.sent()],
      ['expired', 1, ['expired'], [0, 0]]);
    const expiredRecord = onRecord(expiring);
    const secondView = await expiring.post('view');
    assert.deepEqual([secondView.http, secondView.status, onRecord(expiring)], [200, 'expired', expiredRecord]);
    assert.deepEqual([await startFreshPurchase(expiring, '3'.repeat(26)), expiring.requests], ['nothing', 2]);

    const { w: fetched } = await mismatched(t, step);
    run(fetched, "UPDATE agreement_create_deliveries SET state = 'claimed' WHERE operation_id = ?", fetched.purchase.id);
    const keptCancel = await fetched.post('decline', { page: 'agreement' });
    assert.deepEqual([keptCancel.http, keptCancel.status, keptCancel.walletRelease, fetched.ended, fetched.sent()],
      [200, 'agreement_pending', undefined, [], [0, 0]]);
    const fetchedOver = Date.parse(fetched.purchase.read().expiresAt), fetchedLater = new Date(fetchedOver + 3600_000).toISOString();
    run(fetched, 'UPDATE operations SET handoff_expires_at = ? WHERE id = ?', fetchedLater, fetched.purchase.id);
    fetched.clock.at = fetchedOver;
    const keptView = await fetched.post('view');
    assert.deepEqual([keptView.http, keptView.status, keptView.evidence?.outcomeUnknown, keptView.walletRelease, fetched.purchase.status(), fetched.ended, fetched.sent()],
      [200, 'agreement_pending', true, undefined, 'expired', [], [0, 0]]);
    assert.equal(await startFreshPurchase(fetched, '4'.repeat(26)), 'create');
  }
});

test('the claim checks the saved terms again after its challenge', async t => {
  const w = await waiting(t);
  const challenge = await w.post('agreement-create/challenge', { start: w.record().id });
  assert.equal(challenge.http, 200);
  run(w, 'UPDATE agreement_create_deliveries SET terms_hash = ? WHERE operation_id = ?', '0'.repeat(64), w.purchase.id);
  const answer = await w.post('agreement-create/claim', { challengeId: challenge.challengeId,
    signature: w.buyer.signHex(challenge.message), feeCeilingOs: challenge.delivery.feeCeilingOs });
  assert.deepEqual([answer.http, answer.error, answer.request, w.saved()[0].state, w.sent()], [409, 'claim_conflict', undefined, 'issued', [0, 0]]);
});

test('a sign step and a re-check asked many times sign, save and send nothing', async t => {
  const w = await waiting(t), before = onRecord(w), reads = w.node.reads.length, record = w.record();
  for (let turn = 0; turn < 3; turn += 1) for (const step of [sign, () => w.recheck()]) {
    const view = await step(w);
    assert.deepEqual([view.http, view.status, view.delivery?.state], [200, 'agreement_pending', 'issued']);
  }
  await Promise.all([sign(w), w.recheck(), sign(w), w.recheck()]);
  assert.deepEqual(onRecord(w), before, 'nothing was written');
  assert.deepEqual([asked(w), w.requests, w.agreements.length, w.node.reads.length], [[1, 0], 1, 1, reads]);
  assert.equal(w.record().id, record.id);
});

test('a repeated sign step answers like the first one', async t => {
  const w = await waiting(t), { http, ...repeated } = await sign(w);
  assert.deepEqual(w.signAnswers, [{ status: http, json: repeated }]);
});

test('a stop file and a saved pause refuse both steps', async t => {
  const w = await waiting(t), purchase = w.db.prepare('SELECT * FROM operations').all();
  w.stopFile.create();
  for (const [what, step] of [['sign', () => sign(w)], ['re-check', () => w.recheck()], ['clicked re-check', () => w.recheck({ resume: true })]]) {
    assert.deepEqual([(await step()).error, w.paused()], ['writes_stopped', true], what);
  }
  w.stopFile.remove();
  for (const [what, step] of [['sign', () => sign(w)], ['re-check', () => w.recheck()]]) assert.deepEqual([(await step()).error, w.paused()], ['writes_suspended', true], what);
  assert.deepEqual([asked(w), w.db.prepare('SELECT * FROM operations').all()], [[1, 0], purchase]);
});

test('a re-check that only reads leaves the pause, and a clicked Start lifts it', async t => {
  const w = await waiting(t);
  w.stopFile.create();
  assert.deepEqual([(await sign(w)).error, w.paused()], ['writes_stopped', true]);
  w.stopFile.remove();
  const view = await w.recheck({ resume: true });
  assert.deepEqual([view.http, view.status, view.delivery?.state, w.paused()], [200, 'agreement_pending', 'issued', true], 'a read leaves the pause');
  await w.clickStart();
  assert.deepEqual([w.purchase.status(), w.paused(), asked(w), w.saved().length], ['agreement_pending', false, [1, 0], 1]);
});

test('a seller-side suspension keeps its own answers', async t => {
  const w = await waiting(t);
  patch(w, { sellerSuspension: SUSPENSION });
  assert.equal((await w.post('intent/start', { address: w.buyer.address, buyerClick: true })).error, 'seller_suspended');
  assert.deepEqual([(await w.recheck({ resume: true })).error, asked(w)], ['invalid_request', [1, 0]], 'the click names the suspension it lifts');
  const view = await w.recheck();
  assert.deepEqual([view.http, view.status, asked(w), w.paused()], [200, 'agreement_pending', [1, 1], true], 'the client answers the re-check');
  assert.equal(w.purchase.read().state.protocol.sellerSuspension.id, SUSPENSION.id);
  assert.equal((await sign(w)).error, 'writes_suspended');
});

test('a sign step during a seller-side suspension is refused as a Start is, and the client is not asked', async t => {
  const w = await waiting(t);
  patch(w, { sellerSuspension: SUSPENSION });
  const before = [w.agreements.length, w.sellerRequests.length, w.saved().length, w.requests, w.sent()];
  const start = await w.post('intent/start', { address: w.buyer.address, buyerClick: true }), step = await sign(w);
  assert.deepEqual([step.http, step.error, step.message, asked(w)], [start.http, 'seller_suspended', start.message, [1, 0]]);
  const after = [w.agreements.length, w.sellerRequests.length, w.saved().length, w.requests, w.sent()];
  assert.deepEqual([before, after], [[1, 4, 1, 1, [0, 0]], [1, 4, 1, 1, [0, 0]]]);
  assert.equal(w.purchase.status(), 'agreement_pending');
  assert.equal((await w.fetchRequest()).error, 'seller_suspended');
  assert.equal(await nextPurchase(w), 'create');
});

test('a seller-side suspension saved while the client is asked gets its own answer, and no wallet is asked', async t => {
  const w = await installedStart(t);
  w.node.fail = { message: 'getAddressNonce', after: 1 };
  await assert.rejects(w.clickStart(), { outcomeUnknown: true });
  w.node.fail = null;
  // The suspension is on record when the call to the client is over.
  const { askClient } = w.delivery;
  w.delivery.askClient = async args => { const asked = await askClient(args); patch(w, { sellerSuspension: SUSPENSION }); return asked; };
  const before = [w.agreements.length, w.saved().length, w.requests, w.sent()], answer = await sign(w);
  assert.deepEqual([asked(w), [w.agreements.length, w.saved().length, w.requests, w.sent()]], [[2, 0], before], 'the client was asked once more');
  assert.deepEqual([answer.http, answer.error, w.purchase.status()], [409, 'seller_suspended', 'agreement_pending']);
  w.delivery.releaseRecord = () => ({ complete: false });
  const page = await w.post('view');
  assert.equal(page.evidence.outcomeUnknown, true);
  assert.equal(page.canDecline, undefined);
  assert.equal(answer.message, 'The seller steps of this purchase are paused. Open the saved purchase and use “Re-check DACS steps” there, or “No, end this purchase” if no wallet fetched the request and the button is available. Do not sign again.');
});

test('a seller-side suspension saved before signing is refused before the wallet is asked', async t => {
  const w = await installedStart(t);
  patch(w, { sellerSuspension: SUSPENSION });
  const before = [w.agreements.length, w.sellerRequests.length, w.saved().length, w.requests, w.sent()];
  await assert.rejects(w.clickStart(), { code: 'seller_suspended' });
  assert.deepEqual([w.agreements.length, w.sellerRequests.length, w.saved().length, w.requests, w.sent()], before);
  assert.deepEqual(before, [0, 0, 0, 0, [0, 0]]);
});

test('a signed Agreement with no saved request is left to the client', async t => {
  const w = await installedStart(t);
  w.node.fail = { message: 'getAddressNonce', after: 1 };
  await assert.rejects(w.clickStart(), { outcomeUnknown: true });
  w.node.fail = null;
  assert.deepEqual([w.purchase.status(), Boolean(w.purchase.read().state.protocol.signatures), w.saved(), asked(w)], ['agreement_pending', true, [], [1, 0]]);
  const answer = await sign(w);
  assert.deepEqual([answer.http, answer.status, answer.delivery, asked(w), w.requests], [200, 'agreement_pending', null, [2, 0], 0]);
  const view = await w.recheck();
  assert.deepEqual([view.http, view.status, view.delivery?.state], [200, 'agreement_pending', 'issued'], 'the client saves the first request');
  assert.deepEqual([asked(w), w.requests, w.saved().length, w.agreements.length, w.sent()], [[2, 1], 1, 1, 1, [0, 0]]);
});

test('a wrong or foreign token and an older Start get their refusals', async t => {
  const w = await waiting(t), older = w.record().id, before = onRecord(w);
  for (const token of ['TEST-wrong', w.second.token]) for (const answer of [await sign(w, {}, { token }), await w.post('protocol/recheck', {}, { token })]) {
    assert.deepEqual([answer.http, answer.error, answer.delivery], [404, 'not_found', undefined]);
  }
  assert.deepEqual([(await sign(w, { agreementSignature: `0x${'0'.repeat(128)}` })).message], ['the purchase already holds this signature. Start again to go on from the saved steps.']);
  assert.equal((await w.post('intent/start', { address: w.buyer.address, buyerClick: true })).http, 200);
  assert.notEqual(w.record().id, older);
  for (const intent of [older, 'TEST-unknown']) {
    const answer = await sign(w, { intent });
    assert.deepEqual([answer.http, answer.error, answer.message], [409, 'intent_refused', 'this purchase start is unknown or was replaced. Start again to go on from the saved steps.']);
  }
  assert.deepEqual([onRecord(w), asked(w)], [before, [1, 0]]);
});

test('a request that the open Start or an older one holds is answered from the saved purchase', async t => {
  const w = await waiting(t), challenge = await w.post('agreement-create/challenge', { start: w.record().id });
  assert.equal(challenge.http, 200);
  const bound = w.saved();
  assert.equal(bound[0].start_record_id, w.record().id);
  assert.deepEqual([(await sign(w)).delivery?.state, (await w.recheck()).delivery?.state, asked(w), w.saved()], ['issued', 'issued', [1, 0], bound]);
  assert.equal((await w.post('intent/start', { address: w.buyer.address, buyerClick: true })).start.resume.kind, 'signed');
  assert.deepEqual([(await sign(w)).delivery?.state, (await w.recheck()).delivery?.state, asked(w), w.saved()], ['issued', 'issued', [1, 0], bound]);
  assert.equal((await w.fetchRequest()).delivery.state, 'claimed');
});
