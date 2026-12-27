import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import express from 'express';
import { createOperationStore } from '../src/operations.mjs';
import { createPortalRouter } from '../src/portal/routes.mjs';
import { endAgreement, shownPurchase } from '../src/sdk/unsent-agreement.mjs';
import { earlierVersionText, NODE_CHANGED_TEXT } from '../src/sdk/purchase-refusals.mjs';
import { createSignedLaneReader } from '../src/wallet/signed-relay-admission.mjs';
import { purchasePause } from './helpers/purchase-pause.mjs';
import { PUBLIC_ORIGIN, recordingLogger } from './helpers/relay-world.mjs';

async function expired(t, { walletRelease, shown = {}, end = endAgreement, createDelivery, evidence = {} } = {}) {
  const { db, guard, rows, stop } = purchasePause(t), calls = [];
  const ops = createOperationStore({ db, handoffSecret: Buffer.alloc(32) });
  // The link of the page is still live; only the time to approve is over.
  db.prepare('UPDATE operations SET terms = ?, handoff_expires_at = ? WHERE id = ?')
    .run(JSON.stringify({ buyer: { wallet: 'buyer' }, seller: {} }), new Date(Date.now() + 900000).toISOString(), 'order');
  const read = () => ops.get('owner', 'order');
  let state = 'issued';
  const delivery = { releaseRecord: ({ operationId }) => ({ complete: true, operationId, delivery: { state, requestHash: 'a'.repeat(64) } }) };
  const purchases = {
    portalOperation: read, portalEvidence: () => evidence,
    status: () => ({ operation: { ...read(), status: read().status === 'agreement_pending' ? 'expired' : read().status } }),
  };
  const router = createPortalRouter({
    config: { publicOrigin: PUBLIC_ORIGIN }, db, operations: ops, stopGuard: guard, purchases, createDelivery, logger: recordingLogger(),
    shownPurchase: args => ({ ...shownPurchase({ ...args, ops, delivery, now: Date.now }), ...shown }),
    endPurchase: async args => {
      calls.push(args.why);
      return { ended: end({ ...args, db, ops, delivery, signedLane: createSignedLaneReader({ db }), now: Date.now }), walletRelease };
    },
  });
  const server = express().use(router).listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const post = async (action, body = {}) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/portal/api/purchase/order/${action}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: 'test', ...body }),
    });
    const data = await response.json();
    assert.equal(response.status, 200, JSON.stringify(data));
    return data;
  };
  guard.commitObservation({ operationId: 'order', route: 'intent/sign' });
  return { post, read, rows, calls, ops, db, stop, fetched: () => { state = 'claimed'; } };
}

test('the expired view identifies a saved wallet hold until the purchase ends', async t => {
  const { post, read, rows, calls, ops } = await expired(t);
  const free = await post('view');
  assert.equal(free.walletHeld, false);
  assert.doesNotMatch(free.evidence.next ?? '', /still holds your wallet/);
  ops.record('order', 'protocol_wallet_anchor_intent', {});
  const view = await post('view');
  assert.deepEqual([view.status, view.canDecline, view.writesSuspended], ['expired', false, true]);
  assert.equal(view.walletHeld, true);
  assert.match(view.evidence.next, /still holds your wallet/);
  assert.deepEqual([calls, read().status, rows()], [[], 'agreement_pending', [['order', 'intent/sign']]]);
  const ended = await post('decline', { page: 'agreement' });
  assert.deepEqual([calls, ended.status, ended.canDecline, rows()], [['agreement'], 'cancelled', undefined, []]);
});

for (const status of ['expired', 'cancelled']) test(`an unreadable event for the same wallet leaves the ${status} release unknown`, async t => {
  const { db, ops, read, post, rows, calls } = await expired(t);
  ops.record('order', 'protocol_wallet_anchor_intent', {});
  if (status === 'cancelled') ops.transition('order', 'agreement_pending', 'cancelled');
  const { operation } = ops.createIdempotent({ accountId: 'owner', kind: 'purchase', idempotencyKey: 'other', request: {},
    status: 'cancelled', terms: read().terms, termsHash: 'other', expiresAt: read().expiresAt });
  db.prepare('INSERT INTO operation_events (operation_id, seq, at, type, data) VALUES (?, 2, ?, ?, ?)').run(operation.id, read().expiresAt, 'other', '{');
  assert.throws(() => ops.history(operation.id), SyntaxError);
  const before = ops.history('order'), view = await post('view');
  assert.equal(view.status, status);
  assert.match(view.evidence.next, /wallet release cannot be read/i);
  assert.doesNotMatch(view.evidence.next, /was released|is free/i);
  if (status === 'expired') assert.equal(view.walletHeld, true);
  else assert.match(view.evidence.next, /Do not send its request again/);
  assert.deepEqual([view.walletRelease, view.writesSuspended, calls, rows(), ops.history('order')], [undefined, true, [], [['order', 'intent/sign']], before]);
});

test('a fetched request whose outcome is unknown stays paused with no end action', async t => {
  const { post, rows, fetched, calls } = await expired(t);
  fetched();
  const view = await post('view');
  assert.deepEqual([view.evidence.outcomeUnknown, view.canDecline, calls, rows()], [true, undefined, [], [['order', 'intent/sign']]]);
});

test('a refused No keeps the pause even when a separate action already ended the purchase', async t => {
  const { post, rows, fetched, ops } = await expired(t);
  ops.transition('order', 'agreement_pending', 'cancelled');
  fetched();
  const refused = await post('decline', { page: 'agreement' });
  assert.equal(refused.ended.state, 'already-started');
  assert.deepEqual([refused.writesSuspended, rows()], [true, [['order', 'intent/sign']]]);
  ops.record('order', 'protocol_wallet_anchor_intent', {});
  const { evidence } = await post('view');
  assert.match(evidence.next, /wallet may still be locked\. Do not send its request again\.$/);
});

test('an active stop keeps a paused expiry read only', async t => {
  const { post, stop, rows, calls } = await expired(t);
  stop();
  const view = await post('view');
  assert.deepEqual([view.status, view.canDecline, view.writesStopped, view.walletHeld], ['expired', false, true, false]);
  assert.equal(view.purchaseHeld, true);
  assert.deepEqual([calls, rows()], [[], [['order', 'intent/sign']]]);
});

for (const state of ['try-again', 'uncertain']) test(`an ended purchase keeps its pause when wallet release reports ${state}`, async t => {
  const { post, ops, calls, rows } = await expired(t, { walletRelease: { state, purchaseId: 'order' } });
  ops.record('order', 'protocol_wallet_anchor_intent', {});
  const answer = await post('decline', { page: 'agreement' });
  assert.deepEqual([answer.ended.state, answer.status, answer.walletRelease.state], ['ended', 'cancelled', state]);
  assert.equal(answer.writesSuspended, true);
  assert.doesNotMatch(answer.evidence.next ?? '', /release|wallet|send/i);
  const reload = await post('view');
  assert.equal(reload.writesSuspended, true);
  assert.equal(reload.canDecline, undefined);
  assert.equal(reload.evidence.next, 'This purchase was cancelled. Its wallet may still be locked. Do not send its request again.');
  ops.record('order', 'protocol_wallet_anchor_not_issued', {});
  assert.doesNotMatch((await post('view')).evidence.next ?? '', /wallet release|still be locked/i);
  assert.deepEqual([calls, rows()], [['agreement'], [['order', 'intent/sign']]]);
});

test('a paused earlier purchase past expiry gives the same read-only guidance with or without protocol evidence', async t => {
  const evidence = { protocol: { next: 'previous step' } };
  const { post, calls, rows } = await expired(t, { shown: { earlierVersion: true }, evidence });
  const view = await post('view');
  assert.equal(view.canDecline, undefined);
  assert.equal(view.evidence.protocol.next, view.evidence.next);
  assert.match(view.evidence.next, /earlier version.*Do not pay again/);
  delete evidence.protocol;
  assert.equal((await post('view')).evidence.next, view.evidence.next);
  assert.deepEqual([calls, rows()], [[], [['order', 'intent/sign']]]);
});

test('earlier purchase wording offers No only for an available action', () => {
  assert.doesNotMatch(earlierVersionText({ canDecline: false }), /with No/);
  assert.doesNotMatch(earlierVersionText({ held: true, canDecline: true }), /with No/);
  assert.match(earlierVersionText({ canDecline: true }), /with No/);
});

test('No waits for a saved end even with an accepted answer', async t => {
  const { post, read, rows } = await expired(t, { end: () => ({ state: 'ended' }) });
  const result = await post('decline', { page: 'agreement' });
  assert.equal(result.ended.state, 'ended');
  assert.equal(read().status, 'agreement_pending');
  assert.deepEqual([result.writesSuspended, rows()], [true, [['order', 'intent/sign']]]);
});

test('No keeps the pause when the saved end has an unknown outcome at the final check', async t => {
  let reads = 0;
  const { post, read, rows } = await expired(t, {
    // The end answer sees a known outcome. The fresh check and the page see an unknown one.
    shown: { get outcomeUnknown() { return ++reads > 1; } },
  });
  const result = await post('decline', { page: 'agreement' });
  assert.equal(result.ended.state, 'ended');
  assert.equal(read().status, 'cancelled');
  assert.equal(result.evidence.outcomeUnknown, true);
  assert.deepEqual([result.writesSuspended, rows()], [true, [['order', 'intent/sign']]]);
});

test('the node change follows the expiry and any saved wallet hold', async t => {
  const { post, ops } = await expired(t, { shown: { nodeChanged: true } });
  const free = await post('view');
  assert.equal(free.evidence.next, `The approval time has passed. ${NODE_CHANGED_TEXT}`);
  ops.record('order', 'protocol_wallet_anchor_intent', {});
  const held = await post('view');
  assert.equal(held.evidence.next, `The approval time has passed. This purchase still holds your wallet. ${NODE_CHANGED_TEXT}`);
});

test('a pending purchase uses the saved retirement of a claimed request on each view', async t => {
  let retirement = null;
  const createDelivery = {
    forOperation: () => ({ id: 'delivery', state: 'claimed', retirement }),
    unsignedRequest: () => ({}),
  };
  const { post, calls } = await expired(t, { shown: { status: 'agreement_pending' }, createDelivery });
  for (retirement of [null, 'pending-retirement', 'retired']) {
    const view = await post('view');
    assert.equal(view.delivery.canProveUnused, true);
    assert.equal(view.canDecline, retirement === 'retired');
  }
  assert.deepEqual(calls, []);
});
