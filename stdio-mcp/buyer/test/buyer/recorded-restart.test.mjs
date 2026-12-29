import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { issuance, snapshot } from '../helpers/issuance-client.mjs';
import { createPayWorld, START } from '../helpers/pay-world.mjs';

const { createPurchaseJournal } = await import('../../src/journal.mjs');
const load = path => JSON.parse(readFileSync(path, 'utf8'));

async function interrupted(t, child, ...args) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'recorded-')));
  chmodSync(home, 0o700);
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const script = fileURLToPath(new URL('../helpers/' + child, import.meta.url));
  const result = spawnSync(process.execPath, [script, home, ...args], { timeout: 180_000, killSignal: 'SIGKILL', encoding: 'utf8' });
  assert.ifError(result.error);
  assert.equal(result.signal, 'SIGKILL', result.stderr);
  const keystorePath = join(home, 'wallet');
  await assert.rejects(createPurchaseJournal({ keystorePath }).open(), { code: 'journal_locked' });
  // Only the dead test process owned this lock. The journal never takes it over.
  unlinkSync(keystorePath + '.purchase-lock');
  const doc = load(keystorePath + '.purchases.json'), [id] = Object.keys(doc.entries);
  return { doc, id, restart: () => createPayWorld(t, { home, startAt: START + 32 * 60_000, answer: () => 'deny' }) };
}

test('a second process finishes a saved cancellation once and can start the next purchase', async t => {
  const { doc, id, restart } = await interrupted(t, 'recorded-ending-child.mjs');
  assert.equal(doc.entries[id].payment, 'approved');
  assert.equal(doc.approvals[id][2].closed, false);
  assert.equal(doc.settlementIntents?.length ?? 0, 0);
  let reads = 0;
  issuance.read = () => { reads++; throw new Error('read unavailable'); };
  const world = await restart(), effects = world.effects();
  assert.equal(world.readers.operation(id).status, 'cancelled');
  const view = await world.buyer.resume({ purchaseId: id }), saved = await world.saved(id);
  assert.equal(view.status, 'order_recorded_never_paid');
  assert.match(view.message, /payment.*free again/i);
  assert.deepEqual([saved.approval2.closed, saved.entry.payment, saved.held], [true, 'failed', ['anchor']]);
  assert.equal(saved.debits.find(row => row.stage === 'payment').settlements.length, 1);
  assert.equal(saved.debits.find(row => row.stage === 'anchor').settlements.length, 0);
  assert.deepEqual(await world.buyer.resume({ purchaseId: id }), view);
  assert.deepEqual(await world.saved(id), saved);
  assert.deepEqual([reads, world.count('service.cancel'), world.effects()], [0, 0, effects]);
  await world.close();

  const later = await restart();
  assert.deepEqual(await later.buyer.resume({ purchaseId: id }), view);
  assert.deepEqual((await later.saved(id)).debits, saved.debits);
  assert.deepEqual([reads, later.count('service.cancel'), later.count('lane.settleStage')], [0, 0, 0]);
  const next = await later.buy('another-order');
  assert.equal(next.value?.outcome.code, 'approval_declined', next.code);
  assert.notEqual(next.value.purchaseId, id);
  assert.equal(later.effects().broadcasts, 0);
});

test('a payment claimed in the journal stays held through expiry in another process', async t => {
  const { doc, id, restart } = await interrupted(t, 'resume-issued-child.mjs', 'claim');
  assert.equal(doc.useIntents[id]['2:payment'].writeState, 'issued');
  const world = await restart(), before = await world.saved(id), effects = world.effects();
  let reads = 0;
  issuance.read = () => { reads++; return snapshot(world.readers.operation(id)); };
  const view = await world.buyer.resume({ purchaseId: id });
  assert.equal(view.outcome.class, 'unknown');
  assert.deepEqual([reads, world.count('service.cancel'), world.effects()], [0, 0, effects]);
  assert.deepEqual(await world.saved(id), before);
  await assert.rejects(world.payDriverPorts.gates.beforeNew(), { code: 'purchase_wallet_blocked' });
});
