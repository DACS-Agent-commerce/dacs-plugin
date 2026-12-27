import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { SellerRefusedError } from '@kynesyslabs/dacs-client';
import { tp1WireProfile } from '../public/portal/tp1-profile.mjs';
import { createOperationStore, OperationError } from '../src/operations.mjs';
import { createStartIntents } from '../src/portal/start-intent.mjs';
import { createStopGuard } from '../src/stop-guard.mjs';
import { openDatabase } from '../src/store/database.mjs';

for (const stop of [true, false]) test('Start checks a saved seller end with HTTP status while ' + (stop ? 'stopped' : 'running'), async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'start-stop-')), db = openDatabase(':memory:');
  t.after(() => { db.close(); rmSync(dataDir, { recursive: true, force: true }); });
  const accountId = 'buyer', wallet = '0x' + 'ab'.repeat(32), jobId = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
  db.prepare("INSERT INTO accounts (id, auth_issuer, auth_subject, created_at) VALUES (?, 'wallet', ?, ?)").run(accountId, accountId, new Date().toISOString());
  const ops = createOperationStore({ db, handoffSecret: 'TEST-only-handoff'.repeat(3) });
  const requestId = 'c0ffee00-0000-4000-8000-000000000001', expiresAt = Date.now() + 600_000;
  const listingPin = { listingId: 'listing', version: 1, contentHash: 'c1'.repeat(32) };
  const named = { jobId, seller: 'seller', buyer: 'did:demos:agent:' + wallet.slice(2), listingPin };
  const challengeScope = { ...named, generatedAt: Date.now() }, contextScopeHash = sha256Hex(canonicalize(challengeScope));
  const scope = { ...named, expiresAt, contextScopeHash, agreementHash: null, route: '/dacs/v1/sessions/begin' };
  const proofPayload = { requestId, ...named, expiresAt, scopeHash: sha256Hex(canonicalize(scope)) };
  const terms = { buyer: { wallet }, seller: { claim: scope.seller }, protocol: { jobId, wireProfile: tp1WireProfile(), sellerTransport: { delegation: true } } };
  const { operation: { id }, handoffToken: token } = ops.createIdempotent({
    accountId, jobId, kind: 'purchase', idempotencyKey: 'order', request: {}, status: 'agreement_pending',
    terms, termsHash: 'terms', state: { protocol: {} }, expiresAt: new Date(expiresAt).toISOString(),
  });
  const saved = {
    stage: 'identity', attempts: [], challengeScope, contextScopeHash,
    sessionBegin: { scope, requestId, challengeScope, proofPayload, buyerProofMessage: `dacs-session-begin:v1:${canonicalize(proofPayload)}`,
      body: { requestId, scope, challengeScope, buyerProof: { payload: proofPayload, signature: 'TEST-proof' } }, claim: 'did:demos:agent:session' },
    sessionDelegation: { payload: { ...named, sessionPublicKey: 'session' }, signature: 'saved' }, delegationMessage: 'delegation',
  };
  const end = { kind: 'failed-bootstrap', code: 'seller_rate_limited', status: 429 };
  let ended = false, calls = 0, reads = 0;
  const stopGuard = createStopGuard({ db, dataDir, stopped: () => ended && stop });
  const save = db.prepare('UPDATE operations SET state = ?, status = ? WHERE id = ?');
  const unused = () => assert.fail('unexpected client step');
  const intents = createStartIntents({
    accounts: { walletOwner: () => accountId }, chain: { getAddressNonce: () => 1 }, paidWriteFeeCeilingOs: '1',
    readPurchase(operationId, secret) {
      if (ended) reads++;
      return ops.getByHandoff(operationId, secret);
    },
    admittedBindingFor() {
      save.run(JSON.stringify({ protocol: saved }), 'agreement_pending', id);
      return true;
    },
    purchases: {
      agreementIdentity: unused, agreementIdentityAccept: unused, agreementContextAccept: unused, agreementPlan: unused, agreementSubmit: unused,
      agreementDelegation() {
        calls++;
        const reason = `${end.code}: session ended`;
        const attempt = { at: new Date().toISOString(), step: 'agreement-context', outcome: 'rejected', reason };
        save.run(JSON.stringify({ protocol: { ...saved, stage: 'bootstrap-failed', bootstrapEnd: end, attempts: [attempt] } }), 'agreement_rejected', id);
        ended = true;
        throw new OperationError(end.code, reason);
      },
    },
  });
  // Capture the application handlers and their separate HTTP admission checks.
  const handlers = {};
  intents.mount({ post(path, json, api) { handlers[path.split('/').at(-1)] = api; }, use() {} }, {
    api: (run, checks) => ({ run, ...checks }), address: value => value, answerView: (row, extra) => extra, stopGuard,
  });
  const params = { id }, startBody = { address: wallet, token };
  assert.throws(() => handlers.start.beforeRead({ body: startBody }), { code: 'purchase_path_held' });
  const { start } = await handlers.start.run({ params, startBody });
  const step = { token, intent: start.intent.id };
  assert.throws(() => handlers.delegation.beforeRead({ body: step }), { code: 'purchase_path_held' });
  await assert.rejects(handlers.delegation.run({ params, startBody: step }), stop
    ? { code: 'writes_stopped' } : { name: SellerRefusedError.name, code: end.code, status: end.status });
  // Both paths check the current record. Only a running step also reads the seller's answer.
  assert.equal(reads, stop ? 1 : 2);
  assert.equal(calls, 1);
  assert.equal(stopGuard.isSuspended(id), stop);
  assert.deepEqual(ops.get(accountId, id).state.protocol.bootstrapEnd, end);
});
