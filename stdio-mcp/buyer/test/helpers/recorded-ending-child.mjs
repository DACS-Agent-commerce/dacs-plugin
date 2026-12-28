// End the process after the client commits and before the caller can update the purchase journal.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { beforeClaim, issuance, snapshot } from './issuance-client.mjs';
import { createPayWorld } from './pay-world.mjs';

const world = await createPayWorld({ after() {}, mock: { method(obj, name, fn) { obj[name] = fn; } } }, { home: process.argv[2] });
try {
  const anchored = await world.startAnchored(), { id } = anchored;
  await beforeClaim(world, anchored);
  assert.equal((await world.saved(id)).slots['2:payment'].writeState, 'approved');
  world.advance(31 * 60_000);
  const bytes = () => [world.journalFile, world.ledgerFile].map(file => readFileSync(file, 'utf8'));
  const before = bytes(), effects = world.effects();
  let reads = 0;
  issuance.read = () => { reads++; return snapshot(anchored.operation); };
  world.on('service.cancel', async run => {
    await run();
    assert.equal(reads, 1);
    assert.equal(world.readers.operation(id).status, 'cancelled');
    assert.equal(world.history(id).at(-1), 'cancelled');
    assert.deepEqual(bytes(), before);
    assert.deepEqual(world.effects(), effects);
    process.kill(process.pid, 'SIGKILL');
  });
  await world.buyer.resume({ purchaseId: id });
  assert.fail('the client save was not reached');
} finally { await world.close(); }
