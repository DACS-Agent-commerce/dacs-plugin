import assert from 'node:assert/strict';
import { test } from 'node:test';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { createFetchedRequestCheck, proveRequestSpent } from '../src/sdk/fetched-request.mjs';
import { deliveryWorld } from './helpers/create-delivery-world.mjs';
import { testCreateAdmission } from './helpers/create-grant.mjs';

const pins = { network: 'testnet', chainIdentity: 'c1'.repeat(32) };
const planned = 7, storageAddress = 'stor-' + 'a'.repeat(40), payee = '0x' + '7'.repeat(64);

function signedTransaction(wallet, { nonce = planned, storage, portal, legacy }) {
  const from = wallet.address, to = storage ? 'stor-' + 'b'.repeat(40) : payee;
  const data = storage ? ['storageProgram', { operation: 'CREATE_STORAGE_PROGRAM', storageAddress: to }]
    : ['native', { nativeOperation: 'send', args: [to, '1'] }];
  const payload = { type: data[0], from, to, amount: storage ? '0' : '1', data, nonce, timestamp: 1_700_000_000_000,
    transaction_fee: { network_fee: '1', rpc_fee: '1', additional_fee: '0', rpc_address: null },
    ...(storage ? pins : {}) };
  const content = { ...(portal ? JSON.parse(canonicalize(payload)) : payload), from_ed25519_address: from,
    gcr_edits: [
      { type: 'balance', operation: 'remove', isRollback: false, account: from, txhash: '', amount: '1' },
      storage ? { type: 'storageProgram', target: to, isRollback: false, txhash: '', context: { operation: data[1].operation, sender: from } }
        : { type: 'balance', operation: 'add', isRollback: false, account: to, txhash: '', amount: '1' },
      { type: 'balance', operation: 'remove', isRollback: false, account: from, txhash: '', amount: '1000000000' },
      { type: 'nonce', operation: 'add', isRollback: false, account: from, txhash: '', amount: 1 },
    ], reference_block: 10 };
  if (legacy) {
    content.amount = 0;
    content.transaction_fee = { network_fee: 1, rpc_fee: 1, additional_fee: 0, rpc_address: null };
    for (const edit of content.gcr_edits) if (edit.type === 'balance') edit.amount = 1;
  }
  const hash = sha256Hex(JSON.stringify(content));
  return { hash, content, signature: { type: 'ed25519', data: wallet.signHex(hash) } };
}

async function purchase(t, { project, ...options }) {
  const w = deliveryWorld(), { delivery, wallet } = w;
  t.after(w.close);
  const content = { chainIdentity: pins.chainIdentity, nonce: planned, to: storageAddress, data: ['storageProgram', { storageAddress }] };
  await w.send({ ...w.request, transaction: { content } });
  const operationId = 'purchase', start = w.start();
  assert.ok(delivery.bindStart({ operationId, start }));
  const { mintRelay } = testCreateAdmission({ ...w, now: w.clock.now });
  delivery.claim({ operationId, start, consume() {}, mintRelay: () => mintRelay(operationId, start.expiresAt) });
  const fetched = delivery.unsignedRequest(operationId);
  assert.ok(fetched);

  const signed = signedTransaction(wallet, options), { hash } = signed;
  const body = { ...structuredClone(signed), blockNumber: 11, status: 'confirmed', attrs: {}, ed25519_signature: '' };
  project?.(body.content, hash);
  const reported = structuredClone(body);
  const answers = {
    getTransactionStatus: { state: 'included', blockNumber: 11, checkedThroughBlock: 12, resultCommittedInBlock: 12 },
    getTxByHash: body,
    getNetworkInfo: { forks: { osDenomination: { activated: true }, signatureDomain: { activated: false } } },
    getStorageProof: { asOfBlock: 12, proofs: [{ storageAddress, record: null }] },
  };
  const reads = [], source = { pins, close() {},
    chainReader: () => ({ findTransferAtNonce: async () => ({ status: 'found', hash }) }),
    readRpc: async (_, { params: [{ message }] }) => {
      reads.push(message);
      return { result: 200, response: answers[message] };
    } };
  const journal = { entries: async () => [], withWalletLock: (_, run) => run() };
  const check = createFetchedRequestCheck({ delivery, journalOf: () => journal, recorderOf: () => ({ resultHistory: async () => [] }),
    openSource: async () => source, stopped: () => false, now: w.clock.now });
  const proof = await proveRequestSpent({ ...fetched, source });
  const retired = await check.retireFetched(operationId);
  assert.deepEqual(body, reported);
  return { proof, retired, reads, hash, status: w.load().status, delivery, operationId };
}

for (const [field, options] of Object.entries({
  nonce: { nonce: planned - 1, project: c => { c.nonce = planned; } },
  to: { project: c => { c.to = '0x' + '8'.repeat(64); } },
  data: { project: c => { c.data[1].args[1] = '2'; } },
  from: { project: c => { c.from = payee; } },
  txhash: { project: c => { c.gcr_edits[0].txhash = 'd'.repeat(64); } },
  timestamp: { project: c => { c.timestamp = '0' + c.timestamp; } },
  'storage binding': { storage: true, project: c => { delete c.chainIdentity; } },
  'projected nonce': { nonce: planned - 1, project: (c, hash) => { fillHashes(c, hash); c.nonce = String(planned); } },
})) {
  test(`a fetched purchase stays open when the returned ${field} differs from the signed transaction`, async t => {
    const { proof, retired, reads, status, delivery, operationId } = await purchase(t, options);
    assert.deepEqual({ proof, retired, status }, { proof: null, retired: false, status: 'agreement_pending' });
    assert.ok(delivery.unsignedRequest(operationId));
    assert.equal(reads.filter(read => read === 'getTxByHash').length, 2);
    assert.ok(!reads.includes('getStorageProof'));
  });
}

function fillHashes(content, hash) {
  for (const edit of content.gcr_edits) edit.txhash = hash;
}

function storageExecution(c, hash) {
  fillHashes(c, hash);
  for (const key of ['nonce', 'timestamp', 'amount']) c[key] = String(c[key]);
  for (const key of ['network_fee', 'rpc_fee', 'additional_fee']) c.transaction_fee[key] = String(c.transaction_fee[key]);
  for (const edit of c.gcr_edits) if (Object.hasOwn(edit, 'amount')) edit.amount = String(edit.amount);
  delete c.network;
  delete c.chainIdentity;
}

for (const [form, options] of Object.entries({
  'signed content with block metadata': {},
  'filled edit hashes': { project: fillHashes },
  'native execution fields': { project(c, hash) {
    fillHashes(c, hash);
    c.nonce = String(c.nonce);
    c.timestamp = String(c.timestamp);
    c.amount = Number(c.amount);
    for (const key of ['network_fee', 'rpc_fee', 'additional_fee']) c.transaction_fee[key] = Number(c.transaction_fee[key]);
  } },
  'storage execution fields': { storage: true, project: storageExecution },
  'a retained portal CREATE': { storage: true, portal: true, project: storageExecution },
  'legacy storage amounts': { storage: true, legacy: true, project: storageExecution },
})) {
  test(`the signed transaction proves the fetched request spent with ${form}`, async t => {
    const { proof, retired, hash, delivery, operationId } = await purchase(t, options);
    assert.deepEqual(proof, { nonce: { planned, transaction: { hash, blockNumber: 11 } }, absence: { storageAddress, blockNumber: 12 } });
    assert.equal(retired, true);
    assert.equal(delivery.forOperation(operationId).retirement, 'retired');
    assert.equal(delivery.unsignedRequest(operationId), null);
  });
}
