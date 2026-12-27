import assert from 'node:assert/strict';
import { mock } from 'node:test';
import { createPayWorld } from './pay-world.mjs';
import { doubles } from './purchase-doubles.mjs';

const [home, id, start] = process.argv.slice(2);
const world = await createPayWorld({ mock, after() {} }, { home, startAt: Number(start), allowAnchorHold: true });
const operation = world.readers.operation(id);
const payment = { id, priceOs: BigInt(operation.terms.price.amountOs), deadlineAt: Date.parse(operation.expiresAt) };
process.once('disconnect', () => process.exit());
let release;
process.on('message', async action => {
  if (action === 'lock') {
    await world.journal.withLock(() => new Promise(resolve => { release = resolve; process.send('locked'); }));
    process.send('released');
    return;
  }
  if (action === 'release') return release();
  if (action === 'interrupt') {
    world.on('service.approve', async run => {
      doubles.agreements.get(operation.terms.protocol.jobId).hash = 'e'.repeat(64);
      try { return await run(); } finally {
        world.on('journal.withLock', () => {
          const { signatures, confirms, broadcasts } = world.effects();
          assert.deepEqual([signatures, confirms, broadcasts, world.count('service.cancel'), world.count('guard.closeBinding')], [0, 0, 0, 0, 0]);
          process.kill(process.pid, 'SIGKILL');
        });
      }
    });
  }
  const result = await world.pay(payment);
  const { signatures, confirms, broadcasts } = world.effects();
  process.send({ code: result.code, status: world.readers.operation(id).status, signatures, confirms, broadcasts, cancels: world.count('service.cancel') });
});
process.send('ready');
