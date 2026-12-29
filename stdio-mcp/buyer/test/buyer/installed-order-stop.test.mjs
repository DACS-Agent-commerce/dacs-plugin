// A restart after installation, while the two names of the first mark and the Agreement lock still exist.
import assert from 'node:assert/strict';
import { linkSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { stopAt } from '../helpers/claim-mark-child.mjs';
import { NOTHING, sentOf } from '../helpers/start-checks.mjs';
import { createStartWorld, START } from '../helpers/start-world.mjs';
import { assertBuysNext, newHome, REAL, released, standing, unlockKilled } from '../helpers/unsent-anchor.mjs';

const { withClaimMark } = await import('../../src/claim-mark.mjs');

test('the first installed mark and an exited order lock recover together without any added wallet records', async t => {
  const home = newHome(t), state = join(home, 'state');
  const { signal, log } = await stopAt({ home, side: 'order', name: 'guard.claimPreparedWrite', marked: 'anchor', startAt: START });
  assert.equal(signal, 'SIGKILL', log);
  await unlockKilled(home);
  const files = readdirSync(state), mark = join(state, files.find(name => /^purchase-claim-.*\.json$/.test(name)));
  const step = join(state, files.find(name => name.endsWith('.step')));
  linkSync(mark, step + '.tmp');
  const open = () => createStartWorld(t, { home, ...REAL, startAt: START + 60_000,
    bindJournal: (journal, address) => withClaimMark(journal, state, address) });
  const world = await open(), { id } = world.newest();
  assert.equal(statSync(mark).nlink, 1);
  assert.equal(readdirSync(state).some(name => name.includes('.step')), false);
  assert.deepEqual(sentOf(world.effects()), NOTHING);
  assert.deepEqual(await standing(world, id), released());
  const saved = await world.saved(id);
  assert.equal(saved.slots['1:anchor-create'].unsigned.purchaseId, id);
  await world.close();
  const next = await open();
  assert.deepEqual(await standing(next, id), released());
  assert.deepEqual((await next.saved(id)).debits, saved.debits);
  await assertBuysNext(next, id);
});
