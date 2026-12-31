// Composed payment test world with real filesystem stop guards, separate state and keystore folders,
// real step session opener, node transport owner, wallet journal cuts, and event tracing.
import { linkFromWrite } from './approval-link.mjs';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync, StatementSync } from 'node:sqlite';
import { NODE_VERSION } from './node-version.mjs';
import { doubles, loadShareIssuanceReader, loadWithTransaction } from './purchase-doubles.mjs';

process.env.NODE_ENV = 'test';
process.env.DACS_TEST_ACTIVATION_FIXTURE = 'testnet-tp1';
await import('./pay-driver-hook.mjs');
await import('./activation-hook.mjs');

const {
  createDemDeliveryContextRouteCaller, createDevnetNativeCommitmentCapability, createNativePaymentEvidenceConsumer,
  createPurchaseOperations, createSourceDemoSellerTransport, OperationError, PAID_WRITE_FEE_CEILING_OS,
  verifyDealPassive,
} = await import('@kynesyslabs/dacs-client');
const withTransaction = await loadWithTransaction(), shareIssuanceReader = await loadShareIssuanceReader();
const { createPurchaseWalletBridge } = await import('@kynesyslabs/dacs-client/purchase/wallet-bridge');
const { composeNodeWalletSession, createNodeTransportOwner, demosNetworkBindingId } = await import('@kynesyslabs/dacs-client/node-wallet');
const { openDurableWalletJournal } = await import('@kynesyslabs/dacs-client/wallet/durable-journal');
const { TP1_DELIVERY_SOURCE_OPTIONS } = await import('@kynesyslabs/dacs-client/wallet/devnet-delivery-transport');
const { nativeWalletLaneKey, withCheckedOperationHistory } = await import('@kynesyslabs/dacs-client/wallet/effect-history');
const { createDevnetAgreementTransport, createDevnetSettlementTransport, DEVNET_SETTLEMENT_POLICY } = await import(new URL('./wallet/devnet-native-transport.mjs', import.meta.resolve('@kynesyslabs/dacs-client')).href);
const { OS_IDENTITY } = await import(new URL('./wallet/holder-incarnation.mjs', import.meta.resolve('@kynesyslabs/dacs-client')).href);
const { canonicalize, contentHash, fixedPriceAgreementLogicalAddress, sha256Hex } = await import('@kynesyslabs/dacs');
const { assertTp1Binding, DACS_SELLER_HTTP_PATHS, TESTNET_PROFILE_TP1, TP1_APPROVED_IDENTITY_RECORD: record } = await import('@kynesyslabs/dacs/wire');
const { entropyToMnemonic } = await import('@scure/bip39');
const { wordlist } = await import('@scure/bip39/wordlists/english.js');
const { encryptMnemonic, writeKeystore } = await import('../../../dist/keystore.js');
const { SpendLedger } = await import('../../dist/spend.js');
const { createApprovalGuard } = await import('../../src/approval-guard.mjs');
const { createApprovalTerminal } = await import('../../src/approval-terminal.mjs');
const adapter = await import('../../src/buyer-adapter.mjs');
const { createCloser } = await import('../../src/composition-close.mjs');
const { stepFeeCeilings } = await import('../../src/fee-ceilings.mjs');
const { createGuards } = await import('../../src/guards.mjs');
const { createPurchaseJournal } = await import('../../src/journal.mjs');
const { consumeApprovedSelection, createPageApproval } = await import('../../src/page.mjs');
const { buildPurchaseService, openPurchaseStore, PURCHASE_HANDOFF_TTL_MS } = await import('../../src/purchase-store.mjs');
const { createReconciliation, createSettlementEvidence } = await import('../../src/reconcile.mjs');
const { createReservationLane } = await import('../../src/reservation-lane.mjs');
const { createStepBoundaryRouter, createStepSessionOpener, stepBridgeFor } = await import('../../src/step-wallet.mjs');
const { createWalletFor } = await import('../../src/wallet-for.mjs');
const { createWalletRecords, createWalletRows } = await import('../../src/wallet-journal.mjs');
const { payDriverHook } = await import('../fixtures/pay-driver.mjs');
const { blockAt } = await import('../buyer/fixture-node.mjs');
const { party } = await import('../buyer/purchase-world.mjs');
const { createListingVerifierDouble } = await import('./listing-verifier.mjs');
const { createStartSeller, signedListing } = await import('./start-seller.mjs');

export const START = 1_793_102_400_000;
export const DEM = 1_000_000_000n;
export const PRICE_OS = 2_500_000_000n;
export const CEILING_OS = PAID_WRITE_FEE_CEILING_OS;
export const LISTING_ID = 'fixture-report';
export const SELLER = party('pay barrier seller');
export const ENDPOINT = 'https://rpc.example.invalid/';
export const TRANSPORT_AUTHORITY = 'pay-barrier-authority';
export const MARKERS = Object.freeze({
  KILL: 'KILL in the state folder',
  STOP: 'STOP in the state folder',
  KEYS: 'KILL beside the keystore',
});
export const CONFIRMED_NATIVE = Object.freeze(['signed', 'confirm-started', 'confirm-acknowledged', 'signed', 'dispatch-started']);

const SELLER_ORIGIN = 'https://seller.example.com';
const BUYER_ORIGIN = 'https://buyer.example.invalid';
const AUTHORITY = 'TEST-RUN-paybarrier';
const PASSPHRASE = 'TEST-pay-barrier-passphrase';
const FIRST_BLOCK = 10;
const LOCK_IDENTITY = Object.freeze({ ...OS_IDENTITY, now: () => performance.timeOrigin + performance.now() });
const nativeFetch = globalThis.fetch;
const accepted = response => ({ result: 200, response, require_reply: false, extra: '' });
const broadcastOf = data => data?.response?.data?.transaction ?? data;

export const settle = promise => Promise.resolve(promise).then(
  value => ({ code: null, value }),
  error => ({ code: error?.code ?? error?.name, message: error?.message, cause: error?.cause?.code, error }),
);
export const later = (ms = 100) => new Promise(resolve => setTimeout(resolve, ms));
export const statesOf = (records, wanted) => records
  .filter(({ kind }) => kind === wanted)
  .map(({ state, cause }) => [state, cause?.code].filter(Boolean).join(' '));
export const passStatesOf = (records, wanted) => records
  .filter(({ kind }) => kind === wanted)
  .map(({ passId, state, cause }) => [passId, state, cause?.code].filter(Boolean).join(' '));

/** Deferred promise helper for deterministic barriers. */
export function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

/** Run `act()` once right after the first `kind` record in `state` commits in the wallet journal, or fail its write with EIO. */
export function atWalletRecord(mock, kind, state, act, { fails = false, occurrence = 1 } = {}) {
  const { run } = StatementSync.prototype;
  const { exec } = DatabaseSync.prototype;
  let seen = 0;
  let isWritten = false;
  let isDone = false;
  const isWanted = ([key, , value]) => {
    if (typeof key !== 'string' || !key.startsWith('eb/') || !key.endsWith('/' + state) || typeof value !== 'string') return false;
    try { return JSON.parse(value).kind === kind; } catch { return false; }
  };
  mock.method(StatementSync.prototype, 'run', function (...args) {
    if (!isDone && isWanted(args) && ++seen === occurrence) {
      if (fails) {
        isDone = true;
        act();
        throw Object.assign(new Error('disk write refused'), { code: 'EIO' });
      }
      isWritten = true;
    }
    return Reflect.apply(run, this, args);
  });
  mock.method(DatabaseSync.prototype, 'exec', function (sql) {
    const result = Reflect.apply(exec, this, [sql]);
    if (isWritten && sql === 'COMMIT') {
      isWritten = false;
      isDone = true;
      act();
    }
    return result;
  });
  return () => isDone;
}

function chmodTree(root) {
  chmodSync(root, 0o700);
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (entry.isDirectory()) chmodTree(join(root, entry.name));
  }
}

function kindOfCard(card) {
  if (card.headline.startsWith('START')) return 'start';
  if (card.headline.includes('RECORD the Agreement')) return 'anchor';
  if (card.rows.some(([label, value]) => label === 'Approval' && value === 'Pay')) return 'pay-approval';
  return 'payment';
}

function createScriptedNode(clock, advance, blocksFile, { onNode, onRead } = {}) {
  const blocks = existsSync(blocksFile) ? JSON.parse(readFileSync(blocksFile, 'utf8')) : [];
  const node = {
    calls: [],
    confirms: 0,
    broadcasts: 0,
    applied: [],
    included: blocks,
    nonce: 7 + blocks.length,
    height: blocks.length ? blocks.at(-1).number : 1,
    networkFee: 1,
    rpcFee: 0,
    chain: record.chainIdentity,
    intercept: null,
    onApplied: null,
    onNode,
    onRead,
  };
  let statuses = 0;
  const isStorage = ({ signed }) => Array.isArray(signed?.content?.data) && typeof signed.content.data[1]?.storageAddress === 'string';
  const programOf = ({ signed: { hash, content } }) => {
    const { data, metadata, programName, storageAddress } = content.data[1];
    return { success: true, storageAddress, programName, owner: content.from, data, metadata, createdByTx: hash, interactionTxs: [hash] };
  };
  const reads = {
    getBlockByNumber({ blockNumber }) {
      const mined = blocks.find(({ number }) => number === blockNumber);
      if (mined) {
        return accepted({
          number: mined.number,
          status: 'confirmed',
          hash: sha256Hex('block-' + mined.number),
          content: { timestamp: mined.timestamp, ordered_transactions: [mined.signed.hash] },
          validation_data: { chainIdentity: mined.signed.content.chainIdentity ?? node.chain },
        });
      }
      return blockAt(blockNumber, node.chain);
    },
    getLastBlockNumber: () => accepted(node.height),
    getAddressNonce: () => accepted(node.nonce),
    getNetworkParameters: () => accepted({ networkFee: node.networkFee, rpcFee: node.rpcFee, additionalFee: 0 }),
    getNetworkInfo: () => accepted({ chainId: 1, nodeVersion: NODE_VERSION, forks: { osDenomination: { activated: true }, signatureDomain: { activated: false } } }),
    searchStoragePrograms: ({ query }) => accepted(
      blocks.filter(isStorage).map(programOf).filter(({ programName }) => programName === query).map(({ storageAddress, programName }) => ({ storageAddress, programName })),
    ),
    getTransactionStatus({ hash }) {
      const found = blocks.find(({ signed }) => signed.hash === hash);
      if (found) return accepted({ state: 'included', blockNumber: found.number });
      if (++statuses >= 3) throw new TypeError('fetch failed');
      return accepted({ state: 'unknown' });
    },
    getTxByHash({ hash }) {
      const found = blocks.find(({ signed }) => signed.hash === hash);
      return accepted(found ? { ...found.signed, blockNumber: found.number, status: 'confirmed' } : null);
    },
  };
  node.fetch = async (input, init) => {
    const url = new URL(input);
    let call = { method: init?.method ?? 'GET', path: url.pathname };
    if (init?.body) {
      const { method, params: [{ message, extra, data }] } = JSON.parse(init.body);
      call = { method, message, extra, data };
    }
    node.calls.push(call);
    const custom = await node.intercept?.(call);
    if (custom !== undefined) {
      return Object.defineProperty(new Response(JSON.stringify(custom), { status: 200, headers: { 'content-type': 'application/json' } }), 'url', { value: String(input) });
    }
    let replyBody;
    if (call.path?.startsWith('/storage-program/')) {
      replyBody = blocks.filter(isStorage).map(programOf).find(({ storageAddress }) => call.path.endsWith('/' + storageAddress)) ?? { success: false };
    } else if (call.method === 'nodeCall' && Object.hasOwn(reads, call.message)) {
      await node.onRead?.(call.message, call);
      replyBody = reads[call.message](call.data);
    } else if (call.method === 'execute') {
      if (call.extra === 'confirmTx') node.confirms++;
      if (call.extra === 'broadcastTx') {
        node.broadcasts++;
        node.applied.push(call.data);
        node.nonce++;
        const number = Math.max(node.height + 1, FIRST_BLOCK);
        blocks.push({ signed: structuredClone(broadcastOf(call.data)), number, timestamp: Math.floor(clock.now() / 1000) });
        node.height = number;
        writeFileSync(blocksFile + '.tmp', JSON.stringify(blocks));
        renameSync(blocksFile + '.tmp', blocksFile);
        node.onApplied?.();
      }
      await node.onNode?.(call.extra, call);
      replyBody = accepted({ data: { valid: true, message: 'fixture', gas_operation: null, transaction: call.data } });
    } else {
      replyBody = { result: 400, response: 'error', require_reply: false, extra: '' };
    }
    return Object.defineProperty(new Response(JSON.stringify(replyBody), { status: 200, headers: { 'content-type': 'application/json' } }), 'url', { value: String(input) });
  };
  return node;
}

function createAdmission({ binding, currentLocal, clock, guards }) {
  const issued = new WeakSet();
  const demand = (condition, code) => { if (!condition) throw new OperationError(code, code); };
  async function bind() {
    demand(!guards.effectsStopped(), 'writes_stopped');
    await assertTp1Binding(binding, currentLocal());
    demand(!guards.effectsStopped(), 'writes_stopped');
    const { network, chainIdentity, pinVersion } = record;
    const { endpoint, transportAuthority, connectionId } = currentLocal();
    const observedAt = clock.now();
    const saved = Object.freeze({
      bindingVersion: 'dacs-demos-network-binding/v1', network, chainIdentity, pinVersion, endpoint, transportAuthority, connectionId,
      bindingId: demosNetworkBindingId({ network, chainIdentity, pinVersion, endpoint, transportAuthority }), observedAt, expiresAt: observedAt + 10_000,
    });
    issued.add(saved);
    return saved;
  }
  return {
    bind,
    fences: {
      async beforeSignature(saved) {
        demand(issued.has(saved) && clock.now() < saved.expiresAt, 'network_record_invalid');
        return bind();
      },
    },
  };
}

/** Build a composed payment world with real filesystem stop guards and step-session opener. */
export async function createPayBarrierWorld(t, {
  home,
  startAt = START,
  answer = () => 'approve',
  limitOs = 1000n * DEM,
  feeCeilingOs = CEILING_OS,
  allowAnchorHold = false,
  onNode,
  onRead,
  onSigned,
  onPage,
  onOpenStep,
  wrapStopped,
  wrapOwner,
  wrapWalletFor,
  wrapOpener,
  onCloseStep,
  sellerPaymentAnswer = null,
} = {}) {
  const dir = home ?? realpathSync(mkdtempSync(join(tmpdir(), 'pay-barrier-')));
  const stateDir = join(dir, 'state');
  const keyDir = join(dir, 'keys');
  for (const folder of [dir, stateDir, keyDir]) {
    if (!existsSync(folder)) mkdirSync(folder, { mode: 0o700 });
    chmodSync(folder, 0o700);
  }
  const keystorePath = join(keyDir, 'buyer.keystore');
  const walletFile = join(dir, 'wallet.sqlite');
  const blocksFile = join(dir, 'node.json');
  const agreementsFile = join(dir, 'agreements.json');
  const began = performance.now();
  let offset = 0;
  let readers = null;
  let opened = null;
  let isClosed = false;
  let world = null;

  const elapsed = () => (performance.now() - began) / 10 + offset;
  const clock = { now: () => Math.floor(startAt + elapsed()) };
  const day = () => new Date(clock.now());
  const advance = ms => { offset += ms; };
  t.mock.method(Date, 'now', clock.now);
  const alive = setInterval(() => {}, 1000);
  alive.unref?.();
  t.after(() => clearInterval(alive));

  let realGuards = null;
  const guards = Object.freeze({
    stopCheck: () => realGuards ? realGuards.stopCheck() : true,
    effectsStopped: () => realGuards ? realGuards.effectsStopped() : true,
    effectsStoppedReason: () => realGuards ? realGuards.effectsStoppedReason() : 'kill',
  });
  const baseStopped = () => realGuards ? realGuards.effectsStopped() : true;
  const stopped = wrapStopped ? wrapStopped(baseStopped, () => world) : baseStopped;

  const events = [];
  const handlers = new Map();
  const traced = (label, target) => Object.freeze(Object.fromEntries(Object.entries(target).map(([name, member]) => [
    name,
    typeof member !== 'function' ? member : (...args) => {
      const event = `${label}.${name}`;
      const run = (...given) => member.apply(target, given.length ? given : args);
      const handler = handlers.get(event);
      events.push({ name: event, args });
      return handler ? handler(run, ...args) : run();
    },
  ])));

  const node = createScriptedNode(clock, advance, blocksFile, {
    onNode: (extra, call) => onNode?.(extra, world, call),
    onRead: (message, call) => onRead?.(message, world, call),
  });
  t.mock.method(globalThis, 'fetch', (input, init) => (
    new URL(input?.url ?? input).origin === new URL(ENDPOINT).origin ? node.fetch(input, init) : nativeFetch(input, init)
  ));

  const rawOwner = createNodeTransportOwner({ endpoint: ENDPOINT, transportAuthority: TRANSPORT_AUTHORITY, fetchImpl: node.fetch });
  const owner = wrapOwner ? wrapOwner(rawOwner, () => world) : rawOwner;
  const durableJournal = openDurableWalletJournal({ path: walletFile, mode: existsSync(walletFile) ? 'open' : 'create', identity: LOCK_IDENTITY });

  const byJob = jobId => {
    const row = opened?.db.prepare('SELECT id FROM operations WHERE job_id = ?').get(jobId);
    return row && readers ? readers.operation(row.id) : null;
  };
  let enrolled = null;
  let purchaseStub = null;
  const listings = new Map();
  const listingOf = listingId => {
    if (!listings.has(listingId)) listings.set(listingId, signedListing(SELLER, { listingId, origin: SELLER_ORIGIN, now: START }));
    return listings.get(listingId);
  };
  listingOf(LISTING_ID);
  const chainPins = {
    identityRecord: record,
    listings: { isRegistered: claim => claim === SELLER.claim },
    purchases: { findByJobId: jobId => byJob(jobId) ?? purchaseStub },
    participantImplementations: { entriesFor: claim => (claim === SELLER.claim && enrolled ? [enrolled] : []) },
  };

  // Derive buyer address and binding via a bootstrap keyless session.
  const phrase = entropyToMnemonic(new Uint8Array(32).fill(3), wordlist);
  const keyBytes = new TextEncoder().encode(phrase);
  let bootstrap;
  let binding;
  let address;
  try {
    bootstrap = await composeNodeWalletSession({ owner, journal: durableJournal, key: keyBytes, clock, stopped: () => false, feeCeilingOs, ...chainPins, approve: async () => false });
    binding = bootstrap.binding;
    address = bootstrap.wallet.getPublicAccount().address;
    if (!existsSync(keystorePath)) {
      writeKeystore(keystorePath, encryptMnemonic(phrase, PASSPHRASE, { N: 2 ** 14, address }));
    }
    realGuards ??= createGuards({ stateDir, keystorePath });
    enrolled = { claim: SELLER.claim, revoked: false, evidence: 'fixture-enrollment', profile: binding.profile, modules: TESTNET_PROFILE_TP1.tuple };
    purchaseStub = Object.freeze({ terms: { protocol: { jobId: '01ARZ3NDEKTSV4RRFFQ69G5FAV' }, buyer: { wallet: address } } });
  } finally {
    keyBytes.fill(0);
    await bootstrap?.close();
  }
  await assertTp1Binding(binding, owner.currentLocal());

  // Count key transaction signatures.
  const sigs = { messages: 0, transactions: 0, given: [] };
  const { Demos } = await import('@kynesyslabs/demosdk/websdk');
  const cryptoProto = Object.getPrototypeOf(new Demos().crypto);
  const origDemoSign = Demos.prototype.sign;
  const origKeySign = cryptoProto.sign;
  const origSignMessage = Demos.prototype.signMessage;
  t.mock.method(Demos.prototype, 'signMessage', function (...args) {
    const count = ++sigs.messages;
    return Reflect.apply(origSignMessage, this, args).then(async signed => {
      await onSigned?.('message', count, world);
      return signed;
    });
  });
  let inTxSign = false;
  t.mock.method(Demos.prototype, 'sign', function (...args) {
    inTxSign = true;
    try {
      return Promise.resolve(Reflect.apply(origDemoSign, this, args)).finally(() => { inTxSign = false; });
    } catch (error) {
      inTxSign = false;
      throw error;
    }
  });
  t.mock.method(cryptoProto, 'sign', function (...args) {
    const result = Reflect.apply(origKeySign, this, args);
    if (!inTxSign) return result;
    const count = ++sigs.transactions;
    return Promise.resolve(result).then(async signed => {
      sigs.given.push(Buffer.from(signed.signature).toString('hex'));
      await onSigned?.('transaction', count, world);
      return signed;
    });
  });

  const savedAgreements = existsSync(agreementsFile) ? JSON.parse(readFileSync(agreementsFile, 'utf8')) : {};
  for (const [jobId, saved] of Object.entries(savedAgreements)) {
    doubles.agreements.set(jobId, saved).set(fixedPriceAgreementLogicalAddress(jobId), saved);
  }
  const seller = createStartSeller({
    party: SELLER, listings, binding, currentLocal: owner.currentLocal, clock, origin: SELLER_ORIGIN,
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
  if (sellerPaymentAnswer) {
    const cmdKey = Object.keys(seller.routes).find(k => k.endsWith('/commands'));
    const origCmd = seller.routes[cmdKey];
    seller.routes[cmdKey] = async req => {
      const parsed = JSON.parse(Buffer.from(req.body).toString('utf8'));
      if (parsed?.body?.route === DACS_SELLER_HTTP_PATHS.payments) return sellerPaymentAnswer(req, parsed);
      return origCmd(req);
    };
  }
  doubles.sellers.set(SELLER_ORIGIN, seller);

  const closer = createCloser({ exit: () => {} });
  const baseRouter = createStepBoundaryRouter();
  const draftRouter = {
    signerFor: (...args) => baseRouter.signerFor(...args),
    withSession: (...args) => baseRouter.withSession(...args),
    trackStep: (...args) => closer.trackStep(...args),
    closing: (...args) => closer.closing(...args),
  };
  const { bridgeWalletFactory, getPublicAccount, getWriteProfile } = stepBridgeFor(draftRouter);
  const router = Object.freeze({ signerFor: baseRouter.signerFor, withSession: draftRouter.withSession });
  const openerCloser = Object.freeze({ ...closer, trackStep: draftRouter.trackStep });
  const anchorPermit = traced('anchorPermit', adapter.createAnchorPermitPort({
    feeCeilingOs, bridgeWalletFactory, getPublicAccount, getWriteProfile,
  }));

  const never = name => () => { throw new Error(`this test signs nothing through ${name}`); };
  const effectBoundary = Object.fromEntries(['signerFor', 'holdFence', 'withOperation', 'signPass', 'dispatchPass', 'signAuthentication'].map(name => [name, never(name)]));
  const readOpts = { ...TP1_DELIVERY_SOURCE_OPTIONS, expected: { network: record.network, chainIdentity: record.chainIdentity, pinVersion: record.pinVersion, endpoint: ENDPOINT, transportAuthority: TRANSPORT_AUTHORITY }, transportOwner: owner, journal: durableJournal, boundary: effectBoundary, fetchImpl: node.fetch, now: clock.now };
  const sourceCapability = createDevnetAgreementTransport(readOpts);
  const evidenceSource = createDevnetSettlementTransport({ ...readOpts, settlementPublication: { policy: DEVNET_SETTLEMENT_POLICY, artifactKind: 'SettlementEvidence', phase: 'pay-dem', railId: 'demos-native:DEM', phaseIndex: 2, authority: AUTHORITY } });
  const nativePaymentEvidence = createNativePaymentEvidenceConsumer({ rpcUrl: ENDPOINT, sourceCapability: evidenceSource, fetchImpl: node.fetch, now: clock.now });
  const buyerAccess = { assertWallet(wallet) { if (wallet !== address) throw new OperationError('buyer_access_closed', 'another wallet'); } };
  const sellerTransport = createSourceDemoSellerTransport({
    authority: AUTHORITY, binding,
    sessionPolicyFor: ({ terms }) => ({ expiresAt: Date.parse(terms.approvalExpiresAt) }),
    endpointProofFor: () => { throw new Error('no endpoint proof'); },
    effectBoundary: router,
    delegatedCommandsFor: () => ({
      endpoint: SELLER_ORIGIN,
      approval: {
        readBeginState: () => ({ current: true }),
        read(id) {
          const operation = readers.operation(id);
          const { payload, signature } = operation.state.protocol.sessionDelegation;
          const signedDelegation = { payload, signature };
          return {
            current: true, purchaseId: id, buyer: payload.buyer, binding, signedDelegation,
            rev: sha256Hex(canonicalize(signedDelegation)),
            originalDeadline: Date.parse(operation.terms.approvalExpiresAt),
            currentDeadline: Date.parse(operation.expiresAt),
            approvedAt: null, approvedAmountOs: null, terminal: false, withdrawn: false,
          };
        },
      },
    }),
  });

  const journal = createPurchaseJournal({ keystorePath });
  await journal.open();
  opened = await journal.withLock(lockOwner => openPurchaseStore({ owner: lockOwner, journal, keystoreRealPath: realpathSync(keystorePath), clock }));
  const findNative = hash => node.included.find(({ signed }) => signed?.hash === hash && signed?.content?.type === 'native');
  const bodyNative = hash => {
    const block = findNative(hash);
    return block ? { ...block.signed, status: 'confirmed', blockNumber: block.number } : null;
  };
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
  const chain = {
    network: record.network, pinnedIdentity: record.chainIdentity, evidenceMode: 'public-chain-read', rpcOrigin: new URL(ENDPOINT).origin,
    networkIdentity: async () => ({ identity: record.chainIdentity, mode: 'public-chain-read' }),
    getAddressBalance: async () => 10n ** 20n,
    getAddressNonce: async () => node.nonce,
    getTransactionFees: async () => (1n + BigInt(node.networkFee) + BigInt(node.rpcFee)) * DEM,
    observeTransfer: async hash => observeNative(hash, { updateSource: true }),
    observePurchaseTransfer: async hash => observeNative(hash, { updateSource: true }),
    observePassiveTransfer: async hash => observeNative(hash),
    getTransaction: async hash => bodyNative(hash),
    findTransferAtNonce: async () => null,
  };
  const bridgeFor = () => createPurchaseWalletBridge({
    walletFactory: () => ({ rpcUrl: ENDPOINT, network: record.network, journal: durableJournal, sourceCapability, requestWallet: anchorPermit.requestWallet, obtainPaidWritePermit: anchorPermit.obtainPaidWritePermit }),
  });
  const verifier = {
    verify: async ({ listingId, version, seller: sellerClaim }) => createListingVerifierDouble({ listing: listingOf(listingId), payee: SELLER.address }).verify({ listingId, version, seller: sellerClaim, fresh: true }),
  };

  let rawService = null;
  let rawReconciliation = null;
  doubles.change = (name, made) => {
    if (name === 'createPurchaseService') { rawService = made; return traced('service', made); }
    return made;
  };
  const built = buildPurchaseService({
    db: opened.db, store: opened.store, coordinates: opened.coordinates, admission: { binding, currentLocal: owner.currentLocal }, wallet: address, origin: BUYER_ORIGIN,
    stopped, chain, verifier, service: Object.freeze({ kind: 'fixed-text' }),
    config: { publicOrigin: BUYER_ORIGIN, demAmountEncoding: 'os-string', purchaseLimits: { maxUnpaidPerAccount: 50, maxUnpaidPerWallet: 50, maxStartsPerHour: 50 } },
    dacsProtocol: {
      walletAgreement: { sourceCapability, network: record.network, rpcUrl: ENDPOINT, journal: durableJournal, bridgeFor, readAgreementDelivery: request => rawReconciliation?.readAgreementDelivery(request) ?? { complete: false } },
      nativeAgreementPayment: sourceCapability, nativePaymentEvidence,
      nativeSellerCommitment: createDevnetNativeCommitmentCapability({ authority: AUTHORITY, binding }),
      demDeliveryContext: createDemDeliveryContextRouteCaller({ authority: AUTHORITY, binding }), sellerTransport,
    },
    buyerAccess, clock, feeCeilingOs,
    receiptFeeCeilings: { payFeeCeilingOs: feeCeilingOs, anchorFeeCeilingOs: feeCeilingOs },
    buyerMandateCapOs: String(PRICE_OS + 2n * BigInt(feeCeilingOs)),
  });
  doubles.change = (_name, made) => made;
  ({ readers } = built);
  const { service, protocol } = built;
  const ops = createPurchaseOperations({ db: opened.db, store: opened.store, handoffSecret: 'test handle '.repeat(6), handoffTtlMs: PURCHASE_HANDOFF_TTL_MS, now: clock.now });

  const budgetDir = keystorePath + '.purchase-budget';
  if (!existsSync(budgetDir)) mkdirSync(budgetDir, { mode: 0o700 });
  chmodSync(budgetDir, 0o700);
  const ledger = new SpendLedger(budgetDir, 10_000n * DEM, day, stateDir);
  if (limitOs !== null) new SpendLedger(stateDir, 10_000n * DEM, day).setUserLimit(limitOs);

  const laneKey = nativeWalletLaneKey(record, address);
  const reconcilePorts = {
    operation: id => readers.operation(id),
    history: id => readers.history(id),
    withEffectHistory: (id, _stage, work) => withCheckedOperationHistory({ journal: durableJournal, lane: laneKey, operationId: id }, work),
    passiveVerification: (id, stage) => verifyDealPassive({ service: rawService ?? service, accountId: built.accountId, operationId: id, stage }),
  };
  const settlementEvidence = createSettlementEvidence({ readers: reconcilePorts, journal, ledger });
  const savedPurchases = traced('savedPurchases', opened.savedPurchases);
  const lane = traced('lane', createReservationLane({
    ledger, journal, clock: day, stopCheck: stopped,
    purchaseStore: savedPurchases,
    isVerifiedEvidence: settlementEvidence.isVerifiedEvidence,
    currentHistorySeq: settlementEvidence.currentHistorySeq,
    readUnsentStart(lockOwner, purchaseId) {
      const first = journal.approvalView(lockOwner).approvals[purchaseId]?.[1];
      return { operation: readers.operation(purchaseId), history: readers.history(purchaseId), approval1: { purchaseId, operationId: purchaseId, closed: first?.closed === true, revision: first?.closedRevision } };
    },
  }));
  const walletIdentity = { ...record, address };
  rawReconciliation = createReconciliation({
    journal, ledger, lane, readers: reconcilePorts, settlementEvidence, service: rawService ?? service, accountId: built.accountId, tokenOf: readers.token,
    walletRecords: createWalletRecords({ durableJournal, walletIdentity }), clock, stopped,
  });
  await journal.withLock(lockOwner => rawReconciliation.run(lockOwner));
  const reconciliation = traced('reconciliation', {
    run: (...args) => rawReconciliation.run(...args),
    heldStep: (...args) => rawReconciliation.heldStep(...args),
    release: (...args) => rawReconciliation.release(...args),
    requireReconciled(id) {
      try { return rawReconciliation.requireReconciled(id); } catch (error) {
        if (allowAnchorHold && error?.code === 'purchase_reconciliation_incomplete' && error?.step === 'anchor-readback-unavailable') return undefined;
        throw error;
      }
    },
  });

  const assertPayeeAllowed = payee => { if (payee !== SELLER.address) throw new OperationError('purchase_payee_not_allowed', 'the address is not on the list'); };
  const rawGuard = createApprovalGuard({
    journal, lane, guards, admission: createAdmission({ binding, currentLocal: owner.currentLocal, clock, guards }),
    clock, monotonic: elapsed, uptime: () => 0, binding, currentLocal: owner.currentLocal, isSimulated: () => false,
    readOperation: id => readers.operation(id), consumeApprovedSelection, assertPayeeAllowed,
    walletRows: createWalletRows({ durableJournal, walletIdentity }),
  });
  const guard = traced('guard', rawGuard);

  const rawOpener = createStepSessionOpener({
    owner, durableJournal, keystore: { path: realpathSync(keystorePath), passphrase: () => PASSPHRASE, address },
    chain: chainPins, stopped, clock, closer: openerCloser, router, stepFeeCeilings, readOperation: readers.operation,
  });
  const openStepSession = async (lockOwner, step) => {
    events.push({ name: 'openStepSession', args: [step] });
    onOpenStep?.(step, world);
    const runner = wrapOpener ? wrapOpener(rawOpener, () => world) : rawOpener;
    const view = await runner(lockOwner, step);
    const wrappedView = traced('wallet', {
      ...view,
      close() {
        onCloseStep?.(step, world);
        return view.close();
      },
    });
    return wrappedView;
  };
  const rawWalletFor = createWalletFor({ lane, guard, openStepSession });
  const walletFor = async (lockOwner, step) => {
    events.push({ name: 'walletFor', args: [step] });
    if (wrapWalletFor) return wrapWalletFor(rawWalletFor, lockOwner, step, () => world);
    return rawWalletFor(lockOwner, step);
  };

  const pages = [];
  const links = [];
  const realPage = createPageApproval({ now: clock.now });
  const visit = async (link, shown) => {
    const html = await (await nativeFetch(link)).text();
    shown.html = html;
    const action = await answer(shown, world);
    if (action !== 'leave') {
      const response = await nativeFetch(`${link}/${action}`, { method: 'POST', headers: { origin: new URL(link).origin } });
      shown.reply = response.status;
    }
  };
  const page = traced('page', {
    async prepare(input) {
      onPage?.('prepare', input, world);
      const handle = await realPage.prepare(input);
      const kind = kindOfCard(input.card);
      const shown = { kind, number: pages.filter(each => each.kind === kind).length + 1, card: input.card, expiresAt: input.expiresAt, handle, url: handle.url };
      pages.push(shown);
      return {
        url: handle.url,
        decision: handle.decision,
        cancel: handle.cancel,
        activate() {
          handle.activate();
          shown.visit = visit(links.at(-1), shown).catch(error => { shown.error = error; handle.cancel(); });
        },
      };
    },
  });
  const terminal = createApprovalTerminal({ openSync: () => 9, writeSync(_fd, text) { links.push(linkFromWrite(text)); return Buffer.byteLength(text); }, closeSync() {} });
  const getListing = async request => ({ verified: true, purchasable: true, coordinates: request, contentHash: contentHash(listingOf(request.listingId)), railResolution: { disposition: 'verified', authorityBasis: 'pa1-in-code' } });

  const beforeIdx = payDriverHook.drivers.length;
  const tracedProtocol = traced('protocol', protocol);
  shareIssuanceReader(tracedProtocol, protocol);
  const buyer = adapter.createBuyerAdapter({
    accountId: built.accountId, service, protocol: tracedProtocol, readers: traced('readers', readers),
    getListing, walletFor, guard, lane, reconciliation, journal: traced('journal', journal),
    page, terminal, guards, verifier, mode: 'keystore', clock, assertPayeeAllowed, ledger, anchorPermit, savedPurchases, binding, purchasesOf: built.purchasesOf, isSellerAdmitted: async () => true,
  });
  const payDriver = payDriverHook.drivers[beforeIdx];

  async function close() {
    if (isClosed) return;
    isClosed = true;
    clearInterval(alive);
    try { await closer.close(); } catch {}
    rawGuard.close();
    try { await realPage.close(); } catch {}
    opened.close();
    try { await sourceCapability.close(); } catch {}
    try { await evidenceSource.close(); } catch {}
    durableJournal.close();
    try { await owner.close(); } catch {}
  }
  t.after(async () => { await close(); if (!home) rmSync(dir, { recursive: true, force: true }); });

  const markers = {
    [MARKERS.KILL]: join(stateDir, 'KILL'),
    [MARKERS.STOP]: join(stateDir, 'STOP'),
    [MARKERS.KEYS]: join(keyDir, 'KILL'),
  };
  const requestOf = (listingId = LISTING_ID, more = {}) => ({ listingId, version: 1, seller: SELLER.claim, ...more });
  world = {
    home: dir, stateDir, keyDir, keystorePath, walletFile, blocksFile, markers,
    clock, advance, guards, owner, node, sigs, seller, journal, ledger, lane, guard, service, protocol, readers, savedPurchases,
    reconciliation, ops, db: opened.db, address, binding, pages, links, events, buyer, payDriver, durableJournal, laneKey, accountId: built.accountId,
    raise: name => writeFileSync(markers[name], ''),
    clear: name => rmSync(markers[name], { force: true }),
    on: (name, handler) => handler ? handlers.set(name, handler) : handlers.delete(name),
    count: name => events.filter(event => event.name === name).length,
    argsOf: name => events.filter(event => event.name === name).map(({ args }) => args),
    names: (...labels) => events.map(({ name }) => name).filter(name => !labels.length || labels.some(label => name === label || name.startsWith(label + '.'))),
    requestOf,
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
    async records() {
      const db = openDurableWalletJournal({ path: walletFile, mode: 'open', identity: LOCK_IDENTITY });
      try { return (await db.entries()).map(([, value]) => value).filter(value => value?.state && value.artifactHash); } finally { db.close(); }
    },
    saved: id => journal.withLock(async lockOwner => {
      const { reservations = [], entries, revision } = journal.liveView();
      const { active } = await journal.read();
      const { approvals, useIntents } = journal.approvalView(lockOwner);
      const debits = ledger.keyedAll().filter(row => row.purchaseId === id);
      return {
        reservations: reservations.filter(row => row.purchaseId === id),
        debits,
        held: debits.filter(row => !row.released).map(({ stage }) => stage).sort(),
        approval1: approvals[id]?.[1] ?? null,
        approval2: approvals[id]?.[2] ?? null,
        slots: useIntents[id] ?? {},
        entry: entries[id] ?? null,
        active,
        revision,
        record: await opened.savedPurchases.getPurchase(id, { owner: lockOwner }),
        chargedOs: await opened.savedPurchases.getCharge(id, { owner: lockOwner }),
      };
    }),
    effects: () => ({
      messages: sigs.messages,
      transactions: sigs.transactions,
      confirms: node.confirms,
      broadcasts: node.broadcasts,
      sellerRequests: seller.requests.length,
      pages: pages.length,
    }),
    close,
  };
  return world;
}

/** Seed a real Start purchase once into a template directory for fast isolated Pay clones. */
export async function createPayBarrierTemplate(opts = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pay-barrier-tpl-')));
  chmodSync(dir, 0o700);
  process.on('exit', () => { try { rmSync(dir, { recursive: true, force: true }); } catch {} });
  const noopT = { after() {}, mock: { method(o, n, f) { o[n] = f; } } };
  const world = await createPayBarrierWorld(noopT, { ...opts, home: dir });
  let anchored;
  try {
    anchored = await world.startAnchored();
    if (anchored.startRes.code !== null || anchored.operation?.status !== 'awaiting_approval') {
      throw new Error(`template start failed: ${anchored.startRes.code} ${anchored.operation?.status}`);
    }
  } finally {
    await world.close();
  }
  return { dir, id: anchored.id, priceOs: anchored.priceOs, deadlineAt: anchored.deadlineAt, startAt: Math.max(opts.startAt ?? START, world.clock.now()) };
}

/** Clone an anchored Start template into a fresh isolated directory and open the Pay barrier world. */
export async function openPayBarrierFromTemplate(t, template, opts = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pay-barrier-clone-')));
  cpSync(template.dir, dir, { recursive: true, filter: src => !/(?:^|\/)holders(?:\/|$)|(\.lock|lease|\.wal|\.shm)$/i.test(src) });
  chmodTree(dir);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const world = await createPayBarrierWorld(t, { startAt: template.startAt, allowAnchorHold: true, ...opts, home: dir });
  const anchored = { id: template.id, operation: world.readers.operation(template.id), priceOs: template.priceOs, deadlineAt: template.deadlineAt };
  return { world, anchored };
}
