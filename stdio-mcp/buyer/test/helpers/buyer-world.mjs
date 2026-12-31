// The buyer over the purchase test service, inside a child process: the real adapter, page, terminal lease, checks and spending limits, and
// a person who answers the page over HTTP. A start ends at the first check of its first locked step, with start_reached. Whatever would open a
// wallet, reserve money or start a guarded step counts and fails.
import { linkFromWrite } from './approval-link.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { contentHash } from '@kynesyslabs/dacs/canonical';
import { OFFLINE_AGREEMENT_MODE, OperationError } from '@kynesyslabs/dacs-client';
import { SpendLedger } from '../../dist/spend.js';
import { addBinding, addIntent, keptRequest, markIssued } from '../../src/approval-records.mjs';
import { createApprovalTerminal } from '../../src/approval-terminal.mjs';
import { createBuyerAdapter, createStepFrame } from '../../src/buyer-adapter.mjs';
import { createPageApproval } from '../../src/page.mjs';
import { createPurchaseGates } from '../../src/purchase-gates.mjs';
import { approvalsOf, paidRequest } from '../buyer/approval-archive-child.mjs';

export const DEM = 1_000_000_000n, MINUTE = 60_000;
/** More open purchases of one wallet than the client allows by default, for a scenario that needs several. */
export const MANY = Object.freeze({ maxUnpaidPerAccount: 50, maxUnpaidPerWallet: 50, maxStartsPerHour: 50 });
export const requestOf = ({ job: { listingId, version, seller } }) => ({ listingId, version, seller });
export const defaultKey = ({ listingId, version, seller }) => 'stdio-first:' + createHash('sha256').update(JSON.stringify([listingId, version, seller])).digest('hex');
/** What a call answered, as plain data: `{code: null, value}` or `{code, message, details?}`. */
export const settle = promise => Promise.resolve(promise).then(value => ({ code: null, value }), ({ code = null, message, details }) => ({ code, message, ...details && { details } }));
/** The text of a page as a person reads it. */
export const textOf = html => html.replace(/<[^>]*>/g, '\n').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
/** Wait for a file that another process of the same scenario writes. */
export async function waitFor(path) {
  for (let left = 600; !existsSync(path); left--) { assert.ok(left > 0, 'the other process did not answer'); await wait(50); }
}
export const signal = path => writeFileSync(path, 'done');

const visit = async (link, action) => {
  const page = await fetch(link), html = await page.text(), { origin } = new URL(link);
  const reply = action && await fetch(`${link}/${action}`, { method: 'POST', headers: { origin } });
  return { status: page.status, html, reply: reply ? reply.status : null };
};
/** What the person does with a link. `leave` only reads the page. */
export const person = { approve: link => visit(link, 'approve'), deny: link => visit(link, 'deny'), leave: link => visit(link) };
export const statusOf = link => fetch(link).then(({ status }) => status, () => 'closed');

/** Save the approvals and paid requests of a purchase as its steps do, and claim the writes named in `issued`. */
export async function claimWrites(journal, id, issued, now) {
  await journal.withLock(async owner => {
    const { approval1, approval2 } = approvalsOf(id, { now }), writes = [paidRequest(id, 'anchor-create'), paidRequest(id, 'payment')];
    await journal.updateApprovals(owner, section => writes.reduce((next, write) => addIntent(next, { purchaseId: id, slot: write.slot, kept: keptRequest(write) }),
      [approval1, approval2].reduce((next, binding, at) => addBinding(next, { purchaseId: id, approval: at + 1, binding }), section)));
    await journal.updateApprovals(owner, section => issued.reduce((next, slot) => markIssued(next, { purchaseId: id, slot }), section));
  });
  if (issued.includes('2:payment')) await journal.update(document => {
    document.entries[id] = { agreementAnchor: 'done', payment: 'issued' };
    document.active = id;
  });
}
/** Save that the write of one stage was settled with evidence. Only the journal's own release ends a payment that is out. */
export async function settleWrite(journal, purchaseId, stage) {
  await journal.update(document => {
    (document.settlementIntents ??= []).push({ stage, key: `${purchaseId}:${stage}`, purchaseId, intentId: `${purchaseId}:${stage}`, settlementId: `${purchaseId}:${stage}`, release: true,
      retained: { priceOs: '0', networkFeeOs: '0', storageFeeOs: '0' }, historySeq: 1, expectedRevision: 1, state: 'done' });
  });
  if (stage === 'payment') await journal.withLock(owner => journal.releaseIssuedPayment(owner, { purchaseId, to: 'done', expectedRevision: journal.liveView().revision, isProven: () => true }));
}

/**
 * Open a buyer. `answer(link, n)` is the person at the page number n. `terminalFault` is 'open', 'throw', 'short' or 'close'. `wrapHandle`
 * changes the page's handle and `beforePage` runs before it is prepared. `payees.allowed` is null for no list, a list, or 'malformed'.
 * `stop.reason` stops the writes. `limitOs` is the user's daily limit, or null for none. `ports` replaces inputs of the adapter.
 */
export function openBuyer(world, { answer = person.approve, terminalFault, wrapHandle = handle => handle, beforePage = () => {}, payees = { allowed: null }, stop = { reason: null }, limitOs = 1000n * DEM,
  listing: readListing = request => ({ verified: true, purchasable: true, coordinates: request, contentHash: contentHash(world.fixture.listing) }), pageNow, ports = {} } = {}) {
  const { service, protocol, readers, accountId, job: { storeDir }, fixture: { clock, counts, journal, options } } = world;
  const seen = { listing: 0, byKey: 0, wallet: 0, step: 0, lane: 0 }, events = [], links = [], cards = [], visits = [];
  const never = name => () => { seen[name]++; throw Object.assign(Error(name), { code: 'unexpected_fixture_effect' }); };
  // The person opens a link once it is printed and its page is active.
  let isActive = false;
  const openLink = () => { if (isActive && links.length > visits.length) { isActive = false; visits.push(answer(links.at(-1), visits.length + 1)); } };
  const real = createPageApproval({ now: pageNow ?? (() => clock.now()) });
  const page = { async prepare(input) {
    events.push('prepare');
    await beforePage(input);
    const handle = await real.prepare(input);
    events.push('prepared');
    cards.push(input);
    return wrapHandle({ url: handle.url, decision: handle.decision, cancel() { events.push('cancel'); handle.cancel(); },
      activate() {
        events.push('activate');
        handle.activate();
        isActive = true;
        openLink();
      } }, handle);
  } };
  const terminal = createApprovalTerminal({
    openSync(path, flags) { assert.deepEqual([path, flags], ['/dev/tty', 'w']); events.push('acquire'); if (terminalFault === 'open') throw Error('no terminal'); return 9; },
    writeSync(fd, text) {
      events.push('write');
      links.push(linkFromWrite(text));
      openLink();
      if (terminalFault === 'throw') throw Error('the terminal is gone');
      return Buffer.byteLength(text) - (terminalFault === 'short' ? 1 : 0);
    },
    closeSync() { events.push('close'); if (terminalFault === 'close') throw Error('close failed'); },
  });
  const guards = { effectsStopped: () => stop.reason !== null, effectsStoppedReason: () => stop.reason };
  const assertPayeeAllowed = payee => {
    if (payees.allowed === 'malformed') throw new OperationError('purchase_allowlist_invalid', 'the address list cannot be read');
    if (payees.allowed && !payees.allowed.includes(payee)) throw new OperationError('purchase_payee_not_allowed', 'the address is not on the list');
  };
  // The wallet's own ledger, next to the folder with the limit that the user set.
  const budgetDir = join(storeDir, 'budget'), limitDir = join(storeDir, 'state'), day = () => new Date(clock.now()), ledger = new SpendLedger(budgetDir, 10_000n * DEM, day, limitDir);
  if (limitOs !== null) new SpendLedger(limitDir, 10_000n * DEM, day).setUserLimit(limitOs);
  const inputs = { accountId, service, protocol, readers: { ...readers, operationByKey(key) { seen.byKey++; return readers.operationByKey(key); } }, async getListing(request) { seen.listing++; return readListing(request); },
    walletFor: never('wallet'), guard: { beginStep: never('step'), reapproval: () => null, paymentClockReady: () => true, paymentClaimFailure: () => null }, lane: { coverage: never('lane'), registerStep: never('lane') }, reconciliation: { requireReconciled() { throw new OperationError('start_reached', 'start_reached'); }, heldStep: () => null },
    anchorPermit: { withStep: never('step') }, savedPurchases: { savePurchase: never('lane'), getPurchase: never('lane'), saveCharge: never('lane'), getCharge: never('lane') }, binding: {}, purchasesOf: world.purchasesOf, isSellerAdmitted: async () => true, journal, page, terminal, guards, verifier: options.verifier, mode: 'keystore', clock, assertPayeeAllowed, ledger, ...ports };
  const operations = () => world.db.prepare('SELECT count(*) AS n FROM operations').get().n, saved = (...types) => world.db.prepare(`SELECT count(*) AS n FROM operation_events WHERE type IN (${types.map(() => '?')})`).get(...types).n;
  const totalsFile = join(budgetDir, 'spend-ledger.json'), totals = () => { try { return readFileSync(totalsFile, 'utf8'); } catch (error) { return error.code; } };
  return {
    buyer: createBuyerAdapter(inputs), inputs, seen, events, links, cards, visits, limitFile: join(limitDir, 'limits.json'), totalsFile, totals, realPage: real, request: requestOf(world), operations,
    /** Every call that would sign, send, reserve or open a wallet. It is always 0 here. */
    effects: () => seen.wallet + seen.step + seen.lane + counts.nativeWrites + counts.nativeFetch + counts.boundary + counts.resolver,
    /** What was touched so far. `operations`, `prompts` and `ended` are what the client saved: purchases, texts to sign, and purchases that ended. */
    touched: () => ({ listing: seen.listing, byKey: seen.byKey, verifier: counts.verifier, fee: counts.fee, operations: operations(), prompts: saved('protocol_seller_session_begin_requested'),
      ended: saved('cancelled', 'expired'), cards: cards.length, terminals: events.filter(event => event === 'acquire').length }),
  };
}
/** Run one call and answer it with what it touched, leaving out every count that stayed the same. */
export async function touchedBy(b, call) {
  const before = b.touched(), answer = await settle(call()), after = b.touched();
  return { ...answer, touched: Object.fromEntries(Object.entries(after).filter(([name, count]) => count !== before[name]).map(([name, count]) => [name, count - before[name]])) };
}

/** The purchase that was saved last. */
export const newest = ({ db, readers }) => readers.operation(db.prepare('SELECT id FROM operations ORDER BY rowid DESC LIMIT 1').get().id);
/**
 * Save a purchase of another Listing the way the client's own writer does, with the facts of `source`. The buyer finds it by its default key.
 * `events` are added to its history, `status` and `protocol` change what is saved, and `asked` changes the request that it belongs to.
 */
export function savePurchase(world, source, listingId, { status, events = [], protocol = {}, terms = {}, asked = {} } = {}) {
  const request = { ...requestOf(world), listingId }, { operation: { id } } = world.ops.createIdempotent({ accountId: world.accountId, kind: 'purchase', idempotencyKey: defaultKey(request),
    status: 'agreement_pending', terms: { ...source.terms, ...terms }, termsHash: 'a'.repeat(64), expiresAt: source.expiresAt, state: { ...source.state, protocol: { ...source.state.protocol, ...protocol } },
    request: { ...request, wallet: source.terms.buyer.wallet, protocol: OFFLINE_AGREEMENT_MODE, ...asked } });
  for (const type of events) world.ops.record(id, type, {});
  if (status) world.db.prepare('UPDATE operations SET status = ? WHERE id = ?').run(status, id);
  return { id, request };
}

const STEPS = { start: { stages: ['anchor'], approval: 1 }, pay: { stages: ['payment'], approval: 2 }, renewal: { stages: [], approval: 'R' } };
/**
 * The real step frame over the real readers, journal and checks of a buyer. Everything after the checks only writes its name down.
 * `step(id, kind, more)` runs one start, pay or renewal and answers it with those names.
 */
export function openFrame({ readers, service, fixture: { journal, clock } }, { inputs: { assertPayeeAllowed } }) {
  const calls = [], note = (name, answer) => () => { calls.push(name); return answer; };
  const run = createStepFrame({ readers, journal, clock, gates: createPurchaseGates({ service, journal, assertPayeeAllowed }), reconciliation: { requireReconciled() {}, heldStep: () => null },
    lane: { coverage: note('coverage'), registerStep: note('register', { release: note('release'), stillCovers() {} }) }, guard: { beginStep: note('guard', { end: note('end') }) }, walletFor: note('wallet', { close: note('close') }) });
  return async (purchaseId, kind, more) => {
    calls.length = 0;
    const deadlineAt = clock.now() + MINUTE, answer = await settle(run({ purchaseId, operationId: purchaseId + ':' + kind, priceOs: 1n, deadlineAt, ...STEPS[kind], preflight: note('preflight', { deadlineAt }),
      rollover: note('rollover'), record: () => { calls.push('record'); return { operation: readers.operation(purchaseId) }; }, work: note('work', 'worked'), ...more }));
    return { ...answer, calls: [...calls] };
  };
}
