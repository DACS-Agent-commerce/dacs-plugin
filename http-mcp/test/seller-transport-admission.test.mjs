import test from 'node:test';
import assert from 'node:assert/strict';
import './helpers/lift-purchase-hold.mjs';
import './helpers/purchase-admission-hook.mjs';

const client = await import('@kynesyslabs/dacs-client');
const { createRecoveryGate } = await import('../src/sdk/purchase-recovery.mjs');
const { composeSdkPurchasesOn, preflightSwitchOn } = await import('../src/sdk/switch-on.mjs');
const { createLogger } = await import('../src/util/log.mjs');
const { fixtureVerifier, sessionProtocolClient } = await import('./helpers/admitted-session.mjs');
const { databaseRows } = await import('./helpers/database-rows.mjs');
const { transportHeld } = await import('./helpers/no-transport-world.mjs');
const { paidPurchase } = await import('./helpers/paid-readback-world.mjs');
const { routedFetch } = await import('./helpers/switch-on-world.mjs');

// A fresh session registry over the same store and journal. Observe both the gate and its read of the saved ids.
async function fresh(t, p) {
  const { w, accountId, operationId } = p, { config, app: { db, services } } = w.h;
  const { accounts, ops, coordinates, challenges, directory, chain, clientJournal } = services;
  const held = new Map(), events = [], listings = [], refusal = transportHeld();
  const purchaseClientNamespace = sessionProtocolClient({ ...client, createSourceDemoSellerTransport() {
    events.push('transport');
    throw refusal;
  } }, { recheck: async (operation) => operation });
  const sdk = await composeSdkPurchasesOn({ config, db, accounts, ops, coordinates, challenges, directory, chain, held,
    fetchImpl: routedFetch(w.node, w.origins), now: Date.now, logger: createLogger({ level: 'error', sink() {} }),
    stopped: () => false, preflight: await preflightSwitchOn({ config }), nodeWalletNamespace: w.nodeWalletNamespace,
    purchaseClientNamespace, listingVerifierFactory: () => fixtureVerifier(listings) });
  t.after(() => sdk.close());
  sdk.createSwitchOnEvidencePorts({ journal: clientJournal });
  const gate = createRecoveryGate({ held, provenUnfetched: sdk.delivery.provenUnfetched, descriptor: { ...sdk, reserveEffectIds(args) {
    const ids = sdk.reserveEffectIds(args);
    events.push('ids');
    return ids;
  } } });
  sdk.installRecoveryGate({ beforeAdmittedEffect(args, marks) {
    events.push(args.effect);
    return gate(args, marks);
  } });
  const args = { accountId, operationId };
  return { db, events, listings, refusal, args, purchases: sdk.purchases,
    verify: () => sdk.purchases.verifyDeal({ ...args, attachOnly: true }) };
}

test('an active recheck needs the seller before admission and keeps the outstanding payment held', async (t) => {
  const p = await paidPurchase(t), { db, events, listings, refusal, purchases, args } = await fresh(t, p);
  const rows = databaseRows(db), before = await p.state(), reads = p.node.asked.length;
  assert.equal(before.blocked, true);
  await assert.rejects(purchases.protocolRecheck(args), error => error === refusal);
  assert.deepEqual(await p.state(), before);
  assert.deepEqual({ unchanged: databaseRows(db) === rows, reads: p.node.asked.length - reads, sent: p.node.sent, listings, events },
    { unchanged: true, reads: 0, sent: [], listings: [], events: ['transport'] });
});

test('the page reads an open payment on chain with the saved recovery ids and settles it once', async (t) => {
  const p = await paidPurchase(t), { events, verify, listings } = await fresh(t, p);
  const reads = p.node.asked.length;
  assert.equal((await verify()).verification.outcome, 'verified');
  assert.ok(p.node.asked.length > reads);
  assert.equal((await p.state()).status, 'settled_verified');
  assert.deepEqual([p.node.sent, listings], [[], []]);
  assert.deepEqual(events, ['transport', 'protocolRecheck', 'ids']);
  const settled = await fresh(t, p), rows = databaseRows(settled.db);
  await assert.rejects(settled.verify(), error => error === settled.refusal);
  assert.equal(databaseRows(settled.db), rows);
  assert.deepEqual(settled.events, ['transport']);
});
