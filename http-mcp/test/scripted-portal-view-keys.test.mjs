// Non-browser contract test: every scripted portal `/view` and `/challenge`
// answer used by browser tests carries the exact field keys returned by the
// real server for the same purchase status, so a server response shape change
// fails this test immediately.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createEphemeralWallet } from './fixtures/wallet.mjs';
import { linkedUser, tool } from './helpers/flows.mjs';
import { linkSession } from './helpers/wallet-link.mjs';
import { scriptedPurchaseChallenge, scriptedPurchaseView, seededPurchaseTerms } from './helpers/portal-tp1.mjs';
import { AGREEMENT_PROFILE, accountOf, postJson, seedHandoffPurchase, switchOnHarness } from './helpers/switch-on-world.mjs';
import { approvalMessage } from './helpers/approved-record.mjs';
import { PURPOSES } from '../src/wallet/challenges.mjs';

const keysOf = (value) => Object.keys(value).sort();

function assertSamePurchaseViewKeys(scripted, real, label) {
  assert.deepEqual(keysOf(scripted), keysOf(real), `${label}: top-level /view keys`);
  assert.deepEqual(keysOf(scripted.terms), keysOf(real.terms), `${label}: terms keys`);
  for (const field of ['domain', 'buyer', 'seller', 'listing', 'price']) {
    assert.deepEqual(keysOf(scripted.terms[field]), keysOf(real.terms[field]), `${label}: terms.${field} keys`);
  }
  assert.deepEqual(keysOf(scripted.evidence), keysOf(real.evidence), `${label}: evidence keys`);
}

test('scripted purchase /view answers match the real server keys for each status', async (t) => {
  const { h } = await switchOnHarness(t, { env: { DACS_INTENT_APPROVAL: 'on' } });
  const buyer = await linkedUser(h);
  const seller = createEphemeralWallet();
  const accountId = accountOf(h, buyer);
  const wallet = buyer.wallet.address;
  const baseTerms = seededPurchaseTerms(h, { seller, listingId: 'key-check', price: '4', amountOs: '4000000000' });

  const realByStatus = new Map();
  for (const status of ['awaiting_approval', 'approved', 'cancelled']) {
    const { id, token } = seedHandoffPurchase(h, { accountId, wallet, key: `view-${status}`, status, protocol: null, terms: baseTerms });
    const res = await postJson(h, `/portal/api/purchase/${id}/view`, { token });
    assert.equal(res.status, 200, `${status}: real /view status`);
    assert.equal(res.body.status, status);
    realByStatus.set(status, res.body);
  }

  // openPortal defaults (awaiting_approval and approved)
  for (const status of ['awaiting_approval', 'approved']) {
    assertSamePurchaseViewKeys(scriptedPurchaseView({ status }), realByStatus.get(status), `openPortal ${status}`);
  }

  // P5 simulated-profile scripted views (awaiting_approval then cancelled)
  for (const status of ['awaiting_approval', 'cancelled']) {
    const p5View = scriptedPurchaseView({
      id: 'op_simulated_wording',
      status,
      terms: {
        network: 'demos-testnet',
        domain: { network: 'demos-testnet', rail: 'demos-native:DEM', mode: 'simulated-fixture', chainIdentity: null },
        buyer: { accountId, wallet },
        seller: { claim: seller.claim, payee: seller.address },
        listing: { listingId: 'oc-wording', version: 1, contentHash: 'a'.repeat(64), anchor: null },
        price: { amount: '3', amountOs: '3000000000' },
      },
      evidence: {
        listingMode: 'simulated-fixture',
        directoryMode: 'simulated-fixture',
        simulated: true,
        networkIdentity: 'SIMULATED fixture (no real chain identity)',
      },
    });
    assertSamePurchaseViewKeys(p5View, realByStatus.get(status), `P5 ${status}`);
  }

  // OAuth purchase-page UI scripted view (awaiting_approval with simulated evidence)
  const oauthView = scriptedPurchaseView({
    status: 'awaiting_approval',
    terms: {
      domain: { mode: 'simulated-fixture', chainIdentity: null },
      buyer: { accountId, wallet },
      seller: { claim: seller.claim, payee: seller.address },
      listing: { listingId: 'browser-report', version: 1, contentHash: 'a'.repeat(64), anchor: null },
      price: { amount: '4', amountOs: '4000000000' },
    },
    evidence: {
      listingMode: 'simulated-fixture',
      directoryMode: 'simulated-fixture',
      simulated: true,
      networkIdentity: 'SIMULATED fixture (no real chain identity)',
      commitment: 'c'.repeat(64),
    },
  });
  assertSamePurchaseViewKeys(oauthView, realByStatus.get('awaiting_approval'), 'OAuth awaiting_approval');

  // openPortal with terms.protocol present matches a real server /view with protocol terms
  const withProtocol = seedHandoffPurchase(h, { accountId, wallet, key: 'view-protocol', status: 'approved', protocol: { profile: AGREEMENT_PROFILE, jobId: null }, terms: baseTerms });
  const realProtocolRes = await postJson(h, `/portal/api/purchase/${withProtocol.id}/view`, { token: withProtocol.token });
  assert.equal(realProtocolRes.status, 200);
  const scriptedProtocolView = scriptedPurchaseView({
    status: 'approved',
    terms: { protocol: { transportBinding: { source: 'devnet-agreement-transport/v1' } } },
  });
  assert.deepEqual(keysOf(scriptedProtocolView.terms), keysOf(realProtocolRes.body.terms), 'openPortal with protocol: terms keys');
});

test('scripted purchase /challenge answer matches the real server challenge keys', async (t) => {
  const { h } = await switchOnHarness(t, { env: { DACS_INTENT_APPROVAL: 'on' } });
  const buyer = await linkedUser(h);
  const accountId = accountOf(h, buyer);
  const wallet = buyer.wallet.address;

  const view = scriptedPurchaseView({ status: 'awaiting_approval', terms: { buyer: { accountId, wallet } } });
  const scripted = scriptedPurchaseChallenge({
    challengeId: 'example',
    address: wallet,
    message: approvalMessage({ id: view.id, terms: view.terms, termsHash: view.termsHash, address: wallet }),
  });

  // Real approval challenge emitted by the server's challenge service (returned by /portal/api/purchase/:id/challenge).
  const realApproval = h.app.services.challenges.issue({
    purpose: PURPOSES.APPROVE_PURCHASE,
    address: wallet,
    accountId,
    binding: { operation: 'op_key_check', 'terms-hash': view.termsHash },
  });
  assert.deepEqual(keysOf(scripted), keysOf(realApproval), 'scripted /challenge keys match challenges.issue');

  // Real HTTP JSON answer from a live challenge route on the same server.
  const link = await tool(h, buyer, 'start_wallet_link');
  const { post } = await linkSession(h.origin, link);
  const extra = createEphemeralWallet();
  const httpChallenge = await post('/portal/api/link/challenge', { address: extra.address });
  assert.equal(httpChallenge.status, 200, JSON.stringify(httpChallenge.body));
  assert.deepEqual(keysOf(scripted), keysOf(httpChallenge.body), 'scripted /challenge keys match live HTTP challenge response');
});

test('seeded awaiting_approval purchase with protocol null answers /view and get_purchase_status on switchOnHarness', async (t) => {
  const { h } = await switchOnHarness(t, { env: { DACS_INTENT_APPROVAL: 'on' } });
  const buyer = await linkedUser(h);
  const seller = createEphemeralWallet();
  const { id, token } = seedHandoffPurchase(h, {
    accountId: accountOf(h, buyer),
    wallet: buyer.wallet.address,
    key: 'seeded-passive',
    status: 'awaiting_approval',
    protocol: null,
    terms: seededPurchaseTerms(h, { seller, listingId: 'seeded-passive', price: '3', amountOs: '3000000000' }),
  });
  const profile = await postJson(h, '/portal/api/embedded-wallet/profile', {});
  assert.equal(profile.status, 200);
  assert.equal(profile.body.writes, 'off');
  const viewRes = await postJson(h, `/portal/api/purchase/${id}/view`, { token });
  assert.equal(viewRes.status, 200);
  assert.equal(viewRes.body.status, 'awaiting_approval');
  assert.equal(viewRes.body.terms.listing.listingId, 'seeded-passive');
  const status = await tool(h, buyer, 'get_purchase_status', { operationId: id });
  assert.equal(status.status, 'awaiting_approval');
});
