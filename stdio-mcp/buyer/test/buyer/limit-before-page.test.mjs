// The daily limit before the first page of a purchase, through the real server and the real purchase factory over a scripted node, Directory and
// seller. The room that a purchase needs is everything that its two stages reserve: the price, two fee limits and the storage amount of the order record.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createFactoryWorld } from '../helpers/factory-world.mjs';

const { CREATE_STORAGE_RESERVE_OS, PAID_WRITE_FEE_CEILING_OS } = await import('@kynesyslabs/dacs-client');
const { SpendLedger } = await import('../../dist/spend.js');
const { OUTWARD_REFUSALS } = await import('../../src/seller-output.mjs');

const PRICE_OS = 2_500_000_000n, NEED = PRICE_OS + 2n * BigInt(PAID_WRITE_FEE_CEILING_OS) + BigInt(CREATE_STORAGE_RESERVE_OS);
const NO_EFFECT = { messages: 0, transactions: 0, confirms: 0, broadcasts: 0, requests: 0 };
const REFUSED = { code: 'purchase_budget_cap_exceeded', message: OUTWARD_REFUSALS.purchase_budget_cap_exceeded };
const setLimit = (w, os) => new SpendLedger(w.stateDir, 1n << 62n, () => new Date(w.clock.now())).setUserLimit(os);
/** The statuses of the purchases that the client has saved, the oldest first. */
function savedStatuses(w) {
  const file = `${w.keystorePath}.purchases.sqlite`;
  if (!existsSync(file)) return [];
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'operations'").get() ? db.prepare('SELECT status FROM operations ORDER BY rowid').all().map(({ status }) => status) : [];
  } finally { db.close(); }
}
/** The same order, and an order that asks for a new purchase. */
const ORDERS = { 'an order': w => w.request, 'an order for a new purchase': w => ({ ...w.request, new_purchase: true }) };

/** The purchase goes through, and its reservation has used the whole limit of `NEED`. */
async function assertBuys(w, call, order) {
  const { structuredContent: view } = await call('dacs_buy', order), rows = w.reserved().filter(({ purchaseId }) => purchaseId === view.purchaseId);
  assert.equal(view.status, 'settled_verified', JSON.stringify(view));
  assert.equal(rows.flatMap(({ parts }) => Object.values(parts)).reduce((sum, os) => sum + os, 0n), NEED);
}
/** The order is refused with the daily limit as its reason, and nobody is asked. Nothing is reserved, signed or sent. */
async function assertRefused(w, call, order) {
  const { isError, structuredContent } = await call('dacs_buy', order);
  assert.deepEqual([isError, structuredContent], [true, REFUSED]);
  assert.deepEqual([w.links, w.effects(), w.reserved()], [[], NO_EFFECT, []]);
}

for (const [name, orderOf] of Object.entries(ORDERS)) test(`${name} goes through under a limit with exactly its room, and with one smallest unit less it is refused before a page and saves nothing`, async t => {
  const w = await createFactoryWorld(t), call = await w.serverTools();
  setLimit(w, NEED - 1n);
  for (let count = 0; count < 2; count++) await assertRefused(w, call, orderOf(w));
  assert.deepEqual(savedStatuses(w), []);
  setLimit(w, NEED);
  await assertBuys(w, call, orderOf(w));
  assert.deepEqual(savedStatuses(w), ['settled_verified']);
});

test('a limit that is lowered while the purchase is saved refuses it before a page and ends it, and the next one works once the limit fits', async t => {
  const w = await createFactoryWorld(t), { exec } = DatabaseSync.prototype;
  let lowered = 0;
  // The client's save that brings the first purchase is followed by the lower limit.
  t.mock.method(DatabaseSync.prototype, 'exec', function (sql) {
    const result = Reflect.apply(exec, this, [sql]);
    if (sql === 'COMMIT' && !lowered && savedStatuses(w).length) { lowered++; setLimit(w, NEED - 1n); }
    return result;
  });
  setLimit(w, NEED);
  const call = await w.serverTools();
  await assertRefused(w, call, w.request);
  assert.deepEqual([lowered, savedStatuses(w)], [1, ['cancelled']]);
  setLimit(w, NEED);
  const { structuredContent: { status, outcome } } = await call('dacs_buy', w.request);
  assert.deepEqual([status, outcome.code, outcome.retry], ['cancelled', 'approval_not_given', 'explicit-new']);
  await assertBuys(w, call, { ...w.request, new_purchase: true });
  assert.deepEqual(savedStatuses(w), ['cancelled', 'settled_verified']);
});
