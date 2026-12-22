import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { register } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { reservationKey, SpendLedger } from '../../src/spend.js';
import { createPurchaseJournal } from '../../buyer/src/journal.mjs';

test("Buyer stage keys match the ledger for escaped and non-ASCII purchase IDs", async t => {
  const dir = mkdtempSync(join(tmpdir(), 'stage-key-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const keystorePath = join(dir, 'wallet');
  writeFileSync(keystorePath, 'fixture');
  const journal = createPurchaseJournal({ keystorePath });
  await journal.open();
  const clock = () => new Date(0);
  const ledger = new SpendLedger(dir, 500_000_000_000n, clock);
  const source = readFileSync(new URL('../../buyer/src/reservation-lane.mjs', import.meta.url), 'utf8');
  for (const [, path] of source.matchAll(/(?:from\s*|import\s*\(?\s*)['"]([^'"]+)['"]/g)) {
    assert.match(path, /^(node:|\.\/)/);
    assert.ok(!path.includes('..'));
  }
  let loaded = false;
  process.once('buyer-fee-loaded', () => { loaded = true; });
  const stub = "process.emit('buyer-fee-loaded'); export const PAID_WRITE_FEE_CEILING_OS = '18000000000';";
  const hook = `export function resolve(name, context, next) {
    if (name === '@kynesyslabs/dacs-client') return {shortCircuit: true, url: "data:text/javascript,${encodeURIComponent(stub)}"};
    return next(name, context);
  }`;
  register('data:text/javascript,' + encodeURIComponent(hook), import.meta.url);
  const { createReservationLane } = await import('../../buyer/src/reservation-lane.mjs');
  assert.ok(loaded);
  const lane = createReservationLane({ journal, ledger, clock });
  const ids = ['12345678-1234-1234-1234-123456789012', 'a,"[b]\\', 'a;"[b]\\', '雪', '\0'.repeat(256)];
  await journal.withLock(async (owner: object) => {
    for (const purchaseId of ids) {
      await lane.reserveForPurchase(owner, { purchaseId, priceOs: 1n, storageReserveOs: 0n });
    }
  });
  const keys = ids.flatMap(id => [reservationKey(id, 'anchor'), reservationKey(id, 'payment')]);
  assert.equal(new Set(keys).size, keys.length);
  assert.deepEqual(ledger.keyedAll().map(r => r.key), keys);
  assert.deepEqual((await journal.read()).reservations.map((r: { key: string }) => r.key), keys);
});
