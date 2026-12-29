// A Start from the page to the paid-for Agreement on the installed client: its own purchase service, journal and store behind the
// portal's and the Agreement CREATE's real routes, the real Start store, delivery store and stop file. The page side is the page's
// own `runStart` and gate. Doubles: the node, the seller and the wallet, each with its own test keys. Nothing leaves this machine.
//
// Import ./lift-purchase-hold.mjs before this module.
import assert from 'node:assert/strict';
import http from 'node:http';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import * as client from '@kynesyslabs/dacs-client';
import { purchaseReadAccess } from '../../src/sdk/switch-on.mjs';
import { PAID_WRITE_FEE_CEILING_OS } from '@kynesyslabs/dacs-client';
import { boundedJson } from '../../public/portal/embedded-wallet/bounded-http.mjs';
import { ebSign, ebTransmit } from '../../public/portal/embedded-wallet/effect-boundary.mjs';
import { checkSellerSessionDelegation, sameWireProfile, TP1_IDENTITY_RECORD } from '../../public/portal/seller-session-delegation.mjs';
import { sellerTextLine } from '../../public/portal/seller-text.mjs';
import { tp1WireProfile } from '../../public/portal/tp1-profile.mjs';
import { createIntentGate } from '../../public/portal-intent/gate.mjs';
import { runStart } from '../../public/portal-intent/start-flow.mjs';
import { CREATE_JOURNAL_HEADER, createAgreementCreateDelivery } from '../../src/portal/agreement-create-delivery.mjs';
import { createAgreementCreateEvidenceRouter } from '../../src/portal/agreement-create-evidence.mjs';
import { canonicalWithPreserved } from '../../src/portal/agreement-create-lane.mjs';
import { createAgreementCreateRouter } from '../../src/portal/agreement-create-routes.mjs';
import { createRecoveryRows } from '../../src/sdk/purchase-recovery.mjs';
import { createPortalRouter } from '../../src/portal/routes.mjs';
import { createStartIntents } from '../../src/portal/start-intent.mjs';
import { anchorStands, endAgreement, endRetired, lastAnchorEvent, releaseUnsentAgreement, shownPurchase } from '../../src/sdk/unsent-agreement.mjs';
import { createStopFileCheckSync } from '../../src/stop-file.mjs';
import { createStopGuard } from '../../src/stop-guard.mjs';
import { createLogger } from '../../src/util/log.mjs';
import { createSignedLaneReader, createSignedRelayAdmission } from '../../src/wallet/signed-relay-admission.mjs';
import { fixtureLocator } from '../fixtures/listings.mjs';
import { issueCreate, rpcHeaders, signedCreateRecord } from './create-evidence-world.mjs';
import { WORLD_NETWORK_FEE_OS } from './create-delivery-world.mjs';
import { createWorld } from './effect-boundary-doubles.mjs';
import { openInstalledPurchases } from './installed-purchases.mjs';
import { PUBLIC_ORIGIN } from './relay-world.mjs';

const ACCOUNT = 'acct_installed_start', DELEGATION_PREFIX = 'dacs-seller-http:v1:delegation:', CREATE_FEE_OS = String(WORLD_NETWORK_FEE_OS / 2n);

/** What the client saves on the way to the plan and `seedDelegatedPurchase` leaves out, so that the page can check the purchase. */
function completeRow({ opened: { db }, purchase, seller }) {
  const { terms, state } = purchase.read(), p = state.protocol, { payload } = p.sessionDelegation, { generatedAt } = p.planned.draft;
  const fullTerms = { ...terms, listing: { ...terms.listing, anchor: { kind: 'storage-program', locator: fixtureLocator(seller.wallet.address) } }, protocol: { ...terms.protocol, wireProfile: tp1WireProfile() } };
  const requestId = 'c0ffee00-0000-4000-8000-000000000001', { presentation, ...bundle } = p.buyerBundle, { sessionNonce } = bundle;
  assert.equal(presentation.signatures.length, 1);
  const scope = { ...p.sessionBegin.scope, route: '/dacs/v1/sessions/begin' }, { jobId, buyer, seller: sellerClaim, listingPin, expiresAt } = scope;
  const proofPayload = { requestId, jobId, buyer, seller: sellerClaim, listingPin, expiresAt, scopeHash: sha256Hex(canonicalize(scope)) };
  const protocol = { ...p, delegationMessage: DELEGATION_PREFIX + canonicalize(payload), challengeScope: { generatedAt },
    sessionBegin: { ...p.sessionBegin, scope, requestId, claim: `did:demos:agent:${payload.sessionPublicKey}`, proofPayload, buyerProofMessage: `dacs-session-begin:v1:${canonicalize(proofPayload)}` },
    identity: { bundle, message: `dacs-bundle-presentation:v1:${sha256Hex(canonicalize(bundle))}` }, challenge: { sessionNonce, expiresAt: payload.expiresAt },
    contextChallenge: { answer: { sessionNonce } }, contextAcceptance: { requestId: 'TEST-context', resolved: { disposition: 'present' } } };
  db.prepare('UPDATE operations SET terms = ?, terms_hash = ?, state = ? WHERE id = ?').run(JSON.stringify(fullTerms), sha256Hex(canonicalize(fullTerms)), JSON.stringify({ ...state, protocol }), purchase.id);
}

/**
 * Opens the world with one purchase whose Agreement waits for the buyer's signature, and serves it on loopback. `submits` and
 * `rechecks` list the client's calls, `ended` why the server ended the purchase, `requests` counts what the client handed to the delivery store, `agreements` the Agreement
 * messages that the wallet signed, `agreementPrompts` the number requested before approval, `signAnswers` the server replies. `afterSave` runs once, right after
 * the delivery is saved and before the client has its answer. `beforeSellerAnswer` runs once, before the seller's next answer.
 * `beforeSign` runs once, with the Agreement signature, before the page sends its sign step. `askWaitMs` is the delivery store's
 * limit of a wait, or its own when it is left out.
 */
export async function installedStart(t, { askWaitMs, reserve, ungranted = false, passiveLink = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'installed-start-')), killPath = join(dir, 'KILL');
  const w = { submits: [], rechecks: [], ended: [], requests: 0, agreementPrompts: 0, agreements: [], signAnswers: [], afterSave: null, beforeSellerAnswer: null, beforeSign: null, loseSignAnswer: false, logs: [] };
  let world, delivery, anchorJournal;
  const wallet = () => delivery.walletFactoryFor(world.purchase.id)();
  async function sellerAnswered() {
    const then = w.beforeSellerAnswer;
    w.beforeSellerAnswer = null;
    await then?.();
  }
  world = await openInstalledPurchases(t, { accountId: ACCOUNT, signedVet: true, savedApproval: true, sharedJournal: Boolean(reserve), walletAgreement: { readAgreementDelivery: args => delivery.releaseRecord(args) }, sellerAnswered, walletFactory(options) {
    ({ anchorJournal } = options);
    return { getPublicAccount: () => wallet().getPublicAccount(), getWriteProfile: () => wallet().getWriteProfile(), async request(input, given) {
      w.requests += 1;
      const answer = await wallet().request(input, given), then = w.afterSave;
      w.afterSave = null;
      await then?.();
      return answer;
    } };
  } });
  const { opened, purchase, buyer, clock, node } = world, { db, ops, service } = opened, { accounts, challenges, relayAccess } = opened.world, logger = createLogger({ level: 'error', sink: line => w.logs.push(line) });
  completeRow(world);
  const ids = reserve?.(world), rows = createRecoveryRows({ db, now: clock.now });
  if (!reserve) {
    accounts.walletLinkGeneration ??= address => accounts.walletOwner(address) === ACCOUNT ? 'TEST-link' : null;
    rows.create({ operationId: purchase.id, accountId: ACCOUNT, wallet: buyer.address,
      accounts, currentBindingDigest: () => '1'.repeat(64) });
  }
  Object.defineProperty(world.stop, 'on', { get: () => existsSync(killPath), set() { throw new Error('the stop file decides'); } });
  // The routes ask with the purchase and the client with its token, as in the server's own facade.
  const purchases = Object.freeze({ ...service, portalEvidence: operation => service.portalEvidence(operation.id, purchase.token),
    // The server reads a live handoff without saving expiry. The next client action owns that transition.
    ...(passiveLink && { portalOperation(id, token) {
      const operation = ops.getByHandoff(id, token);
      assert.equal(purchaseReadAccess(operation, clock.now), 'live');
      assert.equal(operation.id, id);
      assert.equal(accounts.walletOwner(operation.terms.buyer.wallet), operation.accountId);
      return operation;
    } }),
    agreementSubmit(args) { w.submits.push(args); return service.agreementSubmit(args); },
    protocolRecheck(args) { w.rechecks.push(args); return service.protocolRecheck(args); } });
  // As in the server: ends a purchase whose request no wallet fetched, and then the client frees its wallet.
  const signedLane = createSignedLaneReader({ db, now: clock.now }), end = args => endAgreement({ ...args, db, ops, delivery, signedLane, now: clock.now });
  async function endPurchase({ accountId, operationId, why }) {
    const ended = end({ accountId, operationId, why });
    if (ended.state === 'ended') w.ended.push(why);
    return { ended, walletRelease: ended.state === 'ended' && anchorStands(lastAnchorEvent(ops, operationId))
      ? await releaseUnsentAgreement({ act: (name, args) => service[name](args), end, delivery, signedLane, ops, accountId, wallet: buyer.address, now: clock.now, pathHeld: () => false, stopped: () => world.stop.on }) : null };
  }
  const starts = createStartIntents({ purchases, accounts, now: clock.now, reservedStartId: id => rows.get(id)?.start_id ?? null, endWithdrawn: id => delivery.endWithdrawn(id), paidWriteFeeCeilingOs: PAID_WRITE_FEE_CEILING_OS, chain: { getAddressNonce: async address => node.nonceOf(address) },
    readPurchase: (id, token) => ops.getByHandoff(id, token), admittedBindingFor: async operation => Object.freeze({ state: 'admitted', wallet: operation.terms.buyer.wallet }) });
  const stopSync = createStopFileCheckSync({ dataDir: dir, logger }), stopGuard = createStopGuard({ stopped: stopSync, db, dataDir: dir, now: clock.now, logger });
  stopGuard.start();
  delivery = createAgreementCreateDelivery({ db, starts, signedLane, now: clock.now, askWaitMs, gates: { purchasesOn: () => true, bindingCause: () => null, stopped: stopGuard.stoppedNow, pathHeld: () => false, endPurchase,
    deliveryIdFor: id => rows.get(id).delivery_id, followStart: ids?.followStart ?? rows.followStart, endRetired: ended => endRetired({ ...ended, ops, signedLane, now: clock.now }) } });
  const signedAdmission = createSignedRelayAdmission({ db, relayAccess, accounts, delivery, signedLane, registeredNativeTransport: world.held.transport, journalOf: () => opened.journal,
    currentBinding: () => ({ current: true, binding: world.held.admission.binding }), stopped: stopGuard.stoppedNow, clientNamespace: client, feeCeilingOs: PAID_WRITE_FEE_CEILING_OS, now: clock.now });
  const shared = { purchases, accounts, challenges, relayAccess, stopGuard, logger, now: clock.now };
  const evidence = createAgreementCreateEvidenceRouter({ delivery, journal: opened.journal, readPurchase: (id, token) => ops.getByHandoff(id, token), accounts, stopGuard, logger, now: clock.now });
  const server = http.createServer(express().use(evidence).use(createAgreementCreateRouter({ ...shared, delivery, starts, signedAdmission: ungranted ? null : signedAdmission })).use(createPortalRouter({ ...shared, db, stopSync, createDelivery: delivery, journal: opened.journal, startIntents: starts, endPurchase,
    ...(ids && { signedAdmission, signedTransport: world.held.transport, operations: ops, requestAccount: async () => ACCOUNT,
      nativeProfile: {}, nativeTransportFor: async () => { throw new Error('unexpected passive request'); } }),
    config: { publicOrigin: PUBLIC_ORIGIN, intentApproval: 'on', portalAutoAdvance: 'off' }, timeline: { record() {} },
    shownPurchase: ({ accountId, operationId, status }) => shownPurchase({ ops, delivery, accountId, operationId, status, now: clock.now }) })));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }); rmSync(dir, { recursive: true, force: true }); });
  const origin = `http://127.0.0.1:${server.address().port}`;

  /** Posts to a route of the purchase, by default as its own buyer. Returns the status with the answer's members. */
  async function post(route, body = {}, { id = purchase.id, token = purchase.token, headers = {} } = {}) {
    const response = await fetch(`${origin}/portal/api/purchase/${id}/${route}`, { method: 'POST', headers: { 'content-type': 'application/json', connection: 'close', ...headers }, body: canonicalWithPreserved({ token, ...body }, body.record?.signedTransaction?.content) });
    return { http: response.status, ...await response.json() };
  }

  // The purchase's first Start in this process, before any step was saved. The session steps that follow it are the seeded ones.
  const seeded = db.prepare('SELECT state FROM operations WHERE id = ?').get(purchase.id).state, setState = db.prepare('UPDATE operations SET state = ? WHERE id = ?');
  setState.run(JSON.stringify({ protocol: { stage: 'identity', listing: JSON.parse(seeded).protocol.listing } }), purchase.id);
  assert.equal((await post('intent/start', { address: buyer.address, buyerClick: true })).error, 'not_configured', 'the begin step needs the whole server');
  setState.run(seeded, purchase.id);

  const gate = createIntentGate({ approve: async () => true, checkDelegation: checkSellerSessionDelegation, sameWireProfile, tp1IdentityRecord: TP1_IDENTITY_RECORD, now: clock.now });
  w.agreementPrompts = 0;
  // The wallet: it signs what the gate lets through, once per message, and hands the signature to the page's own submit.
  gate.attach({ isLocked: () => false, getPublicAccount: () => ({ address: buyer.address }), async request({ method, params: [asked], effect }) {
    if (method === 'readEffectHistory') return { success: true, data: { lane: asked.lane, identity: null, hash: null, records: [] } };
    assert.equal(method, 'sign');
    if (effect.purpose === 'agreement') w.agreementPrompts += 1;
    if (await gate.approve({ method, address: buyer.address, message: asked }) !== true) return { success: false, error: { code: 'user_rejected' } };
    const boundary = createWorld({ operationId: effect.operationId, lane: JSON.stringify(['msg', effect.operationId, effect.purpose, sha256Hex(asked)]) }), signature = new Uint8Array(buyer.signBytes(asked));
    boundary.checks.approval = () => effect.approval();
    const { outcomes: [outcome] } = await boundary.runPass({ approvalRevision: effect.approvalRevision,
      sign: handle => ebSign(async () => { if (effect.purpose === 'agreement') w.agreements.push(asked); return signature; }, handle)(),
      stages: [{ name: 'dispatch', send: (handle, bytes) => ebTransmit(value => effect.submit(Buffer.from(value).toString('hex')), handle)(bytes) }] });
    return outcome?.state === 'acknowledged' ? { success: true, data: { signature: Buffer.from(signature).toString('hex'), type: 'ed25519', address: buyer.address, submitted: outcome.result } }
      : { success: false, error: { code: 'dispatch_not_acknowledged' } };
  } });

  return Object.assign(w, { ...world, db, ops, starts, delivery, stopGuard, post, origin,
    stopFile: { create: () => writeFileSync(killPath, ''), remove: () => rmSync(killPath) },
    /** A click on Start, with every step of the page after it. With `loseSignAnswer` the page never gets the answer of its signed step. */
    clickStart: () => runStart({ id: purchase.id, token: purchase.token, address: buyer.address, gate, origin, sdk: true, sellerTextLine, now: clock.now, wait: async () => {}, stage5: async ({ view }) => view,
      api: async () => { throw new Error('the page asks nothing else'); },
      async boundedJson(path, options) {
        const then = path.endsWith('/intent/sign') ? w.beforeSign : null;
        if (then) w.beforeSign = null;
        await then?.(JSON.parse(options.body).agreementSignature);
        const reply = await boundedJson(`${origin}${path}`, options);
        if (path.endsWith('/intent/sign')) w.signAnswers.push(reply);
        if (!w.loseSignAnswer || !path.endsWith('/intent/sign')) return reply;
        w.loseSignAnswer = false;
        throw Object.assign(new Error('TEST the answer is lost'), { code: 'bounded_network' });
      } }),
    record: () => starts.current(purchase.id),
    saved: () => db.prepare('SELECT * FROM agreement_create_deliveries').all(),
    paused: () => db.prepare('SELECT count(*) AS n FROM stop_suspensions WHERE operation_id = ?').get(purchase.id).n === 1,
    attempt: () => purchase.read().state.protocol.attempts?.at(-1)?.reason ?? null,
    /** The wallet's fetch of the saved request over its two routes: a challenge, and the claim that it signs. */
    async fetchRequest() {
      const challenge = await post('agreement-create/challenge', { start: starts.current(purchase.id).id });
      if (challenge.http !== 200) return challenge;
      return post('agreement-create/claim', { challengeId: challenge.challengeId, signature: buyer.signHex(challenge.message), feeCeilingOs: challenge.delivery.feeCeilingOs });
    },
    /** Admit the wallet's bind and signature against the grant of this fetch before writing any browser stage. */
    async leaseCreate({ capability }) {
      const { address } = buyer;
      const bind = async body => {
        const headers = rpcHeaders(buyer, clock.at++);
        const access = relayAccess.admit({ presented: capability, wallet: address, phase: body.phase });
        signedAdmission.admitBinding({ access, body, rawBody: JSON.stringify(body), headers });
        const answer = await world.held.transport.walletBinding(body, headers);
        if (body.phase === 'signature') signedAdmission.recordLease({ access, leaseId: answer.leaseId });
        return answer;
      };
      const { binding } = await bind({ phase: 'bind', address });
      const { leaseId } = await bind({ phase: 'signature', address, binding });
      return leaseId;
    },
    /** Signs a fetched `request` as the wallet does. Returns the first record that the browser stores for it. */
    signRequest: request => signedCreateRecord(buyer, JSON.parse(Buffer.from(request, 'base64')), CREATE_FEE_OS),
    /** Stores a wallet `record` in the server's lane over the journal route, with the capability of the fetch. */
    storeRecord: (journalCapability, record) => post('agreement-create/journal', { op: 'put', lane: record.lane, record }, { headers: { [CREATE_JOURNAL_HEADER]: journalCapability } }),
    /** Sends a stored `record` through the held transport: one confirmation and one broadcast. */
    async broadcast({ signedTransaction }, leaseId) {
      clock.at += 1000;
      await issueCreate(world.held.transport, buyer, signedTransaction, clock, leaseId);
    },
    /** The stage of the client's own plan for this purchase's CREATE, or null. The wallet is held until it is `verified` or `denied-unsigned`. */
    async planStage() { return (await w.createPlan())?.stage ?? null; },
    async createPlan() {
      return (await opened.journal.entries()).find(([key, plan]) => key.startsWith('sr2/adapter/') && plan.artifact.jobId === purchase.jobId)?.[1];
    },
    /** The wallet's one CREATE of a fetched `request`: signed, recorded in the wallet's journal and sent through the held transport. */
    async sendCreate(request, submit = issueCreate, sign = signedCreateRecord) {
      const { lane, ...record } = await sign(buyer, JSON.parse(Buffer.from(request, 'base64')), CREATE_FEE_OS);
      clock.at += 1000;
      await anchorJournal.withWalletLock(lane, () => anchorJournal.put(lane, record));
      await submit(world.held.transport, buyer, record.signedTransaction, clock);
      await anchorJournal.withWalletLock(lane, () => anchorJournal.put(lane, { ...record, stage: 'broadcast-accepted' }));
    },
    /** The page's re-check: polls until the server's work has settled. */
    async recheck(body = {}) {
      for (let first = body; ; first = {}) {
        const view = await post('protocol/recheck', first);
        if (view.http !== 200 || !view.poll.pending) return view;
      }
    },
    /** How often the node was asked to confirm and to broadcast a transaction. */
    sent: () => ['confirmTx', 'broadcastTx'].map(name => node.reads.filter(read => read === name).length) });
}
