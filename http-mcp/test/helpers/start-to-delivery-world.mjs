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
import { canonicalize } from '@kynesyslabs/dacs';
import { TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import './tp1-messages.mjs';
import { databaseRows } from './database-rows.mjs';
import { declinedPaymentWorld } from './declined-payment-world.mjs';
import { recoveryRow } from './switch-on-world.mjs';
import { post, tenant } from './two-tenants.mjs';

// Loaded after tp1-messages.mjs has given the runtime its page globals.
const { Demos } = await import('../../public/portal/embedded-wallet/demos-runtime.mjs');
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

/** Starts the world at an https public origin with one linked buyer. `settings` are further configuration keys of the app. */
export async function startToDeliveryWorld(t, { settings } = {}) {
  const { mnemonic, wallet } = await phraseWallet();
  const w = await declinedPaymentWorld(t, { settings: { ...AT_ORIGIN, ...settings }, async link({ h }) {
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
    /** Starts the app again over the same files, with every counter kept. */
    restartApp: () => w.restart(),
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
    /** The page's report of the wallet's answer, `{ txHash }` or `{ walletError, walletErrorCode }`. */
    async reportWallet(order, given) {
      const { status, body: reported } = await w.route(order, 'report', given);
      assert.equal(status, 200, JSON.stringify(reported));
      return reported;
    },
    recovery: ({ id }) => recoveryRow(h, id),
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
