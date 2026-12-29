import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import express from 'express';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { OperationError, SellerRefusedError } from '@kynesyslabs/dacs-client';
import { tp1WireProfile } from '../public/portal/tp1-profile.mjs';
import { classifyToolError } from '../src/mcp/error-classifier.mjs';
import { decodeSellerDataEnvelope } from '../src/mcp/seller-content.mjs';
import { createOperationStore } from '../src/operations.mjs';
import { createPortalRouter } from '../src/portal/routes.mjs';
import { isSellerRefusal, markOwnRefusal, sessionError, startPlan } from '../src/portal/start-disposition.mjs';
import { createStartIntents } from '../src/portal/start-intent.mjs';
import { openDatabase } from '../src/store/database.mjs';
import { purchaseOperation, purchaseService, startPortal } from './helpers/portal-world.mjs';
import { PUBLIC_ORIGIN, recordingLogger } from './helpers/relay-world.mjs';

test('the page and tool distinguish a local refusal from a saved seller answer with the same code', async (t) => {
  const code = 'context_challenge_expired';
  const protocol = { bootstrapEnd: { kind: 'failed-bootstrap', code, status: 409 } };
  const operation = { ...purchaseOperation('op-relay', 'agreement_rejected'), state: { protocol } };
  const local = new OperationError(code, 'The challenge expired here.');
  const seller = new OperationError(code, 'TEST seller message', { status: 409 });
  let refusal = local;
  const { service } = purchaseService({ operation, answers: { agreementPlan() { throw refusal; } } });
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const portal = await startPortal({ db, purchases: service });
  t.after(() => portal.close());

  for (const [error, expected, message, cause] of [
    [local, code, local.message, undefined],
    [seller, 'seller_refused', 'the seller did not accept this request', code],
  ]) {
    refusal = error;
    const { status, body } = await portal.post('agreement/plan', { signature: 'TEST' });
    assert.deepEqual([status, body.error, body.message, body.cause], [409, expected, message, cause]);
    const tool = classifyToolError(error);
    assert.deepEqual([tool.code, tool.message, tool.cause], [expected, message, cause]);
    assert.equal(isSellerRefusal(error), error === seller);
    assert.deepEqual(startPlan(protocol), { kind: 'failed', code, freshPurchase: true });
  }
});

const expired = 'context_challenge_expired';
const words = 'TEST seller message';
const reason = `${expired}: ${words}`;
const { STAGE_HELP } = await import(new URL('./dacs/protocol-purchases.mjs', import.meta.resolve('@kynesyslabs/dacs-client')));
const replay = STAGE_HELP['bootstrap-failed'];
const end = { kind: 'failed-bootstrap', code: expired, status: 409 };
const rejection = { at: '2026-01-01T00:00:00.000Z', step: 'agreement-context', outcome: 'rejected', reason };
const ended = { stage: 'bootstrap-failed', bootstrapEnd: end, attempts: [rejection] };
const refused = 'the seller refused this request';
const saved = 'the seller did not accept this request';
const fixed = 'The purchase step could not be completed.';
const pending = { ...purchaseOperation('op-relay', 'agreement_pending'), state: { protocol: { stage: 'identity', attempts: [] } } };
const rejected = { ...pending, status: 'agreement_rejected', state: { protocol: ended } };

function assertUnconfirmed(read, before, message = reason) {
  const error = Object.freeze(new OperationError(expired, message));
  const result = sessionError(error, read, before);
  assert.ok(result instanceof OperationError);
  assert.equal(isSellerRefusal(result), false);
  assert.deepEqual([result.code, result.message, result.details], [expired, fixed, undefined]);
  const tool = classifyToolError(result);
  assert.deepEqual([tool.code, tool.message, tool.cause, tool.details], [expired, fixed, undefined, undefined]);
  assert.equal(error.message, message);
}

test('a later local step keeps its own error and text on an ended purchase', () => {
  const operation = { ...purchaseOperation('op-relay', 'agreement_rejected'), state: { protocol: ended } };
  const before = structuredClone(operation);
  const local = new OperationError(expired, 'The challenge expired here.');
  const result = sessionError(local, () => operation, before);
  assert.equal(result, local);
  assert.equal(isSellerRefusal(result), false);
  assert.equal(result.message, 'The challenge expired here.');
  const tool = classifyToolError(result);
  assert.deepEqual([tool.code, tool.message, tool.cause, tool.details], [expired, local.message, undefined, undefined]);
  assert.deepEqual(startPlan(ended, { sessionGone: true, delivery: { state: 'claimed' } }), { kind: 'failed', code: expired, freshPurchase: true });
  assert.deepEqual(operation, before);
});

test('a code-only refusal needs the matching terminal context attempt', () => {
  const error = new OperationError(expired, 'The challenge expired here.');
  for (const protocol of [
    undefined, {}, { ...ended, notSaved: true }, { ...ended, bootstrapEnd: { ...end, local: true } },
    { ...ended, bootstrapEnd: { ...end, code: 'context_challenge_failed' } },
    { ...ended, bootstrapEnd: { ...end, status: '409' } },
    { ...ended, attempts: undefined }, { ...ended, attempts: [] },
    { ...ended, attempts: [{ ...rejection, step: 'context-challenge' }] },
    { ...ended, attempts: [rejection, { ...rejection, outcome: 'unknown' }] },
    { ...ended, attempts: [{ ...rejection, reason: `${expired}: another answer` }] },
  ]) {
    const read = () => ({ ...rejected, state: { protocol } });
    assertUnconfirmed(read, pending);
    assertUnconfirmed(read, undefined);
  }
  assert.equal(sessionError(error, () => null), error);
  assert.equal(sessionError(error, () => { throw new Error('read unavailable'); }), error);
  assert.equal(sessionError(error, () => ({ status: 'agreement_pending', state: { protocol: ended } })), error);
  assertUnconfirmed(() => null, pending);
  assertUnconfirmed(() => { throw new Error('read unavailable'); }, pending);
  assertUnconfirmed(() => ({ ...pending, state: { protocol: ended } }), pending);
  assertUnconfirmed(() => rejected, null);
  assertUnconfirmed(() => rejected, undefined);
  assertUnconfirmed(() => rejected, { ...pending, state: { protocol: { notSaved: true } } });
  assertUnconfirmed(() => rejected, { ...pending, state: { protocol: { sessionBegin: {} } } });
  assertUnconfirmed(() => rejected, structuredClone(rejected), words);
  assertUnconfirmed(() => rejected, { ...pending, state: { protocol: { attempts: [rejection] } } });
  markOwnRefusal(error);
  let reads = 0;
  assert.equal(sessionError(error, () => { reads++; return { status: 'agreement_rejected', state: { protocol: ended } }; }), error);
  assert.equal(reads, 0);
});

test('a recorded rejection and the installed client’s replay use the fixed refusal text and the saved status', () => {
  for (const [message, before] of [[reason, pending], [replay, structuredClone(rejected)]]) {
    const error = sessionError(new OperationError(expired, message), () => rejected, before);
    assert.ok(error instanceof SellerRefusedError);
    assert.deepEqual([error.code, error.status, error.message], [expired, 409, refused]);
    const tool = classifyToolError(error);
    assert.deepEqual([tool.code, tool.message, tool.cause, tool.fixed], ['seller_refused', refused, expired, true]);
    assert.ok(!JSON.stringify(tool).includes(words));
  }
  assertUnconfirmed(() => rejected, pending, replay);
  assertUnconfirmed(() => rejected, { ...rejected, state: { protocol: { ...ended, attempts: [] } } }, replay);
});

test('the row before a step distinguishes a new end from an earlier end with identical text', () => {
  const purchase = purchaseOperation('op-relay', 'agreement_pending');
  const sessionBegin = { requestId: 'TEST-request' };
  const before = { ...purchase, state: { protocol: { stage: 'identity', sessionBegin } } };
  const after = { ...purchase, status: 'agreement_rejected', state: { protocol: { ...ended, sessionBegin } } };
  const error = new OperationError(expired, 'The challenge expired here.');
  for (const prior of [structuredClone(after), { ...before, id: 'other' }, { ...before, accountId: 'other' },
    { ...before, termsHash: 'other' }, { ...before, state: { protocol: { sessionBegin: { requestId: 'other' } } } }]) {
    assert.equal(sessionError(error, () => after, prior), error);
    assertUnconfirmed(() => after, prior);
  }
  const again = sessionError(new OperationError(expired, replay), () => after, structuredClone(after));
  assert.ok(again instanceof SellerRefusedError);
  assert.equal(again.message, refused);

  const justEnded = { ...after, state: { protocol: { stage: 'bootstrap-failed', sessionBegin, bootstrapEnd: end } } };
  const step = new OperationError(expired, 'The session ended.');
  assertUnconfirmed(() => null, justEnded, words);
  assertUnconfirmed(() => justEnded, undefined, step.message);
  for (const prior of [null, before, structuredClone(justEnded)]) {
    for (const message of [reason, words, replay]) assertUnconfirmed(() => justEnded, prior, message);
  }
  const result = sessionError(new OperationError(expired, reason), () => after, before);
  assert.ok(result instanceof SellerRefusedError);
  assert.deepEqual([result.message, result.status, result.code], [refused, end.status, expired]);
  const local = { ...justEnded, state: { protocol: { ...justEnded.state.protocol, bootstrapEnd: { ...end, local: true } } } };
  assert.equal(sessionError(step, () => local), step);
  assert.equal(sessionError(step, () => local, before), step);
});

for (const hasHistory of [true, false]) test('the mounted plan and tool agree on refusals beside an earlier end ' + (hasHistory ? 'with' : 'without') + ' history', async (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const ops = createOperationStore({ db, handoffSecret: 'TEST-only-handoff'.repeat(3) });
  const { accountId, terms, termsHash } = purchaseOperation();
  db.prepare("INSERT INTO accounts (id, auth_issuer, auth_subject, created_at) VALUES (?, 'wallet', ?, ?)").run(accountId, accountId, rejection.at);
  const { operation, handoffToken: token } = ops.createIdempotent({
    accountId, kind: 'purchase', idempotencyKey: 'ended', request: {}, status: 'agreement_rejected',
    terms, termsHash, state: { protocol: hasHistory ? ended : { ...ended, attempts: undefined } }, expiresAt: new Date(Date.now() + 60_000).toISOString(),
  });
  const { id } = operation;
  const history = ops.history(id);
  let refusal;
  const { service, calls } = purchaseService({ operation, answers: { agreementPlan() { throw refusal; } } });
  const getByHandoff = t.mock.fn(ops.getByHandoff);
  const outbound = t.mock.fn(() => assert.fail('unexpected outbound call'));
  const app = express();
  app.use(createPortalRouter({ config: { publicOrigin: PUBLIC_ORIGIN }, db, purchases: service, operations: { getByHandoff },
    fetchImpl: outbound, logger: recordingLogger(), timeline: { record() {} } }));
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}/portal/api/purchase/${id}/agreement/plan`;
  const local = new OperationError(expired, 'The challenge expired here.');
  const cases = [
    [new OperationError(expired, reason), fixed, 1, true],
    [new SellerRefusedError(expired, words, 409), refused, 0],
    [new OperationError(expired, words, { status: 409 }), saved, 0],
    [new OperationError(expired, replay), hasHistory ? refused : fixed, 1, !hasHistory],
  ];
  if (hasHistory) cases.push([local, local.message, 1, true]);
  cases.push([new OperationError(expired, words), fixed, 1, true]);
  for (const [error, message, reads, own = false] of cases) {
    refusal = error;
    getByHandoff.mock.resetCalls();
    const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token, signature: 'TEST' }) });
    const page = await response.json();
    const expected = own ? { error: expired, message } : { error: 'seller_refused', message, cause: expired };
    assert.deepEqual([response.status, page], [409, error.details ? { ...expected, details: { status: 409 } } : expected]);
    assert.deepEqual(getByHandoff.mock.calls.map(call => call.arguments), reads ? [[id, token]] : []);
    const result = sessionError(error, () => ops.getByHandoff(id, token), operation);
    if (error === local || !reads) assert.equal(result, error);
    const tool = classifyToolError(result);
    assert.deepEqual([tool.code, tool.message, tool.cause], [page.error, page.message, page.cause]);
    if (!reads) assert.equal(decodeSellerDataEnvelope(tool.details.sellerMessage), words);
    assert.deepEqual(calls.splice(0).map(call => call.name), ['portalOperation', 'portalOperation', 'portalOperation', 'agreementPlan']);
    assert.equal(outbound.mock.callCount(), 0);
    assert.deepEqual(ops.get(accountId, id), operation);
    assert.deepEqual(ops.history(id), history);
  }
});

test('Start matches the plan rejection to the open session and a new recorded attempt', async () => {
  const wallet = '0x' + 'ab'.repeat(32), jobId = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
  const terms = { buyer: { wallet }, seller: { claim: 'seller' }, protocol: { jobId, wireProfile: tp1WireProfile(), sellerTransport: { delegation: true } } };
  const requestId = 'c0ffee00-0000-4000-8000-000000000001', expiresAt = Date.now() + 600_000;
  const named = { jobId, seller: terms.seller.claim, buyer: 'did:demos:agent:' + wallet.slice(2),
    listingPin: { listingId: 'listing', version: 1, contentHash: 'c1'.repeat(32) } };
  const challengeScope = { ...named, generatedAt: Date.now() };
  const scope = { ...named, expiresAt, agreementHash: null, route: '/dacs/v1/sessions/begin', contextScopeHash: sha256Hex(canonicalize(challengeScope)) };
  const proofPayload = { requestId, ...named, expiresAt, scopeHash: sha256Hex(canonicalize(scope)) };
  const bundle = { sessionNonce: 'TEST' };
  const protocol = {
    stage: 'identity', challengeScope, sessionBegin: { scope, requestId, proofPayload, buyerProofMessage: 'dacs-session-begin:v1:' + canonicalize(proofPayload), claim: 'did:demos:agent:session' },
    sessionDelegation: { payload: { ...named, sessionPublicKey: 'session' }, signature: 'saved' }, delegationMessage: 'delegation',
    challenge: bundle, identity: { bundle, message: 'identity' }, buyerBundle: { ...bundle, presentation: { signatures: [{ signature: 'saved' }] } },
    contextChallenge: { answer: bundle }, contextAcceptance: { resolved: { disposition: 'rejected', code: expired, reason, status: 409 } },
  };
  for (const kind of ['new', 'earlier', 'missing', 'other session']) {
    const expiry = new Date(expiresAt).toISOString();
    let row = { ...pending, terms, expiresAt: expiry, handoffExpiresAt: expiry }, reads = 0, calls = 0;
    const unused = () => assert.fail('unexpected client step');
    const intents = createStartIntents({
      accounts: { walletOwner: () => pending.accountId }, chain: { getAddressNonce: () => 1 }, paidWriteFeeCeilingOs: '1',
      readPurchase() { if (calls) reads++; return row; },
      admittedBindingFor() {
        row = { ...row, state: { protocol: { ...protocol, attempts: kind === 'earlier' ? [rejection] : [] } } };
        return true;
      },
      purchases: {
        agreementIdentity: unused, agreementDelegation: unused, agreementIdentityAccept: unused, agreementContextAccept: unused, agreementSubmit: unused,
        agreementPlan() {
          calls++;
          const sessionBegin = kind === 'other session' ? { ...protocol.sessionBegin, requestId: 'other' } : protocol.sessionBegin;
          row = { ...row, status: 'agreement_rejected', state: { protocol: { ...protocol, ...ended, sessionBegin, attempts: kind === 'missing' ? undefined : [rejection] } } };
          throw new OperationError(expired, kind === 'missing' ? words : reason);
        },
      },
    });
    const steps = {};
    intents.mount({ post(path, json, api) { steps[path.split('/').at(-1)] = api; }, use() {} }, {
      api: (run, checks) => ({ run, ...checks }), address: value => value, answerView: (operation, extra) => extra,
    });
    const params = { id: row.id }, token = 'TEST';
    assert.throws(() => steps.start.beforeRead({ body: { address: wallet, token } }), { code: 'purchase_path_held' });
    const { start } = await steps.start.run({ params, startBody: { address: wallet, token } });
    const startBody = { token, intent: start.intent.id };
    assert.throws(() => steps.context.beforeRead({ body: startBody }), { code: 'purchase_path_held' });
    await assert.rejects(steps.context.run({ params, startBody }), error => {
      const tool = classifyToolError(error);
      assert.deepEqual([tool.code, tool.message, tool.cause], kind === 'new' ? ['seller_refused', refused, expired] : [expired, fixed, undefined], kind);
      assert.ok(!JSON.stringify(tool).includes(words));
      return true;
    });
    // A seller answer also checks whether the saved context is still open.
    assert.deepEqual([calls, reads], [1, kind === 'new' ? 3 : 2], kind);
    await assert.rejects(steps.context.run({ params, startBody }), { code: 'intent_refused' });
    const again = await steps.start.run({ params, startBody: { address: wallet, token } });
    assert.deepEqual(again.start.resume, { kind: 'failed', code: expired, freshPurchase: true });
    assert.ok(!JSON.stringify(again).includes(words));
    assert.equal(calls, 1);
  }
});
