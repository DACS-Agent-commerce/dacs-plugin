// The linked buyer's page drives the mounted Start routes and the Agreement record delivery.
import './helpers/lift-purchase-hold.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_DISCOVERY_PATH as discovery, DACS_SELLER_HTTP_PATHS as routes, DACS_SELLER_SESSION_PATHS as session } from '@kynesyslabs/dacs/wire';

const { mountedStart, pendingAfterJournal } = await import('./helpers/mounted-start.mjs');
const proof = 'approveSessionBeginProof', approval = 'approvePurchaseIntent';
const quiet = { signatures: 0, seller: [], transactions: [], confirms: 0, broadcasts: 0 };
const begun = { ...quiet, signatures: 1, seller: [session.begin, discovery] };
const throughContext = [...begun.seller, session.bootstrap, session.identity, routes.contextChallenge, routes.context];

test('a linked buyer approves the proof and Start and sends one Agreement record', async t => {
  const w = await mountedStart(t);
  const order = await w.prepare('first');
  const result = await w.run(order, [true, true]);
  assert.deepEqual([result.kind, result.outcome, result.code], ['create', 'submitted', null], JSON.stringify(w.effects()));
  assert.deepEqual(w.stages, ['start', 'begin', 'delegation', 'presentation', 'context', 'sign']);
  assert.deepEqual(w.dialogs, [[proof, 0, 0], [approval, 1, 2]]);
  assert.deepEqual(w.effects(), {
    signatures: 10, seller: [...throughContext, routes.state, routes.proposals, routes.state, routes.state],
    transactions: ['storageProgram'], confirms: 1, broadcasts: 1,
  });
  const p = w.protocol(order);
  assert.deepEqual(w.messages.slice(0, 5), [p.sessionBegin.buyerProofMessage, p.delegationMessage, p.identity.message,
    'dacs-payee-bound-agreement:v1:' + p.planned.plan.agreementHash, w.claimMessage]);
  assert.deepEqual(w.messages.slice(5), w.auth.map(({ identity, timestamp }) => {
    assert.equal(identity, `ed25519:${w.address}`);
    assert.match(timestamp, /^\d+$/);
    return sha256Hex(`${identity}:${timestamp}`);
  }));
  assert.deepEqual(w.signingSteps, [1, 2, 3, 5, 6, 6, 6, 6, 6, 6]);
  assert.ok(p.sessionDelegation.signature && p.contextAcceptance.resolved && p.planned && p.signatures);
  assert.deepEqual(w.results, [{ recorded: true, count: 1 }]);
  assert.equal(w.node.confirms[0].hash, w.node.broadcasts[0].hash);
  assert.equal(w.node.broadcasts[0].content.data[1].data.jobId, p.sessionBegin.scope.jobId);
});

for (const [step, decisions, expected, dialogs] of [
  ['proof', ['rejected'], quiet, [[proof, 0, 0]]],
  ['Start', [true, 'rejected'], begun, [[proof, 0, 0], [approval, 1, 2]]],
]) {
  test(`declining the ${step} ends the request at that dialog and leaves a new Start available`, async t => {
    const w = await mountedStart(t);
    const order = await w.prepare('declined');
    const answer = await w.run(order, decisions);
    assert.ok(answer.ended);
    assert.deepEqual(w.dialogs, dialogs);
    assert.deepEqual(w.effects(), expected);
    assert.deepEqual(w.stages, step === 'proof' ? ['start'] : ['start', 'begin']);
    const next = await w.prepare('next');
    assert.notEqual(next.id, order.id);
    await assert.rejects(w.run(next, [false]), { code: 'not_approved_in_time', notSent: true });
    assert.deepEqual(w.dialogs, [...dialogs, [proof, expected.signatures, expected.seller.length]]);
    assert.deepEqual(w.effects(), expected);
  });
}

test('a dismissed proof keeps the same unsigned request for the next Start', async t => {
  const w = await mountedStart(t);
  const order = await w.prepare('proof');
  await assert.rejects(w.run(order, [false]), { code: 'not_approved_in_time', notSent: true });
  const { sessionBegin } = w.protocol(order);
  assert.equal(sessionBegin.body, undefined);
  const missing = await w.post(order, 'intent/begin', { intent: w.intent });
  assert.deepEqual([missing.status, missing.body.error], [409, 'intent_refused']);
  assert.match(missing.body.message, /begin signature is required/);
  assert.deepEqual(w.effects(), quiet);
  await assert.rejects(w.run(order, [true, false]), { code: 'not_approved_in_time', notSent: false });
  assert.deepEqual(w.messages, [sessionBegin.buyerProofMessage]);
  assert.deepEqual(w.dialogs, [[proof, 0, 0], [proof, 0, 0], [approval, 1, 2]]);
  assert.deepEqual(w.effects(), begun);
});

async function checkRestart(w, order, effects) {
  const saved = w.protocol(order), before = await w.post(order, 'view');
  assert.equal(saved.sessionBegin.claim, 'did:demos:agent:' + saved.sessionDelegation.payload.sessionPublicKey);
  assert.deepEqual(w.effects(), effects);
  assert.ok(w.intent);
  await w.restart();
  const old = await w.post(order, 'intent/begin', { intent: w.intent });
  assert.deepEqual([old.status, old.body.error], [409, 'intent_refused']);
  assert.match(old.body.message, /unknown or was replaced/);
  await assert.rejects(w.run(order, []), { status: 409, code: 'intent_refused', message: /Open the saved purchase/ });
  const { status, body } = await w.post(order, 'view');
  assert.deepEqual([before.status, status, body.id, body.status], [200, 200, order.id, 'agreement_pending']);
  assert.deepEqual(body.terms, before.body.terms);
  assert.deepEqual(w.protocol(order), saved);
  assert.deepEqual(w.dialogs, [[proof, 0, 0], [approval, 1, 2]]);
  assert.deepEqual(w.effects(), effects);
}

test('after restart the saved begin remains readable and both the earlier intent and a new Start are refused', async t => {
  const w = await mountedStart(t);
  const order = await w.prepare('restart');
  await assert.rejects(w.run(order, [true, false]), { code: 'not_approved_in_time', notSent: false });
  assert.equal(w.protocol(order).sessionDelegation.signature, undefined);
  await checkRestart(w, order, begun);
});

test('after a lost context reply and restart the plan stays readable and both the earlier intent and a new Start are refused', async t => {
  const w = await mountedStart(t);
  const order = await w.prepare('context');
  await assert.rejects(w.run(order, [true, true], { loseContext: true }), { code: 'bounded_timeout', outcomeUnknown: true });
  const p = w.protocol(order);
  assert.ok(p.planned && p.buyerBundle && p.sessionCommandCapability);
  assert.equal(p.signatures, undefined);
  assert.deepEqual(w.messages, [p.sessionBegin.buyerProofMessage, p.delegationMessage, p.identity.message]);
  await checkRestart(w, order, { ...quiet, signatures: 3, seller: throughContext });
});

test('a changed seller session key requires fresh approval at the gate and the server', async t => {
  const w = await mountedStart(t);
  const order = await w.prepare('key');
  const changed = '22'.repeat(32);
  await assert.rejects(w.run(order, [true, true], {
    signDelegation(payload, options) {
      assert.notEqual(payload.sessionPublicKey, changed);
      const replacement = { ...payload, sessionPublicKey: changed };
      const message = 'dacs-seller-http:v1:delegation:' + canonicalize(replacement);
      return w.gate.signDelegation(replacement, { ...options, message });
    },
  }), { name: 'IntentMismatch', field: 'delegation', message: /differs from the one you approved/ });
  w.replaceClaim(order, 'did:demos:agent:' + changed);
  await assert.rejects(w.run(order, []), { status: 409, code: 'session_gone_reapprove' });
  assert.equal(w.protocol(order).sessionDelegation.signature, undefined);
  assert.deepEqual(w.stages, ['start', 'begin', 'start']);
  assert.deepEqual(w.dialogs, [[proof, 0, 0], [approval, 1, 2]]);
  assert.deepEqual(w.effects(), begun);
});

test('the hosted session checks the original receipt and seller pointer with no further wallet, seller or database action', async t => {
  const { w, current, effects, receipt } = await pendingAfterJournal(t);
  const { readCreateSession } = w.app.services.switchOn.restartParts;
  const before = current(), signal = new AbortController().signal;
  const evidence = await readCreateSession(before, receipt, signal);
  assert.equal(evidence?.current(), true);
  assert.equal(evidence.commitment.status, 'verified');
  assert.equal(await readCreateSession(before, { ...receipt, nonce: '0' }, signal), null);
  const other = structuredClone(before);
  Object.values(other.state.protocol.chainReadback)[0].hash = '0'.repeat(64);
  assert.equal(await readCreateSession(other, receipt, signal), null);
  assert.deepEqual(current(), before);
  assert.deepEqual(w.effects(), effects);
});
