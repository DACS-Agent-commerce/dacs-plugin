import {test} from 'node:test';
import assert from 'node:assert/strict';

import {requirePurchaseRuntime, createKeystoreWalletActions} from '../../src/wallet.mjs';

test('Node floor precedes any purchase state access',()=>{
  for(const v of ['20.19.0','22.12.9','23.3.0']) {
    assert.throws(()=>requirePurchaseRuntime(v),error=>error.code==='runtime_unsupported' && error.message.includes(v),v);
  }
  for(const v of ['22.13.0','23.4.0']) requirePurchaseRuntime(v);
});

import {existsSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {contentHash} from '@kynesyslabs/dacs/canonical';
import {writeBlocker} from '../../dist/config.js';
import {fixtureOffer} from '../helpers/fixture-seller.mjs';
import {createPurchaseJournal} from '../../src/journal.mjs';
import {FEE_CEILING_DEM, FEE_CEILING_OS} from '../../src/write-fee.mjs';
import {makeIntent, startApproval} from './wallet-worker.mjs';
import {purchase} from './settlement-fixture.mjs';
import {openStoredWallet} from './store-fixture.mjs';

const address = '0x' + 'b'.repeat(64), claim = 'did:demos:agent:' + address.slice(2);
const terms = {...fixtureOffer(1_750_000_000_000), payee: address};
const fenced = key => `purchase-only wallet: legacy signing is disabled. If neither ${key}.purchase-initialized nor ${key}.purchases.json exists beside it, `
  + 'no purchase wallet was ever opened with this keystore: a failed start left the marker, or you made it yourself. '
  + 'Only the owner of the keystore may remove it, with both servers stopped.';

async function openWalletFixture(t, changed = false) {
  const stateDir = mkdtempSync(join(tmpdir(), 'public-wallet-'));
  t.after(() => rmSync(stateDir, {recursive: true, force: true}));
  const keystorePath = join(stateDir, 'wallet.json');
  writeFileSync(keystorePath, JSON.stringify({address}), {mode: 0o600});
  const config = {network: 'testnet', writesEnabled: true, keystorePath, stateDir, dailyCapOs: 2_600_000_000n,
    purchaseOnly: false, rpcIsKnownTestnet: true, confirmChannels: ['tty']};
  const effects = [];
  const prepare = async () => {
    effects.push('prepare');
    if (changed) throw Error('connection changed');
    return {redirect: 'https://elsewhere.invalid'};
  };
  const signer = {preparePay: prepare, prepareStorageCreate: prepare, signDacs: () => effects.push('sign'),
    broadcast: () => effects.push('broadcast'), transport: () => effects.push('transport')};
  assert.equal(writeBlocker(config), null);
  const options = {config, stateDir, admitTestnet: async () => true, loadKeystore: () => effects.push('load'),
    openWallet: async () => { effects.push('open'); return signer; }};
  const reopen = async () => (await openStoredWallet(t, more => createKeystoreWalletActions({...options, ...more}), keystorePath)).wallet;
  const wallet = await reopen();
  const journal = createPurchaseJournal({keystorePath});
  await journal.open();
  const before = await journal.read();
  async function unchanged() {
    assert.deepEqual(effects, []);
    assert.deepEqual(wallet.calls, []);
    assert.deepEqual(await journal.read(), before);
    assert.equal(existsSync(keystorePath + '.purchase-budget/spend-ledger.json'), false);
  }
  return {wallet, config, unchanged, reopen};
}

test('the public wallet reports a buyer claim only for the bound identity', async t => {
  const {wallet, config} = await openWalletFixture(t);
  assert.equal(wallet.buyerClaim(), claim);
  writeFileSync(config.keystorePath, JSON.stringify({address: 'invalid'}));
  assert.throws(() => wallet.buyerClaim(), /buyer_claim_unavailable/);
});

test('the public wallet keeps purchase status in its store across a reopen', async t => {
  const {wallet, reopen} = await openWalletFixture(t);
  const id = purchase('status'), row = {status: 'refused'};
  await wallet.store.savePurchase(id, row);
  assert.deepEqual(await (await reopen()).store.getPurchase(id), row);
});

test('the public wallet refuses a price one unit above the exact cap', async t => {
  const {wallet, unchanged} = await openWalletFixture(t);
  assert.equal(FEE_CEILING_OS, '300000000');
  assert.equal(wallet.remainingOs(), 2_600_000_000n);
  assert.equal(await wallet.checkBudget(terms, FEE_CEILING_OS, 1_300_000_000n), undefined);
  assert.equal(wallet.remainingOs(), 2_600_000_000n);
  await unchanged();
  const over = {...terms, price: {...terms.price, amount: '1.000000001'}};
  await assert.rejects(wallet.checkBudget(over, FEE_CEILING_OS, 1_300_000_000n),
    {name: 'Error', message: "This purchase plus fees (2.600000001 DEM) exceeds today's remaining limit (2.6 DEM)"});
  assert.equal(wallet.remainingOs(), 2_600_000_000n);
  await unchanged();
});

async function held({wallet, unchanged}, evidence = {}) {
  const id = purchase('refused'), request = 'fixed-text', feeCeiling = FEE_CEILING_DEM;
  const offer = {...terms, ...evidence}, intent = {...makeIntent(terms), ...evidence};
  const approval = {request, feeCeiling, expiresAt: terms.expiresAt, termsHash: contentHash({terms: offer, request, feeCeiling})};
  const refusal = {message: 'funded_purchase_unavailable'};
  await assert.rejects(wallet.start(intent, id, startApproval(intent)), refusal);
  await unchanged();
  await assert.rejects(wallet.purchase(offer, id, approval), refusal);
  await unchanged();
}

test('funded start and funded purchase refuse before any key is loaded', async t => {
  await held(await openWalletFixture(t));
});

test('even with an included plan or forged finalized claims', async t => {
  for (const evidence of [{anchor: {state: 'included'}}, {finality: {state: 'finalized'}}]) await held(await openWalletFixture(t), evidence);
});

test('a real keystore is marked purchase-only and the legacy opener refuses it', async t => {
  const {config} = await openWalletFixture(t);
  assert.ok(existsSync(config.keystorePath + '.purchase-only'));
  assert.equal(writeBlocker(config), fenced(config.keystorePath));
});

test('the public wallet refuses a budget check with no fee ceiling', async t => {
  const {wallet, unchanged} = await openWalletFixture(t), id = purchase('absent');
  for (const fee of [undefined, null, '', '0', '-1', '01', '1.5', ' 5', '1e3', 5, 5n]) {
    await assert.rejects(wallet.checkBudget(terms, fee, 1n, id), {message: 'purchase_authority_refused'});
    await unchanged();
  }
  await assert.rejects(wallet.checkBudget(terms, FEE_CEILING_OS, 1n, id), {message: 'purchase_reservation_invalid'});
  await assert.rejects(wallet.checkBudget(terms, FEE_CEILING_OS, 0n, id), {message: 'purchase_storage_reserve_required'});
  await unchanged();
});

test('passing identity reader with redirecting/changed-route signer cannot transmit signed bytes', async t => {
  for (const changed of [false, true]) {
    const fixture = await openWalletFixture(t, changed);
    assert.equal(fixture.wallet.buyerClaim(), claim);
    await held(fixture);
  }
});

test('legacy entry remains fenced and generic signing is unavailable', async t => {
  const {wallet, config} = await openWalletFixture(t);
  assert.ok(existsSync(config.keystorePath + '.purchase-only'));
  assert.equal(writeBlocker(config), fenced(config.keystorePath));
  assert.ok(Object.isFrozen(wallet));
  assert.deepEqual(Reflect.ownKeys(wallet).sort(), ['buyerClaim','calls','checkBudget','execute','guards','journal','lane','ledger','mode','purchase','remainingOs','settlementEvidence','start','store']);
  for (const key of ['signDacs','signUtf8','preparePay','prepareStorageCreate']) assert.ok(!(key in wallet));
  await assert.rejects(wallet.execute('sign'), /purchase_only_operation_refused/);
});
