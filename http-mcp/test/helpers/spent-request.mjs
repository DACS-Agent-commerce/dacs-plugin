// A node that shows what became of the account number of a fetched Agreement request, over the node of a `releaseWorld`, and the steps
// a buyer takes on the page of such a purchase.
import assert from 'node:assert/strict';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import * as installedClient from '@kynesyslabs/dacs-client';
import { bindStart, strandedAgreement } from './stranded-agreement.mjs';

const OTHER = '0x' + '7'.repeat(64);
export const NETWORK_INFO = { forks: { osDenomination: { activated: true }, signatureDomain: { activated: false } } };

/** A transaction of `wallet` with the account number `nonce`, signed with the key of `signer`. `content` replaces members of its content. */
export function signedTransfer(wallet, nonce, { signer = wallet, content: replaced = {} } = {}) {
  const content = { type: 'native', from: wallet.address, from_ed25519_address: wallet.address, to: OTHER, amount: '1',
    data: ['native', { nativeOperation: 'send', args: [OTHER, '1'] }], nonce, timestamp: 1_800_000_000_000, transaction_fee: { network_fee: '1', rpc_fee: '1', additional_fee: '0' }, ...replaced };
  const hash = sha256Hex(JSON.stringify(content));
  return { hash, content, signature: { type: 'ed25519', data: signer.signHex(hash) } };
}

/**
 * Lets the node of `w` answer the reads that prove a request spent. `chain.rows` are its included transactions, newest first, each
 * with its `blockNumber` and `status`; `chain.height` is the block of its address read and `chain.records` what stands at an address.
 * `chain.answers[message]`, when set, turns the answer of that read into another one, and `chain.before[message]` runs before it.
 * `chain.reads` lists these reads.
 */
export function chainOver(w) {
  // The world opens an evidence reader beside each new source. A proof opens its sources with one admission, which has its reader then.
  const { beforeSource } = w.hooks, opened = new Set();
  w.hooks.beforeSource = async options => {
    if (opened.has(options.admission)) return;
    opened.add(options.admission);
    await beforeSource?.(options);
  };
  const answer = w.node.fetch, chain = { rows: [], height: 20, records: {}, answers: {}, before: {}, reads: [],
    /** Includes `transaction` in a block of its own. */
    include(transaction, blockNumber = 15) { chain.rows.unshift({ ...transaction, blockNumber, status: 'confirmed' }); return transaction; } };
  const rowOf = hash => chain.rows.find(row => row.hash === hash) ?? null;
  const served = {
    getTransactionHistory: ({ address }) => chain.rows.filter(({ content }) => content.from === address),
    getTxByHash: ({ hash }) => rowOf(hash),
    getTransactionStatus({ hash }) {
      const row = rowOf(hash), committedIn = row?.blockNumber + 1;
      return row ? { state: 'included', blockNumber: row.blockNumber, checkedThroughBlock: Math.max(chain.height, committedIn), resultCommittedInBlock: committedIn } : { state: 'unknown' };
    },
    getNetworkInfo: () => NETWORK_INFO,
    getStorageProof: ({ storageAddresses }) => ({ anchor: 'a'.repeat(64), anchorParent: 'b'.repeat(64), asOfBlock: chain.height,
      proofs: storageAddresses.map(storageAddress => ({ storageAddress, record: chain.records[storageAddress] ?? null, siblings: [], terminal: null })) }),
  };
  w.node.fetch = async (input, init) => {
    const { message, data } = JSON.parse(init.body).params?.[0] ?? {};
    if (!Object.hasOwn(served, message)) return answer(input, init);
    chain.reads.push(message);
    await chain.before[message]?.(data);
    const response = structuredClone(served[message](data)), change = chain.answers[message];
    return Response.json({ result: 200, require_reply: false, extra: null, response: change ? change(response) : response });
  };
  return chain;
}

/** Posts to a route on the page of a purchase. Resolves the status with the members of the answer. */
export async function post(w, { operationId, token }, route, body = {}) {
  const response = await fetch(`${w.h.origin}/portal/api/purchase/${operationId}/${route}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: canonicalize({ token, ...body }) });
  return { http: response.status, ...await response.json() };
}

/** A purchase of `buyer` whose saved request its wallet fetched over the two routes. `claim` is the answer of the fetch, `request` the request. */
export async function fetchedPurchase(w, buyer, options = {}) {
  const purchase = await strandedAgreement(w, buyer, { read: null, ...options }), start = bindStart(w, buyer, purchase);
  const challenge = await post(w, purchase, 'agreement-create/challenge', { start: start.id });
  assert.equal(challenge.http, 200, JSON.stringify(challenge));
  const claim = await post(w, purchase, 'agreement-create/claim', { challengeId: challenge.challengeId, signature: buyer.user.wallet.signHex(challenge.message), feeCeilingOs: challenge.delivery.feeCeilingOs });
  assert.equal(claim.http, 200, JSON.stringify(claim));
  const request = JSON.parse(Buffer.from(claim.request, 'base64'));
  return { ...purchase, claim, start, request, planned: request.transaction.content.nonce, address: request.transaction.content.to };
}

/** The ways a buyer comes back to a fetched purchase: the No on its page, a check of it, and the next purchase of the same wallet. */
export const TRIES = {
  'a No': (w, _buyer, purchase) => post(w, purchase, 'decline', { page: 'agreement' }),
  async 'a check'(w, _buyer, purchase) {
    for (;;) {
      const view = await post(w, purchase, 'protocol/recheck');
      if (view.http !== 200 || !view.poll.pending) return view;
    }
  },
  // The client refuses it while another purchase of the account is open and unpaid.
  'the next purchase': (w, buyer) => w.nextPrepare(buyer).then(walletRelease => ({ http: 200, walletRelease }), ({ code }) => ({ http: 200, refused: code })),
};

/** The installed client, except that a request which the host calls `retired` is as good to it as one that no wallet fetched. */
export const takesRetired = { ...installedClient, createProtocolPurchases(options) {
  const { dacsProtocol } = options, { walletAgreement } = dacsProtocol ?? {};
  if (!walletAgreement?.readAgreementDelivery) return installedClient.createProtocolPurchases(options);
  const readAgreementDelivery = args => {
    const record = walletAgreement.readAgreementDelivery(args);
    return record.delivery?.state === 'retired' ? { ...record, delivery: { ...record.delivery, state: 'issued' } } : record;
  };
  return installedClient.createProtocolPurchases({ ...options, dacsProtocol: { ...dacsProtocol, walletAgreement: { ...walletAgreement, readAgreementDelivery } } });
} };

/** Moves the app's time past the longest pause between two tries. */
export const wait = (w, ms = 61_000) => { w.clock.at = (w.clock.at ?? Date.now()) + ms; };
/** The bodies of the retirement events of a purchase. */
export const marks = (w, purchase) => w.h.app.db.prepare("SELECT body FROM agreement_create_events WHERE delivery_id = ? AND kind = 'retirement' ORDER BY seq")
  .all(w.delivered(purchase).delivery_id).map(({ body }) => JSON.parse(body));
