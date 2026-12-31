// Buying is switched on, a purchase is made, and then the switch goes back to 'held'. An open and a paid purchase can still be looked up and
// repaired in a new process, and nothing is asked, signed, sent or paid there.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { serialize } from 'node:v8';
import { createFactoryWorld, forget } from '../helpers/factory-world.mjs';

const { resolutionPortsOf } = await import('../../src/runtime.mjs');
const child = fileURLToPath(new URL('../helpers/desktop-held-child.mjs', import.meta.url));
test.beforeEach(forget);

/** Runs the held process over the files of `world`. */
async function whileHeld(t, world, purchaseId) {
  const path = join(world.dir, 'held.bin');
  writeFileSync(path, serialize({ from: world.saved(), purchaseId }), { mode: 0o600 });
  const { stdout } = await promisify(execFile)(process.execPath, [child, path], { env: { ...process.env, DACS_TEST_FACTORY_SWITCH: 'held' }, signal: t.signal, timeout: 180_000, killSignal: 'SIGKILL' });
  const seen = JSON.parse(stdout.trim().split('\n').at(-1));
  assert.deepEqual(seen.refused.map(({ code }) => code), ['funded_purchase_unavailable', 'funded_purchase_unavailable']);
  assert.deepEqual([seen.links, seen.isUnchanged], [0, true]);
  return seen;
}
/** Takes the journal's entry of the payment amount away, as a stop between the two files can leave it. The ledger still has the amount. */
async function loseEntry(world, purchaseId) {
  const { factory } = world.openFactory({ seams: { recordsOnly: true } }), key = JSON.stringify([purchaseId, 'payment']);
  const { journal } = resolutionPortsOf(await factory.get());
  await journal.withLock(owner => journal.updateUnderOwner(owner, doc => { doc.reservations.splice(doc.reservations.findIndex(row => row.key === key), 1); }));
  await factory.close();
}

test('an open order is looked up and its records are repaired while purchases are held', async t => {
  const world = await createFactoryWorld(t, { openInitial: false, answer({ number, world }) { if (number !== 3) return 'approve'; void world.closeServer(); return 'leave'; } });
  const call = await world.serverTools();
  await call('dacs_buy', world.request).catch(() => null);
  await Promise.allSettled(world.visits);
  await world.closeServer();
  const [{ purchaseId }] = world.reserved();
  await loseEntry(world, purchaseId);
  const seen = await whileHeld(t, world, purchaseId);
  assert.deepEqual([seen.status.purchaseId, seen.status.status], [purchaseId, 'awaiting_approval']);
  assert.equal(seen.repair, 'resolved', seen.shown);
  assert.match(seen.shown, new RegExp(`Repaired Payment to the seller for ${purchaseId}\\.`));
  assert.deepEqual([seen.after.purchaseId, seen.after.status], [purchaseId, 'awaiting_approval']);
});

test('a paid order is looked up while purchases are held, and its command changes nothing that needs no repair', async t => {
  const world = await createFactoryWorld(t, { openInitial: false }), call = await world.serverTools();
  const { purchaseId, status } = (await call('dacs_buy', world.request)).structuredContent;
  assert.equal(status, 'settled_verified');
  await world.closeServer();
  const seen = await whileHeld(t, world, purchaseId);
  assert.deepEqual([seen.status.purchaseId, seen.status.status, seen.after.status], [purchaseId, status, status]);
  assert.equal(seen.repair, 'stopped', seen.shown);
});
