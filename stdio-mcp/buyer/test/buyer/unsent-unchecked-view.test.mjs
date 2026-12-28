// What the saved status says about an ended purchase whose claimed order record is saved as never sent, by what is known of the wallet's own
// history: not checked yet, checked with nothing that holds the purchase, and held. The records are those of a real Start, read from its files.
import assert from 'node:assert/strict';
import test from 'node:test';
import { unknownDispatchText, unsentText } from '../helpers/start-answers.mjs';
import { coded, NOTHING, runStart, sentOf } from '../helpers/start-checks.mjs';
import { createStartWorld, HOUR, START } from '../helpers/start-world.mjs';
import { FAULTS, newHome, REAL, released, standing, stillHeld } from '../helpers/unsent-anchor.mjs';

// The world puts its doubles in place first, so the product is loaded after it.
const { createColdStatus } = await import('../../src/cold-status.mjs');
const { KEPT, ownStartTexts } = await import('../../src/outcomes.mjs');

const HELD = 'anchor-readback-unavailable', LATER = START + HOUR / 60;
const uncheckedText = id => unknownDispatchText(id) + ' ' + KEPT;
/** The saved status of a purchase while the lookup of its held step answers `held`. */
async function savedAnswer(world, id, held) {
  const keystorePath = world.journalFile.slice(0, -'.purchases.json'.length), answer = await createColdStatus({ keystorePath, chainRpcUrl: 'https://rpc.example.invalid/' }, () => held)(id);
  return { status: answer.status, verified: answer.verified, message: answer.message, own: ownStartTexts(answer) };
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

for (const [status, fault] of [['cancelled', FAULTS.connection], ['agreement_rejected', lateAtKey]]) {
  test(`the saved status of a purchase that ended as ${status} says that its order record is not known yet until the wallet history was checked`, async t => {
    const { world, id } = await runStart(t, { home: newHome(t), ...REAL, before: fault });
    assert.deepEqual(await standing(world, id), released(status));
    const answers = async () => Object.fromEntries(await Promise.all([['unchecked', undefined], ['clear', null], ['held', HELD]].map(async ([name, held]) => [name, await savedAnswer(world, id, held)])));
    const own = message => ({ status, verified: false, message, own: [message] });
    const expected = { unchecked: own(uncheckedText(id)), clear: own(unsentText(id) + ' ' + KEPT), held: own(uncheckedText(id)) };
    assert.deepEqual(await answers(), expected);
    // The files alone say the same once the purchase part is closed.
    await world.close();
    assert.deepEqual(await answers(), expected);
  });
}

test('an open unsent order needs a checked wallet history before its answer can promise that nothing was sent', async t => {
  const cannotEnd = () => { throw coded('store_unavailable'); }, home = newHome(t);
  const { world, id } = await runStart(t, { home, ...REAL, before(given) { FAULTS.signed(given); given.on('service.retireUnsentAgreementPlan', cannotEnd); } });
  await world.close();
  const again = await createStartWorld(t, { home, startAt: LATER, ...REAL, hooks: { 'service.retireUnsentAgreementPlan': cannotEnd } });
  const stands = { ...stillHeld({ status: 'cancelled', writeState: 'unsent', heldStep: HELD }), ends: 1 };
  assert.deepEqual(await standing(again, id), stands);
  for (const held of [undefined, null, again.reconciliation.heldStep(id)]) {
    const message = held === null ? unsentText(id) + ' ' + KEPT : uncheckedText(id);
    assert.deepEqual(await savedAnswer(again, id, held), { status: 'cancelled', verified: false, message, own: [message] });
  }
  // The saved state alone cannot establish which bytes the earlier wallet withheld.
  assert.equal((await again.buyer.resume({ purchaseId: id })).message, uncheckedText(id));
  assert.equal(again.reconciliation.unsentRequest(id), undefined);
  assert.deepEqual([await standing(again, id), sentOf(again.effects())], [stands, NOTHING]);
  await again.close();
});
