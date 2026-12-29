import assert from 'node:assert/strict';
import {test} from 'node:test';
import {canonicalize, fixedPriceAgreementLogicalAddress, sha256Hex} from '@kynesyslabs/dacs';
import {PAID_WRITE_FEE_CEILING_OS} from '@kynesyslabs/dacs-client';
import {earlierAttemptsOf, outcomeOf} from '../../src/outcomes.mjs';
import {createReconciliation, createSettlementEvidence} from '../../src/reconcile.mjs';

const id = 'pur_0000000000000001', jobId = '01K7FZ8Q9W3V5T2R1N0M8K6J4J', from = '0x' + 'ab'.repeat(32);
const termsHash = sha256Hex('terms'), amountOs = '1500000000', payee = '0x' + 'cd'.repeat(32);
const entry = {state: 'started', agreementAnchor: 'done', payment: 'approved', termsHash, amountOs, feeCeilingOs: PAID_WRITE_FEE_CEILING_OS, payee, reservation: id};

/** The client has a receipt and the journal still has both reservations. Only the data used for readback is present. */
function order({nonce = 1, editContent} = {}) {
  const owner = {}, network = 'testnet', logicalAddress = fixedPriceAgreementLogicalAddress(jobId), nativeAddress = 'stor-' + 'ef'.repeat(20);
  const write = {kind: 'agreement-create', from, network, jobId, nonceFence: 0, expectedNonce: 1}, reservedWriteId = sha256Hex(canonicalize(write));
  const contentHash = sha256Hex('agreement'), program = {storageAddress: nativeAddress, metadata: {logicalAddress, contentHash}};
  const content = {from, nonce, data: ['storageProgram', program]};
  editContent?.(content);
  const hash = sha256Hex(JSON.stringify(content));
  const bytes = Buffer.from(JSON.stringify({content, hash}));
  const signed = {kind: 'create', state: 'signed', bytes: bytes.toString('base64'), artifactHash: sha256Hex(bytes)};
  const receipt = {transactionRef: {value: hash}, logicalAddress, nativeAddress, contentHash, nonce: String(nonce), state: 'finalized', observationDisposition: 'established'};
  const claim = {seq: 1, type: 'protocol_wallet_anchor_claimed', data: {logicalAddress, nativeAddress, agreementHash: contentHash, nonce}};
  const protocol = {anchorWrite: {...write, reservedWriteId}, walletAnchorClaimed: true, planned: {plan: {agreementHash: contentHash}}, agreement: {anchorReceipt: receipt}};
  const terms = {network, protocol: {jobId}, buyer: {wallet: from}, seller: {payee}, price: {amountOs}};
  const operation = {id, kind: 'purchase', status: 'agreement_pending', terms, termsHash, state: {protocol}};
  const slot = {writeState: 'issued', materialHashes: {createPreimage: sha256Hex(canonicalize(program))}};
  const view = {revision: 1, entries: {}, approvals: {[id]: {1: {}}}, useIntents: {[id]: {'1:anchor-create': slot}}, settlementIntents: [], reservations: [
    {purchaseId: id, stage: 'anchor', state: 'linked', binding: {operationId: id, reservedWriteId}},
    {purchaseId: id, stage: 'payment', state: 'linked', parts: {priceOs: amountOs, networkFeeOs: PAID_WRITE_FEE_CEILING_OS}},
  ]};
  const writes = [], savedPurchases = {getPurchase: () => null, savePurchase: (...args) => writes.push(args)};
  const journal = {isLive: held => held === owner, liveView: () => view, approvalView: () => view, archivedApproval: () => null, updateApprovals: assert.fail,
    updateUnderOwner: (held, change) => { assert.equal(held, owner); change(view); }, archiveApprovals: assert.fail, releaseIssuedAnchor: assert.fail, releaseIssuedPayment: assert.fail};
  const readers = {operation: () => operation, history: () => [claim], passiveVerification: assert.fail,
    withEffectHistory: (purchaseId, stage, work) => work({laneOwner: owner, readChecked: () => []})};
  const ledger = {keyedAll: () => [], release: key => assert.equal(key, '')};
  const lane = {releasedStages: assert.fail, coverage() {}, reconcileAtOpen: () => ({unmatched: []}), settleStage: assert.fail};
  const settlementEvidence = createSettlementEvidence({journal, ledger, readers});
  const reconciliation = createReconciliation({journal, ledger, readers, lane, clock: Date, settlementEvidence, savedPurchases, walletRecords: () => [signed], stopped: () => false});
  return {owner, view, writes, claim, protocol, slot, savedPurchases, reconciliation, operation, readers, ledger, complete: () => reconciliation.completeOrder(owner, id)};
}

async function held({owner, view, writes, claim, reconciliation, complete}) {
  const before = structuredClone(view);
  assert.equal(await complete(), false);
  await reconciliation.run(owner);
  const heldStep = reconciliation.heldStep(id);
  assert.equal(heldStep, 'anchor-readback-unavailable');
  assert.throws(() => reconciliation.requireReconciled(id), error => {
    assert.equal(error.code, 'purchase_reconciliation_incomplete');
    assert.equal(error.step, heldStep);
    const outcome = outcomeOf(error, {earlierAttempts: earlierAttemptsOf([claim]), context: {knownPurchase: true, heldStep}});
    assert.equal(outcome.class, 'unknown');
    return true;
  });
  assert.deepEqual(view, before);
  assert.deepEqual(writes, []);
}

test('a matching order with nonce one supplies the entry and the purchase row', async () => {
  const {owner, view, writes, complete} = order();
  assert.equal(await complete(), true);
  assert.deepEqual(view.entries, {[id]: entry});
  assert.deepEqual(writes, [[id, entry, {owner}]]);
});

for (const hasEntry of [false, true]) test(`an open order approval with ${hasEntry ? 'only the entry' : 'an unfinished receipt'} keeps its charge before passive settlement`, async () => {
  const {owner, view, writes, protocol, slot, reconciliation, operation, readers, ledger} = order();
  slot.closed = false;
  operation.terms.domain = {chainIdentity: 'test-chain'};
  if (hasEntry) view.entries[id] = entry;
  else protocol.agreement.anchorReceipt.state = 'included';
  const before = structuredClone(view);
  ledger.keyedAll = () => [{purchaseId: id, stage: 'anchor', settlements: []}];
  let reads = 0;
  readers.passiveVerification = () => { reads++; return null; };
  await reconciliation.run(owner);
  assert.equal(reads, 0);
  assert.equal(reconciliation.heldStep(id), 'anchor-readback-unavailable');
  assert.deepEqual(view, before);
  assert.deepEqual(writes, hasEntry ? [[id, entry, {owner}]] : []);
});

for (const nonce of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, '1']) {
  test(`an order with matching nonce ${JSON.stringify(nonce)} stays held`, () => held(order({nonce})));
}

test('order matching returns false for a claim without data', async () => {
  const saved = order();
  delete saved.claim.data;
  await held(saved);
});

test('order matching returns false for a claim with an object in place of its hash', async () => {
  const saved = order();
  saved.claim.data.agreementHash = {toString: null};
  await held(saved);
});

for (const [name, editContent] of Object.entries({
  'missing data': content => { delete content.data; },
  'an object in place of the data array': content => { content.data = {}; },
  'a missing program': content => { content.data.pop(); },
  'a null program': content => { content.data[1] = null; },
  'missing metadata': content => { delete content.data[1].metadata; },
  'numeric metadata': content => { content.data[1].metadata = 1; },
  'boolean metadata': content => { content.data[1].metadata = true; },
  'null metadata': content => { content.data[1].metadata = null; },
})) {
  test(`order matching returns false for signed content with ${name}`, () => held(order({editContent})));
}

test('an equal purchase row found on the second read is saved once with the same content', async () => {
  const {owner, view, writes, savedPurchases, complete} = order();
  view.entries[id] = {...entry};
  const before = structuredClone(view), row = {...entry}, reads = [];
  savedPurchases.getPurchase = (...args) => {
    reads.push(args);
    return reads.length === 1 ? null : row;
  };
  assert.equal(await complete(), true);
  assert.deepEqual(reads, [[id, {owner}], [id, {owner}]]);
  assert.deepEqual(writes, [[id, row, {owner}]]);
  assert.deepEqual(view, before);
  assert.equal(await complete(), false);
  assert.equal(writes.length, 1);
});

test('a matching purchase row supplies the journal entry without a store write', async () => {
  const {view, writes, savedPurchases, complete} = order();
  savedPurchases.getPurchase = () => ({...entry});
  assert.equal(await complete(), true);
  assert.deepEqual(view.entries, {[id]: entry});
  assert.deepEqual(writes, []);
});

test('a different purchase row without a journal entry keeps the order held', async () => {
  const saved = order();
  saved.savedPurchases.getPurchase = () => ({...entry, termsHash: sha256Hex('other terms')});
  await held(saved);
});

test('two receipts for the same order can have different observation times', async () => {
  const {protocol, complete} = order();
  protocol.walletAnchorReceipt = {...protocol.agreement.anchorReceipt, observedAt: 1};
  assert.equal(await complete(), true);
});

for (const [field, value] of Object.entries({
  contentHash: sha256Hex('other agreement'), logicalAddress: fixedPriceAgreementLogicalAddress('01K7FZ8Q9W3V5T2R1N0M8K6J4K'),
  nativeAddress: 'stor-' + '12'.repeat(20), nonce: '2',
})) {
  test(`a different ${field} on the second receipt keeps the order held`, async () => {
    const saved = order();
    saved.protocol.walletAnchorReceipt = {...saved.protocol.agreement.anchorReceipt, [field]: value};
    await held(saved);
  });
}

test('the program hash must match the issued order slot', async () => {
  const saved = order();
  saved.slot.materialHashes.createPreimage = sha256Hex('other program');
  await held(saved);
});

test('a second approval alone keeps the order held', async () => {
  const saved = order();
  saved.view.approvals[id][2] = {};
  await held(saved);
});

test('a payment slot alone keeps the order held', async () => {
  const saved = order();
  saved.view.useIntents[id]['2:payment'] = {writeState: 'approved'};
  await held(saved);
});

test('order matching requires a string for the agreement hash', async () => {
  const saved = order();
  saved.claim.data.agreementHash = 123;
  await held(saved);
});

test('saving the same complete order under the owner keeps its revision', async t => {
  const {storeWorld} = await import('./store-fixture.mjs');
  const w = await storeWorld(t), {savedPurchases} = await w.open();
  await w.journal.withLock(async owner => {
    const revision = await savedPurchases.savePurchase(id, entry, {owner});
    assert.equal(await savedPurchases.savePurchase(id, {...entry}, {owner}), revision);
    assert.equal(await savedPurchases.savePurchase(id, {...entry, payment: 'failed'}, {owner}), revision + 1);
  });
});
