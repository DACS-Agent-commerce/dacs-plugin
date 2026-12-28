// A claimed order record whose first request never started: its purchase ends, both amounts stay reserved and the wallet can buy again.
import assert from 'node:assert/strict';
import test from 'node:test';
import { assertSaysKept, NOTHING, ONE_CREATE, runStart, sentOf } from '../helpers/start-checks.mjs';
import { assertBlocksNext, assertBuysNext, FAULTS, REAL, released, standing, stillHeld } from '../helpers/unsent-anchor.mjs';

const SIGNED_ONLY = { signatures: 1, confirms: 0, broadcasts: 0 };

/** One purchase in a world of its own whose step meets `fault` after the claim. */
const runWith = (t, fault, options) => runStart(t, { ...REAL, before: fault, ...options });
function assertStopped({ world, answer, view, effects }, sent) {
  assert.equal(answer.code, null, answer.message);
  assert.deepEqual([world.count('guard.claimPreparedWrite'), sentOf(effects), view.next], [1, sent, 'none']);
  assertSaysKept(view);
}
async function assertReleased(run, { status } = {}) {
  const { world, id } = run;
  assertStopped(run, NOTHING);
  assert.deepEqual(await standing(world, id), released(status));
  await assertBuysNext(world, id);
}

test('an order record that was claimed and never sent ends its purchase and frees the wallet', async t => {
  await assertReleased(await runWith(t, FAULTS.connection));
});

test('a new block at both tries after the claim ends the purchase and frees the wallet', async t => {
  // Each try reads the height for the bytes to sign and once more before the key. The block comes between the two reads.
  let reads = 0;
  const run = await runWith(t, world => {
    world.node.onCall = ({ message }) => { if (message === 'getLastBlockNumber' && world.count('guard.claimPreparedWrite') > 0 && [2, 4].includes(++reads)) world.node.height++; };
  });
  assert.equal(reads >= 4, true);
  await assertReleased(run, { status: 'agreement_rejected' });
});

test('a failed read of the node after the claim ends the purchase and frees the wallet', async t => {
  await assertReleased(await runWith(t, world => {
    let isDone = false;
    const claimed = () => world.count('guard.claimPreparedWrite') > 0;
    world.node.onCall = ({ message }) => { if (claimed() && !isDone && message === 'getLastBlockNumber') { isDone = true; throw new TypeError('fetch failed'); } };
  }));
});

test('a wallet pass that ends between the claim and the signature ends the purchase and frees the wallet', async t => {
  await assertReleased(await runWith(t, FAULTS.deadline));
});

test('a signed order record that was never sent ends in agreement rejection', async t => {
  const run = await runWith(t, FAULTS.signed);
  assertStopped(run, SIGNED_ONLY);
  assert.deepEqual(await standing(run.world, run.id), released('agreement_rejected'));
  await assertBuysNext(run.world, run.id);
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
  assert.deepEqual(await standing(world, id), stillHeld());
  await assertBlocksNext(world, id);
});
