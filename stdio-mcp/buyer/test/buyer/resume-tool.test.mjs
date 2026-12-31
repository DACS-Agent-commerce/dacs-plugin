// Continuing a purchase through the registered tools: `dacs_buy` with a purchase ID alone reaches the buyer's own `resume` over a real store,
// journal and ledger. In the process that made the purchase it can pay once. After a restart it holds or only reads.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createOpenTemplate } from '../helpers/open-approvals.mjs';
import { createAnchoredTemplate, createPayWorld, openFromTemplate, START } from '../helpers/pay-world.mjs';
import { connectTools, expectResult } from '../helpers/tool-client.mjs';

const { OperationError } = await import('@kynesyslabs/dacs-client');
const { APPROVAL_ASKED_HELD_TEXT, APPROVAL_TIME_HELD_TEXT } = await import('../../src/engine-pay.mjs');
const { endingTexts, KEPT, KEPT_AMOUNT_TEXT } = await import('../../src/outcomes.mjs');
const { sellerData } = await import('../../src/seller-output.mjs'), { createBuyerServer } = await import('../../src/server.mjs');
const MINUTE = 60_000, plain = value => JSON.parse(JSON.stringify(value)), cut = () => { throw new Error('cut'); };
const unreachable = () => { throw new OperationError('rpc_unavailable', 'rpc_unavailable'); };

let anchoredTemplate = null, openTemplate = null;
const getAnchored = t => anchoredTemplate ??= createAnchoredTemplate(t), getOpen = () => openTemplate ??= createOpenTemplate();

/** The registered tools over the buyer of `world`. `calls` has every call that reached the buyer, with its arguments. */
async function serve(t, world) {
  const calls = [], pass = name => (...args) => { calls.push([name, ...args]); return world.buyer[name](...args); };
  const call = await connectTools(t, createBuyerServer({
    buyer: { buy: pass('buy'), resume: pass('resume'), status: pass('status') }, directoryClient: { search: () => assert.fail('search') },
    getListing: () => assert.fail('getListing'), projectListing: () => assert.fail('projectListing'),
  }));
  return { calls, buy: args => call('dacs_buy', args), resume: purchaseId => call('dacs_buy', { purchaseId }), status: purchaseId => call('dacs_purchase_status', { purchaseId }) };
}
/** Everything saved about a purchase, and what this process did outside its files. */
async function standing(world, id) {
  const saved = { ...await world.saved(id) };
  delete saved.active;
  return { saved, journal: readFileSync(world.journalFile, 'utf8'), ledger: readFileSync(world.ledgerFile, 'utf8'), history: world.history(id), effects: world.effects() };
}
/** What asks, signs, sends, cancels or takes an amount. */
const ACTS = ['page.prepare', 'wallet.request', 'adapter.walletFor', 'service.approve', 'service.cancel', 'service.issueApprovalChallenge', 'service.prepareHandoff', 'service.nativePaymentLane', 'service.reportWalletResult',
  'guard.recordApproval2', 'guard.beginStep', 'guard.claimPreparedWrite', 'guard.closeBinding', 'lane.reserveForPurchase', 'lane.releaseUnsentStart', 'lane.bindReservedWrite', 'host.getListing'];
const actsOf = world => Object.fromEntries(ACTS.map(name => [name, world.count(name)])), NO_ACTS = Object.fromEntries(ACTS.map(name => [name, 0]));
const paidPages = world => world.pages.map(({ kind }) => kind).filter(kind => kind.startsWith('pay'));
/** The saved view of a paid purchase with the instructions of this server. */
const paidView = async (world, id) => {
  const view = plain(await world.buyer.status(id));
  return { ...view, labels: { ...view.labels, status: 'One node reports that your payment is on the network. That is not finality and no proof of delivery. Do not pay again. If nothing was delivered yet, call dacs_buy with this purchase ID to check again. If it stays that way, ask the seller and give them this purchase ID.' } };
};
/** The view of a held purchase: that of the status tool with the hold's own code and text. */
const heldView = async (world, id, code, message) => {
  const view = plain(await world.buyer.status(id));
  return { ...view, labels: { ...view.labels, status: 'Open the approval link to review the exact terms before you approve the payment. If the link is gone, call dacs_buy with this purchase ID to look it up. Do not buy again.' }, outcome: { class: 'unknown', code, retry: 'none', transportInvoked: null }, next: 'none', message };
};

test('in the process that made the purchase dacs_buy with its ID asks once and pays once', async t => {
  const world = await createPayWorld(t), { id } = await world.startAnchored(), { calls, buy, resume, status } = await serve(t, world), start = world.effects(), before = await standing(world, id);
  // Neither its status nor the same order again goes on with the purchase.
  assert.equal((await status(id)).structuredContent.purchaseId, id);
  assert.equal((await buy(world.requestOf())).structuredContent.purchaseId, id);
  assert.deepEqual([calls.map(([name]) => name), paidPages(world)], [['status', 'buy'], []]);
  assert.deepEqual(await standing(world, id), before);

  calls.length = 0;
  const looked = world.count('host.getListing'), answer = await resume(id), view = await paidView(world, id);
  assert.deepEqual([calls, world.count('host.getListing')], [[['resume', { purchaseId: id }]], looked]);
  expectResult(answer, view);
  assert.deepEqual([view.purchaseId, view.status, view.message, view.next], [id, 'settled_verified', null, 'none']);
  assert.deepEqual([paidPages(world), world.effects().broadcasts - start.broadcasts, (await world.saved(id)).entry.payment], [['pay-approval', 'payment'], 1, 'done']);

  const paid = await standing(world, id);
  for (const again of [await resume(id), await status(id), await buy(world.requestOf())]) expectResult(again, view);
  assert.deepEqual(calls.map(([name]) => name), ['resume', 'resume', 'status', 'buy']);
  assert.deepEqual(await standing(world, id), paid);
});

test('a no to the continued payment is shown with the text of a no to the first call', async t => {
  const answer = ({ kind }) => kind === 'pay-approval' ? 'deny' : 'approve';
  const first = await createPayWorld(t, { answer }), ended = (await (await serve(t, first)).buy(first.requestOf())).structuredContent;
  const world = await createPayWorld(t, { answer }), { id } = await world.startAnchored(), shown = await (await serve(t, world)).resume(id), { message, outcome } = shown.structuredContent;
  // Only the ID in the text differs.
  const textOf = view => JSON.stringify(view.message).replaceAll(view.purchaseId, 'ID');
  assert.deepEqual([textOf(shown.structuredContent), outcome], [textOf(ended), ended.outcome]);
  assert.ok(JSON.stringify(message).includes(`${endingTexts(id)[1]} The order fee counts toward the daily limit for the day it was reserved. The amount reserved for payment still counts toward the limit for the day it was reserved.`));
  assert.deepEqual([outcome.code, paidPages(world), JSON.parse(shown.content[0].text)], ['order_recorded_never_paid', ['pay-approval'], shown.structuredContent]);
});

test('a question that was asked already is not asked again, and both forms of the answer have its exact text while the client cannot end the purchase', async t => {
  const world = await createPayWorld(t), { id } = await world.startAnchored(), { calls, resume } = await serve(t, world);
  world.on('service.issueApprovalChallenge', unreachable);
  world.on('service.cancel', unreachable);
  await resume(id);
  world.on('service.issueApprovalChallenge');
  assert.deepEqual(paidPages(world), ['pay-approval']);
  const before = await standing(world, id), acts = actsOf(world), expected = await heldView(world, id, 'approval_write_spent', `${APPROVAL_ASKED_HELD_TEXT} ${KEPT}`);
  for (const turn of [1, 2]) {
    expectResult(await resume(id), expected);
    // Each call tries once more to end the purchase, and nothing else.
    assert.deepEqual([await standing(world, id), actsOf(world)], [before, { ...acts, 'service.cancel': acts['service.cancel'] + turn }], turn);
  }
  assert.deepEqual(calls, Array(3).fill(['resume', { purchaseId: id }]));
});

test('the text of a hold stands as it is only in an unknown view with the code of that hold, and any other text is shown as seller data', async t => {
  const id = `pur_${'a'.repeat(16)}`, texts = { unavailable: APPROVAL_TIME_HELD_TEXT, approval_write_spent: APPROVAL_ASKED_HELD_TEXT };
  let view;
  const answer = async () => view, call = await connectTools(t, createBuyerServer({ buyer: { buy: answer, resume: answer, status: answer }, directoryClient: {}, getListing: answer, projectListing: answer }));
  for (const [own, text] of Object.entries(texts)) for (const [outcomeClass, code, ending, isShown] of [
    ['unknown', own, '', true], ['unknown', own, ` ${KEPT}`, true], ['unknown', own, '!', false], ['progress', own, '', false],
    ...['purchase_reconciliation_incomplete', ...Object.keys(texts).filter(other => other !== own)].map(other => ['unknown', other, '', false]),
  ]) for (const tool of ['dacs_buy', 'dacs_purchase_status']) {
    view = { purchaseId: id, outcome: { class: outcomeClass, code, retry: 'none', transportInvoked: null }, status: 'awaiting_approval', message: text + ending };
    const { message } = (await call(tool, { purchaseId: id })).structuredContent;
    assert.deepEqual(message, isShown ? text + ending : sellerData(text + ending), `${tool} ${outcomeClass} ${code}${ending}`);
  }
});

test('after a restart an approved purchase is held with its exact text in both forms of the answer, and nothing is asked, signed, sent or cancelled', async t => {
  const { world: first, anchored } = await openFromTemplate(t, await getAnchored(t)), { id } = anchored;
  first.on('guard.recordApproval2', async run => { await run(); cut(); });
  await first.pay(anchored);
  const { approval2 } = await first.saved(id), issuedAt = Date.parse(JSON.parse(approval2.binding).challenge.issuedAt);
  assert.equal(approval2.closed, false);
  let world = first;
  // With the passing check of the order record the approval itself holds the purchase. Without it the order record does.
  for (const [allowAnchorHold, code, message] of [[true, 'unavailable', `${APPROVAL_TIME_HELD_TEXT} ${KEPT}`], [false, 'purchase_reconciliation_incomplete', KEPT]]) {
    await world.close();
    world = await createPayWorld(t, { home: first.home, startAt: issuedAt + MINUTE, allowAnchorHold });
    const { calls, resume, status } = await serve(t, world), before = await standing(world, id), expected = await heldView(world, id, code, message);
    for (const turn of [1, 2]) {
      expectResult(await resume(id), expected);
      assert.deepEqual([await standing(world, id), actsOf(world)], [before, NO_ACTS], `${code} ${turn}`);
    }
    assert.equal((await status(id)).structuredContent.purchaseId, id);
    assert.deepEqual(calls, [...Array(2).fill(['resume', { purchaseId: id }]), ['status', id]]);
    assert.deepEqual([await standing(world, id), actsOf(world), world.db.prepare('SELECT count(*) AS n FROM operations').get().n], [before, NO_ACTS, 1]);
  }
});

test('after a restart a payment that may be out is only read back, and closes only when the read finds it', async t => {
  const { world: first, anchored } = await openFromTemplate(t, await getOpen()), { id } = anchored;
  first.on('service.reportWalletResult', cut);
  first.on('service.protocolRecheck', cut);
  await first.pay(anchored);
  await first.close();
  const world = await createPayWorld(t, { home: first.home, startAt: START + 2 * MINUTE, allowAnchorHold: true }), { calls, resume } = await serve(t, world), before = await standing(world, id);
  world.on('service.protocolRecheck', unreachable);
  const unread = `The payment outcome is unknown. Call dacs_buy with this purchaseId alone to check the saved result. Do not pay again. ${KEPT_AMOUNT_TEXT}`;
  for (const turn of [1, 2]) {
    const answer = await resume(id), view = answer.structuredContent;
    expectResult(answer, view);
    assert.deepEqual([view.purchaseId, view.outcome.class, view.next, view.message, world.count('service.protocolRecheck')], [id, 'unknown', 'none', unread, turn]);
    assert.deepEqual([await standing(world, id), actsOf(world)], [before, NO_ACTS], turn);
  }
  world.on('service.protocolRecheck');
  const answer = await resume(id);
  expectResult(answer, await paidView(world, id));
  assert.deepEqual([answer.structuredContent.status, answer.structuredContent.message, (await world.saved(id)).entry.payment], ['settled_verified', null, 'done']);
  const { effects } = await standing(world, id);
  assert.deepEqual([effects.broadcasts, world.pages.length, calls], [before.effects.broadcasts, 0, Array(3).fill(['resume', { purchaseId: id }])]);
});

test('a wrong ID, a mixed form and a stop reach no saved purchase, and an unknown ID is read once', async t => {
  const { world, anchored: { id } } = await openFromTemplate(t, await getAnchored(t)), { calls, buy } = await serve(t, world), before = await standing(world, id), from = world.events.length;
  const listing = world.requestOf(), since = () => world.events.slice(from).map(({ name }) => name);
  for (const purchaseId of ['', 7, null, {}, [id], '550e8400-e29b-41d4-a716-446655440000', `bad_${id.slice(4)}`, id.toUpperCase(), `${id} `]) expectResult(await buy({ purchaseId }), { code: 'purchase_id_invalid' }, true);
  const mixed = { code: 'buy_input_invalid', message: 'The request has a field that this tool does not know. Nothing was signed or paid.', fields: [{ field: null, problem: 'extra' }] };
  for (const more of [{ listingId: listing.listingId }, { version: listing.version }, { seller: listing.seller }, listing, { new_purchase: false }, { new_purchase: true }, { newPurchase: false }, { newPurchase: true }, { extra: null }])
    expectResult(await buy({ purchaseId: id, ...more }), mixed, true);
  assert.deepEqual([calls, since()], [[], []]);

  const unknown = `pur_${'0'.repeat(16)}`;
  expectResult(await buy({ purchaseId: unknown }), { code: 'purchase_not_found' }, true);
  assert.deepEqual([calls, since()], [[['resume', { purchaseId: unknown }]], ['readers.operation']]);

  world.stop('plugin_held');
  for (const args of [{ purchaseId: id }, listing]) expectResult(await buy(args), { code: 'writes_stopped' }, true);
  assert.deepEqual([calls.map(([name]) => name), since()], [['resume', 'resume', 'buy'], ['readers.operation']]);
  assert.deepEqual(await standing(world, id), before);
});
