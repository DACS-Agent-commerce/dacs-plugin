import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { saveStatus } from '../helpers/anchor-permit-store.mjs';
import { BOTH, NOTHING, ONE_CREATE, runStart, sentOf } from '../helpers/start-checks.mjs';
import { assertBuysNext, OTHER_LISTING, REAL, standing } from '../helpers/unsent-anchor.mjs';

const writer = fileURLToPath(new URL('../helpers/anchor-permit-store.mjs', import.meta.url));
const permit = 'bridgeWallet.authorizePaidWrite', claim = 'guard.claimPreparedWrite', request = 'bridgeWallet.request';

for (const processName of ['this process', 'another process']) for (const status of ['cancelled', 'terms_changed']) {
  test(`the order stays unclaimed with both amounts reserved during the permit (${status} in ${processName})`, async t => {
    let changed = false, spent;
    const { world, id, operation, effects, saved } = await runStart(t, { ...REAL, before(w) {
      w.on(permit, async run => {
        const approval = await run(), { id } = w.newest();
        spent = w.ledger.spentToday();
        if (processName === 'this process') saveStatus(w.db, id, status);
        else execFileSync(process.execPath, [writer, w.db.location(), id, status], { timeout: 10000 });
        changed = true;
        return approval;
      });
    } });
    assert.ok(changed);
    assert.equal(operation.status, status);
    assert.equal(world.history(id).includes(status), false);
    assert.deepEqual([world.count(permit), world.count(claim), world.count(request), sentOf(effects)], [1, 0, 0, NOTHING]);
    assert.ok(spent > 0n);
    assert.deepEqual([saved.writeState, saved.held, world.ledger.spentToday()], ['approved', BOTH, spent]);
    world.on(permit, null);
    if (status === 'cancelled') return assertBuysNext(world, id);
    const before = await standing(world, id);
    const next = await world.buy(OTHER_LISTING, { newPurchase: true });
    assert.deepEqual([next.code, next.value?.status, next.value?.outcome.class, next.value?.outcome.code, next.value?.next],
      [null, 'awaiting_approval', 'unknown', 'start_only_cut', 'none']);
    assert.notEqual(world.newest().id, id);
    assert.deepEqual([world.count(claim), world.count(request), sentOf(world.effects())], [1, 1, ONE_CREATE]);
    assert.deepEqual(await standing(world, id), before);
  });
}

test('the same saved order after the permit is claimed, signed and sent once', async t => {
  const { world, view, effects } = await runStart(t, REAL);
  assert.deepEqual([view?.status, world.count(permit), world.count(claim), world.count(request), sentOf(effects)], ['awaiting_approval', 1, 1, 1, ONE_CREATE]);
});

test('a saved cancellation event and retirement of the unsent plan precede release of the two reservations', async t => {
  let atRelease;
  const { world, id, saved, effects, view } = await runStart(t, { ...REAL, before(w) {
    w.on('lane.releaseUnsentStart', run => {
      atRelease = w.ledger.keyedAll().filter(row => !row.released).map(row => row.stage).sort();
      return run();
    });
    w.on(permit, async run => {
      const approval = await run();
      w.ops.transition(w.newest().id, 'agreement_pending', 'cancelled');
      return approval;
    });
  } });
  assert.deepEqual(world.history(id).slice(-3), ['cancelled', 'protocol_wallet_anchor_not_issued', 'protocol_agreement']);
  assert.deepEqual(atRelease, BOTH);
  assert.equal(saved.approval1.closed, true);
  assert.deepEqual([world.count(claim), world.count(request), sentOf(effects)], [0, 0, NOTHING]);
  assert.deepEqual([view?.diagnostics, saved.held, world.count('lane.releaseUnsentStart')], [{ ended: true, plan: 'retired', reservation: 'released' }, [], 1]);
});
