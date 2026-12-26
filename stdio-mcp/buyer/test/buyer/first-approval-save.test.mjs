import assert from 'node:assert/strict';
import test from 'node:test';
import { NOTHING, runStart, sentOf } from '../helpers/start-checks.mjs';
import { connectTools } from '../helpers/tool-client.mjs';
const { createBuyerServer } = await import('../../src/server.mjs');
const { SELLER_DATA_BEGIN } = await import('../../src/seller-output.mjs');

function expireAtSave(t, { saved, stop = false }) {
  return runStart(t, { before(world) {
    world.on('guard.recordApproval1', async (save, owner, { purchaseId, expiresAt }) => {
      const now = world.clock.now;
      world.clock.now = () => {
        if (!saved || world.journal.approvalView(owner).approvals[purchaseId]?.[1]?.closed === false) {
          world.clock.now = now;
          world.advance(expiresAt - now() + 1);
        }
        return now();
      };
      try { return await save(); }
      finally {
        world.clock.now = now;
        if (stop) world.stop('kill');
      }
    });
  } });
}

function assertNoDebit({ world, effects, saved }) {
  assert.deepEqual([saved.debits, saved.reservations, saved.slots], [[], [], {}]);
  assert.deepEqual([world.count('guard.recordApproval1'), world.count('lane.reserveForPurchase')], [1, 0]);
  assert.deepEqual([effects.messages, effects.sellerRequests, sentOf(effects)], [0, 0, NOTHING]);
}

test('expiry at the first saved approval read closes it under the same owner', async t => {
  const run = await expireAtSave(t, { saved: true }), { world, id, saved, view } = run;
  assertNoDebit(run);
  assert.equal(saved.approval1.closed, true);
  assert.equal(world.count('guard.closeBinding'), 1);
  assert.equal(world.argsOf('guard.closeBinding')[0][0], world.argsOf('guard.recordApproval1')[0][0]);
  assert.deepEqual([view.purchaseId, view.status, view.outcome.code, view.outcome.transportInvoked], [id, 'expired', 'approval_expired', false]);
});

for (const saved of [false, true]) {
  test(`a stop at expiry ${saved ? 'after' : 'before'} the first save leaves the purchase untouched`, async t => {
    const run = await expireAtSave(t, { saved, stop: true });
    assertNoDebit(run);
    assert.deepEqual([run.world.count('service.cancel'), run.world.count('guard.closeBinding')], [0, 0]);
    assert.deepEqual([run.answer.code, run.operation.status, run.saved.approval1?.closed], ['approval_expired', 'agreement_pending', saved ? false : undefined]);
  });
}

for (const [saved, message] of [
  [false, 'could not be saved in time. Nothing was signed or paid.'],
  [true, 'expired as it was saved. Nothing was signed or paid.'],
]) {
  test(`the purchase answer explains expiry ${saved ? 'on readback' : 'before saving'} after a yes`, async t => {
    const run = await expireAtSave(t, { saved });
    assertNoDebit(run);
    assert.equal(run.saved.approval1?.closed, saved ? true : undefined);
    const fail = async () => assert.fail('unexpected call');
    let answer = run.view;
    const call = await connectTools(t, createBuyerServer({
      buyer: { buy: async () => answer, resume: fail, status: fail },
      directoryClient: { search: fail }, getListing: fail, projectListing: fail,
    }));
    async function read() {
      const result = await call('dacs_buy', run.world.requestOf());
      assert.equal(result.isError, false);
      assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
      return result.structuredContent;
    }
    const shown = await read();
    assert.deepEqual([shown.purchaseId, shown.outcome.code, shown.outcome.transportInvoked, shown.message],
      [run.id, 'approval_expired', false, `Your approval for purchase ${run.id} ${message}`]);
    answer = { ...answer };
    assert.ok((await read()).message.text.startsWith(SELLER_DATA_BEGIN));
  });
}
