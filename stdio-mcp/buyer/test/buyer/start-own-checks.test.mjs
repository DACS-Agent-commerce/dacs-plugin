import assert from 'node:assert/strict';
import test from 'node:test';
import { assertUnsent, runStart } from '../helpers/start-checks.mjs';

const { OperationError, SellerRefusedError } = await import('@kynesyslabs/dacs-client');
const { WireError } = await import('@kynesyslabs/dacs/wire');
const CODE = 'discovery_signature_invalid', TEXT = 'seller supplied detail';

async function beforeSignature(t, error) {
  const run = await runStart(t, { before(world) {
    world.on('guard.expect', () => { throw error; });
  } });
  assert.deepEqual([run.world.count('guard.expect'), run.effects.messages, run.effects.sellerRequests], [1, 0, 0]);
  assert.ok(!JSON.stringify(run.view).includes(TEXT));
  return run;
}

test('an unsent Start reports the client check that ended it', async t => {
  const run = await beforeSignature(t, new WireError(CODE, 503, TEXT));
  assertUnsent(run, CODE, { attempted: false });
  assert.equal(run.view.outcome.transportInvoked, null);
});

test('a signed refusal of the first request keeps the seller code and text out of the Start result', async t => {
  const run = await runStart(t, { before(world) { world.seller.refuse('begin', { status: 409, error: CODE, message: TEXT }); } });
  assertUnsent(run, 'buyer_operation_refused', { attempted: false });
  assert.equal(run.effects.sellerRequests, 1);
  for (const word of [CODE, TEXT]) assert.ok(!JSON.stringify(run.view).includes(word));
});

test('an unsent Start gives seller refusals the same result for every form of the reply', async t => {
  for (const [name, error] of [
    ['refusal', new SellerRefusedError(CODE, TEXT, 409)],
    ['failed first request', new SellerRefusedError(CODE, TEXT, 503, 'failed-bootstrap')],
    ['status', Object.assign(new Error(TEXT), { status: 503, code: CODE })],
    ['status in the details', new OperationError(CODE, TEXT, { status: 503 })],
    ['error name', Object.assign(new Error(TEXT), { name: 'WireError', status: 503, code: CODE })],
    ['answer class', Object.assign(new WireError(CODE, 503, TEXT), { answerClass: 'definite' })],
    ['unknown answer class', Object.assign(new WireError(CODE, 503, TEXT), { answerClass: 'settled' })],
  ]) await t.test(name, async t => {
    const run = await beforeSignature(t, error);
    assertUnsent(run, 'buyer_operation_refused', { attempted: false });
    assert.ok(!JSON.stringify(run.view).includes(CODE));
  });
});
