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
import { accepted, createFactoryWorld, LISTING_ID, observed, press, SELLER, SELLER_ORIGIN, settle } from '../helpers/factory-world.mjs';
import { blockedBy, FREED as SAYS_FREED, freeFrom, unclaimedText, unknownText, unsentText } from '../helpers/start-answers.mjs';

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
  return { w, id, end, nextOrder, passEnd() { shift += end - w.clock.now() + 1; }, passDay() { shift += DAY; }, moveTo(time) { shift += time - w.clock.now(); },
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

const ID = 'a call with the ID', AGAIN = 'the same order again', STATUS = 'a question for the status';
test('every answer about an approved order record that was never claimed says that nothing was paid, what still counts and from when it blocks no new purchase', async t => {
  const p = await openWorld(t, await filesOf(APPROVED)), { w, id, end } = p, saved = savedOf(p);
  for (const isOver of [false, true]) {
    if (isOver) p.passEnd();
    // The first question for the status comes before the wallet is open, and each round is a start of its own.
    const call = await w.serverTools();
    for (const name of [STATUS, ...Object.keys(QUESTIONS)]) {
      const { structuredContent: { purchaseId, status, message } } = await call(...QUESTIONS[name](p));
      assert.deepEqual([purchaseId, status, message], [id, 'agreement_pending', unclaimedText(end)], name);
      assert.doesNotMatch(message, SAYS_FREED);
    }
    await w.closeServer();
  }
  assert.deepEqual([savedOf(p), w.links, w.effects()], [saved, [], NO_EFFECT]);
});

test('an order for another Listing names the open purchase one second before the end of its time and buys one second after it, with no question for the open purchase in between', async t => {
  const p = await openWorld(t, await filesOf(APPROVED)), { w, id, end } = p, saved = savedOf(p), call = await w.serverTools();
  p.moveTo(end - 1_000);
  const { isError, structuredContent: refused } = await call('dacs_buy', p.nextOrder);
  assert.deepEqual([isError, refused], [true, blockedBy(id, end)]);
  assert.doesNotMatch(refused.message, SAYS_FREED);
  assert.deepEqual([savedOf(p), w.links, w.effects()], [saved, [], NO_EFFECT]);
  p.moveTo(end + 1_000);
  assert.ok(refused.message.includes(freeFrom(end)) && w.clock.now() < end + 60_000);
  const { structuredContent: next } = await call('dacs_buy', p.nextOrder);
  assert.deepEqual([next.status, next.purchaseId === id], ['settled_verified', false], JSON.stringify(next));
  await w.closeServer();
});

test('a purchase that ended with an unclaimed order record says that it was not sent once both amounts are freed, and before that names what is not known', async t => {
  const p = await openWorld(t, await filesOf(DROPPED)), { w, id } = p, messageOf = async (call, name) => (await call(...QUESTIONS[name](p))).structuredContent.message;
  let call = await w.serverTools();
  const kept = await messageOf(call, STATUS);
  assert.ok(kept.startsWith(`${unknownText(id)} `) && kept.includes('The reserved amount still counts toward the daily limit of the day it is counted for.'), kept);
  assert.doesNotMatch(kept, SAYS_FREED);
  for (const name of [ID, AGAIN, STATUS]) assert.equal(await messageOf(call, name), unsentText(id), name);
  await w.closeServer();
  // Another start says the same, before and after its wallet is open.
  call = await w.serverTools();
  for (const name of [STATUS, AGAIN, ID, STATUS]) assert.equal(await messageOf(call, name), unsentText(id), name);
  await w.closeServer();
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

/** The code that refused `work`, also one that the wallet answers with, or 'passed'. */
const codeOf = async work => { try { const answer = await work(); return answer?.success === false ? answer.error.code : 'passed'; } catch (error) { return error.code ?? error.message; } };
const NO_STEP = 'approval_step_required', SPENT = 'approval_write_spent';
/** What refuses each use of the dropped record, by its state and by whether the clock is back within the purchase's time. */
const REFUSALS = {
  [DROPPED]: [
    { submit: 'not_found', begin: 'approval_expired', claim: NO_STEP, record: NO_STEP, refresh: NO_STEP, wallet: 'approval_expired' },
    { submit: 'not_found', begin: 'passed', claim: SPENT, record: SPENT, refresh: SPENT, wallet: 'passed', preview: 'passed', step: 'anchor_request_changed',
      permit: 'passed', signature: 'approval_write_unclaimed', bare: 'paid_approval_required' }],
  [FREED]: [
    { submit: 'not_found', begin: 'approval_binding_closed', claim: NO_STEP, record: NO_STEP, refresh: NO_STEP, wallet: 'approval_binding_closed' },
    { submit: 'not_found', begin: 'approval_binding_closed', claim: NO_STEP, record: NO_STEP, refresh: NO_STEP, wallet: 'approval_binding_closed' }],
};
for (const [name, when] of [[DROPPED, 'before the release'], [FREED, 'after the release']]) for (const isBack of [false, true]) {
  test(`a dropped order record is not claimed and not signed ${when}, ${isBack ? 'also with the clock back within its time' : 'with its kept bytes and its approval'}`, async t => {
    const first = await filesOf(APPROVED), p = await openWorld(t, await filesOf(name)), { w, id, end } = p, saved = savedOf(p), effects = w.effects(), refusals = {};
    // The bytes and the approval as the first process saved them. A closed approval keeps only their hashes.
    const slot = JSON.parse(readFileSync(join(first.dir, 'keys', 'buyer.keystore.purchases.json'), 'utf8')).useIntents[id]['1:anchor-create'];
    const { content } = JSON.parse(slot.request), originalRequest = JSON.parse(slot.originalRequest), { feeCeilingOs } = content.content;
    if (isBack) p.turnBack();
    assert.equal(w.clock.now() < end, isBack);
    const { factory } = w.openFactory();
    await factory.get();
    const newest = part => observed.calls[part].at(-1).made, guard = newest('createApprovalGuard'), walletFor = newest('createWalletFor'), { journal, lane } = await newest('createKeystoreWalletActions'), { service, readers } = newest('buildPurchaseService');
    const attempt = async (use, work) => { let made; refusals[use] = await codeOf(async () => made = await work()); return made; };
    const write = { purchaseId: id, operationId: id, approval: 1, kind: 'anchor-create' }, whole = { ...write, content, originalRequest, material: { createPreimage: originalRequest.params[0].transaction.content.data[1], feeCeilingOs } };

    await attempt('submit', () => service.agreementSubmit({ operationId: id, token: readers.token(id) }));
    await journal.withLock(async owner => {
      const registration = name === DROPPED ? lane.registerStep(owner, { operationId: id, purchaseId: id, stages: ['anchor'] }) : null;
      const given = { purchaseId: id, operationId: id, deadlineAt: end, approval: 1, stillCovers: stage => registration?.stillCovers(stage) };
      const step = await attempt('begin', () => guard.beginStep(owner, given));
      await attempt('claim', () => guard.claimPreparedWrite(owner, write));
      await attempt('record', () => guard.recordPreparedWrite(owner, whole));
      await attempt('refresh', () => guard.refreshPreparedWrite(owner, whole));
      const wallet = await attempt('wallet', () => walletFor(owner, { ...given, priceOs: 1n, stages: ['anchor'] }));
      if (wallet) {
        const preview = await attempt('preview', () => wallet.preparePaidWrite(originalRequest, { feeCeilingOs }));
        // The wallet step of a Start, as the purchase itself uses it.
        const { anchorPermit } = observed.calls.createBuyerAdapter.at(-1).args[0], { preparePaidWrite, authorizePaidWrite } = wallet, members = { preparePaidWrite, authorizePaidWrite, feeCeilingOs };
        await anchorPermit.withStep({ owner, purchaseId: id, operationId: id, approval: 1, stage: 'anchor', wallet, guard, readOperation: () => readers.operation(id), readCharge: async () => content.content.debit.totalOs }, async step => {
          assert.equal(await codeOf(() => step.runPass(1, () => anchorPermit.obtainPaidWritePermit(originalRequest, members))), 'anchor_content_approval_required');
          step.arm({ prepared: preview.prepared, content: preview.content });
          await attempt('step', () => step.runPass(2, () => anchorPermit.obtainPaidWritePermit(originalRequest, members)));
        });
        assert.deepEqual(w.effects(), effects);
        // The wallet alone, one check further in.
        await wallet.runStep(async () => {
          const paidApproval = await attempt('permit', () => wallet.authorizePaidWrite(preview.prepared, preview.content));
          await attempt('signature', () => wallet.request(originalRequest, { paidApproval }));
          await attempt('bare', () => wallet.request(originalRequest));
        });
        await wallet.close();
      }
      step?.end();
      registration?.release();
    });
    await factory.close();
    assert.deepEqual(refusals, REFUSALS[name][Number(isBack)]);
    // The page of the killed process is gone with it.
    assert.equal((await settle(press(first.links.at(-1), 'approve'))).error?.cause?.code, 'ECONNREFUSED');
    // Before the last check the wallet reads the node twice, and signs its own login for each read. It signs nothing of the order record.
    assert.deepEqual([w.links, w.effects(), savedOf(p)], [[], { ...effects, messages: refusals.signature ? 2 : 0 }, saved]);
  });
}

const refusalOf = ({ isError = false, structuredContent: { code } }) => ({ isError, code });
test('while the process of the approved record is only paused, no other one drops or frees it, and its own late claim is refused', async t => {
  const run = startProcess(PAUSED);
  t.after(() => run.child.kill('SIGKILL'));
  await Promise.race([once(run.child.stdout, 'data'), run.ended.then(ending => assert.fail(`${ending} ${run.log()}`))]);
  const p = await openWorld(t, run.saved()), { w, id } = p, saved = savedOf(p);
  p.passEnd();
  const call = await w.serverTools();
  for (const ask of [p.nextOrder, { purchaseId: id }]) assert.deepEqual(refusalOf(await call('dacs_buy', ask)), { isError: true, code: 'journal_locked' });
  // Also when somebody takes its lock file away too early: the client's own lock of the wallet is still held by the living process.
  rmSync(lockOf(p.w));
  const { structuredContent: next } = await call('dacs_buy', p.nextOrder);
  assert.deepEqual([next.status, next.outcome.code], ['agreement_pending', 'buyer_operation_refused']);
  await call('dacs_buy', { purchaseId: id });
  await w.closeServer();
  assert.deepEqual(savedOf(p), saved);
  assert.deepEqual([w.sigs.transactions, w.node.confirms, w.node.broadcasts], [0, 0, 0]);

  // The time of the paused process has not moved on, so for it the purchase is still open.
  run.child.kill('SIGCONT');
  assert.equal(await run.ended, 0, run.log());
  const { isError, answer, effects, links } = run.saved(), { amounts, journal, client } = savedOf(p);
  assert.deepEqual([isError, answer.status, links.length, effects.transactions, effects.confirms, effects.broadcasts], [false, 'agreement_pending', 2, 0, 0, 0]);
  assert.match(JSON.stringify(answer.outcome.code), /purchase_lane_owner_required/);
  assert.deepEqual([amounts, journal, client.protocol.walletAnchorClaimed], [saved.amounts, saved.journal, undefined]);
});

for (const [when, isPageOpen] of [['its page is open', true], ['the claim is next', false]]) test(`in the same process, an order record whose time ends while ${when} is not sent, and both amounts are freed once`, async t => {
  const realNow = performance.now.bind(performance);
  let shift = 0, saved = null, late = null, p = null;
  t.mock.method(performance, 'now', () => realNow() + shift);
  const passEnd = () => {
    p = { w, id: Object.keys(journalFile(w).approvals)[0] };
    saved = savedOf(p);
    shift += Date.parse(saved.client.expires_at) - w.clock.now() + 1;
  };
  if (!isPageOpen) {
    t.after(() => { delete observed.change.createApprovalGuard; });
    observed.change.createApprovalGuard = (real, given) => { const guard = real(given); return Object.freeze({ ...guard, claimPreparedWrite(...args) { passEnd(); return guard.claimPreparedWrite(...args); } }); };
  }
  const w = await createFactoryWorld(t, { async answer({ number, link }) {
    if (!isPageOpen || number !== 2) return 'approve';
    passEnd();
    const answered = await press(link, 'approve');
    late = [answered.status, await answered.text()];
    return 'none';
  } });
  const call = await w.serverTools(), { structuredContent: { purchaseId, status } } = await call('dacs_buy', w.request);
  await Promise.allSettled(w.visits);
  assert.deepEqual([purchaseId, status, late], [p.id, 'expired', isPageOpen ? [404, 'Approval expired; run prepare again'] : null]);
  assert.equal(saved.journal.slots['1:anchor-create']?.writeState, isPageOpen ? undefined : 'approved');
  assertFreedOnce(p, saved);
  const freed = savedOf(p);
  assert.equal(freed.client.protocol.walletAnchor, null);
  assert.equal((await settle(press(w.links[1], 'approve'))).error?.cause?.code, 'ECONNREFUSED');
  for (const ask of Object.values(QUESTIONS)) await call(...ask(p));
  await w.closeServer();
  assert.deepEqual([savedOf(p), w.links.length, w.sigs.transactions, w.node.confirms, w.node.broadcasts], [freed, 2, 0, 0, 0]);
});

for (const [title, name, asks] of [['the same order again frees both amounts of a dropped record once', DROPPED, [AGAIN]], ['calls at the same time free both amounts of a dropped record once', DROPPED, [ID, ID, AGAIN, ID, AGAIN]],
  ['orders and calls after the release free nothing more', FREED, [AGAIN, ID, AGAIN, ID]]]) test(`${title}, and nothing is sent`, async t => {
  const p = await openWorld(t, await filesOf(name)), { w } = p, saved = savedOf(p), effects = w.effects();
  // Two servers over the same files take turns.
  const servers = [await w.serverTools(), await w.serverTools()], answers = await Promise.all(asks.map((ask, n) => servers[n % 2](...QUESTIONS[ask](p))));
  for (const server of servers) await server.close();
  assert.deepEqual(answers.map(({ structuredContent: { purchaseId, status } }) => [purchaseId, status]), asks.map(() => [p.id, 'expired']));
  if (name === DROPPED) assertFreedOnce(p, saved);
  else assert.deepEqual(savedOf(p), saved);
  assert.deepEqual([savedPurchase(w, p.id), w.links, w.effects()], [saved.client, [], effects]);
});
