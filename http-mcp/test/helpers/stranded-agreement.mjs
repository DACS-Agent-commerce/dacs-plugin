// Purchases whose Agreement CREATE was planned and may never have reached the wallet, over the enabled app with the installed
// client. The client makes every plan here: the test writes the purchase and its anchor intent in the client's own form, because
// the facade reaches the bridge only after a real seller has answered, and then calls the session's own bridge.
//
// Import ./lift-purchase-hold.mjs, or the file's own load hook, before this module.
import assert from 'node:assert/strict';
import { createPublicKey, verify } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { contentHash, createFixedPriceAgreementSignatureContribution, createFixedPriceAgreementSigningPlan, deriveFixedPriceAgreement,
  finalizeFixedPriceAgreementContributions, fixedPriceAgreementLogicalAddress, fixedPriceAgreementSignedBytes, generateCanonicalJobId } from '@kynesyslabs/dacs';
import * as installedClient from '@kynesyslabs/dacs-client';
import { DEVNET_AGREEMENT_KIND, DEVNET_AGREEMENT_PROFILE, OFFLINE_AGREEMENT_MODE } from '@kynesyslabs/dacs-client';
import { createKeylessEvidenceSource } from '@kynesyslabs/dacs-client/node-wallet';
import { openDurableWalletJournal } from '@kynesyslabs/dacs-client/wallet/durable-journal';
import { TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import { PURCHASE_LIMITS } from '../../src/config.mjs';
import { AGREEMENT_PROFILE } from '../../src/sdk/purchase-hold.mjs';
import { fixtureIdentityBundle } from '../fixtures/listings.mjs';
import { LISTING, SELLER, SELLER_ENDPOINT, admittedSessionWorld, fixtureVerifier } from './admitted-session.mjs';
import { agreementInput, payableParts } from './answering-seller.mjs';
import { serviceParts } from './create-delivery-world.mjs';
import { databaseRows } from './database-rows.mjs';
import { toolRaw } from './flows.mjs';
import { recoveryRow } from './switch-on-world.mjs';

const HOUR = 3_600_000, NETWORK = 'demos-testnet';
const EVIDENCE_CEILING_OS = '1'.padEnd(30, '0');
const PLAN_PREFIX = 'sr2/adapter/';
export const ANCHOR_INTENT = 'protocol_wallet_anchor_intent', ANCHOR_NOT_ISSUED = 'protocol_wallet_anchor_not_issued';
const publicKeyOf = claim => createPublicKey({ format: 'jwk', key: { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(claim.split(':').at(-1), 'hex').toString('base64url') } });

/**
 * Starts the enabled app whose buyer sessions take Agreement purchases: each keeps the server's own journal, source and bridge
 * and also gets the seller and payment parts a purchase needs.
 *
 * `clock.at` sets the app's time, else it is the real one. `nonces.pass` lets that many more nonce reads through and fails the
 * rest. `asked` lists the purchase of each release call the client got, and `faults.retire`, when set, runs before that call.
 * `faults.status` runs before every status read, and `faults.verify` before that read of the passive reader.
 */
export async function releaseWorld(t, { settings = {}, base = installedClient } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'stranded-agreement-')), evidence = new WeakMap(), closers = [];
  const clock = { at: null }, nonces = { pass: Infinity }, asked = [], faults = { retire: null, status: null, verify: null };
  const client = { ...base,
    createProtocolPurchases(options) {
      if (options.passiveOnly === true) return base.createProtocolPurchases(options);
      const { walletAgreement } = options.dacsProtocol, payable = payableParts({ transport: walletAgreement.sourceCapability });
      const { service, sellerTransport } = serviceParts({}, options, SELLER_ENDPOINT);
      const nativePaymentEvidence = installedClient.createNativePaymentEvidenceConsumer({ rpcUrl: walletAgreement.rpcUrl, sourceCapability: evidence.get(options.admission), now: Date.now });
      return base.createProtocolPurchases({ ...options, ...payable.options, listingVerifier: fixtureVerifier(), service,
        dacsProtocol: { ...payable.dacsProtocol, sellerTransport, nativePaymentEvidence, walletAgreement } });
    },
    createPurchaseService(options) {
      const built = base.createPurchaseService(options), service = { ...built, status(...args) { faults.status?.(); return built.status(...args); } };
      if (options.passiveOnly === true) return { ...service, async verifyDeal(args) { faults.verify?.(); return built.verifyDeal(args); } };
      return { ...service, async retireUnsentAgreementPlan(args) {
        asked.push(args.operationId);
        await faults.retire?.(args);
        return service.retireUnsentAgreementPlan(args);
      } };
    } };
  // The tests start more purchases than one account may start in an hour; one unpaid purchase at a time stays the limit.
  const purchaseLimits = { ...PURCHASE_LIMITS, maxStartsPerHour: 1000 };
  const w = await admittedSessionWorld(t, { settings: { purchaseLimits, ...settings }, appOptions: { purchaseClientNamespace: client, now: () => clock.at ?? Date.now() } });
  // The payment evidence reader needs a read-only source with a journal of its own.
  w.hooks.beforeSource = async ({ admission, owner }) => {
    const journal = openDurableWalletJournal({ path: join(dir, `evidence-${closers.length}.db`), mode: 'create' });
    const { evidenceSourceCapability } = await createKeylessEvidenceSource({ admission, owner, journal, stopped: () => false, feeCeilingOs: EVIDENCE_CEILING_OS });
    evidence.set(admission, evidenceSourceCapability);
    closers.push(() => evidenceSourceCapability.close().catch(() => {}).finally(() => journal.close()));
  };
  t.after(async () => {
    await w.close();
    for (const close of closers) await close();
    rmSync(dir, { recursive: true, force: true });
  });
  const answer = w.node.fetch;
  w.node.fetch = async (input, init) => {
    if (JSON.parse(init.body).params?.[0]?.message === 'getAddressNonce' && nonces.pass-- <= 0) throw new TypeError('TEST nonce read failed');
    return answer(input, init);
  };
  const services = () => w.h.app.services, sessions = new Map();
  // Keeps the protocol of the session that `work` opened, if it opened one.
  async function opening(buyer, work) {
    const built = w.captured.protocols.length;
    try { return await work(); } finally { if (w.captured.protocols.length > built) sessions.set(buyer.wallet, w.captured.protocols.at(-1)); }
  }
  const { restart } = w;
  const drop = operationId => services().ops.transition(operationId, 'agreement_pending', 'cancelled', { data: { reason: 'TEST' } });
  return Object.assign(w, { clock, nonces, asked, faults,
    /** Prepares one more purchase and ends it again, so the wallet can start another. Returns the answer's `walletRelease`. */
    async nextPrepare(buyer) {
      const { operation, walletRelease } = await opening(buyer, () => services().purchases.prepare(w.prepareArgs(buyer)));
      drop(operation.id);
      return walletRelease;
    },
    /** The same through the tool. Returns `{ release, text }`: the structured `walletRelease` and the whole text. */
    async prepareTool(buyer) {
      const answered = shown(await toolRaw(w.h, buyer.user, 'prepare_purchase', { listingId: LISTING.listingId, version: LISTING.listingVersion, seller: SELLER.claim,
        idempotencyKey: `tool-order-${++orders}`, protocol: OFFLINE_AGREEMENT_MODE }));
      drop(answered.operationId);
      return answered;
    },
    cancelTool: async (buyer, { operationId }) => shown(await toolRaw(w.h, buyer.user, 'cancel_wallet_handoff', { operationId })),
    cancel: (buyer, { operationId }) => services().purchases.cancel({ accountId: buyer.accountId, operationId }),
    retire: (buyer, { operationId }) => opening(buyer, () => services().purchases.retireUnsentAgreementPlan({ accountId: buyer.accountId, operationId })),
    /** The wallet bridge that the buyer's own session keeps for a purchase. A session that a page opened is the newest one. */
    bridgeOf: (buyer, purchase) => (sessions.get(buyer.wallet) ?? w.captured.protocols.at(-1)).dacsProtocol.walletAgreement.bridgeFor(w.stored(buyer, purchase)),
    async restart() { sessions.clear(); return restart(); },
    stored: (buyer, { operationId }) => services().ops.get(buyer.accountId, operationId),
    row: ({ operationId }) => recoveryRow(w.h, operationId),
    delivered: ({ operationId }) => w.h.app.db.prepare('SELECT * FROM agreement_create_deliveries WHERE operation_id = ?').get(operationId),
    events: ({ operationId }, type) => services().ops.history(operationId).filter(event => event.type === type),
    end: (_buyer, { operationId }, status) => services().ops.transition(operationId, 'agreement_pending', status, { data: { reason: 'TEST' } }),
    /** Every row of the app's database and every entry of the wallet journal. */
    saved: async () => JSON.stringify([databaseRows(w.h.app.db), await w.journal()]),
    async journal() { return services().clientJournal.entries(); },
  });
}

function shown({ content, structuredContent, isError }) {
  const text = content.map(part => part.text).join('\n');
  assert.ok(!isError, text);
  return { text, release: structuredContent.walletRelease, operationId: structuredContent.operationId };
}

/** What a release must not touch: requests to a wallet, writes to the node and requests to a seller. */
export function wireCounts(w) {
  return { walletRequests: w.counters.walletRequests, nodeWrites: [...w.node.writes], sellerRequests: w.counters.sellerRequests };
}

// The transport binding names the node and the network, not a wallet, so the first session of the process gives it for every buyer.
let transportBinding;
async function openTransportBinding(w, buyer) {
  if (transportBinding) return;
  await w.nextPrepare(buyer);
  transportBinding = w.captured.sources.at(-1).sourceCapability.transportBinding;
}

async function signedAgreement(wallet, jobId, now) {
  const draft = deriveFixedPriceAgreement(agreementInput({ listing: LISTING, buyerBundle: fixtureIdentityBundle(wallet, now), jobId, generatedAt: now }));
  const plan = createFixedPriceAgreementSigningPlan(draft), signer = ({ claim, signBytes }) => ({ party: claim, algorithm: 'ed25519', sign: signBytes });
  const contributions = [await createFixedPriceAgreementSignatureContribution(plan, 'buyer', signer(wallet)),
    await createFixedPriceAgreementSignatureContribution(plan, 'seller', signer(SELLER))];
  const artifact = await finalizeFixedPriceAgreementContributions(plan, contributions, ({ signedBytes, party, value }) =>
    (verify(null, signedBytes, publicKeyOf(party), Buffer.from(value, 'base64url')) ? 'valid' : 'invalid'));
  return { artifact, planned: { draft, plan, agreementMessage: Buffer.from(fixedPriceAgreementSignedBytes(plan)).toString(), anchorAddress: fixedPriceAgreementLogicalAddress(jobId), anchorMessage: null } };
}

let orders = 0;
/**
 * Saves an open Agreement purchase of `buyer`, as `prepare` and the Agreement plan save it. With `planned: false` it still waits
 * for the buyer's identity, and with `signed: false` it holds no Agreement signature. Returns its id, handoff token and Agreement.
 */
export async function openPurchase(w, buyer, { planned: isPlanned = true, signed = isPlanned, expiresAt = Date.now() + HOUR } = {}) {
  await openTransportBinding(w, buyer);
  // The app lists purchases by creation time, so each gets a millisecond of its own.
  await delay(2);
  const { ops } = w.h.app.services, now = Date.now(), jobId = generateCanonicalJobId({ timestamp: now }), { wallet } = buyer.user;
  const { artifact, planned } = await signedAgreement(wallet, jobId, now), signature = wallet.signHex(planned.agreementMessage);
  const rail = 'demos-native:DEM', domain = { network: NETWORK, rail, mode: 'public-chain-read', chainIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity };
  const terms = { profile: 'dacs-chatgpt-plugin/fixed-price-dem-purchase/v1', operation: 'purchase', network: NETWORK, rail, domain,
    buyer: { accountId: buyer.accountId, wallet: buyer.wallet }, seller: { claim: SELLER.claim, payee: SELLER.address },
    listing: { listingId: LISTING.listingId, version: LISTING.listingVersion, contentHash: contentHash(LISTING), anchor: null },
    price: { amount: '2.5', currency: 'DEM', amountOs: '2500000000' }, preparedAt: new Date(now).toISOString(), approvalExpiresAt: new Date(expiresAt).toISOString(),
    protocol: { profile: AGREEMENT_PROFILE, jobId, transportBinding } };
  const protocol = { stage: isPlanned ? 'agreement-signing' : 'identity', listing: LISTING, attempts: [], ...(isPlanned ? { planned } : {}), ...(signed ? { signatures: { agreement: signature } } : {}) };
  const { operation, handoffToken } = ops.createIdempotent({ accountId: buyer.accountId, kind: 'purchase', idempotencyKey: `stranded-${++orders}`, request: { orders },
    status: 'agreement_pending', subjectId: `${SELLER.claim}/${LISTING.listingId}/v${LISTING.listingVersion}`, terms, termsHash: contentHash(terms), jobId,
    expiresAt: new Date(expiresAt).toISOString(), state: { preparedVerification: { checks: [], evidence: { chainMode: domain.mode } }, protocol } });
  return { operationId: operation.id, token: handoffToken, jobId, artifact, signature, expiresAt };
}

function saveAnchor(w, buyer, purchase, walletAnchor, event, data) {
  const { ops } = w.h.app.services, { protocol } = ops.get(buyer.accountId, purchase.operationId).state;
  ops.transition(purchase.operationId, 'agreement_pending', 'agreement_pending', { event, data,
    state: { protocol: { ...protocol, walletAnchor, revision: (protocol.revision ?? 0) + 1, progressGeneration: (protocol.progressGeneration ?? 0) + 1 } } });
}

/**
 * Saves the anchor intent of a purchase (`purchase`, else a new one) and lets the client's bridge plan the CREATE.
 *
 * `read` names the nonce read that fails: `handoff` (the default) leaves a prepared plan, `plan` leaves none, and null fails none,
 * so the plan is issued and the real delivery stores its request. `beforeRequest(purchase)` runs once before the wallet is asked.
 * `fenced` expects the client's refusal `wallet-fenced` and saves it as the client does. `held` is for a closed purchase hold: the
 * buyer's session is open already. Returns the purchase with its `plan()`.
 */
export async function strandedAgreement(w, buyer, { purchase, read = 'handoff', beforeRequest, fenced = false, held = false, ...options } = {}) {
  purchase ??= await openPurchase(w, buyer, options);
  const { jobId, artifact } = purchase, logicalAddress = fixedPriceAgreementLogicalAddress(jobId), agreementHash = contentHash(artifact);
  const input = { logicalAddress, artifact, writer: buyer.user.wallet.claim, artifactKind: 'Agreement', jobId, receiptContentHash: agreementHash };
  saveAnchor(w, buyer, purchase, input, ANCHOR_INTENT, { logicalAddress, agreementHash });
  // The open purchase refuses its release, but the call writes the recovery row and opens the buyer's session.
  await assert.rejects(w.retire(buyer, purchase), { code: held ? 'purchase_path_held' : 'invalid_state' });
  const bridge = w.bridgeOf(buyer, purchase);
  w.nonces.pass = { handoff: 1, plan: 0 }[read] ?? Infinity;
  w.hooks.beforeWalletRequest = beforeRequest && (() => beforeRequest(purchase));
  const { refusal, result } = await bridge.anchor(input).then(result => ({ result }), refusal => ({ refusal }));
  w.nonces.pass = Infinity;
  w.hooks.beforeWalletRequest = null;
  if (fenced) {
    assert.equal(refusal?.code, 'wallet-fenced');
    saveAnchor(w, buyer, purchase, null, ANCHOR_NOT_ISSUED, { logicalAddress, agreementHash, reason: refusal.code });
  }
  const plan = async () => (await w.journal()).find(([key, value]) => key.startsWith(PLAN_PREFIX) && value.logicalAddress === logicalAddress)?.[1];
  const expected = fenced || read === 'plan' ? undefined : read === 'handoff' ? 'prepared' : 'handoff-issued';
  assert.equal((await plan())?.stage, expected, String(refusal ?? JSON.stringify(result)));
  return { ...purchase, plan };
}

/** Asks the real delivery to store a create request for a purchase that has no plan. Returns the delivery's answer. */
export function storeRequest(w, buyer, { operationId, jobId }) {
  const { accountId, wallet } = buyer;
  // The delivery takes its id from the recovery row, which the first purchase action writes.
  if (!w.row({ operationId })) w.h.app.services.switchOn.reserveEffectIds({ operationId, accountId, wallet, effect: 'agreementSubmit' });
  const request = { kind: DEVNET_AGREEMENT_KIND, profile: DEVNET_AGREEMENT_PROFILE, artifactKind: 'Agreement', network: NETWORK, owner: buyer.user.wallet.claim, jobId,
    logicalAddress: fixedPriceAgreementLogicalAddress(jobId), contentHash: 'content', envelopeHash: 'envelope', transaction: { content: ['TEST request'] } };
  return w.h.app.services.switchOn.delivery.walletFactoryFor(operationId)().request({ method: 'sendTransaction', params: [request] });
}

/** Binds a live Start to the stored request, as the page's Start does, and returns it. */
export function bindStart(w, buyer, { operationId }) {
  const { switchOn, ops } = w.h.app.services, start = switchOn.starts.issue(ops.get(buyer.accountId, operationId), buyer.wallet);
  assert.equal(switchOn.delivery.bindStart({ operationId, start }), true);
  return start;
}

/** Hands the stored request to the wallet through the real delivery. `start` is a bound Start, by default a new one. */
export function fetchRequest(w, buyer, { operationId }, start = bindStart(w, buyer, { operationId })) {
  return w.h.app.services.switchOn.delivery.claim({ operationId, start, consume: () => {}, mintRelay: () => null });
}
