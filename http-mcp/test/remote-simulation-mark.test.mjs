// The simulation response header counts only for loopback RPC endpoints using the shared isLoopbackRpc rule.
// A marked response from a remote node neither poisons networkIdentity until restart nor lets an invalid answer pass;
// a marked response from a loopback node still labels the reader simulated-fixture.
import test from 'node:test';
import assert from 'node:assert/strict';
import './helpers/lift-purchase-hold.mjs';
import './helpers/purchase-admission-hook.mjs';

const { TP1_APPROVED_IDENTITY_RECORD } = await import('@kynesyslabs/dacs/wire');
const { createAgreementCreateEvidenceRouter } = await import('../src/portal/agreement-create-evidence.mjs');
const { createAgreementCreateRouter } = await import('../src/portal/agreement-create-routes.mjs');
const { createPortalRouter } = await import('../src/portal/routes.mjs');
const { admittedSessionWorld } = await import('./helpers/admitted-session.mjs');
const { NODE_ORIGIN, tp1Node } = await import('./helpers/switch-on-world.mjs');

const GENESIS = TP1_APPROVED_IDENTITY_RECORD.chainIdentity;
const LOOPBACK = 'https://127.0.0.1:9';

function markedNode() {
  const base = tp1Node();
  const state = { markNextBlock: false, markNextParams: false, badGenesis: false, markAll: false };
  const fetch = async (input, init) => {
    const body = init?.body ? JSON.parse(init.body) : null;
    const message = body?.method === 'nodeCall' ? body?.params?.[0]?.message : null;
    if (message === 'getBlockByNumber' && body?.params?.[0]?.data?.blockNumber === 0 && (state.markNextBlock || state.badGenesis)) {
      const marked = state.markNextBlock;
      state.markNextBlock = false;
      const hash = state.badGenesis ? 'f'.repeat(64) : GENESIS;
      const headers = { 'content-type': 'application/json', ...(marked ? { 'x-dacs-simulation': 'fixture' } : {}) };
      return new Response(JSON.stringify({ result: 200, response: { number: 0, status: 'confirmed', hash, content: {} } }), { status: 200, headers });
    }
    const upstream = await base.fetch(input, init);
    if (state.markAll) {
      const headers = new Headers(upstream.headers);
      headers.set('x-dacs-simulation', 'fixture');
      return new Response(upstream.body, { status: upstream.status, statusText: upstream.statusText, headers });
    }
    if (state.markNextParams && message === 'getNetworkParameters') {
      state.markNextParams = false;
      const headers = new Headers(upstream.headers);
      headers.set('x-dacs-simulation', 'fixture');
      return new Response(upstream.body, { status: upstream.status, statusText: upstream.statusText, headers });
    }
    return upstream;
  };
  return { ...base, state, fetch };
}

test('a remote node sending one marked answer does not poison networkIdentity or restartParts.chain, and a wrong genesis still fails', async (t) => {
  const node = markedNode();
  const w = await admittedSessionWorld(t, { node });
  const { chain, switchOn } = w.h.app.services;
  // First answer carries x-dacs-simulation; remote mark is ignored so identity check succeeds and mode stays public-chain-read.
  node.state.markNextBlock = true;
  assert.deepEqual(await chain.networkIdentity(), { mode: 'public-chain-read', identity: GENESIS });
  assert.equal(chain.evidenceMode, 'public-chain-read');
  // Second normal answer also succeeds.
  assert.deepEqual(await chain.networkIdentity(), { mode: 'public-chain-read', identity: GENESIS });
  assert.equal(chain.evidenceMode, 'public-chain-read');
  // Marked answer through owner.fetchImpl on remote node does not mark restartParts.chain simulated.
  node.state.markNextParams = true;
  const ownerRes = await switchOn.owner.fetchImpl(`${NODE_ORIGIN}/`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ method: 'nodeCall', params: [{ message: 'getNetworkParameters', data: {} }] }),
  });
  assert.equal(ownerRes.status, 200);
  assert.equal(switchOn.restartParts.chain.evidenceMode, 'public-chain-read');

  // A remote marked answer with a wrong genesis hash is still rejected by the pinned identity check.
  node.state.markNextBlock = true;
  node.state.badGenesis = true;
  await assert.rejects(chain.networkIdentity(), { code: 'network_identity_mismatch' });
  assert.equal(chain.evidenceMode, 'public-chain-read');
});

for (const remote of [true, false]) test(`the nonce that the evidence route reads is ${remote ? 'observed' : 'unavailable'} when ${remote ? 'a remote' : 'a loopback'} node marks its answers`, async (t) => {
  const node = markedNode(), wallet = `0x${'1'.repeat(64)}`, chain = { network: TP1_APPROVED_IDENTITY_RECORD.network, chainIdentity: GENESIS };
  let read;
  const routerFactories = { portal: createPortalRouter, agreementCreate: createAgreementCreateRouter,
    evidence(options) { read = options.readRetirementNonce; return createAgreementCreateEvidenceRouter(options); } };
  const nonceOr = (input, init) => (JSON.parse(init.body).params[0].message === 'getAddressNonce' ? Response.json({ result: 200, response: 3 }) : node.fetch(input, init));
  const origin = remote ? NODE_ORIGIN : LOOPBACK;
  await admittedSessionWorld(t, { node, settings: { chain: { rpcUrl: origin, network: chain.network, timeoutMs: 10_000 } },
    appOptions: { routerFactories, fetchImpl: (input, init) => (new URL(input instanceof Request ? input.url : input).origin === origin ? nonceOr(input, init) : fetch(input, init)) } });
  assert.deepEqual(await read({ ...chain, wallet }), { status: 'observed', nonce: 3 }, 'without a mark');
  node.state.markAll = true;
  assert.deepEqual(await read({ ...chain, wallet }), remote ? { status: 'observed', nonce: 3 } : { status: 'unavailable' });
  node.state.markAll = false;
  node.state.badGenesis = true;
  assert.deepEqual(await read({ ...chain, wallet }), { status: 'unavailable' }, 'another genesis hash');
});

test('a loopback node sending a marked answer marks chain and restartParts simulated-fixture', async (t) => {
  const node = markedNode();
  const w = await admittedSessionWorld(t, {
    node,
    settings: { chain: { rpcUrl: LOOPBACK, network: TP1_APPROVED_IDENTITY_RECORD.network, timeoutMs: 10_000 } },
    appOptions: { fetchImpl: (input, init) => (new URL(input instanceof Request ? input.url : input).origin === LOOPBACK ? node.fetch(input, init) : fetch(input, init)) },
  });
  const { chain, switchOn } = w.h.app.services;
  node.state.markNextBlock = true;
  await assert.rejects(chain.networkIdentity(), { code: 'network_identity_mismatch' });
  assert.equal(chain.evidenceMode, 'simulated-fixture');
  node.state.markNextParams = true;
  await switchOn.owner.fetchImpl(`${LOOPBACK}/`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ method: 'nodeCall', params: [{ message: 'getNetworkParameters', data: {} }] }),
  });
  assert.equal(switchOn.restartParts.chain.evidenceMode, 'simulated-fixture');
});
