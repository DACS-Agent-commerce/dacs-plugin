import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { backup } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { canonicalize } from '@kynesyslabs/dacs';
import { OperationError } from '../src/operations.mjs';
import { createAgreementCreateRouter } from '../src/portal/agreement-create-routes.mjs';
import { transaction } from '../src/store/database.mjs';
import { startHarness } from './helpers/harness.mjs';
import { purchasePause } from './helpers/purchase-pause.mjs';

test('a late stop on an admitted CREATE pass is acknowledged and survives restart', async t => {
  const w = purchasePause(t), dataDir = dirname(w.path);
  const h = await startHarness({ env: { DACS_DATA_DIR: dataDir, DACS_DATABASE_PATH: w.path, DACS_SDK_PURCHASES: 'off' } });
  t.after(() => h.close());
  const expiresAt = Date.now() + 60_000, effects = [];
  const operation = { id: 'order', accountId: 'owner', termsHash: 'terms', terms: { buyer: { wallet: 'buyer' } } };
  const start = { id: 'start', operationId: operation.id, accountId: operation.accountId, termsHash: operation.termsHash, wallet: 'buyer', expiresAt, recovery: true };
  const retained = { id: 'saved', state: 'claimed' };
  let atAppend = 0;
  const app = express();
  app.use(createAgreementCreateRouter({
    stopGuard: h.app.services.stopGuard,
    accounts: { walletOwner: () => 'owner' },
    purchases: { portalOperation: (id, token) => id === operation.id && token === 'owner' ? operation : null },
    starts: { current: () => start, get: () => start },
    delivery: {
      gate: () => null, forOperation: () => retained,
      admitJournal({ presented }) {
        if (presented !== 'saved') throw new OperationError('not_found', 'not found');
        return retained;
      },
      appendPass: ({ beforeAppend, mintRelay }) => transaction(h.app.db, () => {
        if (++atAppend === 1) w.stop();
        beforeAppend();
        effects.push('pass');
        return { seq: 1, expiresAt, relayAccess: mintRelay() };
      }),
    },
    relayAccess: { revokeOperation() { effects.push('revoke'); }, mint() { effects.push('issue'); return {}; } },
  }));
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await new Promise((resolve, reject) => server.once('listening', resolve).once('error', reject));
  async function post({ token = 'owner', capability = 'saved', action = 'pass' } = {}) {
    const body = { token, start: start.id, ...(action === 'pass' ? { hash: 'test', history: [] } : {}) };
    const response = await fetch(`http://127.0.0.1:${server.address().port}/portal/api/purchase/order/agreement-create/${action}`, {
      method: 'POST', headers: { 'x-dacs-create-journal': capability }, body: canonicalize(body),
    });
    return [response.status, (await response.json()).error];
  }
  for (const invalid of [{ token: 'other' }, { capability: 'other' }]) {
    assert.deepEqual(await post(invalid), [404, 'not_found']);
    assert.equal(atAppend, 0);
    assert.deepEqual(w.rows(), []);
  }
  assert.deepEqual(await post(), [409, 'writes_stopped']);
  assert.deepEqual(effects, []);
  assert.deepEqual(w.rows(), [['order', 'agreement-create/pass']]);
  const health = await fetch(h.origin + '/health');
  assert.equal(health.status, 200);
  const { writes, suspension, sdkPurchases } = await health.json();
  assert.deepEqual([writes, suspension.acknowledged, sdkPurchases.switch], ['stopped', true, 'off']);
  w.remove();
  assert.deepEqual(await post(), [409, 'writes_suspended']);
  assert.deepEqual(effects, []);
  const snapshot = join(dataDir, 'restart.sqlite');
  await backup(w.db, snapshot);
  const child = spawnSync(process.execPath, [fileURLToPath(new URL('./fixtures/read-purchase-pause.mjs', import.meta.url)), snapshot],
    { timeout: 30_000, killSignal: 'SIGKILL', encoding: 'utf8' });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(await post({ action: 'resume' }), [200, undefined]);
  assert.deepEqual(w.rows(), []);
  assert.deepEqual(effects, []);
  assert.deepEqual(await post(), [200, undefined]);
  assert.deepEqual(effects, ['pass', 'revoke', 'issue']);
});
