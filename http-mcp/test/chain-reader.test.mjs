// The plugin's Demos chain reader: identity reads built here, the other reads from the client's public reader or a native transport's reader.
// Every node here is an in-process fetch stand-in on an .invalid host; nothing contacts a network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createDemosPublicChainReader } from '@kynesyslabs/dacs-client/substrate/demos';
import { DEMOS_CCI_RESPONSE_LIMITS } from '@kynesyslabs/dacs/identity';
import { createDemosChainReader, readNode } from '../src/sdk/chain-reader.mjs';

const RPC = 'https://node.chain.invalid';
const ADDR = `0x${'ab'.repeat(32)}`;
const GENESIS = 'cd'.repeat(32);
const EMPTY_IDENTITIES = { result: 200, response: { xm: {}, web2: {}, ud: [], pqc: {} } };
const PUBLIC_READS = ['readStorageProgram', 'getAddressBalance', 'getTransactionFees', 'networkIdentity', 'getAddressNonce', 'observePurchaseTransfer', 'observeTransfer', 'getTransaction', 'findTransferAtNonce'];
const json = (body, headers = {}) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json', ...headers } });

// Answers block 0 with the genesis hash and every getIdentities call with an empty identity set.
function nodeStandIn() {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url: String(url), headers: init.headers, body });
    if (body.method === 'gcr_routine') return json(EMPTY_IDENTITIES);
    return json({ result: 200, response: { number: 0, hash: GENESIS } });
  };
  return { calls, fetchImpl };
}

test('over the public chain reader, the reader offers its nine reads, getIdentities and the read metadata, and nothing that signs or sends', async () => {
  const node = nodeStandIn();
  const chainReads = createDemosPublicChainReader({ rpcUrl: RPC, network: 'testnet', pinnedIdentity: GENESIS, fetchImpl: node.fetchImpl });
  const reader = createDemosChainReader({ rpcUrl: RPC, network: 'testnet', fetchImpl: node.fetchImpl, chainReads });
  const functions = Object.keys(reader).filter((key) => typeof reader[key] === 'function').sort();
  assert.deepEqual(functions, [...PUBLIC_READS, 'getIdentities'].sort());
  assert.deepEqual([reader.network, reader.rpcOrigin, reader.pinnedIdentity, reader.evidenceMode], ['testnet', RPC, GENESIS, 'public-chain-read']);
  assert.ok(Object.isFrozen(reader));
  assert.deepEqual(await reader.networkIdentity(), { mode: 'public-chain-read', identity: GENESIS }, 'a delegated read answers from the public reader');
  assert.deepEqual(await reader.getIdentities(ADDR), EMPTY_IDENTITIES);
  assert.deepEqual(node.calls.at(-1).body, { method: 'gcr_routine', params: [{ method: 'getIdentities', params: [ADDR] }] });
});

test('chain reads missing any of the public reads are refused when the reader is built', () => {
  const complete = Object.fromEntries(PUBLIC_READS.map((name) => [name, async () => null]));
  for (const name of PUBLIC_READS) {
    const chainReads = { ...complete };
    delete chainReads[name];
    assert.throws(() => createDemosChainReader({ rpcUrl: RPC, network: 'testnet', chainReads }), (error) => error instanceof TypeError && error.message.includes(name), name);
  }
});

test('an identity read sends the unsigned SDK request shape and an answer marked simulated labels the reader simulated-fixture', async () => {
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push(init);
    return json(EMPTY_IDENTITIES, { 'x-dacs-simulation': 'fixture' });
  };
  const reader = createDemosChainReader({ rpcUrl: 'http://127.0.0.1:9/', network: 'demos-testnet', fetchImpl });
  assert.equal(reader.evidenceMode, 'public-chain-read');
  await reader.getIdentities(ADDR);
  assert.equal(reader.evidenceMode, 'simulated-fixture');
  assert.equal(reader.rpcOrigin, 'http://127.0.0.1:9');
  assert.deepEqual([seen[0].headers.identity, seen[0].headers.signature, seen[0].headers.timestamp], ['ed25519:', '', '']);
  assert.equal(seen[0].redirect, 'manual');
  assert.equal(seen[0].credentials, 'omit');
});

test('a remote RPC origin that marks its answers simulated stays a public chain read', async () => {
  const fetchImpl = async () => json(EMPTY_IDENTITIES, { 'x-dacs-simulation': 'fixture' });
  const reader = createDemosChainReader({ rpcUrl: RPC, network: 'demos-testnet', fetchImpl });
  await reader.getIdentities(ADDR);
  assert.equal(reader.evidenceMode, 'public-chain-read');
});

// Answers block 0 with the genesis hash, marked simulated.
const markedGenesis = async () => json({ result: 200, response: { number: 0, hash: GENESIS } }, { 'x-dacs-simulation': 'fixture' });
const isMismatch = (error) => error.code === 'network_identity_mismatch';

test('over the public chain reader on a remote RPC, a node answer marked simulated leaves the reader a public chain read', async () => {
  const chainReads = createDemosPublicChainReader({ rpcUrl: RPC, network: 'testnet', pinnedIdentity: GENESIS, fetchImpl: markedGenesis });
  const reader = createDemosChainReader({ rpcUrl: RPC, network: 'testnet', fetchImpl: markedGenesis, chainReads });
  await assert.rejects(reader.networkIdentity(), isMismatch);
  assert.deepEqual([chainReads.evidenceMode, reader.evidenceMode], ['simulated-fixture', 'public-chain-read']);
});

test('over the public chain reader on a loopback RPC, a node answer marked simulated labels the reader simulated-fixture', async () => {
  const rpcUrl = 'http://127.0.0.1:9/';
  const chainReads = createDemosPublicChainReader({ rpcUrl, network: 'testnet', pinnedIdentity: GENESIS, fetchImpl: markedGenesis });
  const reader = createDemosChainReader({ rpcUrl, network: 'testnet', fetchImpl: markedGenesis, chainReads });
  await assert.rejects(reader.networkIdentity(), isMismatch);
  assert.equal(reader.evidenceMode, 'simulated-fixture');
});

test('over the public chain reader, the reader names the public reader\'s transfer observer', () => {
  const chainReads = createDemosPublicChainReader({ rpcUrl: RPC, network: 'testnet', pinnedIdentity: GENESIS, fetchImpl: nodeStandIn().fetchImpl });
  const reader = createDemosChainReader({ rpcUrl: RPC, network: 'testnet', chainReads });
  assert.equal(typeof chainReads.observer, 'string');
  assert.equal(reader.observer, chainReads.observer);
});

test('an identity answer over the response byte limit is refused before it is decoded', async () => {
  const oversize = `{"result":200,"response":"${'x'.repeat(DEMOS_CCI_RESPONSE_LIMITS.maxEncodedBytes)}"}`;
  const fetchImpl = async () => new Response(oversize, { status: 200, headers: { 'content-type': 'application/json' } });
  const reader = createDemosChainReader({ rpcUrl: RPC, network: 'testnet', fetchImpl });
  await assert.rejects(reader.getIdentities(ADDR), (error) => error.kind === 'invalid' && /byte limit/.test(error.message));
});

test('an abort while readNode waits stops the read and settles nothing from it', async () => {
  const hash = 'a'.repeat(64);
  const makeWaiter = () => {
    const controller = new AbortController(), reason = new Error('stopped while waiting');
    let seenSignal, lateTimer, markEntered, settled = false;
    const entered = new Promise((resolve) => { markEntered = resolve; });
    const readRpc = (_path, _body, options) => {
      seenSignal = options?.signal;
      return new Promise((resolve, reject) => {
        const onAbort = () => { clearTimeout(lateTimer); reject(seenSignal.reason); };
        if (seenSignal?.aborted) { markEntered(); onAbort(); return; }
        seenSignal?.addEventListener('abort', onAbort, { once: true });
        lateTimer = setTimeout(() => { settled = true; resolve({ result: 200, response: { state: 'included', blockNumber: 1 } }); }, 100);
        markEntered();
      });
    };
    return { controller, reason, entered, readRpc, state: () => ({ seenSignal, settled }), cleanup: () => clearTimeout(lateTimer) };
  };

  const direct = makeWaiter();
  try {
    const pending = readNode({ readRpc: direct.readRpc }, 'getTransactionStatus', { hash }, direct.controller.signal);
    await direct.entered;
    direct.controller.abort(direct.reason);
    await assert.rejects(pending, (error) => error === direct.reason);
    assert.equal(direct.state().seenSignal, direct.controller.signal);
    assert.equal(direct.state().settled, false);
  } finally {
    direct.cleanup();
  }

  const wired = makeWaiter();
  let bodyCalls = 0;
  try {
    const seen = { status: 'included', execution: 'executed', txHash: hash, blockNumber: 1, includedAt: 1, nonce: 1, amountOs: '1', payer: ADDR, payee: ADDR };
    const chainReads = {
      ...Object.fromEntries(PUBLIC_READS.map((name) => [name, async () => null])),
      observePurchaseTransfer: async () => seen,
      getTransaction: async () => { bodyCalls += 1; return {}; },
    };
    const reader = createDemosChainReader({
      rpcUrl: RPC,
      network: 'testnet',
      chainReads,
      confirmedCopy: () => ({ content: {} }),
      transactionStatus: (txHash, options) => readNode({ readRpc: wired.readRpc }, 'getTransactionStatus', { hash: txHash }, options?.signal),
    });
    const pending = reader.observePurchaseTransfer(hash, { signal: wired.controller.signal });
    await wired.entered;
    wired.controller.abort(wired.reason);
    await assert.rejects(pending, (error) => error === wired.reason);
    assert.equal(wired.state().seenSignal, wired.controller.signal);
    assert.deepEqual([wired.state().settled, bodyCalls], [false, 0]);
  } finally {
    wired.cleanup();
  }
});
