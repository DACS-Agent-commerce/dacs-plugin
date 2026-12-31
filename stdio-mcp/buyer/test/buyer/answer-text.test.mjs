import assert from 'node:assert/strict';
import {writeFileSync} from 'node:fs';
import test from 'node:test';
import {markRefusalProof, OUTWARD_REFUSALS, projectSellerOutput, SELLER_DATA_BEGIN} from '../../src/seller-output.mjs';
import {connectTools, expectResult} from '../helpers/tool-client.mjs';
import {runStart, KEPT} from '../helpers/start-checks.mjs';
import {LISTING_ID, SELLER} from '../helpers/start-world.mjs';
const {withKept} = await import('../../src/outcomes.mjs');
const {purchaseId, storeWorld} = await import('./store-fixture.mjs');
const {createColdStatus} = await import('../../src/cold-status.mjs');
const {PURCHASE_STATUS_HELP} = await import('@kynesyslabs/dacs-client');
const {createBuyerServer} = await import('../../src/server.mjs');

test('purchase guidance names the RPC setting, open purchases and the saved record checks', () => {
  assert.equal(OUTWARD_REFUSALS.purchase_store_busy, 'The purchase records are in use. Try again.');
  for (const code of ['rpc_endpoint_mismatch', 'purchase_https_required']) assert.match(OUTWARD_REFUSALS[code], /DEMOS_RPC_URL/);
  assert.match(OUTWARD_REFUSALS.approval_record_full, /Finish your open purchases, then try again\./);
  assert.match(OUTWARD_REFUSALS.purchase_held_unmatched, /Limits and cost.*Do not buy it again\.$/);
});

test('the purchase tools give the local instructions for each approval and payment status', () => {
  for (const status of ['awaiting_approval', 'approved', 'payment_handoff', 'broadcast_reported', 'payment_uncertain']) {
    const label = PURCHASE_STATUS_HELP[status];
    for (const tool of ['dacs_buy', 'dacs_purchase_status']) {
      const shown = text => projectSellerOutput(tool, {status, labels: {status: text}}).labels.status;
      assert.equal(typeof shown(label), 'string');
      assert.doesNotMatch(shown(label), /cancel|verify_deal|portal/);
      if (status === 'payment_handoff') assert.equal(shown(label), 'The payment was handed to your wallet once. Do not pay again. To check it, call dacs_buy with this purchase ID.');
      assert.ok(shown(label + '!').text.startsWith(SELLER_DATA_BEGIN));
    }
  }
});

test('a local invalid mnemonic code is shown only with the wallet transport state', () => {
  const code = 'invalid_mnemonic';
  const shown = transportInvoked => projectSellerOutput('dacs_buy', {outcome: {class: 'refused', code, transportInvoked}}).outcome.code;
  for (const transport of [false, null]) assert.equal(shown(transport), code);
  for (const transport of [undefined, true]) assert.ok(shown(transport).text.startsWith(SELLER_DATA_BEGIN));
});

async function client(t) {
  let answer;
  const fail = async () => assert.fail('unexpected call');
  const call = await connectTools(t, createBuyerServer({buyer: {buy: async () => answer, resume: fail, status: fail},
    directoryClient: {search: fail}, getListing: fail, projectListing: fail}));
  return async view => {
    answer = view;
    const result = await call('dacs_buy', {listingId: LISTING_ID, version: 1, seller: SELLER.claim});
    assert.equal(result.isError ?? false, false);
    return result.structuredContent;
  };
}

test('the registered purchase tool distinguishes seller refusals from saved endings and statuses', async t => {
  const show = await client(t);
  for (const error of ['order_recorded_never_paid', 'cancelled_unpaid', 'payment_uncertain', 'settled_verified']) {
    const {view} = await runStart(t, {before(world) { world.seller.refuse('begin', {status: 409, error, message: error}); }});
    const shown = await show(view);
    assert.deepEqual([shown.status, shown.outcome.class, shown.outcome.code, shown.outcome.transportInvoked],
      ['cancelled', 'refused', 'buyer_operation_refused', true]);
    assert.equal(shown.message, 'This purchase could not go on and has ended. Its order record was not sent to the network. Nothing was paid.');
    const saved = {...view, outcome: {class: 'readback-only', code: error, retry: 'none', transportInvoked: null}};
    assert.equal((await show(saved)).outcome.code, error);
  }
});

test('the registered purchase tool keeps a local decline and its reserved amount together', async t => {
  const show = await client(t);
  const {view} = await runStart(t, {onAnchor: () => 'deny', before(world) {
    world.on('lane.releaseUnsentStart', () => { throw Error('busy'); });
  }});
  const message = `You declined the order record. It was not sent to the network. Nothing was paid. ${KEPT}`;
  assert.equal(view.outcome.code, 'approval_declined');
  assert.equal((await show(view)).message, message);
  assert.ok((await show({...view, message})).message.text.startsWith(SELLER_DATA_BEGIN));
});

test('a second seller refusal stays unknown and a saved reading keeps its status code', async t => {
  const show = await client(t);
  for (const error of ['settled_verified', 'cancelled_unpaid']) {
    const {view, saved} = await runStart(t, {before(world) { world.seller.refuse('bootstrap', {status: 409, error, message: error}); }});
    assert.equal(saved.held.length, 2);
    const shown = await show(view);
    assert.deepEqual([shown.outcome.class, shown.outcome.code, shown.outcome.transportInvoked, shown.outcome.retry],
      ['unknown', 'buyer_operation_refused', true, 'none']);
    const reading = transportInvoked => show({...view, outcome: {...view.outcome, code: error, transportInvoked}});
    assert.equal((await reading(true)).outcome.code, 'buyer_operation_refused');
    assert.equal((await reading(null)).outcome.code, error);
  }
});

test('a local approval decline keeps its proof when the reserved amount is added', async t => {
  const show = await client(t), code = 'approval_declined';
  const view = markRefusalProof({purchaseId: 'pur_aaaaaaaaaaaaaaaa', status: 'agreement_pending', stage: 'identity',
    outcome: {code, class: 'refused', transportInvoked: false, retry: 'none'}, message: OUTWARD_REFUSALS[code]}, 'before-signing');
  const message = view.message + ' ' + KEPT, kept = withKept(view);
  assert.ok(Object.isFrozen(kept));
  assert.ok((await show({...kept})).message.text.startsWith(SELLER_DATA_BEGIN));
  assert.equal((await show(markRefusalProof({...view, message}, 'before-signing'))).message, message);
  assert.equal((await show(kept)).message, message);
});

test('purchase status asks to retry while the saved records are in use', async t => {
  const w = await storeWorld(t), store = await w.open();
  writeFileSync(w.keystorePath, JSON.stringify({version: 1, address: '0x' + 'a'.repeat(64)}));
  const fail = async () => assert.fail('unexpected call');
  const status = createColdStatus({keystorePath: w.keystorePath}, () => null);
  const call = await connectTools(t, createBuyerServer({buyer: {buy: fail, resume: fail, status},
    directoryClient: {search: fail}, getListing: fail, projectListing: fail}));
  const read = () => call('dacs_purchase_status', {purchaseId: purchaseId('busy')});
  store.db.exec('PRAGMA journal_mode = DELETE; BEGIN EXCLUSIVE');
  try {
    expectResult(await read(), {code: 'purchase_store_busy', message: 'The purchase records are in use. Try again.'}, true);
  } finally { store.db.exec('ROLLBACK'); }
  expectResult(await read(), {code: 'purchase_not_found'}, true);
});
