import { METHODS } from 'node:http';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync, readdirSync, realpathSync } from 'node:fs';
import express from 'express';
import { auth } from '@modelcontextprotocol/client';
import { contentHash } from '@kynesyslabs/dacs';
import { DEVNET_NATIVE_BINDING_PATH, DEVNET_NATIVE_RPC_PATH, NotConfiguredError, SellerRefusedError, SellerUnavailableError } from '@kynesyslabs/dacs-client';
import { LISTINGS_RESOURCE_URI, SIGNALS_LISTINGS_RESOURCE_URI, CURRENT_LISTINGS_RESOURCE_URI, REPORT_STATUS_RESOURCE_URI, SHOWCASE_STATUS_RESOURCE_URI, STATUS_RESOURCE_URI } from '../../src/mcp/ui.mjs';
import { createMcpServerFactory } from '../../src/mcp/server.mjs';
import { createAgreementCreateEvidenceRouter } from '../../src/portal/agreement-create-evidence.mjs';
import { createAgreementCreateRouter } from '../../src/portal/agreement-create-routes.mjs';
import { createPortalRouter, linkProofCode, linkToken } from '../../src/portal/routes.mjs';
import { createStartIntents } from '../../src/portal/start-intent.mjs';
import { createRecoveryRows } from '../../src/sdk/purchase-recovery.mjs';
import { PURPOSES } from '../../src/wallet/challenges.mjs';
import { IDENTITY_READ_LIMITS } from '../../src/identities.mjs';
import { GITHUB_VET_STATUS } from '../../src/identity-signals/github.mjs';
import { AccountError } from '../../src/accounts.mjs';
import { OperationError } from '../../src/operations.mjs';
import { OutboundError } from '../../src/util/http.mjs';
import { AGREEMENT_PROFILE } from '../../src/sdk/purchase-hold.mjs';
import { FIXTURE_PROFILE } from '../../public/portal-intent/intent.mjs';
import { sellerData } from '../../src/mcp/seller-content.mjs';
import { setup, ctx, logger, cases } from '../fixtures/mcp-seller-content.mjs';
import { createEphemeralWallet } from '../fixtures/wallet.mjs';
import { createStage5 } from '../../public/portal-intent/create-stage.mjs';
import { savedAgreement, requestFor } from './saved-agreement.mjs';
import { createFixedPriceAgreementSigningPlan, fixedPriceAgreementSignedBytes } from '@kynesyslabs/dacs';
import { HOSTILE, canary, freshFetch } from './hostile-text.mjs';
import { showInApp } from './app-output-dom.mjs';
import { mountPaths } from './mount-paths.mjs';
import { NO_PATH, parseSource, routeFiles, scanRoutes } from './route-scan.mjs';
import { startHarness } from './harness.mjs';
import { CookieJar, TestOAuthProvider, beginAuthorizationInBrowser } from './oauth.mjs';
// The Start routes answer behind the purchase hold only: import this fixture first and the present file after it.
import { START_ROUTES } from './start-routes.mjs';
import { driveDelivery, driveSwitchOn, openSwitchOn } from './switch-on-answers.mjs';

export { HOSTILE };
const root = fileURLToPath(new URL('../../', import.meta.url));
const require = createRequire(new URL('../../package.json', import.meta.url));
const ts = require('typescript');
const parser = realpathSync(require.resolve('typescript'));
const source = file => readFileSync(join(root, file), 'utf8');

export { mirrorSource } from './output-mirror.mjs';

/** Tools that carry the purchase projection. */
export const purchaseTools = ['prepare_purchase', 'get_purchase_status', 'verify_deal'];
/** Registered path before substituting the stored purchase id. */
export const purchasePath = '/portal/api/purchase/:id';
const probe = '/portal/wallet-extension-probe', rpc = '/portal/api/wallet-rpc';
const authorize = '/portal/authorize/:uid/api/', link = '/portal/api/link/', identityPath = '/portal/api/identity/:id/';
const purchase = purchasePath + '/';
const readFlags = ['recoveryHeld', 'linkChanged', 'linkReadbackOnly'];
const readActions = ['auto/recheck', 'protocol/recheck', 'report'];
const purchaseKeys = 'serverNow id status terms termsHash delivery expiresAt linkExpiresAt sellerSuspension writesSuspended agreementSignatureSaved agreementWaitingForSeller evidence';
const optional = 'paymentReview agreementSigningRevision recoveryHeld linkChanged linkReadbackOnly linkClosed nodeChanged planRunning canDecline writesStopped startPossible purchaseHeld walletHeld autoAdvance sellerName sellerIdentity showcaseProgress';
// The members that one purchase route adds only to some of its answers.
const endings = ['ended', 'walletRelease'], handoffs = ['paymentFeeCeilingOs', 'relayAccess paymentEnd', 'refusal'];
const sometimes = { view: [...endings, 'paymentNotSent'], decline: endings, approve: handoffs, handoff: handoffs, report: ['paymentStatus', 'walletReports', 'poll', 'paymentNotSent'], 'protocol/recheck': ['paymentStatus', 'verification', 'paymentNotSent'], 'auto/recheck': ['paymentNotSent'] };
const release = 'walletRelease.state walletRelease.purchaseId';
const words = text => text.split(' ').filter(Boolean);
const expand = (prefix, fields) => words(fields).map(key => prefix + key);
const envelope = path => expand(path + '.', 'label text truncated');
const terms = 'network rail buyer.wallet seller.claim seller.payee listing.listingId listing.version listing.contentHash price.amount price.amountOs approvalExpiresAt protocol.profile protocol.jobId domain.mode';
const protocol = 'stage revision profile next lastAttempt.at lastAttempt.step lastAttempt.outcome lastAttempt.reason layers.service delivery.evidencePublication delivery.evidenceHold.status delivery.evidenceHold.reason delivery.status delivery.fulfilmentId delivery.deliverableRef.anchor.kind delivery.deliverableRef.anchor.locator delivery.deliverableRef.contentHash delivery.anchorReceipt.nativeAddress delivery.anchorReceipt.blockRef.id delivery.anchorReceipt.blockRef.height delivery.anchorReceipt.blockRef.timestamp';
const identity = 'identities.github[].';
const repositories = identity + 'signals.stars.top[].';
const identityMetadata = words('status label otherAssociations unrecognizedEntries identities.x identities.domains evidence.network evidence.mode evidence.rpcOrigin evidence.observedAt evidence.note evidence.readLimits.source evidence.readLimits.authority evidence.readLimits.freshness evidence.readLimits.projection')
  .concat(expand(identity + 'signals.', 'vetStatus bindingStatus label cache source stars.total stars.repositories stars.complete stars.top[].stars stars.top[].archived'));
const sellerFields = [...identityMetadata, identity + 'value', identity + 'url', repositories + 'name', repositories + 'url'];
const modelIdentity = [...identityMetadata, identity + 'value', identity + 'url', ...envelope(repositories + 'name'), ...envelope(repositories + 'url')];
const ledger = expand('showcaseProgress.', 'version status profile substrate stages[].name stages[].state stages[].reason stages[].evidence')
  .concat(expand('showcaseProgress.stages[].evidence[].', 'label state check reason txHash block artifactKey artifactHash scope'));
// A passive read returns the node's observation and the limits of that read.
// The model copy wraps unknown diagnostics, including authority and a non-null termsMatch.
const readback = 'verification.outcome verification.observationScope verification.finality verification.attribution verification.fulfillment';
const observation = expand('verification.observation.', 'status txHash payer payee amountOs blockNumber includedAt sourceDisposition');
const diagnostics = expand('verification.observation.', 'reason kind code');
const tools = {
  search_agents: ['cursor directoryOrigin evidenceMode note', ...expand('results[].', 'listingId version seller status contentHash verified'),
    ...expand('results[].', 'sellerName title description category tags priceHint currency').flatMap(envelope), ...modelIdentity.map(key => 'results[].sellerIdentity.' + key)],
  get_listing: ['listingId version seller transactable disposition eligibility standardReaderInput contentHash checks[].name checks[].ok price.amount price.currency price.amountOs evidence.chainMode',
    ...words('validity title description publicEndpoint').flatMap(envelope)],
  get_profile: ['id nickname'],
  get_account_status: ['accountId wallets agents purchases authMode'],
  get_identities: ['accountId wallets operations readLimits.source readLimits.authority readLimits.freshness readLimits.projection note identityActions.capability identityActions.scope identityActions.requiredLiveChecks[]'],
  start_identity_action: ['id status walletAddress portalUrl note'],
  start_wallet_link: ['linkUrl expiresAt proofCode'],
  cancel_wallet_handoff: ['operationId status cancelled', release],
  prepare_purchase: ['created', release, ...modelIdentity.map(key => 'sellerIdentity.' + key)],
  get_purchase_status: ['terms.paymentPossibleUntil approval expectedNonce reportedTxHash settlement history history[].at history[].type history[].seq history[].data.status historyTruncated recoveryHeld'],
  start_showcase: ['livePurchaseComposed', ...expand('choices[].', 'id title realTransactions url startWith startWith[] needs needs[] note')],
  verify_deal: [readback, 'verification.chainMode verification.termsMatch verification.observation', ...observation,
    ...['verification.authority', 'verification.termsMatch', 'verification.reason', ...diagnostics].flatMap(envelope)],
};
const purchaseModel = [...ledger, ...ledger.flatMap(envelope), 'operationId status next approvalUrl termsHash linkExpiresAt', ...expand('terms.', 'network rail buyerWallet seller payee listingId version listingContentHash amount amountOs approvalExpiresAt'),
  ...expand('protocol.', protocol), ...words('protocol.lastAttempt.reason protocol.delivery.evidenceHold.reason').flatMap(envelope), ...expand('protocol.delivery.report.', 'label text contentHash coordinates.address coordinates.block.id coordinates.block.height coordinates.block.timestamp truncated')];
const json = {
  [authorize + 'view']: 'prompt clientName clientNote redirectOrigin resource scopes[].scope scopes[].description resourceScopes[]',
  [authorize + 'challenge']: 'challengeId message address expiresAt', [authorize + 'complete']: 'redirectTo',
  [link + 'view']: 'state accountId expiresAt accountWallets', [link + 'challenge']: 'challengeId message address expiresAt',
  [link + 'complete']: 'linked alreadyLinked address',
};
for (const action of words('view connected proof request report cancel')) {
  json[identityPath + action] = 'id status statusHelp terms.username proofUrl username expiresAt evidenceMode walletOutcome history' + (action === 'request' ? ' walletRequest.message' : '');
}
const listingPin = 'listingPin.listingId listingPin.version listingPin.contentHash', anchored = 'anchor.kind anchor.locator contentHash';
const delegationFields = prefix => [prefix + 'message', ...expand(prefix + 'payload.', `version kind buyer sessionPublicKey seller jobId notBefore expiresAt profile.id profile.revision profile.base profile.chainIdentity profile.pinVersion ${listingPin}`)];
const bundleFields = prefix => expand(prefix, 'name bundleVersion presentedBy presentedAt sessionNonce claims[].ref');
const plannedFields = prefix => [...bundleFields(prefix + 'identity.bundle.'), prefix + 'challengeScope.generatedAt', ...expand(prefix + 'context.vetRefs.buyer.', anchored), ...expand(prefix + 'context.vetRefs.seller.', anchored),
  ...expand(prefix + 'agreement.draft.', 'title jobId generatedAt derivedFromPattern listingRef.contentHash listingRef.listingId listingRef.version payeeBoundAgreementVersion '
    + 'terms.deadline terms.deliverable.deliverableType terms.deliverable.hash terms.deliverable.schemaUrl terms.payoutBindings[].payeeAddress terms.payoutBindings[].phaseIndex terms.payoutBindings[].railId '
    + 'terms.price.amount terms.price.currency terms.rail.railId terms.rail.railVersion parties[].bundleHash parties[].role parties[].primaryClaim'), ...expand(prefix + 'agreement.draft.parties[].vetRecordRef.', anchored)];
// The verification that a check of a purchase answers with.
const observed = [readback, 'verification.chainMode verification.authority verification.termsMatch verification.observation', ...observation, ...diagnostics];
const extras = {
  view: 'ended.state ended.text paymentNotSent ' + release, decline: 'ended.state ended.text ' + release, challenge: 'message challengeId expiresAt address', 'withdraw-approval': 'withdrawn note', 'wallet-check': 'id ready', 'native-payment/lane': 'state', 'native-payment/readback': 'record.readback record.retained.stage record.retained.hash record.retained.nonce',
  approve: 'payload payload.message paymentFeeCeilingOs relayAccess.capability relayAccess.expiresAt paymentEnd refusal.code refusal.approvalValid refusal.message refusal.retryRead',
  'auto/recheck': [...observed, 'paymentStatus', 'poll.pending poll.afterMs paymentNotSent'].join(' '),
  report: ['verification verification.outcome verification.chainMode paymentStatus poll.pending poll.afterMs paymentNotSent', ...expand('walletReports[].', 'seq txHash walletError walletErrorCode recordedAt')].join(' '),
  'agreement/identity': 'signRequest.kind signRequest.message signRequest.delegation',
  'agreement/plan': 'signRequest.kind signRequest.message signRequest.agreementHash signRequest.agreementMessage signRequest.anchorMessage', 'agreement/sign': '',
  'completion/request': 'signRequest.kind signRequest.message', 'completion/countersign': '', 'protocol/recheck': [...observed, 'verification.retryAfterMs poll.pending poll.afterMs paymentStatus paymentNotSent'].join(' '),
  'intent/start': ['start.intent.id start.intent.expiresAt start.listing.title start.wallet.plannedNonce paidWriteFeeCeilingOs start.delegation', ...delegationFields('start.delegation.'),
    'start.resume start.resume.kind start.resume.message start.resume.needsProof start.resume.next start.resume.code start.resume.freshPurchase start.resume.delivery.id start.resume.delivery.state',
    ...expand('start.resume.scope.', `buyer seller jobId contextScopeHash agreementHash route expiresAt ${listingPin}`), 'start.resume.challenge.sessionNonce', ...plannedFields('start.resume.')].join(' '),
  'intent/begin': delegationFields('delegation.').join(' '),
  'intent/delegation': ['challenge.sessionNonce challenge.expiresAt challengeScope.generatedAt identity.message', ...bundleFields('identity.bundle.')].join(' '),
  'intent/presentation': 'next challengeScope.generatedAt', 'intent/context': plannedFields('').join(' '), 'intent/sign': '',
};
extras.handoff = extras.approve;
// The purchase as the Start routes answer it, and the members every other purchase route adds.
const answerFields = ['id status termsHash delivery delivery.id delivery.state delivery.feeCeilingOs delivery.retirement delivery.canProveUnused delivery.canReleaseRetired terms.paymentPossibleUntil expiresAt sellerName', ...sellerFields.map(key => 'sellerIdentity.' + key), ...expand('terms.', terms)];
const stagedTerms = expand('terms.', 'profile buyer.accountId protocol.wireProfile.id protocol.wireProfile.revision protocol.wireProfile.base protocol.wireProfile.chainIdentity protocol.wireProfile.pinVersion protocol.sellerTransport.profile protocol.sellerTransport.delegation');
const purchaseFields = [...answerFields, ...ledger, 'serverNow paymentReview agreementSigningRevision recoveryHeld linkChanged linkReadbackOnly linkExpiresAt nodeChanged sellerSuspension sellerSuspension.id sellerSuspension.cause sellerSuspension.at writesSuspended agreementSignatureSaved agreementWaitingForSeller planRunning canDecline writesStopped startPossible purchaseHeld walletHeld autoAdvance.requiresSignature evidence.paymentMode evidence.outcomeUnknown evidence.next', ...expand('evidence.protocol.', protocol),
  'evidence.protocol.next evidence.protocol.delivery.report.kind evidence.protocol.delivery.report.title evidence.protocol.delivery.report.body[]'];
// Purchase routes that answer without the purchase itself: with what the client returned, or, for the withdrawal, with a member of their own.
const fromClient = ['challenge', 'native-payment/lane'], standalone = [...fromClient, 'withdraw-approval', 'wallet-check', 'native-payment/readback', 'intent/begin', 'intent/delegation', 'intent/presentation', 'intent/context'];
// The final view projects only the saved evidence, without another link or poll deadline.
const closing = 'linkClosed verification evidence.listingMode evidence.directoryMode evidence.paymentMode evidence.simulated evidence.networkIdentity evidence.reportedTxHash evidence.commitment evidence.receipt evidence.blockNumber evidence.includedAt evidence.protocol';
const closedProtocol = expand('evidence.protocol.', 'jobId revision agreement commitment claim paymentEvidence delivery bundle lastAttempt limits.substrate limits.wallet limits.vet limits.railRegistry limits.commitment limits.payment limits.bundleFinalization limits.finality limits.humanAcceptance layers.transfer layers.dacsPurchase layers.completedCopies layers.humanAcceptance');
for (const action of readActions) extras[action] += ' ' + [closing, ...closedProtocol].join(' ');
for (const [action, fields] of Object.entries(extras)) json[purchase + action] = [...(standalone.includes(action) ? [] : START_ROUTES.includes(action) ? [...answerFields, ...stagedTerms] : purchaseFields), fields].join(' ');
const routeKey = ({ method, path }) => method + ' ' + path;
const create = purchase + 'agreement-create/', profile = '/portal/api/embedded-wallet/profile';
const createRecord = expand('answer.record.', 'lane stage nonce hash signedTransaction.hash approved.contentHash approved.envelopeHash approved.logicalAddress approved.nonce');
const held = expand('answer.testnet.', 'profile executable network reason gates[]'), simulated = expand('answer.', 'evidenceMode githubLookup label capabilities.payment capabilities.identity capabilities.publication');
const healthFields = expand('answer.', `status writes suspension.acknowledged suspension.since server.name server.version server.title server.websiteUrl server.description mcp authMode authorizationServer dependencies.database
  dependencies.directory.configured dependencies.directory.origin dependencies.chain.configured dependencies.chain.rpcOrigin dependencies.chain.network dependencies.externalIssuer.configured
  dependencies.walletJournal.status dependencies.walletJournal.warning dependencies.walletJournal.percent
  sdkPurchases.switch sdkPurchases.evidence sdkPurchases.binding.state sdkPurchases.binding.recordId sdkPurchases.binding.code sdk.package sdk.version sdk.source sdk.standardPin liveness`.replaceAll('\n', ' '));
const healthKeys = 'authMode,authorizationServer,dependencies,liveness,mcp,sdk,sdkPurchases,server,status,suspension,writes';
/**
 * The JSON routes that answer no purchase: every member with its prefix, and each answer of the source in order. `outside` names
 * the only members that repeat text from outside, `anywhere` a route that every composition mounts, and `once` a route with
 * several registrations of one answer. No request gets the answers in `unreachable`.
 */
const others = {
  'GET /health': { anywhere: true, members: healthFields, branches: ['200-' + healthKeys, '503-' + healthKeys] },
  'POST /portal/api/stop-state': { anywhere: true, members: ['answer.stopped'], branches: ['200-stopped'] },
  // The native relay mounts this route too, with one of the same answers. No server passes an Agreement broker.
  ['POST ' + profile]: { anywhere: true, once: true, members: [...held, ...simulated, ...expand('answer.', 'writes profile network chainIdentity pinVersion rpcUrl bindingUrl authorityUrl')],
    branches: ['200-authorityUrl,bindingUrl,chainIdentity,network,pinVersion,profile,rpcUrl,writes', '200-writes', '200-testnet,writes', '200-agreementBroker,capabilities,evidenceMode,githubLookup,label,network,rpcUrl,writes',
      '200-capabilities,evidenceMode,githubLookup,label,network,rpcUrl,writes'], unreachable: ['200-agreementBroker,capabilities,evidenceMode,githubLookup,label,network,rpcUrl,writes'] },
  'GET /portal/api/tp1/authority': { members: ['error.error', ...expand('answer.', 'profile network chainIdentity pinVersion recordDigest observedAt')],
    branches: ['409-error', '409-error-1', '200-chainIdentity,network,observedAt,pinVersion,profile,recordDigest'] },
  ['POST ' + create + 'challenge']: { members: expand('answer.', 'challengeId message expiresAt delivery.id delivery.state delivery.requestHash delivery.feeCeilingOs delivery.retirement'), branches: ['200-challengeId,delivery,expiresAt,message'] },
  ['POST ' + create + 'claim']: { members: expand('answer.', 'delivery.id delivery.state delivery.requestHash delivery.feeCeilingOs delivery.kind request journalCapability relayAccess.capability relayAccess.expiresAt'),
    branches: ['200-delivery', '409-delivery', '200-delivery,journalCapability,relayAccess,request'] },
  ['POST ' + create + 'pass']: { members: expand('answer.', 'delivery.id delivery.state pass.seq pass.expiresAt relayAccess.capability relayAccess.expiresAt'), branches: ['200-delivery,pass,relayAccess'] },
  ['POST ' + create + 'resume']: { members: ['answer.resumed'], branches: ['200-resumed'] },
  ['POST ' + create + 'journal']: { members: [...createRecord, ...expand('answer.', 'record stored')], outside: ['answer.record.signedTransaction.content'], branches: ['200-record', '200-record,stored'] },
  ['POST ' + create + 'result']: { members: words('answer.recorded answer.count error.error error.message error.count'), branches: ['503-error,message', '200-count,recorded', '409-count,error'] },
  ['POST ' + create + 'retire']: { members: ['answer.retirement.state'], branches: ['200-retirement'] },
};
const outside = /(?:^message$|^content.*|\.text|\.title|\.message|\.value|\.name|\.url|\.terms\.deliverable\.schemaUrl|\.body\[\]|\.clientName|\.redirectOrigin|\.scope|\.description|\.username|\.proofUrl|\.sellerName|\.walletError|\.reason|\.verification\.observation\.(?:kind|code)|\.profile)$/;
function row(id, kind, paths, drive, route) {
  return { id, kind, route, fields: paths.filter(path => outside.test(path)), fixed: paths.filter(path => !outside.test(path)),
    status: 'live', limit: 4096, drive };
}
// The fixture's purchase is past its approval, so it waits for that approval again while its withdrawal is asked for.
async function withdrawal(world, path) {
  const { db, operation, request, fixture, discovered } = world;
  const { status } = db.prepare('SELECT status FROM operations WHERE id = ?').get(operation.id), save = db.prepare('UPDATE operations SET status = ?, withdrawn_at = NULL WHERE id = ?');
  try {
    fixture.signedCreate = true;
    save.run('awaiting_approval', operation.id);
    const withNote = await request(path);
    assert.equal(withNote.note, 'The order record may still be written and cost its storage and network fees; no payment follows. This purchase cannot go on, and the wallet that fetched its request stays locked for it. If its order record is on the chain, cancel the purchase in the chat and check it again: that frees the wallet.');
    classify(discovered, 'portal:POST ' + path, withNote, 'answer');
    reach(world, 'portal:POST ' + path, fixture.answer);
    fixture.signedCreate = false;
    save.run('awaiting_approval', operation.id);
    return await request(path);
  } finally { fixture.signedCreate = false; save.run(status, operation.id); }
}
// The payment, approval and signature checks return the same two fields, in separate branches.
async function walletCheck(world, path) {
  const { accounts, challenges, db, operation, request, token } = world;
  const { id, accountId, termsHash, terms, state, status, expiresAt } = operation;
  const wallet = terms.buyer.wallet, bound = { id, termsHash, wallet, contentHash: terms.listing.contentHash };
  const surface = 'portal:POST ' + path, binding = { operation: id, 'terms-hash': termsHash };
  const check = async (body, suffix) => {
    const answer = await request(path, { token, ...body });
    assert.deepEqual(answer, { id, ready: true });
    if (suffix) {
      classify(world.discovered, surface, answer, 'answer');
      reach(world, surface, world.fixture.answer, branch(Object.keys(answer)) + suffix);
    }
    return answer;
  };
  createRecoveryRows({ db }).create({ operationId: id, accountId, wallet, accounts, currentBindingDigest: () => '0'.repeat(64) });
  try {
    operation.status = 'approved';
    await check({}, '-2');
    operation.status = 'awaiting_approval';
    operation.terms = { ...terms, approvalExpiresAt: expiresAt };
    const approval = challenges.issue({ purpose: PURPOSES.APPROVE_PURCHASE, accountId, address: wallet, binding });
    await check({ approval: { ...bound, ...approval } }, '-1');
    operation.status = 'agreement_pending';
    const draft = { terms: { deadline: Date.parse(expiresAt) } }, agreementHash = contentHash(draft);
    operation.state = { ...state, protocol: { stage: 'agreement-signing', planned: { draft, plan: { agreementHash } } } };
    const { message } = challenges.issue({ purpose: PURPOSES.OFFLINE_AGREEMENT_BROKER, accountId, address: wallet,
      binding: { ...binding, 'agreement-hash': agreementHash } });
    return await check({ signature: { ...bound, step: 'brokerSession', message } });
  } finally {
    Object.assign(operation, { status, terms, state });
    db.prepare('DELETE FROM purchase_session_recovery WHERE operation_id = ?').run(id);
  }
}
// The three plan readbacks and the one signing reply all use the same purchase projection.
// Exercise each exit separately, including a change between the saved operation and its projection.
const planExits = ['before', 'current', 'projected', 'unsigned'];
const planPath = purchase + 'agreement/plan';
const planViewKeys = keys => keys.filter(key => key !== 'signRequest' && key !== 'agreementSigningRevision');
async function agreementReply(world, path, exit) {
  const { fixture, operation } = world, { delivery } = fixture;
  const planned = world.planned ??= savedAgreement({ jobId: operation.terms.protocol.jobId });
  const protocol = { stage: 'agreement-signing', revision: 7, planned };
  const signed = () => { protocol.signatures = { agreement: 'TEST-signed' }; };
  if (exit === 'before') signed();
  fixture.agreement = { operation: { ...operation, status: 'agreement_pending', state: { ...operation.state, protocol } }, exit, signed };
  fixture.delivery = null;
  try {
    const body = await world.request(path);
    if (path === planPath) {
      const expected = exit === 'unsigned';
      assert.equal(Object.hasOwn(body, 'signRequest'), expected, exit);
      assert.equal(body.agreementSigningRevision, expected ? 7 : undefined, exit);
      if (expected) assert.deepEqual(body.signRequest, { ...requestFor(planned), message: world.outside });
      else if (exit === 'projected') assert.equal(body.evidence.outcomeUnknown, true);
      else assert.equal(body.agreementSignatureSaved, true, exit);
    }
    return body;
  } finally { fixture.delivery = delivery; delete fixture.agreement; }
}
function route(method, path, type) {
  const spec = { method, path, class: type }, ask = path === purchase + 'withdraw-approval' ? withdrawal : path === purchase + 'wallet-check' ? walletCheck : (world) => world.request(path);
  const drive = world => path === purchase + 'agreement/sign' ? agreementReply(world, path)
    : path === planPath && world.operation.status === 'agreement_pending' ? agreementReply(world, path, 'unsigned') : ask(world, path);
  return row('portal:' + routeKey(spec), 'portal', expand('answer.', json[path] ?? ''), drive, spec);
}
async function recoveryAnswer() {
  const unexpected = () => assert.fail('unexpected recovery request');
  const stage = createStage5({ now: () => 10, session: new Proxy({}, { get: unexpected }), makeJournal: unexpected,
    descriptors: { read(id) { reads.push(id); throw new Error('unreadable'); } }, boundedJson: unexpected });
  const calls = [], reads = [];
  const gate = { checkedClaimContext: unexpected, signCreateClaim: unexpected, expectAgreementCreate: unexpected,
    coverCreate: unexpected, openReadbackOnly: request => calls.push(request) };
  const start = { intent: { id: 'start', expiresAt: new Date(5000).toISOString() },
    resume: { kind: 'create-recovery', delivery: { id: 'delivery', state: 'claimed' } } };
  const answer = await stage({ id: 'purchase', token: 'test', address: 'buyer', origin: 'https://example.invalid', gate, api: unexpected, start, recovery: true });
  assert.deepEqual(reads, ['purchase']);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].answer, answer);
  assert.ok(Object.isFrozen(answer));
  return answer;
}

/** Inventory of the plugin's model and portal outputs. */
export const SURFACES = [
  row('page:recovery-answer', 'page', words('kind answer code scope recheck'), recoveryAnswer),
  ...[LISTINGS_RESOURCE_URI, SIGNALS_LISTINGS_RESOURCE_URI, CURRENT_LISTINGS_RESOURCE_URI, REPORT_STATUS_RESOURCE_URI, SHOWCASE_STATUS_RESOURCE_URI, STATUS_RESOURCE_URI]
    .map(uri => row('app:' + uri, 'app', [], world => world.resources[uri].readCallback(new URL(uri), {}))),
  ...Object.entries(tools).map(([name, paths]) => row('mcp:' + name, 'mcp',
    ['content[0]', ...words([...paths, ...(purchaseTools.includes(name) ? purchaseModel : [])].join(' '))], world => world.call(name))),
  row('mcp:failure', 'mcp', ['error', 'message', 'cause', 'details.reason', ...envelope('details.sellerMessage'), 'buyerFunding.message', 'buyerFunding.help', 'content[1]'], world => world.errors()),
  row('portal:error-body', 'portal', expand('error.', 'error message cause details.reason details.status buyerFunding.message'), world => world.refusal(HOSTILE.instruction)),
  ...Object.keys(json).map(path => route('POST', path, 'json')),
  ...words('/portal/authorize/:uid /portal/link /portal/purchase/:id /portal/identity/:id').map(path => route('GET', path, 'shell')),
  ...words('/portal/assets /portal/assets/intent /portal/showcase').map(path => route('USE', path, 'asset')),
  ...words('auto-portal.js purchase-auto-advance.mjs').map(file => route('GET', '/portal/assets/' + file, 'asset')),
  ...words('oauth-protected-resource oauth-protected-resource/mcp oauth-authorization-server/oauth openid-configuration/oauth').map(path => route('GET', '/.well-known/' + path, 'discovery')),
  route('GET', '/oauth/.well-known/oauth-authorization-server', 'discovery'), route('USE', '/oauth', 'provider'),
  route('ALL', '/mcp', 'mcp'), route('USE', '*', 'fallback'),
  ...[rpc, DEVNET_NATIVE_RPC_PATH].map(path => route('GET', path, 'relay')),
  ...[rpc, rpc + '/github-user', DEVNET_NATIVE_RPC_PATH, DEVNET_NATIVE_BINDING_PATH, '/portal/api/devnet-native-wallet-profile'].map(path => route('POST', path, 'relay')),
  ...['/', '/assets/tx-signature.mjs', '/nonce/:address', '/network'].map(path => route('GET', probe + path, 'relay')), route('USE', probe + '/assets', 'asset'),
  ...Object.entries(others).map(([key, { members, outside: from = [], ...more }]) => {
    const [method, path] = key.split(' ');
    return { ...row('portal:' + key, 'portal', [], world => world.request(path, {}, 200, method), { method, path, class: 'json' }), fields: from, fixed: members, ...more };
  }),
  // The refusals of the CREATE delivery routes. They repeat no text from outside, only the plugin's own codes and words.
  { ...row('portal:delivery-error', 'portal', [], undefined), fields: [], fixed: expand('error.', 'error message cause') },
  // The commands that write for an operator.
  ...words('formatOpsHealth formatTimeline formatTimelineSource').map(name => row('ops:' + name, 'ops', ['text'], undefined)),
];
/** Every middleware by file and path, with what it answers itself. None of them repeats text from outside. */
const middleware = [
  ['src/app.mjs', NO_PATH, 'refuses another Host'], ['src/app.mjs', NO_PATH, 'writes the access log'], ['src/app.mjs', NO_PATH, 'not_found', 'portal:USE *'], ['src/app.mjs', NO_PATH, 'bounds an error that Express prints'],
  ...words('/mcp /portal/api /portal/authorize /oauth').map(path => ['src/app.mjs', path, 'rate_limited']), ['src/app.mjs', '/oauth', 'the sign-in library', 'portal:USE /oauth'],
  ['src/portal/agreement-create-evidence.mjs', create.slice(0, -1), 'a refusal of the route'], ['src/portal/agreement-create-routes.mjs', create.slice(0, -1), 'a refusal of the route'],
  ['src/portal/routes.mjs', NO_PATH, 'sets headers'], ['src/portal/start-intent.mjs', NO_PATH, 'refuses a malformed body'], ['src/portal/wallet-extension-probe.mjs', probe, 'not_found'],
];
/** What each view writes, in the order of its script. */
const statusWrites = words('no-data agent purchase account other');
const appWrites = { [CURRENT_LISTINGS_RESOURCE_URI]: words('no-data results listing'), [LISTINGS_RESOURCE_URI]: words('no-data results listing'), [SIGNALS_LISTINGS_RESOURCE_URI]: words('no-data results listing'), [STATUS_RESOURCE_URI]: statusWrites,
  [SHOWCASE_STATUS_RESOURCE_URI]: statusWrites, [REPORT_STATUS_RESOURCE_URI]: [...statusWrites, 'failed', 'report', 'unavailable'] };
for (const item of SURFACES) if (item.kind === 'app') Object.assign(item, { branches: appWrites[item.id.slice(4)], unreachable: [] });

const mounts = new WeakMap();
/** Adds every route, asset mount and middleware path under `router` to `found`. */
export function walkRoutes(router, found, prefix = '') {
  for (const layer of router.stack) {
    if (layer.route) {
      for (const path of [layer.route.path].flat()) for (const method of (Object.keys(layer.route.methods).length === METHODS.length ? ['_all'] : Object.keys(layer.route.methods))) {
        found.add((method === '_all' ? 'ALL' : method.toUpperCase()) + ' ' + prefix + path);
      }
    } else for (const mount of mounts.get(layer) ?? ['']) {
      if (layer.handle.stack) walkRoutes(layer.handle, found, prefix + mount);
      else if (prefix + mount) found.add('USE ' + prefix + mount);
    }
  }
}

function visit(node, inspect) {
  if (inspect(node) !== false) ts.forEachChild(node, child => { visit(child, inspect); });
}
function unresolved(node) {
  const file = node.getSourceFile();
  assert.fail('unresolved ' + file.fileName + ':' + (file.getLineAndCharacterOfPosition(node.getStart()).line + 1));
}
const branch = (keys, status = 200) => status + '-' + [...keys].sort().join(',');
const distinct = answers => [...new Map(answers.map(keys => [[...keys].sort().join(), keys])).values()];
const combine = (base, additions) => base.flatMap(keys => additions.map(extra => [...keys, ...extra]));
function shapeScanner(files) {
  const producers = new Map();
  for (const file of files) visit(file, node => {
    if (ts.isFunctionDeclaration(node) && node.name) for (const name of [node.name.text, file.fileName + '#' + node.name.text]) if (!producers.has(name)) producers.set(name, node);
    if (ts.isVariableDeclaration(node) && node.initializer && ts.isArrowFunction(node.initializer)) producers.set(node.name.text, node.initializer);
  });
  const calls = new Map([['delivery.claim', 'src/portal/agreement-create-delivery.mjs#claim'], ...words('journalRequest embeddedProfileAnswer tp1ProfileAnswer').map(name => [name, name]),
    ['challenges.issue', 'issue'], ['accounts.linkWallet', 'linkWallet'], ['identityActions.portalView', 'portalView'],
    ['finalView', 'finalView'], ['pausedRead', 'pausedRead'], ['purchaseView', 'purchaseView'], ['answerView', 'answerView'], ['advance', 'advance'], ['identityView', 'identityView'], ['handoffAnswer', 'handoffAnswer'],
    ['endBy', 'endBy'], ['ranOut', 'ranOut'], ['paymentStatus', 'paymentStatus'], ['notSent', 'notSent']]);
  // These guards apply to the shared projection independently of the action's extras.
  // Match their entire expressions, including the values and the replacement of terms.
  const review = 'shown.paymentReview ? { paymentReview: shown.paymentReview } : {}';
  const projection = new Set([
    review,
    'recoveryHeld || linkChanged ? { terms: withoutPaymentTime(answer.terms) } : {}',
    'recoveryHeld ? { recoveryHeld: true } : {}',
    'linkChanged ? { linkChanged: true } : {}',
    'shown.linkReadbackOnly ? { linkReadbackOnly: true } : {}',
    'paymentStopped ? { writesStopped: true } : {}',
    'progress.agreementSigningRevision !== undefined ? { agreementSigningRevision: progress.agreementSigningRevision } : {}',
  ]);
  const view = producers.get('purchaseView').body.expression;
  const guards = view.properties.filter(item => ts.isSpreadAssignment(item) && projection.has(item.expression.expression?.getText()));
  assert.deepEqual(guards.map(item => item.expression.expression.getText()).sort(), [...projection].sort());
  const closing = producers.get('finalView').body.statements.findLast(ts.isReturnStatement).expression.arguments[1];
  const closingReview = closing.properties.filter(item => ts.isSpreadAssignment(item) && item.expression.expression?.getText() === review);
  assert.equal(closingReview.length, 1);
  guards.push(...closingReview);
  // The value of a constant that the same function declares, or undefined.
  function constant(node) {
    let found;
    for (let scope = node.parent; scope && !found; scope = scope.parent) if (ts.isFunctionLike(scope)) visit(scope.body, item => {
      if (ts.isFunctionLike(item)) return false;
      if (ts.isVariableDeclaration(item) && item.name.text === node.text && item.parent.flags & ts.NodeFlags.Const) found = item.initializer;
    });
    return found;
  }
  function shapes(node, bindings) {
    if (ts.isParenthesizedExpression(node) || ts.isAwaitExpression(node)) return shapes(node.expression, bindings);
    if (ts.isConditionalExpression(node) && node.condition.getText() === 'canCancelRecorded') {
      assert.equal(node.whenTrue.getText(), '{ canDecline: true }');
      return shapes(node.whenFalse, bindings);
    }
    if (ts.isConditionalExpression(node)) return [...shapes(node.whenTrue, bindings), ...shapes(node.whenFalse, bindings)];
    if (ts.isIdentifier(node) && bindings.has(node.text)) return bindings.get(node.text);
    if (node.kind === ts.SyntaxKind.NullKeyword) return [];
    // One constant is one answer, whichever return of its producer made it.
    if (ts.isIdentifier(node) && constant(node)) return distinct(shapes(constant(node), bindings));
    if (ts.isObjectLiteralExpression(node)) {
      let result = [[]];
      for (const member of node.properties) {
        if (guards.includes(member)) continue;
        if (ts.isSpreadAssignment(member)) result = combine(result, shapes(member.expression, bindings));
        else if (member.name?.text) result = combine(result, [[member.name.text]]);
        else unresolved(member);
      }
      return result;
    }
    if (ts.isCallExpression(node)) {
      const name = node.expression.getText();
      if (name === 'transaction' || name === 'view.withWalletLock') return returns(node.arguments[1], bindings);
      if (name === 'Object.freeze') return shapes(node.arguments[0], bindings);
      if (name === 'callClient') return returns(node.arguments[2], bindings);
      if (name === 'staged') return returns(node.arguments[2], bindings);
      if (name === 'purchases.issueApprovalChallenge' || name === 'purchases.nativePaymentLane') return [['sdk']];
      if (name.endsWith('.json')) return shapes(node.arguments[0], bindings).map(keys => Object.assign([...keys], { status: Number(name.match(/\.status\((\d+)\)/)?.[1] ?? 200) }));
      const producer = producers.get(calls.get(name));
      if (producer) {
        const env = new Map(bindings);
        // Keep both ways to reach the final projection, even when their JSON is identical.
        if (name === 'pausedRead') env.set('pausedRead', true);
        if (name === 'purchaseView' && node.arguments[1]?.getText().includes('walletReports: reports')) {
          const extras = shapes(node.arguments[1], bindings);
          if (node.arguments[0].getText() === 'operation') return extras.map(keys => ['@settled', ...keys]);
          assert.equal(node.arguments[0].getText(), 'result.operation');
          const ordinary = extras.filter(keys => !keys.includes('walletReports'));
          env.set('extra', ordinary);
          env.set('answer', shapes(producer.parameters.find(param => param.name.text === 'answer').initializer, bindings));
          return [...returns(producer, env), ...extras.filter(keys => keys.includes('walletReports')).map(keys => ['@reported', ...keys])];
        }
        if (name === 'purchaseView' && bindings.has('pausedRead')) {
          assert.equal(node.arguments[0].getText(), 'result.operation');
          return shapes(node.arguments[1], bindings).map(extra => ['@paused', ...extra]);
        }
        producer.parameters.forEach((parameter, i) => {
          const given = parameter.name.text;
          if (given === 'extra' || (given === 'answer' && (name === 'advance' || name === 'purchaseView'))) env.set(given, shapes(node.arguments[i] ?? parameter.initializer, bindings));
        });
        return returns(producer, env);
      }
    }
    unresolved(node);
  }
  function returns(fn, env) {
    if (!ts.isBlock(fn.body)) return shapes(fn.body, env);
    const found = [];
    visit(fn.body, node => {
      if (ts.isFunctionLike(node)) return false;
      if (ts.isReturnStatement(node)) found.push(...shapes(node.expression, env));
    });
    if (!found.length) unresolved(fn);
    return found;
  }
  /** Each answer that `fn` writes itself, as an expression with its statuses. `action` is what a shared handler was mounted for. */
  function written(fn, action) {
    const found = [];
    function walk(node) {
      if (ts.isFunctionLike(node)) return false;
      if (ts.isBlock(node)) return node.statements.some(walk);
      const only = ts.isIfStatement(node) && /^action === '([a-z]+)'$/.exec(node.expression.getText());
      if (only) return only[1] === action && (walk(node.thenStatement), true);
      if (ts.isCallExpression(node)) {
        const name = node.expression.getText();
        if (/^res\b[^]*\.json$/.test(name)) {
          const status = /\.status\(([^()]*)\)/.exec(name)?.[1] ?? '200';
          found.push({ expr: node.arguments[0], statuses: status.match(/\d+/g)?.map(Number) ?? null });
          return false;
        }
        if (producers.has(name) && node.arguments[0]?.getText() === 'res') walk(producers.get(name).body);
      }
      ts.forEachChild(node, walk);
      return false;
    }
    walk(fn.body);
    return found;
  }
  /** Compares the answers of the handler of one route with its row and adds each difference to `problems`. */
  return (key, answers, problems) => {
    const row = SURFACES.find(item => item.id === 'portal:' + key), allowed = new Set([...row.fields, ...row.fixed].map(field => field.split('.')[1]?.replace('[]', '')));
    const seen = new Map(), expected = new Set(row.branches), unreachable = new Set(row.unreachable);
    // Labels beginning with @ identify a particular caller of the shared view.
    if (key === 'POST ' + purchase + 'report') { allowed.add('@reported'); allowed.add('@settled'); }
    if (['auto/recheck', 'protocol/recheck'].some(action => key === 'POST ' + purchase + action)) allowed.add('@paused');
    const add = (keys, status) => {
      const id = branch(keys, status), index = row.once ? 0 : seen.get(id) ?? 0;
      seen.set(id, index + 1);
      const label = id + (index ? '-' + index : '');
      if (status === 200 && !unreachable.has(label)) for (const field of keys) if (field !== 'sdk' && !allowed.has(field)) problems.push(row.id + '#answer.' + field);
      if (!expected.has(label)) problems.push('branch:' + key + '#' + label);
    };
    const planning = key === 'POST ' + planPath;
    const planReturns = [];
    for (const { fn, action, writes, states } of answers) {
      if (writes) {
        // A status that the source computes belongs to a refusal, which the rows of refusals cover.
        for (const { expr, statuses } of written(fn, action)) if (statuses) for (const status of statuses) for (const keys of shapes(expr, new Map())) add(keys, status);
        continue;
      }
      const inspect = expr => {
        const variants = shapes(expr, new Map());
        if (planning) {
          const exit = planExits[planReturns.length], request = exit === 'unsigned';
          const expression = ['purchaseView(before)', 'purchaseView(current)', 'view', "{ ...view, signRequest: { kind: 'agreement', ...r.request } }"][planReturns.length];
          if (expr.getText() !== expression) problems.push('plan-return:' + expr.getText());
          const views = variants.map(keys => {
            if (keys.includes('signRequest') !== request) problems.push('plan-signature:' + exit);
            return branch(keys.filter(key => key !== 'signRequest'));
          }).sort();
          if (planReturns.length && (views.length !== planReturns[0].length || views.some((value, i) => value !== planReturns[0][i]))) problems.push('plan-view:' + exit);
          planReturns.push(views);
          allowed.add('@' + exit);
          add(['@' + exit], 200);
          if (planReturns.length > 1) return;
        }
        for (const keys of variants) {
          add(keys, keys.status ?? 200);
          // A closed or expired delivery comes without any other member, and its route answers it with 409.
          if (states && branch(keys) === '200-delivery') add(keys, 409);
        }
      };
      if (!ts.isBlock(fn.body)) inspect(fn.body);
      else visit(fn.body, node => {
        if (ts.isFunctionLike(node)) return false;
        if (ts.isReturnStatement(node)) inspect(node.expression);
      });
    }
    if (!problems.length && [...seen.values()].reduce((a, b) => a + (row.once ? 1 : b), 0) !== row.branches.length) problems.push('stale-branch:' + key);
  };
}

const HEADER_METHODS = new Set(['set', 'setHeader', 'append', 'header', 'writeHead', 'location', 'redirect', 'cookie', 'type']);
const OPS_EXPORTS = new Set([
  ...words('OPERATOR_ENTRIES_MAX OPERATOR_LINES_MAX OPERATOR_UNITS_MAX operatorLine operatorListText operatorEntries operatorLinesText').map(name => 'src/ops/output-text.mjs#' + name),
  ...words('STAGE_THRESHOLDS SELLER_STATUS ATTEMPT_EFFECTS INTENT_EFFECTS NO_WRITE_EVENTS NOT_SAVED_EVENT readOnlySnapshot OPEN_PUBLICATIONS PAYER_RECORD_FORMATS REFUSALS_KEPT REFUSAL_GATES BROWSER_HANDOFF_REQUEST BROWSER_HANDOFF_STAGES opsHealth formatOpsHealth').map(name => 'src/ops/health.mjs#' + name),
  ...words('MAX_TIMELINE_LOG_BYTES readLogTail purchaseTimeline formatTimeline stringLineSource formatTimelineSource').map(name => 'src/ops/purchase-timeline.mjs#' + name),
]);
const ALLOWED_HEADERS = new Set([
  'src/app.mjs#setHeader:set-cookie',
  'src/app.mjs#set:access-control-allow-origin',
  'src/portal/intent-hooks.mjs#set:accept-ranges',
  'src/portal/intent-hooks.mjs#set:content-type',
  'src/portal/intent-hooks.mjs#set:etag',
  'src/portal/intent-hooks.mjs#set:last-modified',
  'src/portal/intent-hooks.mjs#set:content-range',
  'src/portal/routes.mjs#set:content-security-policy',
  'src/portal/routes.mjs#set:x-content-type-options',
  'src/portal/routes.mjs#set:referrer-policy',
  'src/portal/routes.mjs#set:cache-control',
  'src/portal/routes.mjs#set:cross-origin-opener-policy',
  'src/portal/routes.mjs#append:set-cookie',
  'src/portal/routes.mjs#type:content-type',
  'src/portal/stop-state.mjs#set:cache-control',
  'src/portal/tp1-authority.mjs#set:cache-control',
  'src/portal/wallet-extension-probe.mjs#type:content-type',
  'src/util/rate-limit.mjs#set:retry-after',
]);

function isResponseChain(expr) {
  let current = expr;
  while (ts.isCallExpression(current) && ts.isPropertyAccessExpression(current.expression)) current = current.expression.expression;
  return ts.isIdentifier(current) && current.text === 'res';
}

function headerNames(method, args) {
  if (method === 'location' || method === 'redirect') return ['location'];
  if (method === 'type') return ['content-type'];
  const target = method === 'writeHead' ? args.find(arg => ts.isObjectLiteralExpression(arg)) : args[0];
  if (!target) return ['<dynamic>'];
  if (ts.isStringLiteral(target) || ts.isNoSubstitutionTemplateLiteral(target)) return [target.text.toLowerCase()];
  if (ts.isObjectLiteralExpression(target)) {
    return target.properties.map(prop => prop.name && (ts.isStringLiteral(prop.name) || ts.isIdentifier(prop.name)) ? prop.name.text.toLowerCase() : '<dynamic>');
  }
  return ['<dynamic>'];
}

function bindingNames(name) {
  if (ts.isIdentifier(name)) return [name.text];
  if (ts.isObjectBindingPattern(name) || ts.isArrayBindingPattern(name)) {
    return name.elements.flatMap(el => (ts.isOmittedExpression(el) ? [] : bindingNames(el.name)));
  }
  return ['<dynamic>'];
}

function exportedNames(file) {
  const names = [];
  for (const stmt of file.statements) {
    const exported = stmt.modifiers?.some(mod => mod.kind === ts.SyntaxKind.ExportKeyword);
    const isDefault = stmt.modifiers?.some(mod => mod.kind === ts.SyntaxKind.DefaultKeyword);
    if (exported && (ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt))) {
      names.push(isDefault ? 'default' : (stmt.name?.text ?? 'default'));
    } else if (exported && ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) names.push(...bindingNames(decl.name));
    } else if (ts.isExportDeclaration(stmt)) {
      if (!stmt.exportClause) names.push('*');
      else if (ts.isNamespaceExport(stmt.exportClause)) names.push(stmt.exportClause.name.text);
      else if (ts.isNamedExports(stmt.exportClause)) {
        for (const el of stmt.exportClause.elements) names.push(el.name.text);
      }
    } else if (ts.isExportAssignment(stmt)) names.push('default');
  }
  return names;
}

function scanWideSurfaces() {
  const srcFiles = readdirSync(join(root, 'src'), { recursive: true })
    .filter(file => file.endsWith('.mjs')).map(file => 'src/' + file.replaceAll('\\', '/')).sort();
  for (const rel of srcFiles) {
    const file = ts.createSourceFile(rel, source(rel), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
    if (rel.startsWith('src/ops/')) {
      for (const name of exportedNames(file)) {
        const id = rel + '#' + name;
        assert.ok(OPS_EXPORTS.has(id), 'ops-export:' + id);
      }
    }
    visit(file, node => {
      if (ts.isImportDeclaration(node) && node.importClause?.namedBindings && ts.isNamedImports(node.importClause.namedBindings)) {
        for (const el of node.importClause.namedBindings.elements) {
          const imported = el.propertyName?.text ?? el.name.text;
          if (imported === 'stderr' || imported === 'writeSync') assert.fail('output-sink:' + rel + '#' + imported);
        }
      }
      if (ts.isVariableDeclaration(node) && ts.isObjectBindingPattern(node.name) && node.initializer && /\b(process|fs)\b/.test(node.initializer.getText())) {
        for (const el of node.name.elements) {
          const key = el.propertyName?.text ?? (ts.isIdentifier(el.name) ? el.name.text : null);
          if (key === 'stderr' || key === 'writeSync') assert.fail('output-sink:' + rel + '#' + key);
        }
      }
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && HEADER_METHODS.has(node.expression.name.text) && isResponseChain(node.expression.expression)) {
        const method = node.expression.name.text;
        for (const name of headerNames(method, node.arguments)) {
          const id = rel + '#' + method + ':' + name;
          const allowedDynamic = id === 'src/app.mjs#setHeader:<dynamic>'
            && ts.isArrowFunction(node.parent) && ts.isCallExpression(node.parent.parent)
            && node.parent.parent.getText() === 'response.headers.forEach((value, key) => res.setHeader(key, value))';
          assert.ok(ALLOWED_HEADERS.has(id) || allowedDynamic, 'header:' + id);
        }
      }
    });
  }
}

const PURCHASE_VIEW = 'POST ' + purchase + 'view';
/** The handler of one registration, or null for one that no JSON row describes: a page, a file or a check before the route. */
function answersOf({ call, given, file }) {
  const last = call.arguments.at(-1);
  if (file.endsWith('/agreement-create-routes.mjs')) return { fn: given.arguments[2], states: true };
  if (ts.isCallExpression(last) && ['api', 'readApi'].includes(last.expression.getText())) return { fn: last.arguments[0] };
  // This one runs before the purchase routes and answers only the refused start of the server.
  if (call.arguments[0].getText() === 'PASSIVE_FIRST_ROUTES') return null;
  return ts.isFunctionLike(last) ? { fn: last, action: given?.arguments[0].text, writes: true } : null;
}
/** Everything that the source registers and answers, and one line for each thing without a row. `edits` change the source in memory. */
export function scanInventory({ edits = [], children } = {}) {
  if (!edits.length && !children) scanWideSurfaces();
  const routes = scanRoutes({ edits, children }), problems = [...routes.problems], ids = [];
  const known = id => SURFACES.some(item => item.id === id), first = key => Number(key === PURCHASE_VIEW);
  const files = ['src/accounts.mjs', 'src/identities.mjs', 'src/wallet/challenges.mjs', ...routeFiles()].map(file => parseSource(file, edits));
  const check = shapeScanner(files), handlers = new Map();
  for (const item of routes.routes) {
    const id = 'portal:' + item.key;
    if (!known(id)) { problems.push('route:' + item.key); continue; }
    ids.push(id);
    if (SURFACES.find(entry => entry.id === id).route.class !== 'json') continue;
    const answers = answersOf(item);
    handlers.set(item.key, [...(handlers.get(item.key) ?? []), ...(answers ? [answers] : [])]);
  }
  for (const { path } of routes.assets) if (known('portal:USE ' + path)) ids.push('portal:USE ' + path); else problems.push('asset:' + path);
  const listed = middleware.slice();
  for (const { file, path } of routes.middleware) {
    const at = listed.findIndex(entry => entry[0] === file && entry[1] === path);
    if (at < 0) problems.push('middleware:' + path);
    else ids.push(...listed.splice(at, 1).flatMap(entry => entry[3] ?? []));
  }
  for (const [file, path] of listed) problems.push('stale-middleware:' + file + ' ' + path);
  // Report changes to the common purchase projection at its view route first.
  for (const [key, answers] of [...handlers].sort(([a], [b]) => first(b) - first(a))) if (answers.length) check(key, answers, problems); else problems.push('no-handler:' + key);
  for (const file of readdirSync(join(root, 'src/ops')).filter(name => name.endsWith('.mjs'))) {
    for (const [, name] of (edits.length ? parseSource('src/ops/' + file, edits).text : source('src/ops/' + file)).matchAll(/^export function (format\w+)/gm)) if (known('ops:' + name)) ids.push('ops:' + name); else problems.push('ops:' + name);
  }
  return { ...routes, problems, ids };
}
let scanned;

// A payment not sent needs the signed wallet relay exercised by the payment page tests.
// A report's `poll` comes only while its payment read outlasts one poll, and these fixtures answer that read at once
// (purchase-decline-release.test.mjs has one that waits). The other key combinations are ones no request can get: a relay capability comes only with a payload and a refusal only without one,
// and the automatic recheck route is mounted only with automatic advance. A payment's fee limit comes only
// with a payload too, and a purchase that can still be declined has no payment to tell about and no wallet report to keep.
// Only a purchase that waits for its Agreement, which can be declined and has not run out, tells about a stop or about its Start, and automatic
// advance and the Start are never on together.
const cannotAnswer = (action, keys) => (keys.includes('refusal') && (keys.includes('relayAccess') || keys.includes('paymentFeeCeilingOs')))
  || (keys.includes('writesStopped') && !keys.includes('canDecline')) || keys.indexOf('writesStopped') !== keys.lastIndexOf('writesStopped')
  || (keys.includes('startPossible') && (!keys.includes('canDecline') || keys.includes('walletHeld') || keys.includes('autoAdvance')))
  || (keys.includes('canDecline') && (keys.includes('paymentStatus') || keys.includes('walletReports')))
  || (action === 'report' && keys.includes('poll'))
  || keys.includes('paymentNotSent')
  || (action === 'auto/recheck' && !keys.includes('autoAdvance'));
/** The return shapes of a route in source order, and those of them that no request of these fixtures can get. */
function branches(path) {
  const keys = new Set(words(json[path]).map(field => field.split('.')[0].replace('[]', ''))), all = labels => ({ branches: labels, unreachable: [] });
  if (path === link + 'view') return all(['200-state', '200-expiresAt,state', branch(keys)]);
  if (path === link + 'complete') return all([branch(keys), branch(keys) + '-1']);
  if (path === authorize + 'view') return all([branch(keys), branch([...keys].filter(key => key !== 'clientNote'))]);
  if (!path.startsWith(purchase)) return all([branch(keys)]);
  const action = path.slice(purchase.length);
  if (action === 'wallet-check') return all([branch(keys), branch(keys) + '-1', branch(keys) + '-2']);
  if (standalone.includes(action)) return all(action === 'withdraw-approval' ? ['200-withdrawn', '200-note,withdrawn'] : [fromClient.includes(action) ? '200-sdk' : branch(keys)]);
  const sellers = [[], ['sellerName'], ['sellerName', 'sellerIdentity']];
  if (START_ROUTES.includes(action)) return all(combine([[...keys].filter(key => !words(optional).includes(key))], sellers).map(answer => branch(answer)));
  let answers = [words(purchaseKeys)];
  for (const option of words('writesStopped startPossible nodeChanged planRunning autoAdvance showcaseProgress')) answers = combine(answers, [[], [option]]);
  answers = combine(answers, [[], ['canDecline'], words('canDecline writesStopped purchaseHeld walletHeld')]);
  answers = combine(answers, sellers);
  const some = action === 'agreement/plan' ? ['signRequest'] : sometimes[action] ?? [];
  answers = combine(answers, [[...keys].filter(key => !words(purchaseKeys + ' ' + optional).includes(key) && !words(some.join(' ')).includes(key) && !(action ==='auto/recheck' && key === 'paymentStatus'))]);
  if (path !== planPath) for (const option of some) answers = combine(answers, [[], words(option)]);
  if (action === 'report') answers = answers.filter(keys => !(keys.includes('walletReports') && (keys.includes('paymentStatus') || keys.includes('poll'))));
  const labels = answers.map(keys => branch(keys));
  if (path === planPath) labels.push(...planExits.map(exit => branch(['@' + exit])));
  if (readActions.includes(action)) {
    const final = combine([words('id status terms termsHash delivery expiresAt linkClosed verification evidence')], sellers);
    for (const keys of combine(final, [[], ['autoAdvance']])) {
      labels.push(branch(keys), action === 'report' ? branch([...keys, 'walletReports']) : branch(keys) + '-1');
    }
    if (action !== 'report') labels.push(branch(words('@paused verification poll')), branch(words('@paused verification poll paymentStatus')));
  }
  const unreachable = answers.filter(keys => cannotAnswer(action, keys)).map(keys => branch(keys));
  if (action === 'report') {
    labels.push(branch(words('@settled verification walletReports')));
    let reported = [words('@reported verification walletReports')];
    for (const option of ['poll', 'paymentStatus', 'paymentNotSent']) reported = combine(reported, [[], [option]]);
    for (const keys of reported) {
      labels.push(branch(keys));
      if (cannotAnswer(action, keys)) unreachable.push(branch(keys));
    }
  }
  if (action === 'auto/recheck') unreachable.push(...labels.filter(label => label.includes('linkClosed') && !label.includes('autoAdvance')));
  return { branches: labels, unreachable };
}
for (const row of SURFACES) if (row.route?.method === 'POST' && json[row.route.path]) Object.assign(row, branches(row.route.path));

function leaves(value, path = '') {
  if (!value || typeof value !== 'object' || !Object.keys(value).length) return [[path, value]];
  return Object.entries(value).flatMap(([key, child]) => leaves(child, Array.isArray(value) ? path + '[]' : path ? path + '.' + key : key));
}
/** The fields that hold a number the server has set and checked itself, each with its only allowed form. Outside text never fits it. */
const checkedNumbers = { 'answer.delivery.feeCeilingOs': /^[1-9][0-9]{0,18}$/, 'answer.paymentFeeCeilingOs': /^[1-9][0-9]{0,18}$/, 'answer.paidWriteFeeCeilingOs': /^[1-9][0-9]{0,18}$/ };
/** Refuses every leaf of `body` that the row `id` does not list, and a checked number that is anything else. */
export function classify(discovered, id, body, prefix) {
  const row = SURFACES.find(item => item.id === id);
  for (const [field, value] of leaves(body, prefix)) {
    if (field === 'answer.evidence.protocol.revision') assert.ok(Number.isSafeInteger(value) && value >= 0, 'expected a protocol revision');
    if (field === 'answer.agreementSigningRevision') {
      assert.ok(Number.isSafeInteger(value) && value > 0 && value === body.evidence?.protocol?.revision, 'expected a matching agreementSigningRevision');
    }
    if (field === 'answer.serverNow') assert.ok(Number.isSafeInteger(value) && value >= 0, 'expected serverNow');
    if (field === 'answer.paymentEnd') assert.ok(value === null || Number.isSafeInteger(value), 'expected the end of a payment');
    if (['answer.linkClosed', 'answer.linkReadbackOnly', 'answer.linkChanged', 'answer.recoveryHeld'].includes(field)) assert.equal(value, true, 'expected true: ' + field);
    if (field === 'answer.terms.paymentPossibleUntil' || field === 'terms.paymentPossibleUntil') assert.ok(Number.isSafeInteger(value) && value > 0, 'expected a payment time');
    if (['answer.delivery.canProveUnused', 'answer.delivery.canReleaseRetired', 'answer.writesStopped', 'answer.startPossible', 'answer.purchaseHeld', 'answer.walletHeld'].includes(field)) assert.equal(typeof value, 'boolean', 'expected a boolean: ' + id + '#' + field);
    if (checkedNumbers[field]) assert.ok(typeof value === 'string' && checkedNumbers[field].test(value), 'not a checked number: ' + id + '#' + field);
    discovered.push({ id, field });
    const fixed = !String(value).includes(canary) && row.fixed.includes(field);
    assert.ok(fixed || row.fields.includes(field), 'unclassified: ' + id + '#' + field);
  }
}

/** Record the return shape that a fixture reached. `label` names it where several returns of one route have the same keys. */
function reach(world, id, { keys, status }, label = fromClient.some(action => id === 'portal:POST ' + purchase + action) ? '200-sdk' : branch(keys, status)) {
  assert.ok(SURFACES.find(item => item.id === id).branches.includes(label), 'branch:' + id + '#' + label);
  world.reached.add(id + '#' + label);
}

/** Collect the routes, tools and views of one composition, and compare the plugin's source with the rows. */
export function discoverSurfaces(app) {
  assert.equal(ts.version, '5.9.3');
  assert.equal(parser, realpathSync(join(root, 'node_modules/typescript/lib/typescript.js')));
  if (process.env.OUTPUT_INVENTORY_CHILD) {
    assert.equal(process.cwd(), realpathSync(root));
    assert.equal(parser, process.env.INVENTORY_PARSER);
    for (const file of ['src/app.mjs', 'src/mcp/server.mjs', 'src/portal/routes.mjs']) {
      assert.ok(!relative(root, realpathSync(fileURLToPath(import.meta.resolve('../../' + file)))).startsWith('..'));
    }
  }
  for (const name of app.tools ? purchaseTools : []) {
    const schema = app.tools[name].outputSchema.shape;
    assert.ok('linkExpiresAt' in schema, 'mcp:' + name + '#linkExpiresAt');
    assert.equal('recoveryHeld' in schema, name === 'get_purchase_status', 'mcp:' + name + '#recoveryHeld');
    assert.equal('history' in schema, name === 'get_purchase_status');
    assert.equal('walletRelease' in schema, name === 'prepare_purchase', 'mcp:' + name + '#walletRelease');
    assert.equal('historyTruncated' in schema, name === 'get_purchase_status', 'mcp:' + name + '#historyTruncated');
  }
  scanned ??= scanInventory();
  if (scanned.problems.length) assert.fail(scanned.problems[0]);
  const discovered = [...scanned.ids, ...Object.keys(app.tools ?? {}).map(name => 'mcp:' + name), ...Object.keys(app.resources ?? {}).map(uri => 'app:' + uri),
    'portal:error-body', 'portal:delivery-error', 'mcp:failure'].map(id => ({ id }));
  for (const key of app.here) {
    app.mounted.add(key);
    assert.ok(SURFACES.some(row => row.id === 'portal:' + key) || middleware.some(([, path]) => key === 'USE ' + path), 'route:' + key);
  }
  app.discovered = discovered;
  return discovered;
}
/** What differs between the paths that the source registers and the paths that the compositions together mounted. */
export function unmatchedRoutes(mounted) {
  const { routes, assets, middleware: used } = scanInventory(), registered = new Set([...routes, ...assets, ...used.filter(item => item.path !== NO_PATH)].map(item => item.key));
  return [...[...registered].filter(key => !mounted.has(key)).map(key => 'route-not-mounted:' + key), ...[...mounted].filter(key => !registered.has(key)).map(key => 'route-not-in-source:' + key)];
}

async function errorAnswers(call, purchases, discovered) {
  const cause = code => ({ cause: Object.assign(new Error('private'), { code }) });
  for (const [error, code, causeCode, fixed] of [
    [new OperationError('profile_not_admitted', 'Purchase actions are held', undefined, cause('runtime_unsupported')), 'profile_not_admitted', 'runtime_unsupported'],
    [new OperationError('profile_not_admitted', canary, undefined, cause('tp1_unavailable')), 'profile_not_admitted', 'tp1_unavailable'],
    [new OperationError('profile_not_admitted', canary, undefined, cause(canary)), 'profile_not_admitted'],
    [new OperationError('sdk_purchases_off', canary), 'sdk_purchases_off', null, true],
    [new AccountError('missing', canary), 'missing'], [new NotConfiguredError(canary), 'not_configured'],
    [new OutboundError('unavailable', canary), 'upstream_unavailable'], [new OutboundError('invalid', canary), 'upstream_invalid'],
    [new SellerRefusedError('held', canary, 409), 'seller_refused', 'held', true],
    [new SellerRefusedError(canary, canary, 409), 'seller_refused', null, true],
    [new SellerUnavailableError(canary, 'network'), 'seller_unavailable', 'network'],
    [Object.assign(new SellerUnavailableError(canary), { causeCode: canary }), 'seller_unavailable'],
    [new OperationError('empty', ''), 'empty', null, true], [new Error(canary), 'internal_error', null, true],
    [Object.assign(new OperationError('held', canary, { reason: 'held' }), { buyerFunding: { message: 'help', help: true } }), 'held'],
  ]) {
    purchases.status = () => { throw error; };
    const result = await call('get_purchase_status', true), body = JSON.parse(result.content[0].text);
    classify(discovered, 'mcp:failure', body);
    assert.equal(body.error, code);
    assert.equal(result.content.length, error.buyerFunding ? 2 : 1);
    assert.equal(typeof body.message, 'string');
    if (body.cause !== undefined) assert.equal(typeof body.cause, 'string');
    if (body.cause !== (causeCode ?? undefined)) assert.fail('mcp:failure#cause');
    assert.deepEqual(Object.keys(body).sort(), ['error', 'message', ...(causeCode ? ['cause'] : []), ...(error.details || code === 'seller_refused' ? ['details'] : [])].sort());
    assert.doesNotMatch(JSON.stringify(result), /private/);
    if (fixed) assert.ok(!body.message.includes(canary));
    else if (body.message.includes(canary)) assert.match(body.message, /<DACS_SELLER_DATA_JSON>\n.*outside-sample.*\n<\/DACS_SELLER_DATA_JSON>/);
    if (code === 'seller_refused') assert.ok(body.details.sellerMessage.text.includes(canary));
    if (causeCode === 'runtime_unsupported') assert.match(body.message, /Purchase actions are held/);
    if (error.buyerFunding) classify(discovered, 'mcp:failure', { ...result.structuredContent, 'content[1]': result.content[1].text });
  }
}

const isStart = path => START_ROUTES.includes(path.slice(purchase.length));
// One canonical body for each CREATE route. With purchases off these routes answer a well-formed request with a refusal only.
const createPath = purchase + 'agreement-create/', createBodies = { challenge: { start: 'start', token: 'token' },
  claim: { challengeId: 'challenge', feeCeilingOs: '1', signature: 'signature', token: 'token' }, pass: { hash: 'a'.repeat(64), history: [], start: 'start', token: 'token' }, resume: { start: 'start', token: 'token' } };
/** Runs a purchase through the six Start routes with each form of the seller's name, and starts it again after every step and after its end. */
async function driveStart({ identity, discovered, ...world }) {
  // Only the staged composition needs to install the Start fixture.
  const { stagedWorld } = await import('./staged-start-world.mjs');
  const text = HOSTILE.instruction;
  for (const [sellerIdentities, cached] of [['off', identity], ['on', identity], ['on', null]]) {
    const closing = [], staged = await stagedWorld({ after: close => closing.push(close) }, { config: { sellerIdentities }, routerOptions: { sellerIdentities: { cached: () => cached } } });
    try {
      const see = (action, { status, body }) => {
        const id = 'portal:POST ' + purchase + 'intent/' + action;
        assert.equal(status, 200, action + ' ' + (body.error ?? ''));
        classify(discovered, id, body, 'answer');
        reach(world, id, { keys: Object.keys(body), status });
      };
      staged.write({ state: JSON.stringify({ sellerDisplayName: text, protocol: { stage: 'identity', listing: { title: text } } }) });
      // The outside text that the client saves with the identity request and the Agreement draft.
      staged.points['saved:challenge'] = () => { const { identity: { bundle, ...rest } } = staged.protocol(); staged.write({ protocol: { identity: { ...rest, bundle: { ...bundle, name: text } } } }); };
      staged.points['saved:planned'] = () => {
        const { planned } = staged.protocol(), draft = structuredClone(planned.draft);
        draft.terms.deliverable.schemaUrl = text;
        const plan = createFixedPriceAgreementSigningPlan(draft);
        staged.write({ protocol: { planned: { ...planned, draft, plan, agreementMessage: Buffer.from(fixedPriceAgreementSignedBytes(plan)).toString() } } });
      };
      for (const action of ['begin', 'delegation', 'presentation', 'context', 'sign']) {
        see('start', await staged.start());
        if (action === 'presentation') see('delegation', await staged.stage('delegation'));
        see(action, await staged.stage(action, staged.signed[action]()));
      }
      see('start', await staged.start());
      staged.delivery = { ...staged.delivery, state: 'claimed', retirement: 'pending-retirement' };
      see('start', await staged.start());
      staged.write({ protocol: { bootstrapEnd: { kind: 'failed-bootstrap', code: text } }, status: 'agreement_rejected' });
      see('start', await staged.start());
    } finally { for (const close of closing.splice(0).reverse()) await close(); }
    const refusing = await stagedWorld({ after: close => closing.push(close) });
    try {
      const refused = ({ status, body }) => { assert.equal(status, 409); classify(discovered, 'portal:error-body', body, 'error'); };
      await refusing.openStage('begin');
      refusing.points['agreementBeginAccept:entry'] = () => { throw new OperationError(text, text, { status: 403 }); };
      refused(await refusing.stage('begin', refusing.signed.begin()));
      refusing.write({ protocol: { sessionBegin: { ...refusing.protocol().sessionBegin, refusal: { status: 403, error: text, message: text } } } });
      refused(await refusing.start());
    } finally { for (const close of closing.reverse()) await close(); }
  }
}

/** Shows one view a result for each place where its script writes, and records which place wrote. */
async function showWrites(world, row, html) {
  const sites = [...html.matchAll(/\bel\.(?:innerHTML=|textContent=|append\()/g)].length;
  if (sites !== row.branches.length) assert.fail('app-write:' + row.id + ' ' + sites);
  const data = structuredContent => ({ structuredContent }), listing = row.branches.includes('results');
  const results = listing ? [await world.call('search_agents'), await world.call('get_listing')]
    : [await world.call('get_purchase_status'), await world.call('get_account_status'), data({ agentId: 'TEST' }), data({ other: 'TEST' }), { isError: true, content: [{ type: 'text', text: '{"error":"held"}' }] }];
  for (const result of [{}, ...results]) {
    const document = showInApp(html, result), app = document.getElementById('app');
    const mark = branch => world.reached.add(row.id + '#' + branch);
    if (document.writes.length) {
      assert.equal(document.writes.length, 1);
      const text = app.text;
      if (listing) mark(app.querySelector('table') ? 'results' : 'listing');
      else if (text.startsWith('Purchase ')) mark('purchase');
      else if (text.startsWith('Account')) mark('account');
      else if (text.startsWith('Agent ')) mark('agent');
      if (app.children.some(node => node.className === 'purchased-report')) mark('report');
    } else if (app.text.startsWith('The latest tool call failed')) mark('failed');
    else if (app.text.startsWith('Report unavailable:')) { mark('no-data'); mark('unavailable'); }
    else if (app.text === 'No data.') mark('no-data');
    else if (app.text === '{"other":"TEST"}') mark('other');
  }
}
/** A static folder's file and its source. The folder answers those bytes and nothing outside itself. */
const folders = { '/portal/assets': ['purchased-report.mjs', 'public/portal'], '/portal/assets/intent': ['intent.mjs', 'public/portal-intent'], '/portal/showcase': ['index.html', 'public/showcase'] };
async function readFolder(origin, path) {
  const [name, folder] = folders[path], response = await freshFetch(origin + path + '/' + name);
  assert.equal(response.status, 200, path);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), readFileSync(join(root, folder, name)), path);
  const above = await freshFetch(origin + path + '/..%2f..%2fpackage.json');
  assert.ok([403, 404].includes(above.status), path + ' ' + above.status);
  assert.ok(!(await above.text()).includes('"dependencies"'));
}

async function drive(world, services, wallet, harness) {
  const { config, call, request, origin, operation, discovered } = world;
  if (world.name === 'default') {
    const recovery = SURFACES.find(item => item.id === 'page:recovery-answer');
    const answer = await recovery.drive();
    classify(discovered, recovery.id, answer);
    assert.deepEqual(answer, { kind: 'recovery', answer: 'readback_only', code: 'descriptor_unreadable', scope: null, recheck: false });
  }
  operation.handoffExpiresAt = world.ops.get(operation.accountId, operation.id).handoffExpiresAt;
  for (const uri of Object.keys(world.resources)) {
    const resource = SURFACES.find(row => row.id === 'app:' + uri);
    assert.ok(resource, 'app:' + uri);
    const { contents } = await resource.drive(world);
    assert.equal(contents[0].uri, uri);
    await showWrites(world, resource, contents[0].text);
  }
  for (const name of Object.keys(world.tools)) {
    const result = await call(name);
    const content = Object.fromEntries(result.content.map(({ text }, i) => ['content[' + i + ']', text]));
    classify(discovered, 'mcp:' + name, { ...result.structuredContent, ...content });
  }
  for (const shown of [{ outcomeUnknown: true }, { deliveryOpen: true }, { earlierVersion: true }, { outcomeUnknown: true, earlierVersion: true }]) {
    world.fixture.shown = { status: operation.status, ...shown };
    try {
      for (const name of purchaseTools) classify(discovered, 'mcp:' + name, (await call(name)).structuredContent);
      const view = await request(purchase + 'view');
      assert.equal(view.evidence.outcomeUnknown, shown.outcomeUnknown);
      // Commit 3eee44be copies the server's fixed unknown-outcome text onto evidence.protocol.next (routes.mjs), replacing the client's text when paymentUnknown is false.
      assert.notEqual(view.evidence.protocol.next, 'fixture');
      if (shown.outcomeUnknown && !shown.earlierVersion) assert.equal(view.evidence.protocol.next, view.evidence.next);
      if (shown.outcomeUnknown && shown.earlierVersion) assert.ok(view.evidence.next.startsWith(view.evidence.protocol.next + ' '));
      classify(discovered, 'portal:POST ' + purchase + 'view', view, 'answer');
    } finally { world.fixture.shown = null; }
  }
  // A failed read of a payment that may have been sent answers with the error's code.
  const { verifyDeal } = services.purchases, { status } = operation;
  try {
    operation.status = 'payment_handoff';
    services.purchases.verifyDeal = async () => { throw new OperationError('payment_recovery_uncertain', HOSTILE.instruction); };
    classify(discovered, 'mcp:verify_deal', (await call('verify_deal')).structuredContent);
  } finally { services.purchases.verifyDeal = verifyDeal; operation.status = status; }
  if (config.portalAutoAdvance === 'on') {
    const original = world.result.verification;
    try {
      world.result.verification = { outcome: 'readback_only', authority: 'unqualified_host', termsMatch: null,
        observationScope: 'single-rpc', finality: 'not-established', attribution: 'tuple-only', fulfillment: 'not-triggered',
        observation: { status: 'unavailable', reason: HOSTILE.instruction, code: HOSTILE.lookalike, kind: HOSTILE.control } };
      const { structuredContent } = await call('verify_deal');
      classify(discovered, 'mcp:verify_deal', structuredContent);
      const { observation: observed } = world.result.verification;
      for (const key of ['reason', 'code', 'kind']) {
        assert.deepEqual(structuredContent.verification.observation[key], sellerData(observed[key]), key);
      }
      const path = purchase + 'auto/recheck';
      const answer = await request(path);
      assert.equal(answer.verification.outcome, 'readback_only');
      classify(discovered, 'portal:POST ' + path, answer, 'answer');
    } finally { world.result.verification = original; }
  }
  await world.errors();
  classify(discovered, 'portal:error-body', await world.refusal(HOSTILE.instruction), 'error');
  for (const row of SURFACES.filter(row => row.route && world.here.has(routeKey(row.route)))) {
    const { method, path, class: type } = row.route;
    if (path.startsWith(probe)) {
      // Only its signed-in owner gets an answer of this page. Everybody else gets the answer of a path that does not exist.
      const response = await freshFetch(origin + path);
      assert.deepEqual([response.status, await response.json()], [404, { error: 'not_found' }], path);
    } else if (method === 'USE' && type === 'asset') await readFolder(origin, path);
    else if (type === 'shell' || type === 'asset') {
      const url = path.replace(':id', operation.id).replace(':uid', 'test'), response = await freshFetch(origin + url);
      assert.equal(response.status, 200, url);
      assert.ok(!response.headers.get('content-type').includes('json') && (await response.text()).length > 0);
    }
    if (row.anywhere) {
      const body = await row.drive(world);
      classify(discovered, row.id, body, 'answer');
      reach(world, row.id, { keys: Object.keys(body) });
      continue;
    }
    if (Object.hasOwn(createBodies, path.replace(createPath, ''))) {
      const refused = await request(path, createBodies[path.slice(createPath.length)], 409);
      assert.equal(refused.error, 'sdk_purchases_off', path);
      classify(discovered, 'portal:error-body', refused, 'error');
      continue;
    }
    // The composition with SDK purchases on drives the other routes of `others`.
    if (type !== 'json' || others[routeKey(row.route)] || path.startsWith(authorize) || path.startsWith(link) || isStart(path)) continue;
    const status = operation.status;
    if (path === planPath) for (const exit of planExits) {
      const reply = await agreementReply(world, path, exit);
      classify(discovered, row.id, reply, 'answer');
      reach(world, row.id, world.fixture.answer, branch(['@' + exit]));
      reach(world, row.id, world.fixture.answer, branch(planViewKeys(Object.keys(reply))));
    }
    if (path === purchase + 'report') operation.status = 'payment_handoff';
    const body = await row.drive(world);
    operation.status = status;
    classify(discovered, row.id, body, 'answer');
    reach(world, row.id, world.fixture.answer);
  }
  if (config.intentApproval === 'on') await driveStart(world);
  if (config.intentApproval === 'off' && config.portalAutoAdvance === 'off') {
    const scope = 'dacs.account.read', provider = new TestOAuthProvider({ scope });
    assert.equal(await auth(provider, { serverUrl: harness.mcpUrl, scope }), 'REDIRECT');
    await beginAuthorizationInBrowser({ authorizationUrl: provider.authorizationUrl, wallet, origin });
    for (const name of words('view challenge complete')) {
      classify(discovered, 'portal:POST ' + authorize + name, world.consent.get(name), 'answer');
      reach(world, 'portal:POST ' + authorize + name, { keys: Object.keys(world.consent.get(name)) });
    }
    const accountId = operation.accountId, nonce = 'n'.repeat(22), expires = Date.now() + 600000;
    const { linkSecret } = harness.app.services;
    const credentials = (end, named = nonce) => ({ accountId, nonce: named, expires: end, token: linkToken(linkSecret, accountId, end, named) });
    const coded = (end, named = nonce) => ({ ...credentials(end, named), proofCode: linkProofCode(linkSecret, accountId, end, named) });
    const check = async (action, params, expected = {}, label) => {
      const body = await request(link + action, params);
      classify(discovered, 'portal:POST ' + link + action, body, 'answer');
      for (const [key, value] of Object.entries(expected)) assert.equal(body[key], value, action + ' ' + key);
      reach(world, 'portal:POST ' + link + action, world.fixture.answer, label);
      return body;
    };
    const complete = async (signer, linked, alreadyLinked, label) => {
      const issued = await check('challenge', { ...linked, address: signer.address });
      await check('complete', { ...linked, challengeId: issued.challengeId, signature: signer.signHex(issued.message) }, { alreadyLinked }, label);
    };
    await check('view', coded(1), { state: 'expired' });
    await check('view', coded(expires), { state: 'valid' });
    const second = 'm'.repeat(22), another = createEphemeralWallet();
    await complete(wallet, credentials(expires), true);
    await check('view', coded(expires, second), { state: 'valid' });
    await complete(another, credentials(expires, second), false, '200-address,alreadyLinked,linked-1');
    await check('view', coded(expires), { state: 'used' });
  }
}

// Exercise the shared link and recovery flags independently of each action's extras.
// The purchase returned to the page and the final row saved during a read are separate snapshots.
export async function driveReadbacks(world, held = false) {
  const { db, token, ops, operation, fixture, identity, result, discovered = [] } = world;
  const { id, accountId, terms: { buyer: { wallet } } } = operation;
  const before = { ...operation }, original = ops.get(accountId, id), verification = result.verification;
  const save = db.prepare('UPDATE operations SET status = ?, created_at = ?, handoff_expires_at = ? WHERE id = ?');
  const start = () => {
    save.run('payment_handoff', new Date(Date.now() - 60000).toISOString(), new Date(Date.now() - 1000).toISOString(), id);
    Object.assign(operation, ops.get(accountId, id));
  };
  const finish = () => {
    save.run('payment_failed', operation.createdAt, operation.handoffExpiresAt, id);
    return { operation: ops.get(accountId, id), verification: { outcome: 'failed', retryAfterMs: 1000 } };
  };
  const view = 'portal:POST ' + purchase + 'view';
  const unlink = db.prepare('DELETE FROM purchase_session_recovery WHERE operation_id = ?');
  try {
    if (!held) {
      fixture.useRouter({ portalAutoAdvance: 'off', showcaseLedger: false, sellerIdentities: 'off' }, false);
      for (const linkChanged of [false, true]) {
        if (linkChanged) db.prepare(`INSERT INTO purchase_session_recovery
          (operation_id, account_id, wallet, binding_generation, startup_binding_digest, delivery_id, start_id, state, revision, created_at, updated_at)
          VALUES (?, ?, ?, 'previous', ?, 'delivery', 'start', 'active', 1, ?, ?)`).run(id, accountId, wallet, '0'.repeat(64), original.createdAt, original.createdAt);
        for (const recoveryHeld of [false, true]) for (const linkReadbackOnly of [false, true]) {
          fixture.recoveryHeld = recoveryHeld;
          fixture.shown = { status: operation.status, linkReadbackOnly };
          const body = await world.post('view');
          classify(discovered, view, body, 'answer');
          const flags = { recoveryHeld, linkChanged, linkReadbackOnly };
          for (const key of readFlags) assert.equal(body[key], flags[key] || undefined, key);
          reach(world, view, fixture.answer, branch(fixture.answer.keys.filter(key => !readFlags.includes(key))));
        }
      }
      unlink.run(id);
      Object.assign(fixture, { recoveryHeld: false, stopped: true, shown: { status: 'approved' } });
      const stopped = await world.post('view');
      classify(discovered, view, stopped, 'answer');
      assert.equal(stopped.writesStopped, true);
      assert.equal(stopped.canDecline, undefined);
      fixture.reset();
    }
    for (const portalAutoAdvance of ['off', 'on']) for (const [sellerIdentities, cached] of [['off', null], ['on', null], ['on', identity]]) {
      fixture.useRouter({ portalAutoAdvance, sellerIdentities, showcaseLedger: false }, false);
      fixture.identity = cached;
      for (const action of held ? ['report'] : readActions) {
        if (action === 'auto/recheck' && portalAutoAdvance === 'off') continue;
        const surface = 'portal:POST ' + purchase + action;
        for (const paused of action === 'report' ? [false] : [false, true]) {
          start();
          fixture.paused = paused;
          fixture.shown = { status: operation.status, linkReadbackOnly: true };
          fixture.finish = null;
          if (paused) for (const outcome of ['verified', 'absent']) {
            result.verification = { outcome, observation: { reason: HOSTILE.instruction } };
            const body = await world.post(action);
            classify(discovered, surface, body, 'answer');
            assert.equal(body.verification.observation.reason, HOSTILE.instruction);
            assert.equal(body.writesSuspended, true);
            assert.equal(body.linkReadbackOnly, true);
            assert.deepEqual(body.poll, { pending: false, afterMs: 1000 });
            assert.equal(typeof body.paymentStatus, outcome === 'verified' ? 'undefined' : 'string');
            const fields = ['verification', 'poll', ...(outcome === 'verified' ? [] : ['paymentStatus'])];
            const base = [...words(purchaseKeys), 'linkReadbackOnly', ...(cached ? ['sellerIdentity'] : []),
              ...(sellerIdentities === 'on' ? ['sellerName'] : []), ...(portalAutoAdvance === 'on' ? ['autoAdvance'] : [])];
            assert.equal(branch(fixture.answer.keys), branch([...base, ...fields]));
            reach(world, surface, fixture.answer, branch(['@paused', ...fields]));
          }
          if (held) {
            const report = { token, walletError: HOSTILE.instruction, walletErrorCode: 'payment_uncertain' };
            for (const outcome of ['verified', 'absent']) {
              result.verification = { outcome };
              const body = await world.request(purchase + action, report);
              classify(discovered, surface, body, 'answer');
              assert.equal(body.walletReports[0].walletError, HOSTILE.instruction);
              assert.equal(body.verification.outcome, outcome);
              assert.equal(typeof body.paymentStatus, outcome === 'verified' ? 'undefined' : 'string');
              const extra = ['verification', 'walletReports', ...(outcome === 'verified' ? [] : ['paymentStatus'])];
              reach(world, surface, fixture.answer, branch(['@reported', ...extra]));
            }
            operation.status = 'settled_verified';
            const settled = await world.request(purchase + action, report);
            assert.equal(settled.verification, null);
            assert.equal(settled.walletReports[0].walletError, HOSTILE.instruction);
            classify(discovered, surface, settled, 'answer');
            reach(world, surface, fixture.answer, branch(words('@settled verification walletReports')));
            start();
          }
          fixture.finish = finish;
          const body = await world.request(purchase + action, { token, ...(held ? { walletError: HOSTILE.instruction, walletErrorCode: 'payment_uncertain' } : {}) });
          assert.equal(body.linkClosed, true, action + ' ' + JSON.stringify(fixture.answer));
          assert.deepEqual(body.verification, { outcome: 'failed' });
          assert.equal(body.poll, undefined);
          if (held) assert.equal(body.walletReports[0].walletError, HOSTILE.instruction);
          const row = SURFACES.find(row => row.id === surface);
          const unlisted = leaves(body, 'answer').map(([key]) => key).filter(key => !row.fields.includes(key) && !row.fixed.includes(key));
          assert.deepEqual(unlisted, [], 'unlisted closing fields ' + unlisted.join(' '));
          classify(discovered, surface, body, 'answer');
          reach(world, surface, fixture.answer, branch(fixture.answer.keys) + (paused ? '-1' : ''));
        }
      }
    }
  } finally {
    unlink.run(id);
    save.run(original.status, original.createdAt, original.handoffExpiresAt, id);
    fixture.reset();
    Object.assign(operation, before);
    result.verification = verification;
  }
}

/** Request every purchase route once in each combination of the optional answer members that its composition allows. */
async function driveShapes(world) {
  const { fixture, identity, delivery, discovered } = world;
  const pauses = new Map();
  const record = surface => {
    const { keys } = fixture.answer;
    assert.equal(keys.includes('recoveryHeld'), Boolean(fixture.restart), surface.id);
    if (surface.route.path === planPath) assert.equal(keys.includes('signRequest'), world.operation.status === 'agreement_pending');
    const label = branch((surface.route.path === planPath ? planViewKeys(keys) : keys).filter(key => key !== 'recoveryHeld'));
    reach(world, surface.id, fixture.answer, label);
    return label;
  };
  const rows = SURFACES.filter(row => json[row.route?.path] && row.route.path.startsWith(purchase) && !isStart(row.route.path) && !standalone.includes(row.route.path.slice(purchase.length)));
  await driveReadbacks(world);
  const { operation, result, db } = world, saved = { status: operation.status, expiresAt: operation.expiresAt }, { verification } = result;
  // A purchase that is held after a restart: a check answers what it read back, and a wallet's report is kept beside the purchase.
  const held = { outcome: 'recheck_limit', retryAfterMs: 1000 }, row = db.prepare('UPDATE operations SET status = ? WHERE id = ?'), { status: stored } = db.prepare('SELECT status FROM operations WHERE id = ?').get(operation.id);
  const unproven = { outcome: 'absent', chainMode: 'simulated-fixture' };
  try {
    for (const portalAutoAdvance of ['off', 'on']) for (const showcaseLedger of [false, true]) for (const sellerIdentities of ['off', 'on']) for (const relay of [false, true]) {
      fixture.useRouter({ portalAutoAdvance, showcaseLedger, sellerIdentities }, relay);
      for (const nodeChanged of [false, true]) for (const planRunning of [false, true]) for (const canDecline of [false, true]) for (const cached of sellerIdentities === 'on' ? [identity, null] : [identity]) {
        Object.assign(fixture, { nodeChanged, planRunning, identity: cached, delivery });
        for (const surface of rows) {
          const action = surface.route.path.slice(purchase.length), handsOff = ['approve', 'handoff'].includes(action);
          if ((action === 'auto/recheck' && portalAutoAdvance === 'off') || (relay && !handsOff)) continue;
          const variants = handsOff ? [{ payload: { message: HOSTILE.instruction } }, { payload: { message: HOSTILE.instruction }, paymentFeeCeilingOs: '1' }, { payload: null, refused: 'payment_terms_cancelled' }]
            : sometimes[action]?.includes('ended') ? ['not-pending', 'ended'].flatMap(state => [null, { state: state === 'ended' ? 'try-again' : 'free', purchaseId: operation.id }].map(walletRelease => ({ ended: { state, page: 'agreement', buyerSigned: false }, walletRelease })))
              : ['report', 'protocol/recheck'].includes(action) && !canDecline ? [null, { verification: unproven, status: 'payment_handoff' }, { restart: held, status: 'payment_handoff' }, ...(action === 'report' ? [] : [{ restart: held }])]
                : action === 'protocol/recheck' ? [null, { restart: held }] : [null];
          for (const variant of variants) {
            Object.assign(fixture, { handoff: handsOff ? variant : null, ending: variant?.ended ? variant : null, restart: variant?.restart ?? null });
            row.run(variant?.restart ? 'payment_handoff' : stored, operation.id);
            result.verification = variant?.verification ?? verification;
            // A wallet that is free is answered without a sentence, so without `ended` too.
            // The view ends only a purchase that ran out; one whose request was fetched still waits for its Agreement.
            Object.assign(operation, saved, { status: canDecline ? 'agreement_pending' : variant?.ended ? 'cancelled' : variant?.status ?? (action === 'report' ? 'payment_handoff' : saved.status) },
              variant?.ended ? { expiresAt: new Date(0).toISOString() } : {});
            const body = await (action === 'report' && variant?.restart ? world.request(surface.route.path, { token: world.token, txHash: 'a'.repeat(64), walletError: HOSTILE.instruction, walletErrorCode: 'payment_uncertain' }) : surface.drive(world));
            classify(discovered, surface.id, body, 'answer');
            const label = record(surface);
            if (canDecline) {
              const { router, handoff, ending, restart } = fixture;
              pauses.set(surface.id + '#' + label, { surface, router, handoff, ending, restart, nodeChanged, planRunning, identity: cached });
            }
          }
        }
      }
    }
    // Each distinct pending answer once more: under a stop, with a Start from before a restart, and with both. A stop can also come during the end action.
    result.verification = verification;
    for (const [label, { surface, ...scenario }] of pauses) for (const [stopping, restarted] of label.includes('autoAdvance') ? [[true, false]] : [[true, false], [false, true], [true, true]]) {
      Object.assign(fixture, scenario, { delivery: { ...delivery, state: 'issued' }, stopping, stopped: stopping && !scenario.ending, restarted });
      row.run(scenario.restart ? 'payment_handoff' : stored, operation.id);
      Object.assign(operation, { status: 'agreement_pending', expiresAt: scenario.ending ? new Date(0).toISOString() : saved.expiresAt });
      classify(discovered, surface.id, await surface.drive(world), 'answer');
      record(surface);
    }
  } finally { fixture.reset(); Object.assign(operation, saved); result.verification = verification; row.run(stored, operation.id); }
  // Replay one fixture per distinct pending answer. A pause can also be observed during the end action.
  return async function expiredPauses() {
    try {
      for (const { surface, ...scenario } of pauses.values()) {
        Object.assign(fixture, scenario, { delivery, paused: !scenario.ending });
        row.run(scenario.restart ? 'payment_handoff' : stored, operation.id);
        Object.assign(operation, { status: 'expired', expiresAt: scenario.ending ? new Date(0).toISOString() : saved.expiresAt });
        const body = await surface.drive(world);
        classify(discovered, surface.id, body, 'answer');
        record(surface);
      }
      return pauses.size;
    } finally { fixture.reset(); Object.assign(operation, saved); row.run(stored, operation.id); }
  };
}

const envs = { default: {}, intent: { DACS_INTENT_APPROVAL: 'on' }, auto: { DACS_PORTAL_AUTO_ADVANCE: 'on' },
  ledger: { DACS_SELLER_IDENTITIES: 'on', DACS_IDENTITY_GITHUB_SIGNALS: 'on', DACS_SHOWCASE_LEDGER: '1' },
  report: { DACS_SHOWCASE_REPORT_VIEW: '1', DACS_ALLOW_LOOPBACK_REDIRECTS: '1', DACS_SHOWCASE_WALKTHROUGH: 'on', DACS_WALLET_EXTENSION_PROBE: '1', DACS_EMBEDDED_WALLET_WRITES: 'simulated-loopback' } };

async function compose(env, mounted, kind) {
  const { operation, services, summary, verification, result } = setup({ current: true, listing: true });
  const wallet = createEphemeralWallet(), text = HOSTILE[kind], url = kind === 'instruction' ? HOSTILE.link : text;
  const top = Array.from({ length: 3 }, (_, i) => ({ name: text + i, url: url + i, stars: i, archived: false }));
  const signals = { bindingStatus: 'bound', vetStatus: GITHUB_VET_STATUS, cache: 'fresh', label: 'fixture', source: 'fixture', stars: { total: 3, repositories: 3, complete: true, top } };
  const identity = { status: 'observed', label: 'fixture', otherAssociations: 0, unrecognizedEntries: 0,
    evidence: { mode: 'simulated-fixture', network: null, rpcOrigin: null, observedAt: 'fixture', note: 'fixture', readLimits: IDENTITY_READ_LIMITS },
    identities: { github: [{ value: text, url, signals }], x: [], domains: [] } };
  const delivery = { id: 'delivery', state: 'claimed', feeCeilingOs: '1', retirement: 'pending-retirement' };
  const unused = { paused: false, stopping: false, stopped: false, restarted: false, nodeChanged: false, planRunning: false, identity, handoff: null, ending: null, router: null, delivery: null, signedCreate: false, finish: null, recoveryHeld: false, shown: null, restart: null }, fixture = { ...unused, reset: () => Object.assign(fixture, unused) };
  const sellerIdentities = { read: () => fixture.identity, cached: () => fixture.identity, search: rows => rows.map(item => ({ ...item, sellerIdentity: identity })) };
  const report = { kind: 'dacs-chatgpt-plugin/fixture-test-report', title: text, body: [text] };
  const protocol = { ...operation.state.protocol, next: 'fixture', lastAttempt: { at: new Date(0).toISOString(), step: 'native-evidence', outcome: 'held', reason: text }, layers: { service: 'test-report-delivered-and-verified' } };
  Object.assign(protocol.delivery, { evidencePublication: 'held-evidence-rejected', evidenceHold: { status: 'rejected', reason: text } });
  protocol.delivery.report = report;
  protocol.delivery.deliverableRef.contentHash = contentHash(report);
  const portalEvidence = op => {
    const step = fixture.agreement;
    if (step && op === step.operation) return { protocol: { stage: 'agreement-signing', revision: step.exit === 'projected' ? 8 : 7 } };
    return { protocol, paymentMode: 'simulated-fixture' };
  };
  const purchases = { ...services.purchases, portalEvidence, planRunning: () => fixture.planRunning,
    status: () => ({ ...result, ...(fixture.recoveryHeld ? { recoveryHeld: true } : {}) }),
    verifyDeal: async () => fixture.finish ? fixture.finish() : result,
    issueApprovalChallenge: () => ({ message: text }), nativePaymentLane: () => ({ state: 'held' }),
    nativePaymentLaneRead: async () => ({ record: { readback: true, retained: { stage: 'broadcast-accepted', hash: 'a'.repeat(64), nonce: 1 } } }),
    approve: () => ({ operation, ...(fixture.handoff ?? { payload: null, refused: 'payment_terms_cancelled' }) }), prepareHandoff: () => ({ operation, ...(fixture.handoff ?? { payload: { message: text } }) }),
    reportWalletResult: async () => { if (fixture.restart) throw new OperationError('purchase_path_held', 'held'); return fixture.finish ? fixture.finish() : result; }, agreementIdentity: () => ({ operation, message: text }),
    agreementPlan: () => {
      const step = fixture.agreement;
      if (!step) return { operation, request: { message: text } };
      if (step.exit === 'current') step.signed();
      return { operation: step.operation, request: { ...requestFor(step.operation.state.protocol.planned), message: text } };
    }, agreementSubmit: () => result,
    completionRequest: () => ({ operation, request: { message: text } }), completionCountersign: () => result, protocolRecheck: () => fixture.finish ? fixture.finish() : result };
  const identityOp = { id: 'identity', terms: { username: text }, state: {}, status: 'prepared', expiresAt: 'fixture' };
  const consent = new Map(), shownPurchase = ({ status }) => fixture.shown ?? { status, ...(fixture.nodeChanged ? { nodeChanged: true } : {}) }, restartCheck = { isHeld: () => Boolean(fixture.restart), recheck: async () => fixture.restart };
  const portal = options => {
    const identityActions = { ...options.identityActions, opened: () => identityOp, connected: () => identityOp, submitProof: () => identityOp,
      request: () => ({ operation: identityOp, walletRequest: { message: text } }), report: () => ({ operation: identityOp }), cancel: () => identityOp };
    const router = express.Router();
    router.use((req, res, next) => {
      if (req.method === 'POST') {
        const send = res.json.bind(res);
        res.json = body => {
          fixture.answer = { keys: Object.keys(body), status: res.statusCode };
          if (req.path.startsWith('/portal/authorize/')) consent.set(req.path.split('/').at(-1), body);
          return send(body);
        };
      }
      if (fixture.router) return fixture.router(req, res, next);
      next();
    });
    // This router has a test purchase service. The outer harness's disabled SDK has no such service.
    const config = { ...options.config };
    delete config.sdkPurchases;
    const build = more => createPortalRouter({ ...options, config, purchases, identityActions, sellerIdentities, shownPurchase, restartCheck,
      createDelivery: { ...options.createDelivery, forOperation: () => fixture.delivery, releaseRecord: () => ({ complete: true, delivery: fixture.signedCreate ? { state: 'claimed' } : null }), onlyBound: () => false, unsignedRequest: fixture.unsignedRequest, signedCreate: () => ({ provenSigned: fixture.signedCreate, mayBeSigned: fixture.signedCreate }), wasFetched: () => fixture.signedCreate },
      startIntents: options.startIntents && createStartIntents({ ...options, purchases }), ...more });
    const built = [build()];
    // The same router with other switches; relayAccess is present when a server has the payment relay.
    fixture.useRouter = (switches, relay) => {
      built.push(fixture.router = build({ config: { ...config, ...switches }, relayAccess: relay ? { mint: () => ({ capability: 'fixture', expiresAt: 'fixture' }) } : null,
        stopGuard: { ...options.stopGuard, isSuspended: id => fixture.paused || options.stopGuard.isSuspended(id), stoppedNow: () => fixture.stopped || options.stopGuard.stoppedNow() },
        startIntents: switches.portalAutoAdvance === 'on' ? null : { mount() {}, restarted: () => fixture.restarted },
        endPurchase: async () => {
          if (operation.status === 'expired') fixture.paused = true;
          fixture.stopped = fixture.stopping;
          return fixture.ending;
        } }));
    };
    router.drainPurchasePolls = async drain => { for (const routes of built) await routes.drainPurchasePolls(drain); };
    return router.use(built[0]);
  };
  const harness = await startHarness({ env: { ...env, DACS_RATE_LIMIT_PER_MINUTE: '10000' }, appOptions: { routerFactories: { portal, agreementCreate: createAgreementCreateRouter, evidence: createAgreementCreateEvidenceRouter } } });
  try {
    const { origin, config, app: { app, services: { ops, accounts, challenges, linkSecret } } } = harness;
    if (env.DACS_SHOWCASE_LEDGER) assert.equal(config.showcaseLedger, true);
    const accountId = accounts.loginWithWallet({ address: wallet.address, challengeId: 'fixture' }).id;
    operation.terms.buyer.wallet = wallet.address;
    operation.state.sellerDisplayName = text;
    operation.terms.domain = { mode: 'simulated-fixture' };
    operation.terms.protocol = { jobId: '0'.repeat(26), profile: FIXTURE_PROFILE };
    const stored = ops.createIdempotent({ ...operation, kind: 'purchase', accountId, request: {}, idempotencyKey: 'fixture', expiresAt: new Date(Date.now() + 600000).toISOString() });
    const { id, kind, createdAt, handoffExpiresAt, expiresAt } = stored.operation;
    Object.assign(operation, { id, kind, createdAt, handoffExpiresAt, accountId, expiresAt });
    result.history = ops.history(operation.id);
    result.walletRelease = { state: 'try-again', purchaseId: operation.id };
    purchases.portalOperation = (id, token) => {
      assert.equal(ops.getByHandoff(id, token)?.id, operation.id);
      return fixture.agreement?.operation ?? operation;
    };
    Object.assign(services, { linkSecret, sellerIdentities, shownPurchase });
    services.ops.history = ops.history;
    services.purchases.portalEvidence = portalEvidence;
    verification.validity = text;
    Object.assign(summary, { title: text, description: text, category: text, tags: [text], pricingHint: { priceHint: text, currency: text } });
    summary.seller.displayName = text;
    verification.listing = { offering: { title: text, description: text }, seller: { publicEndpoint: text } };
    const { _registeredTools: tools, _registeredResources: resources } = createMcpServerFactory({ config, services, logger })();
    const call = async (name, error = false) => {
      const answer = await tools[name].handler(cases[name] ?? {}, ctx);
      assert.equal(Boolean(answer.isError), error, name + (answer.isError ? answer.content[0].text.slice(0, 300) : ''));
      if (!error && purchaseTools.includes(name)) tools[name].outputSchema.parse(answer.structuredContent);
      return answer;
    };
    // The wallet link's cookie, kept as the page's browser keeps it.
    const jar = new CookieJar();
    const request = async (path, ...args) => {
      if (path !== planPath && path !== purchase + 'agreement/sign') return ask(path, ...args);
      // The intent fixture and the Agreement actions belong to distinct purchase profiles.
      const { protocol } = operation.terms, { profile } = protocol;
      protocol.profile = AGREEMENT_PROFILE;
      try { return await ask(path, ...args); } finally { protocol.profile = profile; }
    };
    const ask = async (path, params, status = 200, method = 'POST') => {
      const url = path.replace(':id', operation.id);
      const response = await freshFetch(origin + url, { method, headers: { origin, 'content-type': 'application/json', cookie: jar.header(origin + url) },
        ...(method === 'GET' ? {} : { body: JSON.stringify(params ?? { token: stored.handoffToken, address: wallet.address, page: 'agreement' }) }) });
      const body = await response.json();
      jar.store(response);
      assert.equal(response.status, status, url + ' ' + (body.error ?? ''));
      return body;
    };
    const refusal = async message => {
      const read = purchases.portalOperation;
      purchases.portalOperation = () => { throw Object.assign(new OperationError('held', message, { reason: message }), { buyerFunding: { message } }); };
      try { return await request(purchase + 'view', {}, 409); } finally { purchases.portalOperation = read; }
    };
    const here = new Set();
    walkRoutes(app.router, here);
    const world = { fixture, delivery, outside: text, reached: new Set(), shapes: () => driveShapes(world), consent, summary, verification, db: harness.app.db, ops, accounts, challenges, app, config, operation, result, protocol, identity, origin, token: stored.handoffToken, tools, resources, call, request, refusal, here, mounted,
      errors: () => errorAnswers(call, services.purchases, world.discovered), post: action => request(purchase + action), drive: () => drive(world, services, wallet, harness), close: () => harness.close() };
    return world;
  } catch (error) { await harness.close(); throw error; }
}

/** The server with SDK purchases on, and the CREATE delivery routes on their own stores. It drives only the routes that it adds. */
async function composeSwitchOn(mounted) {
  const closing = [], scope = { after: close => closing.push(close) }, here = new Set();
  const world = { here, mounted, reached: new Set(), config: {}, close: async () => { for (const close of closing.splice(0).reverse()) await close(); } };
  try {
    const on = await openSwitchOn(scope);
    walkRoutes(on.h.app.app.router, here);
    const see = (id, { status, body }, label) => {
      const { branches } = SURFACES.find(row => row.id === id);
      classify(world.discovered, id, body, body.error === undefined ? 'answer' : 'error');
      if (branches) reach(world, id, { keys: Object.keys(body), status }, label);
      else world.reached.add(id + '#' + status + '-' + body.error);
    };
    world.drive = async () => { await driveSwitchOn(scope, on, see); await driveDelivery(scope, see); };
    return world;
  } catch (error) { await world.close(); throw error; }
}

/** Run each composition with a fresh store and capture the router mount prefixes. `kind` names the outside text it holds. */
export async function worlds(run, names = ['ledger', 'default', 'intent', 'auto', 'report', 'switch-on'], kind = 'instruction') {
  const mounted = new Set(), use = express.Router.prototype.use;
  express.Router.prototype.use = function (...args) {
    const start = this.stack.length;
    const result = use.apply(this, args);
    for (const layer of this.stack.slice(start)) mounts.set(layer, mountPaths(args));
    return result;
  };
  try {
    for (const name of names) {
      const world = Object.assign(await (name === 'switch-on' ? composeSwitchOn(mounted) : compose(envs[name], mounted, kind)), { name });
      try { await run(world); } finally { await world.close(); }
    }
    return mounted;
  } finally { express.Router.prototype.use = use; }
}
