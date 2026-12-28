// The app with SDK purchases and intent approval on, as a listening server, through the shared boot of
// helpers/live-start-world.mjs: what is there before any buyer, what a restart keeps, and what a refused boot leaves open.
// No test here sends a Start, and nothing lifts the purchase hold.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ConfigError } from '../src/config.mjs';
import { observationsOf, openAdmittedStartHarness } from './helpers/live-start-world.mjs';
import { requireSdkPurchases } from './helpers/sdk-purchases.mjs';

const NEEDS_INTENT = 'DACS_SDK_PURCHASES=on requires DACS_INTENT_APPROVAL=on';
const NO_READS = { identity: 0, storage: 0, balance: 0, nonce: 0, fee: 0, network: 0 };

const openServers = () => process.getActiveResourcesInfo().filter((name) => name === 'TCPServerWrap').length;
/** Waits up to a second for `count` open servers, as Node lists a closed one for a few more turns, and returns how many are open. */
async function settledServers(count) {
  for (const end = Date.now() + 1000; openServers() !== count && Date.now() < end;) await new Promise((resolve) => setTimeout(resolve, 10));
  return openServers();
}

test('the shared Start harness opens before any buyer, keeps its data across a restart and leaves nothing open when a boot is refused', async (t) => {
  const before = openServers(), world = await openAdmittedStartHarness(), { h, listing, close } = world;
  t.after(close);
  // The flow helpers load the app, which the shared boot must do first.
  const { linkedUser, toolRaw } = await import('./helpers/flows.mjs');
  const count = (table) => h.app.db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n;
  const purchases = () => h.app.db.prepare("SELECT * FROM operations WHERE kind = 'purchase' ORDER BY created_at, id").all().map((row) => ({ ...row }));
  /** Links a new buyer and prepares one purchase of the Listing for it. Returns the buyer's account and wallet and the purchase id. */
  async function preparedBuyer() {
    const user = await linkedUser(h), wallet = user.wallet.address;
    await requireSdkPurchases(h.origin);
    const { isError, content, structuredContent } = await toolRaw(h, user, 'prepare_purchase', { listingId: listing.listingId, version: listing.listingVersion,
      seller: listing.seller.identity.presentedBy, idempotencyKey: 'one-purchase', walletAddress: wallet, protocol: 'dacs-sr2-wallet-agreement' });
    assert.ok(!isError, content?.[0]?.text);
    assert.equal(structuredContent.created, true);
    return { accountId: h.app.services.accounts.walletOwner(wallet), wallet, id: structuredContent.operationId };
  }
  const bought = ({ id, account_id: accountId, status, terms }) => ({ id, accountId, status, wallet: JSON.parse(terms).buyer.wallet });
  /** Asserts that boot number `boots` runs with purchases on and that everything observed is of the app that runs now. */
  function assertObserved(boots) {
    const { switchOn, clientJournal } = h.app.services, seen = observationsOf(h);
    assert.equal(switchOn.startupResult.ok, true, 'SDK purchases are bound');
    assert.equal(seen.boots, boots, 'each boot goes through the recorders');
    assert.ok(seen.portal === switchOn.routeInputs.portal && seen.agreementCreate === switchOn.routeInputs.agreementCreate, "the routers' options are this app's");
    assert.ok(seen.portal.startIntents === switchOn.starts, "the portal's Start service is this app's");
    assert.ok(clientJournal && seen.portal.journal === clientJournal, "the portal's journal is this app's");
    assert.equal(h.app.services.clientJournalOpens, 1);
    assert.deepEqual(Object.keys(seen.evidence), [
      'delivery', 'journal', 'readPurchase', 'accounts', 'recorder', 'stopGuard', 'logger', 'now', 'readRetirementNonce',
    ]);
    assert.equal(seen.evidence?.journal, clientJournal, "the evidence router reads this app's journal");
    assert.ok(seen.selector.received === switchOn.admittedBindingFor, "a Start asks this app's selector");
    assert.deepEqual(seen.selector.calls, [], 'no Start is sent');
    const { nodeWrites, sellerSends, unexpected } = seen.calls;
    assert.deepEqual({ nodeWrites, sellerSends, unexpected }, { nodeWrites: 0, sellerSends: 0, unexpected: 0 });
    return seen;
  }

  assert.deepEqual(Object.keys(world), ['h', 'listing', 'close']);
  assert.deepEqual(['accounts', 'wallets', 'operations'].map(count), [0, 0, 0], 'no account, wallet or purchase');
  assert.equal(listing.seller.publicEndpoint, 'https://seller.example');
  const first = assertObserved(1), { origin } = h, { dataDir } = h.config;
  assert.deepEqual(Object.keys(first.calls), ['nodeReads', 'nodeWrites', 'sellerSends', 'unexpected']);
  assert.deepEqual(Object.keys(first.calls.nodeReads), Object.keys(NO_READS));

  const one = await preparedBuyer(), [kept] = purchases();
  assert.deepEqual(purchases().map(bought), [{ ...one, status: 'agreement_pending' }]);
  // A non-lane entry distinguishes reopening the same journal from creating an empty one.
  const key = 'test-record/start-restart', retained = { purchase: one.id };
  const journal = first.evidence.journal, { path } = journal;
  assert.ok(typeof path === 'string' && path.length > 0);
  await journal.put(key, retained);
  const entries = await journal.entries();
  assert.ok(entries.some(([name]) => name === key));
  const { nodeReads } = assertObserved(1).calls;
  await h.restart();
  assert.deepEqual(purchases(), [kept], 'the restarted app has the purchase');
  assert.deepEqual([h.origin, h.config.publicOrigin, h.config.dataDir, h.dataDir], [origin, origin, dataDir, dataDir]);
  const second = assertObserved(2);
  const reopened = second.evidence.journal;
  assert.notEqual(reopened, journal);
  assert.equal(reopened.path, path);
  assert.deepEqual(await reopened.get(key), retained);
  assert.deepEqual(await reopened.entries(), entries);
  assert.ok(second.portal.startIntents !== first.portal.startIntents && second.portal.journal !== first.portal.journal, 'the restarted app has its own Start service and journal handle');
  for (const [name, reads] of Object.entries(nodeReads)) assert.ok(second.calls.nodeReads[name] >= reads, `${name} reads are counted on across the restart`);

  const two = await preparedBuyer();
  assert.ok(two.accountId !== one.accountId && two.wallet !== one.wallet, 'the second buyer has its own account and wallet');
  const both = purchases();
  assert.deepEqual(both.map(bought), [one, two].map((buyer) => ({ ...buyer, status: 'agreement_pending' })));
  assert.deepEqual(both[0], kept);
  assertObserved(2);

  await h.restart({ env: { DACS_SDK_PURCHASES: 'off' } });
  assert.deepEqual(purchases(), both, 'both purchases are kept with purchases off');
  const off = observationsOf(h);
  assert.deepEqual([h.config.sdkPurchases, h.app.services.switchOn, off.boots, off.selector], ['off', null, 3, null]);

  const servers = openServers();
  // A boot that is not refused is closed here, so that it cannot keep this process running.
  const refusal = await openAdmittedStartHarness({ env: { DACS_INTENT_APPROVAL: 'off' } }).then((opened) => opened.close(), (error) => error);
  assert.ok(refusal instanceof ConfigError, 'the boot is refused');
  assert.deepEqual([refusal.message, refusal.code], [NEEDS_INTENT, undefined]);
  assert.equal(await settledServers(servers), servers, 'the refused boot leaves no server open');

  const closing = close();
  assert.ok(close() === closing, 'a second close is the first one');
  assert.equal(await closing, undefined);
  assert.equal(await settledServers(before), before, 'closing leaves no server open');

  const later = await openAdmittedStartHarness();
  t.after(later.close);
  assert.equal(observationsOf(later.h).boots, 1, 'a later boot succeeds');
  assert.ok(observationsOf(later.h).selector.received === later.h.app.services.switchOn.admittedBindingFor);
});
