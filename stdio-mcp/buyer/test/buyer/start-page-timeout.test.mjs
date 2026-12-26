// Anchor page endings from client disconnect, closed page, or timeout at or before the purchase deadline.
import assert from 'node:assert/strict';
import test from 'node:test';
import { freeFrom } from '../helpers/start-answers.mjs';
import { assertHeld, assertUnsent, BOTH, coded, KEPT, NOTHING, runStart, sentOf } from '../helpers/start-checks.mjs';

const each = async (t, arms) => { for (const [name, arm] of Object.entries(arms)) await t.test(name, arm); };
const PAID = world => world.names('guard.recordPreparedWrite', 'guard.claimPreparedWrite', 'bridgeWallet');

test('an anchor page that ends because the client left, the page closed or it could not open changes nothing', async t => {
  const refusePage = world => { let pages = 0; world.on('page.prepare', run => { if (++pages === 2) throw coded('page_port_unavailable'); return run(); }); };
  for (const [name, options] of [['the client left', { onAnchor(_world, page) { page.handle.cancel(); return 'leave'; } }], ['the page closed', { onAnchor(world) { world.closePages(); return 'leave'; } }],
    ['the page could not open', { before: refusePage }]]) await t.test(name, async t => {
    const run = await runStart(t, options);
    assertHeld(run, { code: 'buyer_operation_refused', writeState: null });
    assert.deepEqual([run.view.outcome.class, run.operation.status, PAID(run.world), sentOf(run.effects)], ['unknown', 'agreement_pending', ['bridgeWallet.preparePaidWrite'], NOTHING]);
    assert.equal(run.view.message, `The page ended without an answer. The order record was not sent. Nothing was paid. Resuming this purchase is not available yet. ${freeFrom(run.operation.expiresAt)} ${KEPT}`);
  });
});

test('an anchor page that times out exactly at the purchase deadline ends the Start as expired and frees both stages in the same call', async t => {
  /** Open the page one minute before the purchase ends, and let time pass until `early` ms before that end. */
  const timeOut = (t, early, before = () => {}) => runStart(t, { before(world) {
    before(world);
    const left = () => Date.parse(world.newest().expiresAt) - world.clock.now();
    world.on('bridgeWallet.preparePaidWrite', run => { world.advance(left() - 60_000); return run(); });
    world.passUntil = ms => world.advance(left() - ms);
  }, onAnchor(world) { world.passUntil(early); return 'leave'; } });
  await each(t, {
    async 'at the deadline'(t) {
      const run = await timeOut(t, 0), { world, id } = run;
      assertUnsent(run, 'approval_expired', { status: 'expired' });
      assert.deepEqual([world.pages.at(-1).expiresAt, world.history(id).includes('expired')], [Date.parse(run.operation.expiresAt), true]);
    },
    async 'the cancel fails for another reason'(t) {
      const run = await timeOut(t, 0, world => world.on('service.cancel', async () => { throw coded('store_busy'); }));
      assert.deepEqual([run.world.count('guard.closeBinding'), run.world.count('lane.releaseUnsentStart'), run.saved.held, run.saved.approval1.closed === true], [0, 0, BOTH, false]);
    },
    async 'the cancel is refused over a purchase that goes on'(t) {
      const run = await runStart(t, { onAnchor: () => 'deny', before(world) { world.on('service.cancel', async () => { throw coded('invalid_state'); }); } });
      assert.deepEqual([run.operation.status, run.world.count('guard.closeBinding'), run.world.count('lane.releaseUnsentStart'), run.saved.held], ['agreement_pending', 0, 0, BOTH]);
      assert.equal(run.view.outcome.class, 'unknown');
    },
  });
  await t.test('a page that ends before the purchase does', async t => {
    // A page lives five minutes at most, and the purchase longer.
    const run = await runStart(t, { onAnchor(world) { world.advance(300_001); return 'leave'; } });
    assertUnsent(run, 'approval_expired');
  });
});
