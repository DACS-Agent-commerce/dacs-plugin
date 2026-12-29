import assert from 'node:assert/strict';
import {mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {registerHooks} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {TP1_APPROVED_IDENTITY_RECORD} from '@kynesyslabs/dacs/wire';
import {createPurchaseFactory, paymentReadsFrom, paymentRecheckFrom, purchaseConfigOf, requireJournalReady} from '../../src/runtime.mjs';
import {trustedNode} from '../helpers/enrollment-proof-fixture.mjs';

const endpoint = 'https://rpc.invalid', {network, chainIdentity} = TP1_APPROVED_IDENTITY_RECORD;
const runtime = new URL('../../src/runtime.mjs', import.meta.url).href;

// Only the factory's direct imports see these bindings. Its stores and readers use their usual modules.
export let tieBuyerJournal, createKeylessPurchaseSource, createPurchaseService;

test('purchase construction checks the journal and payment factories before reading the keystore', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'purchase-client-')), keystorePath = join(dir, 'unopened');
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  writeFileSync(keystorePath, '', {mode: 0o600});
  const config = purchaseConfigOf({network: 'testnet', writesEnabled: true, stateDir: dir, keystorePath, dailyCapOs: 0n,
    recipientAllowlist: null, chainRpcUrl: endpoint, directoryOrigin: 'https://directory.invalid', approvalOrigin: 'https://buyer.invalid', trustedNode});
  const hook = registerHooks({resolve(name, context, next) {
    if (context.parentURL === runtime && ['@kynesyslabs/dacs-client', '@kynesyslabs/dacs-client/node-wallet'].includes(name)) {
      return {url: import.meta.url, shortCircuit: true};
    }
    return next(name, context);
  }});
  t.after(() => hook.deregister());
  for (const field of ['tieBuyerJournal', 'createKeylessPurchaseSource', 'createPurchaseService']) {
    tieBuyerJournal = field === 'tieBuyerJournal' ? undefined : assert.fail;
    createKeylessPurchaseSource = field === 'createKeylessPurchaseSource' ? null : assert.fail;
    createPurchaseService = field === 'createPurchaseService' ? {} : assert.fail;
    const factory = createPurchaseFactory(config, {recordsOnly: true, disconnect: new AbortController(), stopWithClient: assert.fail,
      stepFeeCeilings: assert.fail, fetchImpl: assert.fail});
    try {
      await assert.rejects(factory.get(), {code: 'purchase_composition_invalid', details: {field}});
      assert.deepEqual(readdirSync(dir), ['unopened']);
    } finally { await factory.close(); }
  }
});

function paymentReaders(source) {
  return paymentReadsFrom({sourceCapability: {pins: {endpoint, network, chainIdentity}, chainReader: () => source},
    chain: {rpcOrigin: endpoint, pinnedIdentity: chainIdentity}, passiveChain: {observePassiveTransfer: assert.fail},
    isClosing: () => false, isSimulated: () => false});
}

test('retained payment reads require the source reader and service method', () => {
  assert.throws(() => paymentReaders({getTransaction: assert.fail, observeTransfer: assert.fail, observePurchaseTransfer: assert.fail}),
    {code: 'purchase_composition_invalid', details: {field: 'chain.observeRetainedTransfer'}});
  const recheck = paymentRecheckFrom({readers: {operation: () => ({status: 'payment_uncertain'})}, paymentService: () => ({protocolRecheck: assert.fail}),
    deliveryService: assert.fail, useRetainedPayment: () => true});
  assert.throws(() => recheck({operationId: 'purchase'}), {code: 'purchase_composition_invalid', details: {field: 'service.settleRetainedPayment'}});
});

test('both purchase transfer readers require the documented comparison on an included transfer', async () => {
  let seen;
  const observe = () => seen;
  const reads = paymentReaders({getTransaction: assert.fail, observeTransfer: observe, observePurchaseTransfer: observe, observeRetainedTransfer: observe});
  for (const read of [reads.observePurchaseTransfer, reads.observeRetainedTransfer]) {
    const included = {status: 'included'};
    for (seen of [included, Object.assign(Object.create({sourceDisposition: 'included'}), included),
      {...included, get sourceDisposition() { return assert.fail('an accessor was read'); }},
      ...[null, undefined, '', 1, true, 'unknown', 'Included', ['included']].map(sourceDisposition => ({...included, sourceDisposition}))]) {
      assert.deepEqual(await read(), {status: 'unavailable', reason: 'no signed copy to compare with'});
      assert.equal(await reads.observeTransfer(), seen);
    }
    for (seen of [{status: 'pending'}, {...included, sourceDisposition: 'failed'}, {...included, sourceDisposition: 'included'}]) {
      assert.equal(await read(), seen);
    }
  }
});

test('journal registration immediately follows the factory, stop and lock check', () => {
  const source = readFileSync(new URL(runtime), 'utf8');
  assert.match(source, /requireJournalReady\(closer, guards, journal\);\s*const tie = nodeWallet\.tieBuyerJournal\(/);
  const check = (closed, stop, lost) => requireJournalReady({closing: () => closed}, {stopCheck: () => stop}, {isLockLost: () => lost});
  assert.throws(() => check(true, false, false), {code: 'purchase_composition_closed'});
  assert.throws(() => check(false, true, false), {code: 'writes_stopped'});
  assert.throws(() => check(false, false, true), {code: 'writes_stopped'});
  assert.doesNotThrow(() => check(false, false, false));
});
