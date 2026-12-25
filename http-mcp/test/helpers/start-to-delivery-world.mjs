// One buyer's purchase from the order to its payment over the enabled app with the installed client, with restarts, both status
// tools and the counters of everything outside the server. The buyer's key also opens the page's own wallet (page-wallet.mjs).
//
// The routes, sessions, relay, admission, wallet source, journal and recovery are the app's own. The node is a double, and a
// purchase is prepared, sent as an Agreement CREATE through the mounted relay and handed out by the steps of
// declined-payment-world.mjs. The base has no seller package, so nothing in this world answers for a seller.
//
// Import ./lift-purchase-hold.mjs before this module.
import assert from 'node:assert/strict';
import { createPrivateKey, sign } from 'node:crypto';
import { canonicalize, logicalToStorageProgramName } from '@kynesyslabs/dacs';
import { TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import { walletLane, walletLaneKey } from '@kynesyslabs/dacs-client/wallet/durable-journal';
import './tp1-messages.mjs';
import { databaseRows } from './database-rows.mjs';
import { declinedPaymentWorld } from './declined-payment-world.mjs';
import { tokenFrom, toolRaw } from './flows.mjs';
import { publicFetch } from './oauth.mjs';
import { recoveryRow } from './switch-on-world.mjs';
import { act, post, said, tenant } from './two-tenants.mjs';
import { linkOverHttp } from './wallet-link.mjs';

// Loaded after tp1-messages.mjs has given the runtime its page globals.
const { Demos } = await import('../../public/portal/embedded-wallet/demos-runtime.mjs');
// The client exports no subpath for its retained payment proof, so it is loaded by file next to the package entry.
const { purchaseCommitment, sellerCommitmentWitness } = await import(new URL('./dacs/retained-native-lane-proof.mjs', import.meta.resolve('@kynesyslabs/dacs-client')));
const PKCS8_ED25519 = Buffer.from('302e020100300506032b657004220420', 'hex');
const STATUS_TOOLS = ['get_purchase_status', 'verify_deal'];
// The wallet relay answers a page at an https origin only, so the app listens as behind its TLS proxy, with the testnet wallet and
// the page's Start on.
const ORIGIN = 'https://127.0.0.1:9443';
const AT_ORIGIN = { publicOrigin: ORIGIN, mcpUrl: `${ORIGIN}/mcp`, builtinIssuer: `${ORIGIN}/oauth`, trustProxy: true, intentApproval: 'on', embeddedWallet: { writes: 'testnet-tp1' } };

// A wallet with a fresh recovery phrase, in the form the linking and relay helpers sign with.
async function phraseWallet() {
  const demos = new Demos(), mnemonic = demos.newMnemonic();
  await demos.connectWallet(mnemonic, { algorithm: 'ed25519' });
  const address = String(demos.getAddress()).toLowerCase();
  const key = createPrivateKey({ key: Buffer.concat([PKCS8_ED25519, Buffer.from(demos.keypair.privateKey).subarray(0, 32)]), format: 'der', type: 'pkcs8' });
  const signBytes = (bytes) => sign(null, Buffer.from(bytes), key);
  return { mnemonic, wallet: { address, claim: `did:demos:agent:${address.slice(2)}`, publicKeyRaw: Buffer.from(address.slice(2), 'hex'),
    signBytes, signHex: (message) => `0x${signBytes(Buffer.from(message, 'utf8')).toString('hex')}` } };
}

// The Agreement receipt the client saves once it has read the CREATE `hash` back from the chain.
function agreementReceipt({ chainIdentity, writer, hash, nonce }) {
  const contentHash = 'e'.repeat(64), proof = { proofVersion: '1', chainIdentity, writer, operation: 'create', signedTransactionHash: hash, finalityProofHash: 'f'.repeat(64),
    nativeRead: { programName: logicalToStorageProgramName('agreement'), valueHash: contentHash, observedAt: 1 } };
  return { receiptVersion: '1', substrate: 'demos', finalityProfile: 'demos-bft-confirmed-native-read', state: 'finalized', observationDisposition: 'established', logicalAddress: 'agreement',
    nativeAddress: 'stor-fixture', contentHash, transactionRef: { kind: 'demos-storage-program', value: hash }, writer: `did:demos:agent:${writer.slice(2)}`, nonce: String(nonce), observedAt: 1,
    blockRef: { id: 'block', height: '1', timestamp: 1 }, evidence: { kind: 'demos-bft-write-proof-v1', value: Buffer.from(canonicalize(proof)).toString('base64url') } };
}

/**
 * Links the wallet of `user` to the account of `to` once more, through the routes of the link page. No route ends a link today, so
 * the wallet's row is deleted here before that.
 */
export async function relinkWallet(h, { wallet }, to) {
  const { accounts } = h.app.services, before = accounts.walletLinkGeneration(wallet.address), { isError, content, structuredContent } = await toolRaw(h, to, 'start_wallet_link');
  assert.ok(!isError, JSON.stringify(content));
  h.app.db.prepare('DELETE FROM wallets WHERE address = ?').run(wallet.address);
  const { status, body } = await linkOverHttp(h.config.publicOrigin, structuredContent, wallet, { fetchImpl: publicFetch(h) });
  assert.deepEqual([status, body.linked, body.alreadyLinked], [200, true, false], JSON.stringify(body));
  assert.notEqual(accounts.walletLinkGeneration(wallet.address), before);
}

/** Starts the world at an https public origin with one linked buyer. `settings` and `appOptions` are those of the payment world. */
export async function startToDeliveryWorld(t, { settings, appOptions } = {}) {
  // The app reads this object at every start.
  const { mnemonic, wallet } = await phraseWallet(), configured = { ...AT_ORIGIN, ...settings };
  const w = await declinedPaymentWorld(t, { settings: configured, appOptions, async link({ h }) {
    const user = await tenant(h, { wallet });
    return { user, accountId: user.accountId, wallet: wallet.address, mnemonic };
  } });
  const { h, node, buyer } = w, answer = node.fetch;
  // The two answers a wallet needs beside the relay's own reads: the height to sign at, and a network that names its chain.
  node.fetch = async (input, init) => {
    const { message } = (init?.body && JSON.parse(init.body).params?.[0]) || {};
    if (message === 'getLastBlockNumber') { node.calls.push(message); return Response.json({ result: 200, response: 41, require_reply: false, extra: null }); }
    const reply = await answer(input, init);
    if (message !== 'getNetworkInfo') return reply;
    const info = await reply.json();
    info.response.forks.osDenomination.activationHeight = 0;
    info.response.chainIdentity = TP1_APPROVED_IDENTITY_RECORD.chainIdentity;
    return Response.json(info);
  };
  const tool = (name, { id }) => buyer.user.call(name, { operationId: id });
  return Object.assign(w, { t,
    /** Starts the app again over the same files, with every counter kept. `settings`, when given, take the place of the world's own. */
    restartApp({ settings: replaced } = {}) {
      if (replaced) {
        for (const name of Object.keys(configured)) delete configured[name];
        Object.assign(configured, AT_ORIGIN, replaced);
      }
      return w.restart();
    },
    /** The native transfers the node took, in order. */
    ledger: () => [...node.applied.values()].filter(({ content }) => content.type === 'native')
      .map(({ hash, content: { from, to, amount, nonce } }) => ({ hash, from, to, amount: String(amount), nonce })),
    /** What the buyer's client reads with each status tool: `{ status, text }` by tool name. */
    async statusTools(order) {
      const read = {};
      for (const name of STATUS_TOOLS) {
        const { ok, value, text } = await tool(name, order);
        assert.ok(ok, `${name}: ${JSON.stringify(value)}`);
        read[name] = { status: value.status, text };
      }
      return read;
    },
    /** The buyer's cancel through the tool, with its text; a refusal is `{ error }`. */
    async cancelTool(order) {
      const { ok, value, text } = await tool('cancel_wallet_handoff', order);
      return ok ? { cancelled: value.cancelled, status: value.status, text } : { error: value.error };
    },
    /** One purchase route of the page with the order's own token and the buyer's sign-in: `{ status, body }`, also for a refusal. */
    async route({ id, token }, action, given = {}) {
      const headers = { origin: ORIGIN, cookie: buyer.user.jar.header(new URL(ORIGIN)) };
      const { status, body } = await post(h, `/portal/api/purchase/${id}/${action}`, canonicalize({ token, ...given }), headers);
      return { status, body };
    },
    /** Prepares a purchase whose Agreement CREATE is stored and not fetched, with the `content` its wallet is to sign. */
    async issued(key) {
      const { operation: { id }, approvalUrl } = await w.prepare(key);
      return { id, token: tokenFrom(approvalUrl), content: await w.storeCreate({ id }) };
    },
    /** One step of the staged Start or of the CREATE delivery, with the journal capability of a fetched request: `{ status, body }`. */
    async step({ id, token }, action, given = {}) { return said(await act(h, id, action, { token, ...given })); },
    /** Links the buyer's wallet again to the same account, or to the account of `to`. */
    relinkBuyer: (to = buyer.user) => relinkWallet(h, buyer.user, to),
    /** The page's signed answer to the CREATE challenge that `start`, a live Start of `order`, gets: the members of its `claim`. */
    async signedClaim(order, start) {
      const { status, body } = await w.step(order, 'agreement-create/challenge', { start: start.id });
      assert.equal(status, 200, JSON.stringify(body));
      return { challengeId: body.challengeId, signature: buyer.user.wallet.signHex(body.message), feeCeilingOs: body.delivery.feeCeilingOs };
    },
    /** Saves, in the client's form, `status`, the seller's commitment and the receipt of the purchase's own CREATE. Returns them. */
    saveCommitment({ id }, status, more = {}) {
      const { terms, state } = h.app.services.ops.get(buyer.accountId, id), { payee } = terms.seller, { chainIdentity } = terms.domain, { jobId } = terms.protocol;
      const { hash, content: { nonce } } = [...node.applied.values()].find(({ content }) => content.from === buyer.wallet && content.data[1].data?.jobId === jobId);
      const at = new Date().toISOString(), commitment = { signer: terms.seller.claim, contentHash: 'd'.repeat(64), committedAt: at, verifiedAt: at };
      const agreement = { terms: { payee, price: { amountOs: terms.price.amountOs } }, anchorReceipt: agreementReceipt({ chainIdentity, writer: buyer.wallet, hash, nonce }) };
      Object.assign(state.protocol, { stage: 'seller-committed', commitment, agreement, ...more });
      h.app.db.prepare('UPDATE operations SET status = ?, state = ? WHERE id = ?').run(status, JSON.stringify(state), id);
      return { commitment, hash, nonce };
    },
    /** The page's report of the wallet's answer, `{ txHash }` or `{ walletError, walletErrorCode }`. */
    async reportWallet(order, given) {
      const { status, body: reported } = await w.route(order, 'report', given);
      assert.equal(status, 200, JSON.stringify(reported));
      return reported;
    },
    recovery: ({ id }) => recoveryRow(h, id),
    /**
     * Saves beside a handed-out payment what the client's own handoff leaves there: the seller's commitment, the receipt of the
     * Agreement's CREATE, the one-time wallet guard and the CREATE on the wallet's lane. Resolves `{ key, record }` of that lane.
     */
    async retainLane({ id }) {
      const { ops, coordinates, clientJournal } = h.app.services, { status, terms, state } = ops.get(buyer.accountId, id), { chainIdentity } = terms.domain;
      const { commitment, hash, nonce } = w.saveCommitment({ id }, status, { nativePaymentLaneIssued: true });
      const { payloadHash, nonceFence, expectedNonce } = coordinates.get(id);
      ops.record(id, 'payment_handoff', { recheck: state.preparedVerification.evidence.chainMode, commitment: purchaseCommitment(ops.get(buyer.accountId, id)), sellerCommitmentWitness: sellerCommitmentWitness(commitment), payloadHash, nonceFence, expectedNonce });
      ops.record(id, 'protocol_native_wallet_guard_issued', { createHash: hash, createNonce: nonce });
      const key = walletLane({ network: terms.network, chainIdentity, address: buyer.wallet }), record = { stage: 'broadcast-accepted', hash, nonce };
      await clientJournal.put(walletLaneKey(key), record);
      return { key, record };
    },
    /** The saved purchase with its payment coordinates, and the types of its recorded events in order. */
    purchase: ({ id }) => ({ operation: h.app.services.ops.get(buyer.accountId, id), coordinates: h.app.services.coordinates.get(id) }),
    history: ({ id }) => h.app.services.ops.history(id).map(({ type }) => type),
    /** The number of the buyer's last transaction that the node took. */
    nonce: () => Math.max(0, ...[...node.applied.values()].filter(({ content }) => content.from === buyer.wallet).map(({ content }) => content.nonce)),
    /** Every row of the app's database and every entry of the wallet journal, as text for an exact comparison. */
    async saved() {
      return { rows: databaseRows(h.app.db), journal: JSON.stringify(await h.app.services.clientJournal.entries()) };
    } });
}
