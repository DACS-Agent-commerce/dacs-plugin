// One buyer that really starts purchases, for tests: the installed client, wallet and bridge, the real store, journal, ledger, lane, guard and
// page, a seller that signs its own answers, and a scripted node. The person, the seller and the node are the stand-ins. Nothing leaves this
// process but loopback pages. A second world over the same `home` is a restart, or a second process of the same wallet.
import { linkFromWrite } from './approval-link.mjs';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { doubles, loadShareIssuanceReader } from './purchase-doubles.mjs';
import { adapterClient } from './start-client.mjs';

// The hooks above and below must be in place before anything loads the client or the activation.
process.env.NODE_ENV = 'test';
process.env.DACS_TEST_ACTIVATION_FIXTURE = 'testnet-tp1';
await import('./activation-hook.mjs');
const shareIssuanceReader = await loadShareIssuanceReader();
const { createDemDeliveryContextRouteCaller, createDevnetNativeCommitmentCapability, createNativePaymentEvidenceConsumer, createPurchaseOperations, createSourceDemoSellerTransport, OperationError,
  PAID_WRITE_FEE_CEILING_OS } = await import('@kynesyslabs/dacs-client');
const { createPurchaseWalletBridge } = await import('@kynesyslabs/dacs-client/purchase/wallet-bridge');
const { demosNetworkBindingId } = await import('@kynesyslabs/dacs-client/node-wallet');
const { TP1_DELIVERY_SOURCE_OPTIONS } = await import('@kynesyslabs/dacs-client/wallet/devnet-delivery-transport');
const { createDevnetAgreementTransport, createDevnetSettlementTransport, DEVNET_SETTLEMENT_POLICY } = await import(new URL('./wallet/devnet-native-transport.mjs', import.meta.resolve('@kynesyslabs/dacs-client')).href);
const { canonicalize, contentHash, fixedPriceAgreementLogicalAddress, sha256Hex } = await import('@kynesyslabs/dacs');
const { assertTp1Binding, TP1_APPROVED_IDENTITY_RECORD: record } = await import('@kynesyslabs/dacs/wire');
const { SpendLedger } = await import('../../dist/spend.js');
const { createApprovalGuard } = await import('../../src/approval-guard.mjs');
const { createApprovalTerminal } = await import('../../src/approval-terminal.mjs');
const adapter = await import('../../src/buyer-adapter.mjs');
const { createPurchaseJournal, recordWalletJournalIdentity } = await import('../../src/journal.mjs');
const { consumeApprovedSelection, createPageApproval } = await import('../../src/page.mjs');
const { buildPurchaseService, openPurchaseStore, PURCHASE_HANDOFF_TTL_MS } = await import('../../src/purchase-store.mjs');
const { createReconciliation, createSettlementEvidence } = await import('../../src/reconcile.mjs');
const { createKeyCalls, createWalletRecords } = await import('../../src/wallet-journal.mjs');
const { createReservationLane } = await import('../../src/reservation-lane.mjs');
const { createWalletFor } = await import('../../src/wallet-for.mjs');
const { nativeWalletLaneKey, withCheckedOperationHistory } = await import('@kynesyslabs/dacs-client/wallet/effect-history');
const { party } = await import('../buyer/purchase-world.mjs');
const { createListingVerifierDouble } = await import('./listing-verifier.mjs');
const { createStartSeller, signedListing } = await import('./start-seller.mjs');
const { createStepSessionRig, ENDPOINT, TRANSPORT_AUTHORITY } = await import('./step-session.mjs');

/** 12:00 UTC, so that no expiry of a test crosses a day. */
export const START = 1_793_102_400_000;
export const HOUR = 3_600_000, DEM = 1_000_000_000n, PRICE_OS = 2_500_000_000n, CEILING_OS = PAID_WRITE_FEE_CEILING_OS;
export const LISTING_ID = 'fixture-report', SELLER = party('start seller');
const SELLER_ORIGIN = 'https://seller.example.com', BUYER_ORIGIN = 'https://buyer.example.invalid', AUTHORITY = 'TEST-RUN-startworld0', FIRST_BLOCK = 10;
const nativeFetch = globalThis.fetch, accepted = response => ({ result: 200, response, require_reply: false, extra: '' });
/** What a call answered, as plain data: `{code: null, value}` or `{code, message, cause}`. */
export const settle = promise => Promise.resolve(promise).then(value => ({ code: null, value }), error => ({ code: error?.code ?? error?.name, message: error?.message, cause: error?.cause?.code, error }));

/** The transaction inside a broadcast request. */
const broadcastOf = data => data?.response?.data?.transaction ?? data;
/**
 * Let the node include each broadcast CREATE in a block of its own and answer the reads for its transaction, block, program and nonce.
 * `node.changeRead(name, answer)` may return another answer. That takes 2.5 seconds of the world's time. The third changed status of a
 * transaction gets lost on its way: the client polls a send for two minutes of real time, and a lost read ends that. Later reads are answered.
 */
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
  const programOf = ({ signed: { hash, content } }) => {
    const { data, metadata, programName, storageAddress } = content.data[1];
    return { success: true, storageAddress, programName, owner: content.from, data, metadata, createdByTx: hash, interactionTxs: [hash] };
  };
  const reads = {
    getTransactionStatus({ hash }) { const found = blocks.find(({ signed }) => signed.hash === hash); return found ? { state: 'included', blockNumber: found.number } : { state: 'unknown' }; },
    getTxByHash({ hash }) { const found = blocks.find(({ signed }) => signed.hash === hash); return found ? { ...found.signed, blockNumber: found.number, status: 'confirmed' } : null; },
    searchStoragePrograms: ({ query }) => blocks.map(programOf).filter(({ programName }) => programName === query).map(({ storageAddress, programName }) => ({ storageAddress, programName })),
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
      const program = blocks.map(programOf).find(({ storageAddress }) => call.path.endsWith('/' + storageAddress)) ?? { success: false };
      return shown('program', program);
    }
    if (call.method !== 'nodeCall') return undefined;
    if (Object.hasOwn(reads, call.message)) return accepted(shown(call.message, reads[call.message](call.data)));
    const block = call.message === 'getBlockByNumber' && blocks.find(({ number }) => number === call.data.blockNumber);
    return block ? accepted({ number: block.number, status: 'confirmed', hash: sha256Hex('block-' + block.number), content: { timestamp: block.timestamp, ordered_transactions: [block.signed.hash] },
      validation_data: { chainIdentity: block.signed.content.chainIdentity } }) : undefined;
  };
}

/** The approved network record, made fresh at every read as the plugin's own admission does. */
function createAdmission({ binding, currentLocal, clock, guards }) {
  const issued = new WeakSet(), demand = (condition, code) => { if (!condition) throw new OperationError(code, code); };
  async function bind() {
    demand(!guards.effectsStopped(), 'writes_stopped');
    await assertTp1Binding(binding, currentLocal());
    demand(!guards.effectsStopped(), 'writes_stopped');
    const { network, chainIdentity, pinVersion } = record, { endpoint, transportAuthority, connectionId } = currentLocal(), observedAt = clock.now();
    const saved = Object.freeze({ bindingVersion: 'dacs-demos-network-binding/v1', network, chainIdentity, pinVersion, endpoint, transportAuthority, connectionId,
      bindingId: demosNetworkBindingId({ network, chainIdentity, pinVersion, endpoint, transportAuthority }), observedAt, expiresAt: observedAt + 10_000 });
    issued.add(saved);
    return saved;
  }
  return { bind, fences: { async beforeSignature(saved) { demand(issued.has(saved) && clock.now() < saved.expiresAt, 'network_record_invalid'); return bind(); } } };
}

/**
 * Open the world. `answer(page, world)` is the person: it resolves 'approve', 'deny' or 'leave' for `{kind, number, card, expiresAt, handle, html}`,
 * where `kind` is 'start' or 'anchor'. `limitOs` is the user's daily limit. `ports(inputs)` returns inputs of the adapter to replace, and
 * `approvalReader(real)` another reader of the buyer's approval for the seller requests.
 * - events is `{name, args}` of every call of the readers, service, guard, lane, saved purchases, wallet, bridge wallet and page, in order.
 * - on(name, handler) runs `handler(run, ...args)` in place of the named call, where `run()` makes it. `on(name, null)` ends that. `hooks` are
 *   such handlers by name from the very start. `saves.updateApprovals` is each save of the approval records by the reconciliation.
 *   `history.signed` wraps the signed CREATE append when set at open. `plans.put` wraps each save in the wallet journal as `(key, record)`.
 * - rail is what the reader of the Listing answers about its rail.
 * - saved(purchaseId) reads back what is stored, and close() ends everything that a process would hold.
 */
export async function createStartWorld(t, { home, startAt = START, answer = () => 'approve', limitOs = 1000n * DEM, ports = () => ({}), approvalReader = real => real, realReconciliation = false, realHistoryPort = false, skipReconcileRun = false, historyPort, passivePort, hooks = {}, bindJournal = journal => journal } = {}) {
  const dir = home ?? realpathSync(mkdtempSync(join(tmpdir(), 'start-world-'))), began = performance.now(), listings = new Map();
  let offset = 0, stopReason = null, readers = null, isClosed = false;
  // Time moves ten times slower than real time, so that a slow disk cannot use up the ten seconds of a wallet pass.
  const elapsed = () => (performance.now() - began) / 10 + offset, clock = { now: () => Math.floor(startAt + elapsed()) }, day = () => new Date(clock.now());
  const guards = { effectsStopped: () => stopReason !== null, effectsStoppedReason: () => stopReason };
  t.mock.method(Date, 'now', clock.now);
  // A page alone does not keep a process alive, and a test may wait for nothing but its end.
  const alive = setInterval(() => {}, 1000);
  t.after(() => clearInterval(alive));

  const events = [], handlers = new Map(Object.entries(hooks));
  const traced = (label, target) => Object.freeze(Object.fromEntries(Object.entries(target).map(([name, member]) => [name, typeof member !== 'function' ? member : (...args) => {
    const event = `${label}.${name}`, run = (...given) => member.apply(target, given.length ? given : args), handler = handlers.get(event);
    events.push({ name: event, args });
    return handler ? handler(run, ...args) : run();
  }])));

  const byJob = jobId => { const row = opened?.db.prepare('SELECT id FROM operations WHERE job_id = ?').get(jobId); return row && readers ? readers.operation(row.id) : null; };
  let opened = null, ending = null;
  const rig = createStepSessionRig(t, { clock, guards, home: dir, seller: SELLER.claim, isRegistered: claim => claim === SELLER.claim, findPurchase: byJob }), { node } = (await rig.prepare()).opening;
  const { expectedAddress: address, binding, currentLocal, keystorePath, opening: { owner: transport, durableJournal } } = await rig.prepare();
  const advance = ms => { offset += ms; }, { put } = durableJournal;
  if (hooks['history.signed']) {
    const { appendUnderLock } = durableJournal;
    durableJournal.appendUnderLock = (lane, key, record) => {
      const append = () => appendUnderLock(lane, key, record);
      return record.kind === 'create' && record.state === 'signed' ? hooks['history.signed'](append, record) : append();
    };
  }
  durableJournal.put = (...args) => handlers.has('plans.put') ? handlers.get('plans.put')(() => put(...args), ...args) : put(...args);
  includeBroadcasts(node, clock, advance, join(dir, 'node.json'));
  t.mock.method(globalThis, 'fetch', (input, init) => new URL(input?.url ?? input).origin === new URL(ENDPOINT).origin ? node.fetch(input, init) : nativeFetch(input, init));

  const listingOf = listingId => {
    if (!listings.has(listingId)) listings.set(listingId, signedListing(SELLER, { listingId, origin: SELLER_ORIGIN, now: START }));
    return listings.get(listingId);
  };
  listingOf(LISTING_ID);
  const verifier = { verify: request => createListingVerifierDouble({ listing: listingOf(request.listingId), payee: SELLER.address }).verify(request) };
  const seller = createStartSeller({ party: SELLER, listings, binding, currentLocal, clock, origin: SELLER_ORIGIN,
    // The two chain readbacks of the Agreement and of the seller's commitment are doubled, as in the other purchase tests.
    committed(jobId, { hash, content }) {
      const { data, storageAddress, metadata } = content.data[1];
      const saved = { hash: metadata.contentHash, nativeAddress: storageAddress, createHash: hash, calls: {}, unread: false,
        commitment: { address: `dacs2:commitment:${jobId}`, contentHash: sha256Hex(`commitment ${data.jobId}`), signer: SELLER.claim, committedAt: new Date(clock.now()).toISOString(), anchored: { jobId, by: SELLER.claim } } };
      doubles.agreements.set(jobId, saved).set(fixedPriceAgreementLogicalAddress(jobId), saved);
    } });
  doubles.sellers.set(SELLER_ORIGIN, seller);

  // Two sources that only read: one declares what the open wallet declares, and one more reads the evidence of a payment.
  const never = name => () => { throw new Error(`this test signs nothing through ${name}`); };
  const effectBoundary = Object.fromEntries(['signerFor', 'holdFence', 'withOperation', 'signPass', 'dispatchPass', 'signAuthentication'].map(name => [name, never(name)]));
  const { network, chainIdentity, pinVersion } = record, rpcUrl = ENDPOINT, read = { ...TP1_DELIVERY_SOURCE_OPTIONS, expected: { network, chainIdentity, pinVersion, endpoint: ENDPOINT, transportAuthority: TRANSPORT_AUTHORITY },
    transportOwner: transport, journal: durableJournal, boundary: effectBoundary, fetchImpl: node.fetch, now: clock.now };
  const sourceCapability = createDevnetAgreementTransport(read), evidenceSource = createDevnetSettlementTransport({ ...read,
    settlementPublication: { policy: DEVNET_SETTLEMENT_POLICY, artifactKind: 'SettlementEvidence', phase: 'pay-dem', railId: 'demos-native:DEM', phaseIndex: 2, authority: AUTHORITY } });
  const nativePaymentEvidence = createNativePaymentEvidenceConsumer({ rpcUrl, sourceCapability: evidenceSource, fetchImpl: node.fetch, now: clock.now });
  const buyerAccess = { assertWallet(wallet) { if (wallet !== address) throw new OperationError('buyer_access_closed', 'another wallet'); } };
  const sellerTransport = createSourceDemoSellerTransport({ authority: AUTHORITY, binding, sessionPolicyFor: ({ terms }) => ({ expiresAt: Date.parse(terms.approvalExpiresAt) }), endpointProofFor: never('an endpoint proof'), effectBoundary,
    delegatedCommandsFor: () => ({ endpoint: SELLER_ORIGIN, approval: approvalReader({ readBeginState: () => ({ current: true }), read(id) {
      const operation = readers.operation(id), { payload, signature } = operation.state.protocol.sessionDelegation, signedDelegation = { payload, signature };
      return { current: true, purchaseId: id, buyer: payload.buyer, binding, signedDelegation, rev: sha256Hex(canonicalize(signedDelegation)), originalDeadline: Date.parse(operation.terms.approvalExpiresAt),
        currentDeadline: Date.parse(operation.expiresAt), approvedAt: null, approvedAmountOs: null, terminal: false, withdrawn: false };
    } }) }) });

  const journal = bindJournal(createPurchaseJournal({ keystorePath }), address), keystoreRealPath = realpathSync(keystorePath);
  await journal.open();
  await journal.withLock(owner => recordWalletJournalIdentity(journal, owner, durableJournal.journalId));
  opened = await journal.withLock(owner => openPurchaseStore({ owner, journal, keystoreRealPath, clock }));
  const chain = { network, pinnedIdentity: chainIdentity, networkIdentity: async () => ({ identity: chainIdentity, mode: 'public-chain-read' }), getAddressBalance: async () => 10n ** 20n,
    getAddressNonce: async () => node.nonce, getTransactionFees: async () => (1n + BigInt(node.networkFee) + BigInt(node.rpcFee)) * DEM };
  const bridges = [], bridgeWallets = [];
  const bridgeWalletFactory = input => {
    const view = rig.bridgeWallet(input), counted = traced('bridgeWallet', view);
    bridgeWallets.push({ input, view });
    return counted;
  };
  const anchorPermit = traced('anchorPermit', adapter.createAnchorPermitPort({ feeCeilingOs: CEILING_OS, bridgeWalletFactory, getPublicAccount: () => rig.live().wallet.getPublicAccount(),
    getWriteProfile: () => rig.live().wallet.getWriteProfile() }));
  const bridgeFor = () => {
    const bridge = createPurchaseWalletBridge({ walletFactory: () => ({ rpcUrl, network, journal: durableJournal, sourceCapability, requestWallet: anchorPermit.requestWallet,
      obtainPaidWritePermit: anchorPermit.obtainPaidWritePermit }) });
    bridges.push(bridge);
    return bridge;
  };
  // The store reads the network fee only for the very service that it built, so the recorded one takes its place there.
  doubles.change = (name, made) => name === 'createPurchaseService' ? traced('service', made) : made;
  const built = buildPurchaseService({ db: opened.db, store: opened.store, coordinates: opened.coordinates, admission: { binding, currentLocal }, wallet: address, origin: BUYER_ORIGIN, stopped: () => stopReason !== null,
    chain, verifier, service: Object.freeze({ kind: 'fixed-text' }), config: { publicOrigin: BUYER_ORIGIN, demAmountEncoding: 'os-string', purchaseLimits: { maxUnpaidPerAccount: 50, maxUnpaidPerWallet: 50, maxStartsPerHour: 50 } },
    dacsProtocol: { walletAgreement: { sourceCapability, network, rpcUrl, journal: durableJournal, bridgeFor, readAgreementDelivery: request => ending?.readAgreementDelivery?.(request) ?? { complete: false } }, nativeAgreementPayment: sourceCapability, nativePaymentEvidence,
      nativeSellerCommitment: createDevnetNativeCommitmentCapability({ authority: AUTHORITY, binding }), demDeliveryContext: createDemDeliveryContextRouteCaller({ authority: AUTHORITY, binding }), sellerTransport },
    buyerAccess, clock, feeCeilingOs: CEILING_OS, receiptFeeCeilings: { payFeeCeilingOs: CEILING_OS, anchorFeeCeilingOs: CEILING_OS }, buyerMandateCapOs: String(PRICE_OS + 2n * BigInt(CEILING_OS)) });
  ({ readers } = built);
  const ops = createPurchaseOperations({ db: opened.db, store: opened.store, handoffSecret: 'test handle '.repeat(6), handoffTtlMs: PURCHASE_HANDOFF_TTL_MS, now: clock.now });

  // The wallet's own ledger, next to the folder with the limit that the user set.
  const budgetDir = keystorePath + '.purchase-budget', limitDir = join(dir, 'state');
  for (const folder of [budgetDir, limitDir]) mkdirSync(folder, { recursive: true, mode: 0o700 });
  const ledger = new SpendLedger(budgetDir, 10_000n * DEM, day, limitDir);
  if (limitOs !== null) new SpendLedger(limitDir, 10_000n * DEM, day).setUserLimit(limitOs);
  // The lane reads the same evidence as the reconciliation, as the wallet of the plugin wires it.
  const laneKey = nativeWalletLaneKey(record, address);
  const saves = traced('saves', journal), evidenceReaders = {
    operation: id => readers.operation(id),
    history: id => readers.history(id),
    withEffectHistory: historyPort ?? (realHistoryPort
      ? (id, stage, work) => withCheckedOperationHistory({ journal: durableJournal, lane: laneKey, operationId: id }, work)
      : (id, stage, work) => work({ records: [], readChecked: async () => [] })),
    passiveVerification: passivePort ?? (async () => { throw new OperationError('unavailable', 'unavailable'); }),
  }, settlementEvidence = createSettlementEvidence({ readers: evidenceReaders, journal: saves, ledger });
  const lane = traced('lane', createReservationLane({ ledger, journal, clock: day, isVerifiedEvidence: settlementEvidence.isVerifiedEvidence, currentHistorySeq: settlementEvidence.currentHistorySeq,
    readUnsentStart(owner, purchaseId) {
      const first = journal.approvalView(owner).approvals[purchaseId]?.[1];
      return { operation: readers.operation(purchaseId), history: readers.history(purchaseId), approval1: { purchaseId, operationId: purchaseId, closed: first?.closed === true, revision: first?.closedRevision } };
    } }));
  const allowed = { payee: SELLER.address }, assertPayeeAllowed = payee => { if (payee !== allowed.payee) throw new OperationError('purchase_payee_not_allowed', 'the address is not on the list'); };
  const guard = traced('guard', createApprovalGuard({ journal, lane, guards, admission: createAdmission({ binding, currentLocal, clock, guards }), clock, monotonic: elapsed, uptime: () => 0, binding, currentLocal,
    isSimulated: () => false, readOperation: id => readers.operation(id), consumeApprovedSelection, assertPayeeAllowed }));
  const walletFor = async (...args) => traced('wallet', await createWalletFor({ lane, guard, openStepSession: rig.openStepSession })(...args));
  const { walletFor: tracedWalletFor } = traced('adapter', { walletFor });

  // The person opens a link once it is printed and its page is active.
  const pages = [], links = [], real = createPageApproval({ now: clock.now });
  const visit = async (link, page) => {
    const html = await (await nativeFetch(link)).text();
    page.html = html;
    const action = await answer(page, world);
    if (action !== 'leave') page.reply = (await nativeFetch(`${link}/${action}`, { method: 'POST', headers: { origin: new URL(link).origin } })).status;
  };
  const page = traced('page', { async prepare(input) {
    const handle = await real.prepare(input), kind = input.card.headline.startsWith('START') ? 'start' : 'anchor';
    const shown = { kind, number: pages.filter(each => each.kind === kind).length + 1, card: input.card, expiresAt: input.expiresAt, handle };
    pages.push(shown);
    return { url: handle.url, decision: handle.decision, cancel: handle.cancel, activate() { handle.activate(); shown.visit = visit(links.at(-1), shown).catch(error => { shown.error = error; handle.cancel(); }); } };
  } });
  const terminal = createApprovalTerminal({ openSync: () => 9, writeSync(fd, text) { links.push(linkFromWrite(text)); return Buffer.byteLength(text); }, closeSync() {} });

  const rail = { authorityBasis: 'pa1-in-code' }, { getListing } = traced('host', { getListing: async request => ({ verified: true, purchasable: true, coordinates: request, contentHash: contentHash(listingOf(request.listingId)), railResolution: { disposition: 'verified', ...rail } }) });
  doubles.change = (name, made) => made;
  const { service, protocol } = built, savedPurchases = traced('savedPurchases', opened.savedPurchases);
  // A fresh home needs the opening pass to distinguish this process’s claims from older ones.
  // Reopening an existing home remains opt-in for tests that stage a restart.
  const walletRecords = realHistoryPort ? createWalletRecords({ durableJournal, walletIdentity: { network, chainIdentity, address } }) : async () => [];
  const keyCalls = realHistoryPort ? createKeyCalls({ durableJournal, walletIdentity: { network, chainIdentity, address } }) : undefined;
  const reconciliation = ending = createReconciliation({ journal: saves, ledger, lane, readers: evidenceReaders, settlementEvidence, service, accountId: built.accountId, tokenOf: built.readers.token, walletRecords, keyCalls, clock, stopped: () => stopReason !== null });
  let openBuys = 0;
  // This world ends with the Start: in each `buy` of its buyer the step frame of the payment is cut off before it does anything.
  const cutPayEntry = id => {
    if (openBuys === 0) return;
    const op = readers.operation(id);
    if (op?.status === 'awaiting_approval' && op.state?.protocol?.sellerReceipt) throw new OperationError('start_only_cut', 'start_only_cut');
  };
  const gate = { ...reconciliation, requireReconciled(...given) { cutPayEntry(given[0]); return realReconciliation ? reconciliation.requireReconciled(...given) : undefined; }, ...(!realReconciliation && { heldStep: () => null }) };
  if ((home === undefined || realReconciliation) && !skipReconcileRun) await journal.withLock(owner => reconciliation.run(owner));
  const tracedProtocol = traced('protocol', protocol);
  shareIssuanceReader(tracedProtocol, protocol);
  const options = { accountId: built.accountId, service, protocol: tracedProtocol, readers: traced('readers', readers), getListing, walletFor: tracedWalletFor, guard, lane,
    reconciliation: traced('reconciliation', gate), journal: traced('journal', journal), page, terminal, guards, verifier, mode: 'keystore', clock, assertPayeeAllowed, ledger, anchorPermit, savedPurchases, binding, purchasesOf: built.purchasesOf, openStarts: built.openStarts, isSellerAdmitted: async () => true };
  Object.assign(options, ports(options));
  adapterClient.onRead = () => { events.push({ name: 'client.readAnchorReservedWriteId', args: [] }); };
  const requestOf = (listingId = LISTING_ID, more = {}) => ({ listingId, version: 1, seller: SELLER.claim, ...more });
  const names = (...labels) => events.map(({ name }) => name).filter(name => !labels.length || labels.some(label => name === label || name.startsWith(label + '.')));
  async function close() {
    if (isClosed) return;
    isClosed = true;
    clearInterval(alive);
    guard.close();
    opened.close();
    await sourceCapability.close();
    await evidenceSource.close();
    await rig.dispose();
  }
  t.after(async () => { await close(); if (!home) rmSync(dir, { recursive: true, force: true }); });

  const shipped = adapter.createBuyerAdapter(options);
  const buyer = Object.freeze({ ...shipped, buy(args) { openBuys++; return shipped.buy(args).finally(() => { openBuys--; }); } });
  const world = {
    home: dir, journalFile: `${keystorePath}.purchases.json`, clock, guards, node, rig, seller, listings, journal, ledger, lane, guard, service, protocol, reconciliation: gate, settlementEvidence, readers, savedPurchases, ops, db: opened.db, address, binding, allowed, rail, pages, links, events, bridges, bridgeWallets,
    anchorPermit, options, requestOf, names, close, durableJournal, walletLane: laneKey, accountId: built.accountId,
    observeBinding: () => sourceCapability.observeBinding(),
    buyer,
    advance, stop: reason => { stopReason = reason; }, closePages: () => real.close(),
    /** Change what is saved for the newest purchase, as another writer of the store would. */
    changeSaved(change) { const { id, status, state: { protocol } } = world.newest(); change(protocol); ops.transition(id, status, status, { state: { protocol } }); },
    on: (name, handler) => handler ? handlers.set(name, handler) : handlers.delete(name),
    count: name => events.filter(event => event.name === name).length,
    argsOf: name => events.filter(event => event.name === name).map(({ args }) => args),
    buy: (listingId, more) => settle(world.buyer.buy(requestOf(listingId, more))),
    /** The purchase that was saved last. */
    newest: () => { const row = opened.db.prepare('SELECT id FROM operations ORDER BY rowid DESC LIMIT 1').get(); return row ? readers.operation(row.id) : null; },
    history: id => readers.history(id).map(({ type }) => type),
    /** Read back what is stored for one purchase: both reservations, Approval 1, the slot of the CREATE, Pay's record and the charge. */
    saved: id => journal.withLock(async owner => {
      const { reservations = [], entries, revision } = journal.liveView(), { approvals, useIntents } = journal.approvalView(owner), debits = ledger.keyedAll().filter(row => row.purchaseId === id);
      return { reservations: reservations.filter(row => row.purchaseId === id), debits, held: debits.filter(row => !row.released).map(({ stage }) => stage).sort(), approval1: approvals[id]?.[1] ?? null, slots: useIntents[id] ?? {},
        writeState: useIntents[id]?.['1:anchor-create']?.writeState ?? null, entry: entries[id] ?? null, revision, record: await opened.savedPurchases.getPurchase(id, { owner }), chargedOs: await opened.savedPurchases.getCharge(id, { owner }) };
    }),
    /** What a refusal must leave alone: signatures and sends of a transaction, wallet messages, seller requests and pages. */
    effects: () => ({ ...rig.counts(), confirms: node.confirms, broadcasts: node.broadcasts, messages: events.filter(({ name }) => name === 'wallet.request').length, sellerRequests: seller.requests.length, pages: pages.length }),
  };
  return world;
}
