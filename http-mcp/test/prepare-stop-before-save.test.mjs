// A stop file that appears while prepare_purchase waits for reads refuses inside the saving transaction
// right where the session key is checked again, leaving no new purchase row and no recovery row.
import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import './helpers/lift-purchase-hold.mjs';
import './helpers/purchase-admission-hook.mjs';

const { admittedSessionWorld } = await import('./helpers/admitted-session.mjs');
const { databaseRows } = await import('./helpers/database-rows.mjs');

test('a stop file appearing while prepare_purchase waits for its last read refuses before saving the purchase or recovery row', async (t) => {
  const w = await admittedSessionWorld(t);
  const killPath = join(w.h.config.dataDir, 'KILL');
  const buyer = await w.linkBuyer();
  const { db, services } = w.h.app;
  const rowsBefore = databaseRows(db);
  const opsBefore = db.prepare("SELECT COUNT(*) AS n FROM operations WHERE kind = 'purchase'").get().n;
  const recBefore = db.prepare('SELECT COUNT(*) AS n FROM purchase_session_recovery').get().n;

  let armStop = true;
  let nonceReads = 0;
  const wrappedFetch = w.node.fetch;
  w.node.fetch = async (input, init) => {
    const response = await wrappedFetch(input, init);
    const body = init?.body ? JSON.parse(init.body) : null;
    if (armStop && body?.method === 'nodeCall' && body?.params?.[0]?.message === 'getAddressNonce') {
      nonceReads += 1;
      // readAnchorNonceFence is the last read before ops.createIdempotent saves the purchase.
      armStop = false;
      writeFileSync(killPath, '');
    }
    return response;
  };

  await assert.rejects(
    services.purchases.prepare(w.prepareArgs(buyer, 'stopped-mid-prepare')),
    { code: 'writes_stopped' },
  );
  assert.equal(nonceReads, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM operations WHERE kind = 'purchase'").get().n, opsBefore);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM purchase_session_recovery').get().n, recBefore);
  assert.equal(databaseRows(db), rowsBefore);

  // After removing the stop file, a retry succeeds and writes both rows once.
  rmSync(killPath, { force: true });
  const prepared = await services.purchases.prepare(w.prepareArgs(buyer, 'stopped-mid-prepare'));
  assert.ok(prepared.operation?.id);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM operations WHERE kind = 'purchase'").get().n, opsBefore + 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM purchase_session_recovery').get().n, recBefore + 1);
});
