import assert from 'node:assert/strict';
import {test} from 'node:test';
import {doubles} from '../helpers/purchase-doubles.mjs';
import {canonicalize, logicalToStorageProgramName} from '@kynesyslabs/dacs';
import {setStage} from './purchase-world.mjs';
import {createReconciliation, HOUR, withSettlementHistory, world} from './reconcile-fixture.mjs';

const {PURCHASE_SERVICE_MEMBERS} = await import('../../src/purchase-store.mjs');

test('only the reviewed purchase service can read an issued payment after a day', async t => {
  const w = await world(t), id = await w.buy('issued'), hash = await w.pay(id);
  assert.deepEqual([...PURCHASE_SERVICE_MEMBERS, 'acknowledgePaidOrders'].sort(), Object.keys(w.service).sort());
  const request = {operationId: id, token: w.readers.token(id)}, sent = {...w.transport};
  w.clock.offset += 25 * HOUR;
  const {change} = doubles;
  t.after(() => { doubles.change = change; });
  doubles.change = (name, made) => name === 'createPurchaseService' ? {...made, anotherAction() {}} : made;
  await w.start();
  await w.land(id, hash);
  const current = w.readers.operation(id), {anotherAction, ...reviewed} = w.service;
  assert.equal(typeof anotherAction, 'function');
  const end = w.store.db.prepare('UPDATE operations SET handoff_expires_at = ? WHERE id = ?');
  const original = w.store.db.prepare('SELECT handoff_expires_at AS expiry FROM operations WHERE id = ?').get(id).expiry;
  end.run(new Date(w.clock.now() - 1).toISOString(), id);
  assert.equal(w.useRetainedPayment(current, reviewed), false);
  end.run(original, id);
  await assert.rejects(w.service.protocolRecheck(request), {code: 'not_found'});
  assert.equal(w.readers.operation(id).status, 'broadcast_reported');
  doubles.change = change;
  await w.start();
  await w.service.protocolRecheck(request);
  assert.equal(w.readers.operation(id).status, 'settled_verified');
  assert.deepEqual(w.transport, sent);
});

const {createPaymentReads, paymentReadsFrom, paymentRecheckFrom, requireJournalReady} = await import('../../src/runtime.mjs');
const {approvalsOf, paidRequest} = await import('./approval-archive-child.mjs');
const {addBinding, addIntent, keptRequest, markIssued} = await import('../../src/approval-records.mjs');

async function saveIssue(w, id) {
  const {approval1, approval2} = approvalsOf(id), slot = {purchaseId: id, slot: '2:payment'};
  const change = step => w.locked(owner => w.journal.updateApprovals(owner, step));
  await change(section => {
    const first = addBinding(section, {purchaseId: id, approval: 1, binding: approval1});
    const both = addBinding(first, {purchaseId: id, approval: 2, binding: approval2});
    return addIntent(both, {...slot, kept: keptRequest(paidRequest(id, 'payment'))});
  });
  await change(section => markIssued(section, slot));
}

// The retained lane checks the complete receipt and the handoff's commitment witness.
function saveReceipt(w, id) {
  const {terms, state: {protocol: {stage, agreement, commitment}}} = w.readers.operation(id);
  const observedAt = w.clock.now(), logicalAddress = agreement.ref.anchor.locator, writer = w.wallet.address;
  const proof = {proofVersion: '1', chainIdentity: terms.domain.chainIdentity, writer, operation: 'create',
    signedTransactionHash: agreement.signedProjection.hash, finalityProofHash: 'a'.repeat(64),
    nativeRead: {programName: logicalToStorageProgramName(logicalAddress), valueHash: agreement.hash, observedAt}};
  const anchorReceipt = {...agreement.anchorReceipt, receiptVersion: '1', substrate: 'demos', finalityProfile: 'demos-bft-confirmed-native-read',
    state: 'finalized', observationDisposition: 'established', logicalAddress, contentHash: agreement.hash, writer, observedAt,
    transactionRef: {...agreement.anchorReceipt.transactionRef, kind: 'demos-storage-program'}, nonce: String(agreement.signedProjection.content.nonce),
    blockRef: {id: 'b'.repeat(64), height: '1199', timestamp: observedAt},
    evidence: {kind: 'demos-bft-write-proof-v1', value: Buffer.from(canonicalize(proof)).toString('base64url')}};
  setStage(w, id, stage, {agreement: {...agreement, anchorReceipt}, commitment: {...commitment, verifiedAt: new Date(observedAt).toISOString()}});
}

function recheck(w, id) {
  const {journal, accountId, readers, ledger, useRetainedPayment} = w;
  const service = {protocolRecheck: paymentRecheckFrom({readers, accountId, useRetainedPayment, paymentService: () => w.service, deliveryService: assert.fail})};
  const reconciliation = createReconciliation({journal, ledger, lane: w.lanes, readers: w.ports, settlementEvidence: w.evidence, service,
    tokenOf: readers.token, clock: w.clock, paymentReads: createPaymentReads(new AbortController().signal)});
  return w.locked(owner => reconciliation.recheckPayments(owner, id));
}

test('an unpaid order keeps its original approval and handoff deadlines', async t => {
  const w = await world(t), id = await w.buy('unpaid'), token = w.readers.token(id);
  const request = {operationId: id, token}, sent = {...w.transport}, signatures = w.counts.signatures, offset = w.clock.offset;
  for (const days of [1, 7, 31]) {
    w.clock.offset = offset + (days * 24 + 1) * HOUR;
    await w.start();
    assert.equal(w.useRetainedPayment(w.readers.operation(id), w.service), false);
    await assert.rejects(w.service.issueApprovalChallenge({...request, address: w.wallet.address}), {code: 'not_found'});
    await assert.rejects(w.service.prepareHandoff(request), {code: 'not_found'});
    await recheck(w, id);
    assert.deepEqual([w.transport, w.counts.signatures, w.store.coordinates.get(id)], [sent, signatures, null]);
  }
});

test('a reported hash alone leaves an old payment held until the signed transfer matches', async t => {
  const w = await world(t), id = await w.buy('reported'), hash = await w.pay(id);
  await saveIssue(w, id);
  const charge = w.charged(id, 'payment'), sent = {...w.transport};
  w.clock.offset += 40 * 24 * HOUR;
  await w.start();
  await w.land(id, hash);
  const {observation} = w.native.state.transfers.get(hash);
  delete observation.sourceDisposition;
  await recheck(w);
  await w.run();
  assert.equal(w.gate(id), 'payment-readback-unavailable');
  assert.deepEqual([w.charged(id, 'payment'), w.entry(id).payment, w.record(id, 'payment').settlements, w.transport], [charge, 'issued', [], sent]);
  observation.sourceDisposition = 'included';
  await recheck(w);
  assert.equal(w.readers.operation(id).status, 'broadcast_reported');
  await w.run();
  assert.deepEqual([w.charged(id, 'payment'), w.entry(id).payment, w.record(id, 'payment').settlements.length, w.transport], [charge, 'done', 1, sent]);
});

for (const [days, reported] of [[7, true], [30, true], [90, false]]) {
  test(`an issued payment is read after ${days} days with its saved link expired`, async t => {
    const w = await world(t), id = await w.buy('issued');
    saveReceipt(w, id);
    const hash = await w.pay(id, {reported}) ?? 'c'.repeat(64);
    await saveIssue(w, id);
    if (days === 7) w.ops().transition(id, 'broadcast_reported', 'payment_uncertain', {event: 'setup'});
    const token = w.readers.token(id), charge = w.charged(id, 'payment'), sent = {...w.transport}, signatures = w.counts.signatures;
    const claims = () => w.readers.history(id).filter(row => ['approved', 'payment_handoff', 'protocol_native_wallet_guard_issued'].includes(row.type));
    const issued = claims(), saved = w.store.coordinates.get(id);
    if (days === 7) w.store.db.prepare('UPDATE operations SET handoff_expires_at = ? WHERE id = ?').run(new Date(w.clock.now() + 7 * 24 * HOUR).toISOString(), id);
    const expiry = () => w.store.db.prepare('SELECT handoff_expires_at FROM operations WHERE id = ?').get(id).handoff_expires_at;
    const original = expiry(), retained = [];
    w.native.chain.observeRetainedTransfer = async request => {
      retained.push(request);
      return w.native.state.transfers.has(hash) ? w.native.chain.observePassiveTransfer(hash) : {status: 'unavailable'};
    };
    w.clock.offset += (days * 24 + 1) * HOUR;
    await w.start();
    assert.equal(w.service.portalOperation(id, token).id, id);
    assert.equal(w.service.portalEvidence(id, token).actionable, false);
    await assert.rejects(w.service.prepareHandoff({operationId: id, token}), {code: 'not_found'});
    const issuedPayment = w.readers.operation(id);
    assert.equal(w.useRetainedPayment(issuedPayment, w.service), true);
    assert.equal(w.useRetainedPayment(issuedPayment, {...w.service, anotherAction() {}}), false);
    assert.equal(w.useRetainedPayment({...issuedPayment, status: 'settled_verified'}, w.service), false);
    assert.equal(w.useRetainedPayment({...issuedPayment, status: 'payment_handoff', state: {protocol: {nativePaymentLaneIssued: false}}}, w.service), false);
    await recheck(w);
    await w.run();
    assert.deepEqual([w.charged(id, 'payment'), w.entry(id).payment, w.record(id, 'payment').released], [charge, 'issued', false]);
    assert.equal(w.gate(id), 'payment-readback-unavailable');
    await w.land(id, hash);
    await recheck(w, id);
    assert.equal(w.readers.operation(id).status, 'settled_verified');
    if (!reported) assert.deepEqual(retained[0], {from: saved.from, payload: saved.payload});
    await w.run();
    await w.run();
    assert.equal(w.entry(id).payment, 'done');
    assert.equal(w.record(id, 'payment').settlements.length, 1);
    assert.equal(w.service.portalOperation(id, token).id, id);
    assert.equal(w.service.portalEvidence(id, token).actionable, false);
    await assert.rejects(w.service.prepareHandoff({operationId: id, token}), {code: 'not_found'});
    assert.deepEqual([claims(), w.transport, w.counts.signatures, expiry()], [issued, sent, signatures, original]);
  });
}

test('the retained transfer reader uses the pinned wallet source and the current read limits', async () => {
  const {TP1_APPROVED_IDENTITY_RECORD: {chainIdentity, network}} = await import('@kynesyslabs/dacs/wire');
  const endpoint = 'https://rpc.example.invalid', calls = [], request = {from: 'buyer', payload: {}};
  const source = {getTransaction: assert.fail, observeTransfer: assert.fail, observePurchaseTransfer: assert.fail,
    observeRetainedTransfer(...args) { calls.push(args); return {status: 'unavailable'}; }};
  let closing = false, simulated = false;
  const reads = paymentReadsFrom({sourceCapability: {pins: {endpoint, network, chainIdentity}, chainReader: () => source},
    chain: {rpcOrigin: endpoint, pinnedIdentity: chainIdentity}, passiveChain: {observePassiveTransfer: assert.fail},
    isClosing: () => closing, isSimulated: () => simulated});
  const options = {signal: new AbortController().signal};
  assert.deepEqual(await reads.observeRetainedTransfer(request, options), {status: 'unavailable'});
  simulated = true;
  await assert.rejects(reads.observeRetainedTransfer(request, options), {code: 'network_identity_mismatch'});
  closing = true;
  await assert.rejects(reads.observeRetainedTransfer(request, options), {code: 'purchase_composition_closed'});
  assert.deepEqual(calls, [[request, options], [request, options]]);
});

test('the account reader requires a reviewed service and a canonical link end reached on either clock', async t => {
  const w = await world(t), id = await w.buy('age');
  await w.pay(id);
  const operation = w.readers.operation(id), end = w.store.db.prepare('UPDATE operations SET handoff_expires_at = ? WHERE id = ?');
  const use = service => w.useRetainedPayment(operation, service);
  const past = new Date(w.clock.now() - HOUR).toISOString();
  for (const invalid of ['unknown', past.replace('Z', '+00:00')]) {
    end.run(invalid, id);
    assert.equal(use(w.service), false);
  }
  const future = w.clock.now() + HOUR;
  end.run(new Date(future).toISOString(), id);
  assert.equal(use(w.service), false);
  t.mock.method(Date, 'now', () => future);
  assert.equal(use(w.service), true);
  for (const candidate of [null, undefined, 0, '']) assert.equal(use(candidate), false);
});

test('both retained payment readers are required at construction', async () => {
  const {TP1_APPROVED_IDENTITY_RECORD: {chainIdentity, network}} = await import('@kynesyslabs/dacs/wire');
  const endpoint = 'https://rpc.example.invalid';
  const source = {getTransaction: assert.fail, observeTransfer: assert.fail, observePurchaseTransfer: assert.fail};
  assert.throws(() => paymentReadsFrom({sourceCapability: {pins: {endpoint, network, chainIdentity}, chainReader: () => source},
    chain: {rpcOrigin: endpoint, pinnedIdentity: chainIdentity}, passiveChain: {observePassiveTransfer: assert.fail}}),
    {code: 'purchase_composition_invalid', details: {field: 'chain.observeRetainedTransfer'}});
  assert.throws(() => paymentRecheckFrom({readers: {}, paymentService: assert.fail, deliveryService: assert.fail}),
    {code: 'purchase_composition_invalid', details: {field: 'useRetainedPayment'}});
});

test('both transfer readers require the source comparison on included payments', async () => {
  const {TP1_APPROVED_IDENTITY_RECORD: {chainIdentity, network}} = await import('@kynesyslabs/dacs/wire');
  const endpoint = 'https://rpc.example.invalid';
  let seen = {status: 'included'};
  const source = {getTransaction: assert.fail, observeTransfer: assert.fail, observePurchaseTransfer: () => seen, observeRetainedTransfer: () => seen};
  const reads = paymentReadsFrom({sourceCapability: {pins: {endpoint, network, chainIdentity}, chainReader: () => source},
    chain: {rpcOrigin: endpoint, pinnedIdentity: chainIdentity}, passiveChain: {observePassiveTransfer: assert.fail},
    isClosing: () => false, isSimulated: () => false});
  for (const read of [reads.observePurchaseTransfer, reads.observeRetainedTransfer]) {
    seen = {status: 'included'};
    assert.equal((await read()).status, 'unavailable');
    for (seen of [{status: 'pending'}, {status: 'included', sourceDisposition: 'included'}, {status: 'included', sourceDisposition: 'failed'}]) {
      assert.equal(await read(), seen);
    }
  }
});

test('journal registration requires an open factory, a clear stop check and the wallet lock', () => {
  const check = (closing, stopped, lost) => requireJournalReady({closing: () => closing}, {stopCheck: () => stopped}, {isLockLost: () => lost});
  assert.throws(() => check(true, false, false), {code: 'purchase_composition_closed'});
  assert.throws(() => check(false, true, false), {code: 'writes_stopped'});
  assert.throws(() => check(false, false, true), {code: 'writes_stopped'});
  assert.doesNotThrow(() => check(false, false, false));
});

test('payment repair requires the same verified transfer at confirmation', async t => {
  const {resolvePurchase} = await import('../../src/resolve-purchase.mjs');
  const w = await world(t), id = await w.buy('proof');
  await w.land(id, await w.pay(id));
  const {settle} = w.ledger;
  w.ledger.settle = () => { throw Error('settlement interrupted'); };
  try { await w.run(); } finally { w.ledger.settle = settle; }
  assert.equal(w.intents(id)[0].state, 'open');
  await w.start();
  await w.run();
  const before = w.bytes(), operation = w.readers.operation(id), proof = w.verified(id), shown = [];
  let reads = 0, calls = 0;
  w.answer = () => ++reads === 1 ? proof : {...proof, evidence: {...proof.evidence, txHash: 'b'.repeat(64)}};
  const lines = ['operator', id];
  const result = await resolvePurchase({args: [id], clock: w.clock, loadSettings: () => ({}),
    createColdStatus: () => () => ({purchaseId: id, status: operation.status, stage: operation.state.protocol.stage}),
    terminal: {acquire: () => ({write: text => shown.push(text), close() {}}), discardTerminalInput() {}, readTerminalLine: () => lines.shift()},
    openPorts: async () => ({heldStep: w.reconciliation.heldStep, journal: w.journal, ledger: w.ledger, readers: w.ports,
      withSettlementHistory: (...args) => withSettlementHistory(w.evidence, ...args), settlementEvidence: w.evidence,
      lane: {resolveMismatch() { calls++; }}, async close() {}})});
  assert.deepEqual([result, reads, calls, lines.length], ['stopped', 2, 0, 0], shown.join(''));
  assert.match(shown.join(''), /Something changed or could not be read again/);
  assert.deepEqual(w.bytes(), before);
});
