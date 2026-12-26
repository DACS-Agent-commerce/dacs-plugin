import assert from 'node:assert/strict';
import test from 'node:test';
import { createFactoryWorld } from '../helpers/factory-world.mjs';

test('a paid purchase shows its saved view after a restart with a wrong password or no password', async t => {
  const now = performance.now();
  t.mock.method(performance, 'now', () => now);
  const w = await createFactoryWorld(t);
  const { adapter } = await w.factory.get(), paid = await adapter.buy(w.request);
  await Promise.allSettled(w.visits);
  assert.equal(paid.status, 'settled_verified', JSON.stringify(paid));
  await w.factory.close();

  const snapshot = () => ({ ...w.effects(), pages: w.links.length, reservations: w.reserved() });
  const before = snapshot(), { purchaseId } = paid;
  assert.ok(before.pages > 0 && before.transactions > 0 && before.broadcasts > 0);
  for (const password of ['TEST-another-password', undefined]) {
    if (password === undefined) delete w.env.DEMOS_KEYSTORE_PASSPHRASE;
    else w.env.DEMOS_KEYSTORE_PASSPHRASE = password;
    const call = await w.serverTools();
    try {
      for (const tool of ['dacs_purchase_status', 'dacs_buy']) {
        const { isError, structuredContent: view } = await call(tool, { purchaseId });
        assert.equal(isError, false, JSON.stringify(view));
        assert.deepEqual([view.purchaseId, view.status, view.outcome.code, view.next], [purchaseId, paid.status, paid.outcome.code, paid.next]);
        assert.equal(view.verified, tool === 'dacs_purchase_status' ? false : undefined);
        assert.deepEqual(snapshot(), before, 'no new page, signature, send, seller request or reservation');
      }
    } finally { await w.closeServer(); }
  }
});
