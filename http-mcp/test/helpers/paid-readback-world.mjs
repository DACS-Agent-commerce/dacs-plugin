// One Agreement purchase whose payment is out, in the real composition: the enabled app's session builder, the installed
// client and the app's own wallet journal. The purchase is prepared through the app; its terms are the client's own. The
// wallet's signed payment is put into the journal as the relay keeps it, and a scripted node answers for it. Nothing here
// sends: the node records every confirm and broadcast it is asked for in `sent` and refuses it.
//
// Import ./lift-purchase-hold.mjs before this module for a test of what lies behind the purchase hold.
import assert from 'node:assert/strict';
import * as installedClient from '@kynesyslabs/dacs-client';
import { nativeWalletLaneKey } from '@kynesyslabs/dacs-client/wallet/effect-history';
import { TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import { sha256Hex } from '../../src/util/ids.mjs';
import { createApp } from '../../src/app.mjs';
import { createLogger } from '../../src/util/log.mjs';
import { SELLER, admittedSessionWorld, fixtureVerifier, sessionProtocolClient } from './admitted-session.mjs';
import { routedFetch, tp1Node } from './switch-on-world.mjs';

const { chainIdentity: CHAIN, network: NETWORK } = TP1_APPROVED_IDENTITY_RECORD;
const reply = (response, headers) => Response.json({ result: 200, response, require_reply: false, extra: null }, { headers });
/** The block the scripted node includes the payment in. */
export const PAID_BLOCK = 41;

/**
 * tp1Node() with the answers `status`, `tx` and `block` for one payment, and `networkInfo` when it is set. `asked` lists the payment reads, `sent` every
 * confirm or broadcast, `headers` are put on each answer of a payment read, and `during(message, signal)` runs before each.
 */
export function paymentNode(options) {
  const node = Object.assign(tp1Node(options), { asked: [], sent: [], headers: {}, status: null, tx: null, block: null }), base = node.fetch;
  node.fetch = async (input, init) => {
    const call = init.body === undefined ? {} : JSON.parse(init.body).params?.[0] ?? {}, { message, data } = call;
    if (call.extra !== undefined) {
      node.sent.push(call.extra);
      throw new Error(`the node was asked for ${call.extra}`);
    }
    const answers = { getTransactionStatus: () => node.status, getTxByHash: () => node.tx, ...(data?.blockNumber === node.block?.number ? { getBlockByNumber: () => node.block } : {}),
      ...(node.networkInfo ? { getNetworkInfo: () => node.networkInfo } : {}) };
    if (!node.status || !Object.hasOwn(answers, message)) return base(input, init);
    node.asked.push(message);
    await node.during?.(message, init.signal);
    return reply(answers[message](), node.headers);
  };
  return node;
}

/** The native payment of `amountOs` from `wallet` to `payee` at `nonce`, signed by that wallet in the wallet SDK's order: the reference block comes last. */
export function signedPayment({ wallet, payee, amountOs, nonce = 1 }) {
  const edit = (type, operation, account, amount) => ({ type, operation, isRollback: false, account, txhash: '', amount });
  const content = { type: 'native', from: wallet.address, to: payee, amount: amountOs, data: ['native', { nativeOperation: 'send', args: [payee, amountOs] }], nonce, timestamp: Date.now(),
    transaction_fee: { network_fee: '1000000000', rpc_fee: '0', additional_fee: '0', rpc_address: null }, from_ed25519_address: wallet.address,
    gcr_edits: [edit('balance', 'remove', wallet.address, amountOs), edit('balance', 'add', payee, amountOs), edit('nonce', 'add', wallet.address, 1)], reference_block: PAID_BLOCK - 2 };
  const text = JSON.stringify(content);
  return { hash: sha256Hex(text), content, signature: { type: 'ed25519', data: wallet.signHex(sha256Hex(text)).slice(2) } };
}

/** Resolves once `done()` is true; throws after 20 seconds. */
export async function until(done) {
  for (const end = Date.now() + 20_000; !done(); await new Promise((resolve) => { setTimeout(resolve, 20); })) assert.ok(Date.now() < end, 'the awaited state did not come');
}

/** The answers of a node that included `signed` in `blockNumber`: `{ status, tx, block }`. */
export const includedAnswers = (signed, blockNumber = PAID_BLOCK) => ({ status: { state: 'included', blockNumber }, tx: { ...structuredClone(signed), status: 'confirmed', blockNumber },
  block: { number: blockNumber, status: 'confirmed', hash: 'b'.repeat(64), content: { ordered_transactions: [signed.hash], timestamp: Math.floor(Date.now() / 1000) } } });

/**
 * Starts the app, prepares one purchase of a linked buyer and puts it where its payment is out. `reported: false` leaves
 * the hash unreported, as after a lost broadcast answer; `retained: false` keeps no signed copy in the journal, `retained: 'lane'` only the wallet lane's. `signed`
 * replaces the payment, and its payer is then linked in place of the buyer's own wallet; `terms` changes the saved terms, and `delivery` stands in for the client's step after settlement,
 * so `deliveries` counts how often that step starts. Resolves the world with `signed`, `verify()` (the page's recheck),
 * `state()`, what is kept of the purchase and of its wallet, `outcomes()`, the logged outcomes of the check after a restart,
 * `restart(after)`, which restarts the app, calls `after` and resolves the next outcome, and `secondServer(logs)`, which
 * starts another app on the same data folder. With `client.held` set to true the client answers as a package held as a whole; with
 * `client.verifyDeal(read, request)` set, every readback of a payment answers what that gives; with `client.transportRefusal` set,
 * a buyer session that opens then gets that refusal in place of its seller transport.
 */
export async function paidPurchase(t, { node = paymentNode(), reported = true, retained = true, signed: given, terms: changeTerms, settings, configure, fetchImpl, nodeWalletNamespace, delivery, client = {} } = {}) {
  const deliveries = [];
  const recheck = async (operation) => { deliveries.push(operation.id); await delivery?.(operation); return operation; };
  const base = { ...installedClient, createPurchaseService(options) {
    const service = installedClient.createPurchaseService(client.held ? { ...options, passiveOnly: true } : options);
    return client.verifyDeal ? { ...service, verifyDeal: async (request) => client.verifyDeal(service.verifyDeal, request) } : service;
  }, createSourceDemoSellerTransport(options) {
    if (client.transportRefusal) throw client.transportRefusal;
    return installedClient.createSourceDemoSellerTransport(options);
  } };
  const purchaseClientNamespace = sessionProtocolClient(base, { recheck });
  const w = await admittedSessionWorld(t, { node, settings, configure, ...(nodeWalletNamespace ? { nodeWalletNamespace } : {}), appOptions: { purchaseClientNamespace, ...(fetchImpl ? { fetchImpl } : {}) } });
  const services = () => w.h.app.services, buyer = await w.linkBuyer();
  if (given) {
    w.h.app.db.prepare('DELETE FROM wallets WHERE address = ?').run(buyer.wallet);
    services().accounts.linkWallet({ accountId: buyer.accountId, address: buyer.wallet = given.content.from, challengeId: 'recorded-payer' });
  }
  const { prepared, journal, sourceCapability } = await w.openSession(buyer), { accountId, wallet } = buyer, operationId = prepared.id;
  const terms = changeTerms?.(prepared.terms) ?? prepared.terms;
  const signed = given ?? signedPayment({ wallet: buyer.user.wallet, payee: SELLER.address, amountOs: prepared.terms.price.amountOs });
  const state = { ...services().ops.get(accountId, operationId).state };
  // The purchase kept its seller's commitment before the payment was handed out.
  state.protocol = { ...state.protocol, commitment: { contentHash: 'c'.repeat(64), signer: SELLER.claim, committedAt: new Date().toISOString() } };
  w.h.app.db.prepare('UPDATE operations SET status = ?, terms = ?, state = ? WHERE id = ?').run(reported ? 'broadcast_reported' : 'payment_handoff', JSON.stringify(terms), JSON.stringify(state), operationId);
  const { nonce } = signed.content, payload = { content: { ...signed.content, gcr_edits: undefined, reference_block: undefined, from_ed25519_address: undefined } };
  services().coordinates.save({ operationId, kind: 'dem-transfer', network: terms.network, from: wallet, nonceFence: nonce - 1, expectedNonce: nonce, target: terms.seller.payee, amountOs: terms.price.amountOs, payload });
  if (reported) assert.equal(services().coordinates.reportHash(operationId, signed.hash), true);
  const lane = nativeWalletLaneKey({ network: NETWORK, chainIdentity: CHAIN }, wallet), intent = `devnet/native-transfer/${signed.hash}`;
  if (retained) {
    const row = { hash: signed.hash, nonce, stage: 'broadcast-accepted', signedTransaction: structuredClone(signed), networkBinding: await sourceCapability.observeBinding() };
    for (const key of retained === 'lane' ? [lane] : [intent, lane]) await journal.put(key, row);
  }
  Object.assign(node, includedAnswers(signed));
  services().switchOn.reserveEffectIds({ operationId, accountId, wallet, effect: 'protocolRecheck' });
  const outcomes = (logs = w.h.logs) => logs.map((line) => JSON.parse(line)).filter(({ event }) => event === 'purchase_restart_readback').map(({ outcome }) => outcome);
  return { w, node, buyer, accountId, wallet, operationId, signed, lane, intent, deliveries, services, outcomes,
    async restart(after) {
      const seen = outcomes().length;
      await w.restart();
      after?.();
      await until(() => outcomes().length > seen);
      return outcomes().at(-1);
    },
    async secondServer(logs) {
      const app = await createApp({ config: w.h.config, logger: createLogger({ level: 'debug', sink: (line) => logs.push(line) }), fetchImpl: routedFetch(node), purchaseClientNamespace, listingVerifierFactory: () => fixtureVerifier() });
      t.after(() => app.close());
      return app;
    },
    verify: (txHash = reported ? undefined : signed.hash) => services().purchases.verifyDeal({ accountId, operationId, attachOnly: true, ...(txHash ? { txHash } : {}) }),
    async state() {
      const coords = services().coordinates.get(operationId), kept = services().clientJournal;
      return { status: services().ops.get(accountId, operationId).status, hash: coords.reportedTxHash, verified: Boolean(coords.verifiedAt), chainMode: coords.observation?.chainMode ?? null,
        lane: (await kept.get(lane))?.stage ?? null, blocked: services().coordinates.unresolvedForSender(wallet, '', ['payment_handoff', 'broadcast_reported', 'payment_uncertain']).length > 0 };
    } };
}
