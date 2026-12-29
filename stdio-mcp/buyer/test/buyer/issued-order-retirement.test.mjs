import assert from 'node:assert/strict';
import test from 'node:test';
import {id, issued, open, question, refuse, slot} from './issued-order.mjs';

const answer = state => ({operationId: id, complete: true, delivery: {state: 'own-wallet', requestHash: state.requestHash}});
const incomplete = {complete: false};

test('only the active release reads the matching account, purchase, request and nonce', async t => {
  const state = await issued(t), answers = [];
  const w = await open(state, (ask, run) => {
    answers.push(ask(), run.readAgreementDelivery({...question, accountId: 'other'}),
      run.readAgreementDelivery({...question, operationId: 'other'}), run.readAgreementDelivery({operationId: id}));
    const claim = state.history[2].data;
    claim.nonce++;
    answers.push(ask());
    claim.nonce--;
    claim.requestHash = '0'.repeat(64);
    answers.push(ask());
    refuse('agreement_delivery_unproven');
  });
  assert.deepEqual(w.run.readAgreementDelivery(question), incomplete);
  await assert.rejects(w.release(), {code: 'agreement_delivery_unproven'});
  assert.deepEqual(answers, [answer(state), incomplete, incomplete, incomplete, incomplete, incomplete]);
  assert.deepEqual(w.run.readAgreementDelivery(question), incomplete);
});

test('each question reads the current journal view under its owner', async t => {
  const state = await issued(t), answers = [];
  let owner;
  const w = await open(state, async (ask, run, journal) => {
    answers.push(ask());
    await journal.updateUnderOwner(owner, doc => { delete doc.walletJournalId; });
    answers.push(ask());
    refuse('agreement_delivery_unproven');
  });
  await assert.rejects(w.journal.withLock(current => {
    owner = current;
    return w.run.release(owner, id);
  }), {code: 'agreement_delivery_unproven'});
  assert.deepEqual(answers, [answer(state), incomplete]);
  assert.equal((await w.journal.read()).useIntents[id][slot].closed, false);
});

test('an open order, a receipt, a different reservation or an incomplete claim keeps the order out of retirement', async t => {
  for (const change of [
    s => { s.operation.status = 'agreement_pending'; },
    s => { s.protocol.walletAnchorReceipt = {}; },
    s => { s.protocol.agreement = {}; },
    s => { s.protocol.anchorWrite.reservedWriteId = '0'.repeat(64); },
    s => { s.operation.accountId = 'other'; },
    s => { s.protocol.walletAnchorClaimed = false; },
    s => { s.history[2].data.nonce++; },
    s => { s.history[2].data.requestHash = '0'.repeat(64); },
    s => { s.history[2].seq++; },
    s => { s.history.push({...s.history[2], seq: 5}); },
    s => { s.protocol.nativePaymentLaneIssued = true; },
    s => { s.stop = true; },
  ]) {
    const state = await issued(t);
    change(state);
    const w = await open(state, assert.fail);
    assert.equal(await w.release(), false);
    assert.equal(state.attempts, 0);
  }
});

test('one check per start or repeat, with both amounts on the original day after retirement', async t => {
  for (const status of ['cancelled', 'expired', 'agreement_rejected']) {
    const state = await issued(t);
    state.operation.status = status;
    const retire = ask => {
      assert.deepEqual(ask(), answer(state));
      if (state.attempts === 1) refuse('agreement_handoff_issued');
      assert.deepEqual(ask(), answer(state));
      state.protocol.walletAnchor = null;
      return {retired: true};
    };
    const first = await open(state, retire);
    await first.start();
    assert.equal(state.attempts, 1);
    const held = await first.check(false);
    const second = status === 'expired' ? await open(state, retire) : first;
    if (second === first) await second.repeat();
    else await second.start();
    assert.equal(state.attempts, 2);
    const closed = await second.check(true);
    assert.equal(closed.revision, held.revision + 1);
    await second.repeat();
    assert.deepEqual(await second.check(true), closed);
    const again = await open(state, assert.fail);
    await again.start();
    assert.deepEqual(await again.check(true), closed);
    assert.equal(state.attempts, 2);
  }
});

test('each refusal and every inconclusive retirement answer leaves the wallet held', async t => {
  const state = await issued(t);
  const responses = ['agreement_handoff_issued', 'agreement_signed_record_present', 'agreement_handoff_unproven',
    'agreement_delivery_unproven', 'agreement_lane_held', 'agreement_plan_missing', 'not_found', 'other_code',
    undefined, null, false, {}, {retired: false}, {retired: 1}, {retired: true, code: 'other_code'}];
  const w = await open(state, ask => {
    assert.deepEqual(ask(), answer(state));
    const reply = responses[state.attempts - 1];
    if (typeof reply === 'string') refuse(reply);
    return reply;
  });
  const doc = await w.journal.read();
  for (let i = 0; i < responses.length; i++) {
    if (i) await w.repeat();
    else await w.start();
    assert.equal(state.attempts, i + 1);
    assert.deepEqual(await w.check(false), doc);
  }
});

test('a later chain receipt follows passive settlement of the recorded order', async t => {
  const state = await issued(t), w = await open(state, () => refuse('agreement_handoff_issued'));
  await w.start();
  await w.check(false);
  const txHash = 'f'.repeat(64), chainIdentity = state.operation.terms.domain.chainIdentity;
  state.protocol.walletAnchorReceipt = {transactionRef: {value: txHash}, nonce: 7};
  let reads = 0;
  state.verify = (operationId, stage) => {
    reads++;
    return {operationId, stage, status: 'verified', evidence: {txHash, nonce: 7, chainIdentity}};
  };
  await w.repeat();
  assert.deepEqual([state.attempts, reads, w.run.heldStep(id)], [1, 1, null]);
  const doc = await w.journal.read();
  assert.equal(doc.settlementIntents.length, 1);
  assert.match(doc.settlementIntents[0].settlementId, /:anchor:.*:executed$/);
  assert.equal(doc.useIntents[id][slot].closed, false);
});

test('a different claim at the closing save keeps the approval open', async t => {
  const state = await issued(t), w = await open(state, ask => {
    assert.deepEqual(ask(), answer(state));
    state.history[2].data.nonce++;
    return {retired: true};
  });
  await w.start();
  assert.equal(state.attempts, 1);
  await w.check(false);
});

test('the client claim stays bound to the planned order through both reads', async t => {
  const state = await issued(t), answers = [];
  const w = await open(state, ask => {
    const {planned, walletAnchor} = state.protocol;
    answers.push(ask());
    state.protocol.planned = {...planned, anchorAddress: 'another order'};
    answers.push(ask());
    state.protocol.planned = planned;
    state.protocol.walletAnchor = {...walletAnchor, receiptContentHash: '0'.repeat(64)};
    answers.push(ask());
    refuse('agreement_delivery_unproven');
  });
  await w.start();
  assert.deepEqual(answers, [answer(state), incomplete, incomplete]);
  await w.check(false);
});

test('the client checks an issued order with a saved signed record before closing it', async t => {
  const state = await issued(t), create = state.paid.originalRequest.params[0];
  const bytes = Buffer.from(JSON.stringify(create.transaction)).toString('base64');
  state.records.push({state: 'signed', bytes, artifactHash: state.requestHash, passId: 'order', kind: 'create'});
  const w = await open(state, ask => {
    assert.deepEqual(ask(), answer(state));
    if (state.attempts === 1) refuse('agreement_handoff_issued');
    return {retired: true};
  });
  await w.start();
  await w.check(false);
  await w.repeat();
  await w.check(true);
  assert.equal(state.attempts, 2);
});
