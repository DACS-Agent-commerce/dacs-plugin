// A private store shared by the process making the purchase and the process reading its result.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mock } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createPayWorld } from '../helpers/pay-world.mjs';

const file = fileURLToPath(import.meta.url);
const checkpoint = home => join(home, 'result.json');

async function purchase(home, stage) {
  const world = await createPayWorld({ mock, after() {} }, { home });
  const start = stage === 'start';
  const event = start ? 'savedPurchases.savePurchase' : 'service.reportWalletResult';
  const trigger = start
    ? "CREATE TEMP TRIGGER stop_save BEFORE INSERT ON stdio_saved_purchases BEGIN SELECT RAISE(ABORT, 'result write stopped'); END"
    : "CREATE TEMP TRIGGER stop_save BEFORE UPDATE OF reported_tx_hash ON write_coordinates BEGIN SELECT RAISE(ABORT, 'result write stopped'); END";
  let failure;
  function stop(view) {
    const { signatures, confirms, broadcasts, pages } = world.effects();
    writeFileSync(checkpoint(home), JSON.stringify({
      failure, attempts: world.count(event), id: view.purchaseId, outcome: view.outcome.class, status: view.status,
      signatures, confirms, broadcasts, pages, startAt: world.clock.now(),
    }), { mode: 0o600 });
    process.kill(process.pid, 'SIGKILL');
  }
  world.on(event, async save => {
    world.db.exec(trigger);
    try { return await save(); } catch (error) {
      failure = error.message;
      // Stop before Pay can do its immediate recheck. For Start also observe the answer returned to the buyer.
      if (!start) stop(await world.buyer.status(world.newest().id));
      throw error;
    } finally { world.db.exec('DROP TRIGGER stop_save'); }
  });
  const answer = await world.buy();
  if (start && failure && answer.value) stop(answer.value);
  throw new Error(`Purchase ended before the checkpoint (${answer.code ?? answer.value?.outcome.code}, ${failure})`);
}

if (process.argv[1] === file) {
  try { await purchase(process.argv[2], process.argv[3]); } catch (error) {
    console.error(error);
    process.exit(1);
  }
}

export async function reopenAfterWrite(t, stage) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'result-save-')));
  chmodSync(home, 0o700);
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const child = await promisify(execFile)(process.execPath, [file, home, stage], {
    signal: t.signal, timeout: 540_000, killSignal: 'SIGKILL',
  }).catch(error => error);
  assert.deepEqual([child.signal, child.killed], ['SIGKILL', false], child.stderr);
  const saved = JSON.parse(readFileSync(checkpoint(home), 'utf8'));
  const { id, failure, attempts, outcome, status, signatures, confirms, broadcasts, pages, startAt } = saved;
  const start = stage === 'start', sends = start ? 1 : 2;
  assert.match(failure, /result write stopped/);
  assert.deepEqual([attempts, outcome, status], [1, 'unknown', start ? 'awaiting_approval' : 'payment_handoff']);
  assert.deepEqual([signatures, confirms, broadcasts, pages], [sends, sends, sends, start ? 2 : 4]);
  if (!start) {
    // The writer died inside the payment step with its exclusive lock still in place.
    const { createPurchaseJournal } = await import('../../src/journal.mjs');
    const keystorePath = join(home, 'wallet');
    await assert.rejects(createPurchaseJournal({ keystorePath }).open(), { code: 'journal_locked' });
    unlinkSync(keystorePath + '.purchase-lock');
  }
  const world = await createPayWorld(t, { home, startAt });
  const view = await world.buyer.status(id), before = await world.saved(id);
  assert.deepEqual([view.purchaseId, view.status, view.outcome.class], [id, status, 'unknown']);
  assert.deepEqual(before.held, ['anchor', 'payment']);
  return { world, id, before };
}

export function assertReadOnly(world, included) {
  const { pages, messages, signatures, confirms, broadcasts } = world.effects();
  assert.deepEqual([pages, messages, signatures, confirms, broadcasts, world.node.included.length], [0, 0, 0, 0, 0, included]);
  assert.deepEqual([world.count('service.nativePaymentLane'), world.count('service.reportWalletResult'), world.count('service.cancel')], [0, 0, 0]);
}
