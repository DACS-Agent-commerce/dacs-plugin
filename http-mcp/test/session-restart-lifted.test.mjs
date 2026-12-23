// Buyer sessions across a restart with the purchase hold lifted in this process: the recovery gate refuses a held
// purchase before any session is opened, a purchase made after the restart opens its session over the reopened journal
// and meets the earlier purchase's retained lane record, and a claimed CREATE delivery seeded through the real stores
// stays claimed and held after the restart.
import test from 'node:test';
import assert from 'node:assert/strict';
import './helpers/lift-purchase-hold.mjs';

const { canonicalize } = await import('@kynesyslabs/dacs');
const { DEVNET_AGREEMENT_KIND, DEVNET_AGREEMENT_PROFILE } = await import('@kynesyslabs/dacs-client');
const { PURCHASE_LIMITS } = await import('../src/config.mjs');
const { databaseRows } = await import('./helpers/database-rows.mjs');
const { recoveryRow } = await import('./helpers/switch-on-world.mjs');
const { admittedSessionWorld } = await import('./helpers/admitted-session.mjs');
const { TEST_FEE_LIMIT } = await import('./helpers/fee-limits.mjs');

const journalBytes = async (world) => JSON.stringify(await world.h.app.services.clientJournal.entries());
const purchaseRows = (world) => world.h.app.db.prepare("SELECT COUNT(*) AS n FROM operations WHERE kind = 'purchase'").get().n;
const builds = (world) => [world.captured.sources.length, world.captured.protocols.length, world.counters.walletRequests];

/** A world whose one buyer has `count` retained purchases, restarted once. */
async function restartedWorld(t, { retained = true, settings } = {}) {
  const world = await admittedSessionWorld(t, { settings });
  const buyer = await world.linkBuyer();
  const seeded = retained ? await world.retainedPurchase(buyer) : await world.seedPurchase(buyer);
  await world.restart();
  return { world, buyer, seeded };
}

/** Asserts that a gated action on `seeded` is refused with `code` and built, asked and wrote nothing. */
async function refusedWithoutBuild(world, buyer, seeded, code) {
  const rows = databaseRows(world.h.app.db), journal = await journalBytes(world), counts = builds(world);
  const writes = world.node.writes.length, sellers = world.counters.sellerRequests;
  await assert.rejects(world.h.app.services.purchases.agreementSubmit({ operationId: seeded.operationId, accountId: buyer.accountId }), { code });
  assert.deepEqual(builds(world), counts, 'no source, protocol or wallet request');
  assert.equal(databaseRows(world.h.app.db), rows);
  assert.equal(await journalBytes(world), journal);
  assert.deepEqual([world.node.writes.length, world.counters.sellerRequests], [writes, sellers]);
}

test('a gated action on a purchase held after a restart is refused before any session is opened and builds no source', async (t) => {
  const { world, buyer, seeded } = await restartedWorld(t);
  assert.equal(recoveryRow(world.h, seeded.operationId).state, 'recovered');
  await refusedWithoutBuild(world, buyer, seeded, 'recovery_held');
  assert.deepEqual(builds(world), [0, 0, 0]);
});

test('a purchase with no recovery row after a restart is held the same way and builds no source', async (t) => {
  const { world, buyer, seeded } = await restartedWorld(t, { retained: false });
  assert.equal(recoveryRow(world.h, seeded.operationId), undefined);
  const held = world.h.logs.map((line) => JSON.parse(line)).filter(({ operationId }) => operationId === seeded.operationId).map(({ event }) => event);
  assert.deepEqual(held, ['recovery_row_missing'], 'startup held the purchase for its missing row');
  await refusedWithoutBuild(world, buyer, seeded, 'recovery_held');
  assert.deepEqual(builds(world), [0, 0, 0]);
});

test('a new purchase after restart prepares over the reopened journal and leaves the old lane entry intact', async (t) => {
  // The earlier purchase is still open, so the buyer needs room for a second one.
  const settings = { purchaseLimits: { ...PURCHASE_LIMITS, maxUnpaidPerAccount: 2, maxUnpaidPerWallet: 2 } };
  const { world, buyer, seeded } = await restartedWorld(t, { settings });
  const journal = await journalBytes(world), rows = purchaseRows(world);
  const { prepared } = await world.openSession(buyer);
  assert.notEqual(prepared.id, seeded.operationId);
  assert.equal(prepared.status, 'agreement_pending');
  const reopened = world.h.app.services.clientJournal;
  assert.equal(world.captured.sources.length, 1, 'one session source');
  const [{ options, sourceCapability }] = world.captured.sources;
  assert.equal(options.journal, reopened);
  assert.equal(sourceCapability.journal, reopened);
  assert.equal(world.captured.protocols.length, 1);
  assert.deepEqual([world.counters.sellerRequests, world.counters.walletRequests], [0, 0]);
  assert.equal(purchaseRows(world), rows + 1, 'one new purchase');
  assert.equal(await journalBytes(world), journal, 'the old lane record is unchanged');
});

test("a purchase made after a restart meets the earlier purchase's retained lane record as a fence through the session's own bridge", async (t) => {
  const world = await admittedSessionWorld(t);
  const buyer = await world.linkBuyer();
  const writer = 'did:demos:agent:' + buyer.wallet.slice(2);
  const anchorFor = (bridgeFor, seeded, name) => {
    const operation = world.h.app.services.ops.get(buyer.accountId, seeded.operationId);
    return { bridge: bridgeFor(operation), input: { logicalAddress: `dacs-test:${name}`, artifact: { artifactType: 'LaneProbe', jobId: operation.terms.protocol.jobId }, writer } };
  };
  await world.openSession(buyer);
  const earlier = await world.seedPurchase(buyer);
  const old = anchorFor(world.captured.protocols[0].dacsProtocol.walletAgreement.bridgeFor, earlier, 'earlier');
  await old.bridge.anchor(old.input).catch(() => {});
  assert.ok((await journalBytes(world)).includes('dacs-test:earlier'), 'the earlier purchase left a retained lane record');
  await world.restart();
  const retained = await journalBytes(world);
  const later = await world.seedPurchase(buyer);
  const asked = world.counters.walletRequests, sources = world.captured.sources.length;
  await world.openSession(buyer);
  assert.equal(world.captured.sources.length, sources + 1, 'one session over the reopened journal');
  const next = anchorFor(world.captured.protocols.at(-1).dacsProtocol.walletAgreement.bridgeFor, later, 'later');
  await assert.rejects(next.bridge.anchor(next.input), { code: 'wallet-fenced' });
  assert.equal(world.counters.walletRequests, asked, 'no wallet was asked');
  assert.equal(await journalBytes(world), retained, 'the earlier record is unchanged');
});

test('a purchase seeded with a claimed delivery reads back as claimed through the real delivery store and keeps it after a restart', async (t) => {
  const world = await admittedSessionWorld(t);
  const buyer = await world.linkBuyer();
  const seeded = await world.seedPurchase({ ...buyer, claimedDelivery: true });
  const { operationId, delivery } = seeded;
  assert.deepEqual(Object.keys(delivery).sort(), ['id', 'journalCapability', 'requestHash', 'startId']);
  // The CREATE request the seed sends, written out here so the stored bytes are checked against it.
  const request = { kind: DEVNET_AGREEMENT_KIND, profile: DEVNET_AGREEMENT_PROFILE, artifactKind: 'Agreement', network: 'demos-testnet',
    owner: 'did:demos:agent:' + buyer.wallet.slice(2), jobId: `job-${operationId}`, logicalAddress: 'agreement', contentHash: 'content',
    envelopeHash: 'envelope', transaction: { content: ['exact request'] } };
  const check = (store) => {
    const found = store.forOperation(operationId);
    assert.deepEqual(found, { id: delivery.id, state: 'claimed', requestHash: delivery.requestHash, feeCeilingOs: TEST_FEE_LIMIT.feeCeilingOs, retirement: null });
    const admitted = store.admitJournal({ operationId, presented: delivery.journalCapability });
    assert.equal(Buffer.from(admitted.request_bytes).toString(), canonicalize(request));
    assert.throws(() => store.admitJournal({ operationId, presented: 'x'.repeat(43) }), { code: 'not_found' });
  };
  const { switchOn } = world.h.app.services;
  check(switchOn.delivery);
  assert.deepEqual(switchOn.delivery.events(delivery.id), []);
  assert.deepEqual(switchOn.delivery.effectAuthority(operationId), { ok: true });
  const deliveries = () => world.h.app.db.prepare('SELECT COUNT(*) AS n FROM agreement_create_deliveries').get().n;
  assert.equal(deliveries(), 1);
  const rows = world.h.app.db.prepare('SELECT * FROM purchase_session_recovery WHERE operation_id = ?').all(operationId);
  assert.equal(rows.length, 1);
  assert.deepEqual([rows[0].state, rows[0].delivery_id, rows[0].start_id], ['active', delivery.id, delivery.startId]);
  assert.equal(switchOn.starts.current(operationId).id, rows[0].start_id);
  for (const claimedDelivery of [undefined, false]) {
    const plain = await world.seedPurchase({ ...buyer, claimedDelivery });
    assert.equal(plain.delivery, null);
    assert.equal(switchOn.delivery.forOperation(plain.operationId), null);
    assert.equal(recoveryRow(world.h, plain.operationId), undefined);
  }
  assert.equal(deliveries(), 1);
  const operations = purchaseRows(world);
  await assert.rejects(world.seedPurchase({ ...buyer, claimedDelivery: 'yes' }), TypeError);
  assert.equal(purchaseRows(world), operations, 'a bad value writes no purchase');
  await world.restart();
  const restarted = world.h.app.services.switchOn;
  check(restarted.delivery);
  const row = recoveryRow(world.h, operationId);
  assert.deepEqual([row.state, row.delivery_id, row.start_id], ['recovered', delivery.id, delivery.startId]);
  assert.deepEqual(restarted.delivery.effectAuthority(operationId), { ok: false, reason: 'recovery_held' });
});
