// A continued purchase can finish its saved budget move. The payment and its approvals stay as they were.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createPayWorld, DAY, settle, START } from '../helpers/pay-world.mjs';

const { createPurchaseJournal } = await import('../../src/journal.mjs');
const midnight = Math.ceil(START / DAY) * DAY, before = midnight - 120_000, after = midnight + 120_000;
const load = file => JSON.parse(readFileSync(file, 'utf8'));
const resume = (world, purchaseId) => settle(world.buyer.resume({ purchaseId }));
const move = 'lane.rolloverIfDue', run = 'reconciliation.run', gate = 'reconciliation.requireReconciled';
const steps = ['guard.beginStep', 'guard.recordApproval2', 'guard.closeBinding', 'guard.claimPreparedWrite', 'lane.bindReservedWrite',
  'lane.registerStep', 'lane.releaseUnsentStart', 'adapter.walletFor', 'service.approve', 'service.cancel', 'service.prepareHandoff', 'service.protocolRecheck'];
const untouched = world => [world.effects(), world.names(...steps), world.ledger.keyedAll().map(({ key, remaining, released }) => ({ key, remaining, released }))];
const child = (name, args) => spawnSync(process.execPath, [fileURLToPath(new URL('../helpers/' + name, import.meta.url)), ...args],
  { timeout: 420_000, killSignal: 'SIGKILL', encoding: 'utf8' });
test('a process that opens the files after the move was saved keeps the original stage IDs', async t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'move-')));
  chmodSync(dir, 0o700);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cut = child('resume-move-child.mjs', [dir, String(before)]);
  assert.equal(cut.error, undefined, cut.stderr);
  assert.equal(cut.signal, 'SIGKILL', cut.stderr);
  const { moves, revision } = load(join(dir, 'wallet.purchases.json'));
  const [id] = JSON.parse(moves[0].key), prefix = 'roll:' + id + ':' + (revision - 1);
  assert.deepEqual(moves, ['anchor', 'payment'].map(stage => ({ key: JSON.stringify([id, stage]), stage, moveId: prefix + ':' + stage, state: 'open' })));
  const journal = createPurchaseJournal({ keystorePath: join(dir, 'wallet') });
  await assert.rejects(journal.open(), { code: 'journal_locked' });
  unlinkSync(join(dir, 'wallet.purchase-lock'));
  const world = await createPayWorld(t, { home: dir, startAt: after }), kept = untouched(world);
  assert.equal(world.reconciliation.heldStep(id), 'unmatched-reservation');
  const result = await resume(world, id);
  assert.deepEqual(world.names(gate, move, run), [gate, move, run]);
  assert.deepEqual([result.code, result.value?.outcome.class, result.value?.next], [null, 'unknown', 'none']);
  assert.equal(world.reconciliation.heldStep(id), 'anchor-readback-unavailable');
  assert.deepEqual(load(world.journalFile).moves, moves.map(row => ({ ...row, state: 'done' })));
  assert.deepEqual(untouched(world), kept);
});
