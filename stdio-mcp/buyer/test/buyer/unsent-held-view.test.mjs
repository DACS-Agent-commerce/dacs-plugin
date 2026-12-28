// What the answers say about an ended purchase whose claimed order record is saved as never sent: while nothing holds it, and while the wallet's
// own history has an answer to a request of that record. The journal, the ledger, the reconciliation and the adapter are the real ones.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { unknownDispatchText, unsentText } from '../helpers/start-answers.mjs';
import { NOTHING, runStart, sentOf } from '../helpers/start-checks.mjs';
import { createStartWorld, HOUR, START } from '../helpers/start-world.mjs';
import { FAULTS, fileRecords, newHome, REAL, released, standing } from '../helpers/unsent-anchor.mjs';

// The world puts its doubles in place first, so the product is loaded after it.
const { createColdStatus } = await import('../../src/cold-status.mjs');
const { KEPT } = await import('../../src/outcomes.mjs');

/** The messages of a repeat by its ID and of the status, which reads the same hold. */
async function messagesOf(world, purchaseId) {
  const keystorePath = world.journalFile.slice(0, -'.purchases.json'.length), status = createColdStatus({ keystorePath, chainRpcUrl: 'https://rpc.example.invalid/' }, world.reconciliation.heldStep);
  return [(await world.buyer.resume({ purchaseId })).message, (await status(purchaseId)).message];
}

/** The ten seconds of the wallet pass are over at the first check of the key, so the client closes the call of the key and nothing is signed. */
function lateAtKey(world) {
  let checks = 0;
  world.on('guard.finalCheck', (run, { phase }) => {
    const answer = run();
    if (phase === 'sign' && ++checks === 2) world.advance(10_001);
    return answer;
  });
}

const heldText = id => unknownDispatchText(id) + ' ' + KEPT;
for (const [status, fault] of [['cancelled', FAULTS.connection], ['agreement_rejected', lateAtKey]]) {
  test(`a purchase that ended as ${status} says that its order record was not sent, and no longer while the wallet history has an answer to its request`, async t => {
    // The journal keeps the bytes of the record only until it is closed, so they are read right after the claim.
    let claimed;
    const home = newHome(t), { world, id } = await runStart(t, { home, ...REAL, before(given) {
      fault(given);
      given.on('guard.claimPreparedWrite', async run => { const done = await run(); claimed = JSON.parse(readFileSync(given.journalFile, 'utf8')).useIntents; return done; });
    } }), closed = released(status), said = `${unsentText(id)} ${KEPT}`;
    assert.deepEqual([await standing(world, id), await messagesOf(world, id)], [closed, [said, said]]);
    await fileRecords({ ...world, saved: async purchaseId => ({ slots: claimed[purchaseId] }) }, id, ['p9:signed', 'p9:confirm-started', 'p9:confirm-acknowledged']);
    await world.close();
    const held = await createStartWorld(t, { home, startAt: START + HOUR / 60, ...REAL }), stands = { ...closed, heldStep: 'anchor-readback-unavailable' };
    assert.deepEqual([await standing(held, id), await messagesOf(held, id)], [stands, [heldText(id), heldText(id)]]);
    assert.deepEqual([await standing(held, id), sentOf(held.effects())], [stands, NOTHING]);
    await held.close();
  });
}
