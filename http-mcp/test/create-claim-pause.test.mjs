import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { canonicalize } from '@kynesyslabs/dacs';
import { createAgreementCreateRouter } from '../src/portal/agreement-create-routes.mjs';
import { createAgreementCreateEvidenceRouter } from '../src/portal/agreement-create-evidence.mjs';
import { transaction } from '../src/store/database.mjs';
import { ChallengeError } from '../src/wallet/challenges.mjs';
import { purchasePause } from './helpers/purchase-pause.mjs';

// The delivery and the challenge verifier mark their admission points. Only the router and the pause store have effects.
async function claims(t) {
  const w = purchasePause(t), events = [];
  const operation = { id: 'order', accountId: 'owner', terms: { buyer: { wallet: 'buyer' } },
    expiresAt: new Date(Date.now() + 60_000).toISOString(), state: { protocol: { planned: { plan: {} } } } };
  const app = express();
  app.use(createAgreementCreateRouter({
    purchases: { portalOperation: (id, token) => id === operation.id && token === 'owner' ? operation : null },
    accounts: { walletOwner: () => operation.accountId },
    starts: { current: () => ({ id: 'start', wallet: 'buyer', expiresAt: Date.now() + 60_000 }) },
    delivery: {
      gate: () => null,
      forOperation: () => ({ id: 'delivery', feeCeilingOs: '1' }),
      claim: ({ consume, mintRelay }) => transaction(w.db, () => {
        events.push('admitted');
        consume();
        return { journalCapability: 'recorded', relayAccess: mintRelay() };
      }),
    },
    challenges: { verifyAndConsume({ signature, beforeConsume }) {
      if (signature === 'invalid') throw new ChallengeError('bad_signature', 'invalid');
      events.push('verified');
      if (signature === 'stop') w.stop();
      beforeConsume();
      events.push('consumed');
    } },
    relayAccess: { mint() { events.push('issued'); return {}; } },
    stopGuard: { ...w.guard, checkEffect(input) { events.push('pause'); return w.guard.checkEffect(input); }, beginResume(input) { events.push('pause'); return w.guard.beginResume(input); } },
  }));
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await new Promise((resolve, reject) => server.once('listening', resolve).once('error', reject));
  async function post(signature, token = 'owner') {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/portal/api/purchase/order/agreement-create/claim`, {
      method: 'POST', body: canonicalize({ token, challengeId: 'claim', signature, feeCeilingOs: '1' }),
    });
    return [response.status, (await response.json()).error];
  }
  return { ...w, events, post };
}

test('a CREATE claim reads the pause only after the challenge signature is accepted', async t => {
  const w = await claims(t);
  w.guard.commitObservation({ operationId: 'order', route: 'agreement-create/challenge' });
  assert.deepEqual(await w.post('invalid'), [400, 'bad_signature']);
  assert.deepEqual(w.rows(), [['order', 'agreement-create/challenge']]);
  assert.deepEqual(w.events, ['admitted']);
  w.events.length = 0;
  const saved = w.rows();
  assert.deepEqual(await w.post('accepted'), [409, 'writes_suspended']);
  assert.deepEqual(w.rows(), saved);
  assert.deepEqual(w.events.slice(-3), ['admitted', 'verified', 'pause']);
  assert.equal(w.events.includes('issued'), false);
  w.guard.beginResume({ operationId: 'order', route: 'agreement-create/challenge' }).taken();
  w.events.length = 0;
  assert.deepEqual(await w.post('accepted'), [200, undefined]);
  assert.deepEqual(w.events, ['admitted', 'verified', 'pause', 'consumed', 'issued']);
  assert.deepEqual(w.rows(), []);
});

test('a stop at verified claim admission saves the pause outside the delivery transaction', async t => {
  const w = await claims(t);
  assert.deepEqual(await w.post('stop', 'other'), [404, 'not_found']);
  assert.deepEqual(w.events, []);
  assert.deepEqual(w.rows(), []);
  assert.deepEqual(await w.post('stop'), [409, 'writes_stopped']);
  assert.deepEqual(w.rows(), [['order', 'agreement-create/claim']]);
  assert.deepEqual(w.observations, [false], 'one observation after rollback');
  assert.equal(w.guard.status().suspension.acknowledged, true);
  assert.deepEqual(w.events, ['admitted', 'verified', 'pause']);
  w.remove();
  assert.throws(() => w.guard.afterAuthorization({ operationId: 'order', route: 'agreement-create/pass', automatic: true }), { code: 'writes_suspended' });
  const saved = w.rows();
  assert.deepEqual(await w.post('accepted'), [409, 'writes_suspended']);
  assert.deepEqual(w.rows(), saved);
  assert.deepEqual(w.events.slice(-3), ['admitted', 'verified', 'pause']);
  assert.equal(w.events.includes('issued'), false);
  w.guard.beginResume({ operationId: 'order', route: 'agreement-create/challenge' }).taken();
  w.events.length = 0;
  assert.deepEqual(await w.post('accepted'), [200, undefined]);
  assert.equal(w.events.filter(event => event === 'issued').length, 1);
  assert.deepEqual(w.rows(), []);
});

test('order and evidence errors log the route template and fixed code', async t => {
  const events = [], logger = { error(...args) { events.push(args); } };
  const fail = () => { throw new Error('TEST detail'); };
  const delivery = { gate: fail, admitJournal: fail }, app = express();
  app.use(createAgreementCreateRouter({ delivery, logger }));
  app.use(createAgreementCreateEvidenceRouter({ delivery, logger, stopGuard: purchasePause(t).guard }));
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise(resolve => server.close(resolve)));
  await new Promise((resolve, reject) => server.once('listening', resolve).once('error', reject));
  for (const [step, request] of [['claim', { challengeId: 'TEST', signature: 'TEST', feeCeilingOs: '1' }], ['retire', { hash: null, history: [] }]]) {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/portal/api/purchase/order/agreement-create/${step}`, {
      method: 'POST', body: canonicalize({ token: 'TEST', ...request }),
    });
    assert.equal(response.status, 500);
    assert.equal((await response.json()).error, 'server_error');
    assert.deepEqual(events.splice(0), [['agreement_create_error', { code: 'server_error', path: `/portal/api/purchase/:id/agreement-create/${step}` }]]);
  }
});
