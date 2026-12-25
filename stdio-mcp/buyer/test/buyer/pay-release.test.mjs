// A purchase whose payment is claimed, signed, sent or without an answer keeps both reserved amounts and its wallet through every release of
// a Start, in the same process, after a restart and from a second process. A Start whose order page was declined is freed by the same calls.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { unlinkSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { copyHome, tryEveryRelease } from '../helpers/pay-release.mjs';
import { createAnchoredTemplate, createPayWorld, HOUR, START } from '../helpers/pay-world.mjs';

const CHILD = fileURLToPath(new URL('../helpers/pay-release-child.mjs', import.meta.url)), BOTH = ['anchor', 'payment'];
const template = await createAnchoredTemplate(), { id } = template, bought = { purchaseId: id, priceOs: String(template.priceOs), deadlineAt: template.deadlineAt };
const paid = { id, priceOs: template.priceOs, deadlineAt: template.deadlineAt };

/** Run the child to its end, and resolve its signal and its last line. It is ended with the test. */
function runChild(t, given) {
  const child = spawn(process.execPath, [CHILD, JSON.stringify({ ...bought, startAt: START, ...given })], { env: { ...process.env, NODE_ENV: 'test', DACS_TEST_ACTIVATION_FIXTURE: 'testnet-tp1' }, stdio: ['ignore', 'pipe', 'pipe'], timeout: 120_000, killSignal: 'SIGTERM' });
  t.after(() => child.kill('SIGKILL'));
  let out = '', log = '';
  child.stdout.on('data', text => { out += text; });
  child.stderr.on('data', text => { log += text; });
  return new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (status, signal) => { const line = out.trim().split('\n').at(-1); resolve({ status, signal, answer: line ? JSON.parse(line) : null, log }); });
  });
}
const ledgerOf = world => world.ledger.keyedAll().filter(row => row.purchaseId === id);
/** Both amounts, the wallet and the claim of the payment as they were, with nothing signed or sent, and no release that says it freed one. */
async function assertKept(world, before, answers, when) {
  const { held, active, entry, slots } = await world.saved(id), { signatures, broadcasts } = world.effects();
  assert.deepEqual([held, active, entry.payment, slots['2:payment'].writeState, signatures, broadcasts], [BOTH, id, 'issued', 'issued', 0, 0], when);
  assert.deepEqual(ledgerOf(world), before, when);
  assert.deepEqual([answers.unsentStart.code, answers.claimedOrder.value], ['purchase_release_unproven', false], when);
  assert.equal(answers.cleanup.value?.diagnostics, undefined, when);
  assert.deepEqual([answers.repeat.code, answers.repeat.value?.purchaseId], [null, id], when);
  for (const name of ['another', 'elsewhere']) assert.deepEqual([answers[name].code, answers[name].details?.blockingPurchaseId], ['purchase_wallet_blocked', id], `${when}, ${name}`);
}

for (const [cut, name] of [['claimed', 'claimed and not signed'], ['signed', 'signed and not sent'], ['unanswered', 'sent without an answer'], ['sent', 'sent and not reported']]) {
  test(`a payment that is ${name} keeps both amounts and the wallet after a restart and from a second process`, async t => {
    const home = copyHome(t, template.dir), killed = await runChild(t, { home, cut });
    assert.equal(killed.signal, 'SIGKILL', JSON.stringify(killed.answer) + killed.log);
    unlinkSync(join(home, 'wallet.purchase-lock'));

    // The saved time of the purchase is over for the second process.
    const second = await runChild(t, { home, startAt: START + HOUR });
    assert.equal(second.answer?.code, null, JSON.stringify(second.answer) + second.log);
    const { answers, ...left } = second.answer, blocked = { code: 'purchase_wallet_blocked', blockingPurchaseId: id };
    assert.deepEqual(left, { code: null, held: BOTH, active: id, payment: 'issued', signatures: 0, broadcasts: 0 });
    assert.deepEqual([answers.unsentStart.code, answers.another, answers.elsewhere], ['purchase_release_unproven', blocked, blocked]);

    const world = await createPayWorld(t, { home, startAt: START + 60_000, allowAnchorHold: true }), before = ledgerOf(world);
    assert.deepEqual(before.map(({ stage, released }) => [stage, released]).sort(), [['anchor', false], ['payment', false]]);
    await assertKept(world, before, await tryEveryRelease(world, id), 'before the saved time is over');
    world.advance(HOUR);
    await assertKept(world, before, await tryEveryRelease(world, id), 'after the saved time is over');
    if (cut !== 'claimed') return;
    // Here the client can still end its purchase. The claim in the journal stands, so the amounts do too.
    await world.service.cancel({ accountId: world.accountId, operationId: id });
    assert.equal(world.readers.operation(id).status, 'cancelled');
    await assertKept(world, before, await tryEveryRelease(world, id), 'after the client ended the purchase');
  });
}

test('while one process pays, a second one opens nothing, and the payment is signed and sent once', async t => {
  const home = copyHome(t, template.dir), world = await createPayWorld(t, { home, allowAnchorHold: true }), before = ledgerOf(world), seen = [];
  const fromSecond = async when => {
    const { answer, log } = await runChild(t, { home, startAt: START + HOUR });
    assert.equal(answer?.code, 'journal_locked', JSON.stringify(answer) + log);
    assert.deepEqual(ledgerOf(world), before, when);
    seen.push(when);
  };
  world.on('guard.claimPreparedWrite', async (run, _owner, { kind }) => { const claimed = await run(); if (kind === 'payment') await fromSecond('claimed'); return claimed; });
  world.on('service.reportWalletResult', async run => { await fromSecond('sent'); return run(); });
  const { code, value, message } = await world.pay(paid);
  assert.deepEqual([code, value?.status, seen], [null, 'settled_verified', ['claimed', 'sent']], message);
  const { signatures, broadcasts } = world.effects();
  assert.deepEqual([signatures, broadcasts], [1, 1]);
  // The price stays charged for the day. Only the chain's answer about the payment settled its amount.
  const { settlements, parts } = ledgerOf(world).find(({ stage }) => stage === 'payment');
  assert.deepEqual([settlements.length, settlements[0].retained.priceOs], [1, parts.priceOs]);
  const spent = world.ledger.spentToday();
  world.advance(HOUR);
  await tryEveryRelease(world, id);
  assert.ok(world.ledger.spentToday() >= spent);
  assert.deepEqual(ledgerOf(world).find(({ stage }) => stage === 'payment').settlements, settlements);
});

test('the same calls free both amounts of a Start whose order page was declined, once, and the wallet can buy again', async t => {
  const world = await createPayWorld(t, { answer: ({ kind }) => kind === 'anchor' ? 'deny' : 'approve' });
  world.on('lane.releaseUnsentStart', () => { throw Object.assign(new Error('store_busy'), { code: 'store_busy' }); });
  const { code, value, message } = await world.buy(), { purchaseId } = value ?? {};
  assert.deepEqual([code, value?.status], [null, 'cancelled'], message);
  world.on('lane.releaseUnsentStart', null);
  assert.deepEqual((await world.saved(purchaseId)).held, BOTH);
  world.advance(HOUR);
  const answers = await tryEveryRelease(world, purchaseId), rows = world.ledger.keyedAll().filter(row => row.purchaseId === purchaseId);
  assert.deepEqual([(await world.saved(purchaseId)).held, rows.map(({ settlements }) => settlements.length)], [[], [1, 1]]);
  assert.deepEqual([answers.cleanup.value?.diagnostics?.reservation, answers.another.code, answers.elsewhere.code], ['released', null, null]);
  const { signatures, broadcasts } = world.effects();
  assert.deepEqual([signatures, broadcasts], [0, 0]);
});
