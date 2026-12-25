import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createTestnetAdmission, DEC16_TESTNET } from '../../src/admission.mjs';
import { BLOCK_ONE_HASH } from '../helpers/block-one.mjs';

const source = new URL('../../src/chain-reader.mjs', import.meta.url);
const rpcUrl = 'https://rpc.invalid/node';
const address = '0x' + 'Ab'.repeat(32);
const locator = 'stor-' + 'a'.repeat(40);
const storage = 'getStorageProgram', nonce = 'getAddressNonce';
const reply = (response, result = 200) => Response.json({ result, response });
const refused = message => ({ name: 'Error', message });
let api, calls, admissions;
beforeEach(async () => {
  calls = [];
  admissions = 0;
  api = await import(source);
});
function reader(answer, options = {}) {
  const admission = { expected: { endpoint: rpcUrl }, async admit() { admissions++; return true; } };
  async function fetchImpl(url, request) {
    calls.push({ url, ...request });
    return answer(JSON.parse(request.body).params[0].message);
  }
  return api.createChainReader({ admission, rpcUrl, fetchImpl, ...options });
}
afterEach(() => {
  const ids = new Set();
  for (const { url, method, headers, body, signal, redirect, cache } of calls) {
    assert.equal(url, rpcUrl);
    assert.deepEqual({ method, headers, redirect, cache }, {
      method: 'POST', headers: { 'content-type': 'application/json' }, redirect: 'error', cache: 'no-store',
    });
    assert.ok(signal instanceof AbortSignal);
    const { message, muid } = JSON.parse(body).params[0];
    assert.ok([storage, nonce].includes(message));
    assert.match(muid, /^chain-[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/);
    ids.add(muid);
  }
  assert.equal(ids.size, calls.length);
});
function checkCall(message, data) {
  assert.equal(calls.length, 1);
  const body = JSON.parse(calls[0].body);
  assert.deepEqual(body, { method: 'nodeCall', params: [{ message, data, muid: body.params[0].muid }] });
}

test('storageRead sends one getStorageProgram call and returns only storageAddress and data', async () => {
  const record = { storageAddress: 'stored', data: { price: 2 } };
  const chain = reader(() => reply(calls.length === 1 ? { ...record, owner: 'ignored' } : {}));
  for (const bad of [null, [locator], '', 'x'.repeat(257)]) await assert.rejects(chain.storageRead(bad), refused('storage_locator_invalid'));
  assert.deepEqual([admissions, calls.length], [0, 0]);
  const result = await chain.storageRead(locator);
  checkCall(storage, { storageAddress: locator });
  assert.ok(Object.isFrozen(result));
  assert.deepEqual(result, record);
  const longest = 'a'.repeat(256);
  assert.deepEqual(await chain.storageRead(longest), { storageAddress: longest, data: null });
});

test('storageRead returns null for a missing program and refuses a private one', async () => {
  const answers = [reply(null), reply(undefined), reply({}, 403), reply({}, 500)];
  const chain = reader(() => answers.shift());
  assert.equal(await chain.storageRead(locator), null);
  assert.equal(await chain.storageRead(locator), null);
  await assert.rejects(chain.storageRead(locator), refused('storage_read_denied'));
  await assert.rejects(chain.storageRead(locator), refused('storage_read_failed'));
  assert.deepEqual([admissions, calls.length], [4, 4]);
});

test('addressInfo reads the exact nonce with getAddressNonce and refuses a balance-only or malformed answer', async t => {
  let response = 7;
  const chain = reader(message => reply(message === 'getAddressInfo' ? { balance: '1' } : response));
  for (const bad of [null, [address], address.slice(2), address.slice(1), address.slice(0, -1), address + 'a', '0x' + 'g'.repeat(64)])
    await assert.rejects(chain.addressInfo(bad), refused('address_invalid'));
  assert.deepEqual([admissions, calls.length], [0, 0]);
  const result = await chain.addressInfo(address);
  checkCall(nonce, { address });
  assert.ok(Object.isFrozen(result));
  assert.deepEqual(result, { address, nonce: 7 });
  for (response of [0, Number.MAX_SAFE_INTEGER, { nonce: 7, balance: '1' }])
    assert.deepEqual(await chain.addressInfo(address), { address, nonce: response.nonce ?? response });
  for (response of [-1, 1.5, '7', 'abc', Number.MAX_SAFE_INTEGER + 1, null, undefined, {}, { balance: '1' }, { nonce: '7' }])
    await assert.rejects(chain.addressInfo(address), refused('address_info_malformed'));
  await assert.rejects(reader(() => reply(7, 403)).addressInfo(address), refused('address_info_failed'));
  const parse = JSON.parse;
  t.mock.method(JSON, 'parse', text => parse(text, (key, value) => key === 'response' ? Object.create(value) : value));
  response = { nonce: 7 };
  await assert.rejects(chain.addressInfo(address), refused('address_info_malformed'));
  assert.ok(calls.every(call => JSON.parse(call.body).params[0].message === nonce));
});

test('every read waits for testnet admission and makes no fetch when admission refuses', async () => {
  const failure = Error('testnet_admission_refused');
  let gate;
  const chain = reader(() => reply(7), { admission: { expected: { endpoint: rpcUrl }, admit: () => gate.promise } });
  for (const value of [failure, false, undefined, 1, 'true', {}, true]) {
    gate = Promise.withResolvers();
    const reads = [chain.addressInfo(address), chain.storageRead(locator)];
    await Promise.resolve();
    assert.equal(calls.length, 0);
    if (value === failure) gate.reject(failure); else gate.resolve(value);
    if (value === true) await Promise.all(reads);
    else for (const read of reads) await assert.rejects(read, value === failure ? error => error === failure : refused(failure.message));
  }
  assert.equal(calls.length, 2);
});

test('an admission for a different node is refused before any read', async () => {
  const admit = async () => { admissions++; return true; };
  for (const expected of [undefined, null, {}, { endpoint: undefined }, { endpoint: 'https://rpc.invalid/' }, { endpoint: rpcUrl + '/' }, { endpoint: 'https://other.invalid/node' }])
    assert.throws(() => reader(() => reply(7), { admission: { expected, admit } }), refused('chain_admission_node_mismatch'));
  const other = createTestnetAdmission({ rpcUrl: 'https://other.invalid/node', fetchImpl: assert.fail });
  assert.throws(() => reader(() => reply(7), { admission: other }), refused('chain_admission_node_mismatch'));
  assert.deepEqual([admissions, calls.length], [0, 0]);
});

// The real admission and the real reader share one fake node, as the buyer does.
function testnetNode() {
  const messages = [], blocks = [
    { result: 400, response: 'error', extra: 'Block number not provided', require_reply: false },
    { result: 200, response: { id: 2, number: 1, hash: BLOCK_ONE_HASH, status: 'confirmed', content: { previousHash: DEC16_TESTNET.chainIdentity } } },
  ];
  const node = { messages, hold: null };
  node.fetchImpl = async (url, request) => {
    const { message, data } = JSON.parse(request.body).params[0];
    messages.push(message === 'getBlockByNumber' ? data.blockNumber : message);
    if (message === node.hold?.message) { node.hold.reached.resolve(); await node.hold.release.promise; }
    const answer = message === 'getBlockByNumber' ? blocks[data.blockNumber]
      : { result: 200, response: message === nonce ? 7 : { data: { price: 2 } } };
    const { status, headers, body } = Response.json(answer);
    return { url, status, headers, body, redirected: false };
  };
  node.holdAt = message => (node.hold = { message, reached: Promise.withResolvers(), release: Promise.withResolvers() });
  node.admission = createTestnetAdmission({ rpcUrl, fetchImpl: node.fetchImpl });
  node.chain = api.createChainReader({ admission: node.admission, rpcUrl, fetchImpl: node.fetchImpl });
  return node;
}

test('real admission: overlapping reads all succeed, each after its own check', async () => {
  const { chain, messages } = testnetNode();
  const [first, info, second] = await Promise.all([chain.storageRead(locator), chain.addressInfo(address), chain.storageRead('other')]);
  assert.deepEqual([first.data, info.nonce, second.data], [{ price: 2 }, 7, { price: 2 }]);
  for (const [message, count] of [[0, 3], [1, 3], [storage, 2], [nonce, 1]])
    assert.equal(messages.filter(sent => sent === message).length, count);
});

for (const stage of ['getBlockByNumber', storage]) {
  test(`real admission: a read held at ${stage} does not refuse the signature or broadcast fence`, async () => {
    const node = testnetNode(), saved = await node.admission.bind();
    const { reached, release } = node.holdAt(stage);
    const read = node.chain.storageRead(locator);
    await reached.promise;
    const fences = [node.admission.fences.beforeSignature(saved), node.admission.fences.beforeBroadcast(saved)];
    if (stage === storage) await Promise.all(fences);
    release.resolve();
    for (const fresh of await Promise.all(fences)) assert.equal(fresh.chainIdentity, DEC16_TESTNET.chainIdentity);
    assert.deepEqual((await read).data, { price: 2 });
    assert.equal(node.messages.filter(sent => sent === 0).length, 4);
  });
}

test('the reader accepts only a canonical https RPC URL and reads nothing from the environment', async () => {
  const previous = process.env.DEMOS_RPC_URL;
  process.env.DEMOS_RPC_URL = 'https://other.invalid/';
  try {
    for (const url of [null, new URL(rpcUrl), 'bad', 'http://rpc.invalid/', 'https://user@rpc.invalid/', 'https://:pass@rpc.invalid/',
      rpcUrl + '?q', rpcUrl + '#hash', rpcUrl + '?', rpcUrl + '#', 'https://RPC.invalid/', 'https://rpc.invalid'])
      assert.throws(() => reader(null, { rpcUrl: url }), refused('chain_rpc_url_invalid'));
    for (const options of [{ fetchImpl: null }, { admission: null }, { admission: { admit: true } }])
      assert.throws(() => reader(null, options), refused('chain_reader_config_invalid'));
    assert.equal(calls.length, 0);
    assert.equal(await reader(() => reply(null)).storageRead(locator), null);
    checkCall(storage, { storageAddress: locator });
  } finally {
    if (previous === undefined) delete process.env.DEMOS_RPC_URL; else process.env.DEMOS_RPC_URL = previous;
  }
});

test('one ten-second deadline covers headers and body and cancels a stalled body', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const nextTurn = () => new Promise(resolve => setImmediate(resolve));
  for (const [stall, timeoutMs] of [['headers', 20], ['body', undefined]]) {
    const headers = Promise.withResolvers(), started = Promise.withResolvers();
    const chunk = Promise.withResolvers(), reading = Promise.withResolvers();
    const stream = { read: t.mock.fn(() => { reading.resolve(); return chunk.promise; }), cancel: t.mock.fn(async () => {}) };
    const response = { status: 200, headers: new Headers(), body: { getReader: () => stream } };
    const chain = reader(() => { started.resolve(); return headers.promise; }, { timeoutMs });
    const read = chain.storageRead(locator);
    await started.promise;
    const { signal } = calls.at(-1);
    t.mock.timers.tick((timeoutMs ?? 10_000) - 1);
    if (stall === 'body') { headers.resolve(response); await reading.promise; }
    assert.equal(signal.aborted, false);
    t.mock.timers.tick(1);
    await assert.rejects(Promise.race([read, nextTurn()]), refused('chain_rpc_timeout'));
    assert.equal(signal.aborted, true);
    if (stall === 'body') assert.equal(stream.cancel.mock.callCount(), 1);
    headers.resolve(response);
    chunk.resolve({ value: Buffer.from('{"result":200}'), done: false });
    await nextTurn();
    assert.equal(stream.read.mock.callCount(), stall === 'body' ? 1 : 0);
    assert.equal(stream.cancel.mock.callCount(), 1);
  }
  assert.equal(await reader(() => reply(null)).storageRead(locator), null);
  t.mock.timers.tick(10_000);
  assert.equal(calls.at(-1).signal.aborted, false);
  assert.deepEqual([admissions, calls.length], [3, 3]);
});

test('a one-mebibyte body passes and one byte more is refused before decoding', async t => {
  const size = 1_048_576, bytes = Buffer.from('{"result":200}'.padEnd(size));
  assert.equal(await reader(() => new Response(bytes)).storageRead(locator), null);
  const decode = t.mock.method(TextDecoder.prototype, 'decode');
  for (const declared of [true, false]) {
    const chunks = [bytes, Buffer.of(32)];
    const cancel = t.mock.fn();
    const body = new ReadableStream({ pull(controller) { controller.enqueue(chunks.shift()); }, cancel }, { highWaterMark: 0 });
    const headers = declared ? { 'content-length': String(size + 1) } : {};
    await assert.rejects(reader(() => new Response(body, { headers })).storageRead(locator), refused('chain_rpc_too_large'));
    assert.equal(chunks.length, declared ? 2 : 0);
    assert.equal(cancel.mock.callCount(), 1);
    assert.equal(decode.mock.callCount(), 0);
  }
  await assert.rejects(reader(() => reply(7), { maxBytes: 4 }).addressInfo(address), refused('chain_rpc_too_large'));
});

test('redirects, bad statuses and malformed envelopes refuse closed', async () => {
  for (const status of [199, 300, 301, 404, 500, 200]) {
    const response = Object.defineProperty(reply(7), 'status', { value: status });
    Object.defineProperty(response, 'redirected', { value: status === 200 });
    await assert.rejects(reader(() => response).addressInfo(address), refused('chain_rpc_status'));
    assert.equal(response.bodyUsed, true);
  }
  await assert.rejects(reader(() => { throw Error('node detail'); }).addressInfo(address), refused('chain_rpc_status'));
  const broken = new ReadableStream({ start(controller) { controller.error(Error('node detail')); } });
  const invalidUtf8 = Buffer.from('{"result":200,"response":7,"extra":"\xff"}', 'latin1');
  for (const text of [invalidUtf8, broken, null, 'bad', 'null', '[]', '{}', '{"result":"200"}', '{"result":null}', '{"result":1e999}'])
    await assert.rejects(reader(() => new Response(text)).addressInfo(address), refused('chain_rpc_malformed'));
  assert.equal((await reader(() => Response.json({ result: 200, response: 7 }, { status: 201 })).addressInfo(address)).nonce, 7);
});

test('the reader exposes only storageRead and addressInfo and sends no other node message', async () => {
  assert.deepEqual(Object.keys(api), ['createChainReader']);
  const code = readFileSync(source, 'utf8');
  assert.doesNotMatch(code.replace(/import\s*\{[^}]+\}\s*from\s*['"]node:crypto['"]/g, ''), /\bimport\b|\bprocess\.env/);
  for (const value of [7, 9]) {
    const chain = reader(message => reply(message === nonce ? value : { data: value }));
    assert.ok(Object.isFrozen(chain));
    assert.deepEqual(Reflect.ownKeys(chain).sort(), ['addressInfo', 'storageRead']);
    const [info, record] = await Promise.all([chain.addressInfo(address), chain.storageRead(locator)]);
    assert.deepEqual([info.nonce, record.data], [value, value]);
  }
  assert.deepEqual([admissions, calls.length], [4, 4]);
});
