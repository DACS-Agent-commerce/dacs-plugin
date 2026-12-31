// One buyer that runs both Start and Pay for tests: the installed client, wallet and bridge, real store, journal, ledger, lane,
// guard, reconciliation, page and shipped Pay driver captured via pay-driver-hook.mjs, over a signed seller and scripted node.
import { linkFromWrite } from './approval-link.mjs';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { doubles, loadShareIssuanceReader, loadWithTransaction } from './purchase-doubles.mjs';
import { adapterClient } from './start-client.mjs';

// Hooks must be in place before loading the installed client or buyer modules.
process.env.NODE_ENV = 'test';
process.env.DACS_TEST_ACTIVATION_FIXTURE = 'testnet-tp1';
await import('./pay-driver-hook.mjs');
await import('./activation-hook.mjs');
const {
  createDemDeliveryContextRouteCaller, createDevnetNativeCommitmentCapability, createNativePaymentEvidenceConsumer,
  createPurchaseOperations, createSourceDemoSellerTransport, OperationError, PAID_WRITE_FEE_CEILING_OS,
  paymentFeeCeilingOs, verifyDealPassive,
} = await import('@kynesyslabs/dacs-client');
const { createPurchaseWalletBridge } = await import('@kynesyslabs/dacs-client/purchase/wallet-bridge');
const { createKeylessPurchaseSource, demosNetworkBindingId } = await import('@kynesyslabs/dacs-client/node-wallet');
const { TP1_DELIVERY_SOURCE_OPTIONS } = await import('@kynesyslabs/dacs-client/wallet/devnet-delivery-transport');
const { nativeWalletLaneKey, withCheckedOperationHistory } = await import('@kynesyslabs/dacs-client/wallet/effect-history');
const withTransaction = await loadWithTransaction(), shareIssuanceReader = await loadShareIssuanceReader();
const { createDevnetAgreementTransport, createDevnetSettlementTransport, DEVNET_SETTLEMENT_POLICY } = await import(new URL('./wallet/devnet-native-transport.mjs', import.meta.resolve('@kynesyslabs/dacs-client')).href);
const { canonicalize, contentHash, fixedPriceAgreementLogicalAddress, sha256Hex } = await import('@kynesyslabs/dacs');
const { assertTp1Binding, DACS_SELLER_HTTP_PATHS, TP1_APPROVED_IDENTITY_RECORD: record } = await import('@kynesyslabs/dacs/wire');
const { SpendLedger } = await import('../../dist/spend.js');
const { createApprovalGuard } = await import('../../src/approval-guard.mjs');
const { createApprovalTerminal } = await import('../../src/approval-terminal.mjs');
const adapter = await import('../../src/buyer-adapter.mjs');
const { payDriverHook } = await import('../fixtures/pay-driver.mjs');
const { createPurchaseJournal } = await import('../../src/journal.mjs');
const { consumeApprovedSelection, createPageApproval } = await import('../../src/page.mjs');
const { buildPurchaseService, openPurchaseStore, PURCHASE_HANDOFF_TTL_MS } = await import('../../src/purchase-store.mjs');
const { createReconciliation, createSettlementEvidence } = await import('../../src/reconcile.mjs');
const { createReservationLane } = await import('../../src/reservation-lane.mjs');
const { createWalletFor } = await import('../../src/wallet-for.mjs');
const { createKeyCalls, createWalletRecords, createWalletRows } = await import('../../src/wallet-journal.mjs');
const { party } = await import('../buyer/purchase-world.mjs');
const { createListingVerifierDouble } = await import('./listing-verifier.mjs');
const { createStartSeller, signedListing } = await import('./start-seller.mjs');
const { createStepSessionRig, ENDPOINT, TRANSPORT_AUTHORITY } = await import('./step-session.mjs');

export const START = 1_793_102_400_000;
export const HOUR = 3_600_000, DAY = 86_400_000, DEM = 1_000_000_000n, PRICE_OS = 2_500_000_000n, CEILING_OS = PAID_WRITE_FEE_CEILING_OS;
export const LISTING_ID = 'fixture-report', SELLER = party('pay seller');
const SELLER_ORIGIN = 'https://seller.example.com', BUYER_ORIGIN = 'https://buyer.example.invalid', AUTHORITY = 'TEST-RUN-payworld0', FIRST_BLOCK = 10;
const nativeFetch = globalThis.fetch, accepted = response => ({ result: 200, response, require_reply: false, extra: '' });
export const settle = promise => Promise.resolve(promise).then(value => ({ code: null, value }), error => ({ code: error?.code ?? error?.name, message: error?.message, cause: error?.cause?.code, details: error?.details, field: error?.field, error }));

const broadcastOf = data => data?.response?.data?.transaction ?? data;

/** Include both storage CREATEs and native DEM transfers on the scripted node. */
function includeBroadcasts(node, clock, advance, file) {
  const blocks = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : [];
  if (blocks.length) Object.assign(node, { height: blocks.at(-1).number, nonce: node.nonce + blocks.length });
  node.included = blocks;
  node.onApplied = () => {
    const number = Math.max(node.height + 1, FIRST_BLOCK);
    blocks.push({ signed: structuredClone(broadcastOf(node.applied.at(-1))), number, timestamp: Math.floor(clock.now() / 1000) });
    node.height = number;
    writeFileSync(file + '.tmp', JSON.stringify(blocks));
    renameSync(file + '.tmp', file);
    node.afterApplied?.();
  };
  const isStorage = ({ signed }) => Array.isArray(signed?.content?.data) && typeof signed.content.data[1]?.storageAddress === 'string';
  const programOf = ({ signed: { hash, content } }) => {
    const { data, metadata, programName, storageAddress } = content.data[1];
    return { success: true, storageAddress, programName, owner: content.from, data, metadata, createdByTx: hash, interactionTxs: [hash] };
  };
  const reads = {
    getTransactionStatus({ hash }) { const found = blocks.find(({ signed }) => signed.hash === hash); return found ? { state: 'included', blockNumber: found.number } : { state: 'unknown' }; },
    getTxByHash({ hash }) { const found = blocks.find(({ signed }) => signed.hash === hash); return found ? { ...found.signed, blockNumber: found.number, status: 'confirmed' } : null; },
    searchStoragePrograms: ({ query }) => blocks.filter(isStorage).map(programOf).filter(({ programName }) => programName === query).map(({ storageAddress, programName }) => ({ storageAddress, programName })),
  };
  let statuses = 0;
  const shown = (name, answer) => {
    const other = node.changeRead?.(name, answer);
    if (other === undefined || other === answer) return answer;
    advance(2500);
    if (name === 'getTransactionStatus' && ++statuses === 3) throw new TypeError('fetch failed');
    return other;
  };
  node.intercept = async call => {
    const changed = await node.onCall?.(call);
    if (changed !== undefined) return changed;
    if (call.path?.startsWith('/storage-program/')) {
      const program = blocks.filter(isStorage).map(programOf).find(({ storageAddress }) => call.path.endsWith('/' + storageAddress)) ?? { success: false };
      return shown('program', program);
    }
    if (call.method !== 'nodeCall') return undefined;
    if (Object.hasOwn(reads, call.message)) return accepted(shown(call.message, reads[call.message](call.data)));
    const block = call.message === 'getBlockByNumber' && blocks.find(({ number }) => number === call.data.blockNumber);
    return block ? accepted({
      number: block.number, status: 'confirmed', hash: sha256Hex('block-' + block.number),
      content: { timestamp: block.timestamp, ordered_transactions: [block.signed.hash] },
      validation_data: { chainIdentity: block.signed.content.chainIdentity ?? record.chainIdentity },
    }) : undefined;
  };
}

function createAdmission({ binding, currentLocal, clock, guards }) {
  const issued = new WeakSet(), demand = (condition, code) => { if (!condition) throw new OperationError(code, code); };
  async function bind() {
    demand(!guards.effectsStopped(), 'writes_stopped');
    await assertTp1Binding(binding, currentLocal());
    demand(!guards.effectsStopped(), 'writes_stopped');
    const { network, chainIdentity, pinVersion } = record, { endpoint, transportAuthority, connectionId } = currentLocal(), observedAt = clock.now();
    const saved = Object.freeze({
      bindingVersion: 'dacs-demos-network-binding/v1', network, chainIdentity, pinVersion, endpoint, transportAuthority, connectionId,
      bindingId: demosNetworkBindingId({ network, chainIdentity, pinVersion, endpoint, transportAuthority }), observedAt, expiresAt: observedAt + 10_000,
    });
    issued.add(saved);
    return saved;
  }
  return { bind, fences: { async beforeSignature(saved) { demand(issued.has(saved) && clock.now() < saved.expiresAt, 'network_record_invalid'); return bind(); } } };
}

function kindOfCard(card) {
  if (card.headline.startsWith('START')) return 'start';
  if (card.headline.includes('RECORD the Agreement')) return 'anchor';
  if (card.rows.some(([label, value]) => label === 'Approval' && value === 'Pay')) return 'pay-approval';
  return 'payment';
}

/**
 * Create a full Pay test world over the real installed client, guard, lane, journal, reconciliation and shipped Pay driver.
 */
export async function createPayWorld(t, {
  home, startAt = START, uptime = () => 0, answer = () => 'approve', limitOs = 1000n * DEM, ports = () => ({}), serviceMethods,
  sellerPaymentAnswer = null, mandateCapOs = null, feeCeilingOs = CEILING_OS,
  receiptFeeCeilings = null, receiptMaximumOs, allowAnchorHold = false, keyless = false, readbackEnding, deadlineSecAfterCommit, capDelegationToDeadline = false, paymentReads, confirmOrderRead = false,
} = {}) {
  const dir = home ?? realpathSync(mkdtempSync(join(tmpdir(), 'pay-world-'))), began = performance.now(), listings = new Map();
  let offset = 0, stopReason = null, readers = null, isClosed = false;
  const elapsed = () => (performance.now() - began) / 10 + offset, clock = { now: () => Math.floor(startAt + elapsed()) }, day = () => new Date(clock.now());
  const guards = { effectsStopped: () => stopReason !== null, effectsStoppedReason: () => stopReason };
  t.mock.method(Date, 'now', clock.now);
  const alive = setInterval(() => {}, 1000);
  t.after(() => clearInterval(alive));

  const events = [], handlers = new Map();
  const traced = (label, target) => Object.freeze(Object.fromEntries(Object.entries(target).map(([name, member]) => [name, typeof member !== 'function' ? member : (...args) => {
    const event = `${label}.${name}`, run = (...given) => member.apply(target, given.length ? given : args), handler = handlers.get(event);
    events.push({ name: event, args });
    return handler ? handler(run, ...args) : run();
  }])));

  const byJob = jobId => { const row = opened?.db.prepare('SELECT id FROM operations WHERE job_id = ?').get(jobId); return row && readers ? readers.operation(row.id) : null; };
  let opened = null;
  const rig = createStepSessionRig(t, { clock, guards, home: dir, seller: SELLER.claim, isRegistered: claim => claim === SELLER.claim, findPurchase: byJob });
  const { expectedAddress: address, binding, currentLocal, keystorePath, opening: { owner: transport, durableJournal, node } } = await rig.prepare();
  const advance = ms => { offset += ms; };
  includeBroadcasts(node, clock, advance, join(dir, 'node.json'));
  const agreementsFile = join(dir, 'agreements.json');
  const savedAgreements = existsSync(agreementsFile) ? JSON.parse(readFileSync(agreementsFile, 'utf8')) : {};
  for (const [jobId, saved] of Object.entries(savedAgreements)) {
    doubles.agreements.set(jobId, saved).set(fixedPriceAgreementLogicalAddress(jobId), saved);
  }
  t.mock.method(globalThis, 'fetch', (input, init) => new URL(input?.url ?? input).origin === new URL(ENDPOINT).origin ? node.fetch(input, init) : nativeFetch(input, init));

  const listingOf = listingId => {
    if (!listings.has(listingId)) listings.set(listingId, signedListing(SELLER, { listingId, origin: SELLER_ORIGIN, now: START, deadlineSecAfterCommit }));
    return listings.get(listingId);
  };
  listingOf(LISTING_ID);
  const verifierState = { verifyCount: 0, override: null, calls: [] };
  const verifier = {
    async verify(request) {
      verifierState.verifyCount++;
      verifierState.calls.push(request);
      if (verifierState.override) {
        const res = await verifierState.override(request, verifierState.verifyCount);
        if (res !== undefined) return res;
      }
      const { listingId, version, seller } = request;
      const verified = await createListingVerifierDouble({ listing: listingOf(listingId), payee: SELLER.address }).verify({ listingId, version, seller, fresh: true });
      verified.evidence.chainMode = chain.evidenceMode;
      return verified;
    },
  };
  const seller = createStartSeller({
    party: SELLER, listings, binding, currentLocal, clock, origin: SELLER_ORIGIN, receiptMaximumOs,
    committed(jobId, { hash, content }) {
      const { data, storageAddress, metadata } = content.data[1];
      const saved = {
        hash: metadata.contentHash, nativeAddress: storageAddress, createHash: hash, calls: {}, unread: false,
        commitment: { address: `dacs2:commitment:${jobId}`, contentHash: sha256Hex(`commitment ${data.jobId}`), signer: SELLER.claim, committedAt: new Date(clock.now()).toISOString(), anchored: { jobId, by: SELLER.claim } },
      };
      doubles.agreements.set(jobId, saved).set(fixedPriceAgreementLogicalAddress(jobId), saved);
      savedAgreements[jobId] = saved;
      writeFileSync(agreementsFile + '.tmp', JSON.stringify(savedAgreements));
      renameSync(agreementsFile + '.tmp', agreementsFile);
    },
  });
  // Support payment submission route on seller if SDK continueProtocol invokes it after settled_verified.
  const origCmd = seller.routes[`POST /dacs/v1/sessions/commands`] ?? Object.entries(seller.routes).find(([k]) => k.endsWith('/commands'))?.[1];
  if (origCmd && sellerPaymentAnswer) {
    const cmdKey = Object.keys(seller.routes).find(k => k.endsWith('/commands'));
    seller.routes[cmdKey] = async req => {
      const parsed = JSON.parse(Buffer.from(req.body).toString('utf8'));
      if (parsed?.body?.route === DACS_SELLER_HTTP_PATHS.payments) return sellerPaymentAnswer(req, parsed);
      return origCmd(req);
    };
  }
  doubles.sellers.set(SELLER_ORIGIN, seller);

  const never = name => () => { throw new Error(`this test signs nothing through ${name}`); };
  const effectBoundary = Object.fromEntries(['signerFor', 'holdFence', 'withOperation', 'signPass', 'dispatchPass', 'signAuthentication'].map(name => [name, never(name)]));
  const { network, chainIdentity, pinVersion } = record, rpcUrl = ENDPOINT;
  const read = { ...TP1_DELIVERY_SOURCE_OPTIONS, expected: { network, chainIdentity, pinVersion, endpoint: ENDPOINT, transportAuthority: TRANSPORT_AUTHORITY }, transportOwner: transport, journal: durableJournal, boundary: effectBoundary, fetchImpl: node.fetch, now: clock.now };
  const sourceCapability = keyless ? (await createKeylessPurchaseSource({ admission: { binding, currentLocal }, owner: transport,
    journal: durableJournal, stopped: guards.effectsStopped, feeCeilingOs })).sourceCapability : createDevnetAgreementTransport(read);
  const evidenceSource = createDevnetSettlementTransport({ ...read, settlementPublication: { policy: DEVNET_SETTLEMENT_POLICY, artifactKind: 'SettlementEvidence', phase: 'pay-dem', railId: 'demos-native:DEM', phaseIndex: 2, authority: AUTHORITY } });
  const nativePaymentEvidence = createNativePaymentEvidenceConsumer({ rpcUrl, sourceCapability: evidenceSource, fetchImpl: node.fetch, now: clock.now });
  const buyerAccess = { assertWallet(wallet) { if (wallet !== address) throw new OperationError('buyer_access_closed', 'another wallet'); } };
  const sellerTransport = createSourceDemoSellerTransport({
    authority: AUTHORITY, binding,
    sessionPolicyFor: ({ terms }) => {
      const a = Date.parse(terms.approvalExpiresAt);
      return { expiresAt: capDelegationToDeadline && deadlineSecAfterCommit !== undefined ? Math.min(a, clock.now() + deadlineSecAfterCommit * 1000) : a };
    },
    endpointProofFor: never('an endpoint proof'), effectBoundary,
    delegatedCommandsFor: () => ({
      endpoint: SELLER_ORIGIN,
      approval: {
        readBeginState: () => ({ current: true }),
        read(id) {
          const operation = readers.operation(id), { payload, signature } = operation.state.protocol.sessionDelegation, signedDelegation = { payload, signature };
          return {
            current: true, purchaseId: id, buyer: payload.buyer, binding, signedDelegation, rev: sha256Hex(canonicalize(signedDelegation)),
            originalDeadline: Date.parse(operation.terms.approvalExpiresAt), currentDeadline: Date.parse(operation.expiresAt),
            approvedAt: null, approvedAmountOs: null, terminal: false, withdrawn: false,
          };
        },
      },
    }),
  });

  const journal = createPurchaseJournal({ keystorePath }), keystoreRealPath = realpathSync(keystorePath);
  await journal.open();
  opened = await journal.withLock(owner => openPurchaseStore({ owner, journal, keystoreRealPath, clock }));
  const findNative = hash => node.included.find(({ signed }) => signed?.hash === hash && signed?.content?.type === 'native');
  const observeNative = async (hash, { updateSource = false } = {}) => {
    const block = findNative(hash);
    if (!block) return { status: 'not-found', txHash: hash };
    const { signed: { content }, number, timestamp } = block;
    if (updateSource) {
      const issued = await durableJournal.get(`devnet/native-transfer/${hash}`);
      if (issued?.signedTransaction?.content?.type === 'native' && issued.stage !== 'observed') {
        await sourceCapability.binding({ phase: 'readback', address: content.from, hash });
      }
    }
    return withTransaction({ status: 'included', execution: 'executed', nonce: content.nonce, sourceDisposition: 'included',
      txHash: hash, payer: content.from, payee: content.to, amountOs: String(content.amount), blockNumber: number, includedAt: timestamp * 1000 },
    bodyNative(hash));
  };
  const bodyNative = hash => {
    const block = findNative(hash);
    return block ? { ...block.signed, status: 'confirmed', blockNumber: block.number } : null;
  };
  const chain = {
    network, pinnedIdentity: chainIdentity, evidenceMode: 'public-chain-read', rpcOrigin: new URL(ENDPOINT).origin,
    networkIdentity: async () => ({ identity: chainIdentity, mode: 'public-chain-read' }),
    getAddressBalance: async () => 10n ** 20n,
    getAddressNonce: async () => node.nonce,
    getTransactionFees: async () => (1n + BigInt(node.networkFee) + BigInt(node.rpcFee)) * DEM,
    observeTransfer: async hash => observeNative(hash, { updateSource: true }),
    observePurchaseTransfer: async hash => observeNative(hash, { updateSource: true }),
    observePassiveTransfer: async hash => observeNative(hash),
    getTransaction: async hash => bodyNative(hash),
    findTransferAtNonce: async () => null,
  };
  const bridgeWallets = [];
  const bridgeWalletFactory = input => {
    const view = rig.bridgeWallet(input), counted = traced('bridgeWallet', view);
    bridgeWallets.push({ input, view });
    return counted;
  };
  const anchorPermit = traced('anchorPermit', adapter.createAnchorPermitPort({
    feeCeilingOs, bridgeWalletFactory,
    getPublicAccount: () => rig.live().wallet.getPublicAccount(),
    getWriteProfile: () => rig.live().wallet.getWriteProfile(),
  }));
  const bridgeFor = () => createPurchaseWalletBridge({
    walletFactory: () => ({ rpcUrl, network, journal: durableJournal, sourceCapability, requestWallet: anchorPermit.requestWallet, obtainPaidWritePermit: anchorPermit.obtainPaidWritePermit }),
  });

  let rawService = null, rawReconciliation = null;
  doubles.change = (name, made) => {
    if (name === 'createPurchaseService') { rawService = made; return traced('service', serviceMethods ? { ...made, ...serviceMethods } : made); }
    return made;
  };
  const built = buildPurchaseService({
    walletClose: keyless,
    db: opened.db, store: opened.store, coordinates: opened.coordinates, admission: { binding, currentLocal }, wallet: address, origin: BUYER_ORIGIN,
    stopped: () => stopReason !== null, chain, verifier, service: Object.freeze({ kind: 'fixed-text' }),
    config: { publicOrigin: BUYER_ORIGIN, demAmountEncoding: 'os-string', purchaseLimits: { maxUnpaidPerAccount: 50, maxUnpaidPerWallet: 50, maxStartsPerHour: 50 } },
    dacsProtocol: {
      walletAgreement: { sourceCapability, network, rpcUrl, journal: durableJournal, bridgeFor, readAgreementDelivery: request => rawReconciliation?.readAgreementDelivery(request) ?? { complete: false } },
      nativeAgreementPayment: sourceCapability, nativePaymentEvidence,
      nativeSellerCommitment: createDevnetNativeCommitmentCapability({ authority: AUTHORITY, binding }),
      demDeliveryContext: createDemDeliveryContextRouteCaller({ authority: AUTHORITY, binding }), sellerTransport,
    },
    buyerAccess, clock, feeCeilingOs,
    receiptFeeCeilings: receiptFeeCeilings ?? { payFeeCeilingOs: feeCeilingOs, anchorFeeCeilingOs: feeCeilingOs },
    buyerMandateCapOs: mandateCapOs ?? String(PRICE_OS + 2n * BigInt(feeCeilingOs)),
  });
  ({ readers } = built);
  const { service, protocol } = built;
  const ops = createPurchaseOperations({ db: opened.db, store: opened.store, handoffSecret: 'test handle '.repeat(6), handoffTtlMs: PURCHASE_HANDOFF_TTL_MS, now: clock.now });

  const budgetDir = keystorePath + '.purchase-budget', limitDir = join(dir, 'state');
  for (const folder of [budgetDir, limitDir]) { mkdirSync(folder, { recursive: true, mode: 0o700 }); chmodSync(folder, 0o700); }
  const ledger = new SpendLedger(budgetDir, 10_000n * DEM, day, limitDir);
  if (limitOs !== null) new SpendLedger(limitDir, 10_000n * DEM, day).setUserLimit(limitOs);

  const laneKey = nativeWalletLaneKey(record, address);
  const ending = readbackEnding?.(readers.walletEnding, { db: opened.db, coordinates: opened.coordinates, ops,
    accountId: built.accountId, wallet: address, source: sourceCapability, stopped: guards.effectsStopped }) ?? readers.walletEnding;
  const reconcilePorts = {
    walletEnding: keyless ? traced('walletEnding', ending) : ending,
    operation: id => readers.operation(id),
    history: id => readers.history(id),
    paymentCoordinates: id => opened.coordinates.get(id),
    withEffectHistory: (id, stage, work) => withCheckedOperationHistory({ journal: durableJournal, lane: laneKey, operationId: id }, work),
    // Payment cases keep the order read outstanding. The client checks both stages against the scripted node.
    async passiveVerification(id, stage) {
      const previous = node.onCall;
      if (stage === 'anchor' && !confirmOrderRead) node.onCall = async call => {
        await previous?.(call);
        throw new TypeError('order read unavailable');
      };
      try { return await verifyDealPassive({ service: rawService ?? service, accountId: built.accountId, operationId: id, stage }); }
      finally { node.onCall = previous; }
    },
  };
  // The reconciliation has the same journal. What it saves of the approvals itself is traced as `readJournal.updateApprovals`.
  const readJournal = Object.freeze({ ...journal, ...traced('readJournal', { updateApprovals: journal.updateApprovals, ...(keyless && { updateUnderOwner: journal.updateUnderOwner }) }) });
  const settlementEvidence = createSettlementEvidence({ readers: reconcilePorts, journal: readJournal, ledger });
  const savedPurchases = traced('savedPurchases', opened.savedPurchases);
  const lane = traced('lane', createReservationLane({
    ledger, journal: keyless ? traced('laneJournal', journal) : journal, clock: day, stopCheck: () => stopReason !== null,
    purchaseStore: savedPurchases,
    isVerifiedEvidence: settlementEvidence.isVerifiedEvidence,
    currentHistorySeq: settlementEvidence.currentHistorySeq,
    readUnsentStart(owner, purchaseId) {
      const first = journal.approvalView(owner).approvals[purchaseId]?.[1];
      return { operation: readers.operation(purchaseId), history: readers.history(purchaseId), approval1: { purchaseId, operationId: purchaseId, closed: first?.closed === true, revision: first?.closedRevision } };
    },
  }));
  const walletIdentity = { ...record, address };
  rawReconciliation = createReconciliation({
    journal: readJournal, ledger, lane, readers: reconcilePorts, settlementEvidence, accountId: built.accountId, tokenOf: readers.token, paymentReads, clock,
    // The read of a sent payment is counted as a call of the service. The other calls of a release are not.
    service: Object.freeze({ ...rawService ?? service, protocolRecheck: request => service.protocolRecheck(request) }),
    walletRecords: createWalletRecords({ durableJournal, walletIdentity }), keyCalls: createKeyCalls({ durableJournal, walletIdentity }), stopped: () => stopReason !== null,
  });
  await journal.withLock(owner => rawReconciliation.run(owner));
  const reconciliation = traced('reconciliation', {
    endWallet: (...args) => rawReconciliation.endWallet(...args),
    run: (...args) => rawReconciliation.run(...args),
    recheckPayments: (...args) => rawReconciliation.recheckPayments(...args),
    heldStep: (...args) => rawReconciliation.heldStep(...args),
    release: (...args) => rawReconciliation.release(...args),
    requireReconciled(id) {
      try { return rawReconciliation.requireReconciled(id); } catch (error) {
        if (allowAnchorHold && error?.code === 'purchase_reconciliation_incomplete' && error?.step === 'anchor-readback-unavailable') return undefined;
        throw error;
      }
    },
  });

  const allowed = { payee: SELLER.address };
  const assertPayeeAllowed = payee => { if (payee !== allowed.payee) throw new OperationError('purchase_payee_not_allowed', 'the address is not on the list'); };
  const rawGuard = createApprovalGuard({
    journal, lane, guards, admission: createAdmission({ binding, currentLocal, clock, guards }),
    clock, monotonic: elapsed, uptime, binding, currentLocal, isSimulated: () => false,
    readOperation: id => readers.operation(id), consumeApprovedSelection, assertPayeeAllowed,
    walletRows: createWalletRows({ durableJournal, walletIdentity }),
  });
  const guard = traced('guard', rawGuard);

  // Open wallet session with payment's own remaining fee ceiling on approval === 2 (P49c1aa.md:36).
  const openedSessionLimits = [];
  const openStepSession = async (lockOwner, step) => {
    const stepLimit = step.approval === 2 ? paymentFeeCeilingOs(readers.operation(step.purchaseId), feeCeilingOs) : feeCeilingOs;
    openedSessionLimits.push({ approval: step.approval, limitOs: stepLimit });
    const view = await rig.openStepSession(lockOwner, step);
    return {
      ...view,
      runStep: (work, opts) => view.runStep(work, opts ?? { feeCeilingOs: stepLimit }),
    };
  };
  const walletFor = async (...args) => traced('wallet', await createWalletFor({ lane, guard, openStepSession })(...args));
  const { walletFor: tracedWalletFor } = traced('adapter', { walletFor });

  const pages = [], links = [], real = createPageApproval({ now: clock.now });
  const visit = async (link, page) => {
    const html = await (await nativeFetch(link)).text();
    page.html = html;
    const action = await answer(page, world);
    if (action !== 'leave') page.reply = (await nativeFetch(`${link}/${action}`, { method: 'POST', headers: { origin: new URL(link).origin } })).status;
  };
  const page = traced('page', {
    async prepare(input) {
      const handle = await real.prepare(input), kind = kindOfCard(input.card);
      const shown = { kind, number: pages.filter(each => each.kind === kind).length + 1, card: input.card, expiresAt: input.expiresAt, handle };
      pages.push(shown);
      return { url: handle.url, decision: handle.decision, cancel: handle.cancel, activate() { handle.activate(); shown.visit = visit(links.at(-1), shown).catch(error => { shown.error = error; handle.cancel(); }); } };
    },
  });
  const terminal = createApprovalTerminal({ openSync: () => 9, writeSync(fd, text) { links.push(linkFromWrite(text)); return Buffer.byteLength(text); }, closeSync() {} });
  const rail = { authorityBasis: 'pa1-in-code' };
  const { getListing } = traced('host', { getListing: async request => ({ verified: true, purchasable: true, coordinates: request, contentHash: contentHash(listingOf(request.listingId)), railResolution: { disposition: 'verified', ...rail } }) });
  doubles.change = (name, made) => keyless && name === 'createPurchaseService' ? traced('service', made) : made;

  const tracedProtocol = traced('protocol', protocol);
  shareIssuanceReader(tracedProtocol, protocol);
  const options = {
    accountId: built.accountId, service, protocol: tracedProtocol, readers: traced('readers', readers),
    getListing, walletFor: tracedWalletFor, guard, lane, reconciliation, journal: traced('journal', journal),
    page, terminal, guards, verifier, mode: 'keystore', clock, assertPayeeAllowed, ledger, anchorPermit, savedPurchases, binding, purchasesOf: built.purchasesOf, openStarts: built.openStarts, isSellerAdmitted: async () => true,
  };
  Object.assign(options, ports(options));
  adapterClient.onRead = () => { events.push({ name: 'client.readAnchorReservedWriteId', args: [] }); };

  const beforeIdx = payDriverHook.drivers.length;
  const buyer = adapter.createBuyerAdapter(options);
  const payDriver = payDriverHook.drivers[beforeIdx];
  const payDriverPorts = payDriverHook.args[beforeIdx];

  const requestOf = (listingId = LISTING_ID, more = {}) => ({ listingId, version: 1, seller: SELLER.claim, ...more });
  const names = (...labels) => events.map(({ name }) => name).filter(name => !labels.length || labels.some(label => name === label || name.startsWith(label + '.')));
  async function close() {
    if (isClosed) return;
    isClosed = true;
    clearInterval(alive);
    rawGuard.close();
    opened.close();
    await sourceCapability.close();
    await evidenceSource.close();
    await rig.dispose();
  }
  t.after(async () => { await close(); if (!home) rmSync(dir, { recursive: true, force: true }); });

  const world = {
    home: dir, keystorePath, journalFile: `${keystorePath}.purchases.json`, ledgerFile: `${budgetDir}/spend-ledger.json`,
    clock, guards, node, rig, seller, listings, journal, ledger, lane, guard, rawGuard, service, rawService, protocol, readers, savedPurchases,
    reconciliation, settlementEvidence, ops, db: opened.db, address, binding, allowed, rail, pages, links, events, bridgeWallets,
    anchorPermit, options, buyer, payDriver, payDriverPorts, verifierState, openedSessionLimits,
    requestOf, names, close, durableJournal, laneKey, accountId: built.accountId,
    advance, stop: reason => { stopReason = reason; }, closePages: () => real.close(),
    on: (name, handler) => handler ? handlers.set(name, handler) : handlers.delete(name),
    count: name => events.filter(event => event.name === name).length,
    argsOf: name => events.filter(event => event.name === name).map(({ args }) => args),
    buy: (listingId, more) => settle(buyer.buy(requestOf(listingId, more))),
    newest: () => { const row = opened.db.prepare('SELECT id FROM operations ORDER BY rowid DESC LIMIT 1').get(); return row ? readers.operation(row.id) : null; },
    history: id => readers.history(id).map(({ type }) => type),
    async startAnchored(listingId = LISTING_ID, more = {}) {
      let seen = 0;
      const prev = handlers.get('reconciliation.requireReconciled');
      handlers.set('reconciliation.requireReconciled', (run, id) => {
        if (++seen === 2) throw new OperationError('start_only_cut', 'start_only_cut');
        return prev ? prev(run, id) : run();
      });
      let startRes;
      try { startRes = await world.buy(listingId, more); } finally {
        if (prev) handlers.set('reconciliation.requireReconciled', prev);
        else handlers.delete('reconciliation.requireReconciled');
      }
      const op = world.newest();
      return { startRes, id: op?.id ?? null, operation: op, priceOs: op ? BigInt(op.terms.price.amountOs) : null, deadlineAt: op ? Date.parse(op.expiresAt) : null };
    },
    pay: ({ id, priceOs, deadlineAt }) => settle(payDriver.pay({ purchaseId: id, operationId: id, priceOs, deadlineAt })),
    saved: id => journal.withLock(async owner => {
      const { reservations = [], entries, revision } = journal.liveView(), { active } = await journal.read(), { approvals, useIntents } = journal.approvalView(owner);
      const debits = ledger.keyedAll().filter(row => row.purchaseId === id);
      return {
        reservations: reservations.filter(row => row.purchaseId === id), debits,
        held: debits.filter(row => !row.released).map(({ stage }) => stage).sort(),
        approval1: approvals[id]?.[1] ?? null, approval2: approvals[id]?.[2] ?? null,
        slots: useIntents[id] ?? {}, entry: entries[id] ?? null, active, revision,
        record: await opened.savedPurchases.getPurchase(id, { owner }),
        chargedOs: await opened.savedPurchases.getCharge(id, { owner }),
      };
    }),
    effects: () => ({ ...rig.counts(), confirms: node.confirms, broadcasts: node.broadcasts, messages: events.filter(({ name }) => name === 'wallet.request').length, sellerRequests: seller.requests.length, pages: pages.length }),
  };
  return world;
}

/**
 * Run one real Start into a clean template folder and close it so subsequent Pay tests in the same file
 * can clone that exact on-disk state (journal, SQLite store, wallet journal, keystore, ledger, node blocks)
 * without repeating Start's scrypt and CREATE exchange on every arm.
 */
function chmodTree(root) {
  chmodSync(root, 0o700);
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (entry.isDirectory()) chmodTree(join(root, entry.name));
  }
}

export async function createAnchoredTemplate(_t, opts = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pay-tpl-')));
  chmodSync(dir, 0o700);
  process.on('exit', () => { try { rmSync(dir, { recursive: true, force: true }); } catch {} });
  const noopT = { after() {}, mock: { method(o, n, f) { o[n] = f; } } };
  const world = await createPayWorld(noopT, { ...opts, home: dir });
  let anchored;
  try {
    anchored = await world.startAnchored();
    if (anchored.startRes.code !== null || anchored.operation?.status !== 'awaiting_approval') {
      throw new Error(`template start failed: ${anchored.startRes.code} ${anchored.operation?.status}`);
    }
  } finally {
    await world.close();
  }
  return { dir, id: anchored.id, priceOs: anchored.priceOs, deadlineAt: anchored.deadlineAt, startAt: world.clock.now() };
}

/** Open an isolated Pay world cloned from a real Start template. */
export async function openFromTemplate(t, template, opts = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pay-clone-')));
  cpSync(template.dir, dir, { recursive: true, filter: src => !/(?:^|\/)holders(?:\/|$)|(\.lock|lease|\.wal|\.shm)$/i.test(src) });
  chmodTree(dir);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const world = await createPayWorld(t, { startAt: template.startAt, allowAnchorHold: true, ...opts, home: dir });
  const anchored = { id: template.id, operation: world.readers.operation(template.id), priceOs: template.priceOs, deadlineAt: template.deadlineAt };
  return { world, anchored };
}
