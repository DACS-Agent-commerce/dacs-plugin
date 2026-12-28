// A saved order record, a local approval journal and a checked wallet history. No network or signing.
import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {canonicalize, fixedPriceAgreementLogicalAddress, sha256Hex} from '@kynesyslabs/dacs';
import {agreementRequestHash} from '@kynesyslabs/dacs-client';
import {deriveStorageAddress} from '../../dist/storage_tx.js';
import {validateJournal} from '../../src/journal.mjs';
import {endingOf, KEPT, sayStart} from '../../src/outcomes.mjs';
import {createPurchaseGates} from '../../src/purchase-gates.mjs';
import {addIntent, keptRequest, markIssued} from '../../src/approval-records.mjs';
import {createReconciliation, createSettlementEvidence} from '../../src/reconcile.mjs';
import {approvalsOf, completed, DAY, finish, idOf, openWorld, paidRequest, START} from './approval-archive-child.mjs';

const id = idOf(2), slot = '1:anchor-create', both = ['anchor', 'payment'];
const address = fixedPriceAgreementLogicalAddress(approvalsOf(id).approval1.jobId);
function signed(logicalAddress = address, nonce = 7) {
  const content = {nonce, data: ['storageProgram', {metadata: {logicalAddress}}]};
  const bytes = Buffer.from(JSON.stringify({content}));
  return {artifactHash: sha256Hex(bytes), kind: 'create', passId: 'pass', state: 'signed', bytes: bytes.toString('base64')};
}

async function setup(t, {earlier = false, bound = true, issued = false, prior, mismatch = false, otherJob = false} = {}) {
  const id = idOf(prior ? 4 : 2), dir = prior?.dir ?? mkdtempSync(join(tmpdir(), 'claimed-order-'));
  if (!prior) t.after(() => rmSync(dir, {recursive: true, force: true}));
  const w = await openWorld(dir), {approval1} = approvalsOf(id);
  const paid = paidRequest(id, 'anchor-create'), request = paid.originalRequest.params[0];
  if (otherJob) {
    approval1.jobId = '01K7FZ8Q9W3V5T2R1N0M8K6J4J';
    request.jobId = paid.request.content.content.jobId = paid.material.createPreimage.data.jobId = approval1.jobId;
  }
  const {jobId, address: from} = approval1, address = fixedPriceAgreementLogicalAddress(jobId);
  if (prior) request.transaction.content.timestamp = ++paid.request.content.content.timestamp;
  request.logicalAddress = paid.request.content.content.logicalAddress = address;
  if (!issued) {
    const program = paid.material.createPreimage;
    program.metadata = {logicalAddress: address};
    program.programName = 'agreement';
    request.transaction.content.to = program.storageAddress = deriveStorageAddress(from, program.programName, 7);
  }
  const write = {kind: 'agreement-create', from, network: request.network, jobId, nonceFence: 6, expectedNonce: 7};
  const anchorWrite = {...write, reservedWriteId: sha256Hex(canonicalize(write))};
  const intent = {logicalAddress: address, agreementHash: request.contentHash};
  const protocol = {anchorWrite, planned: {anchorAddress: address, plan: {agreementHash: request.contentHash}}, attempts: [],
    walletAnchor: {logicalAddress: address, receiptContentHash: request.contentHash}};
  const operation = {id, kind: 'purchase', status: 'cancelled', terms: {network: request.network, protocol: {jobId}, buyer: {wallet: from}}, state: {protocol}};
  const history = [{seq: 1, type: 'created'}, {seq: 2, type: 'protocol_wallet_anchor_intent', data: intent}, {seq: 3, type: 'cancelled'}];
  if (issued) {
    protocol.walletAnchorClaimed = true;
    history.splice(2, 0, {seq: 3, type: 'protocol_wallet_anchor_claimed', data: {...intent, requestHash: agreementRequestHash(request), nonce: 7}});
    history.at(-1).seq = 4;
  }
  const ledgerFile = join(dir, 'spend-ledger.json');
  let previous;
  await w.journal.withLock(async owner => {
    await w.journal.updateUnderOwner(owner, doc => {
      if (mismatch) doc.withheldOrders[0].originalRequestHash = '0'.repeat(64);
      doc.store = {identity: 'a'.repeat(32)};
      if (bound) doc.walletJournalId = 'b'.repeat(32);
    });
    if (earlier) await finish(w, owner, idOf(1), {operation: completed({id: idOf(1)})});
    if (earlier) previous = readFileSync(ledgerFile);
    await w.guard.recordApproval1(owner, approval1);
    await w.lane.reserveForPurchase(owner, {purchaseId: id, priceOs: 1_000_000_000n, storageReserveOs: 2_000_000_000n});
    await w.lane.bindReservedWrite(owner, {purchaseId: id, operationId: id, stage: 'anchor', reservedWriteId: anchorWrite.reservedWriteId});
    await w.journal.updateApprovals(owner, section => addIntent(section, {purchaseId: id, slot, kept: keptRequest(paid)}));
    await w.journal.updateApprovals(owner, section => markIssued(section, {purchaseId: id, slot, writeState: issued ? 'issued' : 'claimed'}));
  });
  const sign = t.mock.fn(assert.fail), sendTransaction = t.mock.fn(assert.fail);
  const state = {dir, operation, history, protocol, records: prior?.records.slice() ?? [], attempts: 0, request};
  if (prior) w.operations.set(prior.operation.id, prior.operation);
  Object.assign(state, {ledgerFile, previous});
  state.snapshot = () => w.journal.read();
  state.saveOther = () => w.journal.withLock(owner => w.guard.recordApproval1(owner, approvalsOf(idOf(3)).approval1));
  state.open = async (now = START) => {
    const {journal, ledger, lane} = await openWorld(dir, {now});
    let locked = false;
    const readers = {
      operation: key => key === id ? operation : w.operations.get(key),
      history: key => key === id ? history : key === prior?.operation.id ? prior.history : [],
      async withEffectHistory(key, stage, work) {
        assert.equal(locked, false);
        locked = true;
        try { return await work({laneOwner: {}, readChecked: async () => []}); } finally { locked = false; }
      },
      passiveVerification: assert.fail,
    };
    const service = {sign, sendTransaction, async retireUnsentAgreementPlan({operationId}) {
      const target = operationId === id ? state : prior;
      target.attempts++;
      if (target.refuse) throw Object.assign(new Error('plan held'), {code: 'agreement_plan_held'});
      if (target.missing) return;
      if (!target.protocol.walletAnchor) return {retired: true};
      target.protocol.walletAnchor = null;
      target.history.push({seq: target.history.length + 1, type: 'protocol_wallet_anchor_not_issued', data: {...intent, reason: 'handoff-not-issued'}});
      return {retired: true};
    }};
    const settlementEvidence = createSettlementEvidence({readers, journal, ledger});
    const run = createReconciliation({journal, ledger, lane, readers, settlementEvidence, service, clock: Date, stopped: () => false,
      walletRecords: async () => { assert.equal(locked, true); return state.records; }});
    if (state.direct) return journal.withLock(owner => run.release(owner, id));
    await journal.withLock(owner => run.run(owner));
    const document = await journal.read(), rows = ledger.keyedAll().filter(row => row.purchaseId === id);
    const gates = createPurchaseGates({journal, lane, service: {prepare: assert.fail}, assertPayeeAllowed: assert.fail});
    const free = await gates.beforeNew().then(() => true, error => { assert.equal(error.code, 'purchase_wallet_blocked'); return false; });
    assert.deepEqual([sign.mock.callCount(), sendTransaction.mock.callCount()], [0, 0]);
    return {document, rows, free, held: rows.filter(row => !row.released).map(row => row.stage).sort(),
      closed: document.approvals[id][1].closed, step: run.heldStep(id)};
  };
  return state;
}

function kept({rows, held, closed, step, free}, ended = true) {
  assert.deepEqual([held, closed, step, free], [both, ended, ended ? null : 'anchor-readback-unavailable', ended]);
  assert.equal(rows.length, 2);
  for (const row of rows) {
    assert.equal(row.day, new Date(START).toISOString().slice(0, 10));
    assert.deepEqual(row.moves, []);
    assert.deepEqual(row.remaining, row.parts);
    assert.equal(row.settlements.length, 0);
  }
}

test('a closed claim keeps both stages on their original UTC day across restarts', async t => {
  const w = await setup(t);
  heldSignature(w);
  const result = await w.open();
  kept(result);
  assert.deepEqual(await w.open(), result);
  assert.deepEqual(await w.open(START + DAY), result);
  assert.equal(w.attempts, 1);
});

test('a refused plan retirement keeps the plan and approval open', async t => {
  const w = await setup(t);
  heldSignature(w);
  w.refuse = true;
  const plan = structuredClone(w.protocol.walletAnchor);
  kept(await w.open(), false);
  kept(await w.open(), false);
  assert.deepEqual(w.protocol.walletAnchor, plan);
  assert.equal(w.attempts, 2);
});

test('a restart retries a refused retirement and closes approval once the plan is retired', async t => {
  const w = await setup(t);
  heldSignature(w);
  w.refuse = true;
  kept(await w.open(), false);
  assert.equal(w.attempts, 1);
  w.refuse = false;
  kept(await w.open());
  assert.equal(w.protocol.walletAnchor, null);
  kept(await w.open(START + DAY));
  assert.equal(w.attempts, 2);
});

function recordSignature(w, change = () => {}) {
  const tx = structuredClone(w.request.transaction);
  tx.content.data[1].metadata = {logicalAddress: w.request.logicalAddress};
  change(tx.content);
  const bytes = Buffer.from(JSON.stringify(tx)).toString('base64');
  const base = {artifactHash: sha256Hex(Buffer.from(bytes, 'base64')), kind: 'create', passId: 'confirmation'};
  w.records.push({...base, state: 'signed', bytes});
  return base;
}

function heldSignature(w) {
  const base = recordSignature(w);
  w.records.push({...base, state: 'signed-held'});
  return base;
}

test('both saved endings require a retirement answer from the client', async t => {
  for (const issued of [true, false]) {
    const w = await setup(t, {issued});
    if (issued) withhold(w);
    else heldSignature(w);
    w.missing = true;
    const before = await w.snapshot();
    const waiting = await w.open();
    kept(waiting, false);
    assert.equal(waiting.document.useIntents[id][slot].writeState, issued ? 'issued' : 'unsent');
    if (issued) assert.deepEqual(await w.snapshot(), before);
    assert.equal(w.attempts, 1);
    w.missing = false;
    kept(await w.open());
    assert.equal(w.attempts, 2);
  }
});

function withhold(w, change) {
  const base = recordSignature(w, change);
  w.records.push({...base, state: 'confirm-started'}, {...base, state: 'confirm-withheld'});
  return base;
}

test('retirement reports the refusal for a withheld order and the next start tries again', async t => {
  const w = await setup(t, {issued: true});
  withhold(w);
  w.direct = w.refuse = true;
  await assert.rejects(w.open(), {code: 'agreement_plan_held'});
  w.direct = w.refuse = false;
  kept(await w.open());
  assert.equal(w.attempts, 2);
});

test('an unrelated approval save preserves both amounts after the claim closes', async t => {
  const w = await setup(t);
  heldSignature(w);
  kept(await w.open());
  await w.saveOther();
  kept(await w.open(START + DAY));
  assert.equal(w.attempts, 1);
});

async function checkHeld(w, reason) {
  const before = await w.snapshot(), records = structuredClone(w.records);
  const end = endingOf(w.operation, w.history);
  const view = {purchaseId: id, status: w.operation.status, outcome: {code: end.code}, message: `${end.text} ${KEPT}`};
  let first;
  for (const now of [START, START + DAY]) {
    const result = await w.open(now);
    kept(result, false);
    assert.deepEqual(result.held, both, reason);
    assert.deepEqual(result.document.useIntents[id][slot], before.useIntents[id][slot], reason);
    assert.equal(result.document.useIntents[id][slot].writeState, 'claimed', reason);
    assert.equal(result.document.useIntents[id][slot].closed, false, reason);
    assert.deepEqual(result.rows, first ?? result.rows, reason);
    first = result.rows;
    assert.equal(w.attempts, 0, reason);
    assert.deepEqual(w.records, records, reason);
    const answer = await sayStart(view, () => ({operation: w.operation, history: w.history, snapshot: result.document, heldStep: result.step}));
    assert.match(answer.message, /not known whether its order record was sent to the network/, reason);
    assert.match(answer.message, /seller was not paid/, reason);
    assert.match(answer.message, /wallet stays blocked/, reason);
    assert.match(answer.message, /dacs_buy with its purchase ID/, reason);
    assert.ok(answer.message.endsWith(KEPT), reason);
  }
  assert.deepEqual(await w.snapshot(), before, reason);
}

test('an earlier paid purchase on the same wallet leaves a later unsigned claim held', async t => {
  const w = await setup(t, {earlier: true}), old = signed('earlier-order', 6);
  w.records.push(old, {...old, state: 'confirm-started'}, {...old, state: 'dispatch-acknowledged'});
  await checkHeld(w, 'earlier order');
});

test('signed bytes, a client claim, an incomplete history and an unbound wallet each retain the amounts', async t => {
  for (const reason of ['missing', 'signed', 'client', 'gap', 'unbound', 'unknown', 'matching signature']) {
    const w = await setup(t, {bound: reason !== 'unbound'});
    if (reason === 'signed' || reason === 'unknown') w.records.push(signed());
    if (reason === 'unknown') w.records.push({...signed(), state: 'confirm-started'});
    if (reason === 'matching signature') recordSignature(w);
    if (reason === 'client') w.protocol.walletAnchorClaimed = true;
    if (reason === 'gap') w.history.shift();
    await checkHeld(w, reason);
    if (reason === 'client' || reason === 'gap') {
      heldSignature(w);
      await checkHeld(w, reason);
    }
  }
});

test('an issued order closes only on the matching withheld confirmation and retains both debits', async t => {
  for (const reason of ['withheld', 'unknown', 'started', 'other pass', 'other order', 'unreadable', 'other claim']) {
    const w = await setup(t, {issued: true});
    const tx = structuredClone(w.request.transaction);
    tx.content.data[1].metadata = {logicalAddress: address};
    if (reason === 'other order') tx.content.data[1].metadata.logicalAddress += '-other';
    if (reason === 'other claim') w.history[2].data.requestHash = '0'.repeat(64);
    const bytes = reason === 'unreadable' ? 'AA==' : Buffer.from(JSON.stringify(tx)).toString('base64');
    const base = {artifactHash: sha256Hex(Buffer.from(bytes, 'base64')), kind: 'create', passId: 'confirmation'};
    w.records.push({...base, state: 'signed', bytes}, {...base, state: 'confirm-started'});
    if (reason !== 'started') w.records.push({...base, passId: reason === 'other pass' ? 'other' : base.passId,
      state: reason === 'unknown' ? 'confirm-unknown' : 'confirm-withheld'});
    const expected = reason === 'withheld';
    for (let n = 0; n < 2; n++) {
      const result = await w.open();
      assert.deepEqual([result.free, result.closed, result.held, result.step], [expected, expected, both, expected ? null : 'anchor-readback-unavailable'], reason);
    }
    assert.equal(w.attempts, expected ? 1 : 0);
  }
});

test('a later wallet answer holds a previously withheld order', async t => {
  const w = await setup(t, {issued: true}), base = withhold(w);
  assert.equal((await w.open()).free, true);
  w.records.push({...base, passId: 'another', state: 'confirm-started'});
  for (let n = 0; n < 2; n++) {
    const {free, held, step} = await w.open();
    assert.deepEqual([free, held, step], [false, both, 'anchor-readback-unavailable']);
  }
});

test('an earlier ledger leaves the withheld proof unchanged until the ledger matches again', async t => {
  const w = await setup(t, {issued: true, earlier: true});
  withhold(w);
  const closed = await w.open(), current = readFileSync(w.ledgerFile);
  kept(closed);
  writeFileSync(w.ledgerFile, w.previous);
  const inspect = await w.open();
  assert.equal(inspect.step, 'unmatched-reservation');
  assert.deepEqual(inspect.document, closed.document);
  assert.deepEqual(readFileSync(w.ledgerFile), w.previous);
  writeFileSync(w.ledgerFile, current);
  kept(await w.open());
  assert.equal(w.attempts, 1);
});

for (const state of ['closed', 'open', 'answered', 'confirm-started', 'confirm-unknown', 'hash mismatch']) {
  test(`a withheld order shares a nonce with a signed order whose record is ${state}`, async t => {
    const first = await setup(t), a = heldSignature(first);
    first.refuse = state === 'open';
    const restart = await first.open();
    kept(restart, !first.refuse);
    const proof = restart.document.useIntents[id][slot];
    assert.deepEqual([proof.writeState, proof.closed], ['unsent', !first.refuse]);
    if (state === 'hash mismatch') first.records[0].artifactHash = '0'.repeat(64);
    if (['answered', 'confirm-started', 'confirm-unknown'].includes(state)) first.records.push({...a, state: 'confirm-started'});
    if (state === 'answered') first.records.push({...a, state: 'confirm-acknowledged'});
    if (state === 'confirm-unknown') first.records.push({...a, state: 'confirm-unknown'});
    const next = await setup(t, {issued: true, prior: first, otherJob: true}), b = withhold(next);
    assert.notEqual(first.request.logicalAddress, next.request.logicalAddress);
    assert.equal(first.request.transaction.content.nonce, next.request.transaction.content.nonce);
    const ends = state === 'closed';
    for (let n = 0; n < 2; n++) {
      const result = await next.open();
      kept(result, ends);
      assert.deepEqual(result.document.useIntents[id][slot], proof);
      assert.deepEqual((result.document.withheldOrders ?? []).map(row => row.artifactHash), ends ? [b.artifactHash] : []);
      assert.equal(next.attempts, ends ? 1 : 0);
    }
  });
}

test('a later request on the first order counts before its withheld proof is reviewed', async t => {
  const first = await setup(t, {issued: true}), a = withhold(first);
  const closed = await first.open();
  kept(closed);
  const next = await setup(t, {issued: true, prior: first});
  withhold(next);
  next.records.push({...a, passId: 'later', state: 'confirm-started'});
  next.direct = true;
  assert.equal(await next.open(), false);
  assert.equal(next.attempts, 0);
  assert.deepEqual((await next.snapshot()).withheldOrders, closed.document.withheldOrders);
  next.records.pop();
  next.direct = false;
  kept(await next.open());
});

test('a contested proof holds the next order even with the original wallet history', async t => {
  const first = await setup(t, {issued: true}), a = withhold(first);
  kept(await first.open());
  first.records.push({...a, passId: 'later', state: 'confirm-started'});
  const reviewed = await first.open();
  assert.equal(reviewed.document.withheldOrders[0].contested, true);
  first.records.pop();
  const next = await setup(t, {issued: true, prior: first});
  withhold(next);
  const result = await next.open();
  kept(result, false);
  assert.equal(next.attempts, 0);
  assert.deepEqual(result.document.withheldOrders, reviewed.document.withheldOrders);
});

test('review of a new request on a withheld order waits for a matching ledger', async t => {
  const w = await setup(t, {issued: true, earlier: true}), a = withhold(w);
  const closed = await w.open(), current = readFileSync(w.ledgerFile);
  kept(closed);
  w.records.push({...a, passId: 'later', state: 'confirm-started'});
  writeFileSync(w.ledgerFile, w.previous);
  const pending = await w.open();
  assert.equal(pending.step, 'unmatched-reservation');
  assert.deepEqual(pending.document, closed.document);
  assert.deepEqual(readFileSync(w.ledgerFile), w.previous);
  writeFileSync(w.ledgerFile, current);
  const reviewed = await w.open();
  assert.deepEqual([reviewed.closed, reviewed.free, reviewed.step], [true, false, 'anchor-readback-unavailable']);
  assert.equal(reviewed.document.withheldOrders[0].contested, true);
});

test('two withheld orders with the same nonce need an exact closed proof for the first order', async t => {
  for (const mismatch of [false, true]) {
    const first = await setup(t, {issued: true}), a = withhold(first);
    kept(await first.open());
    const next = await setup(t, {issued: true, prior: first, mismatch}), b = withhold(next);
    assert.notEqual(a.artifactHash, b.artifactHash);
    const result = await next.open();
    kept(result, !mismatch);
    assert.deepEqual(result.document.withheldOrders.map(row => row.artifactHash),
      mismatch ? [a.artifactHash] : [a.artifactHash, b.artifactHash]);
    assert.equal(next.attempts, mismatch ? 0 : 1);
  }
});

// Exercise the proof against copies of the same issued purchase. Each case changes one input
// to the read under the wallet lock. Only the complete proof reaches the closing save.
async function checkProof(seed, change, changeBytes) {
  const w = structuredClone(seed);
  withhold(w, changeBytes);
  const {doc, operation, history, records} = w;
  const anchor = doc.reservations.find(row => row.stage === 'anchor');
  const payment = doc.reservations.find(row => row.stage === 'payment');
  const claim = history[2].data;
  Object.assign(w, {anchor, payment, claim, slot: doc.useIntents[id][slot], owner: {}, checked: []});
  change(w);
  const owner = {}, saved = [], before = structuredClone(doc);
  let attempts = 0, scopes = 0, reads = 0;
  const journal = {
    liveView: () => doc, approvalView: () => doc, isLive: value => value === owner,
    archivedApproval: assert.fail, updateApprovals: assert.fail, archiveApprovals: assert.fail, releaseIssuedAnchor: assert.fail, releaseIssuedPayment: assert.fail,
    async updateUnderOwner(value, save) {
      assert.equal(value, owner);
      const copy = structuredClone(doc);
      if (w.stale) copy.revision++;
      save(copy);
      saved.push(copy);
    },
  };
  const ledger = {keyedAll: assert.fail, release: assert.fail};
  const lane = {settleStage: assert.fail, releasedStages: assert.fail, reconcileAtOpen: assert.fail, coverage() {}};
  const readers = {
    operation: () => scopes === 2 ? w.last ?? operation : operation,
    history: () => history, passiveVerification: assert.fail,
    withEffectHistory(key, stage, work) {
      assert.deepEqual([key, stage], [id, 'anchor']);
      scopes++;
      w.onRead?.(w);
      return work({laneOwner: w.owner, readChecked: async () => ++reads === 3 ? w.latest ?? w.checked : w.checked});
    },
  };
  const service = {async retireUnsentAgreementPlan() { attempts++; return {retired: true}; }};
  const settlementEvidence = createSettlementEvidence({readers, journal, ledger});
  const run = createReconciliation({journal, ledger, lane, readers, service, settlementEvidence, clock: Date,
    stopped: () => scopes === 2 && !!w.stop, walletRecords: w.noReader ? undefined : async () => records});
  if (w.stale) await assert.rejects(run.release(owner, id), {code: 'purchase_settlement_stale_evidence'});
  else assert.equal(await run.release(owner, id), !!w.complete);
  assert.deepEqual(doc, before);
  assert.equal(attempts, w.complete || w.last || w.stop || w.latest || w.stale ? 1 : 0);
  assert.equal(saved.length, w.complete ? 1 : 0);
  if (w.complete) {
    assert.equal(reads, 3);
    assert.equal(saved[0].approvals[id][1].closed, true);
    assert.equal(saved[0].withheldOrders[0].contested, false);
  }
}

test('withheld confirmation checks each journal, history, request and closing condition', async t => {
  const w = await setup(t, {issued: true});
  const {operation, history, protocol, request} = w;
  const doc = structuredClone(await w.snapshot());
  doc.settlementIntents ??= [];
  const seed = {operation, history, protocol, request, doc, records: []};
  const complete = input => { input.complete = true; };
  const later = change => input => { input.last = structuredClone(input.operation); change(input.last); };
  const event = (type, data) => input => input.history.push({seq: input.history.length + 1, type, data});
  const cases = [
    ['complete proof', complete],
    ['wallet identity', input => { delete input.doc.walletJournalId; }],
    ['store identity', input => { delete input.doc.store; }],
    ['wallet history reader', input => { input.noReader = true; }],
    ['purchase entry', input => { input.doc.entries[id] = {}; }],
    ['issued slot', input => { input.slot.writeState = 'approved'; }],
    ['second approval', input => { input.doc.approvals[id][2] = {}; }],
    ['payment binding', input => { input.payment.binding = input.anchor.binding; }],
    ['lane ownership', input => { input.owner = null; }],
    ['operation identity', input => { input.onRead = row => { row.operation.id = idOf(3); }; }],
    ['client claim', input => { input.protocol.walletAnchorClaimed = false; }],
    ['agreement', input => { input.onRead = row => { row.protocol.agreement = {}; }; }],
    ['receipt', input => { input.onRead = row => { row.protocol.walletAnchorReceipt = {}; }; }],
    ['bound operation', input => { input.anchor.binding.operationId = idOf(3); }],
    ['reserved write', input => { input.anchor.binding.reservedWriteId = 'other'; }],
    ['sequence', input => { input.history[1].seq++; }],
    ['claim count', event('protocol_wallet_anchor_claimed', history[2].data)],
    ['request hash', input => { input.claim.requestHash = 'other'; }],
    ['claimed nonce', input => { input.claim.nonce++; }],
    ['job address', input => {
      const original = JSON.parse(input.slot.originalRequest);
      original.params[0].logicalAddress = 'another';
      input.claim.requestHash = agreementRequestHash(original.params[0]);
      input.slot.originalRequest = JSON.stringify(original);
    }, content => { content.data[1].metadata.logicalAddress = 'another'; }],
    ['group count', input => { input.records.push(signed('other')); }],
    ['pass', input => { input.records[2].passId = 'other'; }],
    ['signature', input => { input.records[0].state = 'signed-held'; }],
    ['start', input => { input.records[1].state = 'signed-held'; }],
    ['record count', input => { input.records.push(input.records[2]); }],
    ['kind', input => { input.records[0].kind = 'other'; }],
    ['artifact hash', input => { for (const row of input.records) row.artifactHash = 'other'; }],
    ['operation records', input => { input.checked = [{artifactHash: 'other'}]; }],
    ['sender', null, content => { content.from = 'other'; }],
    ['nonce', null, content => { content.nonce++; }],
    ['logical address', null, content => { content.data[1].metadata.logicalAddress = 'other'; }],
    ['recipient', null, content => { content.to = 'other'; }],
    ['payload', null, content => { content.data[1].data = {}; }],
    ['ended purchase at save', later(row => { row.status = 'agreement_pending'; })],
    ['stop before save', input => { input.stop = true; }],
    ['second read before save', input => { input.latest = [{state: 'confirm-unknown'}]; }],
    ['journal revision', input => { input.stale = true; }],
    ['payment lane', input => { input.protocol.nativePaymentLaneIssued = true; }],
    ['payment hash', input => { input.protocol.payment = {txHash: 'reported'}; }],
    ['settlement hash', input => { input.protocol.settlement = {txHash: 'reported'}; }],
    ...['protocol_native_wallet_guard_issued', 'broadcast_reported', 'reported_hash_replaced', 'payment_uncertain'].map(type => [type, event(type)]),
    ['handoff on failure', input => { input.operation.status = 'payment_failed'; event('payment_handoff')(input); }],
    ['a handoff after cancellation holds the order', event('payment_handoff')],
    ['a handoff before cancellation holds the order', input => {
      input.history.splice(-1, 0, {type: 'payment_handoff', data: {nonceFence: 5, expectedNonce: 6, payloadHash: 'a'.repeat(64)}});
      input.history.forEach((row, i) => { row.seq = i + 1; });
    }],
    ...['payment_failed', 'cancelled'].map(type => [type + ' with hash', event(type, {txHash: 'reported'})]),
    ['failure without hash', input => { event('payment_failed')(input); complete(input); }],
  ];
  for (const [name, change, bytes] of cases) await t.test(name, () => checkProof(seed, change ?? (() => {}), bytes));
});

test('each saved withheld order records an explicit review result', async t => {
  const w = await setup(t, {issued: true});
  withhold(w);
  const doc = structuredClone((await w.open()).document);
  assert.equal(validateJournal(doc).withheldOrders[0].contested, false);
  doc.withheldOrders[0].contested = true;
  assert.equal(validateJournal(doc).withheldOrders[0].contested, true);
  delete doc.withheldOrders[0].contested;
  assert.throws(() => validateJournal(doc), {code: 'purchase_journal_unreadable'});
});
