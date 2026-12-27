// Whether a saved purchase counts as never handed to a wallet (src/sdk/unissued-purchase.mjs), for each status beside each saved
// request, and for a record with a part that is missing or cannot be read. And the wallet link that the rule for a new link needs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRecoveryRows } from '../src/sdk/purchase-recovery.mjs';
import { unissuedPurchase } from '../src/sdk/unissued-purchase.mjs';
import { openDatabase } from '../src/store/database.mjs';
import { seedPurchase } from './helpers/relay-world.mjs';

const ID = 'purchase', ACCOUNT = 'acct-relay', WALLET = '0x' + '3'.repeat(64);
const committed = { stage: 'seller-committed', agreement: { anchorReceipt: { receiptVersion: '1' } } };

function store(t) {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  seedPurchase(db, { operationId: ID, accountId: ACCOUNT, wallet: WALLET });
  return db;
}
// Saves the purchase and asks; `request` is the state of its saved request, or null when there is none.
function ask(db, { status, protocol = {}, request = null, complete = true, terms = JSON.stringify({ buyer: { wallet: WALLET } }), state = JSON.stringify({ protocol }) }) {
  db.prepare('UPDATE operations SET status = ?, terms = ?, state = ? WHERE id = ?').run(status, terms, state, ID);
  return unissuedPurchase({ db, coordinates: { get: () => null }, delivery: { releaseRecord: () => ({ complete, delivery: request && { state: request } }) }, signedLane: () => 'unsigned', accountId: ACCOUNT, operationId: ID });
}

test('a purchase counts as never handed to a wallet only when its request and its commitment fit its status', (t) => {
  const db = store(t), BEFORE = 'agreement_pending', AFTER = ['awaiting_approval', 'approved'];
  for (const request of [null, 'issued']) {
    assert.equal(ask(db, { status: BEFORE, request }), true, `${BEFORE}, request ${request}`);
    for (const status of AFTER) for (const protocol of [{}, committed]) assert.equal(ask(db, { status, request, protocol }), false, `${status}, request ${request}`);
  }
  for (const status of AFTER) assert.equal(ask(db, { status, request: 'claimed', protocol: committed }), true, `${status}, read back`);
  assert.equal(ask(db, { status: BEFORE, request: 'claimed', protocol: committed }), false, 'a commitment beside the status before it');
  for (const status of [BEFORE, ...AFTER]) assert.equal(ask(db, { status, request: 'claimed' }), false, `${status}, fetched and not read back`);
  for (const status of ['payment_handoff', 'payment_uncertain', 'settled_verified', 'cancelled', 'expired']) assert.equal(ask(db, { status }), false, status);
});

test('a purchase whose record has a part that is missing or cannot be read does not count as never handed to a wallet', (t) => {
  const db = store(t), status = 'agreement_pending';
  assert.equal(ask(db, { status }), true);
  for (const terms of ['null', '[]', '"text"', '{']) assert.equal(ask(db, { status, terms }), false, `terms ${terms}`);
  for (const state of ['null', '{}', '{"protocol":null}', '{"protocol":[]}', '{"protocol":"text"}', '{']) assert.equal(ask(db, { status, state }), false, `state ${state}`);
  assert.equal(ask(db, { status, complete: false }), false, 'an incomplete record of the request');
});

test('a wallet without a readable link does not count as linked again', (t) => {
  const db = store(t), rows = createRecoveryRows({ db, now: Date.now }), accounts = (link) => ({ walletOwner: () => ACCOUNT, walletLinkGeneration: () => link }), currentBindingDigest = () => 'binding';
  rows.create({ operationId: ID, accountId: ACCOUNT, wallet: WALLET, accounts: accounts('first'), currentBindingDigest });
  const relinked = (link) => rows.onlyRelinked({ operationId: ID, accountId: ACCOUNT, wallet: WALLET, accounts: accounts(link), currentBindingDigest }, () => true);
  assert.deepEqual(['second', 'first', '', null, undefined].map(relinked), [true, false, false, false, false]);
});
