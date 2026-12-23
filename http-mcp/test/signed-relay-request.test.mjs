import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { canonicalize } from '@kynesyslabs/dacs';
import { createSdkWalletSession } from '../public/portal/embedded-wallet/sdk-provider.mjs';
import * as relay from '../src/wallet/signed-relay-request.mjs';
import { startHarness } from './helpers/harness.mjs';
import { installLoopbackOnlyGuard } from './helpers/embedded-wallet-flow-fixtures.mjs';
import { startAnchorFixture, anchorRequest, memoryAnchorJournal, digest } from './helpers/dacs-storage-anchor-wallet-fixture.mjs';
import { BUYER, OTHER_WALLET, TX_HASH, START } from './helpers/relay-world.mjs';

installLoopbackOnlyGuard();
globalThis.window ??= globalThis;
globalThis.document ??= { baseURI: 'http://127.0.0.1/portal/assets/embedded-wallet/', currentScript: null };
globalThis.location ??= new URL('http://127.0.0.1/portal/assets/embedded-wallet/index.html');
const { Demos, Identities, validateMnemonic } = await import('../public/portal/embedded-wallet/demos-runtime.mjs');

const ok = { ok: true };
const refused = (reason) => ({ ok: false, cause: 'signed_relay_' + reason });
const mismatch = refused('request_mismatch');
const invalid = refused('body_invalid');
const badTransaction = refused('transaction_invalid');
const feeCeilingOs = '18000000000';
const transfer = { nonce: 3, to: OTHER_WALLET, amountOs: '2000000000', payloadDigest: TX_HASH };
const coordinate = { expectedNonce: 3, target: OTHER_WALLET.slice(2).toUpperCase(), amountOs: transfer.amountOs };
const rehash = (tx) => { tx.hash = digest(JSON.stringify(tx.content)); return tx; };

test('only the request checks are exported and invalid server arguments throw a typed error', () => {
  assert.deepEqual(Object.keys(relay).sort(), ['authenticateWallet', 'checkSizes', 'checkTransfer', 'compareCreate',
    'comparePayment', 'readBindingBody', 'readSignedTransaction', 'sameWallet']);
  const error = { name: 'TypeError', message: 'signed_relay_input_invalid' };
  for (const [name, check] of Object.entries(relay)) {
    if (name !== 'sameWallet') for (const options of [null, [], undefined, '']) assert.throws(() => check(options), error);
  }
  for (const check of [relay.compareCreate, relay.comparePayment]) {
    assert.throws(() => check({ wallet: BUYER, feeCeilingOs: 18 }), error);
    assert.throws(() => check({ wallet: null, feeCeilingOs }), error);
  }
  assert.throws(() => relay.authenticateWallet({ now: '0', wallet: BUYER }), error);
  assert.throws(() => relay.authenticateWallet({ now: START, wallet: false }), error);
});

test('wallet authentication accepts only the exact same-wallet header inside the window', () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const wallet = Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url').toString('hex');
  const address = '0x' + wallet.toUpperCase();
  assert.equal(relay.sameWallet(wallet, address), true);
  assert.equal(relay.sameWallet(address, '0X' + wallet), true);
  for (const other of [null, {}, 2, '0x' + address, OTHER_WALLET]) assert.equal(relay.sameWallet(address, other), false);
  assert.equal(relay.sameWallet(null, null), false);
  const identity = 'ed25519:' + address;
  const auth = (headers, extra) => relay.authenticateWallet({ headers, address, wallet, now: START, ...extra });
  const signHeaders = (timestamp) => ({
    identity, timestamp, signature: sign(null, Buffer.from(digest(identity + ':' + timestamp)), privateKey).toString('hex'),
  });
  const headers = signHeaders(String(START));
  for (const delta of [0, -120000, 120000]) {
    const timestamp = String(START + delta);
    const signed = signHeaders(timestamp);
    const expected = { ok: true, authHash: digest(identity + '\n' + timestamp), identity, timestamp };
    assert.deepEqual(auth(signed), expected);
    assert.deepEqual(auth({ ...signed, signature: Buffer.from(signed.signature, 'hex').toString('base64url') }), expected);
  }
  const headerError = refused('header_invalid');
  for (const name of Object.keys(headers)) {
    const partial = { ...headers };
    delete partial[name];
    assert.deepEqual(auth(partial), headerError);
    for (const value of [[headers[name]], headers[name] + ',' + headers[name], 'a'.repeat(513), 'é'.repeat(257)]) {
      assert.deepEqual(auth({ ...headers, [name]: value }), headerError);
    }
  }
  for (const extra of [{ wallet: OTHER_WALLET }, { address: wallet }, { address: 1 }]) assert.deepEqual(auth(headers, extra), headerError);
  assert.deepEqual(auth(null), headerError);
  assert.deepEqual(auth({ ...headers, identity: 'ed25519:' + wallet }), headerError);
  for (const timestamp of ['01', '-1', '+1', '1.0', 'abc', '1'.repeat(17), String(START - 120001), String(START + 120001)]) {
    assert.deepEqual(auth(signHeaders(timestamp)), refused('timestamp_invalid'));
  }
  const other = generateKeyPairSync('ed25519');
  const message = Buffer.from(digest(identity + ':' + headers.timestamp));
  const signature = sign(null, message, other.privateKey).toString('hex');
  assert.deepEqual(auth({ ...headers, signature }), refused('signature_invalid'));
  assert.deepEqual(auth({ ...headers, signature: 'invalid' }), refused('signature_invalid'));
  assert.deepEqual(auth({ ...headers, timestamp: String(START + 1) }), refused('signature_invalid'));
});

function payment(amount = 2) {
  const wallet = BUYER, to = OTHER_WALLET;
  const content = {
    type: 'native', from: wallet, to, amount, nonce: 3, timestamp: START,
    data: ['native', { nativeOperation: 'send', args: [to, amount] }],
    transaction_fee: { network_fee: 0, rpc_fee: 0, additional_fee: 0, rpc_address: null },
  };
  const transaction = { content, signature: null, hash: '', status: '', blockNumber: null };
  const payload = JSON.stringify(transaction);
  const edit = (operation, account, value, type = 'balance') =>
    ({ type, operation, account, amount: value, txhash: '', isRollback: false });
  content.from_ed25519_address = wallet;
  content.reference_block = 41;
  content.gcr_edits = [edit('remove', wallet, amount), edit('add', to, amount),
    edit('remove', wallet, typeof amount === 'string' ? '1000000000' : 1), edit('add', wallet, 1, 'nonce')];
  content.transaction_fee.network_fee = 1;
  transaction.signature = { type: 'ed25519', data: 'fixture' };
  return { transaction: rehash(transaction), payload, expectedNonce: 3, wallet, feeCeilingOs };
}

function changed(input, change) {
  const copy = structuredClone(input);
  const { content } = copy.transaction;
  change(content, content.gcr_edits);
  rehash(copy.transaction);
  return copy;
}

// A native send signed by the bundled SDK itself; only the node's answers are stand-ins.
async function signedPayment(postFork) {
  class Wallet extends Demos {
    async connect(url) { this.rpc_url = url; }
    async nodeCall(name) {
      if (name === 'getAddressNonce') return 2;
      if (name === 'getLastBlockNumber') return 41;
      if (name === 'getNetworkParameters') return { networkFee: 1, rpcFee: 2 };
      assert.equal(name, 'getNetworkInfo');
      return { chainId: 7, forks: { osDenomination: { activated: postFork }, signatureDomain: { activated: false } } };
    }
  }
  const demos = new Wallet();
  await demos.connect('http://127.0.0.1/');
  await demos.connectWallet(demos.newMnemonic(), { algorithm: 'ed25519' });
  const wallet = demos.getAddress(), to = OTHER_WALLET, amount = postFork ? '2000000000' : 2;
  const unsigned = { content: { type: 'native', from: wallet, to, amount, nonce: 3, timestamp: START,
    data: ['native', { nativeOperation: 'send', args: [to, amount] }],
    transaction_fee: { network_fee: 0, rpc_fee: 0, additional_fee: 0, rpc_address: null } },
  signature: null, hash: '', status: '', blockNumber: null };
  const payload = JSON.stringify(unsigned);
  const transaction = await demos.sign(structuredClone(unsigned), { nonce: 3 });
  return { transaction, payload, expectedNonce: 3, wallet, feeCeilingOs };
}

const recordHeight = (input, height) => {
  const field = Object.hasOwn(input, 'payload') ? 'payload' : 'requestBytes', stored = JSON.parse(input[field]);
  (stored.transaction ?? stored).content.reference_block = height;
  return { ...input, [field]: field === 'payload' ? JSON.stringify(stored) : canonicalize(stored) };
};

// The one rule for the block height the SDK signs, for payments and CREATEs alike.
function checkHeight(compare, input) {
  const height = input.transaction.content.reference_block;
  assert.ok(Number.isSafeInteger(height) && height > 0);
  assert.deepEqual(compare(input), ok, 'the SDK signed this height; the retained request names none');
  assert.deepEqual(compare(changed(input, (c) => { c.reference_block = 0; })), ok);
  assert.deepEqual(compare(changed(input, (c) => { delete c.reference_block; })), mismatch);
  for (const value of [-1, 0.5, String(height), Number.MAX_SAFE_INTEGER + 1, null, undefined, true, [height]]) {
    assert.deepEqual(compare(changed(input, (c) => { c.reference_block = value; })), mismatch, String(value));
  }
  for (const name of ['referenceBlock', 'expiry_block', 'chainId']) {
    assert.deepEqual(compare(changed(input, (c) => { c[name] = height; })), mismatch, name);
  }
  assert.deepEqual(compare(recordHeight(input, height)), ok);
  for (const other of [height + 1, height - 1, String(height), null]) {
    assert.deepEqual(compare(recordHeight(input, other)), mismatch, String(other));
  }
  assert.deepEqual(compare(changed(recordHeight(input, height), (c) => { delete c.reference_block; })), mismatch);
  const altered = structuredClone(input.transaction);
  altered.content.reference_block++;
  for (const body of [confirm(altered), broadcast(altered)]) assert.deepEqual(relay.readSignedTransaction({ body }), badTransaction);
}

test('payment and CREATE comparisons require the block height the SDK really signed and refuse any other form of it', async (t) => {
  for (const postFork of [true, false]) {
    const paid = await signedPayment(postFork);
    assert.equal(paid.transaction.content.reference_block, 41);
    acceptedForms(paid.transaction);
    checkHeight(relay.comparePayment, paid);
    const created = await acceptedCreate(t, postFork);
    for (const input of [created, agreementCreate(created)]) checkHeight(relay.compareCreate, input);
  }
});

test('payment comparison accepts the retained payload with only the permitted additions and refuses any other change', () => {
  assert.deepEqual(relay.checkTransfer({ transfer, coordinate }), ok);
  for (const patch of [{ nonce: 4 }, { to: BUYER }, { amountOs: '2' }, { payloadDigest: TX_HASH.toUpperCase() }]) {
    assert.deepEqual(relay.checkTransfer({ transfer: { ...transfer, ...patch }, coordinate }), invalid);
  }
  assert.deepEqual(relay.checkTransfer({}), invalid);
  for (const amount of [2, '2000000000']) {
    const input = payment(amount);
    const compare = (patch) => relay.comparePayment({ ...input, ...patch });
    assert.deepEqual(compare(), ok);
    assert.deepEqual(compare({ expectedNonce: 4 }), mismatch);
    assert.deepEqual(compare({ payload: '{' }), mismatch);
    assert.deepEqual(compare({ payload: '{}' }), mismatch);
    assert.deepEqual(compare(changed(input, (c) => {
      c.from = BUYER.slice(2).toUpperCase();
      c.to = OTHER_WALLET.slice(2);
      c.custom_charges = null;
    })), ok);
    for (const change of [
      (c) => { c.type = 'other'; }, (c) => { c.from = OTHER_WALLET; }, (c) => { c.to = BUYER; },
      (c) => { c.amount = amount === 2 ? '2000000000' : 2; }, (c) => { c.data[1].args[1] = 3; },
      (c) => { c.nonce++; }, (c) => { c.timestamp++; }, (c) => { c.extra = null; },
      (c) => { c.custom_charges = []; }, (c) => { c.from_ed25519_address = OTHER_WALLET; },
      (c, edits) => edits.pop(), (c, edits) => edits.push(edits[0]), (c, edits) => edits.reverse(),
      (c, edits) => { edits[0].extra = false; }, (c, edits) => { delete edits[1].txhash; },
      (c, edits) => { edits[0].isRollback = true; }, (c, edits) => { edits[1].account = BUYER; },
      (c, edits) => { edits[0].amount = '2000000001'; }, (c, edits) => { edits[1].amount = '1999999999'; },
      (c, edits) => { edits[2].amount = 2; }, (c, edits) => { edits[3].amount = '1'; },
    ]) assert.deepEqual(compare(changed(input, change)), mismatch, String(change));
  }
});

const confirm = (transaction) => ({ method: 'execute', params: [{ extra: 'confirmTx', data: transaction }] });
const broadcast = (transaction, valid = true) => ({
  method: 'execute', params: [{ extra: 'broadcastTx', data: { response: { data: { valid, transaction } } } }],
});

function acceptedForms(transaction) {
  for (const body of [confirm(transaction), broadcast(transaction)]) {
    assert.deepEqual(relay.readSignedTransaction({ body }), { ok: true, phase: body.params[0].extra, transaction, hash: transaction.hash });
  }
}

test('each signed phase body has one accepted shape and the confirmation envelope carries the same signed transaction', () => {
  const bind = { address: BUYER, phase: 'bind' };
  const signature = { ...bind, phase: 'signature', binding: {} };
  const claim = { ...bind, phase: 'broadcast', leaseId: 'a'.repeat(32), hash: TX_HASH };
  for (const body of [bind, signature, { ...signature, transfer }, claim]) {
    assert.deepEqual(relay.readBindingBody({ body }), { ok: true, binding: null, transfer: null, leaseId: null, hash: null, ...body });
    for (const extra of ['failedNonceFence', 'consumedByHash', 'unknown']) {
      assert.deepEqual(relay.readBindingBody({ body: { ...body, [extra]: false } }), invalid);
    }
  }
  for (const phase of [undefined, 'release', 'readback', 'execute', 'unknown']) {
    assert.deepEqual(relay.readBindingBody({ body: { ...bind, phase } }), refused('phase_refused'));
  }
  for (const body of [{ ...bind, address: 1 }, { ...signature, binding: [] }, { ...signature, transfer: null },
    { ...signature, transfer: { ...transfer, extra: 1 } }, { ...signature, transfer: { ...transfer, payloadDigest: 'a' } },
    { ...signature, transfer: { ...transfer, payloadDigest: TX_HASH.toUpperCase() } },
    { ...signature, transfer: { ...transfer, amountOs: 1 } }, { ...signature, transfer: { ...transfer, nonce: '3' } },
    { ...claim, leaseId: 'a' }, { ...claim, leaseId: 'A'.repeat(32) }, { ...claim, hash: TX_HASH.toUpperCase() },
    { ...claim, hash: '1' }, { ...bind, phase: 'broadcast' }]) assert.deepEqual(relay.readBindingBody({ body }), invalid);
  const { transaction } = payment();
  acceptedForms(transaction);
  for (const body of [null, { method: 'execute' }, { ...confirm(transaction), method: 'nodeCall' },
    { method: 'execute', params: [{ extra: 'other' }] }]) {
    assert.deepEqual(relay.readSignedTransaction({ body }), refused('phase_refused'));
  }
  for (const body of [broadcast(transaction, false), broadcast(transaction, 1), broadcast({ ...transaction, hash: TX_HASH }),
    broadcast({ ...transaction, content: { ...transaction.content, amount: 4 } }), confirm(null)]) {
    assert.deepEqual(relay.readSignedTransaction({ body }), badTransaction);
  }
});

test('oversized signed bodies and retained requests are refused before any comparison', () => {
  const limit = 65536;
  assert.deepEqual(relay.checkSizes({ rawBody: null }), ok);
  for (const bytes of [(n) => 'é'.repeat(n >> 1) + 'x'.repeat(n % 2), Buffer.alloc, (n) => new Uint8Array(n)]) {
    const exact = bytes(limit), over = bytes(limit + 1);
    assert.deepEqual(relay.checkSizes({ rawBody: exact, retainedRequest: exact }), ok);
    assert.deepEqual(relay.checkSizes({ rawBody: over, retainedRequest: over }), refused('body_too_large'));
    assert.deepEqual(relay.checkSizes({ rawBody: exact, retainedRequest: over }), refused('request_too_large'));
  }
  for (const args of [{ rawBody: {} }, { retainedRequest: 1 }]) assert.deepEqual(relay.checkSizes(args), invalid);
});

test('a signed transaction whose hash is not the digest of its exact content is refused', () => {
  const { transaction } = payment();
  acceptedForms(transaction);
  for (const change of [
    (tx) => { tx.content.nonce++; },
    (tx) => { tx.content = Object.fromEntries(Object.entries(tx.content).reverse()); },
    (tx) => { tx.hash = tx.hash.toUpperCase(); }, (tx) => { delete tx.signature; },
    (tx) => { tx.signature.type = 'other'; }, (tx) => { tx.signature.data = 0; },
  ]) {
    const copy = structuredClone(transaction);
    change(copy);
    assert.deepEqual(relay.readSignedTransaction({ body: confirm(copy) }), badTransaction);
  }
});

async function acceptedCreate(t, postFork, bytes) {
  const chain = await startAnchorFixture({ postFork });
  let harness;
  t.after(() => harness ? harness.close() : chain.close());
  harness = await startHarness({ chain, env: { DACS_EMBEDDED_WALLET_WRITES: 'simulated-loopback' } });
  const network = harness.config.chain.network;
  const session = createSdkWalletSession({
    DemosCtor: Demos, IdentitiesCtor: Identities, validateMnemonic, anchorJournal: memoryAnchorJournal(),
    transactionTransport: { profile: 'simulated-loopback', network, rpcUrl: harness.origin + '/portal/api/wallet-rpc' },
    approve: async () => true,
  });
  t.after(() => session.lock());
  const { address: wallet } = await session.create();
  let request = anchorRequest(wallet, network);
  if (bytes) {
    const artifact = { artifactType: 'Agreement', body: '', jobId: request.jobId };
    artifact.body += 'a'.repeat(bytes - Buffer.byteLength(canonicalize(artifact)));
    assert.equal(Buffer.byteLength(canonicalize(artifact)), bytes);
    request = anchorRequest(wallet, network, { artifact });
  }
  const requestBytes = canonicalize(request);
  const answer = await session.request({ method: 'sendTransaction', params: [request] });
  assert.equal(answer.success, true, [bytes, answer.error?.code, answer.error?.message].join(' '));
  const [transaction] = chain.record.accepted;
  const { gcr_edits: edits } = transaction.content;
  assert.deepEqual(edits.map((e) => e.type), ['balance', 'storageProgram', 'balance', 'nonce']);
  assert.equal(request.transaction.content.amount, 0);
  assert.equal(transaction.content.amount, postFork ? '0' : 0);
  assert.equal(edits[2].amount, postFork ? '1000000000' : 1);
  assert.equal(edits[3].amount, 1);
  return { transaction, requestBytes, wallet, feeCeilingOs };
}

test('payment and create fee checks add the three signed fee members and refuse a total above the ceiling', async (t) => {
  for (const [compare, input] of [[relay.comparePayment, payment(20)], [relay.compareCreate, await acceptedCreate(t, true)]]) {
    const withFees = (patch, omit) => compare(changed(input, (c) => {
      c.transaction_fee = { network_fee: 6, rpc_fee: '6000000000', additional_fee: 6, rpc_address: null, ...patch };
      if (omit) delete c.transaction_fee[omit];
    }));
    assert.deepEqual(withFees({}), ok);
    const zeroFees = changed(input, (c) => {
      c.transaction_fee = { network_fee: 0, rpc_fee: 0, additional_fee: 0, rpc_address: null };
    });
    assert.deepEqual(compare({ ...zeroFees, feeCeilingOs: '0' }), ok);
    for (const patch of [{ rpc_fee: '6000000001' }, { network_fee: 19 }, { additional_fee: 7 }, { rpc_fee: 19 }]) {
      assert.deepEqual(withFees(patch), refused('fee_refused'));
    }
    for (const key of ['network_fee', 'rpc_fee', 'additional_fee']) {
      assert.deepEqual(withFees({}, key), mismatch);
      for (const value of [-1, 0.1, null, false, '01', '-1', '+1', '1.0', 'x', Number.MAX_SAFE_INTEGER + 1]) {
        assert.deepEqual(withFees({ [key]: value }), refused('fee_refused'));
      }
    }
    assert.deepEqual(withFees({ extra: 0 }), mismatch);
    assert.deepEqual(withFees({ rpc_address: BUYER }), mismatch);
    assert.deepEqual(withFees({}, 'rpc_address'), mismatch);
  }
});

function checkCreate(input) {
  const before = JSON.stringify(input);
  acceptedForms(input.transaction);
  assert.deepEqual(relay.compareCreate(input), ok);
  assert.deepEqual(relay.compareCreate({ ...input, requestBytes: Buffer.from(input.requestBytes) }), ok);
  assert.deepEqual(relay.compareCreate({ ...input, requestBytes: new TextEncoder().encode(input.requestBytes) }), ok);
  assert.equal(JSON.stringify(input), before);
}

function agreementCreate(input) {
  const request = JSON.parse(input.requestBytes);
  request.kind = 'devnet-agreement-storage-create';
  request.profile = 'devnet-agreement';
  return { ...input, requestBytes: canonicalize(request) };
}

test('create comparison accepts retained Agreement bytes and refuses unrelated request kinds', async (t) => {
  for (const postFork of [true, false]) {
    const input = agreementCreate(await acceptedCreate(t, postFork));
    checkCreate(input);
    const request = JSON.parse(input.requestBytes);
    request.kind = 'devnet-settlement-evidence-storage-create';
    assert.deepEqual(relay.compareCreate({ ...input, requestBytes: canonicalize(request) }), mismatch);
  }
});

test('neither anchor nor Agreement CREATE permits a fourteenth null custom_charges member', async (t) => {
  for (const postFork of [true, false]) {
    const anchor = await acceptedCreate(t, postFork);
    for (const input of [anchor, agreementCreate(anchor)]) {
      const extra = changed(input, (content) => { content.custom_charges = null; });
      acceptedForms(extra.transaction);
      assert.deepEqual(relay.compareCreate(extra), mismatch);
    }
  }
});

function checkAmounts(input, nonzero) {
  const set = (content, value) => {
    if (value === undefined) delete content.amount;
    else content.amount = value;
  };
  for (const amount of [nonzero, undefined, null, false, '00', '+0', '0.0']) {
    const request = JSON.parse(input.requestBytes);
    set(request.transaction.content, amount);
    const requestBytes = canonicalize(request);
    const signed = changed(input, (c) => set(c, amount));
    assert.deepEqual(relay.compareCreate(signed), mismatch);
    assert.deepEqual(relay.compareCreate({ ...input, requestBytes }), mismatch);
    assert.deepEqual(relay.compareCreate({ ...signed, requestBytes }), mismatch);
  }
}

function checkCreateChanges(input) {
  const refuse = (edit) => assert.deepEqual(relay.compareCreate(changed(input, edit)), mismatch, String(edit));
  for (const edit of [
    (c) => { c.type = 'native'; }, (c) => { c.to += 'x'; }, (c) => { c.data[1].operation = 'UPDATE'; },
    (c) => { c.data[1].storageAddress += 'x'; }, (c) => { c.data[1].programName += 'x'; },
    (c) => { c.data[1].data.jobId += 'x'; }, (c) => { c.data[1].metadata.contentHash = TX_HASH; },
    (c) => { c.network += 'x'; }, (c) => { c.chainIdentity += 'x'; }, (c) => { c.nonce++; },
    (c) => { c.timestamp++; }, (c) => { c.from_ed25519_address = OTHER_WALLET; },
    (c) => { c.custom_charges = {}; }, (c) => { c.extra = true; },
    (c, e) => e.reverse(), (c, e) => e.push(e[0]), (c, e) => { e[2] = e[0]; e[2].amount = 2; },
    (c, e) => { e[0].amount = 0; }, (c, e) => { e[0].amount = 4; }, (c, e) => { e[2].amount = 2; },
    (c, e) => { e[3].amount = 2; }, (c, e) => { e[3].amount = '1'; }, (c, e) => { e[0].account = OTHER_WALLET; },
    (c, e) => { e[1].target += 'x'; }, (c, e) => { e[1].context.sender = OTHER_WALLET; },
    (c, e) => { e[1].context.operation = 'DELETE'; }, (c, e) => { e[1].context.data.variables = {}; },
    (c, e) => { e[1].context.data.metadata = {}; },
  ]) refuse(edit);
  for (let i = 0; i < 4; i++) {
    refuse((c, e) => e.splice(i, 1));
    refuse((c, e) => { e[i].isRollback = true; });
    refuse((c, e) => { e[i].isRollback = 0; });
    refuse((c, e) => { e[i].txhash = TX_HASH; });
    if (i < 3) refuse((c, e) => { [e[i], e[i + 1]] = [e[i + 1], e[i]]; });
  }
  for (const order of ['012', '021', '102', '120', '201', '210']) {
    refuse((c, e) => { c.gcr_edits = [...order].map((i) => e[i]); });
  }
  for (const pick of [(e) => e[0], (e) => e[1], (e) => e[1].context, (e) => e[1].context.data]) {
    refuse((c, e) => { pick(e).extra = 1; });
    refuse((c, e) => { delete pick(e)[Object.keys(pick(e))[0]]; });
  }
  const request = JSON.parse(input.requestBytes);
  request.owner += 'x';
  for (const requestBytes of [canonicalize(request), '{}', '{', null, input.requestBytes + ' ', Buffer.from([255])]) {
    assert.deepEqual(relay.compareCreate({ ...input, requestBytes }), mismatch);
  }
}

test('create comparison accepts the retained request with only the permitted additions and refuses any other change', async (t) => {
  for (const postFork of [true, false]) {
    const input = await acceptedCreate(t, postFork);
    checkCreate(input);
    checkAmounts(input, postFork ? '1' : 1);
    checkCreateChanges(input);
  }
  for (const [bytes, fee] of [[10239, 1], [10240, 1], [10241, 2], [20479, 2], [20480, 2], [20481, 3], [24576, 3]]) {
    const input = await acceptedCreate(t, true, bytes);
    assert.equal(input.transaction.content.gcr_edits[0].amount, String(fee * 1e9));
    checkCreate(input);
    for (const other of fee === 2 ? [1, 3] : [2]) {
      const wrong = changed(input, (c, e) => { e[0].amount = String(other * 1e9); });
      assert.deepEqual(relay.compareCreate(wrong), mismatch);
    }
    if (bytes === 10240 || bytes === 24576) {
      const request = JSON.parse(input.requestBytes);
      const artifact = request.transaction.content.data[1].data;
      // A one-byte increase with no change in string length crosses the fee tier or the cap.
      artifact.body = 'é' + artifact.body.slice(1);
      assert.equal(Buffer.byteLength(canonicalize(artifact)), bytes + 1);
      const updated = anchorRequest(input.wallet, request.network, { artifact });
      const larger = changed(input, (c, e) => {
        c.data = updated.transaction.content.data;
        e[1].context.data = { variables: c.data[1], metadata: c.data[1].metadata };
      });
      larger.requestBytes = canonicalize(updated);
      assert.deepEqual(relay.compareCreate(larger), mismatch);
      if (bytes === 10240) {
        const adjusted = changed(larger, (c, e) => { e[0].amount = '2000000000'; });
        assert.deepEqual(relay.compareCreate(adjusted), ok);
      }
    }
  }
});
