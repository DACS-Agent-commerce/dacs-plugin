import { mock } from 'node:test';
import { createPayWorld } from './pay-world.mjs';

const [home, id, start] = process.argv.slice(2);
const world = await createPayWorld({ mock, after() {} }, { home, startAt: Number(start), allowAnchorHold: true });
const operation = world.readers.operation(id);
const payment = { id, priceOs: BigInt(operation.terms.price.amountOs), deadlineAt: Date.parse(operation.expiresAt) };
process.once('disconnect', () => process.exit());
process.on('message', async () => {
  const result = await world.pay(payment);
  const { signatures, confirms, broadcasts } = world.effects();
  process.send({ code: result.code, status: world.readers.operation(id).status, signatures, confirms, broadcasts, cancels: world.count('service.cancel') });
});
process.send('ready');
