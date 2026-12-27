// The time to sign a payment is looked at once more after its proof was checked and before the wallet gets the message to sign.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createAnchoredTemplate, openFromTemplate } from '../helpers/pay-world.mjs';

const SECOND = 1000, MINUTE = 60 * SECOND;

for (const [name, wait, asked, paid] of [['has ended', 4 * MINUTE + 10 * SECOND, 0, 0], ['is still open', 3 * MINUTE, 1, 1]]) {
  test(`when the time to sign ${name} after the check of the proof, the wallet is asked ${asked ? 'once and the payment is sent once' : 'nothing and the purchase ends unpaid'}`, async t => {
    const { world, anchored } = await openFromTemplate(t, await createAnchoredTemplate(t)), start = world.effects(), messages = [];
    // The approval is given at the start of its five minutes. The last of them is no time to sign, and the whole step has more time than that.
    world.on('guard.expect', async run => { const done = await run(); world.advance(wait); return done; });
    world.on('wallet.request', (run, request) => { if (request.method === 'sign') messages.push(request); return run(); });
    const { code, value } = await world.pay(anchored), now = world.effects();
    assert.deepEqual([code, value.outcome.code === 'order_recorded_never_paid', value.outcome.cause ?? null], [null, !paid, paid ? null : 'approval_expired'], JSON.stringify(value));
    assert.deepEqual([messages.length, now.signatures - start.signatures, now.broadcasts - start.broadcasts], [asked, paid, paid]);
    assert.equal((await world.saved(anchored.id)).entry.payment, paid ? 'done' : 'failed');
  });
}
