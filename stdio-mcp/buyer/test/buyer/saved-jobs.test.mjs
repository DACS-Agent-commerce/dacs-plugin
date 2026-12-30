// Saved purchases of one seller after a restart, through the real purchase factory over a scripted node, Directory and seller. The first factory saves
// a purchase and closes. The second one opens on the same files, and its own binding checks the job of that purchase against the purchase's own
// Listing. `resume` only reads such a purchase back. Both purchase switches are open in this file.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

Object.assign(process.env, { NODE_ENV: 'test', DACS_TEST_ACTIVATION_FIXTURE: 'testnet-tp1',
  DACS_TEST_CLIENT_STATE_FILE: fileURLToPath(new URL('./dacs/purchase-admission-state.mjs', import.meta.resolve('@kynesyslabs/dacs-client'))) });
await import('../helpers/activation-hook.mjs');
await import('../helpers/client-hold-hook.mjs');
const { entry } = await import('../helpers/keystore-entry-hook.mjs');
const { construction } = await import('../helpers/construction-observer-hook.mjs');
const { accepted, createFactoryWorld, forget, LISTING_ID, observed, SELLER, SELLER_ORIGIN, settle } = await import('../helpers/factory-world.mjs');
const { countRequests, effectsOf } = await import('../helpers/world-effects.mjs');
const { doubles } = await import('../helpers/purchase-doubles.mjs');
const { createStartSeller, signedListing } = await import('../helpers/start-seller.mjs');
const { MARKER, row } = await import('./fixtures/listing.mjs');
const { contentHash, encodeAddressSegment, fixedPriceAgreementLogicalAddress, sha256Hex, signedBytes } = await import('@kynesyslabs/dacs');
const { assertTp1Authority, DACS_SELLER_DISCOVERY_FORMAT: DISCOVERY } = await import('@kynesyslabs/dacs/wire');
const { OFFLINE_AGREEMENT_MODE } = await import('@kynesyslabs/dacs-client');
const { listingPortFor, resolutionPortsOf } = await import('../../src/runtime.mjs');

const OTHER_ID = 'second-report', HOUR = 3_600_000, NOBODY = 'tp1_participant_profile_mismatch', NOT_CURRENT = 'authority_listing_not_current';
const NOTHING = { openings: 0, pages: 0, messageSignatures: 0, transactionSignatures: 0, sellerRequests: 0, broadcasts: 0 };
test.beforeEach(() => { forget(); construction.clear(); });

const locatorOf = place => `stor-${sha256Hex(`${SELLER.claim} ${place}`).slice(0, 40)}`;
const anchorOf = locator => ({ kind: 'storage-program', locator });
/** The pin of an offer as the enrollment source gets it, and the full one with its seller and its anchor. */
const shortPin = ({ listing }) => ({ listingId: listing.listingId, version: 1, contentHash: contentHash(listing) });
const fullPin = offer => ({ ...shortPin(offer), seller: SELLER.claim, anchor: anchorOf(offer.locator) });

/**
 * A factory world whose seller offers two Listings, `one` and `two`, each with its own bytes and its own anchor. `offers` is what the Directory lists
 * now, and `change` has the three ways in which the first one stops being the saved one. `holds` keeps the read of a stored program back, by its address.
 * `noted` has what the authority sources were asked: the scope of each participant read, each lookup of a job, each fresh check and each registration.
 * `passEnd(operation)` moves the clock of the world right after the saved end of a purchase. The client lets an account have one unpaid purchase at a
 * time, and one whose time is over does not count, so a second one can be saved from then on.
 */
async function createMarketWorld(t, options = {}) {
  const asked = countRequests(), offers = new Map(), programs = new Map(), holds = new Map(), noted = { scopes: [], lookups: [], checks: [], registered: [] };
  const realNow = performance.now.bind(performance);
  let shift = 0;
  // The world and the approval guard both follow this clock.
  t.mock.method(performance, 'now', () => realNow() + shift);
  const program = locator => programs.has(locator) ? { success: true, storageAddress: locator, owner: SELLER.address, data: programs.get(locator) } : undefined;
  const w = await createFactoryWorld(t, { ...options,
    async chain(name, data) {
      asked.chain(name);
      if (name === 'storage-program' && holds.has(data.storageAddress)) { const { reached, released } = holds.get(data.storageAddress); reached.resolve(); await released.promise; }
      const found = ['storage-program', 'getStorageProgram'].includes(name) ? program(data?.storageAddress) : undefined;
      return found && Response.json(name === 'storage-program' ? found : accepted(found));
    },
    directory(url) {
      asked.directory(url);
      const [, id] = /^\/api\/dacs\/listings\/([^/]+)\/1$/.exec(url.pathname) ?? [];
      if (id) return offers.has(id) ? Response.json(offers.get(id).listing) : undefined;
      if (!offers.size) return undefined;
      const listings = [...offers.values()].map(({ listing, locator, more }) => row(listing, { anchor: anchorOf(locator), catalogObservedAt: w.clock.now() - HOUR,
        offering: { title: listing.offering.title }, pricing: { kind: 'fixed' }, ...more }));
      return Response.json(url.pathname === '/api/dacs/listings' ? { listings } : { identity: w.listing.seller.identity, reputation: {}, deals: [], listings });
    },
  });
  function publish(listing, locator, more) {
    const offer = { listing, locator, more };
    offers.set(listing.listingId, offer);
    programs.set(locator, listing);
    return offer;
  }
  const signedNow = (listingId, changes) => signedListing(SELLER, { listingId, origin: SELLER_ORIGIN, now: w.clock.now(), changes });
  const one = publish(w.listing, w.locator), two = publish(signedNow(OTHER_ID), locatorOf('second'));
  const change = {
    'other bytes': () => publish(signedNow(LISTING_ID, { offering: { ...w.listing.offering, title: 'Another title' } }), one.locator),
    'another anchor': () => publish(one.listing, locatorOf('moved')),
    'a revocation'() {
      const { listingId, contentHash: hash } = shortPin(one), marker = { listingId, listingVersion: 1, listingContentHash: hash, revokedAt: w.clock.now() - 1000, reason: 'withdrawn' };
      marker.signature = { algorithm: 'ed25519', signer: SELLER.claim, value: SELLER.sign(signedBytes('dacs-revocation:v1:', contentHash(marker))).toString('base64url') };
      programs.set(MARKER, marker);
      publish(one.listing, one.locator, { status: 'revoked', revocation: { sellerPrimaryClaim: SELLER.claim, listingId, listingVersion: 1, listingContentHash: hash,
        logicalAddress: `dacs1-revoked:${encodeAddressSegment(SELLER.claim)}:${listingId}:v1`, markerAnchor: anchorOf(MARKER), markerContentHash: contentHash(marker) } });
    },
  };

  // The seller of the world knows one Listing. This one serves both, over the connection of the newest factory.
  observed.change.buildPurchaseService = (real, given) => {
    if (given.dacsProtocol.sellerRequestTimeoutMs === undefined) {
      const seller = createStartSeller({ party: SELLER, listings: new Map([one, two].map(({ listing }) => [listing.listingId, listing])), ...given.admission, clock: w.clock, origin: SELLER_ORIGIN, committed(jobId, anchored) {
        const { data, storageAddress, metadata } = anchored.content.data[1];
        const saved = { hash: metadata.contentHash, nativeAddress: storageAddress, createHash: anchored.hash, calls: {}, unread: false,
          commitment: { address: `dacs2:commitment:${jobId}`, contentHash: sha256Hex(`commitment ${data.jobId}`), signer: SELLER.claim, committedAt: new Date(w.clock.now()).toISOString(), anchored: { jobId, by: SELLER.claim } } };
        doubles.agreements.set(jobId, saved).set(fixedPriceAgreementLogicalAddress(jobId), saved);
      } });
      doubles.sellers.set(SELLER_ORIGIN, seller);
      w.sellers.push(seller);
    }
    return real(given);
  };
  observed.change.createStdioAuthoritySources = (real, { store, readOnlyVerifier, ...given }) => {
    const sources = real({ ...given, store: { findByJobId(jobId) { noted.lookups.push(jobId); return store.findByJobId(jobId); } },
      readOnlyVerifier: { verify(request) { noted.checks.push(request); return readOnlyVerifier.verify(request); } } });
    return { ...sources, registerVerifiedListing(pin) { noted.registered.push(structuredClone(pin)); return sources.registerVerifiedListing(pin); },
      participantImplementations: { entriesFor(claim, scope) { noted.scopes.push([claim, scope.sessionId]); return sources.participantImplementations.entriesFor(claim, scope); } } };
  };
  return { ...w, one, two, change, holds, noted, passEnd({ expiresAt }) { shift += Date.parse(expiresAt) - w.clock.now() + 1; }, effects: () => effectsOf(w, { entry, asked }) };
}

/** Saves one purchase of `offer` with the service of an open factory, under the wallet lock and before any Start, and answers its two IDs. */
async function saveJob(published, { listing: { listingId } }, key) {
  const { accountId, service } = construction.named('buildPurchaseService').at(-1).value, { journal } = resolutionPortsOf(published);
  const { operation: { id } } = await journal.withLock(() => service.prepare({ accountId, listingId, version: 1, seller: SELLER.claim, idempotencyKey: key, protocol: OFFLINE_AGREEMENT_MODE }));
  const { status, terms } = published.readers.operation(id);
  assert.equal(status, 'agreement_pending');
  return { id, jobId: terms.protocol.jobId };
}
/** Saves a purchase of each offer in a first factory, closes it and opens a second one on the same files. */
async function restartedWorld(t, { jobs = w => [w.one], changed } = {}) {
  const w = await createMarketWorld(t), first = await w.factory.get(), saved = [];
  for (const offer of jobs(w)) {
    if (saved.length) w.passEnd(first.readers.operation(saved.at(-1).id));
    saved.push(await saveJob(first, offer, `TEST-${offer.listing.listingId}`));
  }
  await w.factory.close();
  if (changed) w.change[changed]();
  return { w, jobs: saved, ...await openAgain(w) };
}

/** Opens a factory on the files of a world. Everything noted is about this one alone. */
async function openAgain(w) {
  construction.clear();
  for (const list of Object.values(w.noted)) list.length = 0;
  const { factory, config } = w.openFactory(), { adapter, readers } = await factory.get(), { binding, owner } = await listingPortFor(config).ready();
  const [{ value: address }] = construction.named('readKeystoreAddress'), [{ args: [{ db }] }] = construction.named('buildPurchaseService'), { made: sources } = observed.calls.createStdioAuthoritySources.at(-1);
  const own = `did:demos:agent:${address.slice('0x'.length)}`, check = (participants, sessionId) => settle(assertTp1Authority(binding, owner.currentLocal(), participants, sessionId));
  assert.deepEqual([construction.named('run').length, construction.named('run')[0].error], [1, undefined], 'the reconciliation of the opening went through');
  return { factory, adapter, readers,
    /** Checks both parties of one job on this factory's binding. */
    job: async jobId => (await check([own, SELLER.claim], jobId)).code,
    discover: async () => (await check([SELLER.claim], DISCOVERY)).code,
    isRegistered: () => sources.listings.isRegistered(SELLER.claim),
    /** Everything saved about a purchase: its whole row and history, the wallet's purchase journal and the amounts of the daily limit. */
    saved(id) {
      const { job_id: jobId, terms, ...saved } = db.prepare('SELECT * FROM operations WHERE id = ?').get(id), { listing, seller } = JSON.parse(terms);
      return { ...saved, terms, jobId, pin: { listingId: listing.listingId, version: listing.version, contentHash: listing.contentHash, seller: seller.claim, anchor: listing.anchor }, history: readers.history(id),
        approvals: db.prepare('SELECT * FROM approvals WHERE operation_id = ?').all(id), journal: readFileSync(`${w.keystorePath}.purchases.json`, 'utf8'), amounts: w.reserved() };
    } };
}

/** Runs `work`, and answers its value with the pins of the enrollment readers that opened for it. Each of them has closed by then. */
async function readersOf(work) {
  const [opened, closed] = ['openEnrollmentReader', 'closeEnrollmentReader'].map(name => construction.named(name).length), value = await work();
  const made = construction.named('openEnrollmentReader').slice(opened);
  assert.deepEqual(made.map(({ args: [claim] }) => claim), made.map(() => SELLER.claim));
  assert.equal(construction.named('closeEnrollmentReader').length - closed, made.length, 'every reader closed');
  return [value, made.map(({ args: [, pin] }) => pin)];
}
/** Runs `work` on a saved purchase. What is saved is the same directly before and after, and nobody was asked, nothing signed and nothing sent. */
async function leavesSaved({ w, saved }, id, work) {
  const before = saved(id), effects = w.effects(), value = await work(), after = w.effects();
  assert.deepEqual(saved(id), before);
  assert.deepEqual(Object.fromEntries(Object.keys(NOTHING).map(name => [name, after[name] - effects[name]])), NOTHING);
  return value;
}
/** Continues a saved purchase twice. Both answers only show it, as open while it has time left and as unknown after that. */
async function readsBack(open, { id }) {
  const hasTime = Date.parse(open.readers.operation(id).expiresAt) > open.w.clock.now();
  const views = await leavesSaved(open, id, async () => [await open.adapter.resume({ purchaseId: id }), await open.adapter.resume({ purchaseId: id })]);
  for (const { purchaseId, status, outcome, next, message } of views)
    assert.deepEqual([purchaseId, status, outcome.class, outcome.code, outcome.retry, next, message], [id, 'agreement_pending', hasTime ? 'progress' : 'unknown', 'purchase_in_progress', 'none', 'none', null], JSON.stringify(views));
}
/** The job is admitted under its own Listing: the read has the scope of the job, looks that job up again and checks exactly its saved Listing. */
async function isAdmitted(open, { id, jobId }, offer, settled = false) {
  const { noted } = open.w, from = Object.fromEntries(Object.entries(noted).map(([name, list]) => [name, list.length])), since = name => noted[name].slice(from[name]);
  assert.deepEqual(open.saved(id).pin, fullPin(offer));
  if (settled) {
    // The verified purchase keeps its seller. Discovery still checks the current enrollment.
    assert.equal(open.saved(id).status, 'settled_verified');
    assert.deepEqual(await leavesSaved(open, id, () => readersOf(() => open.job(jobId))), [null, []]);
    assert.deepEqual([since('scopes'), since('checks'), since('registered'), since('lookups')], [[], [], [], [jobId]]);
    return;
  }
  assert.deepEqual(await leavesSaved(open, id, () => readersOf(() => open.job(jobId))), [null, [shortPin(offer)]]);
  assert.deepEqual([since('scopes'), since('checks'), since('registered')], [[[SELLER.claim, jobId]], [{ listingId: offer.listing.listingId, version: 1, seller: SELLER.claim, fresh: true }], []]);
  // The client looks the job up once, and the sources read it before the check of the Listing, after it and around the enrollment.
  assert.deepEqual(since('lookups'), Array(5).fill(jobId));
}
/** The job is refused at the fresh check of its own saved Listing, before any enrollment reader opens. */
async function isRefused(open, { id, jobId }) {
  const from = open.w.noted.checks.length;
  assert.deepEqual(await leavesSaved(open, id, () => readersOf(() => open.job(jobId))), [NOT_CURRENT, []]);
  assert.deepEqual(open.w.noted.checks.slice(from), [{ listingId: LISTING_ID, version: 1, seller: SELLER.claim, fresh: true }]);
}
/** The registry has nobody: the seller is not registered, and a discovery check admits nobody and opens nothing. */
async function isRegistryEmpty(open) {
  assert.equal(await open.isRegistered(), false);
  assert.deepEqual([await readersOf(open.discover), open.w.noted.registered], [[NOBODY, []], []]);
}
/** Buys the second Listing to its end on this factory, once the time of the first job is over, and answers its two IDs. The seller is then registered under it. */
async function buySecond(open) {
  const { w, adapter, readers, jobs: [job] } = open;
  w.passEnd(readers.operation(job.id));
  const { code, value, error } = await settle(adapter.buy({ listingId: OTHER_ID, version: 1, seller: SELLER.claim, newPurchase: true }));
  await Promise.allSettled(w.visits);
  assert.deepEqual([code, value?.status], [null, 'settled_verified'], error?.stack ?? JSON.stringify(value));
  assert.ok(w.noted.registered.length > 0);
  for (const pin of w.noted.registered) assert.deepEqual(pin, fullPin(w.two));
  return { id: value.purchaseId, jobId: readers.operation(value.purchaseId).terms.protocol.jobId };
}
const isOnSecond = async open => assert.deepEqual([await open.isRegistered(), await readersOf(open.discover)], [true, [null, [shortPin(open.w.two)]]], 'discovery is on the second Listing');

test('after a restart an empty registry leaves the saved job on its own Listing', async t => {
  const open = await restartedWorld(t), { w, jobs: [job] } = open;
  assert.deepEqual([w.noted.checks, w.noted.registered], [[], []], 'opening checked and registered nothing');
  await isRegistryEmpty(open);
  await readsBack(open, job);
  await isAdmitted(open, job, w.one);
  await isRegistryEmpty(open);
  await readsBack(open, job);
});

for (const [title, changed] of [['a change to the saved Listing bytes prevents job admission without affecting recovery', 'other bytes'], ['a change to the saved anchor prevents job admission without affecting recovery', 'another anchor']]) {
  test(title, async t => {
    const open = await restartedWorld(t, { changed }), { jobs: [job] } = open;
    await isRegistryEmpty(open);
    await readsBack(open, job);
    await isRefused(open, job);
    await readsBack(open, job);
    await isRegistryEmpty(open);
  });
}

test('a later purchase from the same seller leaves the earlier job on its own Listing', async t => {
  const open = await restartedWorld(t), { w, jobs: [job] } = open;
  await readsBack(open, job);
  await isAdmitted(open, job, w.one);
  const before = open.saved(job.id), second = await buySecond(open), { journal, amounts, ...own } = open.saved(job.id);
  assert.notEqual(second.jobId, job.jobId);
  assert.deepEqual({ ...own, journal: before.journal, amounts: before.amounts }, before, 'the later purchase changes nothing of the earlier one');
  assert.deepEqual(new Set(amounts.map(({ purchaseId }) => purchaseId)), new Set([second.id]));
  assert.equal(journal.includes(job.id), false);
  await readsBack(open, job);
  await isOnSecond(open);
  await isAdmitted(open, job, w.one);
  await isAdmitted(open, second, w.two, true);
  await isOnSecond(open);
});

test('a newer valid Listing cannot rescue a changed or revoked earlier Listing', async t => {
  for (const changed of ['other bytes', 'another anchor', 'a revocation']) await t.test(changed, async t => {
    const open = await restartedWorld(t), { w, jobs: [job] } = open, second = await buySecond(open);
    await isAdmitted(open, job, w.one);
    w.change[changed]();
    await readsBack(open, job);
    await isRefused(open, job);
    await isOnSecond(open);
    await isAdmitted(open, second, w.two, true);
    await readsBack(open, job);
  });
  await t.test('a revocation with an empty registry', async t => {
    const open = await restartedWorld(t, { changed: 'a revocation' }), { jobs: [job] } = open;
    await isRegistryEmpty(open);
    await readsBack(open, job);
    await isRefused(open, job);
    await readsBack(open, job);
    await isRegistryEmpty(open);
  });
});

test('overlapping jobs from one seller each use their own saved Listing in either completion order', async t => {
  for (const [name, order, changed] of [['the first job ends first', [0, 1]], ['the second job ends first', [1, 0]], ['the first Listing changes while both are checked', [1, 0], 'other bytes']]) await t.test(name, async t => {
    const open = await restartedWorld(t, { jobs: w => [w.one, w.two] }), { w, jobs } = open, offers = [w.one, w.two], before = jobs.map(({ id }) => open.saved(id)), effects = w.effects(), ended = [];
    const holds = offers.map(({ locator }) => { const hold = { reached: Promise.withResolvers(), released: Promise.withResolvers() }; w.holds.set(locator, hold); return hold; });
    t.after(() => { for (const { released } of holds) released.resolve(); });
    const [codes, pins] = await readersOf(async () => {
      // Each job was looked up and waits at the read of its own stored Listing.
      const checks = [];
      for (const [index, { jobId }] of jobs.entries()) {
        checks.push(open.job(jobId).then(code => { ended.push(index); return code; }));
        await holds[index].reached.promise;
      }
      assert.deepEqual([w.noted.scopes, [...new Set(w.noted.lookups)], ended], [jobs.map(({ jobId }) => [SELLER.claim, jobId]), jobs.map(({ jobId }) => jobId), []]);
      if (changed) w.change[changed]();
      for (const index of order) { holds[index].released.resolve(); await checks[index]; }
      return Promise.all(checks);
    });
    assert.deepEqual([codes, ended], [[changed ? NOT_CURRENT : null, null], order]);
    assert.deepEqual(pins, order.filter(index => !changed || index === 1).map(index => shortPin(offers[index])));
    assert.deepEqual(w.noted.checks.map(({ listingId }) => listingId), [LISTING_ID, OTHER_ID]);
    assert.deepEqual([jobs.map(({ id }) => open.saved(id)), w.noted.registered], [before, []]);
    assert.deepEqual({ ...w.effects(), nodeRequests: 0, directoryRequests: 0 }, { ...effects, nodeRequests: 0, directoryRequests: 0 });
    for (const job of jobs) await readsBack(open, job);
  });
});

test('after a restart a sent payment stays unknown with its amount until the node shows exactly that payment, and then settles once', async t => {
  let isUnread = true;
  const w = await createMarketWorld(t, { onRead(name, world) { if (isUnread && world?.node.broadcasts === 2 && ['getTransactionStatus', 'getTxByHash'].includes(name)) throw new TypeError('fetch failed'); } });
  const { value: { purchaseId: id } } = await settle((await w.factory.get()).adapter.buy(w.request));
  await Promise.allSettled(w.visits);
  await w.factory.close();
  const sent = w.effects(), open = { w, ...await openAgain(w) }, paymentOf = () => open.saved(id).amounts.find(({ stage }) => stage === 'payment'), orderOf = () => {
    const { agreement, commitment } = open.readers.operation(id).state.protocol;
    return { receipt: agreement.anchorReceipt, commitment, amount: open.saved(id).amounts.find(({ stage }) => stage === 'anchor') };
  };
  const { broadcasts } = w.node, order = orderOf(), sentNothing = () => assert.deepEqual({ ...w.effects(), nodeRequests: 0, directoryRequests: 0 }, { ...sent, nodeRequests: 0, directoryRequests: 0 });
  assert.ok(order.receipt);
  assert.equal(broadcasts, 2, 'one order record and one payment');
  const [payment] = open.readers.history(id).filter(({ type }) => type === 'broadcast_reported');
  assert.ok(payment, 'the hash of the payment is saved');

  for (const turn of [1, 2]) {
    const view = await open.adapter.resume({ purchaseId: id }), { released, settlements, remaining, parts } = paymentOf();
    assert.deepEqual([view.status, view.outcome.class, view.next, released, settlements, remaining], ['broadcast_reported', 'unknown', 'none', false, [], parts], `${turn} ${JSON.stringify(view)}`);
    assert.deepEqual(orderOf(), order);
    sentNothing();
  }

  isUnread = false;
  const settled = await open.adapter.resume({ purchaseId: id }), done = open.saved(id), { settlements, parts } = paymentOf();
  assert.deepEqual([settled.status, settlements.length, settlements[0].retained], ['settled_verified', 1, parts], JSON.stringify(settled));
  assert.deepEqual([orderOf().receipt, orderOf().commitment], [order.receipt, order.commitment]);
  assert.equal((await open.adapter.resume({ purchaseId: id })).status, 'settled_verified');
  assert.deepEqual(open.saved(id), done, 'the second read changes nothing');
  sentNothing();
});
