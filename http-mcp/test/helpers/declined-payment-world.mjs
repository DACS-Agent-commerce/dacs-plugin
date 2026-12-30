// One buyer's purchases from the payment handoff on, over the enabled app with the installed client. The routes, buyer
// sessions, relay, signed admission, wallet source and journal are the app's own. The test's are the node, the buyer's wallet
// and the step that hands a payment out: one transaction that saves it with the app's own relay capability and payment grant.
//
// Import ./lift-purchase-hold.mjs before this module.
import assert from 'node:assert/strict';
import { PURPOSES } from '../../src/wallet/challenges.mjs';
import { RELAY_PHASES } from '../../src/wallet/relay-access.mjs';
import { createSignedLaneReader } from '../../src/wallet/signed-relay-admission.mjs';
import { transaction } from '../../src/store/database.mjs';
import { admittedSessionWorld } from './admitted-session.mjs';
import { TEST_FEE_LIMIT } from './fee-limits.mjs';
import { tokenFrom, toolRaw } from './flows.mjs';
import { saveSessionEnd } from './session-end.mjs';
import { buyerRequests, createRequest, fee, finish, lane, signedNode } from './signed-relay-world.mjs';
import { postJson } from './switch-on-world.mjs';

// The client exports no subpath for these two, so they are loaded by file next to the package entry.
const clientFile = (path) => import(new URL(path, import.meta.resolve('@kynesyslabs/dacs-client')));
const { buildNativeTransferPayload } = await clientFile('./dacs/wallet-transactions.mjs');
const { nativePayloadDigest } = await clientFile('./wallet/payload-helpers.mjs');

const BALANCE_OS = '1000000000000';
const LATE_LEASE = 'a'.repeat(32);
const ACTIVE = { activated: true, activationHeight: 0 }, INACTIVE = { activated: false, activationHeight: null };
export const NETWORK_INFO = { chainId: 1, nodeVersion: { version: '1.0.0-rc.33' },
  forks: { osDenomination: ACTIVE, signatureDomain: INACTIVE, referenceBlockRoom10: ACTIVE, nonceEnforcement: ACTIVE, nonceIntegrity: INACTIVE } };
// The number of the last transaction of `address` that this node took. One that failed (`node.failed`, by hash) used no number.
const nonceOf = (node, address) => Math.max(0, ...[...node.applied.values()].filter(({ hash, content }) => content.from === address && !node.failed.has(hash)).map(({ content }) => content.nonce));
const answered = (response) => Response.json({ result: 200, response, require_reply: false, extra: null });

// The four edits and the fee the wallet adds to a payment it signs, in the wallet SDK's order: the reference block comes last.
function signedContent(content) {
  const { from, to, amount } = content, edit = (type, operation, account, value) => ({ type, operation, isRollback: false, account, txhash: '', amount: value });
  return { ...content, transaction_fee: fee(), from_ed25519_address: from,
    gcr_edits: [edit('balance', 'remove', from, amount), edit('balance', 'add', to, amount), edit('balance', 'remove', from, '1000000000'), edit('nonce', 'add', from, 1)], reference_block: 41 };
}

/**
 * Starts the app over a node double that counts the buyer's transactions, and links one buyer. `counts` holds the payment
 * dialogs and transaction signatures of the wallet double, and `relayed` its relay requests for payments with their answers.
 * `beside`, a world this function made, links another buyer to that world's app and node instead of starting its own.
 * `settings` overrides keys of the app's configuration, `appOptions` are further options of the app it starts, and `link(world)`
 * resolves the linked buyer in place of `world.linkBuyer()`. `node.failed` holds the hashes of the included transactions that
 * the node shows as failed. `node.networkInfo`, when set, is its answer about the network in place of `NETWORK_INFO`.
 */
export async function declinedPaymentWorld(t, { beside = null, settings = {}, appOptions = {}, link = (world) => world.linkBuyer() } = {}) {
  const node = beside?.node ?? Object.assign(signedNode(), { reads: [], failed: new Set() }), scripted = node.fetch;
  const world = beside ? { ...beside } : await admittedSessionWorld(t, { node, settings, appOptions }), { h } = world;
  // admittedSessionWorld answers every nonce read with 0; this node answers its own count, and the reads it has no script for.
  if (!beside) node.fetch = async (input, init) => {
    const { message, data } = (init?.body && JSON.parse(init.body).params?.[0]) || {};
    if (message === 'getAddressInfo') return answered({ balance: BALANCE_OS });
    if (message === 'getAddressNonce') { node.calls.push(message); return answered(nonceOf(node, data.address)); }
    // As version 1.0.0-rc.33 answers before its number fork: a listed transaction never runs again, and one that failed is named so.
    if (message === 'getNetworkInfo') { node.calls.push(message); return answered(node.networkInfo ?? NETWORK_INFO); }
    if (message === 'getTransactionStatus' && node.failed.has(data.hash)) { node.calls.push(message); return answered({ state: 'failed', blockNumber: 1 }); }
    if (message === 'getTxByHash' && node.failed.has(data.hash)) { node.calls.push(message); return answered({ ...node.applied.get(data.hash), status: 'failed', blockNumber: 1 }); }
    return scripted(input, init);
  };
  const buyer = await link(world), { accountId, user: { wallet } } = buyer, { address } = wallet;
  const services = () => h.app.services, sdk = () => services().switchOn, portal = () => sdk().routeInputs.portal;
  const unsigned = buyerRequests({ wallet: () => wallet, clock: { now: () => Date.now() }, origin: () => h.origin, publicOrigin: h.config.publicOrigin });
  // Each relay request carries the buyer's own sign-in, as from the buyer's page.
  const signedIn = () => ({ ...unsigned.header(), authorization: `Bearer ${buyer.user.token()}` });
  const requests = { ...unsigned, post: (path, body, options) => unsigned.post(path, body, { headers: signedIn(), ...options }) };
  const counts = { dialogs: 0, signatures: 0 }, relayed = [];
  async function post(path, body, options) {
    const { status, body: answer } = await requests.post(path, body, options);
    relayed.push([body.phase ?? body.params[0].extra, status, ...(status === 200 ? [] : [answer.error])]);
    return { status, body: answer };
  }
  const read = ({ id }) => services().ops.get(accountId, id);

  // Mints a capability and, with signed admission, its grant with the app's own stores, inside the caller's transaction.
  function granted(id, grant) {
    const relay = portal().relayAccess.mint({ operationId: id, phases: RELAY_PHASES });
    if (portal().signedAdmission) grant(portal().signedAdmission, { operationId: id, relay });
    return relay;
  }

  // Stores the purchase's one Agreement CREATE as the request its wallet has not fetched. Resolves what that wallet is to sign.
  async function storeCreate({ id }) {
    const { ops } = services(), { terms, state } = ops.get(accountId, id), { jobId, transportBinding } = terms.protocol;
    const { request, content } = createRequest({ w: { transportBinding }, wallet }, { jobId, nonce: nonceOf(node, address) + 1 }), planned = { plan: { agreementHash: request.contentHash } };
    ops.transition(id, 'agreement_pending', 'agreement_pending', { event: 'TEST_agreement_planned', state: { protocol: { ...state.protocol, stage: 'agreement-signing', planned } } });
    sdk().reserveEffectIds({ operationId: id, accountId, wallet: address, effect: 'agreementSubmit' });
    const stored = await sdk().delivery.walletFactoryFor(id)().request({ method: 'sendTransaction', params: [request] }, TEST_FEE_LIMIT);
    assert.equal(stored.error.code, 'outcome_unknown', JSON.stringify(stored));
    return content;
  }

  // The wallet's part once the CREATE `content` was fetched: signed, sent through the mounted relay, read back and recorded.
  async function sendFetched({ relayAccess, delivery: { id: deliveryId } }, content) {
    const steps = lane({ ...requests, wallet }, relayAccess), tx = requests.signTx(content);
    await finish({ steps, tx, leaseId: await steps.lease() });
    const { disposition } = await portal().signedTransport.binding({ phase: 'readback', address, hash: tx.hash });
    assert.equal(disposition, 'included');
    sdk().delivery.appendEvent({ deliveryId, kind: 'browser-stage', body: { stage: 'broadcast-accepted', hash: tx.hash, nonce: content.nonce, lane: 'lane',
      record: { stage: 'broadcast-accepted', signedTransaction: tx } } });
  }

  // The whole CREATE of a purchase, with a Start and a fetch from the app's own stores.
  async function sendCreate({ id }) {
    const content = await storeCreate({ id }), { delivery, starts } = sdk(), start = starts.issue(services().ops.get(accountId, id), address);
    assert.equal(delivery.bindStart({ operationId: id, start }), true);
    await sendFetched(delivery.claim({ operationId: id, start, consume() {},
      mintRelay: () => granted(id, (admission, input) => admission.grantCreate({ ...input, issuer: 'claim' })) }), content);
  }

  // Stands in for the handoff answer: the approval, the saved payment, the status, the capability and the grant commit together.
  function handOut({ id }) {
    const { ops, coordinates, challenges } = services(), { db } = h.app, { terms, termsHash } = read({ id }), { payee } = terms.seller, { amountOs } = terms.price;
    const nonceFence = nonceOf(node, address), expectedNonce = nonceFence + 1;
    const payload = buildNativeTransferPayload({ from: address, to: payee, amountOs, nonce: expectedNonce, timestamp: Date.now(), encoding: h.config.demAmountEncoding });
    const { challengeId, message } = challenges.issue({ purpose: PURPOSES.APPROVE_PURCHASE, address, accountId, binding: { operation: id } }), signature = wallet.signHex(message);
    saveSessionEnd(db, id);
    const proof = portal().signedAdmission?.preparePaymentGrant({ operationId: id });
    const relay = transaction(db, () => {
      challenges.verifyAndConsume({ challengeId, purpose: PURPOSES.APPROVE_PURCHASE, expectedBinding: { operation: id }, signature, consumedBy: id });
      db.prepare('INSERT INTO approvals VALUES (?, ?, ?, ?, ?, ?, ?)').run(`approval-${id}`, id, challengeId, address, termsHash, signature, new Date().toISOString());
      const { payloadHash } = coordinates.save({ operationId: id, kind: 'dem-transfer', network: terms.network, from: address, nonceFence, expectedNonce, target: payee, amountOs, payload });
      ops.transition(id, 'agreement_pending', 'payment_handoff', { data: { nonceFence, expectedNonce, payloadHash } });
      return granted(id, (admission, input) => admission.grantPayment({ ...input, proof }));
    });
    return { payload, relay };
  }

  /** Prepares a purchase and sends its Agreement CREATE. Without signed admission no CREATE is sent. `asked` overrides arguments of the prepare. */
  async function agreed(key, asked) {
    const { operation: { id }, approvalUrl } = await prepare(key, asked);
    if (portal().signedAdmission) await sendCreate({ id });
    return { id, approvalUrl };
  }

  /** Hands the payment of an agreed purchase to the wallet. */
  async function payable({ id, approvalUrl }) {
    const { payload, relay } = handOut({ id }), { content } = payload;
    const transfer = { nonce: content.nonce, to: content.to, amountOs: content.amount, payloadDigest: await nativePayloadDigest(content) };
    return { id, token: tokenFrom(approvalUrl), payload, content, transfer, relay, steps: lane({ post, wallet }, relay) };
  }

  const handedOut = async (key) => payable(await agreed(key));

  const prepare = (key, asked = {}) => services().purchases.prepare({ ...world.prepareArgs(buyer, key), ...asked });
  const portalPost = async ({ id, token }, action, body) => {
    const answer = await postJson(h, `/portal/api/purchase/${id}/${action}`, { token, ...body });
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    return answer.body;
  };

  /**
   * The wallet double pays `order` as the page's wallet does: the fee read, the dialog, bind, signature, signing, confirmation,
   * claim and broadcast. It ends after the step `last`, and at the first step that `fails` names or the relay refuses. Resolves
   * `{ hash, refused }`: the signed payment's hash once there is one, and that step's `[step, status, code]`. `inDialog` runs
   * while the dialog is open, and `whileSigned` between the signature and the confirmation, while this wallet holds the node connection.
   */
  async function pay({ content, transfer, steps }, { last = 'broadcastTx', fails = null, inDialog, whileSigned } = {}) {
    const paid = { hash: undefined, refused: null };
    let tx, binding, leaseId, confirmation;
    const relay = (request, keep = () => {}) => async () => {
      const { status, body } = await request();
      if (status === 200) keep(body);
      return status === 200 ? null : [status, body.error];
    };
    const acts = { fee: async () => { await node.fetch('https://node.test/', { body: JSON.stringify({ params: [{ message: 'getNetworkParameters' }] }) }); },
      dialog: async () => { counts.dialogs += 1; await inDialog?.(); },
      bind: relay(() => steps.bind(), (body) => { ({ binding } = body); }),
      signature: relay(() => steps.signature(binding, transfer), (body) => { ({ leaseId } = body); }),
      sign: async () => { counts.signatures += 1; tx = requests.signTx(signedContent(content)); paid.hash = tx.hash; await whileSigned?.(); },
      confirmTx: relay(() => steps.confirm(tx), (body) => { confirmation = body; }),
      claim: relay(() => steps.claim(leaseId, tx.hash)),
      broadcastTx: relay(() => steps.broadcast(confirmation)) };
    for (const [step, act] of Object.entries(acts)) {
      const refused = await act() ?? (fails?.step === step ? [null, fails.code] : null);
      if (refused) return { ...paid, refused: [step, ...refused] };
      if (step === last) break;
    }
    return paid;
  }

  /** Sends every signed request a wallet can make for `order`, each with fresh authentication and bytes signed for it. */
  async function lateRequests({ id, content, transfer, steps, relay }) {
    const { live } = portal().relayAccess.admit({ presented: relay.capability, wallet: address, phase: 'bind' });
    assert.equal(live, true, 'the capability itself is still valid');
    const tx = requests.signTx(signedContent(content)), binding = read({ id }).terms.protocol.transportBinding;
    return Promise.all([steps.bind(), steps.signature(binding, transfer), steps.claim(LATE_LEASE, tx.hash), steps.confirm(tx),
      steps.broadcast({ result: 200, response: { data: { valid: true, transaction: tx } } })]);
  }

  const payments = (list) => list.filter(({ content }) => content.type === 'native').map(({ hash }) => hash);
  return Object.assign(world, { buyer, counts, relayed, agreed, payable, handedOut, handOut, prepare, storeCreate, sendFetched, pay, lateRequests,
    /** Everything a payment leaves outside the server: dialogs, signatures, relay requests and what the node got, by hash. */
    seen: () => ({ ...counts, relayed: relayed.length, confirms: payments(node.confirms), broadcasts: payments(node.broadcasts) }),
    status: (order) => read(order).status,
    events: ({ id }, type) => services().ops.history(id).filter((event) => event.type === type).map(({ data }) => data),
    coordinates: ({ id }) => services().coordinates.get(id),
    /** The page's report that the wallet stopped with `code`. */
    report: (order, code) => portalPost(order, 'report', { walletError: `TEST ${code}`, walletErrorCode: code }),
    /** The page's report of the payment's hash. */
    reportHash: (order, txHash) => portalPost(order, 'report', { txHash }),
    recheck: (order) => portalPost(order, 'protocol/recheck'),
    /** The page's read of the purchase. */
    view: (order) => portalPost(order, 'view'),
    /** The status the buyer's client reads. */
    async readStatus({ id }) {
      const { isError, content, structuredContent } = await toolRaw(h, buyer.user, 'get_purchase_status', { operationId: id });
      assert.ok(!isError, JSON.stringify(content));
      return structuredContent.status;
    },
    /** The buyer's cancel through the tool: its `{ cancelled, status }`. */
    async cancel({ id }) {
      const { isError, content, structuredContent } = await toolRaw(h, buyer.user, 'cancel_wallet_handoff', { operationId: id });
      assert.ok(!isError, JSON.stringify(content));
      return { cancelled: structuredContent.cancelled, status: structuredContent.status };
    },
    /** What the session's own protocol reads about the payment of `order` in the relay's lane. */
    laneOf: ({ id }) => world.captured.protocols.at(-1).dacsProtocol.signedLane({ operationId: id, kind: 'native' }),
    /** What the app's own reader says about the payment of `order` in the relay's lane. */
    laneOfApp: ({ id }) => createSignedLaneReader({ db: h.app.db })({ operationId: id, kind: 'pay' }),
    /** The session protocol's own cancel of the payment, which the client calls before it marks the purchase cancelled. */
    cancelAtSource(order) {
      const { protocol } = world.captured.serviceOptions.at(-1), coordinates = services().coordinates.get(order.id);
      return protocol.cancelNativePayment(read(order), coordinates, nonceOf(node, address));
    } });
}
