// Claiming the anchor CREATE after the permit and before the wallet request, and staying readback-only from then on.
import assert from 'node:assert/strict';
import test from 'node:test';
import { assertHeld, assertReleased, assertUnsent, atDispatch, coded, NOTHING, ONE_CREATE, runStart, sentOf } from '../helpers/start-checks.mjs';

const PERMIT = 'bridgeWallet.authorizePaidWrite', CLAIM = 'guard.claimPreparedWrite', RECORD = 'guard.recordPreparedWrite', REFRESH = 'guard.refreshPreparedWrite', CHARGE = 'savedPurchases.saveCharge';
/** How often each step of the paid write ran. */
const stepsOf = ({ count }) => ({ pages: count('page.prepare') - 1, charges: count(CHARGE), records: count(RECORD), refreshes: count(REFRESH), permits: count(PERMIT), claims: count(CLAIM), requests: count('bridgeWallet.request') });
const NO_STEP = { pages: 0, charges: 0, records: 0, refreshes: 0, permits: 0, claims: 0, requests: 0 }, ONCE = { ...NO_STEP, pages: 1, charges: 1, records: 1, permits: 1, claims: 1, requests: 1 };
/** Each arm of a table as a test of its own, in a world of its own. */
const each = async (t, arms) => { for (const [name, arm] of Object.entries(arms)) await t.test(name, arm); };

test('the anchor write is claimed after the permit and before the wallet request, and is only read back once its first request can start', async t => {
  const held = (run, steps = {}, sent = NOTHING, more) => { assertHeld(run, more); assert.deepEqual([stepsOf(run.world), sentOf(run.effects)], [{ ...ONCE, ...steps }, sent]); };
  const released = (run, steps, more) => { assertReleased(run, more); assert.deepEqual(stepsOf(run.world), { ...ONCE, ...steps }); };
  /** The node takes the CREATE and its answer is lost. `isListed` says whether the node shows it when it is asked. */
  const lost = isListed => world => {
    world.node.mode = 'lost';
    if (!isListed) world.node.changeRead = (name, answer) => ({ program: { success: false }, getTransactionStatus: { state: 'unknown' }, getTxByHash: null, searchStoragePrograms: [] })[name] ?? (name === 'getTxByHash' ? null : answer);
  };
  /** The node took one CREATE. The client was asked for it twice, to capture it and to send it, and its one preview was not repeated. */
  const isAskedOnce = world => assert.deepEqual([world.node.included.length, world.count('service.agreementSubmit'), world.count('bridgeWallet.preparePaidWrite')], [1, 2, 1]);
  await each(t, {
    async 'the slot reads claimed when the wallet is asked and issued at its first request'(t) {
      const order = [], run = await runStart(t, { before(world) {
        const slot = async () => (await world.guard.retained({ purchaseId: world.newest().id, approval: 1, kind: 'anchor-create' })).writeState;
        world.on(PERMIT, async run => { order.push(['permit', await slot()]); return run(); });
        world.on(CLAIM, async run => { order.push(['claim', await slot()]); return run(); });
        atDispatch(world, async () => { order.push(['request', await slot()]); });
        world.node.onCall = async ({ extra }) => { if (extra) order.push([extra, await slot()]); };
      } });
      assert.deepEqual([run.view?.status, order, sentOf(run.effects)], ['awaiting_approval', [['permit', 'approved'], ['claim', 'approved'], ['request', 'claimed'], ['confirmTx', 'issued'], ['broadcastTx', 'issued']], ONE_CREATE]);
    },
    async 'the claim is saved and its answer is lost'(t) {
      released(await runStart(t, { before(world) { world.on(CLAIM, async run => { await run(); throw coded('purchase_journal_commit_uncertain'); }); } }), { requests: 0 }, { code: 'purchase_journal_commit_uncertain' });
    },
    async 'a failure between the claim and the request'(t) {
      released(await runStart(t, { before(world) { atDispatch(world, () => { throw coded('wallet_gone'); }); } }), { requests: 0 }, { code: 'buyer_operation_refused' });
    },
    async 'a block arrives after the claim'(t) {
      const run = await runStart(t, { before(world) { atDispatch(world, () => { world.node.height++; }); } });
      assert.deepEqual([run.answer.code, run.view?.status, sentOf(run.effects), run.world.node.included.length, run.world.node.included[0]?.signed.content.reference_block], [null, 'awaiting_approval', ONE_CREATE, 1, 2]);
      assert.deepEqual(stepsOf(run.world), ONCE);
    },
    async 'the answer of the send is lost and the node does not show it'(t) {
      const run = await runStart(t, { before: lost(false) });
      held(run, {}, ONE_CREATE);
      isAskedOnce(run.world);
    },
    // The same Start asks nothing again, also when the node would show the CREATE. The readback is a later step of its own.
    async 'the answer of the send is lost although the node shows it'(t) {
      const run = await runStart(t, { before: lost(true) });
      held(run, {}, ONE_CREATE);
      isAskedOnce(run.world);
    },
    async 'the claim is refused while nothing is claimed'(t) {
      const run = await runStart(t, { before(world) { world.on(CLAIM, () => { throw coded('approval_write_conflict'); }); } });
      assertUnsent(run, 'approval_write_conflict');
      assert.deepEqual([stepsOf(run.world), run.saved.writeState], [{ ...ONCE, requests: 0 }, 'approved']);
    },
  });
});
