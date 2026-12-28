// The purchase factory takes a purchase service only with the member that settles a retained payment.
import assert from 'node:assert/strict';
import {chmodSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {registerHooks} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import * as nodeWallet from '@kynesyslabs/dacs-client/node-wallet';
import {TP1_APPROVED_IDENTITY_RECORD} from '@kynesyslabs/dacs/wire';
import {SpendLedger} from '../../dist/spend.js';
import {stepFeeCeilings} from '../../src/fee-ceilings.mjs';
import {createPurchaseFactory, purchaseConfigOf} from '../../src/runtime.mjs';
import {BLOCK_ONE_HASH} from '../helpers/block-one.mjs';
import {trustedNode} from '../helpers/enrollment-proof-fixture.mjs';

const {chainIdentity} = TP1_APPROVED_IDENTITY_RECORD, runtime = new URL('../../src/runtime.mjs', import.meta.url).href;
const HASHES = [chainIdentity, BLOCK_ONE_HASH, 'ee41ad17448a9723b1040b41a4d375ab9071f5a9bcdd363bc22dba150faf1bd5'];

// Only the factory's direct imports see these bindings. The store, the journals, the lock and the node owner are the real ones.
export {createAuthorityJobLookup, openPurchaseStore} from '../../src/purchase-store.mjs';
export const {admitTp1Authority, createKeylessEvidenceSource, createNodeAuthorityCapability, createNodeTransportOwner} = nodeWallet;
export const tieBuyerJournal = nodeWallet.tieBuyerJournal ?? (() => ({release() {}}));
export async function createKeylessPurchaseSource(options) {
  const made = await nodeWallet.createKeylessPurchaseSource(options), {sourceCapability: source} = made;
  const reader = Object.fromEntries(['getTransaction', 'observeTransfer', 'observePurchaseTransfer', 'observeRetainedTransfer'].map(name => [name, assert.fail]));
  return {sourceCapability: {pins: source.pins, journal: source.journal, chainReader: () => reader, close: () => source.close?.()}};
}
let service, built;
export function buildPurchaseService(options) {
  built.push(options.wallet);
  return {service, accountId: 'another account'};
}

function nodeReply(input, {body}) {
  const url = String(input), {message, data} = JSON.parse(body).params[0], n = Number(data?.blockNumber);
  let answer = {result: 200, require_reply: false, extra: '', response: 2};
  if (message === 'getBlockByNumber' && data.blockNumber === 0) answer = {result: 400, response: 'error', extra: 'Block number not provided', require_reply: false};
  else if (message === 'getBlockByNumber' && n === 0) answer.response = {number: 0, hash: HASHES[0]};
  else if (message === 'getBlockByNumber') {
    answer.response = {id: n + 1, number: n, hash: HASHES[n], status: 'confirmed', proposer: '', next_proposer: '', validation_data: {}, attrs: {},
      content: {previousHash: HASHES[n - 1], timestamp: 1_792_496_197, ordered_transactions: [], encrypted_transactions_hashes: {}, per_address_transactions: {},
        web2data: {}, peerlist: [], l2ps_partecipating_nodes: {}, l2ps_banned_nodes: {}, native_tables_hashes: {}}};
  } else assert.equal(message, 'getLastBlockNumber');
  return Object.defineProperty(Response.json(answer), 'url', {value: url});
}

test('the factory refuses a purchase service without the retained payment member and closes what it opened', async t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'retained-service-')));
  chmodSync(dir, 0o700);
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const keystorePath = join(dir, 'buyer.keystore'), address = '0x' + 'b'.repeat(64), now = Date.now();
  writeFileSync(keystorePath, JSON.stringify({version: 1, address}), {mode: 0o600});
  new SpendLedger(dir, 10_000n * 10n ** 9n).setUserLimit(1_000n * 10n ** 9n);
  const hook = registerHooks({resolve(name, context, next) {
    if (context.parentURL === runtime && ['./purchase-store.mjs', '@kynesyslabs/dacs-client/node-wallet'].includes(name)) return {url: import.meta.url, shortCircuit: true};
    return next(name, context);
  }});
  t.after(() => hook.deregister());
  const config = purchaseConfigOf({network: 'testnet', writesEnabled: true, walletMode: 'keystore', stateDir: dir, keystorePath, keystorePassphrase: 'TEST-retained-service',
    dailyCapOs: 100n * 10n ** 9n, recipientAllowlist: null, chainRpcUrl: 'https://rpc.invalid/', directoryOrigin: 'https://directory.invalid',
    approvalOrigin: 'https://buyer.invalid', expectedChainIdentity: chainIdentity, trustedNode});
  const factory = createPurchaseFactory(config, {fetchImpl: nodeReply, directoryFetchImpl: assert.fail, chainFetchImpl: nodeReply, clock: {now: () => now}, stepFeeCeilings,
    disconnect: new AbortController(), stopWithClient: assert.fail, exit: assert.fail});
  try {
    // The next check of the factory names the account, so a service with the member gets as far as that one.
    for (const [given, field] of [[{}, 'service.settleRetainedPayment'], [{settleRetainedPayment: null}, 'service.settleRetainedPayment'],
      [undefined, 'service.settleRetainedPayment'], [{settleRetainedPayment: assert.fail}, 'accountId']]) {
      service = given; built = [];
      await assert.rejects(factory.get(), {code: 'purchase_composition_invalid', details: {field}});
      assert.deepEqual(built, [address]);
      assert.equal(factory.built(), false);
      assert.equal(readdirSync(dir).includes('buyer.keystore.purchase-lock'), false);
    }
  } finally { await factory.close(); }
});
