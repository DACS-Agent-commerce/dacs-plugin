// Continuing a purchase in further saved states: after a midnight on its payment page, with a full approval record, with Listing IDs of every
// shape, saved without an Agreement, with a saved stop, and for an address that left the list.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { openOf } from '../helpers/open-approvals.mjs';
import { createAnchoredTemplate, createPayWorld, openFromTemplate, settle, START } from '../helpers/pay-world.mjs';

const { idOf, leaveRoom } = await import('./approval-archive-child.mjs');
const { createPurchaseTools } = await import('../../src/buyer-adapter.mjs'), { plainRefusal } = await import('../../src/outcomes.mjs');
const DAY = 86_400_000, MIDNIGHT = Math.ceil(START / DAY) * DAY, OTHER_ADDRESS = '0x' + 'f'.repeat(64);

let template = null;
/** A recorded order without a payment, on files that another process made. */
const openAnchored = async (t, opts) => { const { world, anchored } = await openFromTemplate(t, await (template ??= createAnchoredTemplate(t)), opts); return { world, anchored, id: anchored.id }; };
const resume = (world, id) => settle(world.payDriver.resume({ purchaseId: id }));
const approvalsOf = (world, id) => world.journal.withLock(async owner => structuredClone(world.journal.approvalView(owner).approvals[id] ?? {}));
/** Everything saved about the money of a purchase, and everything that left the wallet. */
const money = async (world, id) => { const { record, ...saved } = await world.saved(id); return { ...saved, record, ledger: readFileSync(world.ledgerFile, 'utf8'), effects: world.effects() }; };
const NEVER = ['service.cancel', 'service.approve', 'service.prepareHandoff', 'service.nativePaymentLane', 'guard.closeBinding', 'guard.recordApproval2', 'guard.claimPreparedWrite', 'lane.releaseUnsentStart', 'lane.rolloverIfDue', 'page.prepare', 'wallet.request'];
const called = world => NEVER.filter(name => world.count(name));
async function restart(t, world, opts) { await world.close(); return createPayWorld(t, { home: world.home, startAt: START + 120_000, ...opts }); }
/** Pay until the payment was sent and its answer was lost. */
async function sent(t) {
  const { world, anchored, id } = await openAnchored(t), cut = () => { throw new Error('cut'); };
  for (const name of ['service.reportWalletResult', 'service.protocolRecheck']) world.on(name, cut);
  assert.equal((await world.pay(anchored)).value.outcome.class, 'unknown');
  for (const name of ['service.reportWalletResult', 'service.protocolRecheck']) world.on(name);
  return { world, id };
}

test('a purchase continued in the process that made it pays once when a midnight passes on its payment page, and is only read after that', async t => {
  const world = await createPayWorld(t, { startAt: MIDNIGHT - 120_000, answer(page, shown) { if (page.kind === 'pay-approval') shown.advance(180_000); return 'approve'; } });
  const { id } = await world.startAnchored(), dayOf = async () => Object.fromEntries((await world.saved(id)).debits.map(({ stage, day }) => [stage, day]));
  const [before, after] = [MIDNIGHT - 1, MIDNIGHT].map(ms => new Date(ms).toISOString().slice(0, 10));
  assert.deepEqual([await dayOf(), world.pages.map(({ kind }) => kind), world.node.broadcasts], [{ anchor: before, payment: before }, ['start', 'anchor'], 1]);
  const { code, value } = await resume(world, id);
  assert.deepEqual([code, value.status], [null, 'settled_verified']);
  assert.ok(world.clock.now() > MIDNIGHT);
  const counts = () => [world.pages.map(({ kind }) => kind), world.count('guard.recordApproval2'), world.count('service.nativePaymentLane'), world.node.broadcasts, world.effects().confirms];
  const once = counts(), moves = ((await world.journal.read()).moves ?? []).filter(({ key }) => JSON.parse(key)[0] === id);
  assert.deepEqual(once.slice(0, 4), [['start', 'anchor', 'pay-approval', 'payment'], 1, 1, 2], 'one question, one payment page, one payment');
  // Both amounts are still reserved when the question is answered, so both move to the new day.
  assert.deepEqual([moves.map(({ stage, state }) => [stage, state]).sort(), await dayOf()], [[['anchor', 'done'], ['payment', 'done']], { anchor: after, payment: after }], 'each amount moved once');
  const paid = await money(world, id);
  for (const repeat of [() => resume(world, id), () => world.buy()]) {
    assert.deepEqual([(await repeat()).value.purchaseId, counts()], [id, once]);
    assert.deepEqual(await money(world, id), paid);
  }
});

for (const [name, bound] of [['the approval section', 'section'], ['the whole journal', 'file']]) {
  test(`with ${name} full no new purchase starts, nothing was lost, and an open purchase is still paid and closed`, async t => {
    const { world, anchored, id } = await openAnchored(t), tools = createPurchaseTools(world.buyer), files = () => [world.journalFile, world.ledgerFile].map(file => readFileSync(file, 'utf8'));
    const ask = () => tools.buy(world.requestOf('another-listing', { new_purchase: true }));
    await world.journal.withLock(owner => leaveRoom(world.journal, owner, idOf(9999), { bound, short: 1 }));
    const full = files(), effects = world.effects(), text = plainRefusal('approval_record_full');
    assert.deepEqual(await ask(), { result: { code: 'approval_record_full', message: text }, isError: true });
    assert.match(text, / Nothing was prepared, approved or paid\. Nothing was lost\. /);
    assert.deepEqual([files(), world.effects(), world.count('service.prepare'), called(world)], [full, effects, 0, []]);
    assert.equal((await world.pay(anchored)).value.status, 'settled_verified');
    assert.deepEqual([(await world.saved(id)).entry.payment, openOf(await approvalsOf(world, id))], ['done', []]);
  });
}

for (const [listingId, named] of [['report~1', '"report~1"'], ['x'.repeat(128), 'of 128 characters'], ['.report', '".report"'], ['report..', '"report.."']]) {
  test(`unchanged long-lived listing ${named} survives delayed nonce, both approvals and cold resume`, async t => {
    const world = await createPayWorld(t);
    let late = 0;
    world.node.onCall = async ({ message }) => { if (message === 'getAddressNonce') { late++; await new Promise(resolve => setTimeout(resolve, 50)); } };
    const { code, value } = await world.buy(listingId), id = value.purchaseId, { terms, expiresAt } = world.readers.operation(id);
    assert.deepEqual([code, value.status, terms.listing.listingId, late > 0], [null, 'settled_verified', listingId, true]);
    assert.deepEqual(world.pages.map(({ kind }) => kind), ['start', 'anchor', 'pay-approval', 'payment']);
    const next = await restart(t, world), saved = await money(next, id), again = await resume(next, id);
    assert.deepEqual([again.code, again.value.purchaseId, again.value.status], [null, id, 'settled_verified']);
    const { terms: kept, expiresAt: end } = next.readers.operation(id);
    assert.deepEqual([kept, end], [terms, expiresAt], 'the saved terms and the saved end');
    assert.deepEqual([next.pages.length, next.count('host.getListing'), called(next), await money(next, id)], [0, 0, [], saved]);
  });
}

test('a purchase saved without an Agreement is only read, also when its payment was handed out', async t => {
  const { world, id } = await sent(t);
  world.db.prepare("UPDATE operations SET terms = json_remove(terms, '$.protocol.profile') WHERE id = ?").run(id);
  const next = await restart(t, world), before = await money(next, id);
  assert.equal(next.readers.operation(id).status, 'payment_handoff');
  const reads = ['reconciliation.recheckPayments', 'service.protocolRecheck', 'reconciliation.run'].map(name => next.count(name));
  assert.equal((await resume(next, id)).code, 'agreement_mode_required');
  assert.deepEqual([called(next), ['reconciliation.recheckPayments', 'service.protocolRecheck', 'reconciliation.run'].map(name => next.count(name))], [[], reads]);
  assert.equal((await next.buyer.status(id)).status, 'payment_handoff');
  assert.deepEqual(await money(next, id), before);
});

for (const status of ['superseded', 'payment_failed']) {
  test(`a stop saved for a payment that can still land after ${status} is still saved after a restart, and nothing is closed, freed, signed or sent`, async t => {
    const { world, id } = await sent(t);
    world.ops.transition(id, 'payment_handoff', status, { data: { reason: 'test' } });
    // The client refuses a call for this purchase during a stop, and saves that stop with it. A cancel is the call that it still takes then.
    world.stop('kill');
    assert.equal((await settle(world.rawService.cancel({ accountId: world.accountId, operationId: id }))).code, 'writes_stopped');
    world.stop(null);
    const stopOf = each => each.readers.operation(id).state.protocol.sellerSuspension, saved = stopOf(world), open = openOf(await approvalsOf(world, id));
    assert.equal(saved.cause, 'writes_stopped');
    const next = await restart(t, world), before = await money(next, id);
    assert.deepEqual([before.entry.payment, before.held], ['issued', ['anchor', 'payment']]);
    for (const turn of [1, 2]) {
      const { code, value } = await resume(next, id);
      assert.deepEqual([code, value.status, stopOf(next), called(next)], [null, status, saved, []], turn);
      assert.deepEqual([await money(next, id), openOf(await approvalsOf(next, id))], [before, open], turn);
    }
    assert.equal((await next.buy(undefined, { newPurchase: true })).code, 'purchase_wallet_blocked');
  });
}

test('a purchase whose payment was never claimed is refused after a restart when its address left the list', async t => {
  const { world, id } = await openAnchored(t), before = await money(world, id);
  world.allowed.payee = OTHER_ADDRESS;
  assert.deepEqual([(await resume(world, id)).code, world.pages.length, called(world)], ['purchase_payee_not_allowed', 0, []]);
  assert.deepEqual(await money(world, id), before);
});
