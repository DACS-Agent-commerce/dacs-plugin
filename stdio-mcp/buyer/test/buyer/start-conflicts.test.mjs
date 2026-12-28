// Compare the text returned at each signature with the saved exchange, and the included CREATE with its readback.
import assert from 'node:assert/strict';
import test from 'node:test';
import { CLAIMED_TEXT, unsentText } from '../helpers/start-answers.mjs';
import { assertHeld, assertUnsent, BOTH, NOTHING, ONE_CREATE, runStart, sentOf } from '../helpers/start-checks.mjs';
import { createStartWorld } from '../helpers/start-world.mjs';

const ended = 'This purchase could not go on and has ended. Its order record was not sent to the network. Nothing was paid.';
const waits = CLAIMED_TEXT.replace('The reserved amount', 'If its dacs_buy call is still running, wait for it. If the purchase is still open after that, restart this server and call dacs_buy with its purchase ID. If the answer stays unknown, the wallet stays blocked. The reserved amount');

function assertNoPayment(world, view) {
  assert.deepEqual([view.next, view.approvals[2], world.count('guard.recordApproval2')], ['none', 'none', 0]);
  assert.equal(world.newest().state.protocol.nativePaymentLaneIssued === true, false);
}

async function reopen(t, { world, id, saved }, code, text) {
  await world.close();
  const next = await createStartWorld(t, { home: world.home, startAt: world.clock.now() });
  const { value, message } = await next.buy();
  assert.deepEqual([value?.purchaseId, value?.outcome.code, value?.message], [id, code, text], message);
  assertNoPayment(next, value);
  const effects = next.effects(), after = await next.saved(id);
  assert.deepEqual([effects.pages, effects.messages, effects.sellerRequests, sentOf(effects)], [0, 0, 0, NOTHING]);
  assert.deepEqual([next.count('lane.reserveForPurchase'), next.count('lane.releaseUnsentStart')], [0, 0]);
  assert.deepEqual([after.debits, after.writeState, after.entry, after.record], [saved.debits, saved.writeState, null, null]);
}

for (const [kind, method, signed, change] of [
  ['delegation', 'agreementIdentity', 1, answer => { answer.delegation.message += ' '; }],
  ['identity presentation', 'agreementDelegation', 2, answer => { answer.message += ' '; }],
  ['Agreement signature', 'agreementPlan', 3, answer => { answer.request.agreementMessage += ' '; }],
]) test(`Start ends before signing a different ${kind} text and reopens the unpaid purchase`, async t => {
  let changed = 0;
  const run = await runStart(t, { before(world) {
    world.on(`service.${method}`, async request => {
      const answer = structuredClone(await request());
      assert.deepEqual(world.ledger.keyedAll().filter(row => !row.released).map(row => row.stage).sort(), BOTH);
      change(answer);
      changed++;
      return answer;
    });
  } });
  const { world, view, effects, id, saved } = run;
  assert.deepEqual([changed, effects.messages, world.pages.map(page => page.kind)], [1, signed, ['start']]);
  assertUnsent(run, 'approval_prompt_mismatch', { attempted: false });
  assert.equal(view.message, ended);
  assertNoPayment(world, view);
  assert.deepEqual([saved.writeState, world.ledger.spentToday(), world.history(id).includes('protocol_wallet_anchor_intent')], [null, 0n, false]);
  await reopen(t, run, kind === 'Agreement signature' ? 'ended_record_unknown' : 'cancelled_unpaid',
    kind === 'Agreement signature' ? unsentText(id) : `Purchase ${id} was cancelled before its order was recorded. Nothing was paid.`);
});

test('Start keeps both amounts for an included CREATE with a different anchor address across restart', async t => {
  let reads = 0, reserved;
  const run = await runStart(t, { before(world) {
    world.node.changeRead = (name, answer) => {
      if (name !== 'program' || !answer?.success) return;
      reads++;
      reserved = world.ledger.spentToday();
      return { ...answer, storageAddress: 'stor-' + 'e'.repeat(40) };
    };
  } });
  const { world, view, effects } = run;
  assert.ok(reads > 0 && reserved > 0n);
  assertHeld(run, { code: 'purchase_in_progress' });
  assert.deepEqual([view.outcome.class, view.message], ['unknown', waits]);
  assertNoPayment(world, view);
  assert.deepEqual([world.pages.map(page => page.kind), effects.messages, sentOf(effects)], [['start', 'anchor'], 4, ONE_CREATE]);
  assert.deepEqual([world.node.included.length, world.ledger.spentToday()], [1, reserved]);
  await reopen(t, run, 'purchase_in_progress', waits);
});
