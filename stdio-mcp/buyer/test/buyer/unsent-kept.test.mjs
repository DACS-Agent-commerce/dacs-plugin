// What the daily limit counts for a purchase whose process stopped before its first request, and the next purchase of another Listing from the same
// wallet, through the real server and the real purchase factory over a scripted node, Directory and seller. The first process is killed at one moment,
// and other servers open the same files. With two arguments this file is that process: node unsent-kept.test.mjs <moment> <file>.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { mock, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { accepted, createFactoryWorld, LISTING_ID, observed, SELLER, SELLER_ORIGIN } from '../helpers/factory-world.mjs';
import { atOrderRecord } from '../helpers/journal-cuts.mjs';
import { fileRecords } from '../helpers/unsent-anchor.mjs';
import { blockedBy } from '../helpers/start-answers.mjs';

const { fixedPriceAgreementLogicalAddress, sha256Hex } = await import('@kynesyslabs/dacs');
const { CREATE_STORAGE_RESERVE_OS, PAID_WRITE_FEE_CEILING_OS } = await import('@kynesyslabs/dacs-client');
const { SpendLedger } = await import('../../dist/spend.js');
const { doubles } = await import('../helpers/purchase-doubles.mjs');
const { createStartSeller, signedListing } = await import('../helpers/start-seller.mjs');
const { row: listingRow } = await import('./fixtures/listing.mjs');

const PAGE = 'the page of the order record is open', CLAIMED = 'after the claim', SIGNED = 'after the signature', OTHER_ID = 'second-report', DAY = 86_400_000;
const HOST = 'the host claim alone', HANDOFF = 'handoff-issued';

const [, , moment, savedFile] = process.argv;
if (moment) {
  let world;
  const leave = () => { writeFileSync(savedFile, JSON.stringify(world.saved())); process.kill(process.pid, 'SIGKILL'); };
  if (moment === HOST) observed.change.createApprovalGuard = (real, given) => {
    const guard = real(given);
    return Object.freeze({ ...guard, async claimPreparedWrite(...args) { await guard.claimPreparedWrite(...args); leave(); } });
  };
  // The client writes the real time into its locks and refuses a clock behind it. Noon of the next UTC day is after it, and the day of the reservation
  // does not end within the purchase's time. The first page asks for the purchase and the second one for its order record.
  world = await createFactoryWorld({ mock, after() {} }, { startAt: Math.ceil(Date.now() / DAY) * DAY + DAY / 2,
    answer({ number }) { if (moment === PAGE && number === 2) leave(); return 'approve'; } });
  // The client has saved its claim at handoff. Once the wallet takes the request, an empty history cannot clear it.
  if (moment === HANDOFF) atOrderRecord(mock, HANDOFF, leave);
  if (moment === CLAIMED) atOrderRecord(mock, 'request-taken', leave);
  if (moment === SIGNED) atOrderRecord(mock, 'signed', leave);
  await (await world.serverTools())('dacs_buy', world.request);
  process.exit(1);
}

const NONE = { priceOs: 0n, networkFeeOs: 0n, storageFeeOs: 0n }, NO_EFFECT = { messages: 0, transactions: 0, confirms: 0, broadcasts: 0, requests: 0 };
const totalOf = (rows, name) => rows.flatMap(row => Object.values(row[name])).reduce((sum, os) => sum + os, 0n);
const amountsOf = (w, id) => w.reserved().filter(({ purchaseId }) => purchaseId === id).sort((a, b) => a.stage < b.stage ? -1 : 1);
const savedJournal = w => JSON.parse(readFileSync(`${w.keystorePath}.purchases.json`, 'utf8'));
const today = w => new Date(w.clock.now()).toISOString().slice(0, 10);
const ledgerOf = (w, dir, ...common) => new SpendLedger(dir, 1n << 62n, () => new Date(w.clock.now()), ...common);
const walletLedger = w => ledgerOf(w, `${w.keystorePath}.purchase-budget`, w.stateDir);
/** What the ledger of the wallet counts for the day of the clock. */
const countedToday = w => walletLedger(w).spentToday();
const setLimit = (w, os) => ledgerOf(w, w.stateDir).setUserLimit(os);
/** The client's saved purchase. */
function savedPurchase(w, id) {
  const db = new DatabaseSync(`${w.keystorePath}.purchases.sqlite`, { readOnly: true });
  try { return db.prepare('SELECT status, expires_at AS end, job_id AS jobId, terms FROM operations WHERE id = ?').get(id); } finally { db.close(); }
}

/**
 * Opens a world on the files of a killed one. Its seller offers a second Listing too. `jobs` has the job of every request that this seller got, and
 * `pages` the text of every page that a person saw.
 */
async function createMarketWorld(t, from) {
  const locator = `stor-${sha256Hex(`${SELLER.claim} ${OTHER_ID}`).slice(0, 40)}`, jobs = [], pages = [];
  let other = null;
  const rows = () => [[w.listing, w.locator], [other, locator]].map(([listing, at]) => listingRow(listing, { anchor: { kind: 'storage-program', locator: at },
    catalogObservedAt: w.clock.now() - 3_600_000, offering: { title: listing.offering.title }, pricing: { kind: 'fixed' } }));
  const w = await createFactoryWorld(t, { from, answer({ html }) { pages.push(html); return 'approve'; },
    chain(name, data) {      if (!['storage-program', 'getStorageProgram'].includes(name) || data?.storageAddress !== locator) return undefined;
      const program = { success: true, storageAddress: locator, owner: SELLER.address, data: other };
      return Response.json(name === 'storage-program' ? program : accepted(program));
    },
    directory({ pathname }) {
      if (pathname === `/api/dacs/listings/${OTHER_ID}/1`) return Response.json(other);
      if (pathname === '/api/dacs/listings') return Response.json({ listings: rows() });
      return pathname.startsWith('/api/dacs/sellers/') ? Response.json({ identity: w.listing.seller.identity, reputation: {}, deals: [], listings: rows() }) : undefined;
    } });
  other = signedListing(SELLER, { listingId: OTHER_ID, origin: SELLER_ORIGIN, now: w.clock.now() });
  // The seller of the world knows one Listing. This one serves both, over the connection of the newest factory.
  observed.change.buildPurchaseService = (real, given) => {
    if (given.dacsProtocol.sellerRequestTimeoutMs === undefined) {
      const seller = createStartSeller({ party: SELLER, listings: new Map([[LISTING_ID, w.listing], [OTHER_ID, other]]), ...given.admission, clock: w.clock, origin: SELLER_ORIGIN, committed(jobId, anchored) {
        const { data, storageAddress, metadata } = anchored.content.data[1];
        const agreement = { hash: metadata.contentHash, nativeAddress: storageAddress, createHash: anchored.hash, calls: {}, unread: false,
          commitment: { address: `dacs2:commitment:${jobId}`, contentHash: sha256Hex(`commitment ${data.jobId}`), signer: SELLER.claim, committedAt: new Date(w.clock.now()).toISOString(), anchored: { jobId, by: SELLER.claim } } };
        doubles.agreements.set(jobId, agreement).set(fixedPriceAgreementLogicalAddress(jobId), agreement);
      } });
      const routes = Object.fromEntries(Object.entries(seller.routes).map(([name, answer]) => [name, asked => {
        if (name.startsWith('POST ')) jobs.push(JSON.parse(Buffer.from(asked.body).toString('utf8')).scope.jobId);
        return answer(asked);
      }]));
      doubles.sellers.set(SELLER_ORIGIN, { ...seller, routes });
      w.sellers.push(seller);
    }
    return real(given);
  };
  return Object.assign(w, { jobs, pages });
}

/** Buys in a process of its own until it is killed at `when`, takes its lock file away as a person has to, and gives a world on its files a minute later. */
async function stoppedWorld(t, when) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'unsent-kept-'))), file = join(home, 'saved.json'), env = { ...process.env, TMPDIR: home };
  delete env.NODE_TEST_CONTEXT;
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const [signal, log] = await new Promise(resolve => execFile(process.execPath, [fileURLToPath(import.meta.url), when, file], { env, timeout: 60_000, signal: t.signal },
    (error, _stdout, stderr) => resolve([error?.signal ?? error, stderr])));
  assert.equal(signal, 'SIGKILL', log);

  const realNow = performance.now.bind(performance);
  let shift = 0;
  // The world and the approval guard both follow this clock.
  t.mock.method(performance, 'now', () => realNow() + shift);
  const w = await createMarketWorld(t, JSON.parse(readFileSync(file, 'utf8')));
  rmSync(`${w.keystorePath}.purchase-lock`);
  const [id] = Object.keys(savedJournal(w).approvals), { end, terms } = savedPurchase(w, id), reserved = amountsOf(w, id);
  assert.ok(Date.parse(end) > w.clock.now());
  // The price and the limit of its fee for the payment, the limit of the fee and the storage reserve for the order record.
  const fee = BigInt(PAID_WRITE_FEE_CEILING_OS), parts = [{ ...NONE, networkFeeOs: fee, storageFeeOs: BigInt(CREATE_STORAGE_RESERVE_OS) }, { ...NONE, networkFeeOs: fee, priceOs: BigInt(JSON.parse(terms).price.amountOs) }];
  assert.deepEqual(reserved.map(({ stage, day, parts: all, remaining, released, settlements, moves }) => [stage, day, all, remaining, released, settlements, moves]),
    ['anchor', 'payment'].map((stage, n) => [stage, today(w), parts[n], parts[n], false, [], []]));
  return { w, id, reserved, need: totalOf(reserved, 'parts'), day: today(w), passEnd() { shift += Date.parse(end) - w.clock.now() + 1; }, passDay() { shift += DAY; },
    /** The three answers about the purchase from a server that starts on these files and closes again: to its own order, to its ID and to a question for its status. Nobody is asked, and nothing is signed or sent. */
    async restart() {
      const call = await w.serverTools(), before = w.effects(), pages = w.links.length;
      const answers = [await call('dacs_buy', w.request), await call('dacs_buy', { purchaseId: id }), await call('dacs_purchase_status', { purchaseId: id })];
      await w.closeServer();
      assert.deepEqual([w.links.length, w.effects()], [pages, before]);
      for (const { structuredContent: { purchaseId } } of answers) assert.equal(purchaseId, id);
      return answers.map(({ structuredContent }) => structuredContent);
    } };
}

/** Buys the other Listing from a server that starts on these files and closes again. Resolves its answer and what this purchase alone did. */
async function buyOther({ w }) {
  const call = await w.serverTools(), before = w.effects(), shown = w.pages.length, sent = w.saved().blocks.length, asked = w.jobs.length;
  const { isError, structuredContent: view } = await call('dacs_buy', { ...w.request, listingId: OTHER_ID, new_purchase: true });
  await Promise.allSettled(w.visits);
  await w.closeServer();
  const effects = Object.fromEntries(Object.entries(w.effects()).map(([name, count]) => [name, count - before[name]]));
  return { isError, view, effects, pages: w.pages.slice(shown), sent: w.saved().blocks.slice(sent).map(({ signed: { content } }) => content.type), jobs: [...new Set(w.jobs.slice(asked))] };
}
/** Label the saved purchase in the diagnostic only when the answer names that same purchase. */
function describeAnswer({ id }, view) {
  const text = JSON.stringify(view);
  return view.blockingPurchaseId === id ? text.replaceAll(id, '<saved purchase>') : text;
}
/** Try the next purchase under a limit of `os`, which its reservation uses up. */
async function withRoom(stopped, os) {
  const { w, id, need } = stopped, first = [amountsOf(w, id), savedPurchase(w, id)];
  assert.equal(countedToday(w) + need, os);
  setLimit(w, os);
  const { view, effects: { transactions, confirms, broadcasts }, pages, sent, jobs } = await buyOther(stopped);
  return {
    result: () => assert.deepEqual([view.status, transactions, confirms, broadcasts, sent], ['settled_verified', 2, 2, 2, ['storageProgram', 'native']], describeAnswer(stopped, view)),
    view, pages, jobs, first,
  };
}
async function assertBuysOther(t, stopped, os) {
  const attempt = await withRoom(stopped, os);
  attempt.result();
  await checkPurchase(t, stopped, attempt);
}
async function checkPurchase(t, { w, id, need }, { view, pages, jobs, first }) {
  assert.ok(typeof view.purchaseId === 'string' && view.purchaseId.length > 0);
  const reserved = amountsOf(w, view.purchaseId);
  await t.test('the purchase has another ID', () => assert.notEqual(view.purchaseId, id));
  // The purchase, the seller's session, the order record and the payment have a page each, and none of them is about the first purchase.
  await t.test('four pages concern the next purchase', () => {
    assert.deepEqual(pages.map(html => [html.includes(LISTING_ID), html.includes(id)]), Array(4).fill([false, false]));
  });
  await t.test('the first page names the other Listing', () => assert.ok(pages[0]?.includes(`START the purchase of ${OTHER_ID}`)));
  await t.test('both reservations count today', () => {
    assert.deepEqual([totalOf(reserved, 'parts'), reserved.map(({ day }) => day)], [need, [today(w), today(w)]]);
  });
  await t.test('the seller is asked for this purchase alone', () => assert.deepEqual(jobs, [savedPurchase(w, view.purchaseId).jobId]));
  assert.deepEqual([amountsOf(w, id), savedPurchase(w, id)], first, 'the first purchase stays as it was');
}
/** The next purchase is refused under a limit of `os`, with the daily limit as its reason. Nothing is reserved, signed or sent, and neither a person nor the seller is asked. */
async function withoutRoom(stopped, os) {
  const { w } = stopped, rows = w.reserved();
  setLimit(w, os);
  const { isError, view, effects, sent, jobs, pages } = await buyOther(stopped);
  return {
    result: () => assert.deepEqual([isError, view.code], [true, 'purchase_budget_cap_exceeded'], describeAnswer(stopped, view)),
    effects, sent, jobs, pages, rows,
  };
}
function checkNoEffects({ w }, { effects, sent, jobs, pages, rows }) {
  assert.deepEqual([effects, sent, jobs, pages], [NO_EFFECT, [], [], []]);
  assert.deepEqual(w.reserved(), rows);
}

test('a purchase that stops at the open page of its order record leaves the daily limit at its end, and the next purchase needs room for itself alone', async t => {
  /** Both amounts count until the end of the purchase's time. The first start after it frees them, once. */
  async function ended(t) {
    const stopped = await stoppedWorld(t, PAGE), { w, id, reserved, need } = stopped;
    assert.deepEqual((await stopped.restart()).map(({ status }) => status), Array(3).fill('agreement_pending'));
    assert.deepEqual([amountsOf(w, id), countedToday(w)], [reserved, need]);
    stopped.passEnd();
    assert.deepEqual((await stopped.restart()).map(({ status }) => status), Array(3).fill('expired'));
    const { closedRevision } = savedJournal(w).approvals[id][1], freed = amountsOf(w, id);
    assert.deepEqual(freed.map(({ remaining, released, settlements, moves }) => [remaining, released, settlements.map(({ id: name }) => name), moves]),
      ['anchor', 'payment'].map(stage => [NONE, true, [`unsent:${stage}:${closedRevision}`], []]));
    assert.equal(countedToday(w), 0n);
    return { ...stopped, freed };
  }
  await t.test('a limit that just fits', async t => {
    const stopped = await ended(t), { w, id, freed, need } = stopped;
    await assertBuysOther(t, stopped, need);
    await stopped.restart();
    assert.deepEqual(amountsOf(w, id), freed, 'another start frees nothing more');
  });
  await t.test('a limit that is one unit lower', async t => {
    const stopped = await ended(t);
    const attempt = await withoutRoom(stopped, stopped.need - 1n);
    attempt.result();
    checkNoEffects(stopped, attempt);
  });
});

test('an order for another Listing names the purchase that is open, also under a limit whose room that purchase has used up', async t => {
  const stopped = await stoppedWorld(t, PAGE), { w, id, reserved, need } = stopped;
  setLimit(w, need);
  const { isError, view, effects, pages, sent, jobs } = await buyOther(stopped);
  assert.deepEqual([isError, view], [true, blockedBy(id, Date.parse(savedPurchase(w, id).end))]);
  assert.deepEqual([effects, pages, sent, jobs, amountsOf(w, id)], [NO_EFFECT, [], [], [], reserved]);
});

const createsOf = async w => (await w.records()).filter(({ kind }) => kind === 'create').map(({ state }) => state);
/** Both amounts are reserved in full on the day of the first start, and no answer calls one of them freed. */
function assertKept({ w, id, reserved }, answers, status) {
  assert.deepEqual(answers.map(answer => answer.status), answers.map(() => status));
  for (const answer of answers) assert.doesNotMatch(JSON.stringify(answer), /\b(freed|released)\b|available again|no longer counts?/i);
  assert.deepEqual(amountsOf(w, id), reserved);
}
for (const [when, records] of [[CLAIMED, []], [SIGNED, ['signed']]]) test(`a stop ${when} keeps both amounts and blocks another listing`, async t => {
  for (const short of [0n, 1n]) await t.test(short ? 'a limit that is one unit lower' : 'a limit that just fits', async t => {
    const stopped = await stoppedWorld(t, when), { w, id, reserved, day, need } = stopped;
    assert.deepEqual(await createsOf(w), records);
    const answers = await stopped.restart();
    assertKept(stopped, answers, 'agreement_pending');
    for (const answer of answers) {
      assert.match(answer.message, /not known whether its order record was sent/);
      assert.match(answer.message, /seller was not paid/);
      assert.match(answer.message, /restart this server and call dacs_buy with its purchase ID/);
    }
    assert.equal(countedToday(w), need);
    setLimit(w, totalOf(reserved, 'remaining') + need - short);
    if (short) assert.throws(() => walletLedger(w).checkPurchase(need, 'purchase'), { code: 'purchase_budget_cap_exceeded' });
    else assert.doesNotThrow(() => walletLedger(w).checkPurchase(need, 'purchase'));
    async function blocked() {
      const rows = w.reserved(), attempt = await buyOther(stopped);
      assert.deepEqual([attempt.isError, attempt.view.code, attempt.view.blockingPurchaseId], [true, 'purchase_wallet_blocked', id], describeAnswer(stopped, attempt.view));
      checkNoEffects(stopped, { ...attempt, rows });
      assert.deepEqual(await createsOf(w), records);
    }
    await blocked();
    stopped.passEnd();
    assertKept(stopped, await stopped.restart(), 'agreement_pending');
    assert.equal(today(w), day);
    assert.equal(countedToday(w), need);
    stopped.passDay();
    assertKept(stopped, await stopped.restart(), 'agreement_pending');
    assert.notEqual(today(w), day);
    assert.equal(countedToday(w), 0n);
    setLimit(w, need);
    assert.doesNotThrow(() => walletLedger(w).checkPurchase(need, 'purchase'));
    assert.throws(() => walletLedger(w).checkPurchase(need + 1n, 'purchase'), { code: 'purchase_budget_cap_exceeded' });
    await blocked();
  });
});

/** A purchase that stopped with `states` in the wallet's records of its order record, and that the next start has cancelled. */
async function cancelledWorld(t, states) {
  const stopped = await stoppedWorld(t, states.length ? HANDOFF : HOST), { w, id } = stopped;
  const { openDurableWalletJournal } = await import('@kynesyslabs/dacs-client/wallet/durable-journal');
  const { nativeWalletLaneKey } = await import('@kynesyslabs/dacs-client/wallet/effect-history');
  const { TP1_APPROVED_IDENTITY_RECORD } = await import('@kynesyslabs/dacs/wire');
  const slots = savedJournal(w).useIntents[id], address = JSON.parse(slots['1:anchor-create'].originalRequest).params[0].transaction.content.from;
  const durableJournal = openDurableWalletJournal({ path: `${w.keystorePath}.wallet-journal.sqlite`, mode: 'open' });
  try {
    await fileRecords({ durableJournal, walletLane: nativeWalletLaneKey(TP1_APPROVED_IDENTITY_RECORD, address), saved: () => ({ slots }) }, id, states.map(state => `p1:${state}`));
  } finally { durableJournal.close(); }
  assert.deepEqual(await createsOf(w), states);
  assertKept(stopped, await stopped.restart(), 'cancelled');
  assert.equal(countedToday(stopped.w), stopped.need);
  return stopped;
}

// The client retires no plan while its journal has a signed copy of the order record, also when the records say that it was held back. The purchase is
// cancelled, but its slot stays open, both amounts count and the wallet starts nothing new.
for (const states of [['signed', 'signed-held'], ['signed', 'confirm-started', 'confirm-withheld']]) test(`an order record with ${states.at(-1)} counts at the daily limit and blocks the next purchase`, async t => {
  for (const short of [0n, 1n]) await t.test(short ? 'a limit that is one unit lower' : 'a limit that just fits', async t => {
    const stopped = await cancelledWorld(t, states), { w, id, reserved, need, day } = stopped;
    async function blocked() {
      const { writeState, closed, unsigned } = savedJournal(w).useIntents[id]['1:anchor-create'];
      assert.deepEqual([writeState, closed, unsigned], ['unsent', false, undefined]);
      const rows = w.reserved(), attempt = await buyOther(stopped);
      assert.deepEqual([attempt.isError, attempt.view.code, attempt.view.blockingPurchaseId], [true, 'purchase_wallet_blocked', id], describeAnswer(stopped, attempt.view));
      checkNoEffects(stopped, { ...attempt, rows });
      assert.deepEqual(await createsOf(w), states);
    }
    setLimit(w, totalOf(reserved, 'remaining') + need - short);
    if (short) assert.throws(() => walletLedger(w).checkPurchase(need, 'purchase'), { code: 'purchase_budget_cap_exceeded' });
    else assert.doesNotThrow(() => walletLedger(w).checkPurchase(need, 'purchase'));
    await blocked();
    stopped.passEnd();
    assertKept(stopped, await stopped.restart(), 'cancelled');
    assert.deepEqual([today(w), countedToday(w)], [day, need]);

    stopped.passDay();
    assertKept(stopped, await stopped.restart(), 'cancelled');
    assert.notEqual(today(w), day);
    assert.equal(countedToday(w), 0n, 'nothing counts for the next day');
    setLimit(w, need);
    assert.doesNotThrow(() => walletLedger(w).checkPurchase(need, 'purchase'));
    assert.throws(() => walletLedger(w).checkPurchase(need + 1n, 'purchase'), { code: 'purchase_budget_cap_exceeded' });
    await blocked();
  });
});

test(`the next purchase after ${HOST} is decided at the daily limit`, async t => {
  async function ended(t) {
    const stopped = await cancelledWorld(t, []);
    assert.equal(savedJournal(stopped.w).useIntents[stopped.id]['1:anchor-create'].unsigned.neverClaimed, true);
    return stopped;
  }
  await t.test('a limit that just fits', async t => {
    const stopped = await ended(t), { w, reserved, need, day } = stopped;
    const attempt = await withRoom(stopped, totalOf(reserved, 'remaining') + need);
    attempt.result();
    await checkPurchase(t, stopped, attempt);
    stopped.passEnd();
    assertKept(stopped, await stopped.restart(), 'cancelled');
    assert.equal(today(w), day);

    stopped.passDay();
    assertKept(stopped, await stopped.restart(), 'cancelled');
    assert.notEqual(today(w), day);
    assert.equal(countedToday(w), 0n, 'nothing counts for the next day');
    setLimit(w, need);
    assert.doesNotThrow(() => walletLedger(w).checkPurchase(need, 'purchase'));
    assert.throws(() => walletLedger(w).checkPurchase(need + 1n, 'purchase'), { code: 'purchase_budget_cap_exceeded' });
  });
  await t.test('a limit that is one unit lower', async t => {
    const stopped = await ended(t), { reserved, need } = stopped;
    const attempt = await withoutRoom(stopped, totalOf(reserved, 'remaining') + need - 1n);
    attempt.result();
    checkNoEffects(stopped, attempt);
    assertKept(stopped, await stopped.restart(), 'cancelled');
    await assertBuysOther(t, stopped, totalOf(reserved, 'remaining') + need);
  });
});
