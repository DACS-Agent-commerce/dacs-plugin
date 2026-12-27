// End a payment pass at the call boundary, before the guard writes its claim.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { mock } from 'node:test';
import { createPayWorld } from './pay-world.mjs';

const [home, id, priceOs, deadlineAt, startAt] = process.argv.slice(2);
const world = await createPayWorld({ mock, after() {} }, { home, startAt: Number(startAt), allowAnchorHold: true });
try {
  world.on('guard.claimPreparedWrite', (run, owner, input) => {
    if (input.kind !== 'payment') return run();
    writeFileSync(join(home, 'before-claim.json'), JSON.stringify({
      status: world.readers.operation(id).status,
      locked: world.journal.isLive(owner),
      permits: world.count('wallet.authorizePaidWrite'),
      signatures: world.rig.counts().signatures,
      confirms: world.node.confirms,
      broadcasts: world.node.broadcasts,
    }));
    process.kill(process.pid, 'SIGKILL');
  });
  await world.pay({ id, priceOs: BigInt(priceOs), deadlineAt: Number(deadlineAt) });
  throw new Error('payment claim was not reached');
} finally { await world.close(); }
