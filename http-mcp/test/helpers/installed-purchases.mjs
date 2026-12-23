// Agreement purchases on the installed client's own service, without the server's purchase hold in the way: the client's real
// stores on a database file, its held transport over a storage node double, and a seller that answers with its own keys.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import * as client from '@kynesyslabs/dacs-client';
import { createKeylessEvidenceSource } from '@kynesyslabs/dacs-client/node-wallet';
import { openDurableWalletJournal } from '@kynesyslabs/dacs-client/wallet/durable-journal';
import { createChallengeService, PURPOSES } from '../../src/wallet/challenges.mjs';
import { fixtureLocator } from '../fixtures/listings.mjs';
import { createEphemeralWallet } from '../fixtures/wallet.mjs';
import { BUYER_LIMITS, createAnsweringSeller, payableParts, seedDelegatedPurchase } from './answering-seller.mjs';
import { deliveryWorld, serviceParts, WORLD_NETWORK_FEE_OS } from './create-delivery-world.mjs';
import { issueCreate, rpcHeaders, signedCreateRecord } from './create-evidence-world.mjs';
import { linkedUser } from './flows.mjs';
import { limitKeepingWallet } from './limit-keeping-wallet.mjs';
import { bridgeReads, openHeldTransport, PUBLIC_ORIGIN, testClock } from './relay-world.mjs';
import { SELLER_ENDPOINT, serveSeller } from './seller-connection.mjs';
import { createStorageNode } from './storage-node.mjs';
import { capturedClient, openClientService, switchOnHarness } from './switch-on-world.mjs';

export const JOB = '1'.repeat(26), SECOND_JOB = '2'.repeat(26);
const ACCOUNT = 'buyer', BUYER_BALANCE_OS = 1_000_000_000_000n;
/** A ceiling that no fee of a signed test CREATE reaches. */
const WIDE_CEILING_OS = '1'.padEnd(30, '0');
/** What the test wallet pays for each of the two fees of a CREATE it signs, in OS. */
const ISSUED_TRANSFERS = 'devnet/native-transfer/', CREATE_FEE_OS = String(WORLD_NETWORK_FEE_OS / 2n), GAS_OS = '1000000000';

/**
 * The buyer's wallet as the page has it: it signs a CREATE, stores its record in the wallet journal, sends it through the held
 * transport and stores the accepted record. `answers` holds one-time answers that replace all of that, taken in order.
 */
function pageWallet({ held, buyer, clock }) {
  const answers = [], sent = [], { network } = held.transport.pins;
  const factory = ({ anchorJournal }) => ({
    getPublicAccount: () => ({ address: buyer.address }),
    getWriteProfile: () => ({ profile: client.DEVNET_AGREEMENT_PROFILE, network, transactionKinds: [client.DEVNET_AGREEMENT_KIND] }),
    async request({ params: [request] }) {
      if (answers.length) return answers.shift();
      const { lane, ...record } = await signedCreateRecord(buyer, request, CREATE_FEE_OS);
      clock.at += 1000;
      await anchorJournal.withWalletLock(lane, () => anchorJournal.put(lane, record));
      await issueCreate(held.transport, buyer, record.signedTransaction, clock);
      await anchorJournal.withWalletLock(lane, () => anchorJournal.put(lane, { ...record, stage: 'broadcast-accepted' }));
      sent.push(record.hash);
      return { success: true, hash: record.hash };
    },
  });
  return { factory, answers, sent };
}

/** Signs the payment that a handoff's `payload` describes, as the buyer's wallet does, with the SDK's four edits and 1 DEM gas. */
function signedPayment(buyer, { content: draft }) {
  const { address } = buyer, content = structuredClone(draft), edit = (type, operation, account, amount) => ({ type, operation, isRollback: false, account, txhash: '', amount });
  Object.assign(content, { from: address, from_ed25519_address: address, transaction_fee: { network_fee: CREATE_FEE_OS, rpc_fee: CREATE_FEE_OS, additional_fee: '0', rpc_address: null },
    gcr_edits: [edit('balance', 'remove', address, content.amount), edit('balance', 'add', content.to, content.amount), edit('balance', 'remove', address, GAS_OS), edit('nonce', 'add', address, 1)] });
  const hash = sha256Hex(JSON.stringify(content));
  return { content, hash, signature: { type: 'ed25519', data: '0x' + buyer.signBytes(hash).toString('hex') }, status: '', blockNumber: null };
}

/**
 * Opens the installed `createPurchaseService` and `createProtocolPurchases` as the server composes them for one session, with the
 * wallet parts the server does not hand over yet, and saves two purchases of one wallet, `purchase` and `second`, that wait for
 * the buyer's Agreement signature. `networkFeeOs` is the chain's network fee (`fees.once` holds answers it gives first), `price` the Listing's price in DEM, `limits` the
 * buyer's limits, `readFees` replaces the fee read, `walletFactory` the page's wallet, and `walletAgreement` adds options to the wallet configuration.
 *
 * `reopen()` closes the database and the wallet journal and opens the same files again. `stop.on` is the host stop, and
 * `stop.atSigned` turns it on once the transport has recorded a signed payment, before the node is asked to confirm it, and
 * `stop.atSend` between the transport's record of a payment and its last check before the send. `node.fail = { message, after }` lets `after` more
 * requests with that message through and fails the rest.
 * `service.prepare` starts another purchase from the seller's Listing; only the Listing's own chain and directory checks are left out.
 * `calls` lists, in order, what the service asked of the chain reader and the Listing verifier. `sellerRequests` lists the seller's.
 */
export async function openInstalledPurchases(t, { networkFeeOs = WORLD_NETWORK_FEE_OS, price, limits = BUYER_LIMITS, readFees, walletFactory, walletAgreement = {} } = {}) {
  // The client checks an approval link against the real time too, so the test clock starts there, on a whole second as block times are.
  const clock = testClock(Math.ceil(Date.now() / 1000) * 1000), storage = createStorageNode(clock), buyer = createEphemeralWallet();
  const node = { ...storage, fail: null, reads: [] }, stop = { on: false, atSigned: false, atSend: false }, stopped = () => stop.on;
  const held = await openHeldTransport({ clock, stopped, feeCeilingOs: WIDE_CEILING_OS,
    onPut(key, { stage, kind, state }) {
      if (stop.atSend && key.startsWith(ISSUED_TRANSFERS) && stage === 'broadcast-started') stop.on = true;
      if (stop.atSigned && kind === 'native' && state === 'signed') stop.on = true;
    },
    readNode(url, call) {
      node.reads.push(call.message ?? call.extra);
      const fails = node.fail !== null && node.fail.message === (call.message ?? call.extra) && node.fail.after-- <= 0;
      return fails ? { result: 500, response: 'TEST node failure' } : storage.readNode(url, call) ?? bridgeReads(url, call);
    } });
  const seller = createAnsweringSeller({ held, clock, node, price, limits }), { requests } = await serveSeller(t, seller.answer);
  const dir = mkdtempSync(join(tmpdir(), 'installed-purchases-')), payable = payableParts(held, limits), { network, chainIdentity, endpoint: rpcUrl } = held.transport.pins;
  const page = pageWallet({ held, buyer, clock }), wallets = [], fees = { networkFeeOs, once: [] }, calls = [];
  const recorded = members => Object.fromEntries(Object.entries(members).map(([name, answer]) => [name, async (...args) => { calls.push(name); return answer(...args); }]));
  const chain = { network, pinnedIdentity: chainIdentity, ...recorded({ networkIdentity: () => ({ identity: chainIdentity, mode: 'public-chain-read' }),
    getTransactionFees: readFees ?? (() => fees.once.shift() ?? fees.networkFeeOs), getAddressBalance: () => BUYER_BALANCE_OS, getAddressNonce: address => storage.nonceOf(address) }) };
  const listed = { transactable: true, listing: seller.listing, contentHash: seller.listingPin.contentHash, anchor: { kind: 'storage-program', locator: fixtureLocator(seller.wallet.address) },
    payee: seller.wallet.address, checks: [], evidence: { chainMode: 'public-chain-read' } };
  // The payment evidence reader needs a read-only source of its own, with its own journal.
  const evidenceJournal = openDurableWalletJournal({ path: join(dir, 'evidence.db'), mode: 'create' });
  const { evidenceSourceCapability } = await createKeylessEvidenceSource({ admission: held.admission, owner: held.owner, journal: evidenceJournal, stopped, feeCeilingOs: WIDE_CEILING_OS });
  const nativePaymentEvidence = client.createNativePaymentEvidenceConsumer({ rpcUrl, sourceCapability: evidenceSourceCapability, now: clock.now });
  const opened = {};

  function open(mode) {
    const world = deliveryWorld({ path: join(dir, 'purchases.db'), seed: false, clock, network }), journal = openDurableWalletJournal({ path: join(dir, 'wallet.db'), mode });
    const { db, ops } = world, coordinates = client.createCoordinateStore({ db }), store = client.createSqlitePurchaseStore();
    const { listingVerifier, service: kind, sellerTransport } = serviceParts(world, held, SELLER_ENDPOINT);
    const keep = options => {
      const wallet = limitKeepingWallet((walletFactory ?? page.factory)(options), { signer: buyer, feesOs: () => fees.networkFeeOs });
      wallets.push(wallet);
      return wallet;
    };
    const protocol = client.createProtocolPurchases({ admission: held.admission, db, ops, coordinates, store, now: clock.now, stopped, chain, feeCeilingOs: client.PAID_WRITE_FEE_CEILING_OS,
      listingVerifier, service: kind, ...payable.options, dacsProtocol: { sellerTransport, ...payable.dacsProtocol, nativePaymentEvidence,
        walletAgreement: { rpcUrl, network, journal, walletFactory: keep, sourceCapability: held.transport, signer: null, ...walletAgreement } } });
    const verifier = recorded({ verify: () => ({ ...listed, price: opened.price }) });
    const service = client.createPurchaseService({ admission: held.admission, db, ops, coordinates, store, now: clock.now, stopped, chain, verifier, protocol,
      accounts: { walletOwner: world.accounts.walletOwner, listWallets: () => [{ address: buyer.address }] }, purposes: PURPOSES, feeCeilingOs: client.PAID_WRITE_FEE_CEILING_OS,
      challenges: createChallengeService({ db, origin: PUBLIC_ORIGIN, ttlSeconds: 60, now: clock.now }), config: { publicOrigin: PUBLIC_ORIGIN, demAmountEncoding: 'os-string' } });
    Object.assign(opened, { world, db, ops, journal, coordinates, protocol, service });
  }
  function close() {
    opened.world.close();
    opened.journal.close();
  }
  function reopen() {
    close();
    open('open');
  }

  async function save(jobId) {
    const seeded = await seedDelegatedPurchase(opened.world, held, seller, { wallet: buyer, jobId, accountId: ACCOUNT,
      protocolTerms: payable.terms, ...serviceParts(opened.world, held, SELLER_ENDPOINT) });
    const { id, token } = seeded, owned = { accountId: ACCOUNT, operationId: id }, handoff = { operationId: id, token }, read = () => opened.ops.get(ACCOUNT, id);
    return { id, token, jobId, read, status: () => read().status,
      history: type => opened.ops.history(id).filter(event => event.type === type).map(event => event.data),
      submit: () => opened.service.agreementSubmit({ ...handoff, agreementSignature: buyer.signHex(seeded.agreementMessage) }),
      // The buyer's payment approval, which goes on to the payment handoff.
      async approve() {
        const { challengeId, message } = await opened.service.issueApprovalChallenge({ ...handoff, address: buyer.address });
        return opened.service.approve({ ...handoff, challengeId, signature: buyer.signHex(message) });
      },
      report: result => opened.service.reportWalletResult({ ...handoff, ...result }),
      recheck: () => opened.service.protocolRecheck(handoff),
      cancel: () => opened.service.cancel(owned),
      retire: () => opened.service.retireUnsentAgreementPlan(owned) };
  }

  // Signs the payment of a handoff and sends it through the held transport. Returns its hash, or throws what refused it.
  async function pay(payload) {
    const signed = signedPayment(buyer, payload);
    clock.at += 1000;
    await issueCreate(held.transport, buyer, signed, clock);
    return signed.hash;
  }

  // Opens a signature lease that names the payment of a handoff, as the wallet does before it signs.
  async function claim({ content }) {
    clock.at += 1000;
    const { address } = buyer, transfer = { nonce: content.nonce, to: content.to, amountOs: content.amount, payloadDigest: sha256Hex(canonicalize(content)) };
    const { binding } = await held.transport.walletBinding({ phase: 'bind', address }, rpcHeaders(buyer, clock.at));
    return held.transport.walletBinding({ phase: 'signature', address, binding, transfer }, rpcHeaders(buyer, clock.at + 1));
  }

  t.after(async () => {
    close();
    await evidenceSourceCapability.close().finally(() => evidenceJournal.close());
    await held.close();
    rmSync(dir, { recursive: true, force: true });
  });
  open('create');
  const purchase = await save(JOB), second = await save(SECOND_JOB);
  opened.price = purchase.read().terms.price;
  return { opened, purchase, second, buyer, seller, node, held, page, wallets, fees, calls, stop, clock, reopen, pay, claim, sellerRequests: requests };
}

/** The payment protocol terms of an Agreement purchase that pays natively over `held`, as the client saves them. */
export function nativeTerms(held, { accountId, wallet, priceOs, jobId = JOB }) {
  const { network, chainIdentity } = held.transport.pins;
  return { buyer: { accountId, wallet }, seller: { claim: 'did:demos:agent:' + '2'.repeat(64), payee: '0x' + '2'.repeat(64) }, network, price: { amountOs: priceOs },
    listing: { listingId: 'fixture-report', version: 1, contentHash: 'a'.repeat(64) }, domain: { network, mode: 'public-chain-read', chainIdentity },
    protocol: { jobId, profile: 'dacs-chatgpt-plugin/sr2-wallet-agreement/v1', transportBinding: held.transport.transportBinding, ...payableParts(held).terms } };
}

/**
 * Returns `{ held, purchaseClientNamespace }`: `base` (a client root namespace) whose buyer sessions also get the parts the server
 * does not hand over yet, so they take Agreement purchases. Those are a Listing reader, a service, a seller transport and the
 * payment parts, over the held transport `held` as the wallet's source. A session keeps the server's own wallet journal, and the
 * process reader keeps the server's own parts. Closed after the test.
 */
export async function agreementModeClient(t, base) {
  const held = await openHeldTransport(), dir = mkdtempSync(join(tmpdir(), 'agreement-mode-')), { network, endpoint: rpcUrl } = held.transport.pins;
  const journal = openDurableWalletJournal({ path: join(dir, 'evidence.db'), mode: 'create' });
  const { evidenceSourceCapability } = await createKeylessEvidenceSource({ admission: held.admission, owner: held.owner, journal, stopped: () => false, feeCeilingOs: WIDE_CEILING_OS });
  t.after(async () => {
    await evidenceSourceCapability.close().finally(() => journal.close());
    await held.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const { dacsProtocol, options } = payableParts(held), { service, sellerTransport } = serviceParts({}, held, SELLER_ENDPOINT);
  const nativePaymentEvidence = client.createNativePaymentEvidenceConsumer({ rpcUrl, sourceCapability: evidenceSourceCapability, now: Date.now });
  function createProtocolPurchases(composed) {
    if (composed.passiveOnly) return base.createProtocolPurchases(composed);
    const { walletAgreement } = composed.dacsProtocol;
    assert.ok(walletAgreement.journal, 'the server gave its wallet journal');
    return base.createProtocolPurchases({ ...composed, ...options, service, listingVerifier: client.createListingVerifier({ admission: composed.admission, chain: composed.chain }),
      dacsProtocol: { ...dacsProtocol, sellerTransport, nativePaymentEvidence, walletAgreement: { ...walletAgreement, network, rpcUrl, sourceCapability: held.transport } } });
  }
  return { held, purchaseClientNamespace: { ...base, createProtocolPurchases } };
}

/**
 * Starts the server with SDK purchases on and a linked user, and opens that user's session with the agreementModeClient() of
 * `captured`, a capturedClient(). `service` is the client service of that session. `refused` tells whether an error is the refusal of
 * the purchase that opens the session. The other options go to `switchOnHarness`.
 */
export async function agreementModeServer(t, { captured = capturedClient(), appOptions = {}, refused = error => error.code === 'listing_not_transactable', ...options } = {}) {
  const { held, purchaseClientNamespace } = await agreementModeClient(t, captured.purchaseClientNamespace);
  const world = await switchOnHarness(t, { ...options, appOptions: { ...appOptions, purchaseClientNamespace } });
  const user = await linkedUser(world.h), service = await openClientService(world.h, user, captured.services, refused);
  return { ...world, held, user, service };
}
