import assert from 'node:assert/strict';
import test from 'node:test';
import { hold } from '../helpers/wallet-end.mjs';
import { doubles } from '../helpers/purchase-doubles.mjs';

const { createWalletEnding } = await import('../../src/wallet-ending.mjs');
const { createProtocolPurchases, createPurchaseService } = await import('@kynesyslabs/dacs-client');
const saved = { entries: 1, checked: 1, cancelled: 1 };

for (const point of ['approval', 'source', 'cancellation', 'payment mark', 'intent', 'ledger', 'completion']) {
  test(`an interruption after the ${point} save ends with one checked payment release`, async t => {
    let stopped = false;
    function stop(at) {
      if (point !== at || stopped) return;
      stopped = true;
      world.stop('stop');
      if (['source', 'ledger', 'completion'].includes(at)) throw new Error('interrupted');
    }
    const { world, id, restart, repeat, check } = await hold(t, {
      beforePay(buyer) {
        if (point === 'approval') buyer.on('guard.closeBinding', () => { throw new Error('unavailable'); });
      },
      readbackEnding(ending, options) {
        if (point !== 'source') return ending;
        return createWalletEnding({ ...options, cancel(hooks, request) {
          const prior = doubles.factories.createProtocolPurchases.options;
          const dacsProtocol = { ...prior.dacsProtocol, ...hooks, closePayment(query) {
            if (query.step === 'finish') stop('source');
            return hooks.closePayment(query);
          } };
          const protocol = createProtocolPurchases({ ...prior, dacsProtocol });
          const service = createPurchaseService({ ...doubles.factories.createPurchaseService.options, protocol });
          return doubles.change('createPurchaseService', service).cancel(request);
        } });
      },
    });
    const after = at => async run => {
      const result = await run();
      stop(at);
      return result;
    };
    world.on('guard.closeBinding', after('approval'));
    world.on('reconciliation.endWallet', after('cancellation'));
    for (const journal of ['journal', 'readJournal']) world.on(journal + '.updateUnderOwner', after('payment mark'));
    world.on('laneJournal.updateUnderOwner', async run => {
      if (world.ledger.keyedAll().some(row => row.stage === 'payment' && row.released)) stop('ledger');
      const result = await run();
      const last = world.journal.liveView().settlementIntents.findLast(row => row.stage === 'payment');
      if (last?.state === 'open') stop('intent');
      if (last?.state === 'done') stop('completion');
      return result;
    });
    const reads = world.count('readJournal.updateUnderOwner'), writes = world.count('journal.updateUnderOwner');
    await repeat(world);
    assert.ok(stopped);
    const cancelled = !['approval', 'source'].includes(point), released = ['ledger', 'completion'].includes(point);
    await check(world, { ...(cancelled ? saved : { entries: Number(point === 'source') }), calls: Number(point !== 'approval'), released });
    const before = await world.saved(id);
    assert.equal(before.approval2.closed, true);
    const marked = cancelled && point !== 'cancellation';
    assert.equal(before.entry.payment, marked ? 'failed' : 'approved');
    const next = await restart();
    const result = await repeat(next);
    assert.equal(result.status, 'order_recorded_never_paid');
    await check(next, { ...saved, calls: Number(!cancelled), released: true });
    const final = await next.saved(id);
    assert.deepEqual([final.entry.payment, final.approval2.closed, final.slots['2:payment'].closed], ['failed', true, true]);
    assert.equal(world.count('readJournal.updateUnderOwner') - reads, Number(marked));
    assert.equal(world.count('journal.updateUnderOwner'), writes);
  });
}
