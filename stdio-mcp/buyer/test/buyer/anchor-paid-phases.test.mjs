// Phase guards during the anchor CREATE send: stop, expiry, closed approval, or lost reservation at sign, confirmTx, or broadcastTx.
import assert from 'node:assert/strict';
import test from 'node:test';
import { assertHeld, assertReleased, atDispatch, beforePhase, BOTH, NOTHING, runStart, sentOf } from '../helpers/start-checks.mjs';
import { HOUR } from '../helpers/start-world.mjs';

const PERMIT = 'bridgeWallet.authorizePaidWrite', CLAIM = 'guard.claimPreparedWrite', RECORD = 'guard.recordPreparedWrite', REFRESH = 'guard.refreshPreparedWrite', CHARGE = 'savedPurchases.saveCharge';
/** How often each step of the paid write ran. */
const stepsOf = ({ count }) => ({ pages: count('page.prepare') - 1, charges: count(CHARGE), records: count(RECORD), refreshes: count(REFRESH), permits: count(PERMIT), claims: count(CLAIM), requests: count('bridgeWallet.request') });
const NO_STEP = { pages: 0, charges: 0, records: 0, refreshes: 0, permits: 0, claims: 0, requests: 0 }, ONCE = { ...NO_STEP, pages: 1, charges: 1, records: 1, permits: 1, claims: 1, requests: 1 };

test('a stop, an expiry, a closed approval or a lost reservation at sign, confirm or broadcast sends no byte of that step or a later one', async t => {
  const ZERO = { priceOs: 0n, networkFeeOs: 0n, storageFeeOs: 0n }, ownerOf = world => world.argsOf('guard.beginStep').at(-1)[0];
  const CAUSES = {
    'a stop': world => { world.stop('kill'); },
    'an expiry': world => { world.advance(24 * HOUR); },
    'a closed approval': world => world.options.guard.closeBinding(ownerOf(world), { purchaseId: world.newest().id, approval: 1 }),
    'a lost reservation': world => { world.ledger.settle(world.ledger.keyedAll().find(({ stage }) => stage === 'anchor').key, 'TEST-lost', ZERO, { release: true }); },
  };
  const PHASES = { sign: NOTHING, confirmTx: { ...NOTHING, signatures: 1 }, broadcastTx: { ...NOTHING, signatures: 1, confirms: 1 } }, EARLIER = { confirmTx: 'sign', broadcastTx: 'confirmTx' };
  for (const [name, cause] of Object.entries(CAUSES)) for (const [phase, sent] of Object.entries(PHASES)) await t.test(`${name} at ${phase}`, async t => {
    let closing = null, isClosed = false;
    const isClose = name === 'a closed approval', run = await runStart(t, { before(world) {
      if (phase === 'sign') return atDispatch(world, () => cause(world));
      if (!isClose) return beforePhase(world, phase, () => cause(world));
      // Closing takes a save, so it begins in the check of the earlier phase and must be over when this phase is checked.
      let signs = 0;
      return world.on('guard.finalCheck', (run, { phase: now }) => {
        run();
        if (now === EARLIER[phase] && (now !== 'sign' || ++signs === 2)) closing = cause(world).then(() => { isClosed = true; });
        if (now === phase) assert.ok(isClosed, 'the approval was closed before this check');
        return now === phase ? run() : undefined;
      });
    } });
    await closing;
    assert.deepEqual([sentOf(run.effects), run.world.node.included], [sent, []]);
    assert.deepEqual(stepsOf(run.world), { ...ONCE, requests: phase === 'sign' ? 0 : 1 });
    const held = name === 'a lost reservation' ? ['payment'] : BOTH;
    // A claimed order record stays held during a stop, once its approval was closed, and while the journal and the ledger do not agree.
    if (phase === 'sign' && name === 'an expiry') return assertReleased(run, { status: 'expired', code: 'unavailable' });
    // A refusal before the confirm request comes back as the wallet's own answer, and the client ends the purchase if its time is not over.
    const writeState = phase === 'sign' || (isClose && phase === 'confirmTx') ? 'claimed' : 'issued';
    assertHeld(run, { held, writeState, isClosed: isClose, isRejected: phase === 'confirmTx' && name !== 'an expiry' });
  });
});
