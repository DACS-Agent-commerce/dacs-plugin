// One buyer's purchases from the page's Start to the delivery, with the real seller. The enabled app, its routes, relay and Listing
// verifier, the installed client, the served purchase page with its Start and the page's wallet are the shipped ones, and the seller
// is the real command in its own process (real-seller.mjs). Stand-ins: the node of the SDK checkout on this machine, the directory
// fixture that lists the seller's Listing, the redirect of the seller's public address to this machine, and the browser around the page.
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const [{ TESTNET_PROFILE_TP1, TP1_APPROVED_IDENTITY_RECORD, TP1_BASE_REVISION, TP1_PROFILE_ID, TP1_PROFILE_REVISION }, { OFFLINE_AGREEMENT_MODE }, recorderNamespace, { Demos },
  { mountHookedPurchasePage }, { openSignedInPage }, { startLoopbackHttpsProxy }, { switchOnHarness }, { createFakeIndexedDb }, { SELLER_ADDRESS, serveSeller },
  { openServedPage, start }, { createFakeLocks }, { nodeExchange, runningSeller }, { summaryFor }] = await Promise.all([
  import('@kynesyslabs/dacs/wire'), import('@kynesyslabs/dacs-client'), import('@kynesyslabs/dacs-client/purchase/evidence-recorder'), import('../../public/portal/embedded-wallet/demos-runtime.mjs'),
  import('./agreement-request-start.mjs'), import('./https-page-world.mjs'), import('./loopback-https-proxy.mjs'), import('./switch-on-world.mjs'), import('./indexeddb-double.mjs'), import('./seller-connection.mjs'),
  import('./served-start.mjs'), import('./wallet-fence-doubles.mjs'), import('./real-seller.mjs'), import('../fixtures/listings.mjs')]);

// Enough that a raised network fee meets the purchase's fee limit and not the buyer's balance.
const BUYER_DEM = 1000, CHECKS = 20, RECORD_ORDER = 'Record the DACS Agreement order';

/** The operator's enrollment file of the app for `claims`, in a private directory that is removed after the test. */
function enrolledDirectory(t, claims) {
  const directory = mkdtempSync(join(tmpdir(), 'real-seller-app-')), { chainIdentity, pinVersion } = TP1_APPROVED_IDENTITY_RECORD;
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  chmodSync(directory, 0o700);
  const profile = { id: TP1_PROFILE_ID, revision: TP1_PROFILE_REVISION, base: TP1_BASE_REVISION, chainIdentity, pinVersion };
  writeFileSync(join(directory, 'participant-enrollment.json'), JSON.stringify({ format: 'dacs-participant-enrollment/v1',
    entries: claims.map((claim) => ({ claim, profile, modules: { ...TESTNET_PROFILE_TP1.tuple }, evidence: 'test enrollment', revoked: false })) }), { mode: 0o600 });
  return directory;
}

/**
 * Starts the seller and the app with one signed-in buyer. `nodeAnswer`, a member of the result that a test may set, is called as
 * `nodeAnswer({ message, path, data }, ask)` for each request the app makes to the node; what it returns takes the place of the
 * node's Response, and undefined leaves it. `ask()` is the node's own answer. `signed` lists the type of each transaction the buyer's
 * wallet signed.
 */
export async function realSellerWorld(t) {
  const mnemonic = new Demos().newMnemonic(256), signer = new Demos();
  await signer.connectWallet(mnemonic, { algorithm: 'ed25519' });
  const buyerClaim = `did:demos:agent:${signer.getAddress().toLowerCase().slice(2)}`;
  const seller = await runningSeller(t, { publicOrigin: `https://${SELLER_ADDRESS}`, buyerClaim }), { listing, locator, claim } = seller;
  const connection = await serveSeller(t, seller.answer);
  seller.node.credit(signer.getAddress().toLowerCase(), BUYER_DEM);

  const w = { seller, connection, nodeAnswer: null, signed: [], dialogs: null };
  const node = { async fetch(input, init) {
    const call = init?.body ? JSON.parse(init.body).params?.[0] : null;
    const ask = async () => {
      const reply = await nodeExchange(seller.node, input, init);
      if (call?.message !== 'getNetworkInfo') return reply;
      // The testnet node names the height from which amounts are in the small unit, and the wallet signs only with it. The simulated
      // node leaves it out; its amounts are in that unit from the first block.
      const answer = await reply.json();
      answer.response.forks.osDenomination = { activationHeight: 0, ...answer.response.forks.osDenomination };
      return Response.json(answer);
    };
    return await w.nodeAnswer?.({ message: call?.message || call?.extra, path: new URL(String(input)).pathname, data: call?.data }, ask) ?? ask();
  } };
  let h = null;
  const proxy = await startLoopbackHttpsProxy(() => h.origin);
  t.after(() => proxy.close());
  ({ h } = await switchOnHarness(t, { node, settings: { embeddedWallet: { writes: 'testnet-tp1' } }, appOptions: { recorderNamespace },
    env: { DACS_DATA_DIR: enrolledDirectory(t, [claim, buyerClaim]), DACS_PUBLIC_ORIGIN: proxy.origin, DACS_INTENT_APPROVAL: 'on', DACS_TRUST_PROXY: '1' } }));
  h.directory.add(summaryFor(listing, locator), listing);
  const { accountId, address } = await openSignedInPage(t, { h, proxy }, signer);

  class PageDemos extends Demos {
    async connect(url) { this.rpc_url = url; }
    async sign(tx, options) { w.signed.push(tx.content.type); return super.sign(tx, options); }
  }
  const wallet = await openServedPage(t, { publicOrigin: proxy.origin, mnemonic, address, indexedDB: createFakeIndexedDb(), locks: createFakeLocks(), DriverDemos: PageDemos });
  const read = ({ id }) => h.app.services.ops.get(accountId, id);

  return Object.assign(w, { h, address, read, dialogs: wallet.dialogs, protocol: (order) => read(order).state.protocol,
    /** Prepares a purchase of the seller's Listing and opens its page. Resolves `{ id, token, page, has(text), text(), click(text), agree(), check(), checkUntil(done) }`. */
    async order(idempotencyKey) {
      const { operation: { id }, approvalUrl } = await h.app.services.purchases.prepare({ accountId, listingId: listing.listingId, version: listing.listingVersion, seller: claim,
        idempotencyKey, walletAddress: address, protocol: OFFLINE_AGREEMENT_MODE });
      const token = new URL(approvalUrl).hash.slice('#t='.length);
      const page = await mountHookedPurchasePage({ id, token, address, session: wallet.session, startIntent: start });
      const button = (text) => page.flow.querySelectorAll('button').find((node) => node.text === text);
      const order = { id, token, page, has: (text) => Boolean(button(text)), text: () => page.flow.text,
        async click(text) {
          assert.ok(button(text), `the page shows the button ${text}: ${page.flow.text}\n${page.log()}`);
          await button(text).fire('click');
        },
        /**
         * The buyer's way from Start to terms that are ready to approve. The seller answers after its operator has approved, which on a
         * busy machine can be later than the client waits. The page then offers to record the signed order, and that is pressed.
         */
        async agree() {
          await page.clickStart();
          await order.checkUntil(() => read(order).status === 'awaiting_approval', { before: () => (order.has(RECORD_ORDER) ? order.click(RECORD_ORDER) : undefined) });
        },
        check: () => page.clickRecheck(),
        /** Presses the page's re-check until `done()` holds, a limited number of times. `before()` runs ahead of each press. */
        async checkUntil(done, { before } = {}) {
          for (let count = 0; !done(); count += 1) {
            await before?.();
            if (done()) return;
            assert.ok(count < CHECKS, `the purchase stays at ${read(order).status}: ${JSON.stringify(read(order).state.protocol.attempts?.slice(-2))}\n${page.flow.text}\n${page.log()}`);
            await page.clickRecheck();
          }
        } };
      return order;
    },
    /** Runs `during()` while the seller's operator approves what the seller asks. */
    selling: async (during) => (await seller.approving(during)).result,
    /** What the node holds of the buyer's and the seller's purchases: `hashes`, `payments` and `creates`, the setup's Listing apart. */
    ledger: () => seller.node.snapshot(),
    /** Where the seller wrote the delivery of `order`: `{ hash, place }`, its transaction and its address on the chain, or null. */
    delivery(order) {
      const address = `dacs4:deliverable:${read(order).terms.protocol.jobId}`, written = seller.node.writeRecords().find(({ logicalAddress }) => logicalAddress === address);
      return written ? { hash: written.txHash, place: JSON.parse(written.signedTransaction).content.to } : null;
    },
    /** The node's own answer to a read by `path`, or to the call `message` with `data`. */
    askNode: ({ path, message, data }) => (path ? nodeExchange(seller.node, new URL(path, seller.node.rpcUrl))
      : nodeExchange(seller.node, seller.node.rpcUrl, { method: 'POST', body: JSON.stringify({ method: 'nodeCall', params: [{ message, data }] }) })) });
}
