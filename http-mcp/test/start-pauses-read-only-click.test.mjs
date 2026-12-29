// A clicked route that only reads back and takes nothing leaves the pause row untouched
// without making another waiting click refuse with writes_suspended.
import test from 'node:test';
import { signingProtocol } from './helpers/saved-agreement.mjs';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { OperationError, SellerRefusedError } from '@kynesyslabs/dacs-client';
import { openDatabase } from '../src/store/database.mjs';
import { createAccountService } from '../src/accounts.mjs';
import { createOperationStore } from '../src/operations.mjs';
import { createChallengeService } from '../src/wallet/challenges.mjs';
import { createStopGuard } from '../src/stop-guard.mjs';
import { createPortalRouter } from '../src/portal/routes.mjs';
import { createLogger } from '../src/util/log.mjs';
import { databaseRows } from './helpers/database-rows.mjs';
import { BUYER, PUBLIC_ORIGIN } from './helpers/relay-world.mjs';

const SILENT_LOGGER = createLogger({ level: 'error', sink: () => {} });

async function setup(t, { protocolRecheck, askClient, beforeRead } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'dacs-readonly-click-'));
  const db = openDatabase(':memory:');
  const accounts = createAccountService({ db, builtinIssuer: 'https://auth.example' });
  const ops = createOperationStore({ db, handoffSecret: Buffer.alloc(32, 9) });
  const challenges = createChallengeService({ db });
  const stopGuard = createStopGuard({ stopped: () => false, db, dataDir, logger: SILENT_LOGGER });
  const account = accounts.loginWithWallet({ address: BUYER, challengeId: 'c1' });
  const at = new Date(Date.now()).toISOString();
  const expires = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  const id = 'pur-readonly-click';
  const protocol = askClient ? signingProtocol() : { stage: 'agreement-signing' };
  const token = ops.handoffTokenFor(id);
  const { createHash } = await import('node:crypto');
  const tokenHash = createHash('sha256').update(`dacs-handoff-hash:${token}`).digest('hex');
  db.prepare(`INSERT INTO operations (id, account_id, kind, idempotency_key, request_hash, status, terms, terms_hash, state, handoff_token_hash, handoff_expires_at, expires_at, created_at, updated_at)
    VALUES (?, ?, 'purchase', 'k1', 'r1', 'agreement_pending', ?, '0000', ?, ?, ?, ?, ?, ?)`).run(
    id,
    account.id,
    JSON.stringify({ buyer: { wallet: BUYER }, seller: { claim: 'did:demos:agent:seller' }, protocol: { jobId: protocol.planned?.draft.jobId ?? 'job-1' } }),
    JSON.stringify({ protocol }),
    tokenHash,
    expires,
    expires,
    at,
    at,
  );
  const purchases = {
    portalOperation: (opId, tok) => {
      const op = ops.getByHandoff(opId, tok);
      if (!op) throw new OperationError('not_found', 'not found');
      return op;
    },
    portalEvidence: () => ({ protocol: { stage: protocol.stage, revision: protocol.revision } }),
    status: (acctId, opId) => ({ operation: ops.get(acctId, opId), history: [] }),
    protocolRecheck: protocolRecheck ?? (async ({ operationId, token: tok }) => {
      await beforeRead?.();
      return { operation: ops.getByHandoff(operationId, tok), verification: { outcome: 'readback_only' } };
    }),
    agreementSubmit: async ({ operationId, token: tok }) => ({ operation: ops.getByHandoff(operationId, tok) }),
  };
  const app = express();
  app.use(createPortalRouter({
    config: { publicOrigin: PUBLIC_ORIGIN, mcpUrl: `${PUBLIC_ORIGIN}/mcp`, intentApproval: 'off', portalAutoAdvance: 'off', showcaseWalkthrough: 'off', sellerIdentities: 'off', ...(!askClient && { sdkPurchases: 'off' }) },
    db, authServer: null, accounts, challenges, purchases, identityActions: {}, sellerIdentities: null, linkSecret: Buffer.alloc(32, 7),
    logger: SILENT_LOGGER, chain: {}, stopGuard,
    ...(askClient ? { createDelivery: { forOperation: () => null, askClient } } : {}),
  }));
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  const post = async (route, body) => {
    const response = await fetch(`${origin}/portal/api/purchase/${id}/${route}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: PUBLIC_ORIGIN },
      body: JSON.stringify({ token, ...body }),
    });
    return { status: response.status, body: await response.json() };
  };
  const rows = () => db.prepare('SELECT operation_id, cause FROM stop_suspensions WHERE operation_id = ?').all(id).map((r) => ({ ...r }));
  const clear = () => db.prepare('DELETE FROM stop_suspensions').run();
  /** Saves the client's own suspension of the purchase, or removes it without a `cause`. */
  const suspend = (cause) => db.prepare('UPDATE operations SET state = ? WHERE id = ?')
    .run(JSON.stringify({ protocol: { stage: 'agreement-signing', ...(cause ? { sellerSuspension: { id: 'TEST-suspension', cause, at } } : {}) } }), id);
  return { id, stopGuard, post, rows, clear, suspend, saved: () => databaseRows(db) };
}

test('a clicked protocol/recheck that returns readback_only leaves the pause row without refusing a waiting click', async (t) => {
  const s = await setup(t);
  s.stopGuard.commitObservation({ operationId: s.id, route: 'handoff', cause: 'stopped' });
  const waiting = s.stopGuard.beginResume({ operationId: s.id, route: 'agreement/sign' });

  const res = await s.post('protocol/recheck', { resume: true });
  assert.equal(res.status, 200);
  assert.deepEqual(s.rows(), [{ operation_id: s.id, cause: 'stopped' }]);
  assert.doesNotThrow(() => waiting.still());
  waiting.taken();
  assert.deepEqual(s.rows(), []);
});

test('an agreement/sign of a paused purchase leaves the pause row without refusing a waiting click', async (t) => {
  let asked = 0;
  const s = await setup(t, {
    askClient: ({ readBack }) => { asked++; return readBack(); },
  });
  s.stopGuard.commitObservation({ operationId: s.id, route: 'handoff', cause: 'stopped' });
  const waiting = s.stopGuard.beginResume({ operationId: s.id, route: 'intent/start' }), before = s.saved();

  // A signature answers an earlier click, so only a fresh one ends the pause.
  const res = await s.post('agreement/sign', { agreementSignature: 'sig' });
  assert.deepEqual([res.status, res.body.error], [409, 'writes_suspended']);
  assert.deepEqual([asked, s.saved()], [0, before], 'the client is not asked, and nothing is signed, claimed or saved');
  assert.deepEqual(s.rows(), [{ operation_id: s.id, cause: 'stopped' }]);
  assert.doesNotThrow(() => waiting.still());
  waiting.taken();
  assert.deepEqual(s.rows(), []);
  assert.deepEqual([(await s.post('agreement/sign', { agreementSignature: 'sig' })).status, asked], [200, 1], 'the Start click opens the purchase');
});

for (const [name, options] of [
  ['through the client', (read) => ({ beforeRead: () => read })],
  ['from the saved purchase', (read) => ({ askClient: async ({ check, readBack }) => { check(); await read; return readBack(); } })],
]) {
  test(`a clicked protocol/recheck that is answered as pending and then only reads ${name} leaves the purchase paused`, async (t) => {
    const { promise, resolve } = Promise.withResolvers(), s = await setup(t, options(promise));
    s.stopGuard.commitObservation({ operationId: s.id, route: 'handoff', cause: 'stopped' });

    const pending = await s.post('protocol/recheck', { resume: true });
    assert.deepEqual([pending.status, pending.body.poll.pending], [200, true]);
    resolve();
    const collected = await s.post('protocol/recheck');
    assert.deepEqual([collected.status, collected.body.poll.pending], [200, false], 'the next poll gets the answer of the click');
    assert.equal(s.rows().length, 1);
    const automatic = await s.post('protocol/recheck');
    assert.deepEqual([automatic.status, automatic.body.error], [409, 'writes_suspended'], 'no automatic check starts work of its own');
  });
}

test('a protocol/recheck saves a pause for the client\'s own stop and none for a refusal of the seller with the same code', async (t) => {
  let thrown = null;
  const s = await setup(t, { protocolRecheck: async () => { throw thrown; } });
  for (const code of ['writes_stopped', 'stop_check_failed', 'stop_check_invalid', 'stop_check_timeout']) {
    for (const body of [{}, { resume: true }]) {
      const label = `${code} ${JSON.stringify(body)}`;
      thrown = new OperationError(code, 'TEST short stop');
      s.suspend(null);
      assert.equal((await s.post('protocol/recheck', body)).status, 409, label);
      assert.deepEqual(s.rows(), [{ operation_id: s.id, cause: code }], label);
      s.clear();

      // Both forms of a seller's refusal, without and with the client's suspension that names it.
      for (const refusal of [new SellerRefusedError(code, 'TEST seller', 409), new OperationError(code, 'TEST seller', { status: 409 })]) {
        for (const cause of [null, code]) {
          thrown = refusal;
          s.suspend(cause);
          assert.equal((await s.post('protocol/recheck', body)).status, 409, label);
          assert.deepEqual(s.rows(), [], `${label} ${refusal.name} ${cause}`);
        }
      }
    }
  }
  // The client's suspension of another cause, also after the seller's own stop, is still saved as a pause.
  s.suspend('seller_stopped');
  for (const refusal of [thrown, new SellerRefusedError('seller_stopped', 'TEST seller', 409)]) {
    thrown = refusal;
    s.clear();
    await s.post('protocol/recheck');
    assert.deepEqual(s.rows(), [{ operation_id: s.id, cause: 'seller_stopped' }], refusal.code);
  }
});

test('a suspension that a call saves renews the pause, and one that was saved before the call leaves it as it was', async (t) => {
  let during = () => {};
  const s = await setup(t, { protocolRecheck: async () => { during(); throw new OperationError('seller_unavailable', 'TEST failed'); } });
  // The pause of another server's stop, saved while the call runs.
  const pause = () => s.stopGuard.commitObservation({ operationId: s.id, route: 'handoff', cause: 'stopped' });
  during = () => { pause(); s.suspend('seller_stopped'); };
  assert.equal((await s.post('protocol/recheck')).status, 409);
  assert.deepEqual(s.rows(), [{ operation_id: s.id, cause: 'seller_stopped' }]);

  s.clear();
  during = pause;
  assert.equal((await s.post('protocol/recheck')).status, 409);
  assert.deepEqual(s.rows(), [{ operation_id: s.id, cause: 'stopped' }]);
});

test('a clicked protocol/recheck that fails keeps the pause row and marks the pause observed', async (t) => {
  const s = await setup(t, {
    protocolRecheck: async () => { throw new OperationError('seller_unavailable', 'TEST failed'); },
  });
  s.stopGuard.commitObservation({ operationId: s.id, route: 'handoff', cause: 'stopped' });
  const waiting = s.stopGuard.beginResume({ operationId: s.id, route: 'agreement/sign' });

  const res = await s.post('protocol/recheck', { resume: true });
  assert.equal(res.status, 409);
  assert.deepEqual(s.rows(), [{ operation_id: s.id, cause: 'stopped' }]);
  assert.throws(() => waiting.still(), { code: 'writes_suspended' });
});
