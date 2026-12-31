// The approval guard over the real journal, lane, stop checks, admission and installed wallet session.
// Only the node, the saved purchase and the page's selection check are stand-ins.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createPrivateKey, createPublicKey, sign as signBytes} from 'node:crypto';
import * as fs from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {inspect, isDeepStrictEqual} from 'node:util';
import {
  canonicalize, createFixedPriceAgreementSigningPlan, fixedPriceAgreementLogicalAddress, fixedPriceAgreementSignedBytes, sha256Hex,
} from '@kynesyslabs/dacs';
import {buildUnsignedIdentityBundle, PAID_WRITE_FEE_CEILING_OS, purchaseApprovalChallengeText} from '@kynesyslabs/dacs-client';
import {createNodeTransportOwner, createNodeWalletSession, keylessAgreementProfile, openKeystoreWalletSession} from '@kynesyslabs/dacs-client/node-wallet';
import {openDurableWalletJournal} from '@kynesyslabs/dacs-client/wallet/durable-journal';
import {
  sellerSessionDelegationSigningBytes, TESTNET_PROFILE_TP1, TP1_APPROVED_IDENTITY_RECORD, TP1_BASE_REVISION, TP1_PROFILE_ID, TP1_PROFILE_REVISION,
} from '@kynesyslabs/dacs/wire';
import {entropyToMnemonic} from '@scure/bip39';
import {wordlist} from '@scure/bip39/wordlists/english.js';
import {encryptMnemonic, writeKeystore} from '../../../dist/keystore.js';
import {SpendLedger} from '../../dist/spend.js';
import {buildStorageProgramCreatePayload} from '../../dist/storage_tx.js';
import {createTestnetAdmission} from '../../src/admission.mjs';
import {createApprovalGuard} from '../../src/approval-guard.mjs';
import {bindStdioTestnet, createGuards} from '../../src/guards.mjs';
import {createPurchaseJournal} from '../../src/journal.mjs';
import {createReservationLane} from '../../src/reservation-lane.mjs';
import {createFixtureNode, FIXTURE_ENDPOINT, readFixtureCounts, setFixture} from './fixture-node.mjs';
import {requireKeyCallProbe} from './key-call-probe.mjs';

export const MINUTE = 60_000;
/** The first instant of a UTC day, when an earlier reservation stops covering a write. */
export const MIDNIGHT = 1_793_145_600_000;
export const NOW = MIDNIGHT - 5 * MINUTE;
export const DEM = 1_000_000_000n;
export const START_KINDS = ['session-begin', 'delegation', 'identity-presentation', 'agreement-signature'];
export const MESSAGE_KINDS = [...START_KINDS, 'approval-proof'];
export const PAID_KINDS = ['anchor-create', 'payment'];
const claim = address => 'did:demos:agent:' + address.slice(2);
const copy = value => structuredClone(value);
const json = value => JSON.parse(JSON.stringify(value));
/** The public address of the wallet below. The wallet session refuses to open for any other. */
export const BUYER_ADDRESS = '0xc6daef40e1d433c82885c850e5cd8fe321654d8625eac544aa49ca767c2f23be';
// The seller signs the Agreement too, so the payee is the address of a key made from this fixed seed.
const sellerKey = createPrivateKey({format: 'der', type: 'pkcs8', key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.alloc(32, 5)])});
const PAYEE_ADDRESS = '0x' + createPublicKey(sellerKey).export({format: 'der', type: 'spki'}).subarray(-32).toString('hex');
const JOB_ID = '01K7FZ8Q9W3V5T2R1N0M8K6J4H';
const RAIL = 'demos-native:DEM';
const PASSPHRASE = 'fixture passphrase';
const {network, chainIdentity, pinVersion} = TP1_APPROVED_IDENTITY_RECORD;
const PROFILE = {id: TP1_PROFILE_ID, revision: TP1_PROFILE_REVISION, base: TP1_BASE_REVISION, chainIdentity, pinVersion};

let purchases = 0, openedWallets = 0;
/** Return a new purchase ID. */
export const newPurchaseId = () => 'pur_' + String(++purchases).padStart(16, '0');

/** Rebuild every saved message and hash of a purchase after its fields changed. */
export function rebuildSaved(operation) {
  const {protocol} = operation.state;
  const {sessionBegin: begin, identity, challenge, planned} = protocol;
  begin.proofPayload.scopeHash = sha256Hex(canonicalize(begin.scope));
  begin.buyerProofMessage = 'dacs-session-begin:v1:' + canonicalize(begin.proofPayload);
  protocol.identity = buildUnsignedIdentityBundle({
    address: operation.terms.buyer.wallet, presentedAt: identity.bundle.presentedAt, sessionNonce: challenge.sessionNonce,
  });
  planned.plan = json(createFixedPriceAgreementSigningPlan(planned.plan.draft));
  return operation;
}

/** The Agreement of a saved purchase after a signed CREATE that cost `costOs`: two amounts leave the wallet, and the rest is its fee. */
export function signedCreate(address, costOs) {
  const half = costOs / 3n, edit = amount => ({type: 'balance', operation: 'remove', account: address, amount: String(amount)});
  const content = {from: address, gcr_edits: [edit(half), edit(half)],
    transaction_fee: {network_fee: String(costOs - 2n * half), rpc_fee: '0', additional_fee: '0', rpc_address: null}};
  const hash = sha256Hex(JSON.stringify(content));
  return {signedProjection: {content, hash}, anchorReceipt: {transactionRef: {value: hash}}};
}

function savedPurchase(id, padding) {
  const buyer = claim(BUYER_ADDRESS), seller = claim(PAYEE_ADDRESS), expiresAt = NOW + 30 * MINUTE;
  const listingPin = {listingId: 'approved-identity', version: 1, contentHash: 'd'.repeat(64)};
  const price = {amount: '1', currency: 'DEM', amountOs: String(DEM)};
  const scope = {buyer, seller, jobId: JOB_ID, listingPin, contextScopeHash: 'c'.repeat(64), agreementHash: null, route: 'begin', expiresAt};
  const party = (role, primaryClaim) => ({role, primaryClaim, bundleHash: 'e'.repeat(64),
    vetRecordRef: {anchor: {kind: 'https', locator: 'https://example.invalid/vet' + 'x'.repeat(padding)}, contentHash: 'f'.repeat(64)}});
  const draft = {
    payeeBoundAgreementVersion: '1', derivedFromPattern: 'fixed-price', jobId: JOB_ID, listingRef: listingPin, generatedAt: NOW,
    parties: [party('buyer', buyer), party('seller', seller)],
    terms: {price: {amount: price.amount, currency: price.currency}, rail: {railId: RAIL, railVersion: 1}, deadline: NOW + 60 * MINUTE,
      deliverable: {deliverableType: 'storage-program', hash: 'd'.repeat(64)},
      payoutBindings: [{payeeAddress: PAYEE_ADDRESS, phaseIndex: 2, railId: RAIL}]},
  };
  const payload = {version: '1', kind: 'seller-session-delegation', buyer, sessionPublicKey: sha256Hex('session'), seller, listingPin,
    jobId: JOB_ID, notBefore: NOW - 1000, expiresAt, profile: PROFILE};
  return rebuildSaved(copy({
    id, kind: 'purchase', termsHash: sha256Hex(id),
    terms: {buyer: {wallet: BUYER_ADDRESS}, seller: {claim: seller, payee: PAYEE_ADDRESS}, listing: listingPin, price, rail: RAIL, protocol: {jobId: JOB_ID}},
    state: {protocol: {
      sessionBegin: {requestId: 'request', scope, proofPayload: {requestId: 'request', jobId: JOB_ID, buyer, seller, listingPin, expiresAt}},
      sessionDelegation: {payload}, challenge: {sessionNonce: 'a'.repeat(64), expiresAt: NOW + 20 * MINUTE},
      challengeScope: {source: 'fixture', wallet: BUYER_ADDRESS, jobId: JOB_ID, buyer, seller, listingPin, payee: PAYEE_ADDRESS, price, generatedAt: NOW},
      identity: {bundle: {presentedAt: NOW}}, planned: {plan: {draft}},
    }},
  }));
}

/** What the CREATE of a purchase cost here, unless a test says otherwise. */
export const CREATE_COST = 3n * DEM;
/**
 * Build one saved purchase with the two approvals a buyer would give for it. `padding` bytes make its Agreement larger. Its signed CREATE cost
 * exactly what leaves `feeCeilingOs` for the payment, and the CREATE itself has the limit `createCeilingOs`.
 */
export function makePurchase({id = newPurchaseId(), expiresAt = NOW + 10 * MINUTE, padding = 0,
  feeCeilingOs = String(BigInt(PAID_WRITE_FEE_CEILING_OS) - CREATE_COST), createCeilingOs = PAID_WRITE_FEE_CEILING_OS} = {}) {
  const operation = savedPurchase(id, padding), {terms, termsHash} = operation;
  operation.state.protocol.agreement = signedCreate(BUYER_ADDRESS, BigInt(PAID_WRITE_FEE_CEILING_OS) - BigInt(feeCeilingOs));
  const {claim: seller, payee} = terms.seller, buyer = claim(BUYER_ADDRESS), pin = terms.listing;
  const shared = {purchaseId: id, operationId: id, address: BUYER_ADDRESS, buyer, seller, jobId: JOB_ID, listingPin: pin, expiresAt};
  const parties = [{role: 'buyer', primaryClaim: buyer}, {role: 'seller', primaryClaim: seller}];
  const challenge = {
    origin: 'https://buyer.example.invalid', purpose: 'approve-purchase', address: BUYER_ADDRESS, nonce: 'fixture-nonce',
    issuedAt: new Date(NOW).toISOString(), expiresAt: new Date(NOW + 15 * MINUTE).toISOString(),
    binding: {operation: id, 'terms-hash': termsHash, seller, payee, listing: `${pin.listingId}@v${pin.version}`,
      'listing-hash': pin.contentHash, amount: `${terms.price.amount} DEM`, 'amount-os': terms.price.amountOs, account: 'fixture'},
  };
  return {
    id, operation, createCeilingOs,
    approval1: copy({...shared, agreement: {priceOs: terms.price.amountOs, payee, rail: RAIL, deadlineAt: NOW + 60 * MINUTE, parties}}),
    approval2: copy({...shared, priceOs: terms.price.amountOs, payee, challenge, feeCeilingOs}),
  };
}

function keystore(dir) {
  const keystorePath = join(dir, 'keys', 'wallet');
  if (fs.existsSync(keystorePath)) return keystorePath;
  fs.mkdirSync(join(dir, 'keys'));
  fs.mkdirSync(join(dir, 'state'));
  const phrase = entropyToMnemonic(new Uint8Array(32).fill(3), wordlist);
  writeKeystore(keystorePath, encryptMnemonic(phrase, PASSPHRASE, {N: 2 ** 14, address: BUYER_ADDRESS}));
  return keystorePath;
}

const participantAuthority = async ({local, sessionId, participants}) => ({
  local, sessionId, chainIdentity, provenance: 'fixture',
  participants: participants.map(name => ({claim: name, profile: PROFILE, modules: TESTNET_PROFILE_TP1.tuple})),
});

/** The wallet's signature of each signed Agreement, by plan. The same plan always gives the same signature. */
const buyerSignatures = new Map();
const NO_FEE = {network_fee: 0, rpc_fee: 0, additional_fee: 0, rpc_address: null};
const unsignedTransaction = content => ({content: {...content, nonce: 1, timestamp: NOW, transaction_fee: NO_FEE}, signature: null, hash: '', status: '', blockNumber: null});

/**
 * Open a wallet, its journals and a guard. The caller moves time with `now` (the calendar) and `elapsed` (the process's own counter,
 * which starts at zero, so the two are never close), changes the node with `node`, and injects faults with `onFence`, `onUpdate`,
 * `onView`, `onPhase`, `onEgress`, `localReader`, `allowed` and `fsImpl`; `reset` clears them.
 * Everything is closed and removed through `t.after`. A given `dir` is not removed, and one that an earlier process used is opened as that
 * process left it. Each process that shares a node then needs its own `run` number, because the node answers each signed request only once.
 */
export async function createWorld(t, {wallet = true, fsImpl = fs, ports = {}, dir: given, run = 0} = {}) {
  await createNodeWalletSession.prepareSdk();
  requireKeyCallProbe();
  const dir = given ?? fs.mkdtempSync(join(tmpdir(), 'signer-')), keystorePath = keystore(dir), stateDir = join(dir, 'state');
  const countsPath = process.env.SIGNER_COUNTS, kill = join(stateDir, 'KILL');
  const w = {grants: 0, decisions: 0, permits: 0, dir, keystorePath, operations: new Map(), journalFile: keystorePath + '.purchases.json',
    stop: () => fs.writeFileSync(kill, ''),
    node: settings => setFixture(countsPath, settings),
    reset() {
      fs.rmSync(kill, {force: true});
      w.node(null);
      Object.assign(w, {now: NOW, elapsed: 0, allowed: null, onFence: null, onUpdate: null, onView: null, onPhase: null, onEgress: null, localReader: null, isMarked: false});
    }};
  w.reset();
  const closers = given ? [] : [() => fs.rmSync(dir, {recursive: true, force: true})];
  t.after(async () => { for (const close of closers.reverse()) await close(); });

  const day = () => new Date(w.now);
  /** Every request that logged in to the node with a wallet signature, as it was sent. */
  w.logins = [];
  const fetchImpl = (input, init) => {
    const headers = Object.fromEntries(new Headers(init?.headers));
    // A plain read has an empty timestamp and no real signature.
    if (headers.timestamp) w.logins.push({stamp: `${headers.identity}:${headers.timestamp}`, headers, body: init.body});
    return globalThis.fetch(input, init);
  };
  w.owner = createNodeTransportOwner({endpoint: FIXTURE_ENDPOINT, transportAuthority: 'fixture-authority', fetchImpl});
  closers.push(() => w.owner.close());
  w.binding = await bindStdioTestnet({local: w.owner.currentLocal(), readAuthority: participantAuthority});
  const admission = createTestnetAdmission({rpcUrl: FIXTURE_ENDPOINT, fetchImpl: globalThis.fetch, now: () => w.now});
  const selections = new WeakMap();
  w.trace = [];

  /** Open the journal files again with a new lane and guard, as a new process would. */
  w.reopen = async () => {
    const journal = createPurchaseJournal({keystorePath, fsImpl});
    await journal.open();
    const observed = {...journal,
      approvalView(owner) {
        const section = journal.approvalView(owner);
        return w.onView ? w.onView(section) : section;
      },
      async updateApprovals(...args) {
        const result = await journal.updateApprovals(...args);
        await w.onUpdate?.(result);
        return result;
      },
      async updateUnderOwner(...args) {
        const result = await journal.updateUnderOwner(...args);
        await w.onUpdate?.(result);
        return result;
      }};
    const ledger = new SpendLedger(join(dir, 'budget'), 2000n * DEM, day);
    const lane = createReservationLane({ledger, journal, clock: day});
    const guard = createApprovalGuard({
      journal: observed, lane: {...lane, egressAllowed(scope) { w.onEgress?.(); return lane.egressAllowed(scope); }}, guards: createGuards({stateDir, keystorePath}), clock: {now: () => w.now}, monotonic: () => w.elapsed, uptime: () => w.uptime ?? 0,
      admission: {
        async bind() { w.trace.push('bind'); return admission.bind(); },
        fences: {async beforeSignature(saved) {
          w.trace.push('fence');
          const checked = await admission.fences.beforeSignature(saved);
          await w.onFence?.();
          return checked;
        }},
      },
      binding: w.binding, currentLocal: () => (w.localReader ?? w.owner.currentLocal)(), isSimulated: () => w.isMarked,
      readOperation: id => w.operations.get(id),
      consumeApprovedSelection(selection, approved) {
        const issued = selections.get(selection);
        selections.delete(selection);
        if (!isDeepStrictEqual(issued, json(approved))) throw Object.assign(new Error('approval_selection_invalid'), {code: 'approval_selection_invalid'});
      },
      assertPayeeAllowed(payee) {
        if (w.allowed && !w.allowed.has(payee)) throw Object.assign(new Error('purchase_payee_not_allowed'), {code: 'purchase_payee_not_allowed'});
      },
      ...ports,
    });
    Object.assign(w, {journal, ledger, lane, guard});
    return w;
  };
  await w.reopen();

  /** Issue the page's one-use selection for exactly this renewal. */
  w.select = ({purchaseId, operationId, payload, message, expiresAt}) => {
    const selection = Object.freeze({});
    selections.set(selection, json({payload, message, sessionPublicKey: payload.sessionPublicKey, purchaseId, operationId, expiresAt}));
    return selection;
  };
  w.approve = async request => {
    try {
      const granted = await w.guard.approve(request);
      w.grants++;
      return granted;
    } catch (error) {
      w.refusal = error;
      throw error;
    }
  };
  w.openWallet = async () => {
    // Every wallet here has the same key and the same fixed time, and the node answers each signed request only once.
    const ahead = 100 * run + 10 * ++openedWallets;
    const wallets = openDurableWalletJournal({path: join(dir, 'wallet.sqlite'), mode: fs.existsSync(join(dir, 'wallet.sqlite')) ? 'open' : 'create'});
    const session = await openKeystoreWalletSession({
      owner: w.owner, journal: wallets, keystorePath, passphrase: PASSPHRASE, expectedAddress: BUYER_ADDRESS, approve: w.approve,
      identityRecord: TP1_APPROVED_IDENTITY_RECORD, listings: {isRegistered: () => false}, purchases: {findByJobId: () => null},
      participantImplementations: {entriesFor: () => []}, stopped: () => false, feeCeilingOs: PAID_WRITE_FEE_CEILING_OS, clock: {now: () => w.now + ahead},
    });
    closers.push(async () => { await session.close(); wallets.close(); });
    return session;
  };
  if (wallet) w.session = await w.openWallet();

  w.add = purchase => { w.operations.set(purchase.id, purchase.operation); return purchase; };
  w.section = owner => w.journal.approvalView(owner);
  w.intents = (owner, purchase) => Object.keys(w.section(owner).useIntents[purchase.id] ?? {});
  /** What a refusal must leave alone: key calls, sends, grants, today's spending and the saved journal. */
  w.effects = () => ({...readFixtureCounts(countsPath), grants: w.grants, permits: w.permits, spent: w.ledger.spentToday(), journal: fs.readFileSync(w.journalFile, 'utf8')});
  w.artifacts = () => readFixtureCounts(countsPath).artifactSignatures;

  /** Prepare a purchase as Start and Pay would: record each approval, then reserve and bind the anchor. */
  w.prepare = async (owner, purchase, {approvals = [1, 2], reserve = true, bind = true} = {}) => {
    w.add(purchase);
    if (approvals.includes(1)) await w.guard.recordApproval1(owner, purchase.approval1);
    if (approvals.includes(2)) await w.guard.recordApproval2(owner, purchase.approval2);
    const {id} = purchase;
    if (reserve) await w.lane.reserveForPurchase(owner, {purchaseId: id, priceOs: DEM, storageReserveOs: 2n * DEM});
    if (reserve && bind) await w.lane.bindReservedWrite(owner, {purchaseId: id, operationId: id, stage: 'anchor', reservedWriteId: 'create-' + id});
  };
  /** Run `work` in a registered guard step. The step and the registration end on every exit. */
  w.step = async (owner, purchase, approval, work, {stages = [approval === 2 ? 'payment' : 'anchor'], deadlineAt = w.now + 10_000, ...rest} = {}) => {
    const handle = stages.length ? w.lane.registerStep(owner, {purchaseId: purchase.id, operationId: purchase.id, stages}) : null;
    try {
      const step = w.guard.beginStep(owner, {purchaseId: purchase.id, operationId: purchase.id, approval, deadlineAt,
        ...handle ? {stillCovers: handle.stillCovers} : {}, ...rest});
      try { return await work(handle); } finally { step.end(); }
    } finally { handle?.release(); }
  };
  /** Ask the wallet for one signature. A refused approval rejects with the guard's own error. */
  w.request = async message => {
    w.refusal = undefined;
    const answer = await w.session.wallet.request({method: 'sign', params: [message]});
    if (w.refusal) throw w.refusal;
    assert.equal(answer.success, true, JSON.stringify(answer));
    return answer.data.signature;
  };
  w.sign = async (owner, input) => {
    await w.guard.expect(owner, input);
    return w.request(input.walletRequest.message);
  };
  /** The request and material the driver would hand over for one message. */
  w.input = async (purchase, kind) => {
    const {protocol} = purchase.operation.state, {recordDigest, localDigest, authorityDigest, profile} = w.binding;
    const approval = kind === 'approval-proof' ? 2 : 1;
    const {identity, challenge, challengeScope, sessionBegin, sessionDelegation: {payload}, planned: {plan}} = protocol;
    const {challenge: challengeFields} = purchase.approval2;
    const [message, material] = await {
      'session-begin': () => [sessionBegin.buyerProofMessage, {proofPayload: sessionBegin.proofPayload}],
      delegation: async () => [await w.delegationMessage(payload), {payload, bindingDigests: {recordDigest, localDigest, authorityDigest, profile}}],
      'identity-presentation': () => [identity.message, {
        bundleSession: {address: BUYER_ADDRESS, presentedAt: identity.bundle.presentedAt, sessionNonce: identity.bundle.sessionNonce, ...identity},
        challenge: {...challenge, challengeScope},
      }],
      'agreement-signature': () => [Buffer.from(fixedPriceAgreementSignedBytes(plan)).toString('utf8'), {plan}],
      'approval-proof': () => [purchaseApprovalChallengeText(challengeFields), {challengeFields}],
    }[kind]();
    return copy({purchaseId: purchase.id, operationId: purchase.id, approval, kind,
      walletRequest: {method: 'sign', address: BUYER_ADDRESS, message}, material});
  };
  w.delegationMessage = async payload =>
    Buffer.from(await sellerSessionDelegationSigningBytes(payload, w.binding, w.owner.currentLocal())).toString('utf8');
  /** Prepare a purchase up to its paid write. A payment's stage is bound and its entry is written as Start leaves it. */
  w.preparePaid = async (owner, purchase, kind, {bind = true, entry = true, approvals} = {}) => {
    const {id, approval2: {payee, priceOs}, operation: {termsHash}} = purchase;
    await w.prepare(owner, purchase, {approvals});
    if (kind !== 'payment') return;
    if (bind) await w.bindPayment(owner, purchase);
    // The entry keeps the installed limit, as the reservation does. Only the approval and the write have the lower one.
    if (entry) await w.journal.updateUnderOwner(owner, document => {
      document.entries[id] = {payment: 'approved', agreementAnchor: 'done', termsHash, state: 'started', reservation: id, payee, amountOs: priceOs,
        feeCeilingOs: PAID_WRITE_FEE_CEILING_OS};
    });
  };
  w.bindPayment = (owner, {id}) =>
    w.lane.bindReservedWrite(owner, {purchaseId: id, operationId: id, stage: 'payment', reservedWriteId: `dem-transfer:${BUYER_ADDRESS}:1`});
  /** Settle one bound stage through a lane that takes any evidence. `change` replaces parts of the request. */
  w.settle = (owner, purchaseId, stage, change = {}) => createReservationLane({
    ledger: w.ledger, journal: w.journal, clock: day, isVerifiedEvidence: () => true, currentHistorySeq: () => 1,
  }).settleStage(owner, {purchaseId, stage, settlementId: `${purchaseId}:${stage}`, outcome: {kind: 'executed', feeOs: DEM}, historySeq: 1,
    expectedRevision: w.journal.liveView().revision, ...change});
  /** The Agreement with both parties' signatures. The wallet signs each plan once, through the guard. */
  w.agreement = async (owner, purchase) => {
    const {plan} = purchase.operation.state.protocol.planned, [buyer, seller] = plan.draft.parties.map(party => party.primaryClaim);
    if (!buyerSignatures.has(plan.planHash)) buyerSignatures.set(plan.planHash, await w.sign(owner, await w.input(purchase, 'agreement-signature')));
    const signature = (party, bytes) => ({party, algorithm: 'ed25519', value: bytes.toString('base64url')});
    return {...plan.draft, signatures: [signature(buyer, Buffer.from(buyerSignatures.get(plan.planHash), 'hex')),
      signature(seller, signBytes(null, fixedPriceAgreementSignedBytes(plan), sellerKey))]};
  };
  /** The unsigned wallet request and the material the driver would hand over for one paid write. */
  w.paidInput = async (owner, purchase, kind) => {
    const {id, approval1: {buyer, jobId}, approval2: {payee, priceOs, feeCeilingOs: paymentCeilingOs}, createCeilingOs} = purchase;
    const feeCeilingOs = kind === 'payment' ? paymentCeilingOs : createCeilingOs;
    const input = (approval, transaction, material) => json({purchaseId: id, approval, kind, operationId: id,
      originalRequest: {method: 'sendTransaction', params: [transaction]}, material: {...material, feeCeilingOs}});
    if (kind === 'payment') {
      const networkBinding = {network, chainIdentity, pinVersion, ...w.owner.currentLocal()};
      return input(2, unsignedTransaction({type: 'native', from: BUYER_ADDRESS, to: payee, amount: priceOs,
        data: ['native', {nativeOperation: 'send', args: [payee, priceOs]}]}), {transactionSummary: {from: BUYER_ADDRESS, to: payee, amountOs: priceOs, network, networkBinding}});
    }
    const {transportBinding: networkBinding} = keylessAgreementProfile({binding: w.binding, publicOrigin: 'https://wallet.example.invalid'});
    const data = await w.agreement(owner, purchase), logicalAddress = fixedPriceAgreementLogicalAddress(jobId);
    const hashes = {contentHash: purchase.operation.state.protocol.planned.plan.agreementHash, envelopeHash: sha256Hex(canonicalize(data))};
    const createPreimage = buildStorageProgramCreatePayload({deployer: BUYER_ADDRESS, logicalAddress, nonce: 1, data, networkBinding, ...hashes});
    const transaction = unsignedTransaction({type: 'storageProgram', from: BUYER_ADDRESS, to: createPreimage.storageAddress, amount: 0,
      data: ['storageProgram', createPreimage], network, chainIdentity});
    return input(1, {kind: 'devnet-agreement-storage-create', profile: 'devnet-agreement', network, owner: buyer, artifactKind: 'Agreement', jobId,
      logicalAddress, ...hashes, transaction}, {createPreimage});
  };
  /**
   * Ask the installed wallet for a preview under the write's own fee limit. `shown` is what the page shows and the guard records;
   * `prepared` stays with the wallet.
   */
  w.preview = async input => {
    const {content, prepared} = await w.session.wallet.preparePaidWrite(input.originalRequest, {feeCeilingOs: input.material.feeCeilingOs});
    w.trace.push('preview');
    return {prepared, shown: {...input, content}};
  };
  /** The buyer's decision on exactly this preview. */
  w.decide = ({shown}) => { w.decisions++; w.trace.push('decision'); return shown; };
  w.permit = async ({prepared, shown}) => {
    const permit = await w.session.wallet.authorizePaidWrite(prepared, shown.content);
    w.permits++;
    w.trace.push('permit');
    return permit;
  };
  w.record = async (owner, shown) => {
    const saved = await w.guard.recordPreparedWrite(owner, shown);
    w.trace.push('record');
    return saved;
  };
  w.refresh = async (owner, shown) => {
    const saved = await w.guard.refreshPreparedWrite(owner, shown);
    w.trace.push('refresh');
    return saved;
  };
  w.claim = async (owner, {purchaseId, approval, kind, operationId}) => {
    const saved = await w.guard.claimPreparedWrite(owner, {purchaseId, approval, kind, operationId});
    w.trace.push('claim');
    return saved;
  };
  /** Take one paid write through the driver's calls up to `last`: 'record', 'permit' or 'claim'. */
  w.runPaid = async (owner, input, last = 'claim') => {
    const view = await w.preview(input), shown = w.decide(view), saved = await w.record(owner, shown);
    if (last === 'record') return {view, shown, saved};
    const permit = await w.permit(view);
    return {view, shown, permit, saved: last === 'claim' ? await w.claim(owner, shown) : saved};
  };
  /** Send one permitted request in its own effect pass with this fee limit. `onPhase` runs before the guard's final check of each phase. */
  /** Send under the write's own fee limit. There is no default, because the wallet refuses every other limit like a changed write. */
  w.send = async (originalRequest, permit, feeCeilingOs) => {
    w.refusal = undefined;
    const fence = await w.owner.acquireConnectionFence();
    const finalCheck = input => {
      w.trace.push(input.phase);
      try { return w.guard.finalCheck(input); } catch (error) { w.refusal = error; throw error; }
    };
    // The wallet awaits this before the final check of the same phase, as it does in a step of the product.
    const startSending = async input => {
      try { await w.guard.startSending(input); } catch (error) { w.trace.push(input.phase); w.refusal = error; throw error; }
    };
    try {
      const pass = w.session.effectPass({fence, deadline: w.now + 10_000, refreshAuthority: async ({phase}) => { await w.onPhase?.(phase); },
        finalStop: startSending, synchronousChecks: [finalCheck], feeCeilingOs});
      return await w.session.runInEffectPass(pass, () => w.session.wallet.request(originalRequest, {paidApproval: permit}));
    } finally { await fence.release(); }
  };
  /** A renewal of the saved delegation with a new key, and its matching page selection. */
  w.renewal = async (purchase, change = {}, expiresAt = NOW + 25 * MINUTE) => {
    const payload = {...copy(purchase.operation.state.protocol.sessionDelegation.payload), sessionPublicKey: sha256Hex('renewed'), notBefore: NOW, ...change};
    // The builder refuses a malformed payload, so its text is written here for the guard to refuse by itself.
    const message = await w.delegationMessage(payload).catch(() => 'dacs-seller-http:v1:delegation:' + JSON.stringify(payload));
    const renewed = {purchaseId: purchase.id, operationId: purchase.id, payload, message, expiresAt};
    return {...renewed, approvedSelection: w.select(renewed)};
  };
  w.renewalInput = async (purchase, {payload, message}) => {
    const input = await w.input(purchase, 'delegation');
    return {...input, approval: 'R', material: {...input.material, payload}, walletRequest: {...input.walletRequest, message}};
  };
  return w;
}

/** What the journal says about a paid write right after its claim. An order record is `issued` only from its first request on. */
export const claimedAs = kind => kind === 'payment' ? 'issued' : 'claimed';
/** Prepare a purchase for one paid write, open its step and run `work` there with the unsigned request. */
export const paidStep = (w, kind, work, {purchase = makePurchase(), prepare, ...step} = {}) => w.journal.withLock(async owner => {
  await w.preparePaid(owner, purchase, kind, prepare);
  return w.step(owner, purchase, kind === 'payment' ? 2 : 1,
    async handle => work({w, owner, purchase, kind, handle, input: await w.paidInput(owner, purchase, kind)}), step);
});
/** Run `work` for the anchor CREATE of Start and for the payment of Pay, each in a new world. */
export async function everyPaid(t, work, options = () => ({})) {
  for (const kind of PAID_KINDS) {
    const {world, ...step} = options(kind);
    await paidStep(await createWorld(t, world), kind, work, step);
  }
}

/** The journal once a claimed write was sent. An order record became `issued` in one save of its own, and a payment with its claim. */
function journalOnceSent(text, {purchaseId, approval, kind}) {
  if (kind === 'payment') return text;
  const saved = JSON.parse(text), slot = saved.useIntents[purchaseId][approval + ':' + kind];
  assert.equal(slot.writeState, claimedAs(kind));
  slot.writeState = 'issued';
  return JSON.stringify({...saved, revision: saved.revision + 1});
}
/** Send one claimed write and require exactly one transaction signature and one send. */
export async function sendsOnce(w, {shown, permit}) {
  const {transactionSignatures, dispatches, rpcSignatures, ...start} = w.effects(), answer = await w.send(shown.originalRequest, permit, shown.material.feeCeilingOs);
  assert.equal(answer.success, true, JSON.stringify(answer));
  const {rpcSignatures: logins, ...end} = w.effects();
  assert.deepEqual(end, {...start, transactionSignatures: transactionSignatures + 1, dispatches: dispatches + 1, journal: journalOnceSent(start.journal, shown)});
  assert.ok(logins > rpcSignatures, 'the wallet logs in to the node with its own signatures');
}
/**
 * Send one claimed write, run `change` at the last authority check of `phase` and require the guard's refusal there. Nothing is sent, and
 * the key is not used again: a stop at `sign` leaves no transaction signature, and a later one only the signature made before it.
 */
export async function stopsAt(w, {shown, permit}, phase, code, change) {
  const start = w.effects();
  let atPhase;
  w.onPhase = async now => {
    if (now !== phase) return;
    await change();
    atPhase = w.effects();
  };
  const answer = await w.send(shown.originalRequest, permit, shown.material.feeCeilingOs);
  assert.equal(answer.success, false, JSON.stringify(answer));
  assert.equal(w.refusal?.code, code, w.refusal?.stack);
  assert.deepEqual(w.effects(), atPhase);
  const {transactionSignatures, dispatches, spent} = start;
  assert.deepEqual([atPhase.transactionSignatures, atPhase.dispatches, atPhase.spent],
    [transactionSignatures + (phase === 'sign' ? 0 : 1), dispatches, spent]);
}

/** Require one refusal that signs nothing, sends nothing, grants nothing and leaves spending and the journal alone. */
export async function refuses(w, code, action, {journal = true} = {}) {
  const before = w.effects();
  await assert.rejects(async () => action(), error => { assert.equal(error.code, code, error.stack); return true; });
  const after = w.effects();
  if (!journal) after.journal = before.journal;
  assert.deepEqual(after, before);
}

const helpers = new URL('../helpers/activation-hook.mjs', import.meta.url);
const lockfile = new URL('../../package-lock.json', import.meta.url);

/**
 * Start a fixture node with a folder of its own. `start(args, stdio)` starts one child of `file` with the activation hook and the key probe
 * loaded first, and `close()` stops the node and removes the folder.
 */
export async function startFixture(file, activation) {
  const dir = fs.mkdtempSync(join(tmpdir(), 'signer-rows-')), countsPath = join(dir, 'counts');
  const node = await createFixtureNode({identityRecord: TP1_APPROVED_IDENTITY_RECORD, countsPath});
  const probe = new URL('./key-call-probe.mjs', import.meta.url);
  const {integrity} = JSON.parse(fs.readFileSync(lockfile, 'utf8')).packages['node_modules/@kynesyslabs/demosdk'];
  for (const [name, value] of Object.entries({origin: node.origin, counts: countsPath, integrity})) probe.searchParams.set(name, value);
  return {dir, countsPath,
    start: (args, stdio) => spawn(process.execPath, ['--import', helpers.href, '--import', probe.href, fileURLToPath(file), ...args], {
      stdio, env: {PATH: process.env.PATH, TMPDIR: tmpdir(), NODE_ENV: 'test', DACS_TEST_ACTIVATION_FIXTURE: activation, SIGNER_COUNTS: countsPath},
    }),
    async close() {
      await node.close();
      fs.rmSync(dir, {recursive: true, force: true});
    }};
}
/** Start one child of `file` with the activation hook and the key probe loaded first. `run(index)` runs one of its rows. */
export async function startRows(file, activation) {
  const fixture = await startFixture(file, activation), child = fixture.start(['rows'], ['ignore', 'inherit', 'inherit', 'ipc']);
  const replies = [];
  const exited = new Promise(resolve => child.once('exit', status => resolve({error: `the row process ended with status ${status}`})));
  const next = () => new Promise(resolve => replies.push(resolve));
  child.on('message', message => replies.shift()?.(message));
  const loaded = await Promise.race([next(), exited]);
  assert.deepEqual(loaded, {kind: 'dacs-test-activation', shippedValue: 'testnet-tp1', activationValue: activation});
  return {
    async run(index) {
      const reply = next();
      child.send(index);
      const {error, message} = await Promise.race([reply, exited]);
      if (error) {
        const failure = new Error(message ?? error);
        if (message) failure.stack += '\n' + error;
        throw failure;
      }
    },
    async stop() {
      child.kill();
      await exited;
      await fixture.close();
    },
  };
}

/** In the child: run each row the parent asks for and answer with its failure, if any. */
export function serveRows(rows) {
  process.on('message', async index => {
    const cleanups = [];
    // Deep enough to show the last cause of a failed node read.
    const describe = failure => inspect(failure, {depth: 8});
    let error = null, message;
    try { await rows[index].run({after: cleanup => cleanups.push(cleanup)}); } catch (failure) {
      error = describe(failure);
      if (failure?.code === 'ERR_ASSERTION') message = failure.message;
    }
    for (const cleanup of cleanups.reverse()) try { await cleanup(); } catch (failure) { error ??= describe(failure); }
    process.send({error, message});
  });
}
