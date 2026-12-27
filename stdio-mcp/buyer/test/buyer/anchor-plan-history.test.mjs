import assert from 'node:assert/strict';
import test from 'node:test';
import {HOUR, world} from './reconcile-fixture.mjs';

const refused = 'protocol_wallet_anchor_release_refused';
const plan = {planId: 'a'.repeat(64), code: 'agreement_lane_held'};

function saveIntent(w, id) {
  const {status, state, terms: {protocol: {jobId}}} = w.readers.operation(id);
  const logicalAddress = `dacs3:agreement:${jobId}`, agreementHash = 'b'.repeat(64);
  const planned = {anchorAddress: logicalAddress, plan: {agreementHash}};
  const walletAnchor = {jobId, logicalAddress, receiptContentHash: agreementHash, writer: w.wallet.address, artifact: {jobId}};
  w.ops().transition(id, status, status, {state: {protocol: {...state.protocol, planned, walletAnchor}},
    event: 'protocol_wallet_anchor_intent', data: {logicalAddress, agreementHash}});
}

async function cancelled(t, intent = false) {
  const w = await world(t), id = await w.buy('plan', {intent, slot: 'approved', committed: false});
  if (!intent) saveIntent(w, id);
  await w.edit(doc => { doc.entries[id].agreementAnchor = 'approved'; });
  assert.equal((await w.service.cancel({accountId: w.accountId, operationId: id})).cancelled, true);
  if (!intent) w.dropIntent(id);
  return {w, id};
}

test('a cancelled anchor with a saved non-issuance and a held lane settles once on its original day', async t => {
  const {w, id} = await cancelled(t);
  w.ops().record(id, refused, plan);
  const saved = w.clientRows(id), {day} = w.record(id, 'anchor'), payment = w.record(id, 'payment');
  const charge = w.charged(id, 'anchor'), spent = w.spent();
  assert.ok(charge > 0n);
  w.clock.offset += 24 * HOUR;
  await w.start();
  await w.run();
  const anchor = w.record(id, 'anchor');
  assert.deepEqual([anchor.day, anchor.released, anchor.settlements.length, w.charged(id, 'anchor')], [day, true, 1, 0n]);
  assert.deepEqual(JSON.parse(w.bytes()[0]).days, {[day]: String(spent - charge)});
  assert.deepEqual(w.record(id, 'payment'), payment);
  const after = w.bytes();
  await w.start();
  await w.run();
  assert.deepEqual(w.bytes(), after);
  assert.equal(w.clientRows(id), saved);
  assert.deepEqual(w.transport, {signatures: 0, broadcasts: 0});
});

test('a claim, signed record, incomplete plan record or other later event keeps the cancelled anchor reserved', async t => {
  for (const {intent, data = plan, later, signed} of [
    {intent: true}, {signed: true}, {data: {code: plan.code}}, {data: {...plan, planId: 'unknown'}},
    {data: {...plan, code: 'unknown'}}, {later: 'updated'},
  ]) {
    const {w, id} = await cancelled(t, intent);
    if (signed) await w.records(id, 'anchor', [['p1', 'signed']], {named: true});
    if (later) w.ops().record(id, later, {});
    w.ops().record(id, refused, data);
    const before = w.bytes();
    await w.run();
    assert.deepEqual(w.bytes(), before);
    assert.equal(w.record(id, 'anchor').released, false);
  }
});

test('a retained anchor plan leaves a bound payment reserved', async t => {
  const w = await world(t), id = await w.buy('payment');
  saveIntent(w, id);
  w.dropIntent(id);
  await w.bind(id, 'payment');
  assert.equal((await w.service.cancel({accountId: w.accountId, operationId: id})).cancelled, true);
  w.ops().record(id, refused, plan);
  const before = w.record(id, 'payment');
  assert.equal(before.released, false);
  await w.run();
  assert.deepEqual(w.record(id, 'payment'), before);
});
