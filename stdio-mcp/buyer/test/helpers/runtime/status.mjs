import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { stepFeeCeilings } from '../../../src/fee-ceilings.mjs';
const { env, coords, heldId, trustedNode, approvalOrigin } = JSON.parse(process.argv[2]);
let factoryCreates = 0, getCalls = 0, closeCalls = 0, published = false, closed = false, capturedSeams = null, createdFactory = null;
const adapterCalls = [];
const fakeAdapter = {
  async buy(arg) { adapterCalls.push(['buy', this === fakeAdapter, arg]); return { purchaseId: heldId, outcome: { class: 'progress', code: 'purchase_in_progress', retry: 'resume', transportInvoked: false }, status: 'agreement_pending', stage: 'identity', approvals: { 1: 'open', 2: 'none' }, labels: { network: 'unbound', status: "Open the approval link to review and sign the DACS Agreement with your wallet. Nothing is paid until the seller's finalized commitment is read back and you approve the payment." }, next: 'resume', message: null }; },
  async resume(arg) { adapterCalls.push(['resume', this === fakeAdapter, arg]); return { purchaseId: heldId, outcome: { class: 'unknown', code: 'agreement_pending', retry: 'resume', transportInvoked: null }, status: 'agreement_pending', stage: 'agreement-signing', approvals: { 1: 'approved', 2: 'none' }, labels: { network: 'unbound', status: "Open the approval link to review and sign the DACS Agreement with your wallet. Nothing is paid until the seller's finalized commitment is read back and you approve the payment." }, next: 'resume', message: null }; },
  async status() { throw Error('adapter.status must not be called'); },
};
const runtimeUrl = new URL('./status-factory.mjs', import.meta.url).href;
globalThis.__OBSERVE_FACTORY__ = (real, cfg, seams) => {
  factoryCreates++;
  capturedSeams = seams;
  createdFactory = Object.freeze({
    async get() { getCalls++; published = true; return { adapter: fakeAdapter, reconciliation: { heldStep: id => id === heldId ? 'unmatched-reservation' : null }, readers: {} }; },
    async close() { closeCalls++; closed = true; published = false; },
    built: () => published && !closed,
    heldStep: id => (published && !closed && id === heldId ? 'unmatched-reservation' : null),
  });
  return createdFactory;
};
const hook = registerHooks({
  resolve(spec, ctx, next) {
    if (ctx.parentURL?.endsWith('/src/server.mjs') && spec === './runtime.mjs') return { url: runtimeUrl, shortCircuit: true };
    return next(spec, ctx);
  },
});
const { createBuyerServerFromEnv, stopWithClient } = await import('../../../src/server.mjs');
const { writeFileSync, rmSync } = await import('node:fs');
const { join } = await import('node:path');
const customClock = () => 1_700_000_000_000;
const customFetch = async () => { throw Error('unexpected fetch'); };
const customTerminal = { acquire: () => { throw Error('terminal'); } };
// 0. Pre-get gates (HTTPS, daily limit, allowlist, stop) refuse BEFORE createPurchaseFactory is ever called (factoryCreates stays 0).
for (const [eMod, pcMod, expectedCode, stopFile] of [
  [{}, { chainRpcUrl: 'http://127.0.0.1:53550/' }, 'purchase_https_required', false],
  [{ DEMOS_DAILY_CAP_DEM: '' }, {}, 'purchase_limit_invalid', false],
  [{}, { recipientAllowlist: ['bad'] }, 'purchase_allowlist_invalid', false],
  [{}, {}, 'writes_stopped', true],
]) {
  if (stopFile) writeFileSync(join(env.DEMOS_STATE_DIR, 'STOP'), '');
  try {
    const gs = await createBuyerServerFromEnv({ ...env, ...eMod }, { clock: customClock, terminal: customTerminal, runtimeDeps: { fetchImpl: customFetch, now: customClock, purchaseConfig: { trustedNode, approvalOrigin, ...pcMod } } });
    const [ga, gb] = InMemoryTransport.createLinkedPair(), gc = new Client({ name: 'g', version: '1' });
    await gs.connect(ga); await gc.connect(gb);
    assert.equal((await gc.callTool({ name: 'dacs_buy', arguments: coords })).structuredContent.code, expectedCode);
    const saved = (await gc.callTool({ name: 'dacs_buy', arguments: { purchaseId: heldId } })).structuredContent;
    // While the limit refuses, a saved purchase is shown as it is saved. Every other gate gives its refusal.
    if (expectedCode === 'purchase_limit_invalid') assert.deepEqual([saved.code, saved.purchaseId, saved.labels.verification], [undefined, heldId, 'Saved record only. Not verified.']);
    else assert.equal(saved.code, expectedCode);
    assert.equal(factoryCreates, 0, expectedCode + ' must not call createPurchaseFactory');
    await gc.close(); await gs.close();
  } finally { if (stopFile) rmSync(join(env.DEMOS_STATE_DIR, 'STOP')); }
}
const server = await createBuyerServerFromEnv(env, { clock: customClock, terminal: customTerminal, runtimeDeps: { fetchImpl: customFetch, now: customClock, purchaseConfig: { trustedNode, approvalOrigin } } });
const [a, b] = InMemoryTransport.createLinkedPair(), client = new Client({ name: 't', version: '1' });
await server.connect(a); await client.connect(b);
const call = (name, args) => client.callTool({ name, arguments: args });

// 1. Before publication: status reads normally (verified: false) without calling factory.get().
const before = await call('dacs_purchase_status', { purchaseId: heldId });
const beforeCounts = { factoryCreates, getCalls };

// 2. Two concurrent buys trigger one factory creation and publish unmatched hold.
const [buy1, buy2] = await Promise.all([call('dacs_buy', coords), call('dacs_buy', coords)]);
const seamsOk = capturedSeams !== null
  && capturedSeams.clock.now === customClock
  && capturedSeams.fetchImpl === customFetch
  && capturedSeams.directoryFetchImpl === customFetch
  && capturedSeams.chainFetchImpl === customFetch
  && capturedSeams.terminal === customTerminal
  && capturedSeams.stopWithClient === stopWithClient
  && typeof capturedSeams.getListing === 'function'
  && capturedSeams.disconnect?.signal instanceof AbortSignal
  && capturedSeams.stepFeeCeilings === stepFeeCeilings;

// 3. ID-only resume through server delegate preserves receiver and exact {purchaseId}.
const resumed = await call('dacs_buy', { purchaseId: heldId });

// 4. While published and held: status returns purchase_held_unmatched with exact text and transportInvoked: null, zero extra get() calls.
const getBeforeDuring = getCalls;
const during = await call('dacs_purchase_status', { purchaseId: heldId });
const getAfterDuring = getCalls;

// 5. After closing the factory with the server delegate retained, status maps normally again (verified: false) without calling get().
await createdFactory.close();
const afterClose = await call('dacs_purchase_status', { purchaseId: heldId });
const getAfterClose = getCalls, closedByTest = closeCalls;
await server.close();
const closedByServer = closeCalls - closedByTest;
await client.close();
hook.deregister();
process.stdout.write(JSON.stringify({
  before: before.structuredContent, beforeCounts, factoryCreates, getCalls, closedByServer, seamsOk,
  buy1Ok: !buy1.isError, buy2Ok: !buy2.isError, resumedOk: !resumed.isError, adapterCalls,
  during: during.structuredContent, afterClose: afterClose.structuredContent, getBeforeDuring, getAfterDuring, getAfterClose,
}));
