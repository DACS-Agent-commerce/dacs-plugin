// Isolated child test for per-buyer seller selection, approval reader methods,
// reader/scope refusals and begin-entry authentication controls with the
// purchase hold lifted. Its begin steps go straight to the seller gate; those
// through invokeBuyerBegin are in begin-admission.test.mjs.
// No static app, test-world or client-root imports.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installSellerConnectorHooks } from './seller-connector-scope.mjs';

const connectorScope = await installSellerConnectorHooks();
await import('./lift-purchase-hold.mjs');

const SWITCH_ON_URL = new URL('../../src/sdk/switch-on.mjs', import.meta.url).href;
const observed = {
  gates: [],
  records: new Map(),
  resolvers: new Map(),
  resolverSelections: [],
  readerCalls: { readBeginState: [], read: [] },
  resolverFault: null,
  readOverride: null,
};

const observerHooks = registerHooks({
  load(url, context, nextLoad) {
    const loaded = nextLoad(url, context);
    if (url !== SWITCH_ON_URL) return loaded;
    let source = String(loaded.source);
    const gateLine = 'const sellerGate = createSellerActionGate({ db, ops, accounts, now, buyerFor, open, lookup });';
    const inputsLine = '...sellerSessionInputs({ db, accountId, wallet, admission, now, readVerifiedSeller }) };';
    const resolverLine = 'const delegatedCommandsFor = createDelegatedCommandsFor({ record, ops, accounts, isCurrent: key.current, readVerifiedSeller, isBuyerRecovery });';
    const recordReturnLine = 'return Object.assign(record, { delegatedCommandsFor, transport, transportRefusal, service: heldService(createPurchaseService({ ...shared, ops: preparingOps({ accountId, wallet, key }), chain: sessionChain, admission, verifier, protocol, stopped, feeCeilingOs }), transportRefusal) });';
    for (const line of [gateLine, inputsLine, resolverLine, recordReturnLine]) {
      assert.equal(source.split(line).length, 2, `expected one observation site: ${line}`);
    }
    source = source.replace(gateLine, () => 'const sellerGate = globalThis.__sellerBeginObserver.recordGate(createSellerActionGate({ db, ops, accounts, now, buyerFor, open, lookup }));');
    source = source.replace(inputsLine, () => '...globalThis.__sellerBeginObserver.wrapInputs(wallet, sellerSessionInputs({ db, accountId, wallet, admission, now, readVerifiedSeller })) };');
    source = source.replace(resolverLine, () => 'const delegatedCommandsFor = globalThis.__sellerBeginObserver.wrapResolver(wallet, createDelegatedCommandsFor({ record, ops, accounts, isCurrent: key.current, readVerifiedSeller, isBuyerRecovery }));');
    source = source.replace(recordReturnLine, () => 'return globalThis.__sellerBeginObserver.recordSession(Object.assign(record, { delegatedCommandsFor, transport, transportRefusal, service: heldService(createPurchaseService({ ...shared, ops: preparingOps({ accountId, wallet, key }), chain: sessionChain, admission, verifier, protocol, stopped, feeCeilingOs }), transportRefusal) }));');
    return { ...loaded, source };
  },
});

const isSyncFunction = (value) => typeof value === 'function' && Object.prototype.toString.call(value) !== '[object AsyncFunction]';
const wrappedReaders = new WeakMap();

globalThis.__sellerBeginObserver = {
  recordGate(gate) {
    observed.gates.push(gate);
    return gate;
  },
  recordSession(record) {
    observed.records.set(record.wallet, record);
    return record;
  },
  wrapInputs(wallet, inputs) {
    return {
      ...inputs,
      approvalReaderFor(operation) {
        const real = inputs.approvalReaderFor(operation);
        assert.ok(isSyncFunction(real.readBeginState), 'installed SDK reader provides synchronous readBeginState');
        assert.ok(isSyncFunction(real.read), 'installed SDK reader provides synchronous read');
        if (wrappedReaders.has(real)) return wrappedReaders.get(real);
        const wrapped = Object.freeze({
          readBeginState(purchaseId) {
            observed.readerCalls.readBeginState.push({ wallet, purchaseId });
            return real.readBeginState(purchaseId);
          },
          read(purchaseId) {
            const answer = real.read(purchaseId);
            observed.readerCalls.read.push({ wallet, purchaseId, answer });
            return observed.readOverride ? observed.readOverride({ wallet, purchaseId, answer }) : answer;
          },
        });
        wrappedReaders.set(real, wrapped);
        return wrapped;
      },
    };
  },
  wrapResolver(wallet, resolver) {
    const wrapped = function observedResolver(operation) {
      const realAnswer = resolver(operation);
      const answer = observed.resolverFault ? observed.resolverFault({ wallet, operation, realAnswer }) : realAnswer;
      observed.resolverSelections.push({ wallet, operationId: operation?.id, answer, realAnswer });
      return answer;
    };
    observed.resolvers.set(wallet, wrapped);
    return wrapped;
  },
};

const { canonicalize } = await import('@kynesyslabs/dacs');
const { TESTNET_PROFILE_TP1 } = await import('@kynesyslabs/dacs/wire');
const installedClient = await import('@kynesyslabs/dacs-client');
const { OFFLINE_AGREEMENT_MODE, createDelegatedPurchaseApprovalReader, createProtocolPurchases, createPurchaseService, createSourceDemoSellerTransport } = installedClient;
const { PURCHASE_LIMITS } = await import('../../src/config.mjs');
const { invokeBuyerBegin } = await import(SWITCH_ON_URL);
const { purchasePathHeld } = await import('../../src/sdk/purchase-hold.mjs');
const { SELLER_ENDPOINT, admittedSessionWorld } = await import('./admitted-session.mjs');
const { startDelegatedSellerFixture } = await import('./delegated-seller-fixture.mjs');
const { startHarness } = await import('./harness.mjs');

const ROOM = { purchaseLimits: { ...PURCHASE_LIMITS, maxUnpaidPerAccount: 12, maxUnpaidPerWallet: 12, maxStartsPerHour: 20 } };
const tokenOf = (approvalUrl) => new URLSearchParams(new URL(approvalUrl).hash.slice(1)).get('t');
const refusalOf = (work) => work.then(() => assert.fail('expected refusal'), (error) => error);

test('each buyer uses only its own verified seller and approval reader for begin controls and approval guards', async (t) => {
  assert.equal(purchasePathHeld(), false, 'child process lifts the purchase hold');
  let worldDefault = null;
  let worldOffer = null;
  let offHarness = null;
  let fixture = null;
  const cleanupErrors = [];

  try {
    let activeSigner = () => { throw new Error('buyer signer not bound yet'); };
    let discoveryContext = null;
    let activeSaveCheck = null;
    const beforeSendChecks = [];
    fixture = await startDelegatedSellerFixture(t, {
      clock: () => Date.now(),
      signBuyerMessage: (message) => activeSigner(message),
      discovery: () => {
        assert.ok(discoveryContext, 'discovery context must be set only after begin completes');
        return discoveryContext;
      },
      onRequest({ options, body }) {
        if (!activeSaveCheck) return;
        const saved = activeSaveCheck();
        const savedBegin = saved?.state?.protocol?.sessionBegin;
        assert.ok(savedBegin?.body, 'begin body must be saved before transmission');
        const expectedBytes = Buffer.from(canonicalize(savedBegin.body), 'utf8');
        assert.equal(Buffer.compare(Buffer.from(body), expectedBytes), 0, 'outgoing bytes must match saved begin body');
        assert.equal(JSON.parse(Buffer.from(body).toString('utf8')).requestId, savedBegin.requestId);
        beforeSendChecks.push({ path: options.path, requestId: savedBegin.requestId });
      },
    });
    connectorScope.bind({ resolveHost: fixture.resolveHost, request: fixture.request });

    // Part 1: Two linked buyers over the world's own verified Listing (https://seller.example).
    worldDefault = await admittedSessionWorld(t, { settings: ROOM });
    offHarness = await startHarness();
    const [buyerA, buyerB] = [await worldDefault.linkBuyer(), await worldDefault.linkBuyer()];
    const openedA = await worldDefault.openSession(buyerA);
    const openedB = await worldDefault.openSession(buyerB);
    const recordA = observed.records.get(buyerA.wallet);
    const recordB = observed.records.get(buyerB.wallet);
    const purchasesDefault = worldDefault.h.app.services.switchOn.purchases;

    // Distinct bindings, handoffs, protocols, transports and approval readers.
    assert.notEqual(recordA.binding, recordB.binding);
    assert.notEqual(tokenOf(openedA.approvalUrl), tokenOf(openedB.approvalUrl));
    const serviceFor = (world, record) => {
      const owned = world.captured.serviceOptions.filter(options => options.admission === record.admission);
      assert.equal(owned.length, 1);
      assert.equal('protocol' in record, false);
      return owned[0];
    };
    assert.notEqual(serviceFor(worldDefault, recordA).protocol, serviceFor(worldDefault, recordB).protocol);
    assert.notEqual(recordA.transport, recordB.transport);
    assert.equal(openedA.prepared.terms.protocol.sellerAgent, SELLER_ENDPOINT);
    assert.equal(openedB.prepared.terms.protocol.sellerAgent, SELLER_ENDPOINT);

    // Installed SDK approval reader exposes both synchronous methods and isolates buyers/purchases.
    const readerA = createDelegatedPurchaseApprovalReader({
      db: worldDefault.h.app.db,
      accountId: buyerA.accountId,
      purchaseId: openedA.prepared.id,
      binding: recordA.binding,
    });
    const readerB = createDelegatedPurchaseApprovalReader({
      db: worldDefault.h.app.db,
      accountId: buyerB.accountId,
      purchaseId: openedB.prepared.id,
      binding: recordB.binding,
    });
    assert.deepEqual(Object.keys(readerA).sort(), ['read', 'readBeginState']);
    assert.deepEqual(Object.keys(readerB).sort(), ['read', 'readBeginState']);
    assert.ok(isSyncFunction(readerA.readBeginState) && isSyncFunction(readerA.read));
    assert.ok(isSyncFunction(readerB.readBeginState) && isSyncFunction(readerB.read));
    assert.notEqual(readerA, readerB);
    assert.deepEqual(readerA.readBeginState(openedA.prepared.id), { current: false, code: 'approval_missing' });
    assert.deepEqual(readerA.readBeginState(openedB.prepared.id), { current: false, code: 'approval_missing' });
    assert.deepEqual(readerA.read(openedA.prepared.id), { current: false, code: 'approval_missing' });
    assert.deepEqual(readerB.readBeginState(openedA.prepared.id), { current: false, code: 'approval_missing' });

    // Before gate dispatch, each buyer's resolver returns undefined.
    assert.equal(recordA.transport.delegatedCommandsFor(openedA.prepared), undefined);
    assert.equal(recordB.transport.delegatedCommandsFor(openedB.prepared), undefined);

    // Begin-entry controls on invokeBuyerBegin that run before admitEffect:
    // unknown action, absent/foreign credentials, wrong operation, copied/off/missing facade.
    const verifyCountBeforeEntry = worldDefault.verifierCalls.length;
    const validArgsA = { operationId: openedA.prepared.id, token: tokenOf(openedA.approvalUrl), address: buyerA.wallet };
    const validReqA = { accountId: buyerA.accountId, wallet: buyerA.wallet, action: 'agreementBeginRequest', args: validArgsA };

    for (const badAction of ['prepare', 'agreementIdentity', 'issueApprovalChallenge', 'unknownAction', undefined]) {
      await assert.rejects(
        invokeBuyerBegin(purchasesDefault, { ...validReqA, action: badAction }),
        TypeError,
        `unknown begin action ${String(badAction)} rejects TypeError`,
      );
    }
    for (const badArgs of [
      { ...validArgsA, token: undefined },
      { ...validArgsA, token: tokenOf(openedB.approvalUrl) },
      { ...validArgsA, operationId: 'purchase-missing' },
    ]) {
      const error = await refusalOf(invokeBuyerBegin(purchasesDefault, { ...validReqA, args: badArgs }));
      assert.equal(error.code, 'not_found', 'absent/foreign token or unknown operation refuses not_found');
    }
    const missingIdError = await refusalOf(invokeBuyerBegin(purchasesDefault, { ...validReqA, args: { token: validArgsA.token, address: buyerA.wallet } }));
    assert.equal(missingIdError.code, 'invalid_request', 'missing operationId refuses invalid_request');

    for (const badHandle of [undefined, null, Object.freeze({}), offHarness.app.services.purchases, { ...purchasesDefault }, Object.freeze({ ...purchasesDefault })]) {
      await assert.rejects(invokeBuyerBegin(badHandle, validReqA), TypeError, 'copied/off/missing facade rejects TypeError');
    }
    assert.equal(worldDefault.verifierCalls.length, verifyCountBeforeEntry, 'refused begin-entry controls trigger zero verifier calls');

    // Part 2: Offered fixture seller + real connector + real client adapter & approval-reader checks.
    // Enroll the fixture seller in the operator's participant-enrollment.json so post-begin discovery verifies.
    const offerDataDir = mkdtempSync(join(tmpdir(), 'seller-begin-enrollment-'));
    t.after(() => rmSync(offerDataDir, { recursive: true, force: true }));
    writeFileSync(join(offerDataDir, 'participant-enrollment.json'), JSON.stringify({
      format: 'dacs-participant-enrollment/v1',
      entries: [{
        claim: fixture.sellerClaim,
        profile: recordA.binding.profile,
        modules: TESTNET_PROFILE_TP1.tuple,
        evidence: 'fixture-seller-enrollment',
        revoked: false,
      }],
    }));
    worldOffer = await admittedSessionWorld(t, { settings: { ...ROOM, dataDir: offerDataDir } });
    const gateOffer = observed.gates.at(-1);
    const [buyer1, buyer2] = [await worldOffer.linkBuyer(), await worldOffer.linkBuyer()];
    activeSigner = buyer1.signBuyerMessage;

    const offer = { listing: fixture.listing, seller: fixture.sellerClaim, payee: fixture.sellerWallet };
    const first1 = await worldOffer.openSession(buyer1, { offer, idempotencyKey: 'seller-begin-b1-main' });
    const prepareFor = async (buyer, key) => {
      const { operation, approvalUrl } = await worldOffer.h.app.services.purchases.prepare({
        accountId: buyer.accountId,
        listingId: fixture.listing.listingId,
        version: fixture.listing.listingVersion,
        seller: fixture.sellerClaim,
        idempotencyKey: key,
        walletAddress: buyer.wallet,
        protocol: OFFLINE_AGREEMENT_MODE,
      });
      return { prepared: operation, approvalUrl, token: tokenOf(approvalUrl) };
    };
    const first2 = await prepareFor(buyer2, 'seller-begin-b2-main');
    const rec1 = observed.records.get(buyer1.wallet);
    const rec2 = observed.records.get(buyer2.wallet);
    assert.equal(rec1.transport.delegatedCommandsFor(first1.prepared), undefined, 'buyer1 resolver undefined before dispatch');
    assert.equal(rec2.transport.delegatedCommandsFor(first2.prepared), undefined, 'buyer2 resolver undefined before dispatch');

    const dispatchStep = (buyer, rec, action, operation, invoke) => gateOffer.dispatchBuyerProtocolAction({
      operation: worldOffer.h.app.services.ops.get(buyer.accountId, operation.id),
      binding: rec.binding,
      action,
      invoke,
    });

    // Observe the real resolver during agreementBeginRequest for both buyers:
    // exact { endpoint, approval }, own stored origin, both synchronous methods, distinct across buyers.
    const selectionsBefore = observed.resolverSelections.length;
    const req1 = await dispatchStep(buyer1, rec1, 'agreementBeginRequest', first1.prepared, () => (
      rec1.service.agreementBeginRequest({ operationId: first1.prepared.id, token: tokenOf(first1.approvalUrl), address: buyer1.wallet })
    ));
    const sel1 = observed.resolverSelections.slice(selectionsBefore).find((entry) => entry.wallet === buyer1.wallet && entry.answer);
    assert.ok(sel1?.answer, 'buyer1 resolver answered inside agreementBeginRequest');
    assert.deepEqual(Object.keys(sel1.answer).sort(), ['approval', 'endpoint']);
    assert.equal(sel1.answer.endpoint, fixture.origin);
    assert.ok(isSyncFunction(sel1.answer.approval.readBeginState) && isSyncFunction(sel1.answer.approval.read));
    assert.equal(rec1.transport.delegatedCommandsFor(req1.operation), undefined, 'buyer1 resolver undefined outside dispatch');

    const selectionsBefore2 = observed.resolverSelections.length;
    const req2 = await dispatchStep(buyer2, rec2, 'agreementBeginRequest', first2.prepared, () => (
      rec2.service.agreementBeginRequest({ operationId: first2.prepared.id, token: first2.token, address: buyer2.wallet })
    ));
    const sel2 = observed.resolverSelections.slice(selectionsBefore2).find((entry) => entry.wallet === buyer2.wallet && entry.answer);
    assert.ok(sel2?.answer, 'buyer2 resolver answered inside agreementBeginRequest');
    assert.deepEqual(Object.keys(sel2.answer).sort(), ['approval', 'endpoint']);
    assert.equal(sel2.answer.endpoint, fixture.origin);
    assert.notEqual(sel1.answer.approval, sel2.answer.approval, 'distinct approval readers across buyers');
    assert.equal(rec2.transport.delegatedCommandsFor(req2.operation), undefined, 'buyer2 resolver undefined outside dispatch');
    assert.equal(fixture.counts().authenticatedRequests, 0, 'begin request sends zero seller requests');
    assert.equal(fixture.counts().firstBytes, 0, 'begin request sends zero bytes');

    // Omitted or crossed resolver at transport construction refuses seller_agent_unavailable
    // with zero saved begin body, zero request records, zero attempts and zero bytes.
    const protoOpts1 = worldOffer.captured.protocols.find((opts) => opts.dacsProtocol.sellerTransport === rec1.transport);
    const serviceOpts1 = serviceFor(worldOffer, rec1);
    const makeProtocolWithResolver = (delegatedCommandsFor) => {
      const transport = createSourceDemoSellerTransport({
        authority: rec1.token,
        binding: rec1.binding,
        sessionPolicyFor: rec1.sessionPolicyFor,
        endpointProofFor: rec1.transport.endpointProofFor,
        effectBoundary: rec1.boundary,
        ...(delegatedCommandsFor === undefined ? {} : { delegatedCommandsFor }),
      });
      const protocol = createProtocolPurchases({
        ...protoOpts1,
        dacsProtocol: { ...protoOpts1.dacsProtocol, sellerTransport: transport },
      });
      return createPurchaseService({ ...serviceOpts1, protocol });
    };

    for (const [label, resolver] of [
      ['omitted resolver', undefined],
      ['crossed buyer resolver', rec2.delegatedCommandsFor],
    ]) {
      const fresh = await prepareFor(buyer1, `seller-begin-${label}`);
      const altService = makeProtocolWithResolver(resolver);
      const errReq = await refusalOf(dispatchStep(buyer1, rec1, 'agreementBeginRequest', fresh.prepared, () => (
        altService.agreementBeginRequest({ operationId: fresh.prepared.id, token: fresh.token, address: buyer1.wallet })
      )));
      assert.equal(errReq.code, 'seller_agent_unavailable', `${label} refuses seller_agent_unavailable on begin request`);
      const rowAfterReq = worldOffer.h.app.services.ops.get(buyer1.accountId, fresh.prepared.id);
      assert.equal(rowAfterReq.state.protocol.sessionBegin, undefined, `${label} saves no begin state`);
      assert.equal(rowAfterReq.state.protocol.sellerRequests, undefined, `${label} creates no request record`);

      // Also verify accept with an already-saved begin message and valid proof refuses before signed body / record / byte.
      const savedReq = await dispatchStep(buyer1, rec1, 'agreementBeginRequest', fresh.prepared, () => (
        rec1.service.agreementBeginRequest({ operationId: fresh.prepared.id, token: fresh.token, address: buyer1.wallet })
      ));
      const proofSig = await buyer1.signBuyerMessage(savedReq.message);
      const errAcc = await refusalOf(dispatchStep(buyer1, rec1, 'agreementBeginAccept', savedReq.operation, () => (
        altService.agreementBeginAccept({ operationId: fresh.prepared.id, token: fresh.token, buyerProofSignature: proofSig })
      )));
      assert.equal(errAcc.code, 'seller_agent_unavailable', `${label} refuses seller_agent_unavailable on begin accept`);
      const rowAfterAcc = worldOffer.h.app.services.ops.get(buyer1.accountId, fresh.prepared.id);
      assert.equal(rowAfterAcc.state.protocol.sessionBegin.body, undefined, `${label} saves no signed body`);
      assert.equal(rowAfterAcc.state.protocol.sellerRequests, undefined, `${label} creates no request record on accept`);
    }
    assert.equal(fixture.counts().firstBytes, 0, 'omitted/crossed resolvers transmit zero bytes');

    // Record-boundary reader removal: removing approvalReaderFor withholds the route (seller_agent_unavailable).
    {
      const fresh = await prepareFor(buyer1, 'seller-begin-record-boundary-remove');
      const savedReq = await dispatchStep(buyer1, rec1, 'agreementBeginRequest', fresh.prepared, () => (
        rec1.service.agreementBeginRequest({ operationId: fresh.prepared.id, token: fresh.token, address: buyer1.wallet })
      ));
      const proofSig = await buyer1.signBuyerMessage(savedReq.message);
      const savedApprovalReaderFor = rec1.approvalReaderFor;
      rec1.approvalReaderFor = null;
      try {
        const err = await refusalOf(dispatchStep(buyer1, rec1, 'agreementBeginAccept', savedReq.operation, () => (
          rec1.service.agreementBeginAccept({ operationId: fresh.prepared.id, token: fresh.token, buyerProofSignature: proofSig })
        )));
        assert.equal(err.code, 'seller_agent_unavailable', 'removed record approvalReaderFor withholds route');
      } finally {
        rec1.approvalReaderFor = savedApprovalReaderFor;
      }
      const row = worldOffer.h.app.services.ops.get(buyer1.accountId, fresh.prepared.id);
      assert.equal(row.state.protocol.sellerRequests, undefined, 'zero request records after record-boundary removal');
      assert.equal(fixture.counts().firstBytes, 0, 'zero bytes after record-boundary removal');
    }

    // Adapter reader faults: { endpoint }, missing readBeginState, non-callable readBeginState,
    // missing read, non-callable read -> each refuses public seller_agent_unavailable before client construction.
    const readerFaults = [
      ['endpoint only', ({ realAnswer }) => (realAnswer ? { endpoint: realAnswer.endpoint } : realAnswer)],
      ['missing readBeginState', ({ realAnswer }) => (realAnswer ? { endpoint: realAnswer.endpoint, approval: { read: realAnswer.approval.read } } : realAnswer)],
      ['non-callable readBeginState', ({ realAnswer }) => (realAnswer ? { endpoint: realAnswer.endpoint, approval: { readBeginState: 'not-a-fn', read: realAnswer.approval.read } } : realAnswer)],
      ['missing read', ({ realAnswer }) => (realAnswer ? { endpoint: realAnswer.endpoint, approval: { readBeginState: realAnswer.approval.readBeginState } } : realAnswer)],
      ['non-callable read', ({ realAnswer }) => (realAnswer ? { endpoint: realAnswer.endpoint, approval: { readBeginState: realAnswer.approval.readBeginState, read: 42 } } : realAnswer)],
    ];
    // The second buyer's purchases: an account may keep only a few prepared purchases open.
    for (const [label, fault] of readerFaults) {
      const fresh = await prepareFor(buyer2, `seller-begin-fault-${label}`);
      const savedReq = await dispatchStep(buyer2, rec2, 'agreementBeginRequest', fresh.prepared, () => (
        rec2.service.agreementBeginRequest({ operationId: fresh.prepared.id, token: fresh.token, address: buyer2.wallet })
      ));
      const proofSig = await buyer2.signBuyerMessage(savedReq.message);
      observed.resolverFault = fault;
      try {
        const err = await refusalOf(dispatchStep(buyer2, rec2, 'agreementBeginAccept', savedReq.operation, () => (
          rec2.service.agreementBeginAccept({ operationId: fresh.prepared.id, token: fresh.token, buyerProofSignature: proofSig })
        )));
        assert.equal(err.code, 'seller_agent_unavailable', `${label} refuses public seller_agent_unavailable`);
      } finally {
        observed.resolverFault = null;
      }
      const row = worldOffer.h.app.services.ops.get(buyer2.accountId, fresh.prepared.id);
      assert.equal(row.state.protocol.sellerRequests, undefined, `${label} creates zero request records`);
      assert.equal(fixture.counts().firstBytes, 0, `${label} transmits zero seller bytes`);
    }

    // Complete begin on buyer1's main purchase: verify 3x readBeginState (reserve, transmit, verified) and 0x read.
    const beginProofSig1 = await fixture.buyerApprovalProof(req1.message);
    const beginReadsBefore = observed.readerCalls.readBeginState.length;
    const fullReadsBefore = observed.readerCalls.read.length;
    activeSaveCheck = () => worldOffer.h.app.services.ops.get(buyer1.accountId, first1.prepared.id);
    const accept1 = await dispatchStep(buyer1, rec1, 'agreementBeginAccept', req1.operation, () => (
      rec1.service.agreementBeginAccept({ operationId: first1.prepared.id, token: tokenOf(first1.approvalUrl), buyerProofSignature: beginProofSig1 })
    ));
    activeSaveCheck = null;
    assert.equal(accept1.claim, fixture.delegatedClaim);
    const savedAfterAccept1 = worldOffer.h.app.services.ops.get(buyer1.accountId, first1.prepared.id);
    assert.equal(savedAfterAccept1.state.protocol.sessionBegin.claim, fixture.delegatedClaim, 'retained sessionBegin.claim matches seller claim');
    assert.equal(beforeSendChecks.length, 1, 'save-before-send check ran once before transmission');
    fixture.verifyAnswer({ requestId: savedAfterAccept1.state.protocol.sessionBegin.requestId, claim: accept1.claim });
    const beginReadsDuring = observed.readerCalls.readBeginState.slice(beginReadsBefore);
    assert.deepEqual(
      beginReadsDuring.map(({ purchaseId }) => purchaseId),
      [first1.prepared.id, first1.prepared.id, first1.prepared.id],
      'one readBeginState per begin stop check (reserve, before transmit, before verified return)',
    );
    assert.equal(observed.readerCalls.read.length, fullReadsBefore, 'zero full approval.read calls during begin');
    assert.equal(fixture.counts().authenticatedRequests, 1);
    assert.equal(fixture.counts().firstBytes, 1);
    assert.equal(connectorScope.calls().other, 0, 'zero unexpected connector constructions during begin');
    assert.equal(fixture.discoveryCount(), 0, 'zero discovery GETs during begin');

    // Post-delegation bootstrap foreign-buyer check: keep endpoint, approval origin, revision,
    // binding, dates and purchase fixed; substitute only buyer on the first approval.read(purchaseId).
    // Enable discovery only now, after confirming begin performed zero discovery reads.
    discoveryContext = { binding: rec1.binding, local: rec1.admission.currentLocal() };
    connectorScope.enableDiscovery();
    const identityRes = await worldOffer.h.app.services.purchases.agreementIdentity({
      operationId: first1.prepared.id,
      token: tokenOf(first1.approvalUrl),
      address: buyer1.wallet,
    });
    assert.ok(identityRes.delegation?.message, 'agreementIdentity returns delegation message');
    const delegationSignature = buyer1.signBuyerMessage(identityRes.delegation.message);

    const requestsAfterSetup = fixture.counts().authenticatedRequests;
    const bytesAfterSetup = fixture.counts().firstBytes;
    const fullReadsAfterSetup = observed.readerCalls.read.length;

    observed.readOverride = ({ purchaseId, answer }) => {
      assert.equal(purchaseId, first1.prepared.id);
      assert.equal(answer.current, true, 'real approval reader returned valid current approval');
      assert.equal(answer.buyer, buyer1.user.wallet.claim);
      return { ...answer, buyer: buyer2.user.wallet.claim };
    };
    let bootstrapError;
    try {
      bootstrapError = await refusalOf(dispatchStep(buyer1, rec1, 'agreementDelegation', identityRes.operation, () => (
        rec1.service.agreementDelegation({ operationId: first1.prepared.id, token: tokenOf(first1.approvalUrl), delegationSignature })
      )));
    } finally {
      observed.readOverride = null;
    }

    assert.equal(bootstrapError.code, 'approval_scope_changed', 'foreign buyer at post-delegation approval.read refuses approval_scope_changed');
    assert.equal(observed.readerCalls.read.length - fullReadsAfterSetup, 1, 'exactly one approval.read call at bootstrap boundary');
    assert.equal(fixture.counts().authenticatedRequests, requestsAfterSetup, 'zero seller requests from bootstrap refusal');
    assert.equal(fixture.counts().firstBytes, bytesAfterSetup, 'zero seller bytes from bootstrap refusal');
    const rowAfterBootstrap = worldOffer.h.app.services.ops.get(buyer1.accountId, first1.prepared.id);
    assert.equal(rowAfterBootstrap.state.protocol.challenge, undefined, 'no accepted challenge answer after refusal');
    assert.equal(rowAfterBootstrap.state.protocol.identity, undefined, 'no follow-on identity state after refusal');
    const bootstrapKey = Object.keys(rowAfterBootstrap.state.protocol.sellerRequests ?? {}).find((key) => key.includes('-bootstrap'));
    assert.ok(bootstrapKey, 'reserved bootstrap attempt is tracked');
    const bootstrapRecord = rowAfterBootstrap.state.protocol.sellerRequests[bootstrapKey];
    assert.equal(bootstrapRecord.lastClass, 'not-sent', 'client preserves NOT_SENT disposition on proven non-dispatch');
    assert.equal(bootstrapRecord.answer, undefined, 'reserved attempt holds no seller answer');

    // Closed facade rejects invokeBuyerBegin synchronously as soon as close starts.
    const closingDefault = worldDefault.h.app.services.switchOn.close();
    try {
      await assert.rejects(invokeBuyerBegin(purchasesDefault, validReqA), TypeError, 'closing facade rejects TypeError');
    } finally {
      await closingDefault;
    }
  } finally {
    for (const resource of [offHarness, worldOffer, worldDefault, fixture]) {
      try {
        await resource?.close();
      } catch (error) {
        cleanupErrors.push(error);
      }
    }
    try {
      connectorScope.close();
    } catch (error) {
      cleanupErrors.push(error);
    }
    observerHooks.deregister();
    delete globalThis.__sellerBeginObserver;
  }
  if (cleanupErrors.length > 0) throw cleanupErrors[0];
});
