// Closure (dashboard D1): the guided tester dashboard on the offline
// launcher, through its public HTTP API, the portal API and the fixture
// chain's public RPC. SIMULATED fixtures only; source-aware; not a security
// review, not live, not ChatGPT.
//
// D1: an identity action that is closed (failed_before_send or cancelled) is
//     finished on the dashboard: it is not listed as unfinished, and pressing
//     Add (or Remove) starts a NEW action with a new key, even when the
//     dashboard's copy was stale. The corrected new action completes in the
//     SAME running launcher.
//
// The "wallet" is a fresh synthetic ed25519 key standing in for a wallet
// extension (labelled): it signs portal messages and SDK-shaped transactions
// and submits them to the fixture chain (test/helpers/overnight-acceptance-
// dashboard.mjs). Accepting controls run before the regression cases.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startOfflineTester } from '../bin/offline-fixtures/operator.mjs';
import { createEphemeralWallet } from './fixtures/wallet.mjs';
import { act, dashState, evidence, signIn, portalApi, portalPath, rpc, signTx, submitTx } from './helpers/overnight-acceptance-dashboard.mjs';

let h;
let buyer;
before(async () => {
  h = await startOfflineTester({ dashboard: true, logLevel: 'silent' });
  buyer = createEphemeralWallet();
  await signIn(h, 'buyer', buyer);
});
after(async () => {
  await h?.stop();
});

const ok = async (name, args) => {
  const r = await act(h, name, args);
  assert.equal(r.ok, true, `${name}: ${r.error}`);
  return r.state;
};
const twitterAdd = (s) => s.identity.twitter.add;

// Public proof on the fixture proof publisher, signed by the stand-in key
// exactly as the wallet's proof text is (ed25519 over "dw2p").
async function publishProof(kind, username) {
  const res = await fetch(`${h.fixtures.proofs}/api/proofs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ kind, username, proof: `demos:dw2p:ed25519:${buyer.signHex('dw2p')}` }) });
  assert.equal(res.status, 200);
  return (await res.json()).proofUrl;
}

// The stand-in wallet's identity write: one SDK-shaped identity transaction,
// confirmed and broadcast to the fixture chain.
async function walletIdentityWrite(method, payload) {
  const nonce = (await rpc(h.fixtures.chain, { method: 'nodeCall', params: [{ message: 'getAddressNonce', data: { address: buyer.address } }] })).response + 1;
  const content = { type: 'identity', from: buyer.address, to: buyer.address, amount: 0, data: ['identity', { context: 'web2', method, payload }], nonce, timestamp: Date.now(), transaction_fee: { network_fee: 0, rpc_fee: 0, additional_fee: 0 } };
  const sent = await submitTx(h.fixtures.chain, signTx(buyer, { content }));
  assert.equal(sent.broadcast, true, `identity write not accepted: ${sent.reason}`);
}

// Portal steps for one identity action, as the portal page calls them.
function identityPortal(portalUrl) {
  const { id, token } = portalPath(portalUrl);
  return (step, body = {}) => portalApi(h, `/portal/api/identity/${id}/${step}`, { token, ...body });
}

const KEY_OR_CAPABILITY = /#t=|access_token|refresh_token|Bearer|tester-(add|rm)-|idempotency/i;

// ------------------------------------------------------------------ D1

test('D1 accepting control: Add while the action is still open returns the same action (same key and link)', async () => {
  const first = await ok('identity-add', { kind: 'twitter' });
  assert.match(twitterAdd(first).status, /^(prepared|awaiting_wallet)$/);
  const again = await ok('identity-add', { kind: 'twitter' });
  assert.equal(twitterAdd(again).operationId, twitterAdd(first).operationId);
  assert.equal(twitterAdd(again).portalUrl, twitterAdd(first).portalUrl);
  assert.ok(again.unfinished.some((u) => u.step === 'identity-twitter-add'), 'an open action is unfinished');
});

test('D1: an action cancelled on its portal page is finished on the dashboard, and Add starts a new one', async () => {
  const open = twitterAdd(await dashState(h));
  const portal = identityPortal(open.portalUrl);
  assert.equal((await portal('cancel')).status, 'cancelled');
  const refreshed = await ok('refresh-identities');
  assert.equal(twitterAdd(refreshed).status, 'cancelled');
  assert.equal(refreshed.unfinished.some((u) => u.step === 'identity-twitter-add'), false, 'a cancelled action is not unfinished');
  const next = await ok('identity-add', { kind: 'twitter' });
  assert.notEqual(twitterAdd(next).operationId, open.operationId, 'a NEW action');
  assert.notEqual(twitterAdd(next).portalUrl, open.portalUrl);
  assert.match(twitterAdd(next).status, /^(prepared|awaiting_wallet)$/);
});

test('D1 regression: after a pre-send wallet failure, one Add press starts a new action even when the dashboard copy is stale; the corrected action completes in the same run', async () => {
  const handle = `cd_tw_${Math.random().toString(36).slice(2, 7)}`;
  const failedOp = twitterAdd(await dashState(h));
  const portal = identityPortal(failedOp.portalUrl);
  await portal('view');
  await portal('connected', { address: buyer.address });
  assert.equal((await portal('proof', { proofUrl: `https://x.com/${handle}/status/1234567` })).status, 'review');
  await portal('request');
  const reported = await portal('report', { outcome: { success: false, code: 'upstream_unavailable', message: 'the configured Demos node did not answer getTweet; nothing was signed', wallet: 'embedded' } });
  assert.equal(reported.status, 'failed_before_send');

  // No "Refresh identities": the dashboard still holds the old status.
  assert.match(twitterAdd(await dashState(h)).status, /^(prepared|awaiting_wallet)$/, 'precondition: stale dashboard copy');
  const next = await ok('identity-add', { kind: 'twitter' });
  const fresh = twitterAdd(next);
  assert.notEqual(fresh.operationId, failedOp.operationId, 'one press gives a NEW action, not the closed one');
  assert.notEqual(fresh.portalUrl, failedOp.portalUrl);
  assert.match(fresh.status, /^(prepared|awaiting_wallet)$/);
  assert.equal(next.identity.error, null);

  // Corrected: the proof is published; the stand-in wallet writes once.
  const proofUrl = await publishProof('twitter', handle);
  const p2 = identityPortal(fresh.portalUrl);
  await p2('view');
  await p2('connected', { address: buyer.address });
  assert.equal((await p2('proof', { proofUrl })).status, 'review');
  const asked = await p2('request');
  assert.deepEqual(asked.walletRequest, { method: 'addTwitterIdentity', params: [proofUrl] });
  await walletIdentityWrite('web2_identity_assign', { context: 'twitter', username: handle, proof: proofUrl });
  assert.equal((await p2('report', { outcome: { success: true, wallet: 'extension' } })).status, 'association_observed');
  const done = await ok('refresh-identities');
  assert.equal(twitterAdd(done).status, 'association_observed');
  assert.deepEqual(done.identity.observed.twitterHandles, [handle]);
  assert.deepEqual(done.unfinished, []);
  const e = (await evidence(h)).json.evidence;
  assert.equal(e.identity.twitterAdd.status, 'association_observed');
});

test('D1: Remove for the same handle after a cancelled removal starts a new removal', async () => {
  const handle = (await dashState(h)).identity.observed.twitterHandles[0];
  const first = (await ok('identity-remove', { kind: 'twitter', username: handle })).identity.twitter.remove;
  assert.equal((await identityPortal(first.portalUrl)('cancel')).status, 'cancelled');
  // Stale copy again: one press gives a new removal.
  const next = (await ok('identity-remove', { kind: 'twitter', username: handle })).identity.twitter.remove;
  assert.notEqual(next.operationId, first.operationId);
  assert.match(next.status, /^(prepared|awaiting_wallet)$/);
});

test('D1: Start over as a new buyer keeps the identity actions with the earlier session, without key or portal link', async () => {
  const before = await dashState(h);
  const out = await ok('buyer-start-over');
  assert.equal(out.signIn.status, 'signed_out');
  assert.deepEqual(out.identity.twitter, { add: null, remove: null });
  const expected = { wallet: buyer.address, identities: [
    { kind: 'twitter', action: 'add', status: 'association_observed', username: before.identity.twitter.add.username },
    { kind: 'twitter', action: 'remove', status: before.identity.twitter.remove.status, username: before.identity.twitter.remove.username },
  ] };
  const ev = await evidence(h);
  for (const earlier of [out.earlier, ev.json.evidence.earlier]) {
    const { wallet, identities } = earlier.buyer.at(-1);
    assert.deepEqual({ wallet, identities }, expected);
  }
  assert.doesNotMatch(ev.text, KEY_OR_CAPABILITY);
  assert.doesNotMatch(JSON.stringify(out.earlier), KEY_OR_CAPABILITY);
});
