// A purchase whose order record was approved and never claimed, because its process stopped in between: how long both reserved amounts stay, and what the
// saved approval can still do. Through the real server and the real purchase factory over a scripted node, Directory and seller.
// Each saved state comes from a process of its own, and each test opens a copy of its files. With more arguments this file is that process:
// node unsent-approved.test.mjs <state> <file it writes> [<file it goes on from>].
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, cpSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, mock, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { accepted, createFactoryWorld, LISTING_ID, observed, SELLER, SELLER_ORIGIN } from '../helpers/factory-world.mjs';

const { fixedPriceAgreementLogicalAddress, sha256Hex } = await import('@kynesyslabs/dacs');
const { SpendLedger } = await import('../../dist/spend.js');
const { doubles } = await import('../helpers/purchase-doubles.mjs');
const { createStartSeller, signedListing } = await import('../helpers/start-seller.mjs');
const { row: listingRow } = await import('./fixtures/listing.mjs');

const OTHER_ID = 'second-report', DAY = 86_400_000;
const amountsOf = (w, id) => w.reserved().filter(({ purchaseId }) => purchaseId === id).sort((a, b) => a.stage < b.stage ? -1 : 1);
const journalFile = w => JSON.parse(readFileSync(`${w.keystorePath}.purchases.json`, 'utf8'));
/** The client's saved purchase with its history. */
function savedPurchase(w, id) {
  const db = new DatabaseSync(`${w.keystorePath}.purchases.sqlite`, { readOnly: true });
  try {
    const { state, ...row } = db.prepare('SELECT * FROM operations WHERE id = ?').get(id);
    return { ...row, protocol: JSON.parse(state).protocol, history: db.prepare('SELECT seq, at, type, data FROM operation_events WHERE operation_id = ? ORDER BY seq').all(id).map(({ data, ...event }) => ({ ...event, data: JSON.parse(data) })) };
  } finally { db.close(); }
}

/** A world on the files of `saved`, a minute later. Its seller offers a second Listing too, and its clock can be moved. */
async function openWorld(t, saved, { answer = () => 'approve' } = {}) {
  const realNow = performance.now.bind(performance), locator = `stor-${sha256Hex(`${SELLER.claim} ${OTHER_ID}`).slice(0, 40)}`;
  // It begins a day up, because the counter of the approval guard must not go below zero when the clock is set back.
  let shift = DAY, other = null;
  // The world and the approval guard both follow this clock.
  t.mock.method(performance, 'now', () => realNow() + shift);
  const rows = () => [[w.listing, w.locator], [other, locator]].map(([listing, at]) => listingRow(listing, { anchor: { kind: 'storage-program', locator: at },
    catalogObservedAt: w.clock.now() - 3_600_000, offering: { title: listing.offering.title }, pricing: { kind: 'fixed' } }));
  const w = await createFactoryWorld(t, { from: saved, answer,
    chain(name, data) {
      if (!['storage-program', 'getStorageProgram'].includes(name) || data?.storageAddress !== locator) return undefined;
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
      doubles.sellers.set(SELLER_ORIGIN, seller);
      w.sellers.push(seller);
    }
    return real(given);
  };
  const { id } = saved, end = Date.parse(savedPurchase(w, id).expires_at), nextOrder = { ...w.request, listingId: OTHER_ID, new_purchase: true };
  return { w, id, end, nextOrder, passEnd() { shift += end - w.clock.now() + 1; }, passDay() { shift += DAY; },
    /** Sets the clock back to ten minutes before the end of the purchase's time. */
    turnBack() { shift += end - 600_000 - w.clock.now(); } };
}

/** Calls `act(before, now)` right after each save of the client that changes the purchase. */
function onSave(tracker, { w, id }, act) {
  const { exec } = DatabaseSync.prototype;
  let last = savedPurchase(w, id);
  tracker.method(DatabaseSync.prototype, 'exec', function (sql) {
    const result = Reflect.apply(exec, this, [sql]);
    if (sql !== 'COMMIT') return result;
    const before = last;
    last = savedPurchase(w, id);
    if (!isDeepStrictEqual(before, last)) act(before, last);
    return result;
  });
}

// The states of the purchase, each with the one that it goes on from. Its process is killed right before the claim, or it is only paused there. Later another
// process asks for the other Listing: that order is declined at its order record, or its process is killed once the first purchase is saved as expired.
// Then a call with the ID of the first purchase comes.
const APPROVED = 'approved', PAUSED = 'paused', DROPPED = 'dropped', EXPIRED = 'expired', FREED = 'freed', EARLIER = { [DROPPED]: APPROVED, [EXPIRED]: APPROVED, [FREED]: DROPPED };
const [, , state, savedFile, earlierFile] = process.argv;
if (state) {
  let world, kept = {};
  const context = { mock, after() {} }, save = more => writeFileSync(savedFile, JSON.stringify({ ...world.saved(), ...kept, ...more }));
  if (!EARLIER[state]) {
    observed.change.createApprovalGuard = (real, given) => {
      const guard = real(given);
      return Object.freeze({ ...guard, claimPreparedWrite(...args) {
        kept = { id: args[1].purchaseId, links: world.links };
        save();
        writeSync(1, state);
        process.kill(process.pid, state === PAUSED ? 'SIGSTOP' : 'SIGKILL');
        return guard.claimPreparedWrite(...args);
      } });
    };
    // The client writes the real time into its locks and refuses a clock behind it. Noon of the next UTC day is after it, and the day of the reservation
    // does not end within the purchase's time.
    world = await createFactoryWorld(context, { startAt: Math.ceil(Date.now() / DAY) * DAY + DAY / 2 });
    const { isError = false, structuredContent } = await (await world.serverTools())('dacs_buy', world.request);
    // Only a paused process that goes on comes here.
    save({ isError, answer: structuredContent, effects: world.effects() });
    process.exit(0);
  }
  const { links, ...earlier } = JSON.parse(readFileSync(earlierFile, 'utf8')), p = await openWorld(context, earlier, { answer: ({ number }) => number === 1 ? 'approve' : 'deny' });
  world = p.w;
  kept = { id: p.id, links };
  if (state !== FREED) p.passEnd();
  if (state === EXPIRED) onSave(mock, p, () => { save(); process.kill(process.pid, 'SIGKILL'); });
  const { structuredContent: { status } } = await (await world.serverTools())('dacs_buy', state === FREED ? { purchaseId: p.id } : p.nextOrder);
  await world.closeServer();
  save();
  process.exit(status === (state === FREED ? 'expired' : 'cancelled') ? 0 : 1);
}

const home = realpathSync(mkdtempSync(join(tmpdir(), 'unsent-approved-')));
after(() => rmSync(home, { recursive: true, force: true }));
/** A copy of saved files. The wallet's private folders refuse a mode that others can read, and a copied folder has the one of the umask. */
function copyOf(saved) {
  const dir = mkdtempSync(join(home, 'copy-'));
  cpSync(saved.dir, dir, { recursive: true });
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) if (entry.isDirectory()) chmodSync(join(entry.parentPath, entry.name), 0o700);
  return { ...structuredClone(saved), dir };
}
/** Starts this file as the process of one state. */
function startProcess(name, earlier) {
  const dir = mkdtempSync(join(home, `${name}-`)), file = join(dir, 'saved.json'), from = join(dir, 'from.json'), env = { ...process.env, TMPDIR: dir };
  delete env.NODE_TEST_CONTEXT;
  if (earlier) writeFileSync(from, JSON.stringify(earlier));
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), name, file, from], { env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 180_000, killSignal: 'SIGKILL' }), log = [];
  child.stderr.on('data', bytes => log.push(bytes));
  return { child, saved: () => JSON.parse(readFileSync(file, 'utf8')), log: () => Buffer.concat(log).toString('utf8'), ended: once(child, 'close').then(([code, signal]) => signal ?? code) };
}
const states = {}, lockOf = ({ dir }) => join(dir, 'keys', 'buyer.keystore.purchase-lock');
/** A copy of the files of one state. Its process runs once, when a test first asks for it. */
const filesOf = async name => copyOf(await (states[name] ??= (async () => {
  const run = startProcess(name, EARLIER[name] && await filesOf(EARLIER[name])), isKilled = [APPROVED, EXPIRED].includes(name);
  assert.equal(await run.ended, isKilled ? 'SIGKILL' : 0, run.log());
  // A person has to take the lock file of a killed process away.
  if (isKilled) rmSync(lockOf(run.saved()));
  return run.saved();
})()));

const NO_EFFECT = { messages: 0, transactions: 0, confirms: 0, broadcasts: 0, requests: 0 };
/** What the ledger, the client and the wallet's purchase journal have saved of the purchase. */
function savedOf({ w, id }) {
  const { approvals, useIntents, reservations, settlementIntents = [] } = journalFile(w), own = rows => rows.filter(({ purchaseId }) => purchaseId === id);
  return { amounts: amountsOf(w, id), client: savedPurchase(w, id), journal: { approvals: approvals[id], slots: useIntents[id], reservations: own(reservations), settlements: own(settlementIntents) } };
}
/** What a person can ask about the purchase: its own order again, its ID and its status. */
const QUESTIONS = { 'the same order again': ({ w }) => ['dacs_buy', w.request], 'a call with the ID': ({ id }) => ['dacs_buy', { purchaseId: id }], 'a question for the status': ({ id }) => ['dacs_purchase_status', { purchaseId: id }] };

test('an approved order record that was never claimed keeps both amounts while the client has it saved, before and after the end of its time', async t => {
  const p = await openWorld(t, await filesOf(APPROVED)), { w, id } = p, saved = savedOf(p);
  assert.deepEqual([saved.client.status, saved.client.protocol.walletAnchorClaimed, saved.journal.slots['1:anchor-create'].writeState], ['agreement_pending', undefined, 'approved']);
  assert.equal(saved.client.protocol.walletAnchor.jobId, saved.client.job_id);
  assert.deepEqual(saved.amounts.map(({ stage, released, settlements }) => [stage, released, settlements]), [['anchor', false, []], ['payment', false, []]]);
  for (const { parts, remaining } of saved.amounts) assert.deepEqual(remaining, parts);
  for (const isOver of [false, true]) {
    if (isOver) p.passEnd();
    assert.equal(p.end < w.clock.now(), isOver);
    const call = await w.serverTools();
    assert.deepEqual(savedOf(p), saved, 'a start changes nothing');
    for (const [name, ask] of Object.entries(QUESTIONS)) {
      const { structuredContent: { purchaseId, status } } = await call(...ask(p));
      assert.deepEqual([purchaseId, status], [id, 'agreement_pending'], name);
      assert.deepEqual(savedOf(p), saved, `${name} changes nothing`);
    }
    await w.closeServer();
    assert.deepEqual(savedOf(p), saved);
  }
  assert.deepEqual([w.links, w.effects()], [[], NO_EFFECT]);
});

/** The functions of the client that lead to the end of an ended purchase's record, from the public call inwards. */
const CLIENT_CALLS = ['agreementSubmit', 'releaseUnusedPlans', 'retireUnsentPlanOf'];
test('the next purchase drops the approved order record of an ended purchase, and both amounts stay', async t => {
  const p = await openWorld(t, await filesOf(APPROVED)), { w, id } = p, saved = savedOf(p), saves = [], { stackTraceLimit } = Error;
  const { factory } = w.openFactory(), { adapter } = await factory.get();
  await assert.rejects(adapter.buy({ ...w.request, listingId: OTHER_ID, newPurchase: true }), { code: 'unpaid_purchase_account_limit' }, 'no other purchase begins within the time');
  await factory.close();
  assert.deepEqual([w.links, w.effects(), savedOf(p)], [[], NO_EFFECT, saved]);

  const call = await w.serverTools();
  p.passEnd();
  t.after(() => { Error.stackTraceLimit = stackTraceLimit; });
  Error.stackTraceLimit = 60;
  onSave(t.mock, p, (before, now) => { const { stack } = new Error(); saves.push({ before, now, by: CLIENT_CALLS.filter(name => stack.includes(name)), pages: w.links.length }); });
  const { structuredContent: next } = await call('dacs_buy', p.nextOrder);
  await w.closeServer();
  assert.deepEqual([next.status, next.purchaseId === id], ['settled_verified', false], JSON.stringify(next));
  // Two saves, both while the client submits the Agreement of the next purchase, before a page asks for the order record of that one.
  const { logicalAddress, receiptContentHash } = saved.client.protocol.walletAnchor;
  assert.deepEqual(saves.map(({ before, now, by, pages }) => ({ by, pages, status: [before.status, now.status], isRecordSaved: [before, now].map(({ protocol }) => protocol.walletAnchor !== null),
    events: now.history.slice(before.history.length).map(({ type, data }) => [type, data]) })), [
    { by: CLIENT_CALLS.slice(0, 2), pages: 1, status: ['agreement_pending', 'expired'], isRecordSaved: [true, true], events: [['expired', { reason: 'approval window elapsed' }]] },
    { by: CLIENT_CALLS, pages: 1, status: ['expired', 'expired'], isRecordSaved: [true, false],
      events: [['protocol_wallet_anchor_not_issued', { stage: 'agreement-signing', logicalAddress, agreementHash: receiptContentHash, reason: 'handoff-not-issued' }]] }]);
  const { client: { protocol, ...client }, ...others } = savedOf(p);
  assert.deepEqual(others, { amounts: saved.amounts, journal: saved.journal }, 'the ledger and the approval are as they were');
  // Nothing else of the saved purchase changed, apart from the end of its session and what the client counts and times with each save.
  const { updated_at, history, ...row } = client, { protocol: earlier, updated_at: earlierUpdate, history: earlierHistory, ...earlierRow } = saved.client;
  assert.deepEqual([row, history.slice(0, earlierHistory.length), updated_at > earlierUpdate], [{ ...earlierRow, status: 'expired' }, earlierHistory, true]);
  assert.deepEqual(protocol, { ...earlier, walletAnchor: null, sellerSessionFinalAt: p.end, revision: protocol.revision, progressGeneration: protocol.progressGeneration });
});

const NONE = { priceOs: 0n, networkFeeOs: 0n, storageFeeOs: 0n };
/** Both amounts are freed once, on the day of the reservation, by the release that names the close of the approval. */
function assertFreedOnce(p, { amounts }) {
  const { amounts: freed, journal: { approvals: { 1: { closed, closedRevision } }, settlements } } = savedOf(p);
  assert.equal(closed, true);
  assert.deepEqual(freed.map(row => ({ ...row, settlements: row.settlements.map(({ id, retained }) => ({ id, retained })) })),
    amounts.map(row => ({ ...row, released: true, remaining: NONE, revision: freed[0].revision, settlements: [{ id: `unsent:${row.stage}:${closedRevision}`, retained: NONE }] })));
  assert.deepEqual(settlements.map(({ stage, state: saved }) => [stage, saved]).sort(), [['anchor', 'done'], ['payment', 'done']]);
}
test('a process that stops between the two saves leaves the record and both amounts, and then a call with the ID drops the record and frees both once', async t => {
  const p = await openWorld(t, await filesOf(EXPIRED)), { w } = p, saved = savedOf(p), call = await w.serverTools();
  assert.deepEqual([saved.client.status, saved.client.protocol.walletAnchor === null, saved.client.history.at(-1).type], ['expired', false, 'expired']);
  await call(...QUESTIONS['a question for the status'](p));
  assert.deepEqual(savedOf(p), saved);
  await call(...QUESTIONS['a call with the ID'](p));
  await w.closeServer();
  const { status, protocol: { walletAnchor }, history } = savedPurchase(w, p.id);
  assert.deepEqual([status, walletAnchor, history.slice(saved.client.history.length).map(({ type }) => type)], ['expired', null, ['protocol_wallet_anchor_not_issued']]);
  assertFreedOnce(p, saved);
  assert.deepEqual([w.links, w.effects()], [[], NO_EFFECT]);
});

const partsOf = rows => rows.flatMap(({ remaining }) => Object.values(remaining)).reduce((sum, os) => sum + os, 0n);
/** What the ledger of the wallet counts for the UTC day of `time`. */
const countedOn = (w, time) => new SpendLedger(`${w.keystorePath}.purchase-budget`, 1n << 62n, () => new Date(time), w.stateDir).spentToday();
/** All that is saved of every purchase: the ledger, the wallet's purchase journal and the client's rows with their history. */
function allSaved(w) {
  const db = new DatabaseSync(`${w.keystorePath}.purchases.sqlite`, { readOnly: true });
  try { return { amounts: w.reserved(), journal: journalFile(w), rows: ['operations', 'operation_events'].map(table => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()) }; } finally { db.close(); }
}
for (const [when, isNextDay] of [['on the same day', false], ['on the next day', true]]) test(`a call with the ID ${when} frees both amounts of a dropped record once, on the day on which they were reserved`, async t => {
  const p = await openWorld(t, await filesOf(DROPPED)), { w, id } = p, saved = savedOf(p), effects = w.effects(), reservedAt = w.clock.now(), counted = countedOn(w, reservedAt);
  assert.deepEqual([saved.client.status, saved.client.protocol.walletAnchor, saved.amounts.map(({ released }) => released)], ['expired', null, [false, false]]);
  assert.deepEqual(saved.amounts.map(({ day }) => day), Array(2).fill(new Date(reservedAt).toISOString().slice(0, 10)));
  if (isNextDay) p.passDay();
  let call = await w.serverTools();
  await call('dacs_purchase_status', { purchaseId: id });
  assert.deepEqual(savedOf(p), saved, 'a start and a question for the status free nothing');

  const { structuredContent: { status } } = await call('dacs_buy', { purchaseId: id });
  assert.equal(status, 'expired');
  assertFreedOnce(p, saved);
  assert.deepEqual(savedPurchase(w, id), saved.client);
  assert.equal(countedOn(w, reservedAt), counted - partsOf(saved.amounts));
  if (isNextDay) assert.equal(countedOn(w, w.clock.now()), 0n);

  const all = allSaved(w);
  for (const ask of [{ purchaseId: id }, { purchaseId: id }, w.request]) {
    assert.equal((await call('dacs_buy', ask)).structuredContent.purchaseId, id);
    assert.deepEqual(allSaved(w), all, 'a repeat changes nothing saved');
  }
  await call('dacs_purchase_status', { purchaseId: id });
  await w.closeServer();
  call = await w.serverTools();
  await call('dacs_buy', { purchaseId: id });
  await w.closeServer();
  assert.deepEqual(allSaved(w), all, 'another start changes nothing saved');
  assert.deepEqual([w.links, w.effects()], [[], effects]);
});
