// A wallet report that meets a running check of the same payment, over the installed purchase client, the shipped gate and the
// portal's report route. The seller and the node are the scripted ones of helpers/seller-composition-world.mjs.
import { START, gateway, iso, sellerComposition } from './helpers/seller-composition-world.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

/** Ends the order's link now. The clock moves by a moment only, so the claim of a running check stands. */
function endLink(world, order) {
  world.db.prepare('UPDATE operations SET handoff_expires_at = ? WHERE id = ?').run(iso(START + 1), order.id);
  world.clock = START + 2;
}
const OTHER = 'c'.repeat(64);
// Shorter than the time a report waits for a check, so an answer within it did not wait for the check to end.
const SOON = 3_000;
const soon = (work) => Promise.race([work, sleep(SOON, 'still waiting', { ref: false })]);

/** A paid order, and a check of it that holds the claim until `release`; the check then ends before it reaches the client. */
async function runningCheck(t, state = 'pending') {
  // Released before the world closes, which waits for the open requests.
  const gate = gateway();
  t.after(() => gate.release());
  const world = await sellerComposition(t), order = await world.order(await world.buyer());
  await world.handedOff(order);
  const hash = await world.pay(order, state);
  world.forget();
  world.atEntry = async ({ action }) => {
    if (action !== 'protocolRecheck') return;
    await gate.take();
    throw new Error('TEST-check-over');
  };
  const check = world.facade.protocolRecheck(order.args).catch((error) => error);
  await gate.reached;
  const over = async () => { gate.release(); await check; };
  const saved = () => world.coordinates.get(order.id).reportedTxHash;
  const asked = () => world.entries.filter(({ action }) => action === 'reportWalletResult').length;
  return { world, order, hash, over, saved, asked };
}

test('the tests run over the purchase client that the lockfile names', () => {
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.resolve('@kynesyslabs/dacs-client')), 'utf8'));
  assert.equal(version, '0.1.0-alpha.4');
});

test('a stop that begins while a report waits ends the wait, and the report is kept for later', async (t) => {
  const { world, order, hash, saved, asked } = await runningCheck(t);
  const report = world.post(order, 'report', { txHash: hash });
  await sleep(300);
  world.stop = true;
  const answer = await soon(report);
  assert.notEqual(answer, 'still waiting');
  assert.deepEqual([answer.status, answer.body.verification, answer.body.walletReports?.map(({ txHash }) => txHash)], [200, null, [hash]]);
  assert.deepEqual([asked(), saved(), world.sends], [0, null, []], 'the client is not asked and the seller is told nothing');
});

test('a purchase that ends while a report waits is answered as it is then', async (t) => {
  const { world, order, hash, saved, asked } = await runningCheck(t);
  const report = world.post(order, 'report', { txHash: hash });
  await sleep(300);
  world.save(order, {}, { status: 'payment_failed' });
  const answer = await soon(report);
  assert.notEqual(answer, 'still waiting');
  assert.deepEqual([answer.status, answer.body.error], [409, 'invalid_state']);
  assert.deepEqual([asked(), saved(), world.sends], [1, null, []]);
});

test('a purchase that the seller refused for good while a report waits asks the seller nothing more', async (t) => {
  const { world, order, hash, over, asked } = await runningCheck(t, 'included');
  const report = world.facade.reportWalletResult({ ...order.args, txHash: hash }).then(() => 'taken', ({ code }) => code);
  await sleep(300);
  world.save(order, { nativeEvidence: { sellerStatus: 'rejected' } }, { status: 'settled_verified' });
  await over();
  assert.equal(await report, 'invalid_report');
  assert.deepEqual([asked(), world.sends], [0, []]);
});

test('a link that ends while a report waits lets the client save the hash, and no seller is asked', async (t) => {
  const { world, order, hash, saved, asked } = await runningCheck(t);
  const report = world.facade.reportWalletResult({ ...order.args, txHash: hash });
  await sleep(300);
  endLink(world, order);
  const answer = await soon(report);
  assert.notEqual(answer, 'still waiting');
  assert.equal(answer.operation.status, 'broadcast_reported');
  assert.deepEqual([asked(), saved(), world.sends], [1, hash, []]);
});

test('a report on a settled purchase that meets a running check is never answered as taken without the client', async (t) => {
  const { world, order, hash, over, asked } = await runningCheck(t, 'included');
  assert.equal(world.coordinates.reportHash(order.id, hash), true);
  world.save(order, {}, { status: 'settled_verified' });
  const report = world.facade.reportWalletResult({ ...order.args, txHash: OTHER }).then(() => 'taken', ({ code }) => code);
  await sleep(300);
  assert.equal(asked(), 0, 'it waits for the check');
  await over();
  assert.equal(await report, 'hash_conflict');
  assert.equal(asked(), 1);
});

// Past the link's end a report has no claim. The check below is held inside the client, between its read of the chain and its decision.
async function lateCheck(t, state) {
  const gate = gateway();
  t.after(() => gate.release());
  const world = await sellerComposition(t), order = await world.order(await world.buyer());
  await world.handedOff(order);
  const hash = await world.pay(order, state), { chain } = world.sessionOf(order.buyer).options, { observePurchaseTransfer } = chain;
  endLink(world, order);
  world.forget();
  let held = false;
  chain.observePurchaseTransfer = async (...args) => {
    const first = !held;
    held = true;
    const seen = await observePurchaseTransfer(...args);
    if (first) await gate.take();
    return seen;
  };
  const check = world.facade.protocolRecheck(order.args).then((answer) => answer.operation.status, ({ code }) => code);
  await Promise.race([gate.reached, check.then((ended) => assert.fail(`the check ended before its chain read: ${ended}`))]);
  const events = (type) => world.ops.history(order.id).filter((event) => event.type === type).length;
  return { world, order, hash, events, checked: () => { gate.release(); return check; } };
}

test('after the link\'s end a report beside a running check settles the payment once and asks no seller', async (t) => {
  const { world, order, hash, events, checked } = await lateCheck(t, 'included');
  const report = await world.facade.reportWalletResult({ ...order.args, txHash: hash });
  assert.deepEqual([report.operation.status, report.verification.outcome, world.sends], ['settled_verified', 'verified', []]);
  const paid = world.coordinates.get(order.id);
  assert.equal(paid.reportedTxHash, hash);
  assert.equal(await checked(), 'settled_verified');
  assert.deepEqual([events('settled_verified'), world.coordinates.get(order.id)], [1, paid], 'the check that was running changes nothing of it');
  assert.ok(world.sends.length <= 1, 'the check alone may tell the seller, once');
  assert.deepEqual(world.forbidden, []);
});

test('after the link\'s end no report replaces the payment that a running check reads, and an error is saved', async (t) => {
  const { world, order, hash, events, checked } = await lateCheck(t, 'pending');
  assert.equal(world.coordinates.get(order.id).reportedTxHash, hash, 'the check found the hash in the wallet\'s record');
  await assert.rejects(world.facade.reportWalletResult({ ...order.args, txHash: OTHER }), { code: 'hash_conflict' });
  await world.facade.reportWalletResult({ ...order.args, walletError: 'TEST-wallet-closed' });
  assert.deepEqual([events('wallet_error'), world.coordinates.get(order.id).reportedTxHash, world.sends], [1, hash, []]);
  assert.equal(await checked(), 'broadcast_reported');
  assert.deepEqual([world.coordinates.get(order.id).reportedTxHash, world.sends, world.forbidden], [hash, [], []]);
});
