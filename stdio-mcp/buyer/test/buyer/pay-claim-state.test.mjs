import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createAnchoredTemplate, openFromTemplate } from '../helpers/pay-world.mjs';

test('payment claims use the saved purchase after the permit', async t => {
  const template = await createAnchoredTemplate(t);
  for (const status of ['cancelled', 'payment_uncertain']) {
    await t.test(`the saved ${status} purchase is returned without a claim`, async t => {
      const { world, anchored } = await openFromTemplate(t, template);
      world.on('wallet.authorizePaidWrite', async run => {
        const permit = await run();
        world.ops.transition(anchored.id, 'payment_handoff', status, { data: { reason: 'test' } });
        return permit;
      });
      const res = await world.pay(anchored);
      assert.equal(world.readers.operation(anchored.id).status, status);
      assert.equal(res.value.purchaseId, anchored.id);
      assert.equal(res.value.status, status === 'cancelled' ? 'order_recorded_never_paid' : status);
      if (status === 'payment_uncertain') assert.equal(res.value.outcome.class, 'unknown');
      assert.equal(world.count('wallet.authorizePaidWrite'), 1);
      assert.equal(world.count('guard.claimPreparedWrite'), 0);
      assert.equal(world.count('guard.withdrawPreparedWrite'), 0);
      assert.equal(world.count('service.nativePaymentLane'), 0);
      assert.equal(world.count('service.cancel'), 0);
      assert.deepEqual([world.rig.counts().signatures, world.node.confirms, world.node.broadcasts], [0, 0, 0]);
      const saved = await world.saved(anchored.id);
      assert.deepEqual([saved.entry.payment, saved.slots['2:payment'].writeState, saved.active], ['approved', 'approved', null]);
      assert.deepEqual(saved.held, ['anchor', 'payment']);
    });
  }

  await t.test('process exit before the claim leaves the approved payment intact', async t => {
    const { world, anchored: { id, priceOs, deadlineAt } } = await openFromTemplate(t, template);
    await world.close();
    const child = fileURLToPath(new URL('../helpers/pay-before-claim-child.mjs', import.meta.url));
    const result = spawnSync(process.execPath, [child, world.home, id, String(priceOs), String(deadlineAt), String(template.startAt)],
      { encoding: 'utf8', timeout: 90_000, killSignal: 'SIGKILL' });
    assert.ifError(result.error);
    assert.equal(result.signal, 'SIGKILL', result.stderr);
    const read = file => JSON.parse(readFileSync(file, 'utf8'));
    assert.deepEqual(read(join(world.home, 'before-claim.json')), {
      status: 'payment_handoff', locked: true, permits: 1, signatures: 0, confirms: 0, broadcasts: 0,
    });
    assert.ok(existsSync(join(world.home, 'wallet.purchase-lock')));
    const saved = read(world.journalFile);
    assert.equal(saved.active, null);
    assert.equal(saved.entries[id].payment, 'approved');
    assert.equal(saved.useIntents[id]['2:payment'].writeState, 'approved');
    assert.deepEqual(saved.reservations.filter(row => row.purchaseId === id).map(row => row.stage).sort(), ['anchor', 'payment']);
  });
});
