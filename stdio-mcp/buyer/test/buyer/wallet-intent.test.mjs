import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {canonicalize, contentHash, sha256Hex} from '@kynesyslabs/dacs/canonical';
import {osToDem} from '../../../dist/amount.js';
import {SpendLedger} from '../../../dist/spend.js';
import {buildStorageProgramCreatePayload, storageFeeOs} from '../../../dist/storage_tx.js';
import {createPurchaseJournal} from '../../src/journal.mjs';
import {MAX_PRICE_OS} from '../../src/protocol-contract.mjs';
import {createReservationLane} from '../../src/reservation-lane.mjs';
import {DEM, makeIntent} from './wallet-worker.mjs';

import {captureIntent, transportFor} from '../../src/wallet.mjs';

const address = '0x' + 'b'.repeat(64), another = '0x' + 'e'.repeat(64);
const binding = Object.freeze({chainIdentity: 'c'.repeat(64)});
const callback = Object.freeze({
  kind: 'devnet-agreement-storage-create', network: 'demos-testnet', artifactKind: 'Agreement',
  wallet: address, nonce: 4, observedNonce: 4, networkBinding: binding, chainIdentity: binding.chainIdentity,
});
function preview(changes = {}, request = {}) {
  return Object.freeze({
    content: Object.freeze({address, method: 'sendTransaction', purpose: 'anchor', ...request, content: Object.freeze({...callback, ...changes})}),
    signedContent: Object.freeze({}), prepared: Object.freeze({}),
  });
}

test('captureIntent accepts the unchanged approved anchor and refuses each changed member', async t => {
  const terms = {price: {kind: 'fixed', currency: 'DEM', amount: '1'}, listingId: 'listing', version: 1, payee: '0x' + 'a'.repeat(64), expiresAt: 123456};
  const data = {agreement: 'café', jobId: 'job', signature: 'first'};
  const intent = makeIntent(terms, {data}), anchor = intent.writes[3];
  const transaction = {payload: anchor.payload};
  const view = {preparePaidWrite: t.mock.fn(async () => preview())};
  const transport = transportFor(await view.preparePaidWrite({method: 'sendTransaction', params: [transaction]}, {feeCeilingOs: '300000000'}));
  assert.deepEqual(view.preparePaidWrite.mock.calls.map(call => call.arguments), [
    [{method: 'sendTransaction', params: [{payload: anchor.payload}]}, {feeCeilingOs: '300000000'}],
  ]);
  assert.deepEqual(transport, {deployer: address, nonce: 4, networkBinding: binding});
  assert.equal(transport.networkBinding, binding);
  assert.ok(Object.isFrozen(transport));
  assert.deepEqual(captureIntent(intent, transport).material.anchorPayload, anchor.payload);
  const refused = {message: 'purchase_authority_refused'};
  for (const invalid of [undefined, binding, {content: null}, {content: {content: []}},
    preview({kind: 'native'}), preview({}, {method: 'sign'}), preview({artifactKind: 'Listing'}),
    preview({network: 'other'}), preview({wallet: another}), preview({observedNonce: 3}),
    preview({chainIdentity: 'f'.repeat(64)}), preview({chainIdentity: undefined, networkBinding: {}}),
    preview({chainIdentity: 'C'.repeat(64), networkBinding: {chainIdentity: 'C'.repeat(64)}})])
    assert.throws(() => transportFor(invalid), refused);
  const changedBinding = {chainIdentity: 'd'.repeat(64)};
  for (const changed of [preview({wallet: another}, {address: another}), preview({nonce: 5, observedNonce: 5}),
    preview({chainIdentity: changedBinding.chainIdentity, networkBinding: changedBinding})]) {
    const independent = transportFor(changed);
    assert.throws(() => captureIntent(intent, independent), refused);
  }
  const accessor = {...transport, get nonce() { throw Error('unexpected getter'); }};
  for (const invalid of [undefined, null, {}, {...transport, extra: true}, {...transport, [Symbol()]: 1}, accessor,
    {...transport, deployer: '0x' + 'B'.repeat(64)}, {...transport, deployer: address.slice(0, -1)},
    {...transport, nonce: 0}, {...transport, nonce: 1.5}, {...transport, networkBinding: null},
    {...transport, networkBinding: {}}, {...transport, networkBinding: {chainIdentity: 'x'.repeat(64)}}])
    assert.throws(() => captureIntent(intent, invalid), refused);
  assert.throws(() => captureIntent({get writes() { throw Error('intent cloned first'); }}), refused);

  // A top bit in one signed character, or a list holding the payee, is not the approved value.
  const identity = Buffer.from(intent.writes[1].bytes, 'hex');
  identity[identity.length - 1] |= 0x80;
  const highBit = structuredClone(intent);
  Object.assign(highBit.writes[1], {bytes: identity.toString('hex'), messageHash: createHash('sha256').update(identity).digest('hex')});
  for (const changed of [highBit, {...intent, payee: [intent.payee]}]) assert.throws(() => captureIntent(changed, transport), refused);

  function check(patch) {
    const changed = structuredClone(intent);
    Object.assign(changed.writes[3], patch);
    return captureIntent(changed, transport);
  }
  for (const bad of [{logicalAddress: 'dacs:agreement:other'}, {contentHash: 'e'.repeat(64)}, {envelopeHash: 'f'.repeat(64)},
    {createPayloadHash: '1'.repeat(64)}, {sizeBytes: anchor.sizeBytes + 1}, {maxFeeOs: (storageFeeOs(data) - 1n).toString()}, {maxFeeOs: (BigInt(anchor.maxFeeOs) + 1n).toString()}])
    assert.throws(() => check(bad), refused);
  for (const key of ['logicalAddress', 'contentHash', 'envelopeHash', 'sizeBytes']) assert.throws(() => check({[key]: undefined}), refused);

  // Rebuild the whole CREATE and its outer hash, leaving the approved members alone.
  function rebuilt({logicalAddress = anchor.logicalAddress, data: body = data, ...route}) {
    const payload = buildStorageProgramCreatePayload({...transport, ...route, logicalAddress, data: body,
      contentHash: contentHash(body), envelopeHash: sha256Hex(canonicalize(body))});
    return {payload, createPayloadHash: contentHash(payload), maxFeeOs: (storageFeeOs(body) + 300_000_000n).toString()};
  }
  const long = 'dacs:' + 'a'.repeat(508);
  const sameSize = {...data, jobId: 'new'}, signed = {...data, signature: 'firSt'};
  assert.equal(Buffer.byteLength(JSON.stringify(sameSize)), anchor.sizeBytes);
  assert.equal(contentHash(signed), anchor.contentHash);
  assert.notEqual(sha256Hex(canonicalize(signed)), anchor.envelopeHash);
  for (const change of [{logicalAddress: 'dacs:agreement:new'}, {deployer: another}, {nonce: 5}, {networkBinding: changedBinding},
    {data: sameSize}, {data: signed}, {logicalAddress: long}]) {
    const replacement = rebuilt(change);
    assert.throws(() => check(replacement), refused);
  }
  assert.throws(() => check({...rebuilt({logicalAddress: long}), logicalAddress: long}), refused);

  // Change one derived payload field alone, with an outer hash that matches it.
  const otherEnd = value => value.slice(0, -1) + (value.endsWith('0') ? '1' : '0');
  for (const field of ['programName', 'storageAddress']) {
    assert.equal(typeof anchor.payload[field], 'string', field);
    const payload = {...structuredClone(anchor.payload), [field]: otherEnd(anchor.payload[field])};
    assert.throws(() => check({payload, createPayloadHash: contentHash(payload)}), refused, field);
  }
});

test('a price one OS above the maximum is refused and nothing is reserved', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'price-limit-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const keystorePath = join(dir, 'wallet'), cap = 100n * DEM, clock = () => new Date('2028-02-28');
  writeFileSync(keystorePath, 'fixture');
  const journal = createPurchaseJournal({keystorePath}), ledger = new SpendLedger(dir, cap, clock);
  const lane = createReservationLane({ledger, journal, clock});
  await journal.open();
  const buy = priceOs => journal.withLock(async owner => {
    const price = {kind: 'fixed', currency: 'DEM', amount: osToDem(priceOs)};
    const intent = makeIntent({price, listingId: 'listing', version: 1, payee: '0x' + 'a'.repeat(64), expiresAt: 123456});
    const {amountOs, storageOs} = captureIntent(intent, transportFor(preview()));
    return lane.reserveForPurchase(owner, {purchaseId: 'purchase', priceOs: amountOs, storageReserveOs: storageOs});
  });
  await assert.rejects(buy(MAX_PRICE_OS + 1n), {message: 'purchase_authority_refused'});
  assert.equal(ledger.remainingToday(), cap);
  assert.deepEqual(JSON.parse(readFileSync(keystorePath + '.purchases.json', 'utf8')).reservations ?? [], []);
  assert.equal((await buy(MAX_PRICE_OS)).payment.parts.priceOs, MAX_PRICE_OS);
});
