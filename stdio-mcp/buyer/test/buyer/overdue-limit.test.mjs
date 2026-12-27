import assert from 'node:assert/strict';
import {readFileSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import test from 'node:test';
import {createFactoryWorld} from '../helpers/factory-world.mjs';
import {firstPurchaseKey} from '../../src/purchase-id.mjs';
import {OUTWARD_REFUSALS} from '../../src/seller-output.mjs';

const {createWorld, party, prepare} = await import('./purchase-world.mjs');

test('a daily limit refusal preserves an overdue purchase and returns its saved view on repeat', async t => {
  const saved = await (await createWorld(t)).open();
  writeFileSync(saved.keystorePath, JSON.stringify({version: 1, address: saved.wallet.address}));
  const request = {listingId: 'report-overdue', seller: party('seller').claim, version: 1};
  const operation = await prepare(saved, 'overdue', {idempotencyKey: firstPurchaseKey(request)});
  const purchaseId = operation.id, deadline = Date.parse(operation.expiresAt);
  const w = await createFactoryWorld(t, {settings: {DEMOS_KEYSTORE: saved.keystorePath}, startAt: deadline + 1000, answer: assert.fail});
  assert.ok(w.clock.now() > deadline);
  assert.equal(operation.status, 'agreement_pending');
  rmSync(join(w.stateDir, 'limits.json'));
  const call = await w.serverTools();
  const snapshot = () => [saved.readers.operation(purchaseId), saved.readers.history(purchaseId),
    readFileSync(saved.keystorePath + '.purchases.json'), w.reserved(), w.effects(), w.links.length];
  const before = snapshot();
  const {verified, ...view} = (await call('dacs_purchase_status', {purchaseId})).structuredContent;
  assert.deepEqual([verified, view.purchaseId, view.status], [false, purchaseId, operation.status]);
  for (const args of [request, {purchaseId}]) {
    const repeat = await call('dacs_buy', args);
    assert.deepEqual([repeat.isError, repeat.structuredContent], [false, view]);
    assert.deepEqual(snapshot(), before);
  }
  const fresh = await call('dacs_buy', {...request, new_purchase: true});
  assert.deepEqual([fresh.isError, fresh.structuredContent], [true, {code: 'purchase_limit_missing', message: OUTWARD_REFUSALS.purchase_limit_missing}]);
  assert.deepEqual(snapshot(), before);
});
