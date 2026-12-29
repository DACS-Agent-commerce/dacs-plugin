// What may settle a purchase's two writes, what may release an issued payment, and what one run may touch. No key, network or node.
import assert from 'node:assert/strict';
import {readdirSync, readFileSync, unlinkSync, writeFileSync} from 'node:fs';
import {test} from 'node:test';
import {ceiling, classifyDispatchHistory, code, CONFIRM_REFUSED, createReconciliation, createSettlementEvidence, dem, DISPATCH_WITHHELD, endCancelled, fullEntry, HOUR,
  inScope, PRICE, purchaseId, SENT, SETTLEMENT_RETRY_LIMIT, STORAGE, withSettlementHistory, world} from './reconcile-fixture.mjs';

const reconcileModule = await import('../../src/reconcile.mjs');
const {addBinding, addIntent, keptRequest, markIssued} = await import('../../src/approval-records.mjs');
const {approvalsOf, idOf, paidRequest} = await import('./approval-archive-child.mjs');
const outOfScope = code('purchase_evidence_out_of_scope'), rejected = code('purchase_passive_result_rejected'), unproven = code('purchase_revocation_unproven');
const ownerRequired = code('purchase_lane_owner_required'), withheld = code('purchase_budget_reconciliation_required'), held = code('purchase_journal_active_holder_invalid');
const scopeRequired = code('purchase_reconciliation_scope_required'), conflict = code('purchase_journal_conflict'), payRefused = code('purchase_reservation_invalid');
const invalidPorts = {name: 'TypeError', message: 'reconcile_ports_invalid'};
const PAYMENT_OPEN = 'payment-readback-unavailable', ANCHOR_OPEN = 'anchor-readback-unavailable', UNMATCHED = 'unmatched-reservation', EXHAUSTED = 'retry-exhausted';
const source = name => readFileSync(new URL(`../../src/${name}`, import.meta.url), 'utf8');
/** A checked history that answers what `rows` holds now and does not compare it again at the end. */
const raw = rows => async (id, stage, work) => work({records: rows(), laneOwner: Object.freeze({}), readChecked: async () => rows()});
const full = {anchor: ceiling + STORAGE, payment: PRICE + ceiling};
const refusesCode = async (run, expected) => { try { run(); } catch (error) { assert.equal(error.code, expected.code); assert.equal(error.message, expected.code); return; } assert.fail(`no refusal ${expected.code}`); };
/** The entry, both files and the charge are as they were, and another purchase's payment still cannot be issued. */
async function stillHeld(w, id, other, before, name) {
  assert.equal(w.entry(id).payment, 'issued', name);
  assert.deepEqual(w.bytes(), before, name);
  assert.equal(w.charged(id, 'payment'), full.payment, name);
  await assert.rejects(w.setPayment(other, 'issued'), held, name);
  assert.deepEqual(w.bytes(), before, name);
}
/** One paid purchase whose result is not known, and another one that waits to pay. */
async function paid(t, options, payment) {
  const w = await world(t, options), other = await w.buy('other', {bindAnchor: false}), id = await w.buy('paid');
  const hash = await w.pay(id, payment);
  return {w, id, other, hash};
}

test('evidence exists only inside one open scope of one purchase under the live wallet owner', async t => {
  const w = await world(t), id = await w.buy('one'), {evidence} = w;
  assert.deepEqual(Object.keys(evidence), ['currentHistorySeq', 'withPurchase', 'isVerifiedEvidence', 'acceptPassiveResult', 'acceptRevocation']);
  assert.ok(Object.isFrozen(evidence));
  const binding = w.binding(id, 'anchor'), outside = () => Promise.all([refusesCode(() => evidence.currentHistorySeq(), outOfScope),
    refusesCode(() => evidence.acceptPassiveResult(w.verified(id), binding), outOfScope), refusesCode(() => evidence.acceptRevocation(binding, {records: []}), outOfScope)]);
  await outside();
  const {length} = w.readers.history(id);
  let late;
  await w.locked(async owner => {
    await evidence.withPurchase(owner, id, async () => {
      assert.equal(evidence.currentHistorySeq(), length);
      w.ops().record(id, 'setup', {});
      assert.equal(evidence.currentHistorySeq(), length + 1);
      await assert.rejects(evidence.withPurchase(owner, id, () => {}), outOfScope);
      late = () => evidence.currentHistorySeq();
    });
    await assert.rejects(evidence.withPurchase(owner, id, async () => { throw Object.assign(Error('work'), {code: 'work'}); }), code('work'));
    await outside();
    await assert.rejects(evidence.withPurchase({}, id, () => {}), ownerRequired);
    late.owner = owner;
  });
  await refusesCode(late, outOfScope);
  await assert.rejects(evidence.withPurchase(late.owner, id, () => {}), ownerRequired);
  // An owner that ends while the scope is open ends the evidence too.
  let end;
  const open = w.locked(owner => { late.open = evidence.withPurchase(owner, id, () => new Promise(resolve => { end = resolve; })); });
  await open;
  await refusesCode(late, outOfScope);
  end();
  await late.open;
});

test('missing or foreign parts are refused before anything is read', async t => {
  const w = await world(t), {journal, ledger, lanes: lane, ports: readers, evidence: settlementEvidence} = w, all = {journal, ledger, lane, readers, settlementEvidence, clock: Date};
  const without = (part, member) => ({...all, [part]: {...Object.fromEntries(Object.keys(all[part]).map(name => [name, all[part][name]])), [member]: undefined}});
  for (const input of [undefined, {}, {...all, journal: undefined}, {...all, readers: null}, without('readers', 'passiveVerification'), without('lane', 'settleStage'), without('journal', 'isLive'),
    {...all, clock: undefined}, {...all, clock: {}},
    {...all, ledger: {}}, {...all, settlementEvidence: {...settlementEvidence}}, {...all, settlementEvidence: undefined}, {...all, journal: {...journal}}])
    assert.throws(() => createReconciliation(input), invalidPorts);
  for (const input of [undefined, {journal, ledger}, {readers, ledger}, {readers, journal}, {...without('readers', 'withEffectHistory')},
    without('journal', 'approvalView'), without('journal', 'archivedApproval')]) assert.throws(() => createSettlementEvidence(input), invalidPorts);
  await assert.rejects(w.locked(owner => withSettlementHistory({...settlementEvidence}, owner, purchaseId('one'), 'payment', () => assert.fail('work'))), invalidPorts);
  assert.deepEqual(w.seen, []);
});

test("only the payment's own verified answer for the retained write becomes evidence", async t => {
  const {w, id, other} = await paid(t), {evidence} = w, binding = w.binding(id, 'payment'), nonce = w.nonceOf(id), good = w.verified(id);
  const changed = (more, from = good) => ({...from, ...more}), evidenceWith = more => changed({evidence: {...good.evidence, ...more}});
  const short = {...good.evidence};
  delete short.chainIdentity;
  const bad = {
    'an unused nonce': [w.unused(id)], 'no answer': [undefined], 'an unavailable answer': [w.unavailable(id)], 'an unknown status': [changed({status: 'settled'})],
    'another purchase': [changed({operationId: other})], 'the anchor stage': [changed({stage: 'anchor'})], 'an extra key': [changed({paid: true})], 'a missing key': [changed({evidence: short})],
    'an extra evidence key': [evidenceWith({feeOs: '0'})], 'an empty hash': [evidenceWith({txHash: ''})], 'a hash that is no text': [evidenceWith({txHash: 1})], 'another nonce': [evidenceWith({nonce: nonce + 1})],
    'a nonce as text': [evidenceWith({nonce: String(nonce)})], 'another write of the binding': [evidenceWith({nonce: nonce + 1}), {...binding, reservedWriteId: w.binding(id, 'payment', nonce + 1).reservedWriteId}],
    'another operation in the binding': [changed({operationId: other}), {...binding, operationId: other}], 'another purchase in the binding': [good, {...binding, purchaseId: other}],
    'an anchor look-alike': [changed({stage: 'anchor'}), w.binding(id, 'anchor')], 'a binding with one more field': [good, {...binding, paid: true}], 'no binding': [good, undefined],
  };
  await inScope(w, id, 'payment', async () => {
    for (const [name, [answer, bound = name === 'no binding' ? undefined : binding]] of Object.entries(bad)) assert.throws(() => evidence.acceptPassiveResult(answer, bound), rejected, name);
    const outcome = evidence.acceptPassiveResult(good, binding);
    assert.deepEqual(outcome, {kind: 'executed', feeOs: ceiling});
    assert.ok(Object.isFrozen(outcome));
    assert.equal(evidence.isVerifiedEvidence(outcome, {...binding}), true);
    for (const [name, look, bound] of [['a copy', {...outcome}, binding], ['a hand-made payment', {kind: 'executed', feeOs: ceiling}, binding], ['another purchase', outcome, {...binding, purchaseId: other}],
      ['another write', outcome, {...binding, reservedWriteId: 'x'}], ['another stage', outcome, {...binding, stage: 'anchor'}], ['one more field', outcome, {...binding, paid: true}], ['nothing', undefined, binding]])
      assert.equal(evidence.isVerifiedEvidence(look, bound), false, name);
    w.outcome = outcome;
  });
  assert.equal(evidence.isVerifiedEvidence(w.outcome, binding), false, 'after the scope');
  await inScope(w, id, 'payment', () => assert.equal(evidence.isVerifiedEvidence(w.outcome, binding), false, 'in a later scope'));
});

test('a cancelled write is revoked only when the latest checked records show that no request for it was ever started', async t => {
  /** A purchase that was cancelled at Pay: bound, never issued, and with these records of its payment. */
  async function cancelled(states = [['p1', 'signed']], {bound = true, end = true} = {}) {
    const w = await world(t), id = await w.buy('one');
    if (bound) await w.bind(id, 'payment');
    if (states.length) await w.records(id, 'payment', states, {named: true});
    if (end) assert.equal((await w.service.cancel({accountId: w.accountId, operationId: id})).cancelled, true);
    return {w, id, binding: w.binding(id, 'payment')};
  }
  const accept = ({w, binding}, records) => w.evidence.acceptRevocation(binding, {records});
  /** The revocation is refused on the latest checked records, and a run settles nothing. With `binding` or `stage` only the call itself is wrong. */
  async function refuses(c, name, {binding, stage} = {}) {
    const before = c.w.bytes();
    await inScope(c.w, c.id, stage ?? 'payment', async ({readChecked}) => {
      const records = await readChecked();
      assert.throws(() => c.w.evidence.acceptRevocation(binding ?? c.binding, {records}), unproven, name);
    });
    if (!binding && !stage) await c.w.run();
    assert.deepEqual([c.w.bytes(), c.w.charged(c.id, 'payment')], [before, full.payment], name);
  }

  for (const states of [[['p1', 'signed']], []]) for (const reader of ['client', 'raw']) {
    const c = await cancelled(states), {w, id, binding} = c;
    if (reader === 'raw') { const rows = Object.freeze(states.map(([passId, state]) => ({artifactHash: 'a'.repeat(64), passId, state, kind: 'native'}))); w.effects = raw(() => [...rows]); }
    const {revision} = w.saved();
    await inScope(w, id, 'payment', async ({records, readChecked, laneOwner}) => {
      assert.ok(laneOwner);
      assert.throws(() => accept(c, records), unproven, 'the records given at the start were not awaited');
      const older = await readChecked(), latest = await readChecked();
      for (const [name, array] of [['an older array', older], ['a copy', [...latest]], ['nothing', undefined], ['no array', {length: 0}]]) assert.throws(() => accept(c, array), unproven, name);
      const pending = readChecked();
      assert.throws(() => accept(c, latest), unproven, 'a newer read is under way');
      const outcome = accept(c, await pending);
      assert.deepEqual(outcome, {kind: 'revoked', bindingClosedRevision: revision, clientOperation: 'cancelled'});
      assert.equal(w.evidence.isVerifiedEvidence(outcome, binding), true);
      w.kept = await readChecked();
    });
    await inScope(w, id, 'payment', async () => assert.throws(() => accept(c, w.kept), unproven, 'an array of an earlier scope'));
    assert.equal(await w.run(), undefined);
    assert.deepEqual([w.charged(id, 'payment'), w.charged(id, 'anchor'), w.record(id, 'payment').settlements.length], [0n, full.anchor, 1]);
    const after = w.bytes();
    await w.run();
    assert.deepEqual(w.bytes(), after, 'the first release is final');
  }

  // Confirm, and relay or broadcast, which share the dispatch records. The client calls each of these histories "never transmitted".
  for (const [name, states] of Object.entries({'a refused confirm': CONFIRM_REFUSED, 'an answered confirm': [['p1', 'signed'], ['p2', 'confirm-started'], ['p2', 'confirm-acknowledged']],
    'a relay or broadcast that was held back': DISPATCH_WITHHELD})) {
    assert.deepEqual(classifyDispatchHistory(states.map(([passId, state]) => ({passId, state}))), {status: 'never-transmitted'}, name);
    await refuses(await cancelled(states), name);
  }
  // Refused by the client's own classification already.
  for (const [name, states, status] of [['a dispatch without an end', [['p1', 'signed'], ['p2', 'dispatch-started']], 'earlier-possible'], ['a held signature', [['p1', 'signed'], ['p1', 'signed-held']], 'earlier-possible'],
    ['a dispatch end without a start', [['p1', 'signed'], ['p2', 'dispatch-withheld']], 'unavailable']]) {
    assert.equal(classifyDispatchHistory(states.map(([passId, state]) => ({passId, state}))).status, status, name);
    const c = await cancelled(states);
    c.w.answer = c.w.unavailable;
    await refuses(c, name);
    assert.equal(c.w.gate(c.id), PAYMENT_OPEN, name);
  }
  await refuses(await cancelled(undefined, {end: false}), 'not cancelled');
  const reopened = await cancelled(), {operation} = reopened.w.ports;
  reopened.w.ports.operation = id => ({...operation(id), status: 'awaiting_approval'});
  await refuses(reopened, 'another status after a cancel');
  await refuses(await cancelled(undefined, {bound: false}), 'an unbound payment');
  const later = await cancelled();
  later.w.ops().record(later.id, 'broadcast_reported', {});
  await refuses(later, 'a later client event');
  const cut = await cancelled(), {history} = cut.w.readers;
  cut.w.ports.history = id => history(id).slice(1);
  await refuses(cut, 'an incomplete client history');
  const wrong = await cancelled();
  await refuses(wrong, 'the other stage', {stage: 'anchor'});
  await refuses(await cancelled(), 'another write', {binding: {...wrong.binding, reservedWriteId: 'dem-transfer:x:1'}});
  const foreign = await cancelled(), other = await foreign.w.buy('other');
  let theirs;
  await inScope(foreign.w, other, 'payment', async ({readChecked}) => { theirs = await readChecked(); });
  await inScope(foreign.w, foreign.id, 'payment', async ({readChecked}) => { await readChecked(); assert.throws(() => accept(foreign, theirs), unproven, "another purchase's array"); });
  const issued = await cancelled();
  await issued.w.setPayment(issued.id, 'issued');
  issued.w.answer = issued.w.unavailable;
  await refuses(issued, 'an issued payment');
  // Work that goes on after its scope proves nothing.
  const late = await cancelled();
  await inScope(late.w, late.id, 'payment', async ({readChecked}) => { late.read = readChecked; });
  const before = late.w.bytes();
  assert.throws(() => accept(late, []), outOfScope);
  assert.deepEqual(late.w.bytes(), before);
});

test('an anchor is revoked by the same rule, and one the journal calls sent keeps its charge', async t => {
  for (const [name, agreementAnchor, states, charge] of [['signed and never sent', 'approved', [['p1', 'signed']], 0n], ['a refused confirm', 'approved', CONFIRM_REFUSED, full.anchor],
    ['sent for the journal', 'done', [['p1', 'signed']], full.anchor], ['sent for the journal, with no record', 'done', [], full.anchor]]) {
    const w = await world(t), id = await w.buy('one', {anchor: states, named: true, committed: false});
    await w.edit(document => { document.entries[id].agreementAnchor = agreementAnchor; });
    assert.equal((await w.service.cancel({accountId: w.accountId, operationId: id})).cancelled, true);
    await w.run();
    assert.deepEqual([w.charged(id, 'anchor'), w.charged(id, 'payment'), w.gate(id)], [charge, full.payment, 'open'], name);
  }
});

/** A purchase that ended during its Start: its anchor is bound and its entry says `approved`. `older` puts the wallet's journal back to before it. */
async function endedStart(t, {older = false, ...options}) {
  const w = await world(t), putBack = w.olderWalletJournal(), id = await w.buy('one', {...options, committed: false});
  if (older) putBack();
  await w.edit(document => { document.entries[id].agreementAnchor = 'approved'; });
  assert.equal((await w.service.cancel({accountId: w.accountId, operationId: id})).cancelled, true);
  return {w, id};
}

test('an anchor that may have been handed over keeps its charge and holds its purchase when the history shows no record of it', async t => {
  const rows = {'records under the ID of the lease': {anchor: SENT}, 'an older copy of the wallet journal': {anchor: SENT, named: true, older: true}, 'only the claimed intent of the client': {intent: true},
    'a claimed intent that the client dropped': {intent: true, dropped: true}, 'an intent without a claim, with the claim in the journal': {intent: 'unclaimed', slot: 'issued', dropped: true},
    'only an order record that was claimed': {slot: 'claimed'}, 'only an order record that is saved as never sent': {slot: 'unsent'},
    'only the claim in the journal': {slot: 'issued'}, 'a claim that names no state': {slot: 'stateless'},
    'only the closed claim in the journal': {slot: 'closed'}, 'only the claim in the archive': {slot: 'archived'}};
  for (const [name, {dropped = false, ...options}] of Object.entries(rows)) {
    const {w, id} = await endedStart(t, options);
    if (dropped) w.dropIntent(id);
    const before = w.bytes();
    await inScope(w, id, 'anchor', async ({readChecked}) => {
      const records = await readChecked();
      assert.deepEqual(records, [], name);
      assert.throws(() => w.evidence.acceptRevocation(w.binding(id, 'anchor'), {records}), unproven, name);
    });
    for (const again of [false, true]) {
      if (again) await w.start();
      await w.run();
      assert.deepEqual([w.charged(id, 'anchor'), w.record(id, 'anchor').settlements, w.bytes()], [20n * dem, [], before], name);
      assert.equal(w.gate(id), ANCHOR_OPEN, `${name}, after a restart: ${again}`);
    }
    if (options.slot !== 'archived') continue;
    // Without its archive the journal cannot say whether the CREATE was claimed, so nothing is freed.
    unlinkSync(`${w.keystoreRealPath}.purchase-approvals.json`);
    await inScope(w, id, 'anchor', async ({readChecked}) => {
      const records = await readChecked();
      assert.throws(() => w.evidence.acceptRevocation(w.binding(id, 'anchor'), {records}), unproven, name);
    });
    await w.run();
    assert.deepEqual([w.gate(id), w.charged(id, 'anchor'), w.bytes()], [ANCHOR_OPEN, full.anchor, before]);
  }
});

test('a missing or damaged archive holds only the purchases it may belong to, and the run still reads the next one back', async t => {
  const damage = {
    approval_archive_missing: file => unlinkSync(file),
    approval_archive_invalid: file => writeFileSync(file, '{}'),
    // The archive holds another copy of a purchase that the journal still has.
    approval_archive_conflict(file, id) {
      const archive = JSON.parse(readFileSync(file, 'utf8'));
      archive.moved[id] = {approvals: {}, useIntents: {}};
      writeFileSync(file, JSON.stringify(archive));
    },
  };
  for (const [refused, change] of Object.entries(damage)) {
    // Purchase q ended after its reservation: no wallet record, no client intent, no approval in the journal. Purchase p has paid.
    const w = await world(t), old = await w.buy('old', {slot: 'archived'}), q = await w.buy('q', {committed: false});
    await w.edit(document => { document.entries[q].agreementAnchor = 'approved'; });
    assert.equal((await w.service.cancel({accountId: w.accountId, operationId: q})).cancelled, true);
    const p = await w.buy('p', {slot: 'approved'}), hash = await w.pay(p), file = `${w.keystoreRealPath}.purchase-approvals.json`, archive = readFileSync(file);
    await w.land(p, hash);
    change(file, p);
    await w.start();
    const order = () => [...new Set(w.seen.filter(([kind]) => kind === 'effects').map(([, id]) => id))].filter(id => id !== old), {heldStep} = w.reconciliation;
    await assert.doesNotReject(w.run(), refused);
    assert.deepEqual([order(), w.entry(p).payment, w.record(p, 'payment').settlements.length, heldStep(p)], [[q, p], 'done', 1, null], refused);
    for (const id of [q, old]) assert.deepEqual([w.charged(id, 'anchor'), w.record(id, 'anchor').settlements, heldStep(id)], [full.anchor, [], ANCHOR_OPEN], refused);
    // A new purchase is refused before anything is approved for it.
    const next = purchaseId('next'), before = w.bytes();
    await assert.rejects(w.locked(async owner => w.journal.archivedApproval(owner, next)), code(refused));
    await assert.rejects(w.keepSlot(next, 'approved'), code(refused));
    assert.deepEqual(w.bytes(), before, refused);
    // With the archive back, the next start frees what was never handed over and nothing else.
    writeFileSync(file, archive);
    await w.start();
    await w.run();
    assert.deepEqual([w.charged(q, 'anchor'), w.record(q, 'anchor').settlements.length, w.reconciliation.heldStep(q)], [0n, 1, null], refused);
    assert.deepEqual([w.charged(old, 'anchor'), w.reconciliation.heldStep(old)], [full.anchor, ANCHOR_OPEN], refused);
  }
  // Any other error of that read ends the run.
  const w = await world(t), id = await w.buy('one'), before = w.bytes(), {ledger, lanes: lane, ports: readers} = w;
  const journal = {...w.journal, archivedApproval() { throw Object.assign(Error('disk_failed'), {code: 'disk_failed'}); }};
  const other = createReconciliation({journal, ledger, lane, readers, clock: Date, settlementEvidence: createSettlementEvidence({journal, ledger, readers})});
  await assert.rejects(w.locked(owner => other.run(owner)), code('disk_failed'));
  assert.throws(() => other.requireReconciled(id), code('purchase_reconciliation_incomplete'));
  assert.deepEqual(w.bytes(), before);
});

test('an anchor that was never handed over is released', async t => {
  for (const [name, options] of [['no intent and no claim', {}], ['a request that was saved and never claimed', {slot: 'approved'}]]) {
    const {w, id} = await endedStart(t, options);
    for (const again of [false, true]) {
      if (again) await w.start();
      await w.run();
      assert.deepEqual([w.charged(id, 'anchor'), w.record(id, 'anchor').settlements.length, w.charged(id, 'payment'), w.gate(id)], [0n, 1, full.payment, 'open'], name);
    }
  }
});

test('an order record whose intent was never claimed gets its amount back exactly once', async t => {
  // The client drops the intent before the first run after the cancel, after it, or not at all.
  for (const drop of ['before', 'after', 'never']) {
    const {w, id} = await endedStart(t, {intent: 'unclaimed', slot: 'approved'}), charged = w.spent();
    assert.deepEqual([w.charged(id, 'anchor'), w.charged(id, 'payment')], [full.anchor, full.payment], drop);
    if (drop === 'before') w.dropIntent(id);
    await assert.doesNotReject(w.run(), drop);
    assert.deepEqual([w.charged(id, 'anchor'), charged - w.spent(), w.gate()], [0n, 20n * dem, 'open'], `the intent is dropped: ${drop}`);
    const after = w.bytes(), [{id: settlementId}] = w.record(id, 'anchor').settlements;
    if (drop === 'after') w.dropIntent(id);
    for (const again of [false, true]) {
      if (again) await w.start();
      await w.run();
      assert.deepEqual([w.bytes(), w.record(id, 'anchor').settlements.map(row => row.id), w.intents(id).map(row => row.state)], [after, [settlementId], ['done']], `${drop}, after a restart: ${again}`);
    }
  }
  // A dropped intent may follow cancellation. An empty release refusal leaves the anchor reserved.
  const {w, id} = await endedStart(t, {intent: 'unclaimed'}), before = w.bytes();
  w.ops().record(id, 'protocol_wallet_anchor_release_refused', {});
  await w.run();
  assert.deepEqual([w.bytes(), w.charged(id, 'anchor')], [before, full.anchor]);
});

test('possible sends are judged per signed artifact, and an unknown payment keeps its whole charge', async t => {
  const w = await world(t), id = await w.buy('one');
  await w.bind(id, 'payment');
  await w.records(id, 'payment', [['p1', 'dispatch-started']], {artifact: 'x', named: true});
  await w.records(id, 'payment', [['p1', 'signed']], {artifact: 'y', named: true});
  // The same pass ID in another artifact: together the two histories would read as held back.
  await w.records(id, 'payment', [['p1', 'dispatch-started'], ['p1', 'dispatch-withheld']], {artifact: 'y', named: true});
  const rows = await inScope(w, id, 'payment', ({readChecked}) => readChecked()), groups = Object.values(Object.groupBy(rows, row => row.artifactHash)).map(group => classifyDispatchHistory(group).status);
  assert.deepEqual([groups.sort(), classifyDispatchHistory(rows).status], [['earlier-possible', 'never-transmitted'], 'never-transmitted']);
  const before = w.bytes();
  await w.run();
  assert.equal(w.gate(id), PAYMENT_OPEN, 'the payment is unknown');
  assert.deepEqual([w.charged(id, 'payment'), w.charged(id, 'anchor'), w.bytes()], [full.payment, full.anchor, before]);
  // A record of a kind nobody knows counts for both writes.
  const other = await w.buy('other', {bindAnchor: false});
  w.effects = raw(() => [{artifactHash: 'a'.repeat(64), passId: 'p1', state: 'dispatch-started', kind: 'new'}]);
  w.answer = w.unavailable;
  await w.run();
  assert.deepEqual([w.reconciliation.heldStep(other), w.charged(other, 'payment')], [PAYMENT_OPEN, full.payment]);
});

test("an issued payment is released only by the chain's answer for that exact transaction", async t => {
  const {w, id, other, hash} = await paid(t);
  await w.run();
  assert.equal(w.gate(id), PAYMENT_OPEN);
  await w.land(id, hash);
  const before = w.saved(), {signatures, broadcasts} = w.transport;
  await w.run();
  const after = w.saved(), [intent] = w.intents(id);
  assert.equal(intent.settlementId, `${id}:payment:${w.readers.history(id).length}:executed`);
  assert.deepEqual(after, {...before, revision: before.revision + 3, settlementIntents: [intent], entries: {...before.entries, [id]: {...before.entries[id], payment: 'done'}}});
  assert.deepEqual([w.charged(id, 'payment'), w.record(id, 'payment').settlements.length, intent.state], [full.payment, 1, 'done']);
  const bytes = w.bytes();
  await w.start();
  await w.run();
  assert.deepEqual([w.bytes(), w.entry(id).payment, w.gate(id)], [bytes, 'done', 'open']);
  await assert.rejects(w.payEntry(id), {...payRefused, field: 'payment'});
  await w.setPayment(other, 'issued');
  assert.equal(w.entry(other).payment, 'issued');
  assert.deepEqual([w.transport.signatures, w.transport.broadcasts], [signatures, broadcasts]);
});

test('nothing but the payment itself settles an issued payment', async t => {
  const taken = {
    /** Another executed transfer at the payment's nonce, and a client that calls the payment unused for it. */
    async 'another executed transaction at the nonce'(w, id) {
      const coords = w.store.coordinates.get(id), slot = 'e'.repeat(64), from = w.wallet.address, payee = `0x${'9'.repeat(64)}`;
      w.native.state.transfers.set(slot, {observation: {status: 'included', txHash: slot, payer: from, payee, amountOs: '1', blockNumber: 9},
        body: {hash: slot, status: 'confirmed', blockNumber: 9, content: {type: 'native', from, from_ed25519_address: from, to: payee, amount: '1', nonce: coords.expectedNonce}}});
      w.native.state.nonce = coords.expectedNonce;
      w.native.chain.findTransferAtNonce = async () => ({status: 'found', hash: slot});
      assert.equal((await w.ports.passiveVerification(id, 'payment')).status, 'unused');
    },
    async 'another transaction at the nonce, listed as failed'(w, id) {
      const coords = w.store.coordinates.get(id);
      w.native.state.nonce = coords.expectedNonce;
      w.native.chain.findTransferAtNonce = async () => ({status: 'found', hash: 'e'.repeat(64)});
      w.native.state.transfers.set('e'.repeat(64), {observation: {status: 'failed', txHash: 'e'.repeat(64)}, body: {hash: 'e'.repeat(64), status: 'failed', content: {nonce: coords.expectedNonce}}});
    },
    async "the payment's own hash, listed as failed"(w, id, hash) {
      w.native.state.transfers.set(hash, {observation: {status: 'failed', txHash: hash}, body: {hash, status: 'failed', content: {nonce: w.nonceOf(id)}}});
    },
  };
  for (const [name, change] of Object.entries(taken)) {
    const {w, id, other, hash} = await paid(t, {nonceSlotProof: 'account'});
    await change(w, id, hash);
    const before = w.bytes();
    for (const again of [false, true]) {
      if (again) await w.start();
      await w.run();
      assert.equal(w.gate(id), PAYMENT_OPEN, name);
      await stillHeld(w, id, other, before, name);
    }
  }
  const refused = await paid(t, {}, {states: CONFIRM_REFUSED, reported: false}), before = refused.w.bytes();
  endCancelled(refused.w, refused.id);
  for (const again of [false, true]) {
    if (again) await refused.w.start();
    await refused.w.run();
    assert.equal(refused.w.gate(refused.id), PAYMENT_OPEN);
    await stillHeld(refused.w, refused.id, refused.other, before, 'a refused confirm, then a cancel');
  }
});

test('elapsed time never releases an issued payment', async t => {
  const {w, id, other} = await paid(t);
  w.answer = w.unavailable;
  const before = w.bytes();
  for (const hours of [1, 25, 400 * 24]) {
    w.clock.offset += hours * HOUR;
    await w.start();
    await w.run();
    assert.equal(w.gate(id), PAYMENT_OPEN);
    await stillHeld(w, id, other, before, `after ${hours} hours`);
  }
  assert.doesNotMatch(source('reconcile.mjs'), /\b(?:setTimeout|setInterval|setImmediate|Date)\b/);
});

test('a missing answer never releases an issued payment', async t => {
  const {w, id, other} = await paid(t), before = w.bytes(), answers = {
    'nothing but a reported hash': null, unavailable: w.unavailable, 'no answer': () => undefined, null: () => null, 'an unknown status': () => ({...w.verified(id), status: 'paid'}),
    'a throw': () => { throw Error('read failed'); }, 'a timeout': async () => { throw new DOMException('timeout', 'TimeoutError'); }, 'an unused nonce': w.unused,
    'an answer for another purchase': () => w.verified(other),
  };
  for (const [name, answer] of Object.entries(answers)) {
    await w.start();
    w.answer = answer;
    await w.run();
    assert.equal(w.gate(id), PAYMENT_OPEN, name);
    await stillHeld(w, id, other, before, name);
  }
  // The answer arrives after the wallet lock was given up.
  let reached, answer;
  const asked = new Promise(resolve => { reached = resolve; });
  w.answer = () => new Promise(resolve => { answer = resolve; reached(); });
  let running;
  await w.locked(async owner => { running = w.reconciliation.run(owner); running.catch(() => {}); await asked; });
  answer(w.verified(id));
  await assert.rejects(running, ownerRequired);
  assert.equal(w.gate(id), 'run-incomplete');
  await stillHeld(w, id, other, before, 'a late answer');
});

test("a person's click never releases an issued payment", async t => {
  const {w, id, other} = await paid(t, {}, {reported: false});
  w.answer = w.unavailable;
  await w.run();
  const before = w.bytes(), cancel = () => w.service.cancel({accountId: w.accountId, operationId: id});
  for (let click = 0; click < 2; click++) {
    assert.equal((await cancel()).cancelled, false);
    await w.run({purchaseId: id});
    await stillHeld(w, id, other, before, 'a cancel that was not done');
  }
  endCancelled(w, id);
  for (let click = 0; click < 2; click++) {
    await assert.rejects(cancel());
    assert.equal(await w.run({purchaseId: id}), 'pending');
    await stillHeld(w, id, other, before, 'a durable cancel');
  }
  await inScope(w, id, 'payment', async (history, owner) => {
    for (const outcome of [{kind: 'executed', feeOs: ceiling}, {kind: 'failed-unused', feeOs: 0n, evidence: {}}, {kind: 'revoked', bindingClosedRevision: 0, clientOperation: 'cancelled'}]) {
      const isProven = () => w.evidence.isVerifiedEvidence(outcome, w.binding(id, 'payment'));
      await assert.rejects(w.journal.releaseIssuedPayment(owner, {purchaseId: id, to: 'done', expectedRevision: w.saved().revision, isProven}), held, outcome.kind);
    }
  });
  await stillHeld(w, id, other, before, 'a hand-made result');
});

test('a release checks its owner, revision, target, entry and proof before any write', async t => {
  const {w, id, other} = await paid(t), {revision} = w.saved(), before = w.bytes(), good = {purchaseId: id, to: 'done', expectedRevision: revision, isProven: () => true};
  let ended, asked = 0;
  await w.locked(async owner => {
    ended = owner;
    const refuses = async (more, expected, name) => {
      await assert.rejects(w.journal.releaseIssuedPayment(owner, {...good, ...more}), expected, name);
      assert.deepEqual([w.bytes(), w.journal.liveView().revision], [before, revision], name);
    };
    await assert.rejects(w.journal.releaseIssuedPayment({}, good), ownerRequired);
    await assert.rejects(w.journal.releaseIssuedPayment(undefined, good), ownerRequired);
    for (const expectedRevision of [revision - 1, revision + 1, undefined, null, String(revision)]) await refuses({expectedRevision, isProven: () => { asked++; return true; }}, conflict, `revision ${expectedRevision}`);
    // Another nonce or any other proof that the payment failed is no result, so `failed` is refused too.
    for (const to of ['failed', 'issued', 'approved', 'paid', undefined]) await refuses({to, isProven: () => { asked++; return true; }}, held, `to ${to}`);
    for (const wrong of [other, purchaseId('unknown'), '__proto__', undefined]) await refuses({purchaseId: wrong}, held, `purchase ${wrong}`);
    assert.equal(asked, 0);
    for (const [name, isProven] of Object.entries({missing: undefined, 'a promise': async () => true, one: () => 1, false: () => false, 'a throw': () => { throw Error('proof'); }, 'no function': true}))
      await refuses({isProven}, held, `proof: ${name}`);
    for (const change of [document => { document.entries[id].payment = 'done'; }, document => { delete document.entries[id]; document.active = null; }]) {
      await assert.rejects(w.journal.updateUnderOwner(owner, change), held);
      await assert.rejects(w.journal.update(change, {expectedRevision: revision, owner}), held);
    }
  });
  await assert.rejects(w.journal.releaseIssuedPayment(ended, good), ownerRequired);
  await w.journal.read();
  await assert.rejects(w.journal.update(document => { document.entries[id].payment = 'done'; }), held);
  assert.deepEqual(w.bytes(), before);
  // No payment is issued at all, so no held entry stands in the way.
  const free = await world(t), waiting = await free.buy('one'), untouched = free.bytes();
  await assert.rejects(free.locked(owner => free.journal.releaseIssuedPayment(owner, {...good, purchaseId: waiting, expectedRevision: free.saved().revision})), held, 'an entry that is not issued');
  assert.deepEqual(free.bytes(), untouched);
  // The owner ends between the call and the write.
  let lateRelease;
  await w.locked(owner => { lateRelease = w.journal.releaseIssuedPayment(owner, good); lateRelease.catch(() => {}); });
  await lateRelease.then(() => assert.equal(w.entry(id).payment, 'done'), error => { assert.equal(error.code, ownerRequired.code); assert.deepEqual(w.bytes(), before); });
});

test('an issued anchor and an issued payment without a bound write stay held', async t => {
  const w = await world(t), id = await w.buy('anchor', {anchor: SENT});
  await w.edit(document => { document.entries[id].agreementAnchor = 'issued'; document.active = id; });
  assert.notEqual(w.entry(id).payment, 'issued');
  w.answer = (purchase, stage) => ({...w.verified(purchase), stage});
  let before = w.bytes();
  await w.run();
  assert.deepEqual([w.gate(id), w.bytes()], [ANCHOR_OPEN, before]);
  const free = await world(t), unbound = await free.buy('unbound', {bindAnchor: false});
  await free.setPayment(unbound, 'issued');
  free.answer = free.verified;
  before = free.bytes();
  await free.run();
  assert.deepEqual([free.gate(unbound), free.bytes(), free.entry(unbound).payment], [PAYMENT_OPEN, before, 'issued']);
  assert.equal(await free.run({purchaseId: unbound}), 'pending');
  assert.deepEqual(free.bytes(), before);
});

test('an anchor that may have been sent before the start keeps its charge and holds the purchase', async t => {
  // The history of the purchase's ID shows the CREATE only when its pass named the purchase.
  for (const named of [false, true]) {
    const w = await world(t), id = await w.buy('one', {anchor: SENT, named}), before = w.bytes(), {signatures, broadcasts} = w.transport;
    for (const status of ['unavailable', 'verified', 'unused']) {
      const name = `${status}, named: ${named}`;
      await w.start();
      w.answer = (purchase, stage) => ({...(status === 'unused' ? w.unused(purchase) : w.verified(purchase)), status, stage});
      await w.run();
      assert.deepEqual([w.gate(id), w.gate(), w.reconciliation.heldStep(id)], [ANCHOR_OPEN, ANCHOR_OPEN, ANCHOR_OPEN], name);
      assert.deepEqual([w.bytes(), w.charged(id, 'anchor')], [before, full.anchor], name);
    }
    assert.deepEqual([w.transport.signatures, w.transport.broadcasts], [signatures, broadcasts]);
    // Its payment still settles and is released.
    const hash = await w.pay(id);
    await w.land(id, hash);
    w.answer = null;
    await w.start();
    await w.run();
    assert.deepEqual([w.entry(id).payment, w.gate(id), w.charged(id, 'anchor'), w.record(id, 'anchor').settlements], ['done', ANCHOR_OPEN, full.anchor, []]);
  }
});

test('a debit the client does not know, or a settlement no binding explains, stops every purchase', async t => {
  const settledElsewhere = w => id => w.edit(document => { document.reservations.find(row => row.purchaseId === id && row.stage === 'payment').binding.operationId = purchaseId('elsewhere'); });
  for (const [name, change] of Object.entries({
    'no operation': async (w, id) => { const {operation} = w.ports; w.ports.operation = asked => asked === id ? null : operation(asked); },
    'another operation': async (w, id) => settledElsewhere(w)(id),
  })) {
    const {w, id, other, hash} = await paid(t);
    await w.land(id, hash);
    await w.run();
    assert.equal(w.record(id, 'payment').settlements.length, 1);
    await w.start();
    await change(w, id);
    const before = w.bytes();
    for (let time = 0; time < 2; time++) {
      await assert.rejects(w.run(), withheld, name);
      assert.deepEqual([w.gate(id), w.gate(other), w.gate(), w.bytes()], [...Array(3).fill('orphan-settlement'), before], name);
    }
  }
});

test('a reservation the ledger does not know is held, keeps its charge, and is no unknown settlement', async t => {
  const w = await world(t), id = await w.buy('one'), other = await w.buy('other');
  await w.edit(document => {
    document.reservations.push({stage: 'payment', key: JSON.stringify([purchaseId('intent'), 'payment']), purchaseId: purchaseId('intent'), intentId: 'intent', state: 'open',
      parts: {priceOs: '1', networkFeeOs: '1', storageFeeOs: '0'}});
    document.settlementIntents = [{stage: 'payment', key: JSON.stringify([id, 'payment']), purchaseId: id, intentId: 'cut', settlementId: 'cut', release: true,
      retained: {priceOs: '0', networkFeeOs: '0', storageFeeOs: '0'}, historySeq: 1, expectedRevision: 1, state: 'open'}];
  });
  const before = w.bytes();
  await w.run();
  assert.deepEqual([w.gate(purchaseId('intent')), w.gate(id), w.gate(other)], [UNMATCHED, UNMATCHED, 'open']);
  assert.equal(await w.run({purchaseId: id}), undefined);
  assert.deepEqual([w.gate(id), w.charged(id, 'payment'), w.bytes()], [UNMATCHED, full.payment, before]);
});

test('a newer client event or journal write stops the settlement, and three of them hold the purchase', async t => {
  assert.equal(SETTLEMENT_RETRY_LIMIT, 3);
  for (const [name, change] of [['a client event', (w, id) => w.ops().record(id, 'setup', {})], ['a journal write', (w, id, owner) => w.journal.updateUnderOwner(owner, () => {})]]) {
    const {w, id, hash} = await paid(t);
    await w.land(id, hash);
    let left = Infinity, owner;
    w.answer = async asked => { if (left-- > 0) await change(w, asked, owner); return w.verified(asked); };
    const run = (...scope) => w.locked(live => { owner = live; return w.reconciliation.run(live, ...scope); });
    const [ledger] = w.bytes();
    await run();
    assert.deepEqual([w.gate(id), w.bytes()[0], w.intents(id), w.entry(id).payment], [EXHAUSTED, ledger, [], 'issued'], name);
    assert.equal(w.seen.filter(([kind]) => kind === 'passive').length, SETTLEMENT_RETRY_LIMIT, name);
    assert.equal(await run({purchaseId: id}), 'pending', name);
    assert.deepEqual([w.gate(id), w.bytes()[0]], [EXHAUSTED, ledger], name);
    left = 1;
    assert.equal(await run({purchaseId: id}), undefined, name);
    assert.deepEqual([w.gate(id), w.entry(id).payment, w.record(id, 'payment').settlements.length], ['open', 'done', 1], name);
  }
});

test('a dispatch record written after the classification stops that settlement, and the next run settles once', async t => {
  const w = await world(t), id = await w.buy('one'), rows = [{artifactHash: 'a'.repeat(64), passId: 'p1', state: 'signed', kind: 'native'}];
  await w.bind(id, 'payment');
  await w.service.cancel({accountId: w.accountId, operationId: id});
  let calls = 0, reads = 0;
  await w.start('state', {lane: lane => ({settleStage: (...args) => { calls++; return lane.settleStage(...args); }})});
  w.effects = (asked, stage, work) => work({records: [], laneOwner: {}, async readChecked() {
    if (stage === 'payment' && ++reads === 2) rows.push({artifactHash: 'b'.repeat(64), passId: 'p1', state: 'signed', kind: 'native'});
    return stage === 'payment' ? [...rows] : [{artifactHash: 'c'.repeat(64), passId: 'p1', state: 'confirm-started', kind: 'create'}];
  }});
  const before = w.bytes();
  await w.run();
  assert.deepEqual([calls, w.bytes(), w.gate(id)], [0, before, EXHAUSTED]);
  await w.run();
  assert.deepEqual([calls, w.charged(id, 'payment'), w.record(id, 'payment').settlements.length, w.gate(id)], [1, 0n, 1, 'open']);

  // The client's own history refuses the same race at its end.
  const real = await paid(t);
  await real.w.land(real.id, real.hash);
  real.w.answer = async asked => { await real.w.records(asked, 'payment', [['p9', 'signed']], {artifact: 'late', named: true}); return real.w.verified(asked); };
  const kept = real.w.bytes();
  await assert.rejects(real.w.run(), code('eb_history_unavailable'));
  assert.deepEqual([real.w.bytes(), real.w.gate(real.id)], [kept, 'run-incomplete']);
  real.w.answer = null;
  await real.w.run();
  assert.deepEqual([real.w.record(real.id, 'payment').settlements.length, real.w.entry(real.id).payment], [1, 'done']);
});

test('a slow journal write keeps the scope, the wallet history and the lock open until the settlement is saved', async t => {
  const {w, id, hash} = await paid(t);
  await w.land(id, hash);
  const order = [];
  await w.start('state', {lane: lane => ({async settleStage(...args) {
    await new Promise(resolve => setTimeout(resolve, 30));
    const settled = await lane.settleStage(...args);
    order.push('settled');
    return settled;
  }})});
  w.effects = async (asked, stage, work) => { const result = await w.checked(asked, stage, work); if (asked === id && stage === 'payment') order.push('history closed'); return result; };
  await w.locked(async owner => { await w.reconciliation.run(owner); order.push('run ended'); });
  assert.deepEqual(order, ['settled', 'history closed', 'run ended']);
  assert.equal(w.entry(id).payment, 'done');
});

test('a dead lock stops the run, changes nothing, and grants nothing until a person removes it', async t => {
  const {w, id, hash} = await paid(t), lock = `${w.keystoreRealPath}.purchase-lock`, ledgerLock = `${w.ledgerFile}.lock`;
  await w.land(id, hash);
  assert.equal(w.gate(), 'run-incomplete');
  const before = w.bytes();
  for (const [path, refusal] of [[lock, 'journal_locked'], [ledgerLock, 'purchase_budget_locked_reconcile_before_retry']]) {
    writeFileSync(path, 'dead');
    await assert.rejects(w.run(), code(refusal));
    assert.deepEqual([w.gate(), w.gate(id), w.bytes(), readFileSync(path, 'utf8')], ['run-incomplete', 'run-incomplete', before, 'dead'], refusal);
    unlinkSync(path);
  }
  await w.run();
  assert.deepEqual([w.gate(id), w.entry(id).payment], ['open', 'done']);
});

test("the ledger's own verdict stops the run, whatever its records say one by one", async t => {
  for (const order of [['first', 'second'], ['second', 'first']]) {
    const w = await world(t);
    for (const key of order) await w.buy(key);
    const ledger = JSON.parse(readFileSync(w.ledgerFile, 'utf8')), [day] = Object.keys(ledger.days);
    ledger.days[day] = String(full.anchor + full.payment);
    writeFileSync(w.ledgerFile, JSON.stringify(ledger));
    const before = w.bytes();
    for (const again of [false, true]) {
      if (again) await w.start();
      await assert.rejects(w.run(), withheld);
      assert.deepEqual([w.gate(), w.bytes(), w.transport.signatures], ['run-incomplete', before, 0]);
    }
  }
});

test('declining one purchase never holds another', async t => {
  for (const keys of [['a', 'b'], ['b', 'a']]) {
    const w = await world(t), ids = {}, calls = [];
    await w.start('state', {lane: lane => ({reconcileAtOpen: (...args) => { calls.push('all'); return lane.reconcileAtOpen(...args); }})});
    await w.run();
    for (const key of keys) ids[key] = await w.buy(key, {anchor: SENT});
    assert.equal(w.gate(ids.b), 'open');
    const hash = await w.pay(ids.b);
    await w.land(ids.b, hash);
    assert.equal(await w.run({purchaseId: ids.b}), undefined);
    await w.bind(ids.a, 'payment', 99);
    assert.equal((await w.service.cancel({accountId: w.accountId, operationId: ids.a})).cancelled, true);
    const rows = () => { const {reservations, settlementIntents, entries} = w.saved(), own = row => row.purchaseId === ids.b; return [reservations.filter(own), settlementIntents.filter(own), entries[ids.b], w.record(ids.b, 'anchor'), w.record(ids.b, 'payment')]; };
    const before = rows();
    w.seen.length = calls.length = 0;
    assert.equal(await w.run({purchaseId: ids.a}), undefined);
    // The ended purchase holds itself: its order record was issued and is neither closed nor read back.
    assert.deepEqual([w.gate(ids.b), w.gate(ids.a)], ['open', 'anchor-readback-unavailable']);
    assert.deepEqual([w.charged(ids.a, 'payment'), w.charged(ids.a, 'anchor'), w.record(ids.a, 'payment').settlements.length], [0n, full.anchor, 1]);
    assert.deepEqual([calls, w.seen.filter(([, id]) => id !== ids.a), rows()], [[], [], before]);
  }
});

/** Purchase q was cancelled with its payment bound and never sent. Purchase p, reserved after it, has paid. */
async function cancelledBeforePaid(t) {
  const w = await world(t), q = await w.buy('q');
  await w.bind(q, 'payment', 99);
  assert.equal((await w.service.cancel({accountId: w.accountId, operationId: q})).cancelled, true);
  const p = await w.buy('p'), hash = await w.pay(p);
  return {w, q, p, hash};
}

test('a revocation the full journal refuses keeps its charge, and the run still reads the next purchase back', async t => {
  const {w, q, p, hash} = await cancelledBeforePaid(t);
  await w.fill(p);
  await w.land(p, hash);
  const order = () => [...new Set(w.seen.filter(([kind, , stage]) => kind === 'effects' && stage === 'payment').map(([, id]) => id))].filter(id => [q, p].includes(id));
  await assert.doesNotReject(w.run(), 'one refused revocation does not stop the run');
  assert.deepEqual(order(), [q, p]);
  assert.deepEqual([w.entry(p).payment, w.record(p, 'payment').settlements.length, w.reconciliation.heldStep(p)], ['done', 1, null]);
  assert.deepEqual([w.charged(q, 'payment'), w.record(q, 'payment').settlements, w.intents(q), w.reconciliation.heldStep(q)], [full.payment, [], [], null]);
  // With the payment settled the journal has room again, and the next run frees what was never sent.
  await w.run();
  assert.deepEqual([w.charged(q, 'payment'), w.record(q, 'payment').settlements.length, w.intents(q).map(row => row.state)], [0n, 1, ['done']]);
});

test('any other refusal of a settlement still ends the run', async t => {
  const {w, q, p, hash} = await cancelledBeforePaid(t);
  await w.land(p, hash);
  for (const [name, id, refused] of [['another error of a revocation', q, 'disk_failed'], ['a full journal for a payment that was found', p, 'purchase_history_full']]) {
    await w.start('state', {lane: lane => ({settleStage: async (owner, request) => { if (request.purchaseId === id) throw Object.assign(Error(refused), {code: refused}); return lane.settleStage(owner, request); }})});
    await assert.rejects(w.run(), code(refused), name);
    assert.deepEqual([w.gate(id), w.gate(), w.entry(p).payment, w.record(id, 'payment').settlements], ['run-incomplete', 'run-incomplete', 'issued', []], name);
  }
});

test('a payment stays issued while the lane does not answer with its released stage', async t => {
  const {w, id, hash} = await paid(t);
  await w.land(id, hash);
  await w.start('state', {lane: () => ({settleStage: async () => w.record(id, 'payment')})});
  const before = w.bytes();
  await w.run();
  assert.equal(w.entry(id).payment, 'issued');
  assert.deepEqual([w.gate(id), w.bytes(), await w.run({purchaseId: id})], [PAYMENT_OPEN, before, 'pending']);
});

test('an issued payment that only its entry names is held', async t => {
  const w = await world(t), id = purchaseId('alone');
  await w.edit(document => { document.entries[id] = fullEntry(id, {payment: 'issued'}); document.active = id; });
  const {reservations = [], settlementIntents = []} = w.saved(), before = w.bytes();
  assert.deepEqual([reservations, settlementIntents, w.record(id, 'payment') ?? null], [[], [], null]);
  await w.run();
  assert.deepEqual([w.gate(id), w.gate(), w.bytes()], [PAYMENT_OPEN, PAYMENT_OPEN, before]);
});

test('a run for one purchase finishes a revocation that stopped before its done mark', async t => {
  const w = await world(t), id = await w.buy('one');
  await w.run();
  await w.bind(id, 'payment');
  assert.equal((await w.service.cancel({accountId: w.accountId, operationId: id})).cancelled, true);
  const {settle} = w.ledger, states = () => w.intents(id).map(row => row.state);
  w.ledger.settle = (...args) => { settle.apply(w.ledger, args); throw Object.assign(Error('stopped'), {code: 'stopped'}); };
  await w.run({purchaseId: id});
  assert.deepEqual([w.gate(id), w.charged(id, 'payment'), states()], [UNMATCHED, 0n, ['open']]);
  w.ledger.settle = settle;
  const [ledger] = w.bytes();
  assert.equal(await w.run({purchaseId: id}), undefined);
  assert.deepEqual([states(), w.gate(id), w.record(id, 'payment').settlements.length, w.bytes()[0]], [['done'], 'open', 1, ledger]);
});

test('a run without a purchase is refused once serving has begun', async t => {
  const w = await world(t), id = await w.buy('one');
  const wrong = [undefined, null, {}, {purchaseId: undefined}, {purchaseId: 'one'}, {purchaseId: id, all: true}, id, [id]];
  const refuses = async (scope, expected) => {
    const before = [w.bytes(), w.gate()];
    w.seen.length = 0;
    await assert.rejects(w.run(...scope), expected);
    assert.deepEqual([[w.bytes(), w.gate()], w.seen], [before, []]);
  };
  for (const scope of wrong) await refuses([scope], scopeRequired);
  await refuses([{purchaseId: id}], code('purchase_reconciliation_incomplete'));
  await w.run();
  assert.equal(w.gate(), 'open');
  for (const bad of [undefined, null, 'one', 7]) assert.equal(w.gate(bad), 'purchase-id-invalid');
  await w.run();
  assert.equal(w.gate(purchaseId('new')), 'open');
  await refuses([], scopeRequired);
  for (const scope of wrong) await refuses([scope], scopeRequired);
  assert.equal(await w.run({purchaseId: id}), undefined);
  // The refusal comes back as a rejection, never as a throw.
  await assert.rejects(w.reconciliation.run(), scopeRequired);
});

test('asking for the step of a purchase changes nothing and starts nothing', async t => {
  const w = await world(t), heldId = await w.buy('held', {anchor: SENT}), free = await w.buy('free'), before = w.bytes(), {heldStep} = w.reconciliation;
  assert.deepEqual([heldStep(heldId), heldStep(free), w.gate(), w.seen], [null, null, 'run-incomplete', []]);
  await assert.doesNotReject(w.run(), 'asking before the first run does not begin serving');
  w.seen.length = 0;
  for (let time = 0; time < 2; time++) assert.deepEqual([heldStep(heldId), heldStep(free), heldStep('unknown'), heldStep()], [ANCHOR_OPEN, null, null, null]);
  assert.deepEqual([w.seen, w.bytes()], [[], before]);
  await assert.doesNotReject(w.run(), 'nothing was served, so a run over every purchase is still allowed');
  assert.equal(heldStep(heldId), ANCHOR_OPEN);
});

test('a run reports its result and its failure, and a failed one holds only its own purchase', async t => {
  const {w, id, other, hash} = await paid(t);
  await assert.rejects(w.run({purchaseId: id}), code('purchase_reconciliation_incomplete'));
  assert.equal(await w.run(), undefined);
  assert.equal(await w.run({purchaseId: other}), undefined);
  assert.equal(await w.run({purchaseId: id}), 'pending');
  assert.equal(w.gate(id), PAYMENT_OPEN);
  // The write of the settlement fails, before and after its place in the ledger.
  await w.land(id, hash);
  const {settle} = w.ledger, fail = Object.assign(Error('disk'), {code: 'disk_failed'});
  w.ledger.settle = () => { throw fail; };
  await assert.rejects(w.run({purchaseId: id}), code('disk_failed'));
  assert.deepEqual([w.gate(id), w.gate(other), w.entry(id).payment], ['run-incomplete', 'open', 'issued']);
  w.ledger.settle = settle;
  // The hold of the first run comes back, because the answer is missing again.
  w.answer = w.unavailable;
  assert.equal(await w.run({purchaseId: id}), 'pending');
  assert.equal(w.gate(id), PAYMENT_OPEN);
  w.answer = null;
  assert.equal(await w.run({purchaseId: id}), undefined);
  assert.deepEqual([w.gate(id), w.record(id, 'payment').settlements.length, w.entry(id).payment], ['open', 1, 'done']);
  // A settlement no binding explains holds this purchase alone.
  const {operation} = w.ports;
  w.ports.operation = asked => asked === id ? null : operation(asked);
  await assert.rejects(w.run({purchaseId: id}), withheld);
  assert.deepEqual([w.gate(id), w.gate(other), w.gate()], ['orphan-settlement', 'open', 'orphan-settlement']);
  w.ports.operation = operation;
  await w.run({purchaseId: id});
  assert.equal(w.gate(id), 'open');
  // A run over every purchase that fails closes the gate for all of them until one completes.
  const fresh = await world(t), one = await fresh.buy('one');
  await fresh.run();
  const {history} = fresh.ports;
  fresh.ports.history = () => { throw fail; };
  await assert.rejects(fresh.run(), code('disk_failed'));
  assert.equal(fresh.gate(one), 'run-incomplete');
  await assert.rejects(fresh.run({purchaseId: one}), code('purchase_reconciliation_incomplete'));
  fresh.ports.history = history;
  await fresh.run();
  assert.equal(fresh.gate(one), 'open');
});

test('two runs for one purchase while the answer is missing give one payment', async t => {
  const w = await world(t), id = await w.buy('one'), other = await w.buy('other');
  await w.run();
  const hash = await w.pay(id), before = w.bytes(), once = () => assert.deepEqual([w.transport.signatures, w.transport.broadcasts], [1, 1]);
  assert.equal(w.gate(id), 'open');
  for (let time = 0; time < 2; time++) assert.equal(await w.run({purchaseId: id}), 'pending');
  assert.deepEqual([w.gate(id), w.gate(other), w.bytes()], ['open', 'open', before]);
  // Two calls at the same time share one run and get one answer.
  w.seen.length = 0;
  const both = await w.locked(owner => Promise.all([w.reconciliation.run(owner, {purchaseId: id}), w.reconciliation.run(owner, {purchaseId: id})]));
  assert.deepEqual([both, w.seen.filter(([kind]) => kind === 'passive').length], [['pending', 'pending'], 1]);
  assert.deepEqual([w.gate(id), w.gate(other), w.bytes()], ['open', 'open', before]);
  await assert.rejects(w.payEntry(id), payRefused);
  await assert.rejects(w.setPayment(other, 'issued'), held);
  once();
  // Runs for two purchases wait for each other.
  assert.deepEqual(await w.locked(owner => Promise.all([id, other].map(purchase => w.reconciliation.run(owner, {purchaseId: purchase})))), ['pending', undefined]);
  await w.land(id, hash);
  assert.equal(await w.run({purchaseId: id}), undefined);
  assert.deepEqual([w.entry(id).payment, w.record(id, 'payment').settlements.length], ['done', 1]);
  once();
  await w.setPayment(other, 'issued');
  assert.equal(w.entry(other).payment, 'issued');
});

/** Both approvals of purchase `id` and its payment request, claimed or only approved, saved by the shipped transitions. */
async function keepPayment(w, id, isClaimed = true) {
  const slot = '2:payment', {approval1, approval2} = approvalsOf(id), change = transition => w.locked(owner => w.journal.updateApprovals(owner, transition));
  await change(section => addIntent(addBinding(addBinding(section, {purchaseId: id, approval: 1, binding: approval1}), {purchaseId: id, approval: 2, binding: approval2}), {purchaseId: id, slot, kept: keptRequest(paidRequest(id, 'payment'))}));
  if (isClaimed) await change(section => markIssued(section, {purchaseId: id, slot}));
}
const closedOf = (w, id) => [1, 2].map(approval => w.saved().approvals[id][approval].closed);

test('both approvals close once: when the payment is settled here and the client saved it as verified', async t => {
  const {w, id, hash} = await paid(t), verify = () => w.service.protocolRecheck({operationId: id, token: w.readers.token(id)});
  await keepPayment(w, id);
  await w.run();
  assert.deepEqual([w.entry(id).payment, closedOf(w, id)], ['issued', [false, false]], 'no result');
  await w.land(id, hash);
  await w.run();
  assert.deepEqual([w.entry(id).payment, closedOf(w, id)], ['done', [false, false]], 'the client has not saved it as verified yet');
  await verify();
  assert.equal(w.readers.operation(id).status, 'settled_verified');
  // The next start closes what an earlier one could not.
  await w.start();
  const {revision} = w.saved(), {intents, charged} = w, amounts = () => [intents(id), charged(id, 'payment')], before = amounts();
  await w.run();
  const {1: first, 2: second} = w.saved().approvals[id];
  assert.deepEqual([first.closed, first.closedRevision, second.closed, second.closedRevision], [true, revision + 1, true, revision + 2], 'each close is one save');
  assert.equal(w.saved().useIntents[id]['2:payment'].writeState, 'issued');
  assert.deepEqual(amounts(), before, 'the close moves no amount');
  const files = w.bytes();
  await w.run();
  await w.run({purchaseId: id});
  assert.deepEqual(w.bytes(), files, 'a repeat saves nothing');
});

test('both approvals stay open while the wallet has no accepted proof, whatever the client saved', async t => {
  const {w, id, hash} = await paid(t);
  await keepPayment(w, id);
  await w.land(id, hash);
  await w.service.protocolRecheck({operationId: id, token: w.readers.token(id)});
  assert.equal(w.readers.operation(id).status, 'settled_verified');
  w.answer = () => w.unavailable(id);
  await w.run();
  assert.deepEqual([w.entry(id).payment, closedOf(w, id)], ['issued', [false, false]]);
  w.answer = null;
  await w.run({purchaseId: id});
  assert.deepEqual([w.entry(id).payment, closedOf(w, id)], ['done', [true, true]], 'all follow from the same proof, in one run');
});

test('the client is asked again only about a claimed payment without a result, and its failure is no failure of the start', async t => {
  const w = await world(t), {journal, ledger, lanes: lane, evidence: settlementEvidence} = w, asked = [], statusOf = new Map(), OUT = ['payment_handoff', 'broadcast_reported', 'payment_uncertain'];
  const service = {async protocolRecheck(request) { asked.push(request); throw Error('no answer'); }}, readers = {...w.ports, operation: id => ({id, status: statusOf.get(id)})};
  const {recheckPayments} = createReconciliation({journal, ledger, lane, readers, settlementEvidence, service, clock: Date, tokenOf: id => `token of ${id}`});
  // A payment that is only approved was not claimed, so it cannot be out.
  for (const [n, [status, isClaimed]] of [...OUT, 'agreement_pending', 'awaiting_approval', 'settled_verified', 'payment_mismatch', 'cancelled', 'a_status_added_later'].map(name => [name, true]).concat([['payment_handoff', false]]).entries()) {
    statusOf.set(idOf(n), status);
    await keepPayment(w, idOf(n), isClaimed);
  }
  const requestOf = id => ({operationId: id, token: `token of ${id}`}), out = OUT.map((_, n) => idOf(n)), before = w.bytes();
  assert.equal(await w.locked(owner => recheckPayments(owner)), undefined);
  assert.deepEqual(asked.splice(0), out.map(requestOf));
  for (const id of statusOf.keys()) await w.locked(owner => recheckPayments(owner, id));
  assert.deepEqual(asked, out.map(requestOf), 'one named purchase is asked about by the same rule');
  assert.deepEqual(w.bytes(), before, 'it saves nothing itself');
});

test('every write a run can cause is on the list, and only a run releases a payment', async () => {
  const READ = 'read', calls = {'lane.settleStage': 'settlement', 'lane.reconcileAtOpen': 'settlement', 'journal.releaseIssuedPayment': 'release after its settlement', 'lane.coverage': READ,
    'savedPurchases.getPurchase': READ, 'savedPurchases.savePurchase': 'the purchase row for a proven order',
    'journal.releaseIssuedAnchor': 'release after the order settlement',
    'journal.isInOwnerCallback': READ, 'journal.isLockLost': READ,
    'journal.update': 'save the settled refusal of a claimed order on stop',
    'journal.archiveApprovals': 'move closed paid approvals after settlement', 'lane.releasedStages': READ,
    'journal.updateUnderOwner': 'withheld confirmation proof and its review; the entry of a proven order and a failed payment after wallet ending proof',
    'journal.updateApprovals': 'the closing mark of an unsent order record, and its close; the close of the approvals of a paid purchase', 'journal.liveView': READ, 'journal.isLive': READ, 'journal.approvalView': READ, 'journal.archivedApproval': READ, 'ledger.keyedAll': READ, 'ledger.release': 'takes the lock of the ledger and finds nothing to change'};
  const text = source('reconcile.mjs');
  assert.deepEqual([...new Set([...text.matchAll(/\b((?:lane|journal|ledger|savedPurchases)\.\w+)\(/g)].map(([, name]) => name))].sort(), Object.keys(calls).sort());
  assert.equal(text.match(/savedPurchases\.savePurchase\(/g).length, 2);
  assert.equal(text.match(/journal\.updateUnderOwner\(/g).length, 4);
  assert.equal(text.match(/journal\.update\(/g).length, 1);
  assert.deepEqual(text.match(/ledger\.release\([^)]*\)/g), ["ledger.release('')"]);
  assert.ok(text.indexOf('await lane.settleStage(') < text.indexOf('await journal.releaseIssuedPayment('));
  assert.deepEqual(Object.keys(reconcileModule).sort(), ['SETTLEMENT_RETRY_LIMIT', 'createReconciliation', 'createSettlementEvidence', 'withSettlementHistory']);
  // Only the release of an unsent order record ends a purchase and lets the client give up its plan, each at one place. The recheck reads a payment again.
  assert.deepEqual(text.match(/\bservice\.\w+\(/g), ['service.cancel(', 'service.retireUnsentAgreementPlan(', 'service.protocolRecheck(']);
  assert.doesNotMatch(text.replace('service.cancel(', '').replace('service.protocolRecheck(', ''), /verifyDeal\b|\.prepare\(|\.approve\(|\.cancel\(|protocolRecheck|\bfetch\b/);
  const src = new URL('../../src/', import.meta.url);
  assert.deepEqual(readdirSync(src).filter(name => /releaseIssuedPayment/.test(readFileSync(new URL(name, src), 'utf8'))).sort(), ['journal.mjs', 'reconcile.mjs']);
});
