// A purchase ID checks an unresolved payment against the saved order and the client's issuance record.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import test from 'node:test';
import { issuance, snapshot } from '../helpers/issuance-client.mjs';
import { createAnchoredTemplate, openFromTemplate } from '../helpers/pay-world.mjs';

const { projectSellerOutput } = await import('../../src/seller-output.mjs');
let template;

function checkHold(view) {
  const shown = projectSellerOutput('dacs_buy', view);
  assert.equal(shown.outcome.class, 'unknown');
  assert.match(shown.message, /unknown whether the payment was claimed/);
  assert.match(shown.message, /counts toward your daily limit/);
  assert.match(shown.message, /after .*expires.*dacs_buy.*purchaseId alone/i);
  assert.doesNotMatch(shown.message, /again now|not signed/);
}

for (const status of ['never-issued', 'proven-unsent']) {
  test('an unresolved claim ends on saved cancellation after expiry with payment ' + status, async t => {
    const { world: w, anchored } = await openFromTemplate(t, await (template ??= createAnchoredTemplate(t)));
    const { id } = anchored, start = w.effects(), reads = [];
    const resume = () => w.buyer.resume({ purchaseId: id });
    const effects = () => [w.rig.counts().signatures - start.signatures, w.node.broadcasts - start.broadcasts];
    let answer = 'unknown', interrupted = false;
    issuance.read = request => { reads.push(request.operationId); return snapshot(anchored.operation, answer); };
    w.on('guard.claimPreparedWrite', async run => {
      const sync = fs.fsyncSync;
      const mock = t.mock.method(fs, 'fsyncSync', fd => {
        if (!interrupted && !fs.fstatSync(fd).isDirectory()) {
          interrupted = true;
          throw new Error('file sync');
        }
        return sync(fd);
      });
      syncBuiltinESMExports();
      try { return await run(); } finally { mock.mock.restore(); syncBuiltinESMExports(); }
    });
    const first = await w.pay(anchored);
    w.on('guard.claimPreparedWrite');
    assert.equal(interrupted, true);
    assert.equal(w.rawGuard.paymentClaimFailure(id), 'held');
    const before = await w.saved(id);
    assert.deepEqual([before.entry.payment, before.slots['2:payment'].writeState, before.held], ['approved', 'approved', ['anchor', 'payment']]);
    const open = await resume();
    assert.deepEqual([reads.length, w.count('service.cancel'), effects(), (await w.saved(id)).debits], [0, 0, [0, 0], before.debits]);

    w.advance(6 * 60_000);
    assert.ok(w.clock.now() < Date.parse(w.readers.operation(id).expiresAt));
    const uncertain = await resume();
    assert.deepEqual([reads, w.count('service.cancel'), effects(), (await w.saved(id)).debits], [[id], 0, [0, 0], before.debits]);
    assert.equal(uncertain.outcome.class, 'unknown');
    assert.doesNotMatch(uncertain.message, /again now|not signed/);
    answer = status;
    const closed = await resume(), ended = await w.saved(id);
    assert.deepEqual([reads, closed.outcome.code, w.readers.operation(id).status, ended.held], [[id, id], 'order_recorded_never_paid', 'cancelled', ['anchor']]);
    assert.equal((await resume()).outcome.code, 'order_recorded_never_paid');
    assert.deepEqual([w.count('guard.claimPreparedWrite'), w.count('service.cancel'), effects(), (await w.saved(id)).debits], [1, 1, [0, 0], ended.debits]);
    checkHold(first.value);
    checkHold(open);
  });
}
