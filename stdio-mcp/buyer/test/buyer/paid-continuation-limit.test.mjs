// Paid continuation under a lowered, used-up or zero daily limit, through the real server and purchase factory.
// Unpaid order records and damaged records stay refused by the daily limit as before.
import assert from 'node:assert/strict';
import { chmodSync, cpSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test } from 'node:test';
import { createFactoryWorld, DEM, observed } from '../helpers/factory-world.mjs';

const { DACS_SELLER_HTTP_PATHS } = await import('@kynesyslabs/dacs/wire');
const { isPaidContinuation } = await import('../../src/runtime.mjs');
const { SpendLedger } = await import('../../dist/spend.js');
const { OUTWARD_REFUSALS } = await import('../../src/seller-output.mjs');

const setLimit = (w, os) => new SpendLedger(w.stateDir, 10_000n * DEM, () => new Date(w.clock.now())).setUserLimit(os);
const snapshotEffects = w => ({ ...w.effects(), links: w.links.length });
const daysOf = w => JSON.parse(readFileSync(`${w.keystorePath}.purchase-budget/spend-ledger.json`, 'utf8')).days;

function copyPrivate(from, to) {
  cpSync(from, to, { recursive: true, preserveTimestamps: true });
  for (const folder of [to, ...readdirSync(to, { recursive: true, withFileTypes: true }).filter(e => e.isDirectory()).map(e => join(e.parentPath, e.name))]) {
    chmodSync(folder, 0o700);
  }
}

const templateRoot = realpathSync(mkdtempSync(join(tmpdir(), 'paid-cont-tpl-')));
after(() => rmSync(templateRoot, { recursive: true, force: true }));
let paidTpl = null;

before(async t => {
  let dropPayment = true;
  // The factory clock and approval guard both read performance.now during a wallet pass.
  const now = performance.now.bind(performance);
  t.mock.method(performance, 'now', () => now() / 10);
  const seed = await createFactoryWorld(t, {
    async onNode(event, world) {
      if (event === 'broadcastTx' && dropPayment && world.node.broadcasts === 2) world.node.isLost = true;
    },
    onRead(name, world) {
      if (dropPayment && name === 'getTransactionStatus' && world.node.broadcasts >= 2) throw new TypeError('fetch failed');
    },
  });
  const { adapter, readers } = await seed.factory.get();
  const { purchaseId, status, outcome } = await adapter.buy(seed.request);
  const recent = readers.history(purchaseId).slice(-4).map(({ seq, type, data }) => ({ seq, type, stage: data?.stage, reason: data?.reason }));
  await Promise.allSettled(seed.visits);
  await seed.factory.close();
  assert.ok(['payment_handoff', 'broadcast_reported', 'payment_uncertain'].includes(status), `unexpected status: ${status} (${outcome.code}, ${outcome.cause}), pages ${seed.links.length}, broadcasts ${seed.node.broadcasts}, history ${JSON.stringify(recent)}`);
  dropPayment = false;
  seed.node.isLost = false;
  const snap = seed.saved(), dir = join(templateRoot, 'paid');
  copyPrivate(snap.dir, dir);
  rmSync(join(dir, 'keys', 'holders'), { recursive: true, force: true });
  paidTpl = { purchaseId, saved: { ...snap, dir, node: structuredClone(snap.node), blocks: structuredClone(snap.blocks), signed: structuredClone(snap.signed) } };
});

async function clonePaidWorld(t, options = {}) {
  const copyDir = realpathSync(mkdtempSync(join(tmpdir(), 'paid-cont-')));
  copyPrivate(paidTpl.saved.dir, copyDir);
  const w = await createFactoryWorld(t, {
    ...options,
    from: { ...paidTpl.saved, dir: copyDir, node: structuredClone(paidTpl.saved.node), blocks: structuredClone(paidTpl.saved.blocks), signed: structuredClone(paidTpl.saved.signed) },
  });
  return { w, purchaseId: paidTpl.purchaseId };
}

/** Run a real purchase that stops after the order record, with no payment handed out. */
async function unpaidAnchoredWorld(t) {
  let isCut = true;
  const w = await createFactoryWorld(t, {
    async onRead(name, world) {
      if (isCut && name === 'getNetworkParameters' && world.sellers.some(({ requests }) => requests.includes(DACS_SELLER_HTTP_PATHS.commitments))) {
        throw new TypeError('fetch failed');
      }
    },
  });
  const { purchaseId, status } = await (await w.factory.get()).adapter.buy(w.request);
  await Promise.allSettled(w.visits);
  await w.factory.close();
  assert.equal(status, 'awaiting_approval');
  isCut = false;
  return { w, purchaseId };
}

test('a paid continuation without a daily limit builds with zero spending allowance', async t => {
  const { w, purchaseId } = await clonePaidWorld(t);
  const before = snapshotEffects(w);
  const { factory } = w.openFactory({ changes: { dailyCapOs: undefined } });
  const { adapter } = await factory.get({ purchaseId });
  assert.equal(observed.calls.createKeystoreWalletActions.at(-1).args[0].config.dailyCapOs, 0n);
  assert.equal(observed.calls.buildPurchaseService.at(-1).args[0].buyerMandateCapOs, '0');
  assert.deepEqual(snapshotEffects(w), before);
  const resumed = await adapter.resume({ purchaseId }, { isJustOpened: true });
  assert.deepEqual([resumed.purchaseId, resumed.status], [purchaseId, 'settled_verified']);
  const paid = snapshotEffects(w), reserved = w.reserved();
  await assert.rejects(adapter.buy({ ...w.request, newPurchase: true }), { code: 'purchase_budget_cap_exceeded' });
  assert.deepEqual(snapshotEffects(w), paid);
  assert.deepEqual(w.reserved(), reserved);
  await factory.close();
});

for (const dailyCapOs of [undefined, -1n]) {
  test(`recordsOnly requires a valid limit for a paid purchase with dailyCapOs ${dailyCapOs}`, async t => {
    const { w, purchaseId } = await clonePaidWorld(t);
    const before = snapshotEffects(w);
    const { factory, config } = w.openFactory({ changes: { dailyCapOs }, seams: { recordsOnly: true } });
    assert.equal(await isPaidContinuation(config, { purchaseId }), true);
    await assert.rejects(factory.get({ purchaseId }), { code: 'purchase_limit_invalid' });
    assert.deepEqual(snapshotEffects(w), before);
    await factory.close();
  });
}

for (const [label, applyLimit, invalidSetting] of [
  ['lowered below used', w => setLimit(w, 1n)],
  ['used up', w => {
    const used = Object.values(daysOf(w)).reduce((s, v) => s + BigInt(v), 0n);
    setLimit(w, used);
  }],
  ['zero saved limit', w => setLimit(w, 0n)],
  ['zero configured limit', w => { w.env.DEMOS_DAILY_CAP_DEM = '0'; }],
  ['no configured limit', w => { delete w.env.DEMOS_DAILY_CAP_DEM; }, true],
  ['a malformed configured limit', w => { w.env.DEMOS_DAILY_CAP_DEM = 'abc'; }, true],
  ['a negative configured limit', w => { w.env.DEMOS_DAILY_CAP_DEM = '-1'; }, true],
  ['a comma in the configured limit', w => { w.env.DEMOS_DAILY_CAP_DEM = '1,5'; }, true],
]) {
  for (const [formName, argsOf] of [['by purchaseId', id => ({ purchaseId: id })], ['by repeated order', (_id, w) => w.request]]) {
    test(`paid purchase continues with ${label} (${formName})`, async t => {
      const { w, purchaseId } = await clonePaidWorld(t);
      const beforeDays = daysOf(w), beforeReserved = w.reserved(), beforeEffects = snapshotEffects(w);
      applyLimit(w);
      const call = await w.serverTools();
      const res = await call('dacs_buy', argsOf(purchaseId, w));
      assert.equal(res.isError, false, JSON.stringify(res));
      assert.equal(res.structuredContent.purchaseId, purchaseId);
      assert.equal(res.structuredContent.status, 'settled_verified', JSON.stringify(res.structuredContent));
      assert.equal(res.structuredContent.verified, undefined, 'must run live readback, not return cold saved view');
      if (invalidSetting) {
        const fresh = await call('dacs_buy', { ...w.request, new_purchase: true });
        assert.equal(fresh.isError, true);
        assert.deepEqual(fresh.structuredContent, { code: 'purchase_limit_invalid', message: OUTWARD_REFUSALS.purchase_limit_invalid });
      }
      const afterEffects = snapshotEffects(w);
      assert.equal(afterEffects.links, beforeEffects.links, 'no approval page opened');
      assert.equal(afterEffects.transactions, beforeEffects.transactions, 'no transaction signed');
      assert.equal(afterEffects.broadcasts, beforeEffects.broadcasts, 'no broadcast sent');
      assert.equal(afterEffects.confirms, beforeEffects.confirms, 'no confirm sent');
      assert.deepEqual(Object.keys(daysOf(w)), Object.keys(beforeDays), 'amounts stay on original reservation day');
      assert.equal(w.reserved().length, beforeReserved.length, 'no new reservation');
      await w.closeServer();
    });
  }
}

const SAVED_ONLY = 'Saved record only. Not verified.', OUT = ['payment_handoff', 'broadcast_reported', 'payment_uncertain'], isPaymentRead = name => ['getTransactionStatus', 'getTxByHash'].includes(name);
/** What a status must leave alone: pages, transaction signatures, fee checks and broadcasts, and the rows of the daily limit. */
const paidEffects = w => { const { links, transactions, confirms, broadcasts } = snapshotEffects(w); return { links, transactions, confirms, broadcasts, rows: w.reserved().length, days: Object.keys(daysOf(w)) }; };
const statusOf = async (call, purchaseId) => {
  const { isError, structuredContent } = await call('dacs_purchase_status', { purchaseId });
  assert.equal(isError, false, JSON.stringify(structuredContent));
  return structuredContent;
};

for (const [label, applyLimit] of [['the usual daily limit', () => {}], ['a used-up daily limit', w => setLimit(w, 1n)]]) {
  test(`after a restart the status of a sent payment is read from the chain with ${label}`, async t => {
    const { w, purchaseId } = await clonePaidWorld(t);
    applyLimit(w);
    const before = paidEffects(w), call = await w.serverTools(), fresh = await statusOf(call, purchaseId);
    assert.deepEqual([fresh.purchaseId, fresh.status, fresh.verified, fresh.labels?.verification], [purchaseId, 'settled_verified', true, undefined], JSON.stringify(fresh));
    assert.deepEqual(paidEffects(w), before);

    // The end of this payment is saved now, so the next status asks nobody.
    const reads = w.node.reads, saved = await statusOf(call, purchaseId);
    assert.deepEqual([saved.status, saved.verified, saved.labels.verification, w.node.reads], ['settled_verified', false, SAVED_ONLY, reads]);
    await w.closeServer();
  });
}

test('a check that refuses leaves the saved status of a sent payment, and the node is not asked', async t => {
  const { w, purchaseId } = await clonePaidWorld(t), before = snapshotEffects(w), reads = w.node.reads, STOP = 'STOP in the state folder';
  w.raise(STOP);
  const stopped = await statusOf(await w.serverTools(), purchaseId);
  assert.deepEqual([OUT.includes(stopped.status), stopped.verified, stopped.labels.verification], [true, false, SAVED_ONLY], JSON.stringify(stopped));
  await w.closeServer();
  w.clear(STOP);
  const plain = await statusOf(await w.serverTools({ chainRpcUrl: w.env.DEMOS_RPC_URL.replace('https:', 'http:') }), purchaseId);
  assert.deepEqual([plain.status, plain.verified, plain.labels.verification], [stopped.status, false, 'Saved record only. Not verified, because the node address is not HTTPS.']);
  await w.closeServer();
  assert.deepEqual([snapshotEffects(w), w.node.reads], [before, reads]);
});

test('a node that cannot show the payment leaves it unverified', async t => {
  const { w, purchaseId } = await clonePaidWorld(t, { onRead(name) { if (isPaymentRead(name)) throw new TypeError('fetch failed'); } });
  const before = paidEffects(w), view = await statusOf(await w.serverTools(), purchaseId);
  assert.deepEqual([OUT.includes(view.status), view.verified, view.labels.verification], [true, false, SAVED_ONLY], JSON.stringify(view));
  assert.deepEqual(paidEffects(w), before);
  await w.closeServer();
});

test('a status during a running check answers from the saved records at once', async t => {
  let release, reached;
  const released = new Promise(resolve => { release = resolve; }), reading = new Promise(resolve => { reached = resolve; });
  const { w, purchaseId } = await clonePaidWorld(t, { async onRead(name) { if (isPaymentRead(name)) { reached('reading'); await released; } } });
  t.after(() => release());
  const call = await w.serverTools(), first = statusOf(call, purchaseId);
  assert.equal(await Promise.race([reading, first]), 'reading');
  const second = await Promise.race([statusOf(call, purchaseId), new Promise(resolve => { setTimeout(resolve, 5_000, 'late'); })]);
  assert.deepEqual([OUT.includes(second.status), second.verified], [true, false], JSON.stringify(second));
  release();
  assert.deepEqual((({ status, verified }) => [status, verified])(await first), ['settled_verified', true]);
  await w.closeServer();
});

test('unpaid order record stays refused when limit is lowered or zero', async t => {
  const { w, purchaseId } = await unpaidAnchoredWorld(t), beforeLinks = w.links.length;
  setLimit(w, 0n);
  const { factory } = w.openFactory({ changes: { dailyCapOs: 0n } });
  await assert.rejects(factory.get({ purchaseId }), { code: 'purchase_budget_cap_exceeded' });
  await assert.rejects(factory.get(w.request), { code: 'purchase_budget_cap_exceeded' });
  const call = await w.serverTools();
  const cold = await call('dacs_buy', { purchaseId });
  assert.equal(cold.isError, false, JSON.stringify(cold));
  assert.equal(cold.structuredContent.status, 'awaiting_approval');
  assert.equal(cold.structuredContent.outcome.code, 'awaiting_approval', 'unpaid order record returns cold saved view, does not open factory');
  assert.equal(w.links.length, beforeLinks, 'no new approval page opened');
  const fresh = await call('dacs_buy', { ...w.request, new_purchase: true });
  assert.deepEqual([fresh.isError, fresh.structuredContent.code, fresh.structuredContent.message],
    [true, 'purchase_budget_cap_exceeded', OUTWARD_REFUSALS.purchase_budget_cap_exceeded]);
  await w.closeServer();
});

test('damaged saved record stays refused by the daily limit', async t => {
  const { w, purchaseId } = await clonePaidWorld(t);
  setLimit(w, 0n);
  const dbPath = `${w.keystorePath}.purchases.sqlite`;
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA foreign_keys = OFF; DROP TABLE operations;');
  db.close();
  const call = await w.serverTools();
  const res = await call('dacs_buy', { purchaseId });
  assert.deepEqual([res.isError, res.structuredContent.code], [true, 'purchase_budget_cap_exceeded']);
  await w.closeServer();
});

test('paid record with a used-up limit and new_purchase true stays refused', async t => {
  const { w } = await clonePaidWorld(t);
  const used = Object.values(daysOf(w)).reduce((s, v) => s + BigInt(v), 0n);
  const beforeReserved = w.reserved(), beforeEffects = snapshotEffects(w);
  setLimit(w, used);
  const { factory } = w.openFactory({ changes: { dailyCapOs: used } });
  await assert.rejects(factory.get({ ...w.request, new_purchase: true }), { code: 'purchase_budget_cap_exceeded' });
  await assert.rejects(factory.get({ ...w.request, newPurchase: true }), { code: 'purchase_budget_cap_exceeded' });
  await factory.close();
  const call = await w.serverTools();
  const res = await call('dacs_buy', { ...w.request, new_purchase: true });
  assert.deepEqual([res.isError, res.structuredContent.code, res.structuredContent.message],
    [true, 'purchase_budget_cap_exceeded', OUTWARD_REFUSALS.purchase_budget_cap_exceeded]);
  const afterEffects = snapshotEffects(w);
  assert.deepEqual(afterEffects, beforeEffects, 'no page, signature, confirm, or broadcast');
  assert.equal(w.reserved().length, beforeReserved.length, 'no new reservation');
  await w.closeServer();
});
