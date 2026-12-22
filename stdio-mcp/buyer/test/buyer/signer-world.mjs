// The approval guard over the real journal, lane, stop checks, admission and installed wallet session.
// Only the node, the saved purchase and the page's selection check are stand-ins.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import * as fs from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {inspect, isDeepStrictEqual} from 'node:util';
import {canonicalize, createFixedPriceAgreementSigningPlan, fixedPriceAgreementSignedBytes, sha256Hex} from '@kynesyslabs/dacs';
import {buildUnsignedIdentityBundle, PAID_WRITE_FEE_CEILING_OS, purchaseApprovalChallengeText} from '@kynesyslabs/dacs-client';
import {createNodeTransportOwner, createNodeWalletSession, openKeystoreWalletSession} from '@kynesyslabs/dacs-client/node-wallet';
import {openDurableWalletJournal} from '@kynesyslabs/dacs-client/wallet/durable-journal';
import {
  sellerSessionDelegationSigningBytes, TESTNET_PROFILE_TP1, TP1_APPROVED_IDENTITY_RECORD, TP1_BASE_REVISION, TP1_PROFILE_ID, TP1_PROFILE_REVISION,
} from '@kynesyslabs/dacs/wire';
import {entropyToMnemonic} from '@scure/bip39';
import {wordlist} from '@scure/bip39/wordlists/english.js';
import {encryptMnemonic, writeKeystore} from '../../../dist/keystore.js';
import {SpendLedger} from '../../../dist/spend.js';
import {createTestnetAdmission} from '../../src/admission.mjs';
import {createApprovalGuard} from '../../src/approval-guard.mjs';
import {bindStdioTestnet, createGuards} from '../../src/guards.mjs';
import {createPurchaseJournal} from '../../src/journal.mjs';
import {createReservationLane} from '../../src/reservation-lane.mjs';
import {createFixtureNode, FIXTURE_ENDPOINT, readFixtureCounts} from './fixture-node.mjs';
import {requireKeyCallProbe} from './key-call-probe.mjs';

export const MINUTE = 60_000;
/** The first instant of a UTC day, when an earlier reservation stops covering a write. */
export const MIDNIGHT = 1_793_145_600_000;
export const NOW = MIDNIGHT - 5 * MINUTE;
export const DEM = 1_000_000_000n;
export const START_KINDS = ['session-begin', 'delegation', 'identity-presentation', 'agreement-signature'];
export const MESSAGE_KINDS = [...START_KINDS, 'approval-proof'];
const claim = address => 'did:demos:agent:' + address.slice(2);
const copy = value => structuredClone(value);
const json = value => JSON.parse(JSON.stringify(value));
/** The public address of the wallet below. The wallet session refuses to open for any other. */
export const BUYER_ADDRESS = '0xc6daef40e1d433c82885c850e5cd8fe321654d8625eac544aa49ca767c2f23be';
const PAYEE_ADDRESS = '0x' + 'cd'.repeat(32);
const JOB_ID = '01K7FZ8Q9W3V5T2R1N0M8K6J4H';
const RAIL = 'demos-native:DEM';
const PASSPHRASE = 'fixture passphrase';
const {chainIdentity, pinVersion} = TP1_APPROVED_IDENTITY_RECORD;
const PROFILE = {id: TP1_PROFILE_ID, revision: TP1_PROFILE_REVISION, base: TP1_BASE_REVISION, chainIdentity, pinVersion};

let purchases = 0;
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

function savedPurchase(id) {
  const buyer = claim(BUYER_ADDRESS), seller = claim(PAYEE_ADDRESS), expiresAt = NOW + 30 * MINUTE;
  const listingPin = {listingId: 'approved-identity', version: 1, contentHash: 'd'.repeat(64)};
  const price = {amount: '1', currency: 'DEM', amountOs: String(DEM)};
  const scope = {buyer, seller, jobId: JOB_ID, listingPin, contextScopeHash: 'c'.repeat(64), agreementHash: null, route: 'begin', expiresAt};
  const party = (role, primaryClaim) => ({role, primaryClaim, bundleHash: 'e'.repeat(64),
    vetRecordRef: {anchor: {kind: 'https', locator: 'https://example.invalid/vet'}, contentHash: 'f'.repeat(64)}});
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
    id, termsHash: sha256Hex(id),
    terms: {buyer: {wallet: BUYER_ADDRESS}, seller: {claim: seller, payee: PAYEE_ADDRESS}, listing: listingPin, price, rail: RAIL, protocol: {jobId: JOB_ID}},
    state: {protocol: {
      sessionBegin: {requestId: 'request', scope, proofPayload: {requestId: 'request', jobId: JOB_ID, buyer, seller, listingPin, expiresAt}},
      sessionDelegation: {payload}, challenge: {sessionNonce: 'a'.repeat(64), expiresAt: NOW + 20 * MINUTE},
      challengeScope: {source: 'fixture', wallet: BUYER_ADDRESS, jobId: JOB_ID, buyer, seller, listingPin, payee: PAYEE_ADDRESS, price, generatedAt: NOW},
      identity: {bundle: {presentedAt: NOW}}, planned: {plan: {draft}},
    }},
  }));
}

/** Build one saved purchase with the two approvals a buyer would give for it. */
export function makePurchase({id = newPurchaseId(), expiresAt = NOW + 10 * MINUTE} = {}) {
  const operation = savedPurchase(id), {terms, termsHash} = operation;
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
    id, operation,
    approval1: copy({...shared, agreement: {priceOs: terms.price.amountOs, payee, rail: RAIL, deadlineAt: NOW + 60 * MINUTE, parties}}),
    approval2: copy({...shared, priceOs: terms.price.amountOs, payee, challenge, feeCeilingOs: PAID_WRITE_FEE_CEILING_OS}),
  };
}

function keystore(dir) {
  const keystorePath = join(dir, 'keys', 'wallet');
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

/**
 * Open a wallet, its journals and a guard. The caller moves time with `now` and `elapsed`, and injects faults with
 * `onFence`, `onUpdate`, `onView`, `localReader`, `allowed` and `fsImpl`; `reset` clears them.
 * Everything is closed and removed through `t.after`.
 */
export async function createWorld(t, {wallet = true, fsImpl = fs, ports = {}} = {}) {
  await createNodeWalletSession.prepareSdk();
  requireKeyCallProbe();
  const dir = fs.mkdtempSync(join(tmpdir(), 'signer-')), keystorePath = keystore(dir), stateDir = join(dir, 'state');
  const countsPath = process.env.SIGNER_COUNTS, kill = join(stateDir, 'KILL');
  const w = {grants: 0, dir, keystorePath, operations: new Map(), journalFile: keystorePath + '.purchases.json',
    stop: () => fs.writeFileSync(kill, ''),
    reset() {
      fs.rmSync(kill, {force: true});
      Object.assign(w, {now: NOW, elapsed: 0, allowed: null, onFence: null, onUpdate: null, onView: null, localReader: null});
    }};
  w.reset();
  const closers = [() => fs.rmSync(dir, {recursive: true, force: true})];
  t.after(async () => { for (const close of closers.reverse()) await close(); });

  const day = () => new Date(w.now);
  w.owner = createNodeTransportOwner({endpoint: FIXTURE_ENDPOINT, transportAuthority: 'fixture-authority', fetchImpl: globalThis.fetch});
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
      }};
    const ledger = new SpendLedger(join(dir, 'budget'), 2000n * DEM, day);
    const lane = createReservationLane({ledger, journal, clock: day});
    const guard = createApprovalGuard({
      journal: observed, lane, guards: createGuards({stateDir, keystorePath}), clock: {now: () => w.now}, monotonic: () => w.elapsed,
      admission: {
        async bind() { w.trace.push('bind'); return admission.bind(); },
        fences: {async beforeSignature(saved) {
          w.trace.push('fence');
          const checked = await admission.fences.beforeSignature(saved);
          await w.onFence?.();
          return checked;
        }},
      },
      binding: w.binding, currentLocal: () => (w.localReader ?? w.owner.currentLocal)(),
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
  w.select = ({purchaseId, operationId, payload, message}) => {
    const selection = Object.freeze({});
    selections.set(selection, json({payload, message, sessionPublicKey: payload.sessionPublicKey, purchaseId, operationId}));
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
    const wallets = openDurableWalletJournal({path: join(dir, 'wallet.sqlite'), mode: fs.existsSync(join(dir, 'wallet.sqlite')) ? 'open' : 'create'});
    const session = await openKeystoreWalletSession({
      owner: w.owner, journal: wallets, keystorePath, passphrase: PASSPHRASE, expectedAddress: BUYER_ADDRESS, approve: w.approve,
      identityRecord: TP1_APPROVED_IDENTITY_RECORD, listings: {isRegistered: () => false}, purchases: {findByJobId: () => null},
      participantImplementations: {entriesFor: () => []}, stopped: () => false, feeCeilingOs: PAID_WRITE_FEE_CEILING_OS, clock: {now: () => w.now},
    });
    closers.push(async () => { await session.close(); wallets.close(); });
    return session;
  };
  if (wallet) w.session = await w.openWallet();

  w.add = purchase => { w.operations.set(purchase.id, purchase.operation); return purchase; };
  w.section = owner => w.journal.approvalView(owner);
  w.intents = (owner, purchase) => Object.keys(w.section(owner).useIntents[purchase.id] ?? {});
  /** What a refusal must leave alone: key calls, sends, grants, today's spending and the saved journal. */
  w.effects = () => ({...readFixtureCounts(countsPath), grants: w.grants, spent: w.ledger.spentToday(), journal: fs.readFileSync(w.journalFile, 'utf8')});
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
  w.step = async (owner, purchase, approval, work, {stages = [approval === 2 ? 'payment' : 'anchor'], deadlineAt = w.elapsed + 10_000, ...rest} = {}) => {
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

/** Start one child of `file` with the activation hook and the key probe loaded first. `run(index)` runs one of its rows. */
export async function startRows(file, activation) {
  const dir = fs.mkdtempSync(join(tmpdir(), 'signer-rows-')), countsPath = join(dir, 'counts');
  const node = await createFixtureNode({identityRecord: TP1_APPROVED_IDENTITY_RECORD, countsPath});
  const probe = new URL('./key-call-probe.mjs', import.meta.url);
  const {integrity} = JSON.parse(fs.readFileSync(lockfile, 'utf8')).packages['node_modules/@kynesyslabs/demosdk'];
  for (const [name, value] of Object.entries({origin: node.origin, counts: countsPath, integrity})) probe.searchParams.set(name, value);
  const child = spawn(process.execPath, ['--import', helpers.href, '--import', probe.href, fileURLToPath(file), 'rows'], {
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    env: {PATH: process.env.PATH, TMPDIR: tmpdir(), NODE_ENV: 'test', DACS_TEST_ACTIVATION_FIXTURE: activation, SIGNER_COUNTS: countsPath},
  });
  const replies = [];
  const exited = new Promise(resolve => child.once('exit', status => resolve({error: `the row process ended with status ${status}`})));
  const next = () => new Promise(resolve => replies.push(resolve));
  child.on('message', message => replies.shift()?.(message));
  const loaded = await Promise.race([next(), exited]);
  assert.deepEqual(loaded, {kind: 'dacs-test-activation', heldConstant: 'held', activationValue: activation});
  return {
    async run(index) {
      const reply = next();
      child.send(index);
      const {error} = await Promise.race([reply, exited]);
      if (error) throw new Error(error);
    },
    async stop() {
      child.kill();
      await exited;
      await node.close();
      fs.rmSync(dir, {recursive: true, force: true});
    },
  };
}

/** In the child: run each row the parent asks for and answer with its failure, if any. */
export function serveRows(rows) {
  process.on('message', async index => {
    const cleanups = [];
    // Deep enough to show the last cause of a failed node read.
    const describe = failure => inspect(failure, {depth: 8});
    let error = null;
    try { await rows[index].run({after: cleanup => cleanups.push(cleanup)}); } catch (failure) { error = describe(failure); }
    for (const cleanup of cleanups.reverse()) try { await cleanup(); } catch (failure) { error ??= describe(failure); }
    process.send({error});
  });
}
