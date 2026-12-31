import assert from 'node:assert/strict';
import test from 'node:test';
import { contentHash } from '@kynesyslabs/dacs/canonical';
import { OperationError } from '@kynesyslabs/dacs-client';
import { projectBuyerListing } from '../../src/listing.mjs';
import { protocolSupport } from '../../src/protocol-contract.mjs';
import { endingTexts, FEE_CHANGED_OPEN_TEXT, FEE_CHANGED_TEXT, KEPT_AMOUNT_TEXT, plainRefusal, UNSIGNED_PAYMENT_TEXT } from '../../src/outcomes.mjs';
import { walletBlockedText } from '../../src/purchase-gates.mjs';
import { sellerData } from '../../src/seller-output.mjs';
import { createBuyerServer } from '../../src/server.mjs';
import { LISTING } from '../helpers/admitted-inputs.mjs';
import { createListingVerifierDouble, supportedListing } from '../helpers/listing-verifier.mjs';
import { openFiles, PAGE, refusal, runRole, SEAM } from '../helpers/server-runs.mjs';
import { connectTools, expectResult, expectSharedRegistration, watchRegistrations } from '../helpers/tool-client.mjs';

const request = { listingId: 'fixture-report', version: 1, seller: 'did:demos:agent:' + 'a'.repeat(64) };
const closed = { code: 'buyer_operation_refused' }, mismatch = { code: 'listing_mismatch' };
const projectedListing = obj => ({
  ...obj,
  evidenceMode: sellerData(obj.evidenceMode), verified: sellerData(obj.verified), purchaseProfileSupported: sellerData(obj.purchaseProfileSupported),
  coordinates: sellerData(obj.coordinates), contentHash: sellerData(obj.contentHash), listing: { title: sellerData(obj.listing.title) }, price: sellerData(obj.price),
});
// What the reader gives for a Listing that may be bought. Its coordinates are for display and differ from the request on purpose.
const raw = Object.freeze({ evidenceMode: 'public-directory-read', verified: true, purchasable: true, purchaseProfileSupported: true,
  fundedPurchaseAvailable: false, coordinates: { ...request, listingId: 'display-only', logicalAddress: 'dacs1:display-only' }, contentHash: contentHash(supportedListing(request)),
  listing: { title: 'Fixture report' }, price: { kind: 'fixed', amount: '2.5', currency: 'DEM', amountOs: '2500000000' },
  directoryCause: 'directory_http_status', directoryStatus: 503, checks: [{ check: 'directory_summary', decision: 'pass' }] });

/** A real server whose Listing display is bound to the real projector. `events` holds every call that reaches a dependency. */
async function connect(t, { read = () => raw, change = verdict => verdict, activation = 'testnet-tp1', mode = 'keystore', coordinateCheck, project } = {}) {
  const events = [], effect = name => () => { events.push([name]); throw Error(name); };
  const double = createListingVerifierDouble({ listing: supportedListing(request), payee: '0x' + 'a'.repeat(64), coordinateCheck });
  const verifier = { async verify(asked) { events.push(['verify', asked]); return change(await double.verify(asked)); } };
  async function projectListing(result, asked) {
    events.push(['project', result, asked]);
    return project ? project(result) : projectBuyerListing(result, { request: asked, verifier, activation, mode });
  }
  const server = createBuyerServer({ buyer: { buy: effect('buy'), resume: effect('resume'), status: effect('status') }, terminal: { acquire: effect('terminal') },
    directoryClient: { async search(args) { events.push(['search', args]); return { listings: [] }; } },
    async getListing(asked) { events.push(['read', asked]); return read(); }, projectListing });
  return { events, call: await connectTools(t, server) };
}
/** Everything one display of a Listing for sale may do, in order: one read, one projection of that very result, one fresh check. */
function expectOneDisplay(events, result = raw) {
  assert.deepEqual(events, [['read', request], ['project', result, request], ['verify', { ...request, fresh: true }]]);
  assert.equal(events[1][1], result);
}

test('registered Listing projects the fresh reader result with the configured verifier and availability', async t => {
  assert.deepEqual(protocolSupport(supportedListing(request)), { supported: true, reasons: [] });
  const registrations = watchRegistrations(t), sold = await connect(t);
  expectSharedRegistration(registrations);
  expectResult(await sold.call('dacs_get_listing', request), projectedListing({ ...raw, purchasable: true, fundedPurchaseAvailable: true }));
  expectOneDisplay(sold.events);

  // With everything else in order, the named check and each verified coordinate still has to be right.
  const faults = [{ coordinateCheck: 'missing' }, { coordinateCheck: 'failed' },
    ...[body => { body.listingId = 'other-report'; }, body => { body.listingVersion = 2; }, body => { body.seller.identity.presentedBy = request.seller.replace(/a$/, 'b'); }]
      .map(edit => ({ change(verdict) { edit(verdict.listing); return verdict; } })),
    { change: verdict => ({ ...verdict, transactable: false, listing: undefined }) }];
  for (const fault of faults) {
    const { events, call } = await connect(t, fault);
    expectResult(await call('dacs_get_listing', request), mismatch, true);
    expectOneDisplay(events);
  }

  const unavailable = projectedListing({ ...raw, purchasable: false, fundedPurchaseAvailable: false, purchaseReason: 'funded_purchase_unavailable' });
  for (const setting of [{ activation: 'held' }, { activation: null }, { mode: null }, { mode: 'keystore-purchase-only' }, { mode: 'simulated-fixture' }]) {
    const { events, call } = await connect(t, setting);
    expectResult(await call('dacs_get_listing', request), unavailable);
    expectOneDisplay(events);
  }
});

test('a refused Listing keeps its reason and is never checked again, and no failure falls back to the reader result', async t => {
  const refused = { ...raw, verified: false, purchasable: false, reason: 'listing_revoked', purchaseReason: 'listing_not_verified' };
  const unsupported = { ...raw, purchasable: false, purchaseReason: 'purchase_unsupported_deadline' };
  for (const result of [refused, unsupported]) {
    const { events, call } = await connect(t, { read: () => result });
    expectResult(await call('dacs_get_listing', request), projectedListing(result));
    assert.deepEqual(events.map(([name]) => name), ['read', 'project']);
  }

  const reader = await connect(t, { read() { throw Error('private reader text'); } });
  expectResult(await reader.call('dacs_get_listing', request), closed, true);
  assert.deepEqual(reader.events, [['read', request]]);
  for (const project of [() => { throw Error('private projector text'); }, async () => { throw new OperationError('private_code', 'private'); }]) {
    const { events, call } = await connect(t, { project });
    expectResult(await call('dacs_get_listing', request), closed, true);
    assert.deepEqual(events.map(([name]) => name), ['read', 'project']);
  }

  const other = await connect(t);
  expectResult(await other.call('dacs_search', { query: 'report' }), { listings: [] });
  assert.deepEqual(other.events.map(([name]) => name), ['search']);
  for (const args of [{}, { ...request, version: undefined }, { ...request, seller: undefined }, { ...request, extra: 1 }]) {
    expectResult(await other.call('dacs_get_listing', args), closed, true);
  }
  assert.equal(other.events.length, 1, 'an incomplete call reaches neither the reader nor the projector');
});

test('a server without a Listing projector is refused before any tool is registered', t => {
  const registrations = watchRegistrations(t), getListing = t.mock.fn(), search = t.mock.fn();
  for (const projectListing of [undefined, null, {}, 'projectListing', true]) {
    assert.throws(() => createBuyerServer({ buyer: {}, directoryClient: { search }, getListing, projectListing }),
      error => error instanceof OperationError && error.code === 'buyer_operation_refused' && error.message === 'buyer_operation_refused');
  }
  assert.deepEqual([registrations, getListing.mock.callCount(), search.mock.callCount()], [[], 0, 0]);
});

// The registered purchase tools. Each case below runs the real server, buyer, store, journal, page and terminal lease in child processes with
// a test activation, and calls the tools through an MCP client. A child ends with an error when anything could sign, send or reach a seller.
const NONE = 'pur_' + '0'.repeat(16), names = rows => rows.map(([name]) => name);
/** What one new purchase touches up to its first page. */
const CREATED = { listing: 1, byKey: 1, verifier: 2, fee: 3, operations: 1, prompts: 1, cards: 1, terminals: 1 };
const FLAGS = [undefined, { new_purchase: false }, { new_purchase: true }];

test('registered buy and status use the adapter boundary and only the adapter writes the approval link', async t => {
  for (const flag of FLAGS) {
    const { bought, replies, known, unknown, id, order, given, events, operations, elicited, effects } = await runRole(t, 'flow', { flag }), newPurchase = flag?.new_purchase ?? false;
    const { byKey, ...created } = CREATED;
    assert.deepEqual(bought, { answer: SEAM, touched: newPurchase ? created : { byKey, ...created }, reads: bought.reads });
    // One request object with a boolean, and one plain ID: no second argument and nothing else in the request.
    assert.deepEqual(given, [['buy', { ...LISTING, newPurchase }], ['status', id], ['status', NONE]]);
    // The Listing is read once for the request and checked, and the client checks it again when it prepares the purchase.
    assert.deepEqual(names(order), ['read', 'verify', 'verify']);
    assert.deepEqual([order[0][1], order[1][1]], [LISTING, { ...LISTING, fresh: true }]);
    assert.deepEqual([events, replies, operations, elicited, effects], [PAGE, [200], 1, 0, 0]);
    const { answer: view, ...read } = known;
    assert.deepEqual(Object.keys(view).sort(), ['approvals', 'isError', 'labels', 'message', 'next', 'outcome', 'purchaseId', 'stage', 'status']);
    assert.deepEqual([view.purchaseId, view.status, view.outcome, view.isError], [id, 'agreement_pending', { class: 'progress', code: 'purchase_in_progress', retry: 'none', transportInvoked: false }, false]);
    assert.deepEqual([read, unknown], [{ touched: {}, reads: 1 }, { answer: refusal('purchase_not_found'), touched: {}, reads: 1 }]);
  }

  // The coordinate check of the verified Listing is the only thing wrong here.
  for (const coordinateCheck of ['missing', 'failed']) {
    const { fixture, run } = await openFiles(t), { bought, order, events, operations, effects } = await run('flow', { fixtureFaults: { coordinateCheck } });
    assert.deepEqual([bought, names(order), events, operations, effects], [{ answer: refusal('listing_mismatch', { message: plainRefusal('listing_mismatch') }), touched: { listing: 1, byKey: 1, verifier: 1 }, reads: 0 }, ['read', 'verify'], [], 0, 0]);
    assert.equal((await fixture.inspect()).operations, 0);
  }
});

test('a malformed purchase id is refused with zero reads, and a valid unknown id answers purchase_not_found after one read and creates nothing', async t => {
  const status = 'dacs_purchase_status', closed = [{}, null, { purchaseId: '' }, { purchaseId: 7 }, { purchaseId: { id: NONE } }, { purchaseId: NONE, request: 'x' }], malformed = ['../x', 'purchase-one', NONE + ' ', NONE.toUpperCase()];
  for (const isStarted of [false, true]) {
    const { rows, operations, effects } = await runRole(t, 'calls', { isStarted, calls: [...closed.map(args => [status, args]), ...malformed.map(purchaseId => [status, { purchaseId }]), [status, { purchaseId: NONE }]] });
    const unread = code => ({ answer: refusal(code), touched: {}, reads: 0 });
    assert.deepEqual(rows, [...closed.map(() => unread('buyer_operation_refused')), ...malformed.map(() => unread('purchase_id_invalid')), { ...unread('purchase_not_found'), reads: 1 }]);
    assert.deepEqual([operations, effects], [isStarted ? 1 : 0, 0]);
  }
});

test('a wrong, missing or unknown field in a buy request is refused by name with zero page cards, client calls and wallet calls', async t => {
  const secret = 'private_token', { seller, ...unsigned } = LISTING, known = { ...LISTING, new_purchase: true }, none = [['listingId', 'missing'], ['version', 'missing'], ['seller', 'missing']];
  const cases = [
    ...['true', 1, null].map(value => [{ ...LISTING, new_purchase: value }, [['new_purchase', 'wrong']]]),
    [unsigned, [['seller', 'missing']]], [{ ...LISTING, seller: seller + '?foo=bar' }, [['seller', 'wrong']]], [{ ...LISTING, version: '1' }, [['version', 'wrong']]], [{ ...LISTING, version: 0 }, [['version', 'wrong']]],
    ...['.', '..', 7, secret + ' x'].map(listingId => [{ ...LISTING, listingId }, [['listingId', 'wrong']]]),
    [{ ...known, [secret]: secret }, [[null, 'extra']]], [{ ...known, mode: 'keystore' }, [[null, 'extra']]], [{ ...known, newPurchase: true }, [[null, 'extra']]],
    [{}, none], [{ version: secret, [secret]: 1 }, [none[0], ['version', 'wrong'], none[2], [null, 'extra']]],
  ];
  const { rows, tools, operations, effects } = await runRole(t, 'calls', { calls: cases.map(([args]) => ['dacs_buy', args]) });
  for (const [i, [, problems]] of cases.entries()) {
    const { answer: { message, ...answer }, ...read } = rows[i];
    assert.deepEqual([answer, read], [refusal('buy_input_invalid', { fields: problems.map(([field, problem]) => ({ field, problem })) }), { touched: {}, reads: 0 }]);
    for (const [field] of problems) assert.ok(field === null || message.includes(field), field);
    assert.ok(!JSON.stringify(rows[i]).includes(secret), 'a refusal repeats what was sent');
  }
  assert.deepEqual([operations, effects], [0, 0]);
  // What a chat app is shown: the limits of the Listing tool, the new flag, and that other fields reach the check.
  const shown = Object.fromEntries(tools.map(({ name, inputSchema }) => [name, inputSchema])), { properties, additionalProperties, required, ...rest } = shown.dacs_buy, listing = shown.dacs_get_listing;
  assert.deepEqual([properties, additionalProperties, required], [{ ...listing.properties, new_purchase: { type: 'boolean' }, purchaseId: { type: 'string' } }, true, undefined]);
  assert.deepEqual([rest, listing.additionalProperties], [{ type: listing.type, $schema: listing.$schema }, false]);
  assert.deepEqual(Object.values(properties).map(({ type }) => type), ['string', 'integer', 'string', 'boolean', 'string']);
  assert.equal(tools.find(({ name }) => name === 'dacs_buy').description,
    'Buy a Listing on the testnet with separate local approvals for Start and Pay. It pays only after both. '
    + 'Supply listingId, version and seller together from dacs_get_listing. A repeated call returns the purchase of that Listing that was started without new_purchase. '
    + 'Set new_purchase to true only to buy the same Listing again on purpose; left out, it is false. '
    + 'To continue one purchase, give its purchaseId alone, and only when the person asks for it.');
  // No other tool speaks of continuing.
  for (const { name, description } of tools) if (name !== 'dacs_buy') assert.doesNotMatch(description, /continu|resum/i, name);
});

test('a repeat through the registered buy returns the first purchase, and a full record or a refused text answers in plain words', async t => {
  const { run } = await openFiles(t), first = await run('flow'), { isSame, again, controls, effects } = await run('withdrawn');
  assert.deepEqual([first.bought.answer, names(first.order).filter(name => name === 'read').length], [SEAM, 1]);
  assert.deepEqual([isSame, again.answer.outcome?.code, again.answer.isError, again.touched, effects], [true, 'purchase_in_progress', false, { byKey: 1 }, 0]);
  // A new purchase does reach the reader, and is refused by it before anything is prepared.
  assert.deepEqual(controls, [{ listing: 1 }, { listing: 1, byKey: 1 }].map(touched => ({ answer: refusal('buyer_operation_refused'), touched, reads: 0 })));

  assert.deepEqual(await runRole(t, 'full'), { answer: refusal('approval_record_full', { message: plainRefusal('approval_record_full') }), touched: {}, reads: 0, effects: 0 });
  const { answer, links, effects: signed } = await runRole(t, 'changed', { field: 'price' });
  assert.deepEqual([answer, signed], [refusal('approval_prompt_mismatch', { message: plainRefusal('approval_prompt_mismatch') }), 0]);
  assert.ok(links.every(link => link !== 200));
});

test('registered buy refuses a resolved non-purchasable Listing before preparation', async t => {
  for (const [flag, reader] of [...FLAGS.map(flag => [flag, 'unsold']), [undefined, 'sold']]) {
    const { fixture, run } = await openFiles(t), { bought, order, events, operations, effects } = await run('flow', { flag, reader }), byKey = flag?.new_purchase ? {} : { byKey: 1 };
    if (reader === 'sold') assert.deepEqual([bought.answer, names(order), events, operations, effects], [SEAM, ['read', 'verify', 'verify'], PAGE, 1, 0]);
    else assert.deepEqual([bought, order, events, operations, effects], [{ answer: refusal('listing_not_transactable'), touched: { listing: 1, ...byKey }, reads: 0 }, [['read', LISTING]], [], 0, 0]);
    assert.equal((await fixture.inspect()).operations, reader === 'sold' ? 1 : 0);
  }
});

test('a buy whose listing id, version or seller alone differs from the verified Listing is refused before Approval 1', async t => {
  for (const change of ['listingId', 'version', 'seller']) {
    const { bought, order, events, operations, effects } = await runRole(t, 'flow', { change });
    assert.deepEqual([bought, order, events, operations, effects], [{ answer: refusal('listing_mismatch', { message: plainRefusal('listing_mismatch') }), touched: { listing: 1, byKey: 1, verifier: 1 }, reads: 0 }, [['read', LISTING], ['verify', { ...LISTING, fresh: true }]], [], 0, 0], change);
  }
  const { bought, events } = await runRole(t, 'flow', { change: 'nothing' });
  assert.deepEqual([bought.answer, events], [SEAM, PAGE]);
});

test('the registered buy names the purchase that blocks the wallet', async t => {
  const { id, rows, own, effects } = await runRole(t, 'blocked'), answer = refusal('purchase_wallet_blocked', { message: walletBlockedText(id, 'payment', false), blockingPurchaseId: id });
  assert.deepEqual(rows, [{ answer, touched: {}, reads: 1 }, { answer, touched: { byKey: 1 }, reads: 1 }]);
  // The request of that purchase itself is answered with its saved view, which names it too.
  assert.deepEqual([own.answer.purchaseId, own.answer.isError, own.touched, effects], [id, false, { byKey: 1 }, 0]);
});

test('the registered tools show each text of a payment that was not made as it stands, and any other text as seller data', async t => {
  const id = 'pur_' + 'a'.repeat(16);
  let message;
  const answer = async () => ({ purchaseId: id, status: 'order_recorded_never_paid', message }), server = createBuyerServer({ buyer: { buy: answer, resume: answer, status: answer }, directoryClient: {}, getListing: answer, projectListing: answer });
  const call = await connectTools(t, server), shown = async (tool, args) => (await call(tool, args)).structuredContent.message;
  const texts = [UNSIGNED_PAYMENT_TEXT, FEE_CHANGED_TEXT, FEE_CHANGED_OPEN_TEXT, ...endingTexts(id).map(text => `${text} ${KEPT_AMOUNT_TEXT}`)];
  for (const text of texts) for (const [tool, args] of [['dacs_buy', request], ['dacs_purchase_status', { purchaseId: id }]]) {
    message = text;
    assert.equal(await shown(tool, args), text);
    message = text + '!';
    assert.deepEqual(await shown(tool, args), sellerData(text + '!'));
  }
});

test('a refusal right before the first page keeps its details for local errors, and hides a seller 409 behind buyer_operation_refused', async t => {
  const details = { blockingPurchaseId: 'pur_' + 'b'.repeat(16), stage: 'payment', paying: false }, rest = { cards: 0, effects: 0 };
  const [blocked, answered] = await runRole(t, 'noPayee', { failures: [['purchase_wallet_blocked', details], ['approval_expired', { status: 409 }]] });
  assert.deepEqual(blocked, { answer: refusal('purchase_wallet_blocked', { message: walletBlockedText(details.blockingPurchaseId, 'payment', false), blockingPurchaseId: details.blockingPurchaseId }),
    log: ['dacs-buyer dacs_buy: purchase_wallet_blocked at call\n'], ...rest });
  assert.deepEqual([answered.answer, answered.log, answered.cards, answered.effects], [refusal('buyer_operation_refused'), ['dacs-buyer dacs_buy: unrecognized at call\n'], 0, 0]);
});

test('after Approval 1 is given and before Start sends, whole-call sentences are never attached', async t => {
  const codes = ['purchase_budget_cap_exceeded', 'purchase_charge_cap', 'approval_expired', 'approval_declined'];
  const rows = await runRole(t, 'afterApproval1', { codes });
  for (const code of codes) {
    assert.deepEqual(rows[code].answer, refusal(code), `after Approval 1 ${code}`);
    assert.doesNotMatch(JSON.stringify(rows[code].answer), /Nothing was signed|You were not asked/, code);
  }
});

test('only an approval goes on: a declined, an expired and an unshown first page each end the registered buy without a wallet call', async t => {
  const rows = await runRole(t, 'unanswered'), dead = { effects: 0 }, no = (code, status) => ({ code, status, isError: false, ...dead });
  const seen = Object.fromEntries(Object.entries(rows).map(([name, { answer: { code, outcome, isError }, status, effects }]) => [name, { code: code ?? outcome.code, status, isError, effects }]));
  const kept = code => ({ code, status: 'agreement_pending', isError: true, ...dead }), NO_TERMINAL = kept('approval_terminal_unavailable'), HELD = kept('buyer_operation_refused');
  assert.deepEqual(seen, { approved: kept('buyer_operation_refused'), declined: no('approval_declined', 'cancelled'), expired: no('approval_expired', 'cancelled'),
    // Without a terminal the refusal comes before anything is saved.
    open: { ...NO_TERMINAL, status: null }, short: NO_TERMINAL, throw: NO_TERMINAL, 'no activation': HELD, 'no page': HELD });
  for (const { links } of Object.values(rows)) assert.ok(links.every(link => link !== 200));
});

test('a missing or damaged daily limit never reads as a spent one, and each refuses before the first page', async t => {
  const { enough, record, ...refused } = await runRole(t, 'limits'), line = (code, step = 'call') => [`dacs-buyer dacs_buy: ${code} at ${step}\n`];
  const codes = { missing: 'purchase_limit_missing', damaged: 'purchase_limit_damaged', spent: 'purchase_budget_cap_exceeded' };
  // A limit that is there but used up is compared with the saved price, and the terminal is checked before that save.
  assert.deepEqual(refused, Object.fromEntries(Object.entries(codes).map(([name, code]) => [name, { answer: refusal(code, { message: plainRefusal(code) }), cards: 0, terminals: name === 'spent' ? 1 : 0, effects: 0, log: line(code) }])));
  assert.equal(new Set(Object.values(refused).map(({ answer }) => answer.message)).size, 3);
  assert.deepEqual([enough.answer, enough.cards], [SEAM, 1]);
  // A damaged ledger is no limit: its own code, and the line names the step that the ledger gave.
  const RECORD = 'purchase_budget_reconciliation_required';
  assert.deepEqual(record, { answer: refusal(RECORD), cards: 0, terminals: 0, effects: 0, log: line(RECORD, 'spend-ledger') });
});
