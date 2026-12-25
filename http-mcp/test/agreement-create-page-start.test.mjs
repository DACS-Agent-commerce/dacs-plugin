// End-to-end fresh Start from the purchase page's button through the real Start routes, real Agreement creation stage,
// real stores, simulated TP-1 node and simulated delegated seller to payment eligibility, followed by a second purchase on
// the same wallet over the released lane record. No payment is approved or signed.
import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const [
  { TESTNET_PROFILE_TP1, TP1_APPROVED_IDENTITY_RECORD, TP1_BASE_REVISION, TP1_PROFILE_ID, TP1_PROFILE_REVISION },
  { OFFLINE_AGREEMENT_MODE },
  recorderNamespace,
  { createDescriptorStore },
  { Demos },
  { createDelegatedSeller, createTp1NodeDouble, deferred, mountHookedPurchasePage },
  { openSignedInPage },
  { startLoopbackHttpsProxy },
  { switchOnHarness },
  { createFakeIndexedDb },
  { serveSeller },
  { openServedPage, start },
  { createFakeLocks },
] = await Promise.all([
  import('@kynesyslabs/dacs/wire'),
  import('@kynesyslabs/dacs-client'),
  import('@kynesyslabs/dacs-client/purchase/evidence-recorder'),
  import('../public/portal/agreement-create-descriptor.mjs'),
  import('../public/portal/embedded-wallet/demos-runtime.mjs'),
  import('./helpers/agreement-request-start.mjs'),
  import('./helpers/https-page-world.mjs'),
  import('./helpers/loopback-https-proxy.mjs'),
  import('./helpers/switch-on-world.mjs'),
  import('./helpers/indexeddb-double.mjs'),
  import('./helpers/seller-connection.mjs'),
  import('./helpers/served-start.mjs'),
  import('./helpers/wallet-fence-doubles.mjs'),
]);

const isCanonicalIso = (value) => typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(Date.parse(value)).toISOString() === value;
const RECHECK_NOTE_TEXT = 'Pressing “Re-check DACS steps” may continue an order that was already started. It does not send a payment, and your wallet asks you before it signs anything.';
const waitForReach = (reached, pending, page, diag) => Promise.race([
  reached.promise,
  pending.then(() => { throw new Error(`click settled before hold was reached; page log: ${page.log()}; diag: ${diag?.()}`); }),
]);

test('one fresh Start from the page button queues the delivery before any claim, completes Agreement CREATE to payment eligibility, and a second purchase proceeds over the released lane record with no payment signed', async (t) => {
  const clock = { now: () => Date.now() };
  const node = createTp1NodeDouble(clock);
  let capturedAdmission = null;
  const seller = createDelegatedSeller({ clock, node, getAdmission: () => capturedAdmission });
  const { refused } = await serveSeller(t, seller.answer);

  const purchasePosts = [];
  const journalPosts = [];
  const relayPosts = [];
  const holdSign = { active: false, reached: deferred(), release: deferred() };

  async function exchange(request, onward) {
    const { path, headers, body } = request, text = body.toString();
    const answer = await onward();
    const replyText = answer.body.toString();
    if (path.startsWith('/portal/api/purchase/')) {
      purchasePosts.push({ path, headers, body: text, status: answer.status, answer: replyText });
      if (path.endsWith('/agreement-create/journal')) {
        const parsed = JSON.parse(text);
        journalPosts.push({ path, headers, op: parsed.op, lane: parsed.lane, body: text, status: answer.status, answer: replyText });
      }
      if (holdSign.active && path.endsWith('/intent/sign') && answer.status === 200) {
        holdSign.active = false;
        holdSign.reached.resolve(JSON.parse(replyText));
        await holdSign.release.promise;
      }
    }
    if (path.includes('/devnet-native-wallet-')) {
      relayPosts.push({ path, headers, body: text, status: answer.status, answer: replyText });
    }
    return answer;
  }

  const mnemonic = new Demos().newMnemonic(256);
  const signer = new Demos();
  await signer.connectWallet(mnemonic, { algorithm: 'ed25519' });
  const buyerAddress = signer.getAddress().toLowerCase();
  const buyerClaim = `did:demos:agent:${buyerAddress.slice(2)}`;

  const dataDir = mkdtempSync(join(tmpdir(), 'dacs-page-start-'));
  chmodSync(dataDir, 0o700);
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const profile = {
    id: TP1_PROFILE_ID, revision: TP1_PROFILE_REVISION, base: TP1_BASE_REVISION,
    chainIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity, pinVersion: TP1_APPROVED_IDENTITY_RECORD.pinVersion,
  };
  writeFileSync(join(dataDir, 'participant-enrollment.json'), JSON.stringify({
    format: 'dacs-participant-enrollment/v1',
    entries: [seller.claim, buyerClaim].map((claim) => ({
      claim, profile, modules: { ...TESTNET_PROFILE_TP1.tuple }, evidence: 'test enrollment', revoked: false,
    })),
  }), { mode: 0o600 });

  const listingVerifierFactory = ({ admission }) => {
    capturedAdmission = admission;
    return {
      verify: async ({ seller: askedSeller, listingId, version }) => (
        askedSeller === seller.claim && listingId === seller.listing.listingId && version === seller.listing.listingVersion
          ? seller.verifiedOffer()
          : { transactable: false, disposition: 'not-found', checks: [{ name: 'directory-summary', ok: false }] }
      ),
    };
  };
  let h = null;
  const proxy = await startLoopbackHttpsProxy(() => h.origin, { exchange });
  t.after(() => proxy.close());
  ({ h } = await switchOnHarness(t, {
    node,
    settings: { embeddedWallet: { writes: 'testnet-tp1' } },
    env: {
      DACS_DATA_DIR: dataDir, DACS_PUBLIC_ORIGIN: proxy.origin, DACS_INTENT_APPROVAL: 'on', DACS_TRUST_PROXY: '1',
      DACS_MAX_UNPAID_PURCHASES_PER_ACCOUNT: '2', DACS_MAX_UNPAID_PURCHASES_PER_WALLET: '2',
    },
    appOptions: { now: clock.now, listingVerifierFactory, recorderNamespace },
  }));

  const { accountId, address } = await openSignedInPage(t, { h, proxy }, signer);
  const indexedDB = createFakeIndexedDb();
  const locks = createFakeLocks();
  const signEvents = [];

  class PageDemos extends Demos {
    async connect(url) { this.rpc_url = url; }
    async sign(tx, opts) {
      signEvents.push({ type: tx?.content?.type, nonce: tx?.content?.nonce });
      return super.sign(tx, opts);
    }
  }

  const driver = { publicOrigin: proxy.origin, mnemonic, address, indexedDB, locks, DriverDemos: PageDemos };
  const walletPage = await openServedPage(t, driver);
  const savedDescriptor = (id) => createDescriptorStore({ indexedDB }).read(id);

  async function prepareOne(key) {
    const { operation, approvalUrl } = await h.app.services.purchases.prepare({
      accountId,
      listingId: seller.listing.listingId,
      version: seller.listing.listingVersion,
      seller: seller.claim,
      idempotencyKey: key,
      walletAddress: address,
      protocol: OFFLINE_AGREEMENT_MODE,
    });
    const token = new URL(approvalUrl).hash.slice('#t='.length);
    return { id: operation.id, token };
  }

  // ---- Purchase 1: fresh Start from the page's button, with T4 hold on /intent/sign ----
  const first = await prepareOne('fresh-page-start-one');
  const page1 = await mountHookedPurchasePage({
    id: first.id, token: first.token, address, session: walletPage.session, startIntent: start,
  });
  assert.equal(start.covers({
    provider: { isDacsEmbeddedWallet: true, isLocked: () => false },
    terms: h.app.services.ops.get(accountId, first.id).terms,
  }), true);

  holdSign.active = true;
  const click1 = page1.clickStart();
  const signView1 = await waitForReach(holdSign.reached, click1, page1, () => JSON.stringify({
    seller: seller.requests,
    posts: purchasePosts.map(({ path, status, answer }) => [path, status, answer.slice(0, 250)]),
  }));

  // T4: Agreement submission resolved to the queued pending operation and its delivery id before any claim or result call.
  assert.equal(signView1.id, first.id);
  assert.equal(signView1.status, 'agreement_pending');
  assert.equal(signView1.delivery?.state, 'issued');
  assert.equal(typeof signView1.delivery?.id, 'string');
  const stagePostsBeforeRelease = purchasePosts.filter(({ path }) => path.includes(`/${first.id}/agreement-create/`));
  assert.deepEqual(stagePostsBeforeRelease, [], 'zero claim, challenge, journal or result calls before /intent/sign settles');

  holdSign.release.resolve();
  await click1;

  // D1 + P53ar H4 wire expiry checks on the real served routes.
  const startPost1 = purchasePosts.find(({ path }) => path === `/portal/api/purchase/${first.id}/intent/start`);
  const challengePost1 = purchasePosts.find(({ path }) => path === `/portal/api/purchase/${first.id}/agreement-create/challenge`);
  const claimPost1 = purchasePosts.find(({ path }) => path === `/portal/api/purchase/${first.id}/agreement-create/claim`);
  const resultPost1 = purchasePosts.find(({ path }) => path === `/portal/api/purchase/${first.id}/agreement-create/result`);
  assert.equal(startPost1?.status, 200);
  assert.equal(isCanonicalIso(JSON.parse(startPost1.answer).start.intent.expiresAt), true, 'start.intent.expiresAt is canonical ISO on the wire');
  assert.equal(challengePost1?.status, 200);
  assert.equal(isCanonicalIso(JSON.parse(challengePost1.answer).expiresAt), true, 'challenge.expiresAt is canonical ISO on the wire');
  assert.equal(JSON.parse(challengePost1.answer).delivery.id, signView1.delivery.id, 'page claims the exact queued delivery');
  assert.equal(claimPost1?.status, 200);
  assert.equal(JSON.parse(claimPost1.answer).delivery.id, signView1.delivery.id);
  assert.equal(resultPost1?.status, 200);
  assert.deepEqual(JSON.parse(resultPost1.answer), { recorded: true, count: 1 });
  assert.equal(page1.log().includes('Agreement CREATE submitted.'), true, page1.log());
  assert.equal(page1.log().includes('DACS step'), false, page1.log());
  assert.equal(walletPage.dialogs.length, 2, 'fresh Start opens step 1 and step 2 dialogs only');
  assert.equal(walletPage.dialogs[1].method, 'approvePurchaseIntent');
  assert.ok(walletPage.dialogs[1].message.includes(JSON.parse(startPost1.answer).start.intent.expiresAt), 'step 2 dialog shows the Start expiry');

  const desc1 = await savedDescriptor(first.id);
  assert.equal(desc1?.deliveryId, signView1.delivery.id);
  const firstJournalPosts = journalPosts.filter(({ path }) => path.includes(`/${first.id}/`));
  assert.deepEqual(firstJournalPosts.filter(({ op }) => op === 'put').map(({ body }) => JSON.parse(body).record.stage), ['broadcast-started', 'broadcast-accepted']);
  assert.ok(firstJournalPosts.every(({ headers }) => headers['x-dacs-create-journal'] === desc1.journalCapability));

  // Verify the re-check note sits directly after #dacs-recheck, then re-check to reach payment eligibility.
  const recheckBtn1 = page1.button('dacs-recheck');
  assert.ok(recheckBtn1, 're-check button is shown while Agreement is pending readback');
  const note1 = recheckBtn1.parent.children[recheckBtn1.parent.children.indexOf(recheckBtn1) + 1];
  assert.equal(note1?.attributes?.id, 'dacs-recheck-note');
  assert.equal(note1?.text, RECHECK_NOTE_TEXT);

  await page1.clickRecheck();
  const row1 = h.app.services.ops.get(accountId, first.id);
  assert.equal(row1.status, 'awaiting_approval', JSON.stringify(row1.state.protocol.attempts?.slice(-2)));
  assert.equal(row1.state.protocol.stage, 'seller-committed');
  assert.equal(row1.state.protocol.agreement.anchorReceipt.transactionRef.value, node.broadcasts[0].hash);
  assert.ok(page1.flow.text.includes('Approve exact terms'), 'page reached payment eligibility');
  assert.deepEqual(signEvents, [{ type: 'storageProgram', nonce: 1 }]);
  assert.deepEqual(refused, []);

  // ---- Purchase 2: same wallet and unlocked session, over the released lane record ----
  const second = await prepareOne('fresh-page-start-two');
  const page2 = await mountHookedPurchasePage({
    id: second.id, token: second.token, address, session: walletPage.session, startIntent: start,
  });
  await page2.clickStart();
  assert.equal(page2.log().includes('Agreement CREATE submitted.'), true, page2.log());

  const desc2 = await savedDescriptor(second.id);
  assert.ok(desc2 && desc2.journalCapability !== desc1.journalCapability);
  const secondJournalPosts = journalPosts.filter(({ path }) => path.includes(`/${second.id}/`));
  const secondFirstGet = secondJournalPosts.find(({ op }) => op === 'get');
  assert.ok(secondFirstGet, 'second purchase read the wallet lane before signing');
  const releasedRecord = JSON.parse(secondFirstGet.answer).record;
  assert.equal(releasedRecord?.hash, node.broadcasts[0].hash, 'second purchase started over the first purchase released lane record');
  assert.equal(releasedRecord?.anchorReceipt?.transactionRef?.value, node.broadcasts[0].hash);
  assert.deepEqual(secondJournalPosts.filter(({ op }) => op === 'put').map(({ body }) => JSON.parse(body).record.stage), ['broadcast-started', 'broadcast-accepted']);
  assert.ok(secondJournalPosts.every(({ headers }) => headers['x-dacs-create-journal'] === desc2.journalCapability));

  await page2.clickRecheck();
  const row2 = h.app.services.ops.get(accountId, second.id);
  assert.equal(row2.status, 'awaiting_approval', JSON.stringify(row2.state.protocol.attempts?.slice(-2)));
  assert.equal(row2.state.protocol.stage, 'seller-committed');
  assert.equal(row2.state.protocol.agreement.anchorReceipt.transactionRef.value, node.broadcasts[1].hash);

  // Two Agreement CREATE transactions (nonces 1 and 2); zero native payments approved, signed or broadcast.
  assert.equal(walletPage.dialogs.length, 4, 'two fresh Starts open four dialogs total and zero payment dialogs');
  assert.deepEqual(signEvents, [{ type: 'storageProgram', nonce: 1 }, { type: 'storageProgram', nonce: 2 }]);
  assert.equal(node.broadcasts.filter(({ content }) => content.type === 'native').length, 0);
  assert.equal(h.app.db.prepare('SELECT count(*) AS n FROM approvals').get().n, 0);
  assert.equal(h.app.db.prepare("SELECT count(*) AS n FROM signed_relay_grants WHERE kind = 'pay'").get().n, 0);
  assert.deepEqual(refused, []);
});
