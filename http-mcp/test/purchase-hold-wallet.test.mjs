// The purchase hold where a wallet would sign or a relay would send. The Listing is good by the server's own check, so only the
// plugin's refusals stop the purchase. The held halves are regression coverage: the hold was there before this SDK commit.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DEVNET_AGREEMENT_KIND, DEVNET_AGREEMENT_PROFILE } from '@kynesyslabs/dacs-client';
import { createIntentGate } from '../public/portal-intent/gate.mjs';
import { DEVNET_SOURCE } from '../public/portal-intent/intent.mjs';
import { runStart } from '../public/portal-intent/start-flow.mjs';
import { sellerTextLine } from '../public/portal/seller-text.mjs';
import { RELAY_ACCESS_HEADER, RELAY_PHASES } from '../src/wallet/relay-access.mjs';
import { startHarness } from './helpers/harness.mjs';
import { linkedUser } from './helpers/flows.mjs';
import { databaseRows } from './helpers/database-rows.mjs';
import { importEmbeddedModule } from './helpers/embedded-wallet-fixtures.mjs';
import { AGREEMENT_PROFILE, accountOf, postJson } from './helpers/switch-on-world.mjs';
import { BINDING_PATH, RPC_PATH, TX_HASH, bridgeReads, openHeldTransport, startRelay, testClock } from './helpers/relay-world.mjs';
import { assertListingPayable, verifiedListingWorld } from './helpers/purchase-hold-world.mjs';
import { TEST_FEE_LIMIT } from './helpers/fee-limits.mjs';

const HELD = 'purchase_path_held', JOB = '1'.repeat(26);

// The wallet's browser build looks for a page when it loads.
globalThis.window ??= globalThis;
globalThis.document ??= { baseURI: 'http://127.0.0.1/portal/assets/embedded-wallet/', currentScript: null };
globalThis.location ??= new URL('http://127.0.0.1/portal/assets/embedded-wallet/index.html');
const { Demos, Identities, validateMnemonic } = await importEmbeddedModule('demos-runtime.mjs');
const { createSdkWalletSession, EmbeddedWalletError } = await importEmbeddedModule('sdk-provider.mjs');

// The page's own unlocked wallet session behind the Start gate, linked to `accountId`. It counts approval dialogs, signatures and requests.
async function linkedSession(t, h, accountId) {
  const counts = { dialogs: 0, transactions: 0, messages: 0, requests: 0 };
  class CountingDemos extends Demos {
    async sign(...args) { counts.transactions += 1; return super.sign(...args); }
    async signMessage(...args) { counts.messages += 1; return super.signMessage(...args); }
  }
  const gate = createIntentGate({ approve: async () => { counts.dialogs += 1; return true; } });
  const session = createSdkWalletSession({ DemosCtor: gate.fenceSdk(CountingDemos, EmbeddedWalletError), IdentitiesCtor: Identities, validateMnemonic, approve: gate.approve });
  await session.create();
  t.after(() => session.lock());
  gate.attach(session);
  const { address } = session.getPublicAccount(), before = { ...counts };
  h.app.db.prepare("INSERT INTO wallets VALUES (?, ?, 'ed25519', ?, 'link-challenge')").run(address, accountId, new Date().toISOString());
  return { gate, address, assertUntouched: () => assert.deepEqual(counts, before),
    request(input) { counts.requests += 1; return session.request(input); } };
}

// Queues the Agreement CREATE of the purchase `id` and binds it to a Start, so that only a claim is left.
async function queuedCreate({ h }, { id, accountId, address }) {
  const { ops, switchOn: { delivery, starts, reserveEffectIds } } = h.app.services;
  reserveEffectIds({ operationId: id, accountId, wallet: address, effect: 'agreementIdentity' });
  const request = { kind: DEVNET_AGREEMENT_KIND, profile: DEVNET_AGREEMENT_PROFILE, network: 'testnet', owner: `did:demos:agent:${address.slice(2)}`, artifactKind: 'Agreement',
    jobId: JOB, logicalAddress: 'agreement', contentHash: 'content', envelopeHash: 'envelope', transaction: { content: ['exact request'] } };
  assert.equal((await delivery.walletFactoryFor(id)().request({ method: 'sendTransaction', params: [request] }, TEST_FEE_LIMIT)).error.code, 'outcome_unknown');
  const start = starts.issue(ops.get(accountId, id), address);
  assert.equal(delivery.bindStart({ operationId: id, start }), true);
  return start;
}

test('embedded wallet: a correct, verified testnet DEM Listing is still refused, and nothing is signed, sent or reserved', async (t) => {
  const world = await verifiedListingWorld(t), { h } = world;
  await t.test("the server's own check calls the Listing payable", () => assertListingPayable(world));
  await t.test('the page gets no Start, no CREATE and no payment, and its wallet is asked nothing', async (t) => {
    const { delivery, relayAccess } = h.app.services.switchOn, accountId = accountOf(h, await linkedUser(h));
    const { gate, address, request, assertUntouched } = await linkedSession(t, h, accountId);
    const { id, token } = world.savePurchase({ accountId, wallet: address, jobId: JOB, status: 'agreement_pending', state: { protocol: { stage: 'agreement-signing' } },
      protocol: { profile: AGREEMENT_PROFILE, jobId: JOB, transportBinding: { source: DEVNET_SOURCE } } });
    const start = await queuedCreate(world, { id, accountId, address }), check = world.observe(), page = `/portal/api/purchase/${id}`;
    const api = async (path, body) => {
      const { status, body: answer } = await postJson(h, path, body, { origin: h.origin });
      if (status !== 200) throw Object.assign(new Error(answer.message), { code: answer.error });
      return answer;
    };
    const boundedJson = async (path, options) => {
      const { status, body: json } = await postJson(h, path, JSON.parse(options.body), { origin: h.origin });
      return { status, json };
    };
    await assert.rejects(runStart({ id, token, address, gate, api, origin: h.origin, sdk: true, boundedJson, sellerTextLine }), { code: HELD });
    check(0);
    for (const [route, body] of [['agreement/identity', { token, address }], ['agreement-create/claim', { token, challengeId: 'challenge', signature: 'signature', ...TEST_FEE_LIMIT }], ['handoff', { token }]]) {
      const { status, body: answer } = await postJson(h, `${page}/${route}`, body, { origin: h.origin });
      // The page would hand what it gets to its wallet.
      if (status === 200) await request({ method: 'sendTransaction', params: [answer.request ?? answer.payload ?? answer.signRequest] });
      assertUntouched();
      assert.deepEqual([status, answer.error], [409, HELD], route);
      check(0);
    }
    const claim = () => delivery.claim({ operationId: id, start, consume() {}, mintRelay: () => relayAccess.mint({ operationId: id, phases: RELAY_PHASES }) });
    assert.throws(claim, { code: HELD });
    check(0);
    assert.equal(delivery.forOperation(id).state, 'issued', 'the CREATE was not handed out');
    assert.equal(h.app.db.prepare('SELECT COUNT(*) AS n FROM relay_capabilities').get().n, 0, 'no relay capability was minted');
    assertUntouched();
  });
});

test('relay: a correct, verified testnet DEM Listing is still refused, and nothing is signed, sent or reserved', async (t) => {
  const world = await verifiedListingWorld(t), { h } = world, accountId = accountOf(h, await linkedUser(h)), wallet = `0x${'b1'.repeat(32)}`;
  const { id } = world.savePurchase({ accountId, wallet, jobId: JOB, status: 'payment_handoff' });
  const execute = (extra) => ({ method: 'execute', params: [{ extra, data: { content: { from: wallet } } }] });
  const calls = [[BINDING_PATH, { phase: 'bind', address: wallet }], [BINDING_PATH, { phase: 'signature', address: wallet, binding: {} }],
    [BINDING_PATH, { phase: 'broadcast', address: wallet, leaseId: 'a'.repeat(32), hash: TX_HASH }], [RPC_PATH, execute('confirmTx')], [RPC_PATH, execute('broadcastTx')]];
  await t.test("the server's own check calls the Listing payable", () => assertListingPayable(world));
  await t.test('the server mounts no native relay with the switch off and refuses every signed action on the passive relay with it on', async t => {
    const off = await startHarness();
    t.after(() => off.close());
    assert.equal(off.app.services.switchOn, null);
    const before = databaseRows(off.app.db);
    const { relayAccess } = h.app.services.switchOn;
    const { capability } = relayAccess.mint({ operationId: id, phases: RELAY_PHASES });
    assert.equal(relayAccess.admit({ presented: capability, wallet, phase: 'broadcast' }).live, true);
    const check = world.observe();
    for (const [path, body] of calls) {
      const post = (origin, headers = {}) => fetch(origin + path, { method: 'POST',
        headers: { 'content-type': 'application/json', origin, ...headers }, body: JSON.stringify(body) });
      assert.equal((await post(off.origin)).status, 404, path);
      assert.equal(databaseRows(off.app.db), before);
      for (const headers of [{}, { [RELAY_ACCESS_HEADER]: capability }]) {
        const response = await post(h.origin, headers);
        assert.deepEqual([response.status, (await response.json()).error], [403, 'relay_access_denied'], JSON.stringify(body));
        check(0);
      }
    }
  });
  await t.test('the relay itself refuses to bind, sign or send for the purchase, even with its live capability', async (t) => {
    const saved = [], held = await openHeldTransport({ readNode: bridgeReads, onPut: (key) => saved.push(key) });
    t.after(() => held.close());
    const relay = await startRelay({ db: h.app.db, transport: held.transport, clock: testClock(Date.now()) });
    t.after(() => relay.close());
    const { capability } = relay.relayAccess.mint({ operationId: id, phases: RELAY_PHASES });
    assert.equal(relay.relayAccess.admit({ presented: capability, wallet, phase: 'broadcast' }).live, true);
    const rows = databaseRows(h.app.db), sent = held.nodeRequests.length, puts = saved.length;
    for (const [path, body] of calls) {
      const answer = await relay.post(path, body, capability);
      assert.deepEqual([answer.status, answer.body.error], [403, 'relay_access_denied'], JSON.stringify(body));
      assert.deepEqual([databaseRows(h.app.db), held.nodeRequests.length, saved.length], [rows, sent, puts]);
    }
  });
});
