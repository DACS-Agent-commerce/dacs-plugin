// A claimed order record whose first request never started: its purchase ends, both amounts stay reserved and the wallet can buy again.
import assert from 'node:assert/strict';
import test from 'node:test';
import { assertSaysKept, NOTHING, ONE_CREATE, runStart, sentOf } from '../helpers/start-checks.mjs';
import { assertBlocksNext, assertBuysNext, FAULTS, REAL, released, standing, stillHeld } from '../helpers/unsent-anchor.mjs';

const SIGNED_ONLY = { signatures: 1, confirms: 0, broadcasts: 0 };

/** One purchase in a world of its own whose step meets `fault` after the claim. */
const runWith = (t, fault, options) => runStart(t, { ...REAL, before: fault, ...options });
async function assertReleased(run, { status, sent = NOTHING } = {}) {
  const { world, id, answer, view, effects } = run;
  assert.equal(answer.code, null, answer.message);
  assert.deepEqual([world.count('guard.claimPreparedWrite'), sentOf(effects), view.next], [1, sent, 'none']);
  assert.deepEqual(await standing(world, id), released(status));
  assertSaysKept(view);
  await assertBuysNext(world, id);
}

test('an order record that was claimed and never sent ends its purchase and frees the wallet', async t => {
  await assertReleased(await runWith(t, FAULTS.connection));
});

test('one new block after the claim ends the purchase and frees the wallet', async t => {
  const run = await runWith(t, FAULTS.block);
  assert.equal(run.world.node.height > 1, true);
  await assertReleased(run, { status: 'agreement_rejected' });
});

test('a failed read of the node after the claim ends the purchase and frees the wallet', async t => {
  await assertReleased(await runWith(t, world => {
    let isDone = false;
    const claimed = () => world.count('guard.claimPreparedWrite') > 0;
    world.node.onCall = ({ message }) => { if (claimed() && !isDone && message === 'getLastBlockNumber') { isDone = true; throw new TypeError('fetch failed'); } };
  }), { status: 'agreement_rejected' });
});

test('a wallet pass that ends between the claim and the signature ends the purchase and frees the wallet', async t => {
  await assertReleased(await runWith(t, FAULTS.deadline), { status: 'agreement_rejected' });
});

test('an order record that was signed and never sent is never sent, and its wallet is free', async t => {
  const run = await runWith(t, FAULTS.signed);
  await assertReleased(run, { status: 'agreement_rejected', sent: SIGNED_ONLY });
  // Every broadcast at the node belongs to the next purchase.
  assert.deepEqual(run.world.node.included.map(({ signed }) => signed.content.data[1].data.jobId === run.operation.terms.protocol.jobId), [false]);
});

test('an order record that was sent and whose answer was lost keeps the wallet held', async t => {
  const { world, id, effects } = await runWith(t, given => {
    given.node.mode = 'lost';
    given.node.changeRead = (name, answer) => ({ program: { success: false }, getTransactionStatus: { state: 'unknown' }, searchStoragePrograms: [] })[name] ?? (name === 'getTxByHash' ? null : answer);
  });
  assert.deepEqual(sentOf(effects), ONE_CREATE);
  assert.deepEqual(await standing(world, id), stillHeld());
  await assertBlocksNext(world, id);
});

test('an order record whose first request started and failed keeps the wallet held', async t => {
  const { world, id, effects } = await runWith(t, given => { given.node.onCall = ({ extra }) => { if (extra === 'confirmTx') throw new TypeError('fetch failed'); }; });
  assert.deepEqual(sentOf(effects), SIGNED_ONLY);
  assert.deepEqual(await standing(world, id), stillHeld({ status: 'agreement_rejected' }));
  await assertBlocksNext(world, id);
});
