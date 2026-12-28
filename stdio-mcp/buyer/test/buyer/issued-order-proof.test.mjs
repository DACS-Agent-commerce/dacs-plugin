import assert from 'node:assert/strict';
import test from 'node:test';
import {canonicalize, sha256Hex} from '@kynesyslabs/dacs';
import {readAnchorReservedWriteId} from '@kynesyslabs/dacs-client';
import {retiredOrder} from '../../src/purchase-gates.mjs';
import {createReconciliation, createSettlementEvidence} from '../../src/reconcile.mjs';
import {idOf, openWorld} from './approval-archive-child.mjs';
import {accountId, id, issued, open, question, slot} from './issued-order.mjs';

async function setup(t) {
  const state = await issued(t), world = await openWorld(state.dir);
  const journal = {...world.journal}, ledger = {
    release: key => world.ledger.release(key), keyedAll: () => world.ledger.keyedAll(),
  };
  const readers = {
    operation: key => key === id ? state.operation : null, history: () => state.history,
    withEffectHistory: (key, stage, work) => work({laneOwner: {}, readChecked: async () => []}),
    passiveVerification: assert.fail,
  };
  const service = {async retireUnsentAgreementPlan(input) {
    state.attempts++;
    assert.deepEqual(input, question);
    return {retired: true};
  }};
  const settlementEvidence = createSettlementEvidence({readers, journal, ledger});
  const run = createReconciliation({journal, ledger, lane: world.lane, readers, service, accountId,
    settlementEvidence, clock: Date, stopped: () => false, walletRecords: async () => []});
  return {state, world, journal, ledger, service, run, release: () => journal.withLock(owner => run.release(owner, id))};
}

test('retirement requires an order with no settlement intent of its own', async t => {
  const {state, world, journal, release} = await setup(t);
  for (const status of ['open', 'done', 'closed-refused']) {
    const row = {purchaseId: id, stage: 'anchor', state: status};
    journal.liveView = () => ({...world.journal.liveView(), settlementIntents: [row]});
    assert.equal(await release(), false, status);
    assert.equal(state.attempts, 0);
  }
  assert.equal((await journal.read()).useIntents[id][slot].closed, false);
});

test('the saved end belongs to both linked reservations and no settlement of this purchase', async t => {
  const state = await issued(t), w = await open(state, () => ({retired: true}));
  await w.start();
  const closed = await w.check(true);
  for (const status of ['open', 'done', 'closed-refused']) {
    const row = {purchaseId: id, stage: 'payment', state: status};
    assert.equal(retiredOrder({...closed, settlementIntents: [row]}, id), false, status);
    assert.equal(retiredOrder({...closed, settlementIntents: [{...row, purchaseId: idOf(3)}]}, id), true);
  }
});

test('a repeat keeps the order hold until the issued slot closes', async t => {
  const {state, journal, ledger, service, run} = await setup(t);
  let retired = false;
  service.retireUnsentAgreementPlan = async () => ({retired});
  await journal.withLock(owner => run.run(owner));
  assert.equal(run.heldStep(id), 'anchor-readback-unavailable');
  const repeat = () => journal.withLock(owner => run.run(owner, {purchaseId: id}));
  const read = ledger.keyedAll;
  ledger.keyedAll = () => read().map(row => row.stage === 'anchor' ? {...row, released: true} : row);
  await repeat();
  assert.equal((await journal.read()).useIntents[id][slot].closed, false);
  assert.equal(run.heldStep(id), 'anchor-readback-unavailable');
  assert.throws(() => run.requireReconciled(id), {code: 'purchase_reconciliation_incomplete'});
  ledger.keyedAll = read;
  retired = true;
  await repeat();
  assert.equal((await journal.read()).useIntents[id][slot].closed, true);
  assert.equal(run.heldStep(id), null);
  assert.deepEqual(read(), state.before);
});

test('the reserved write and the saved request name the same wallet and network', async t => {
  for (const change of [{from: '0x' + 'cd'.repeat(32)}, {network: 'other-testnet'}]) {
    const {state, world, journal, release} = await setup(t);
    const {reservedWriteId: original, ...members} = state.protocol.anchorWrite;
    const write = {...members, ...change}, reservedWriteId = sha256Hex(canonicalize(write));
    state.operation.terms.buyer.wallet = write.from;
    state.operation.terms.network = write.network;
    state.protocol.anchorWrite = {...write, reservedWriteId};
    assert.notEqual(original, reservedWriteId);
    assert.equal(readAnchorReservedWriteId(state.operation), reservedWriteId);
    journal.liveView = () => {
      const view = structuredClone(world.journal.liveView());
      view.reservations.find(row => row.stage === 'anchor').binding.reservedWriteId = reservedWriteId;
      return view;
    };
    assert.equal(await release(), false);
    assert.equal(state.attempts, 0);
    assert.equal((await journal.read()).useIntents[id][slot].closed, false);
  }
});

test('the closing save matches the request, identities, reservations, entry and current claim', async t => {
  const {state, world, journal, release} = await setup(t), before = await journal.read();
  const changes = [
    doc => { doc.revision++; },
    doc => { doc.useIntents[id][slot].originalRequestHash = '0'.repeat(64); },
    doc => { doc.walletJournalId = 'c'.repeat(32); },
    doc => { doc.store.identity = 'd'.repeat(32); },
    doc => { doc.reservations.pop(); },
    doc => { doc.entries[id] = {payment: 'failed'}; },
    () => { state.history[2].data.nonce++; },
  ];
  let saves = 0;
  for (const change of changes) {
    journal.updateUnderOwner = (owner, close) => world.journal.updateUnderOwner(owner, doc => {
      saves++;
      change(doc);
      return close(doc);
    });
    await assert.rejects(release(), {code: 'purchase_settlement_stale_evidence'});
    assert.deepEqual(await journal.read(), before);
  }
  assert.equal(saves, changes.length);
  assert.equal(state.attempts, saves);
  assert.deepEqual(world.ledger.keyedAll(), state.before);
  state.history[2].data.nonce--;
  journal.updateUnderOwner = world.journal.updateUnderOwner;
  assert.equal(await release(), true);
  const closed = await journal.read();
  assert.equal(closed.revision, before.revision + 1);
  assert.equal(closed.useIntents[id][slot].closed, true);
  assert.equal(await release(), true);
  assert.deepEqual(await journal.read(), closed);
  assert.equal(state.attempts, saves + 1);
});
