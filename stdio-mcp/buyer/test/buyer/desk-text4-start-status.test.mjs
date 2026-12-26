// Start local preview faults keep local outcome codes, and saved seller refusals in history stay out of local status codes.
import assert from 'node:assert/strict';
import test from 'node:test';
import { REFUSAL, sentOf, NOTHING } from '../helpers/start-checks.mjs';
import { createStartWorld } from '../helpers/start-world.mjs';
import { connectTools } from '../helpers/tool-client.mjs';

const { OperationError } = await import('@kynesyslabs/dacs-client');
const { createColdStatus } = await import('../../src/cold-status.mjs');
const { UNSENT_ENDED } = await import('../../src/outcomes.mjs');
const { createBuyerServer } = await import('../../src/server.mjs');

const HTTPS = 'https://node.example.invalid/';
const toolFor = async (t, buyer) => connectTools(t, createBuyerServer({
  buyer,
  directoryClient: { search: assert.fail },
  getListing: assert.fail,
  projectListing: assert.fail,
}));

test('a local node fault during preview after the seller answered keeps its plain code through dacs_buy', async t => {
  const world = await createStartWorld(t);
  world.on('bridgeWallet.preparePaidWrite', async () => {
    throw new OperationError('rpc_unavailable', 'node unavailable');
  });
  const call = await toolFor(t, world.buyer);
  const res = await call('dacs_buy', world.requestOf());
  assert.equal(res.isError, false);
  const view = res.structuredContent;
  const id = world.newest().id;
  const saved = await world.saved(id);
  assert.equal(view.status, 'cancelled');
  assert.equal(view.outcome.class, 'refused');
  assert.equal(view.outcome.code, 'rpc_unavailable');
  assert.equal(view.outcome.transportInvoked, null);
  assert.equal(view.outcome.retry, 'explicit-new');
  assert.equal(view.next, 'none');
  assert.equal(view.message, UNSENT_ENDED);
  assert.deepEqual(sentOf(world.effects()), NOTHING);
  assert.equal(saved.approval1.closed, true);
  assert.deepEqual(saved.held, []);
});

for (const word of ['seller_delegation_expired', 'session_gone_reapprove']) {
  test(`a saved seller refusal with ${word} is not read as a local status code before or after a restart`, async t => {
    const world = await createStartWorld(t);
    const keystorePath = world.journalFile.slice(0, -'.purchases.json'.length);
    world.seller.refuse('bootstrap', { ...REFUSAL, error: word });
    world.on('service.cancel', async () => {
      world.stop('kill');
      throw new OperationError('writes_stopped', 'writes_stopped');
    });
    await world.buy();
    const id = world.newest().id;
    const savedEvent = world.readers.history(id).findLast(({ type }) => type === 'protocol_seller_session_refused');
    assert.equal(savedEvent?.data?.code, word);
    assert.equal(typeof savedEvent?.data?.status, 'number');
    assert.equal(world.readers.operation(id).status, 'agreement_pending');

    const status = createColdStatus({ keystorePath, chainRpcUrl: HTTPS }, () => null);
    const callLive = await toolFor(t, { ...world.buyer, status });
    const liveRes = await callLive('dacs_purchase_status', { purchaseId: id });
    assert.equal(liveRes.isError, false);
    assert.deepEqual(
      [liveRes.structuredContent.outcome.class, liveRes.structuredContent.outcome.code, liveRes.structuredContent.next],
      ['unknown', 'purchase_in_progress', 'none'],
    );

    // Simulate restart by closing the live world before reading the saved purchase again.
    await world.close();
    const restartedStatus = createColdStatus({ keystorePath, chainRpcUrl: HTTPS }, () => null);
    const callRestarted = await toolFor(t, { ...world.buyer, status: restartedStatus });
    const restartedRes = await callRestarted('dacs_purchase_status', { purchaseId: id });
    assert.equal(restartedRes.isError, false);
    assert.deepEqual(
      [restartedRes.structuredContent.outcome.class, restartedRes.structuredContent.outcome.code, restartedRes.structuredContent.next],
      ['unknown', 'purchase_in_progress', 'none'],
    );
  });
}
