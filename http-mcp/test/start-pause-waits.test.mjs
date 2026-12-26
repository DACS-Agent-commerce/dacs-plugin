import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { tp1WireProfile } from '../public/portal/tp1-profile.mjs';
import { createOperationStore } from '../src/operations.mjs';
import { createAgreementCreateDelivery } from '../src/portal/agreement-create-delivery.mjs';
import { createStartIntents } from '../src/portal/start-intent.mjs';
import { createApprovalWithdrawal } from '../src/sdk/approval-withdrawal.mjs';
import { purchasePathHeld } from '../src/sdk/purchase-hold.mjs';
import { endAgreement } from '../src/sdk/unsent-agreement.mjs';
import { createSignedLaneReader } from '../src/wallet/signed-relay-admission.mjs';
import { purchasePause } from './helpers/purchase-pause.mjs';

const wallet = '0x' + 'ab'.repeat(32), id = 'order', jobId = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const listingPin = { listingId: 'listing', version: 1, contentHash: 'c1'.repeat(32) }, requestId = 'c0ffee00-0000-4000-8000-000000000002';
const named = { buyer: 'did:demos:agent:' + wallet.slice(2), seller: 'seller', jobId, listingPin, expiresAt: 1 };
const scope = { ...named, contextScopeHash: 'c2'.repeat(32), agreementHash: null, route: '/dacs/v1/sessions/begin' };
const proofPayload = { requestId, ...named, scopeHash: sha256Hex(canonicalize(scope)) };

// A saved answer at the signed step. The delivery reader can give it back without asking for a signature.
function signedAnswer() {
  const bundle = { sessionNonce: 'saved' }, { buyer, seller } = scope;
  return {
    sessionBegin: { scope, requestId, proofPayload, buyerProofMessage: `dacs-session-begin:v1:${canonicalize(proofPayload)}`, claim: 'did:demos:agent:session' },
    sessionDelegation: { payload: { buyer, seller, jobId, listingPin, sessionPublicKey: 'session' }, signature: 'saved' }, delegationMessage: 'delegation',
    challenge: bundle, challengeScope: { generatedAt: 1 }, identity: { bundle, message: 'identity' }, buyerBundle: { ...bundle, presentation: { signatures: [{ signature: 'saved' }] } },
    contextChallenge: { answer: bundle }, contextAcceptance: { resolved: {} },
    planned: { draft: { generatedAt: 1, parties: ['buyer', 'seller'].map(role => ({ role, vetRecordRef: {} })) } },
    signatures: { agreement: 'saved' },
  };
}

// Exercise the stage handlers in isolation. No server listens and the installed HTTP admission check stays held.
function stages(t, { withdrawal, readback, walletOwner = () => 'owner', readPurchase, endWithdrawn } = {}) {
  const w = purchasePause(t), calls = [], handlers = new Map();
  const expiresAt = new Date(Date.now() + 60_000).toISOString();
  const operation = { id, accountId: 'owner', termsHash: 'terms', expiresAt, handoffExpiresAt: expiresAt, status: 'agreement_pending',
    state: { protocol: {} }, terms: { buyer: { wallet }, seller: { claim: scope.seller },
      protocol: { jobId, wireProfile: tp1WireProfile(), sellerTransport: { delegation: 'test' } } } };
  const unused = () => assert.fail('no active client call');
  const starts = createStartIntents({
    accounts: { walletOwner }, readPurchase: readPurchase ?? (() => ({ ...operation })),
    purchases: { agreementIdentity: unused, agreementDelegation: unused, agreementIdentityAccept: unused,
      agreementContextAccept: unused, agreementPlan: unused, agreementSubmit: unused },
    endWithdrawn: endWithdrawn ?? (async () => { calls.push('withdrawal'); return (await withdrawal?.(w, operation)) ?? false; }),
    admittedBindingFor: async () => { calls.push('selector'); operation.state.protocol = signedAnswer(); return {}; },
    chain: { getAddressNonce: () => { calls.push('nonce'); return 0; } }, paidWriteFeeCeilingOs: '1',
  });
  starts.mount({ post(path, json, api) { handlers.set(path.split('/').at(-1), api); }, use() {} }, {
    api: (run, { beforeRead }) => ({ run, beforeRead }), address: value => value, stopGuard: w.guard,
    answerView: (row, extra) => extra ?? { id: row.id },
    askClient: async (operationId, ask, readBack, check) => {
      check();
      calls.push('readback');
      const answer = readBack();
      await readback?.(w, starts);
      return answer;
    },
  });
  const start = (click = true) => handlers.get('start').run({ params: { id }, startBody: { token: 'owner', address: wallet, ...(click && { buyerClick: true }) } });
  const sign = () => handlers.get('sign').run({ params: { id }, startBody: { token: 'owner', intent: starts.current(id).id } });
  return { ...w, calls, handlers, start, sign, starts, operation, current: () => starts.current(id) };
}

test('the installed purchase hold applies to a buyer click and each later stage', t => {
  const w = stages(t);
  assert.equal(purchasePathHeld(), true);
  assert.equal(w.handlers.size, 6);
  for (const [action, { beforeRead }] of w.handlers) {
    const body = action === 'start' ? { token: 'owner', address: wallet, buyerClick: true } : { token: 'owner', intent: 'saved' };
    assert.throws(() => beforeRead({ body }), { code: 'purchase_path_held' });
  }
  assert.deepEqual(w.calls, []);
});

const ended = { code: 'intent_refused', message: 'This purchase has ended. Open the saved purchase to see where it stands.' };

test('Start reports an ended purchase without saving a pause for a stop during withdrawal', async t => {
  const w = stages(t, { withdrawal(pause, operation) {
    operation.status = 'cancelled';
    pause.stop();
    return true;
  } });
  await assert.rejects(w.start(), ended);
  assert.deepEqual(w.rows(), []);
  assert.deepEqual(w.calls, ['withdrawal']);
  assert.equal(w.current(), null);
});

test('Start reports an ended purchase and keeps another request’s pause during withdrawal', async t => {
  const w = stages(t, { withdrawal(pause, operation) {
    operation.status = 'cancelled';
    pause.guard.commitObservation({ operationId: id, route: 'intent/begin' });
    return true;
  } });
  await assert.rejects(w.start(), ended);
  assert.deepEqual(w.rows(), [[id, 'intent/begin']]);
  assert.deepEqual(w.calls, ['withdrawal']);
  assert.equal(w.current(), null);
});

test('Start reports the withdrawal saved by CREATE delivery when a stop arrives before it returns', async t => {
  const at = Date.now(), now = () => at;
  const w = stages(t, {
    readPurchase: operationId => ops.get('owner', operationId),
    endWithdrawn: operationId => delivery.endWithdrawn(operationId),
  });
  const { db, starts, operation } = w;
  const ops = createOperationStore({ db, handoffSecret: 'test'.repeat(8), now }), signedLane = createSignedLaneReader({ db });
  db.prepare('UPDATE operations SET terms = ?, state = ?, expires_at = ?, handoff_expires_at = ? WHERE id = ?')
    .run(JSON.stringify(operation.terms), JSON.stringify(operation.state), operation.expiresAt, operation.handoffExpiresAt, id);
  const delivery = createAgreementCreateDelivery({ db, starts, signedLane, now, gates: {
    purchasesOn: () => true, stopped: w.guard.stoppedNow, bindingCause: () => null, pathHeld: () => false,
    async endPurchase(args) {
      assert.deepEqual(args, { accountId: 'owner', operationId: id, why: 'withdrawn' });
      const result = endAgreement({ ...args, db, ops, delivery, signedLane, now });
      await Promise.resolve();
      w.stop();
      return { ended: result, walletRelease: null };
    },
  } });
  assert.equal(createApprovalWithdrawal({ db, now })(id, 'owner'), true);
  await assert.rejects(w.start(), ended);
  assert.equal(ops.get('owner', id).status, 'cancelled');
  assert.equal(w.guard.stoppedNow(), true);
  assert.deepEqual(w.rows(), []);
  assert.deepEqual(w.calls, []);
  assert.equal(w.current(), null);
});

test('a stop during the withdrawal check precedes session selection on Start', async t => {
  for (const reject of [false, true]) {
    const w = stages(t, { withdrawal(pause) { pause.stop(); if (reject) throw new Error('unavailable'); } });
    await assert.rejects(w.start(), { code: 'writes_stopped' });
    assert.deepEqual(w.calls, ['withdrawal']);
    assert.equal(w.current(), null);
    assert.deepEqual(w.rows(), [[id, 'intent/start']]);
    w.remove();
    await assert.rejects(w.start(false), { code: 'writes_suspended' });
    assert.deepEqual(w.calls, ['withdrawal']);
  }
});

test('a pause saved during the withdrawal check remains until a new Start click', async t => {
  for (const clicked of [true, false]) {
    let first = true;
    const w = stages(t, { withdrawal(pause) {
      if (first) pause.guard.commitObservation({ operationId: id, route: 'intent/begin' });
      first = false;
    } });
    await assert.rejects(w.start(clicked), { code: 'writes_suspended' });
    assert.deepEqual(w.calls, ['withdrawal']);
    assert.deepEqual(w.rows(), [[id, 'intent/begin']]);
    assert.equal(w.current(), null);
    await w.start();
    assert.deepEqual(w.calls, ['withdrawal', 'withdrawal', 'selector', 'nonce']);
    assert.deepEqual(w.rows(), []);
    assert.deepEqual(await w.sign(), { id });
  }
});

test('Start checks the purchase binding again when the withdrawal decision settles', async t => {
  const w = stages(t, { withdrawal(pause, operation) { operation.termsHash = 'other'; } });
  await assert.rejects(w.start(), { code: 'intent_refused' });
  assert.deepEqual(w.calls, ['withdrawal']);
  assert.equal(w.current(), null);
});

const changed = { code: 'intent_refused', message: 'the purchase changed. Start again to go on from the saved steps.' };

test('Start checks the original account when the purchase and wallet link change together', async t => {
  for (const relinked of [false, true]) {
    let owner = 'owner';
    const w = stages(t, { walletOwner: () => owner, withdrawal(pause, operation) {
      operation.accountId = 'other';
      if (relinked) owner = operation.accountId;
      return false;
    } });
    await assert.rejects(w.start(), relinked ? changed : { code: 'wrong_wallet' });
    assert.deepEqual(w.calls, ['withdrawal']);
    assert.equal(w.current(), null);
  }
});

test('Start checks the original status when the withdrawal decision leaves the purchase open', async t => {
  const w = stages(t, { withdrawal(pause, operation) {
    operation.status = 'awaiting_approval';
    return false;
  } });
  await assert.rejects(w.start(), changed);
  assert.deepEqual(w.calls, ['withdrawal']);
  assert.equal(w.current(), null);
});

test('the sign step checks for a stop or a pause after reading a saved delivery', async t => {
  for (const mode of ['stop', 'pause', 'rejected']) {
    const stopped = mode !== 'pause';
    const w = stages(t, { readback(pause) {
      if (stopped) pause.stop();
      else pause.guard.commitObservation({ operationId: id, route: 'intent/sign' });
      if (mode === 'rejected') throw new Error('unavailable');
    } });
    await w.start();
    const record = w.current();
    assert.equal(record.stage, 'sign');
    await assert.rejects(w.sign(), { code: stopped ? 'writes_stopped' : 'writes_suspended' });
    assert.equal(w.current(), record);
    assert.deepEqual(w.rows(), [[id, 'intent/sign']]);
    if (stopped) w.remove();
    await assert.rejects(w.sign(), { code: 'writes_suspended' });
    assert.deepEqual(w.calls, ['withdrawal', 'selector', 'nonce', 'readback']);
  }
});

test('sign readback publishes only for the Start that requested it', async t => {
  const w = stages(t, { readback(pause, starts) { starts.revoke(id); } });
  await w.start();
  await assert.rejects(w.sign(), { code: 'intent_refused' });
  assert.equal(w.current(), null);
  assert.deepEqual(w.calls, ['withdrawal', 'selector', 'nonce', 'readback']);
});
