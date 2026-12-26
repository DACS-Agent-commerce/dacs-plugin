import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createFactoryWorld, settle } from '../helpers/factory-world.mjs';

const { DACS_SELLER_SESSION_PATHS } = await import('@kynesyslabs/dacs/wire');
const STOP = 'STOP in the state folder';

test('an unfinished order stays with its original seller request after the answer is lost', async t => {
  const w = await createFactoryWorld(t);
  const { adapter, readers } = await w.factory.get();
  const seller = w.sellers[0], route = 'POST ' + DACS_SELLER_SESSION_PATHS.commands;
  const receive = seller.routes[route], accepted = [];
  seller.routes[route] = async request => {
    const reply = await receive(request);
    accepted.push({ request: JSON.parse(Buffer.from(request.body).toString('utf8')), status: reply.status });
    throw new TypeError('no answer');
  };
  const { purchaseId } = await adapter.buy(w.request);
  assert.equal(accepted.length, 1);
  const [{ request, status }] = accepted;
  assert.equal(status, 200);
  assert.ok(request.requestId);
  assert.equal(request.scope.jobId, readers.operation(purchaseId).terms.protocol.jobId);
  const saved = () => ({
    operation: readers.operation(purchaseId), history: readers.history(purchaseId),
    pages: w.links.length, effects: w.effects(), calls: { ...seller.calls }, requests: [...seller.requests], reserved: w.reserved(),
  });
  const first = saved();
  assert.equal(first.requests.at(-1), request.body.route);
  assert.equal(first.operation.status, 'agreement_pending');
  assert.equal(first.effects.broadcasts, 0);
  assert.equal(first.reserved.filter(row => !row.released).length, 2);
  w.raise(STOP);
  assert.equal((await settle(adapter.resume({ purchaseId }))).code, 'writes_stopped');
  w.clear(STOP);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(saved(), first);
  for (let turn = 0; turn < 2; turn++) {
    const view = await adapter.resume({ purchaseId });
    assert.equal(view.purchaseId, purchaseId);
    assert.equal(view.status, 'agreement_pending');
    assert.deepEqual(saved(), first);
    assert.equal(accepted.length, 1);
  }
});
