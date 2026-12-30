import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createHash} from 'node:crypto';
import {createReconciliation, createSettlementEvidence, withSettlementHistory, world} from './reconcile-fixture.mjs';

const {approvalsOf, paidRequest} = await import('./approval-archive-child.mjs');
const {addBinding, addIntent, closeSlots, keptRequest} = await import('../../src/approval-records.mjs');

const CANCELLED_UNISSUED = 'native payment cancelled before issue; chain nonce and source journal show nothing sent, and the source refuses this transfer';

async function withdrawn(t) {
  const w = await world(t), id = await w.buy('withdrawn', {slot: 'approved'});
  w.ports.paymentCoordinates = key => w.store.coordinates.get(key);
  await w.pay(id, {issued: false, states: [], reported: false});
  await w.locked(async owner => {
    const approval = 2, purchaseId = id, write = paidRequest(id, 'payment');
    await w.journal.updateApprovals(owner, section => addIntent(addBinding(section,
      {purchaseId, approval, binding: approvalsOf(id).approval2}), {purchaseId, slot: write.slot, kept: keptRequest(write)}));
    await w.journal.updateApprovals(owner, section => closeSlots(section, {purchaseId, approval, closedRevision: w.journal.liveView().revision + 1}));
  });
  const {payloadHash, nonceFence} = w.ports.paymentCoordinates(id);
  w.ops().record(id, 'seller_suspended', {cause: 'writes_stopped'});
  // The client saves its check of the unissued transfer and the end together, in these exact forms.
  w.ops().record(id, 'payment_close_checked', {payloadHash, nonceFence});
  w.ops().transition(id, w.readers.operation(id).status, 'cancelled', {data: {reason: CANCELLED_UNISSUED, nonceFence}});
  const history = w.readers.history(id);
  assert.deepEqual(history.slice(-4).map(row => row.type),
    ['protocol_native_wallet_guard_issued', 'seller_suspended', 'payment_close_checked', 'cancelled']);
  assert.ok(w.saved().approvals[id][2].closed);
  assert.equal(w.saved().useIntents[id]['2:payment'].writeState, 'approved');
  return {w, id};
}

const readback = (w, journal = w.journal, walletRecords = async () => []) => {
  const readers = w.ports, ledger = w.ledger;
  const settlementEvidence = journal === w.journal ? w.evidence : createSettlementEvidence({readers, journal, ledger});
  w.reconciliation = createReconciliation({journal, ledger, lane: w.lanes, readers, settlementEvidence, clock: w.clock, walletRecords});
  return settlementEvidence;
};

test('a closed withdrawal with its matching handoff and local stop releases only the unsigned payment once', async t => {
  const {w, id} = await withdrawn(t), charge = w.charged(id, 'anchor');
  for (let i = 0; i < 2; i++) {
    await w.start();
    readback(w);
    await w.run();
    assert.equal(w.charged(id, 'payment'), 0n);
    assert.equal(w.charged(id, 'anchor'), charge);
    assert.equal(w.record(id, 'payment').settlements.length, 1);
  }
});

const changeHistory = fn => ({history}) => fn(history);
const atEnd = fn => changeHistory(history => fn(history.at(-1).data));
const insert = (index, type) => changeHistory(history => {
  history.splice(index, 0, {type, data: {}});
  history.forEach((row, i) => { row.seq = i + 1; });
});
const cases = {
  'an observed transfer': insert(-4, 'protocol_native_transfer_observed'),
  'two guards': insert(-4, 'protocol_native_wallet_guard_issued'),
  'no client issuance flag': ({protocol}) => { delete protocol.nativePaymentLaneIssued; },
  'an intervening event': insert(-1, 'approval_changed'),
  'an event between the guard and the check': insert(-2, 'approval_changed'),
  'a suspension for another cause': changeHistory(history => { history.at(-3).data.cause = 'another'; }),
  'no reason at cancellation': atEnd(data => { delete data.reason; }),
  'another reason at cancellation': atEnd(data => { data.reason = 'setup'; }),
  'a check of another payload': changeHistory(history => { history.at(-2).data.payloadHash = 'a'.repeat(64); }),
  'a signed payment record': ({records}) => { records.push({kind: 'native', state: 'signed', artifactHash: 'a'.repeat(64), passId: 'pass'}); },
  'only the approval open': ({approval}) => { approval.closed = false; },
  'only the slot open': ({slot}) => { slot.closed = false; },
  'a claimed slot': ({slot}) => { slot.writeState = 'issued'; },
  'an issued journal payment': ({entry}) => { entry.payment = 'issued'; },
  'a completed journal payment': ({entry}) => { entry.payment = 'done'; },
  'no journal payment': ({entry}) => { delete entry.payment; },
  'a transfer hash on the operation': ({protocol}) => { protocol.payment = {txHash: 'e'.repeat(64)}; },
  'a named hash at cancellation': atEnd(data => { data.hashNamed = true; }),
  'another nonce fence': atEnd(data => { data.nonceFence++; }),
  'no nonce fence': atEnd(data => { delete data.nonceFence; }),
  'a sequence gap': changeHistory(history => { history.at(-2).seq++; }),
  'a handoff with another payload': changeHistory(history => { history.find(row => row.type === 'payment_handoff').data.payloadHash = 'a'.repeat(64); }),
};
// With these the saved check and end no longer match the handoff. The history read itself then refuses, before any proof is asked for.
const unmatched = ['an intervening event', 'no reason at cancellation', 'another reason at cancellation', 'a check of another payload', 'a named hash at cancellation',
  'another nonce fence', 'no nonce fence', 'a sequence gap', 'a handoff with another payload'];

for (const [name, change] of Object.entries(cases)) test(`withdrawal remains pending with ${name}`, async t => {
  const {w, id} = await withdrawn(t), before = w.bytes();
  const operation = structuredClone(w.readers.operation(id)), history = structuredClone(w.readers.history(id));
  const section = w.saved(), entry = section.entries[id], approval = section.approvals[id][2], slot = section.useIntents[id]['2:payment'];
  const records = [];
  change({operation, protocol: operation.state.protocol, history, entry, approval, slot, records});
  w.ports.history = () => history;
  w.ports.operation = () => operation;
  w.effects = (key, stage, work) => work({laneOwner: {}, records, readChecked: async () => records});
  const journal = {...w.journal, approvalView: () => section, liveView: () => ({...w.journal.liveView(), entries: section.entries})};
  const evidence = readback(w, journal);
  const refusedRead = unmatched.includes(name);
  await w.locked(owner => withSettlementHistory(evidence, owner, id, 'payment', async ({readChecked}) => {
    if (refusedRead) await assert.rejects(readChecked(), {code: 'wallet_close_unproven'});
    const checked = refusedRead ? records : await readChecked();
    assert.throws(() => evidence.acceptRevocation(w.binding(id, 'payment'), {records: checked}), {code: 'purchase_revocation_unproven'});
  }));
  await w.run();
  assert.equal(w.gate(id), refusedRead ? 'unmatched-reservation' : 'payment-readback-unavailable');
  assert.notEqual(w.charged(id, 'payment'), 0n);
  assert.deepEqual(w.record(id, 'payment').settlements, []);
  assert.deepEqual(w.bytes(), before);
  assert.equal(w.seen.some(([type]) => type === 'passive'), false);
});

const {createWalletRecords} = await import('../../src/wallet-journal.mjs');
const {sayStart, KEPT, UNSIGNED_PAYMENT_TEXT} = await import('../../src/outcomes.mjs');
const {report, wire} = await import('./purchase-world.mjs');

for (const [name, kind, difference, held] of [
  ['a payment using the reserved nonce', 'native', 0, true],
  ['unreadable payment bytes', 'native', null, true],
  ['a different payment nonce', 'native', 1, false],
  ['a CREATE using the same nonce', 'create', 0, false],
  ['an unknown kind using the same nonce', 'other', 0, true],
]) test(`wallet records under a pass ID include ${name}`, async t => {
  const {w, id} = await withdrawn(t), lane = w.laneKey, passId = 'payment-pass';
  const content = {from: w.wallet.address, nonce: w.nonceOf(id) + difference};
  const bytes = Buffer.from(difference === null ? 'unreadable' : JSON.stringify({content}));
  const artifactHash = createHash('sha256').update(bytes).digest('hex');
  const append = (state, fields) => w.walletJournal.appendUnderLock(lane,
    `eb/${encodeURIComponent(lane)}/${artifactHash}/${passId}/${state}`,
    {lane, artifactHash, passId, state, operationId: passId, kind, paidWrite: true, ...fields});
  await w.walletJournal.withOwnedOrAcquiredLane(lane, async () => {
    await append('signed', {bytes: bytes.toString('base64')});
    await append('confirm-started');
  });
  const charge = w.charged(id, 'payment');
  await w.start();
  const walletRecords = createWalletRecords({durableJournal: w.walletJournal,
    walletIdentity: {...wire.TP1_APPROVED_IDENTITY_RECORD, address: w.wallet.address}});
  assert.equal((await walletRecords()).length, 2);
  await w.checked(id, 'payment', async ({readChecked}) => assert.deepEqual(await readChecked(), []));
  readback(w, w.journal, walletRecords);
  await w.run();
  assert.equal(w.gate(id), held ? 'payment-readback-unavailable' : 'open');
  assert.equal(w.charged(id, 'payment'), held ? charge : 0n);
  assert.equal(w.record(id, 'payment').settlements.length, held ? 0 : 1);
});

test('restart text names the unsigned payment only on the saved revocation', async t => {
  const {w, id} = await withdrawn(t);
  const view = {purchaseId: id, status: 'cancelled', outcome: {code: 'cancelled', class: 'readback-only'}, message: KEPT};
  const read = async () => ({operation: w.readers.operation(id), history: w.readers.history(id), snapshot: w.saved()});
  assert.equal(await sayStart(view, read), view);
  readback(w);
  await w.run();
  await w.start();
  assert.equal((await sayStart(view, read)).message, `${UNSIGNED_PAYMENT_TEXT} ${KEPT}`);
  const saved = await read(), [intent] = saved.snapshot.settlementIntents;
  for (const change of [{state: 'open'}, {release: false}, {purchaseId: 'other'}, {stage: 'anchor'}, {settlementId: 'other:revoked'}]) {
    const snapshot = {...saved.snapshot, settlementIntents: [{...intent, ...change}]};
    assert.equal(await sayStart(view, () => ({...saved, snapshot})), view);
  }
});

for (const [name, walletRecords] of [
  ['an unreadable lane', async () => { throw Error('unavailable'); }],
  ['a dispatch without its signed bytes', async () => [{kind: 'native', state: 'dispatch-started', artifactHash: 'a'.repeat(64)}]],
]) test(`withdrawal stays pending with ${name}`, async t => {
  const {w, id} = await withdrawn(t), before = w.bytes();
  const evidence = readback(w, w.journal, walletRecords);
  await w.locked(owner => withSettlementHistory(evidence, owner, id, 'payment', async ({readChecked}) => {
    const records = await readChecked();
    assert.throws(() => evidence.acceptRevocation(w.binding(id, 'payment'), {records}), {code: 'purchase_revocation_unproven'});
  }));
  await w.run();
  assert.equal(w.gate(id), 'payment-readback-unavailable');
  assert.deepEqual(w.bytes(), before);
});

test('two purchases with one wallet number keep the withdrawal held and leave the wallet available after the other settles', async t => {
  const {w, id} = await withdrawn(t), charge = w.charged(id, 'payment');
  const other = await w.buy('second'), lane = w.laneKey, passId = 'second-payment';
  // The client gives no second guard for the same transfer and number. The payment below was reported all the same.
  await assert.rejects(w.pay(other, {states: []}), {code: 'paid_approval_used'});
  await report(w, other, 'f'.repeat(64));
  const nonce = w.nonceOf(other);
  assert.equal(nonce, w.nonceOf(id));
  const bytes = Buffer.from(JSON.stringify({content: {from: w.wallet.address, nonce}}));
  const artifactHash = createHash('sha256').update(bytes).digest('hex');
  await w.walletJournal.withOwnedOrAcquiredLane(lane, () => w.walletJournal.appendUnderLock(lane,
    `eb/${encodeURIComponent(lane)}/${artifactHash}/${passId}/signed`,
    {lane, artifactHash, passId, state: 'signed', operationId: other, kind: 'native', paidWrite: true, bytes: bytes.toString('base64')}));
  await w.start();
  readback(w, w.journal, createWalletRecords({durableJournal: w.walletJournal,
    walletIdentity: {...wire.TP1_APPROVED_IDENTITY_RECORD, address: w.wallet.address}}));
  w.answer = asked => asked === other ? w.verified(other) : null;
  await w.run();
  assert.equal(w.gate(id), 'payment-readback-unavailable');
  assert.equal(w.charged(id, 'payment'), charge);
  assert.deepEqual(w.record(id, 'payment').settlements, []);
  assert.equal(w.gate(other), 'open');
  assert.equal(w.record(other, 'payment').settlements.length, 1);
  const {createPurchaseGates} = await import('../../src/purchase-gates.mjs');
  await createPurchaseGates({journal: w.journal, lane: w.lanes, service: w.service, assertPayeeAllowed() {}}).beforeNew();
});
