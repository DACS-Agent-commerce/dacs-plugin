// End-to-end check of the real purchase page (plain step-by-step and hooked
// staged Start with real runStart + createIntentGate) over the real portal
// router HTTP server across all four saved Agreement states: seller silent,
// CREATE request issued, seller answered with no request saved after a stop,
// and CREATE request fetched.
import { signingProtocol } from './helpers/saved-agreement.mjs';
import { JOB, stagedWorld } from './helpers/staged-start-world.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import vm from 'node:vm';
import express from 'express';

const { canonicalize, sha256Hex } = await import('@kynesyslabs/dacs');
const { protocolView } = await import('@kynesyslabs/dacs-client');
const { createPortalRouter } = await import('../src/portal/routes.mjs');
const { runStart } = await import('../public/portal-intent/start-flow.mjs');
const { createIntentGate } = await import('../public/portal-intent/gate.mjs');
const { boundedJson } = await import('../public/portal/embedded-wallet/bounded-http.mjs');
const { checkSellerSessionDelegation, sameWireProfile, TP1_IDENTITY_RECORD } = await import('../public/portal/seller-session-delegation.mjs');
const { sellerTextLine } = await import('../public/portal/seller-text.mjs');
const { makeStagedFixture, UUID_V4 } = await import('./helpers/start-staged-tp1-world.mjs');
const { now: FIXTURE_NOW } = await import('./helpers/tp1-create-content.mjs');
const { flush } = await import('./helpers/portal-auto-dom.mjs');
const { portalHarness } = await import('./helpers/portal-auto-harness.mjs');
const { createSessionBoundary } = await import('../public/portal/embedded-wallet/session-boundary.mjs');
const { createFakeIndexedDb } = await import('./helpers/indexeddb-double.mjs');
const { createFakeLocks } = await import('./helpers/wallet-fence-doubles.mjs');

const WAIT_HEADING = "Waiting for the seller's answer";
const WAIT_SENTENCE = 'Your Agreement signature is saved, the seller has not answered yet, and nothing was paid; use “Re-check DACS steps” to check again.';
const ISSUED_HEADING = 'Agreement signed — record your order';
const ISSUED_SENTENCE = 'Your Agreement signature is saved and the order request is ready. Your wallet must now record the order; nothing was paid yet.';
const ISSUED_PLAIN_SENTENCE = 'Your Agreement signature is saved and the order request is ready. Nothing needs to be signed again, and nothing was paid. This page cannot record the order; use “Re-check DACS steps” to check its saved status.';
const ANSWERED_HEADING = 'Agreement signed — continue your order';
const ANSWERED_CONTINUE_SENTENCE = 'Your Agreement signature is saved and the seller has answered. Nothing needs to be signed again, and nothing was paid yet.';
const ANSWERED_PLAIN_SENTENCE = 'Your Agreement signature is saved and the seller has answered. Nothing needs to be signed again, and nothing was paid; use “Re-check DACS steps” to check this purchase again.';
const RECORD_ORDER_BUTTON = 'Record the DACS Agreement order';
const CONTINUE_ORDER_BUTTON = 'Continue the DACS Agreement order';
const RECHECK_BUTTON = 'Re-check DACS steps';
const DECLINE_BUTTON = 'No, end this purchase';

const flowOf = (h) => h.document.getElementById('flow');
const headingOf = (h) => flowOf(h).querySelector('h2')?.text ?? null;
const buttonsOf = (h) => flowOf(h).querySelectorAll('button').map((b) => b.text);
const buttonById = (h, id) => flowOf(h).querySelector(`button[id="${id}"]`);

function savedProtocolFromFixture(fx, stateName) {
  const { scope, delegation, bundle, identityMessage, challenge, challengeScope, draft } = fx;
  const proofPayload = {
    requestId: UUID_V4,
    jobId: scope.jobId,
    buyer: scope.buyer,
    seller: scope.seller,
    listingPin: scope.listingPin,
    scopeHash: sha256Hex(canonicalize(scope)),
    expiresAt: scope.expiresAt,
  };
  const base = {
    ...signingProtocol({ draft, signature: 'TEST-secret-agreement' }),
    listing: fx.input.start.listing,
    sessionBegin: {
      requestId: UUID_V4,
      scope,
      proofPayload,
      buyerProofMessage: `dacs-session-begin:v1:${canonicalize(proofPayload)}`,
      body: { requestId: UUID_V4, scope, buyerProof: { payload: proofPayload, signature: 'TEST-secret-proof' } },
      claim: `did:demos:agent:${delegation.payload.sessionPublicKey}`,
    },
    sessionDelegation: { payload: delegation.payload, signature: 'TEST-secret-delegation' },
    delegationMessage: delegation.message,
    challenge,
    challengeScope,
    identity: { bundle, message: identityMessage },
    buyerBundle: { ...bundle, presentation: { kind: 'per-claim', signatures: [{ ref: scope.buyer, signature: 'TEST-secret-presentation' }] } },
    contextChallenge: { answer: { sessionNonce: challenge.sessionNonce, expiresAt: challenge.expiresAt } },
    contextAcceptance: { requestId: 'ctx-1', resolved: { disposition: 'present' } },
  };
  if (stateName === 'issued') {
    return {
      ...base,
      proposalResult: { acceptedRequestHash: 'TEST-hash' },
      walletAnchor: { logicalAddress: 'TEST-anchor' },
      walletAnchorClaimed: true,
    };
  }
  if (stateName === 'answered-no-request') {
    return {
      ...base,
      proposalResult: { acceptedRequestHash: 'TEST-hash' },
    };
  }
  if (stateName === 'fetched') {
    return {
      ...base,
      proposalResult: { acceptedRequestHash: 'TEST-hash' },
      walletAnchor: { logicalAddress: 'TEST-anchor' },
      walletAnchorClaimed: true,
    };
  }
  return base;
}

/** Real SQLite operations store + real createStartIntents + real createPortalRouter over loopback HTTP. */
async function startRealServer(t, stateName) {
  t.mock.method(Date, 'now', () => FIXTURE_NOW);
  const world = await stagedWorld(t, { config: { portalAutoAdvance: 'off' } });
  const fx = await makeStagedFixture({ resumeKind: 'signed', buyerAddress: world.wallet.address, jobId: JOB, purchaseId: world.id });
  const terms = fx.input.view.terms;
  const accountId = world.accountId;
  const wallet = world.wallet.address;
  const now = () => FIXTURE_NOW;

  const db = world.db;
  const ops = world.ops;
  const id = world.id;
  const token = world.token;

  // Register this purchase's pre-restart Start arrival while at identity, then save the real TP-1 fixture state.
  assert.equal((await world.start()).status, 200);
  world.forget();
  const fixedTerms = { ...terms, buyer: { ...terms.buyer, accountId } };
  const fixedTermsHash = sha256Hex(canonicalize(fixedTerms));
  db.prepare('UPDATE operations SET terms = ?, terms_hash = ?, state = ?, expires_at = ? WHERE id = ?')
    .run(JSON.stringify(fixedTerms), fixedTermsHash, JSON.stringify({ protocol: savedProtocolFromFixture(fx, stateName) }), fx.input.view.expiresAt, id);

  const accounts = world.accounts;
  if (stateName === 'issued') world.delivery = { id: fx.delivery.id, state: 'issued', feeCeilingOs: '1' };
  else if (stateName === 'fetched') world.delivery = { id: fx.delivery.id, state: 'claimed', feeCeilingOs: '1' };
  else world.delivery = null;

  const seenActions = [];
  const origPurchases = world.purchases;
  const purchases = {
    portalOperation: (opId, tok) => origPurchases.portalOperation(opId, tok),
    portalEvidence: (op) => ({ protocol: protocolView(op) }),
    planRunning: () => false,
    status: (acct, opId) => ({ operation: ops.get(acct, opId), history: [] }),
    verifyDeal: async () => ({ operation: ops.get(accountId, id) }),
    agreementPlan: async () => { seenActions.push('agreementPlan'); throw new Error('must not re-plan after signature is saved'); },
    agreementSubmit: async (args) => {
      seenActions.push('agreementSubmit');
      if (args.agreementSignature !== undefined) throw new Error('must not send a second Agreement signature');
      return origPurchases.agreementSubmit(args);
    },
  };

  const router = createPortalRouter({
    config: { publicOrigin: 'https://plugin.test', intentApproval: 'on', portalAutoAdvance: 'off' },
    db,
    accounts,
    purchases,
    now,
    logger: { error() {}, info() {}, debug() {} },
    timeline: { record() {} },
    endPurchase: async () => ({ ended: { state: 'ended' } }),
    createDelivery: { forOperation: () => world.delivery },
    startIntents: world.starts,
  });

  const app = express();
  app.use(router);
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await router.drainPurchasePolls?.();
    await new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections();
    });
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  return { fx, world, id, token, wallet, terms: fixedTerms, termsHash: fixedTermsHash, origin, state: world, seenActions };
}

function makeHarness(srv, page) {
  const seenRequests = [];
  const transport = async (path, options) => {
    const body = JSON.parse(options.body);
    seenRequests.push({ path, body });
    const res = await fetch(`${srv.origin}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: options.body,
    });
    const text = await res.text();
    return { ok: res.ok, status: res.status, json: async () => JSON.parse(text) };
  };
  const h = portalHarness(
    null,
    async () => { throw new Error('unexpected scripted call'); },
    {
      page,
      pageSdk: page === 'hooked',
      token: srv.token,
      transport,
      domain: { mode: 'public-chain-read', network: srv.terms.network, chainIdentity: srv.terms.domain.chainIdentity },
      profile: { profile: 'testnet-tp1', writes: 'testnet-tp1', evidenceMode: 'testnet-tp1-pinned', network: srv.terms.network, chainIdentity: srv.terms.domain.chainIdentity, pinVersion: TP1_IDENTITY_RECORD.pinVersion, methods: ['sendTransaction'] },
      fixture: {
        id: srv.id,
        terms: srv.terms,
        termsHash: srv.termsHash,
        address: srv.wallet,
      },
    },
  );
  const session = createSessionBoundary({ address: srv.wallet, indexedDB: createFakeIndexedDb(), locks: createFakeLocks() });
  const provider = h.context.fakeProvider, request = provider.request, reads = [];
  provider.request = async input => {
    if (input.method !== 'readEffectHistory') return request(input);
    const { lane } = input.params[0];
    reads.push(lane);
    return { success: true, data: await session.history(lane) };
  };
  return { h, seenRequests, reads };
}

test('real page over real server across all four saved states: staged Start ON and step-by-step profile', async (t) => {
  const casesByProfile = {
    hooked: [
      {
        state: 'seller-silent',
        heading: WAIT_HEADING,
        bodyText: WAIT_SENTENCE,
        buttons: [RECHECK_BUTTON, DECLINE_BUTTON],
        hasActionButton: false,
        advancesToRecordedOrder: false,
      },
      {
        state: 'issued',
        heading: ISSUED_HEADING,
        bodyText: ISSUED_SENTENCE,
        buttons: [RECORD_ORDER_BUTTON, RECHECK_BUTTON, DECLINE_BUTTON],
        hasActionButton: true,
        advancesToRecordedOrder: true,
      },
      {
        state: 'answered-no-request',
        heading: ANSWERED_HEADING,
        bodyText: ANSWERED_CONTINUE_SENTENCE,
        buttons: [CONTINUE_ORDER_BUTTON, RECHECK_BUTTON, DECLINE_BUTTON],
        hasActionButton: true,
        advancesToRecordedOrder: true,
      },
      {
        state: 'fetched',
        heading: 'DACS Agreement status',
        bodyText: 'A wallet already fetched the Agreement request for this purchase.',
        buttons: [RECHECK_BUTTON],
        hasActionButton: false,
        advancesToRecordedOrder: false,
      },
    ],
    plain: [
      {
        state: 'seller-silent',
        heading: WAIT_HEADING,
        bodyText: WAIT_SENTENCE,
        buttons: [RECHECK_BUTTON, DECLINE_BUTTON],
        hasActionButton: false,
        advancesToRecordedOrder: false,
      },
      {
        state: 'issued',
        heading: 'DACS Agreement status',
        bodyText: ISSUED_PLAIN_SENTENCE,
        buttons: [RECHECK_BUTTON, DECLINE_BUTTON],
        hasActionButton: false,
        advancesToRecordedOrder: false,
      },
      {
        state: 'answered-no-request',
        heading: 'DACS Agreement status',
        bodyText: ANSWERED_PLAIN_SENTENCE,
        buttons: [RECHECK_BUTTON, DECLINE_BUTTON],
        hasActionButton: false,
        advancesToRecordedOrder: false,
      },
      {
        state: 'fetched',
        heading: 'DACS Agreement status',
        bodyText: 'A wallet already fetched the Agreement request for this purchase.',
        buttons: [RECHECK_BUTTON],
        hasActionButton: false,
        advancesToRecordedOrder: false,
      },
    ],
  };

  for (const profile of ['hooked', 'plain']) {
    for (const c of casesByProfile[profile]) {
      await t.test(`${profile}: ${c.state}`, async (st) => {
        const srv = await startRealServer(st, c.state);
        const { h, seenRequests, reads } = makeHarness(srv, profile);
        let stage5Calls = 0;
        let recordedOrder = false;
        let newAgreementSignatures = 0;
        let dialogs = 0;
        const gate = createIntentGate({
          approve: async () => { dialogs += 1; return true; },
          checkDelegation: checkSellerSessionDelegation,
          sameWireProfile,
          tp1IdentityRecord: TP1_IDENTITY_RECORD,
          now: () => FIXTURE_NOW,
        });
        gate.attach({
          isLocked: () => false,
          getPublicAccount: () => ({ address: srv.wallet }),
          request: async () => { newAgreementSignatures += 1; throw new Error('must not ask wallet to sign'); },
        });
        const wrappedGate = {
          ...gate,
          signAgreement: async (...args) => {
            newAgreementSignatures += 1;
            return gate.signAgreement(...args);
          },
        };

        if (profile === 'hooked') {
          h.context.fakeStart = {
            covers: () => true,
            async run({ id, token, address, api, log, recheck }) {
              return runStart({
                id,
                token,
                address,
                gate: wrappedGate,
                api,
                origin: srv.origin,
                sdk: true,
                log,
                recheck,
                sellerTextLine,
                now: () => FIXTURE_NOW,
                boundedJson: (url, init) => boundedJson(url, {
                  ...init,
                  fetchImpl: async (reqUrl, reqInit) => {
                    const res = await fetch(`${srv.origin}${reqUrl}`, reqInit);
                    const raw = await res.text();
                    seenRequests.push({ path: reqUrl, body: JSON.parse(reqInit.body), status: res.status });
                    return new Response(raw, { status: res.status, headers: { 'content-type': res.headers.get('content-type') ?? 'application/json' } });
                  },
                }),
                stage5: async ({ view }) => {
                  stage5Calls += 1;
                  assert.ok(view.delivery?.id, 'stage5 receives a saved delivery');
                  srv.world.delivery = { ...view.delivery, state: 'claimed' };
                  recordedOrder = true;
                  return { kind: 'create', outcome: 'submitted', code: null, view: { ...view, delivery: srv.world.delivery } };
                },
              });
            },
          };
          vm.runInContext('startIntent=fakeStart', h.context);
        }

        try {
          await h.start(srv.id);
          await flush();

          assert.deepEqual(reads, [JSON.stringify(['create', srv.id])]);
          assert.equal(headingOf(h), c.heading, `${profile} ${c.state} heading`);
          if (c.bodyText) assert.ok(flowOf(h).text.includes(c.bodyText), `${profile} ${c.state} text: ${flowOf(h).text}`);
          assert.deepEqual(buttonsOf(h), c.buttons, `${profile} ${c.state} buttons`);
          assert.equal(Boolean(buttonById(h, 'dacs-sign-agreement')), c.hasActionButton, `${profile} ${c.state} action button`);

          if (c.hasActionButton) {
            const beforeWallet = h.wallet.length;
            await buttonById(h, 'dacs-sign-agreement').fire('click');
            await flush();
            const askedNew = (h.wallet.length - beforeWallet) + newAgreementSignatures;
            assert.equal(askedNew, 0, `${profile} ${c.state}: zero new Agreement signatures (1 total); log=${h.document.getElementById('log').text}`);
            if (profile === 'hooked') {
              assert.equal(stage5Calls, c.advancesToRecordedOrder ? 1 : 0, `${profile} ${c.state}: stage5 called (log=${h.document.getElementById('log').text})`);
              assert.equal(recordedOrder, c.advancesToRecordedOrder, `${profile} ${c.state}: recorded order`);
              assert.equal(dialogs, 1, `${profile} ${c.state}: one Start dialog`);
              const signCall = seenRequests.find((r) => r.path.endsWith('/intent/sign'));
              assert.ok(signCall, `${profile} ${c.state}: called /intent/sign`);
              assert.equal(signCall.body.agreementSignature, undefined, `${profile} ${c.state}: no signature resent`);
              assert.deepEqual(srv.world.actions(), ['agreementSubmit']);
            } else {
              assert.ok(!seenRequests.some((r) => r.path.endsWith('/agreement/plan')), `${profile} ${c.state}: no re-plan`);
              assert.ok(!seenRequests.some((r) => r.path.endsWith('/agreement/sign')), `${profile} ${c.state}: no re-sign`);
              assert.deepEqual(srv.seenActions, []);
            }
          } else {
            assert.equal(h.wallet.length, 0);
            assert.equal(newAgreementSignatures, 0);
            assert.deepEqual(srv.seenActions, []);
          }
        } finally {
          h.destroy();
        }
      });
    }
  }
});
