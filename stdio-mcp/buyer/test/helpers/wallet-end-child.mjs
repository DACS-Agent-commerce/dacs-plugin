import { writeFileSync } from 'node:fs';
import { mock } from 'node:test';
import { createPayWorld, settle } from './pay-world.mjs';

import { doubles } from './purchase-doubles.mjs';

const { createProtocolPurchases, createPurchaseService } = await import('@kynesyslabs/dacs-client');
const [home, id, start] = process.argv.slice(2);
process.once('disconnect', () => process.exit());
const world = await createPayWorld({ mock, after() {} }, { home, keyless: true, startAt: Number(start), allowAnchorHold: true });
const operation = world.readers.operation(id);
const payment = { id, priceOs: BigInt(operation.terms.price.amountOs), deadlineAt: Date.parse(operation.expiresAt) };
function result(code) {
  const { signatures, confirms, broadcasts } = world.effects();
  return { code, signatures, confirms, broadcasts, calls: world.count('service.cancel') };
}
let release;
process.on('message', async action => {
  if (action === 'release') return release();
  if (action === 'hold pay') world.on('journal.withLock', (run, work) => run(async owner => {
    world.on('journal.withLock');
    await new Promise(resolve => { release = resolve; process.send('pay locked'); });
    return work(owner);
  }));
  if (action.startsWith('exit at ')) world.on('service.cancel', (_, request) => {
    const { options } = doubles.factories.createProtocolPurchases, service = doubles.factories.createPurchaseService.options;
    const hooks = options.dacsProtocol;
    function answer(step, value) {
      if (action === 'exit at ' + step) {
        writeFileSync(world.keystorePath + '.test-step', JSON.stringify({ ...result(step), value }), { mode: 0o600 });
        process.kill(process.pid, 'SIGKILL');
      }
      return value;
    }
    let reads = 0;
    const dacsProtocol = { ...hooks,
      signedLane: query => answer(++reads === 1 ? 'read' : 'locked read', hooks.signedLane(query)),
      closePayment: query => answer(query.step, hooks.closePayment(query)) };
    const protocol = createProtocolPurchases({ ...options, dacsProtocol });
    return createPurchaseService({ ...service, protocol }).cancel(request);
  });
  // Stop after the client's cancellation commits, before reconciliation marks the payment.
  if (action === 'commit') world.on('reconciliation.endWallet', async run => {
    await run();
    process.send(result('committed'), () => process.kill(process.pid, 'SIGKILL'));
    return new Promise(() => {});
  });
  const answer = action === 'pay' || action === 'hold pay' ? await world.pay(payment) : await settle(world.buyer.resume({ purchaseId: id }));
  process.send(result(answer.code));
});
process.send('ready');
