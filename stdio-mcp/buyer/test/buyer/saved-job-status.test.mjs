// The saved purchase of a job over the real purchase store and the installed client: its status and its deadline are the ones in the store at each
// read, as the client's own operations reader gives them.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createWorld, prepare } from './purchase-world.mjs';

const { createAuthorityJobLookup } = await import('../../src/purchase-store.mjs');

test('the saved purchase of a job has its status and its deadline as saved, before and after its end and after a restart', async t => {
  const world = await createWorld(t);
  await world.open();
  const { id, terms: { protocol: { jobId } } } = await prepare(world, 'status');
  const read = () => createAuthorityJobLookup({ db: world.store.db, accountId: world.accountId, ownClaim: world.wallet.claim }).findByJobId(jobId);
  const asSaved = () => { const { accountId, status, expiresAt, terms, state } = world.readers.operation(id); return { accountId, status, expiresAt, terms, state }; };
  const open = read();
  assert.deepEqual(open, asSaved());
  assert.equal(open.status, 'agreement_pending');
  assert.equal(new Date(open.expiresAt).toISOString(), open.expiresAt);

  // The deadline comes from the row and not from the terms, which keep the first one.
  const sooner = new Date(Date.parse(open.expiresAt) - 60_000).toISOString();
  world.store.db.prepare('UPDATE operations SET expires_at = ? WHERE id = ?').run(sooner, id);
  assert.deepEqual([read().expiresAt, read().terms.approvalExpiresAt], [sooner, open.terms.approvalExpiresAt]);

  assert.equal((await world.service.cancel({ accountId: world.accountId, operationId: id })).cancelled, true);
  for (const phase of ['ended', 'restarted']) {
    assert.deepEqual(read(), asSaved(), phase);
    assert.equal(read().status, 'cancelled', phase);
    if (phase === 'ended') { world.close(); await world.open(); }
  }
});
