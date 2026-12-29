// The host's mark precedes the client's claim. Stop after both, before the call into the wallet.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { stopAt } from '../helpers/claim-mark-child.mjs';
import { NOTHING, sentOf } from '../helpers/start-checks.mjs';
import { createStartWorld, START } from '../helpers/start-world.mjs';
import { assertBuysNext, copyHome, newHome, REAL, RECORD, released, standing, unlockKilled } from '../helpers/unsent-anchor.mjs';

const { withClaimMark } = await import('../../src/claim-mark.mjs');

test('an exited order between the client claim and the wallet request needs both proofs on restart', async t => {
  const home = newHome(t);
  const { signal, log } = await stopAt({ home, side: 'order', name: 'bridgeWallet.request', when: 'before', startAt: START });
  assert.equal(signal, 'SIGKILL', log);
  await unlockKilled(home);
  const open = (t, home) => createStartWorld(t, { home, ...REAL, startAt: START + 60_000, skipReconcileRun: true,
    bindJournal: (journal, address) => withClaimMark(journal, join(home, 'state'), address) });
  const check = world => world.journal.withLock(owner => world.reconciliation.run(owner));
  for (const reason of ['missing holder', 'partial key call']) await t.test(reason, async t => {
    const world = await open(t, copyHome(t, home)), { id, terms } = world.newest(), wallet = world.durableJournal;
    const { data } = world.readers.history(id).find(row => row.type === 'protocol_wallet_anchor_claimed');
    if (reason === 'missing holder') t.mock.method(wallet, 'inspectLocks', () => []);
    else await wallet.put('sr2/wallet/' + JSON.stringify([terms.network, terms.domain.chainIdentity, terms.buyer.wallet, data.nativeAddress]),
      { stage: 'key-called', nonce: data.nonce });
    await check(world);
    const saved = await world.saved(id);
    assert.deepEqual([saved.writeState, saved.approval1.closed, saved.held], ['claimed', false, ['anchor', 'payment']]);
    assert.deepEqual(sentOf(world.effects()), NOTHING);
  });
  const world = await open(t, home), { id } = world.newest(), before = await world.saved(id);
  const claims = world.readers.history(id).filter(row => row.type === 'protocol_wallet_anchor_claimed');
  assert.equal(claims.length, 1);
  assert.equal(world.durableJournal.inspectLocks().find(row => row.key === 'plugin/agreement/' + id)?.holder, 'exited');
  await check(world);
  const saved = await world.saved(id), slot = saved.slots[RECORD];
  assert.deepEqual(await standing(world, id), released());
  assert.deepEqual([slot.clientRequestHash, slot.unsigned.purchaseId], [claims[0].data.requestHash, id]);
  assert.deepEqual(saved.debits, before.debits);
  assert.deepEqual(sentOf(world.effects()), NOTHING);
  await world.close();
  const next = await open(t, home);
  await check(next);
  assert.deepEqual(await standing(next, id), released());
  assert.deepEqual((await next.saved(id)).debits, before.debits);
  assert.deepEqual(sentOf(next.effects()), NOTHING);
  await assertBuysNext(next, id);
});
