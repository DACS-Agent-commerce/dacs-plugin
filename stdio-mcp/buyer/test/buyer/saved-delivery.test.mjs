import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {registerHooks} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {connectTools, expectResult} from '../helpers/tool-client.mjs';

const id = 'pur_' + 'a'.repeat(16), accountId = 'local:buyer', hash = 'b'.repeat(64);
const end = new Date(0).toISOString();
const history = [{type: 'payment_handoff'}, {type: 'settled_verified', data: {txHash: hash}}];

// The test supplies only the account, journal identity and saved events.
export const readKeystoreAddress = () => 'buyer', isReserved = () => false, withMoved = snapshot => snapshot;
export const createPurchaseJournal = () => ({read: async () => ({store: {identity: 'saved'}})});
export const createPurchaseOperations = () => ({history: () => history});
export const createLocalPurchaseAccount = () => ({accountId});
export const createPurchaseChallenges = () => ({}), createCoordinateStore = assert.fail, createSqlitePurchaseStore = assert.fail;
export const createProtocolPurchases = () => ({}), createPurchaseService = () => ({protocolRecheck: assert.fail});
export const PURCHASE_STATE_SCHEMA = '';

const store = new URL('../../src/purchase-store.mjs', import.meta.url).href, cold = new URL('../../src/cold-status.mjs', import.meta.url).href;
const hook = registerHooks({resolve(name, context, next) {
  if ((context.parentURL === store && name === '@kynesyslabs/dacs-client')
    || (context.parentURL === cold && ['./keystore-address.mjs', './journal.mjs'].includes(name))) return {url: import.meta.url, shortCircuit: true};
  return next(name, context);
}});
test.after(() => hook.deregister());

test('only a reviewed service object qualifies for account readback', async () => {
  const {buildPurchaseService} = await import('../../src/purchase-store.mjs');
  const db = {prepare: () => ({all: () => [{secret: '0'.repeat(64)}], get: () => ({end})})};
  const {useRetainedPayment, service} = buildPurchaseService({db, clock: {now: Date.now}, wallet: 'buyer', origin: 'https://buyer.invalid', stopped: () => false});
  const operation = {id, status: 'broadcast_reported'};
  assert.equal(useRetainedPayment(operation, service), true);
  assert.equal(useRetainedPayment(operation, []), false);
  assert.equal(useRetainedPayment(operation, Object.assign([], service)), false);
});

test('one saved handle prepares the link lookup once and status shows the same verified payment as the buyer', async t => {
  const {openSavedPurchases} = await import('../../src/purchase-store.mjs');
  const {createColdStatus} = await import('../../src/cold-status.mjs');
  const {createPurchaseViewMapper} = await import('../../src/buyer-adapter.mjs');
  const {outcomeOf} = await import('../../src/outcomes.mjs');
  const {createBuyerServer} = await import('../../src/server.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'saved-delivery-')), path = join(dir, 'buyer');
  const pending = 'pur_' + 'c'.repeat(16);
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  for (const file of [path, path + '.purchases.json']) writeFileSync(file, '', {mode: 0o600});
  const db = new DatabaseSync(path + '.purchases.sqlite');
  const state = {protocol: {stage: 'payment-observed'}};
  try {
    db.exec(`CREATE TABLE stdio_store_identity (identity);
      INSERT INTO stdio_store_identity VALUES ('saved');
      CREATE TABLE operations (id, account_id, kind, idempotency_key, request_hash, status, subject_id, terms, terms_hash,
        state, expires_at, created_at, updated_at, handoff_expires_at);
      CREATE TABLE operation_events (operation_id, seq, at, type, data);`);
    db.prepare("INSERT INTO operations (id, account_id, kind, status, terms, state, handoff_expires_at) VALUES (?, ?, 'purchase', 'settled_verified', '{}', ?, ?)")
      .run(id, accountId, JSON.stringify(state), end);
    db.prepare("INSERT INTO operations (id, account_id, kind, status, terms, state, handoff_expires_at) VALUES (?, ?, 'purchase', 'broadcast_reported', '{}', ?, ?)")
      .run(pending, accountId, JSON.stringify({protocol: {stage: 'seller-committed'}}), end);
    const insert = db.prepare('INSERT INTO operation_events VALUES (?, ?, ?, ?, ?)');
    history.forEach(({type, data}, i) => insert.run(id, i + 1, end, type, JSON.stringify(data ?? {})));
  } finally { db.close(); }
  const {mock} = t.mock.method(DatabaseSync.prototype, 'prepare');
  const saved = await openSavedPurchases({journal: createPurchaseJournal(), keystoreRealPath: path});
  try {
    assert.equal(saved.operation('other', id), null);
    assert.equal(Object.hasOwn(saved.operation(accountId, pending), 'linkEnded'), false);
    for (let i = 0; i < 2; i++) assert.equal(saved.operation(accountId, id).linkEnded, true);
    assert.equal(mock.calls.filter(call => call.arguments[0].includes('handoff_expires_at')).length, 1);
  } finally { saved.close(); }
  const heldStep = () => null, status = createColdStatus({keystorePath: path, chainRpcUrl: 'https://rpc.invalid'}, heldStep);
  const map = createPurchaseViewMapper({readers: {history: () => history, linkEnded: () => true}, clock: {now: Date.now}, outcomeOf, heldStep});
  const resume = () => map({id, status: 'settled_verified', terms: {}, state});
  const call = await connectTools(t, createBuyerServer({directoryClient: {search: assert.fail}, getListing: assert.fail, projectListing: assert.fail,
    buyer: {buy: assert.fail, resume, status}}));
  const live = resume(), stored = await status(id);
  assert.equal(stored.verified, false);
  assert.deepEqual([stored.transactionHash, live.transactionHash], [hash, hash]);
  assert.equal(stored.message, live.message);
  assert.match(stored.message, /paid.*time.*seller.*purchase ID and transaction hash.*Do not pay again/);
  const shownLabel = 'One node reports that your payment is on the network. That is not finality and no proof of delivery. Do not pay again. If nothing was delivered yet, call dacs_buy with this purchase ID to check again. If it stays that way, ask the seller and give them this purchase ID.';
  const withLabel = view => ({...structuredClone(view), labels: {...view.labels, status: shownLabel}});
  expectResult(await call('dacs_buy', {purchaseId: id}), withLabel(live));
  expectResult(await call('dacs_purchase_status', {purchaseId: id}), withLabel(stored));
});
