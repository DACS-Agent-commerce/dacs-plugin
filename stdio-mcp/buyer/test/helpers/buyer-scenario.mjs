// What the children of the adapter tests do. `job.role` picks one. A second child on the same files is a restart or another process.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { networkIdentityLabel, OperationError, PURCHASE_STATUS_HELP } from '@kynesyslabs/dacs-client';
import { SpendLedger } from '../../dist/spend.js';
import { createBuyerAdapter, createPurchaseTools, createPurchaseViewMapper, showDecisionPage, unboundPurchasePorts } from '../../src/buyer-adapter.mjs';
import { outcomeOf, toolRefusal } from '../../src/outcomes.mjs';
import { assertShownText, wholeTextRows } from '../../src/page.mjs';
import { createReconciliation, createSettlementEvidence } from '../../src/reconcile.mjs';
import { createReservationLane } from '../../src/reservation-lane.mjs';
import { projectSellerOutput } from '../../src/seller-output.mjs';
import { idOf, leaveRoom } from '../buyer/approval-archive-child.mjs';
import { claimWrites, DEM, MINUTE, newest, openBuyer, openFrame, person, savePurchase, settle, settleWrite, signal, touchedBy, waitFor } from './buyer-world.mjs';
import { openServer } from './registered-server.mjs';

const more = { newPurchase: true }, OTHER = 'another-report', ANCHOR = '1:anchor-create', PAYMENT = '2:payment';
/** The parts of a view that say what happened. */
const said = ({ purchaseId, status, outcome, next, message }) => ({ purchaseId, status, class: outcome.class, code: outcome.code, retry: outcome.retry, transportInvoked: outcome.transportInvoked, next, message });
/** The view in an answer, or the refusal that came instead of one. */
const saidIn = ({ value, code, message }) => value ? said(value) : { code, message };
/** Start a purchase up to the end of this build, and return what was saved. */
async function start(world, options, request = {}) {
  const b = openBuyer(world, options), { code } = await settle(b.buyer.buy({ ...b.request, ...request }));
  assert.equal(code, 'start_reached');
  return { b, operation: newest(world) };
}
const mapperOf = (world, { inputs }, more = {}) => createPurchaseViewMapper({ readers: world.readers, guard: inputs.guard, guards: inputs.guards, clock: inputs.clock, handoffTtlMs: 86_400_000, outcomeOf, heldStep: () => null, ...more });
const setStatus = ({ db }, id, status) => db.prepare('UPDATE operations SET status = ? WHERE id = ?').run(status, id);

/** What a wallet with a claimed write answers: three new purchases, and then the purchase that blocks it. */
async function blockedAnswers(world) {
  const { id } = world.readers.operation(world.db.prepare('SELECT id FROM operations ORDER BY rowid LIMIT 1').get().id), rows = [];
  for (const request of [more, { listingId: OTHER }, { listingId: OTHER, ...more }]) {
    const b = openBuyer(world), { code, message = null, details = null, touched } = await touchedBy(b, () => b.buyer.buy({ ...b.request, ...request }));
    assert.equal(b.effects(), 0);
    rows.push({ code, message, details, touched });
  }
  const b = openBuyer(world), repeat = await touchedBy(b, () => b.buyer.buy(b.request)), status = await b.buyer.status(id);
  assert.equal(repeat.value.purchaseId, id);
  return { id, rows, repeat: repeat.touched, sameView: JSON.stringify(status) === JSON.stringify(repeat.value) };
}

const roles = {
  async seam(world) {
    const { b, operation } = await start(world), card = b.cards[0].card, before = b.touched(), resumed = await touchedBy(b, () => b.buyer.resume({ purchaseId: operation.id }));
    const view = await b.buyer.status(operation.id);
    assert.deepEqual(b.touched(), before);
    assert.ok(Object.isFrozen(view) && Object.isFrozen(view.outcome) && Object.isFrozen(view.labels) && Object.isFrozen(view.approvals));
    return { effects: b.effects(), events: b.events, resumed: { ...resumed, view: said(resumed.value) }, view: said(view), stage: view.stage, approvals: view.approvals, card: card.rows.find(([name]) => name === 'Network')[1],
      labels: view.labels, expected: { network: networkIdentityLabel(operation.terms.domain), status: PURCHASE_STATUS_HELP.agreement_pending } };
  },
  /** Every saved status next to local traces of a payment. A copy of the row in the journal is never proof. */
  async statuses(world) {
    const { b, operation: { id } } = await start(world), rows = {};
    world.ops.record(id, 'broadcast_reported', { txHash: 'TEST' });
    await claimWrites(world.fixture.journal, id, [ANCHOR, PAYMENT], world.fixture.clock.now());
    for (const status of Object.keys(PURCHASE_STATUS_HELP)) {
      setStatus(world, id, status);
      const before = JSON.stringify([b.touched(), world.readers.history(id)]), view = await b.buyer.status(id);
      assert.equal(JSON.stringify([b.touched(), world.readers.history(id)]), before, 'a status call changed something');
      assert.equal(view.labels.status, PURCHASE_STATUS_HELP[status]);
      rows[status] = said(view);
    }
    return { id, rows, unknown: await settle(b.buyer.status('pur_' + '0'.repeat(16))), malformed: await settle(b.buyer.status('../x')) };
  },
  async plainHttp(world) {
    const { b, operation: { id } } = await start(world), usual = await b.buyer.status(id), refuse = name => () => { throw Error(`${name} was called`); };
    for (const name of ['balance', 'fee', 'nonce', 'identity']) world.fixture.chainState[name] = refuse(name);
    const calls = Object.fromEntries(['prepare', 'cancel'].map(name => [name, refuse(name)])), c = openBuyer(world, { ports: { service: calls, protocol: { supportsMode: refuse('protocol') }, getListing: refuse('listing'), walletFor: refuse('wallet'),
      guard: { beginStep: refuse('guard'), reapproval: refuse('guard'), paymentClockReady: refuse('guard') }, lane: { coverage: refuse('lane'), registerStep: refuse('lane') }, reconciliation: { requireReconciled: refuse('reconciliation'), heldStep: () => null },
      journal: { withLock: refuse('journal'), read: refuse('journal'), isLive: refuse('journal') }, page: { prepare: refuse('page') }, terminal: { acquire: refuse('terminal') }, verifier: { verify: refuse('verifier') },
      assertPayeeAllowed: refuse('payee'), ledger: { checkPurchase: refuse('ledger') } } }), before = { ...world.fixture.counts };
    const view = await c.buyer.status(id);
    assert.deepEqual(world.fixture.counts, before);
    return { usual: said(usual), view: said(view), isSame: JSON.stringify(view) === JSON.stringify(usual) };
  },
  async diagnostics(world) {
    const stop = { reason: null }, b = openBuyer(world, { stop }), rows = [];
    for (const reason of [null, 'kill', 'plugin_held', null]) { stop.reason = reason; rows.push(b.buyer.diagnostics()); }
    stop.reason = 'kill';
    return { rows, preview: openBuyer(world, { ports: { mode: 'simulated' } }).buyer.diagnostics(), stopped: await touchedBy(b, () => b.buyer.buy(b.request)), touchedAll: b.touched() };
  },
  async unbound(world) {
    const b = openBuyer(world), { getListing, page, terminal, guards, mode, clock } = b.inputs, buyer = createBuyerAdapter({ ...unboundPurchasePorts(), getListing, page, terminal, guards, mode, clock });
    return { buy: await touchedBy(b, () => buyer.buy(b.request)), again: await touchedBy(b, () => buyer.buy({ ...b.request, ...more })) };
  },

  /** A second request while the first page is still open. */
  async openPage(world) {
    const held = Promise.withResolvers(), b = openBuyer(world, { answer: async link => { await person.leave(link); await held.promise; return person.deny(link); } });
    const first = settle(b.buyer.buy(b.request));
    while (!b.visits.length) await new Promise(resolve => { setTimeout(resolve, 5); });
    const once = await touchedBy(b, () => b.buyer.buy(b.request)), twice = await touchedBy(b, () => Promise.all([b.buyer.buy(b.request), b.buyer.buy(b.request)]));
    held.resolve();
    const answer = await first;
    return { once: { ...saidIn(once), touched: once.touched }, isSame: !!twice.value?.every(view => JSON.stringify(view) === JSON.stringify(once.value)), touched: twice.touched, first: saidIn(answer), operations: b.operations(), cards: b.cards.length, effects: b.effects() };
  },
  /** One of two processes that start the same purchase at the same moment. */
  async race(world) {
    const b = openBuyer(world), { code = null, value } = await settle(b.buyer.buy(b.request));
    // A process that met the lock can be done before the other one has saved anything.
    return { code: code ?? value.outcome.code, id: value?.purchaseId ?? null, cards: b.cards.length, terminals: b.touched().terminals, closed: b.events.filter(event => event === 'close').length, links: b.links.length, effects: b.effects(), saved: b.operations() ? newest(world).id : null };
  },
  /** A conflict of the key while the purchase is being saved, as another process causes it. The client passes the error on. */
  async conflicts(world) {
    const { verifier } = world.fixture.options, { verify } = verifier, rows = {};
    const during = (count, run) => { let n = 0; verifier.verify = async request => { const verdict = await verify(request); if (n++ && n <= count + 1) run(); return verdict; }; };
    const conflict = () => { throw new OperationError('idempotency_conflict', 'another process saved this key'); };
    for (const [name, count] of [['twice', 2], ['once', 1]]) {
      during(count, conflict);
      const b = openBuyer(world), { code, touched } = await touchedBy(b, () => b.buyer.buy(b.request));
      rows[name] = { code, touched, effects: b.effects() };
    }
    if (rows.once.code !== 'start_reached') return rows;
    // A purchase of another request under the same key: refused at once, with nothing read or asked.
    const { request } = savePurchase(world, newest(world), OTHER, { asked: { version: 7 } }), b = openBuyer(world);
    rows.different = await touchedBy(b, () => b.buyer.buy(request));
    return { code: rows.different.code, touched: rows.different.touched, twice: rows.twice, once: rows.once };
  },
  /** Another process saves the same purchase while this one still checks the Listing. */
  async overtaken(world) {
    const { verifier } = world.fixture.options, { verify } = verifier, first = await start(world, {}, more), { b } = first;
    let n = 0;
    const winner = {};
    verifier.verify = async request => { const verdict = await verify(request); if (++n === 2) Object.assign(winner, savePurchase(world, first.operation, b.request.listingId)); return verdict; };
    const answer = await touchedBy(b, () => b.buyer.buy(b.request));
    return { ...saidIn(answer), isWinner: answer.value?.purchaseId === winner.id, touched: answer.touched };
  },
  async stoppedBeforePage(world) {
    const b = openBuyer(world, { beforePage() { process.exit(9); } });
    await b.buyer.buy(b.request);
  },
  async repeat(world) {
    const saved = newest(world), b = openBuyer(world, { payees: { allowed: world.job.allowed ?? null } }), answer = await touchedBy(b, () => b.buyer.buy(b.request));
    return { ...saidIn(answer), isSaved: answer.value?.purchaseId === saved.id, touched: answer.touched, effects: b.effects(), last: world.readers.history(saved.id).at(-1).type, operations: b.operations() };
  },

  /** End the first approval in the way that `job.how` names. */
  async unanswered(world) {
    const { clock, chainState } = world.fixture, { how } = world.job, late = value => { clock.advance(31 * MINUTE); return value; };
    let movedAfterBegin = false;
    const expiredClock = { now() {
      if (!movedAfterBegin && world.db.prepare("SELECT 1 FROM operation_events WHERE type = 'protocol_seller_session_begin_requested' LIMIT 1").get()) {
        movedAfterBegin = true;
        clock.advance(31 * MINUTE);
      }
      return clock.now();
    } };
    const b = openBuyer(world, {
      declined: { answer: person.deny }, expired: { answer: async link => late(await person.leave(link)) },
      // The clock moves past the saved deadline between askFirst's first check and showDecisionPage's check, once agreementBeginRequest has run.
      expiredDuringBegin: { ports: { clock: expiredClock } },
      // The time of the purchase passes before its page is prepared, or only the time of the page before its printed link works.
      latePage: { beforePage() { clock.advance(31 * MINUTE); } },
      lateLink: { wrapHandle: handle => ({ ...handle, activate() { clock.advance(5 * MINUTE + 1); handle.activate(); } }) },
      // Only the time of the page is over, and the client still cancels the purchase.
      pageExpired: { answer: async link => { const seen = await person.leave(link); clock.advance(5 * MINUTE + 1); return seen; } },
      // The person says no, and the time runs out before the answer is handled.
      lateNo: { answer: person.deny, wrapHandle: handle => ({ ...handle, decision: handle.decision.then(late) }) },
      // The client refuses the cancel, or the purchase is in a state that it does not cancel.
      noAccess: { answer: link => { chainState.isAccessClosed = true; return person.deny(link); } }, moved: { answer: link => { setStatus(world, newest(world).id, 'broadcast_reported'); return person.deny(link); } },
      settled: { answer: link => { setStatus(world, newest(world).id, 'payment_failed'); return person.deny(link); } },
    }[how]), first = await settle(b.buyer.buy(b.request));
    chainState.isAccessClosed = false;
    const { id, accountId } = newest(world), again = await touchedBy(b, () => b.buyer.buy(b.request));
    for (const { value } of [first, again]) if (value) assert.equal(value.purchaseId, id);
    return { first: saidIn(first), again: saidIn(again), touched: again.touched, last: world.readers.history(id).at(-1).type, isOwn: accountId === world.accountId, cards: b.cards.length, effects: b.effects() };
  },
  /** Purchases that ended before a signature, and some that look like it. */
  async endedPurchases(world) {
    const { operation } = await start(world, {}, more), b = openBuyer(world), rows = {}, prompt = 'protocol_seller_session_begin_requested';
    for (const [name, change] of Object.entries({
      'without the text': { status: 'cancelled', protocol: { sessionBegin: undefined } }, 'expired without the text': { status: 'expired', events: ['expired'] }, 'with the text': { status: 'cancelled', events: [prompt, 'cancelled'] },
      signed: { status: 'cancelled', events: [prompt, 'protocol_seller_session_begin_signed', 'cancelled'] }, 'signed state': { status: 'cancelled', events: [prompt], protocol: { sessionBegin: { body: {} } } },
      delegated: { status: 'expired', protocol: { sessionDelegation: {} } }, planned: { status: 'cancelled', protocol: { planned: {} } }, anchored: { status: 'cancelled', protocol: { walletAnchor: {} } },
      dispatched: { status: 'cancelled', events: ['buyer_test_dispatch'] },
    })) {
      // A status without its ending event leaves an earlier payment open for review.
      if (change.events?.at(-1) !== change.status) change.events = [...(change.events ?? []), change.status];
      const { id, request } = savePurchase(world, operation, name.replaceAll(' ', '-'), change), { value, touched } = await touchedBy(b, () => b.buyer.buy(request));
      assert.equal(value.purchaseId, id);
      assert.deepEqual(touched, { byKey: 1 }, name);
      rows[name] = said(value);
    }
    const before = b.operations(), fresh = await settle(b.buyer.buy({ ...b.request, ...more }));
    return { rows, fresh: { code: fresh.code, created: b.operations() - before, isNew: newest(world).id !== operation.id } };
  },
  /** Purchases that ended without a yes, ordered again before and after their records were found not to match. */
  async endedAndHeld(world) {
    const { operation } = await start(world, {}, more), held = new Set(), rows = {};
    const b = openBuyer(world, { ports: { reconciliation: { requireReconciled() { throw Error('no step may run'); }, heldStep: id => held.has(id) ? 'unmatched-reservation' : null } } });
    for (const status of ['expired', 'cancelled']) {
      const { id, request } = savePurchase(world, operation, `held-${status}`, { status, events: [status] }), before = await b.buyer.buy(request);
      held.add(id);
      const again = await touchedBy(b, () => b.buyer.buy(request)), shown = await b.buyer.status(id);
      rows[status] = { isSame: [before, again.value, shown].every(({ purchaseId }) => purchaseId === id), before: said(before), again: said(again.value), touched: again.touched, asStatus: JSON.stringify(shown) === JSON.stringify(again.value) };
    }
    return { rows, effects: b.effects() };
  },
  async accounts(world) {
    const rows = [];
    for (const accountId of ['another-account', undefined]) {
      const b = openBuyer(world, { ports: { accountId } }), { code, touched } = await touchedBy(b, () => b.buyer.buy(b.request));
      rows.push({ isRefused: typeof code === 'string' && code !== 'start_reached', operations: touched.operations ?? 0, cards: touched.cards ?? 0, effects: b.effects() });
    }
    const { operation } = await start(world);
    return { rows, isOwn: operation.accountId === world.accountId };
  },

  /** The first process of the withdrawn Listing: it starts a purchase through the tools. */
  async listed(world) {
    const b = openBuyer(world), { result, isError, ...rest } = await createPurchaseTools(b.buyer).buy(b.request);
    assert.deepEqual(rest, {});
    return { result, isError, touched: b.touched(), id: newest(world).id };
  },
  /** The second process: the Listing cannot be read, is refused or is another one by now. */
  async withdrawn(world) {
    const { verifier } = world.fixture.options, { verify } = verifier, { id } = newest(world), rows = [];
    const refusing = code => () => { throw new OperationError(code, 'private words'); };
    for (const [name, { listing, check }] of Object.entries({ withdrawn: { listing: refusing('listing_not_found') }, unread: { listing: refusing('directory_origin_required') }, held: { check: refusing('profile_not_admitted') },
      mismatch: { check: async request => { const verdict = await verify(request); verdict.listing.listingVersion = 9; return verdict; } }, unsold: { listing: () => ({ verified: true, purchasable: false, purchaseReason: 'private words' }) } })) {
      verifier.verify = check ?? verify;
      const b = openBuyer(world, listing && { listing }), tools = createPurchaseTools(b.buyer), again = await touchedBy(b, () => tools.buy(b.request));
      const controls = [];
      for (const request of [{ new_purchase: true }, { listingId: OTHER }]) { const { value, touched } = await touchedBy(b, () => tools.buy({ ...b.request, ...request })); controls.push({ code: value.result.code, isError: value.isError, touched }); }
      const { isError, result } = again.value;
      rows.push({ name, again: { isError, isSame: result.purchaseId === id, code: result.code ?? result.outcome.code, touched: again.touched }, controls });
      assert.equal(b.effects(), 0);
    }
    verifier.verify = verify;
    // The same key under another account belongs to somebody else, so the request takes the whole way.
    const readers = { ...world.readers, operationByKey: () => null }, b = openBuyer(world, { ports: { readers }, listing: () => ({ verified: false }) });
    return { rows, foreign: (await touchedBy(b, () => b.buyer.buy(b.request))).code, foreignListings: b.touched().listing };
  },

  async fullRecord(world) {
    const { operation: { id } } = await start(world), b = openBuyer(world), tools = createPurchaseTools(b.buyer);
    await world.fixture.journal.withLock(owner => leaveRoom(world.fixture.journal, owner, idOf(0), { bound: 'file', short: 1 }));
    const full = await touchedBy(b, () => tools.buy({ ...b.request, new_purchase: true })), again = await touchedBy(b, () => tools.buy(b.request));
    return { full: full.value, touched: full.touched, again: { code: again.value.result.outcome.code, isSame: again.value.result.purchaseId === id, touched: again.touched }, effects: b.effects() };
  },
  async spellings(world) {
    await start(world);
    const b = openBuyer(world), tools = createPurchaseTools(b.buyer), { seller, version } = b.request, rows = [];
    for (const change of [{ seller: undefined }, { note: 'x' }, { seller: seller + '?foo=bar' }, { seller: seller.toUpperCase() }, { version: String(version) }, { mode: 'keystore' }]) {
      const request = { ...b.request, ...change }, direct = await touchedBy(b, () => b.buyer.buy(request)), tool = await touchedBy(b, () => tools.buy(request));
      rows.push({ codes: [direct.code, tool.value.result.code], touched: [direct.touched, tool.touched] });
    }
    return { rows, right: (await b.buyer.buy(b.request)).outcome.code, effects: b.effects() };
  },
  /** A new purchase for each answer that the port about the seller can give, and then a repeat of the one that it let through. */
  async admission(world) {
    const rows = {}, given = [], coded = code => Object.assign(Error('the reader said this'), { code }), stop = { reason: null };
    let isEnded = null;
    const waits = (listing, { signal }) => { stop.reason = 'kill'; return new Promise((resolve, reject) => { signal.addEventListener('abort', () => { isEnded = true; reject(coded('enrollment_unavailable')); }); }); };
    for (const [name, isSellerAdmitted] of Object.entries({
      listed: async () => true, 'not listed': async () => false, 'no answer': async () => undefined, 'another value': async () => 'true', 'a list': async () => [],
      'a failed read': async () => { throw coded('enrollment_timeout'); }, 'a reader that throws at once': () => { throw coded('seller_not_admitted'); },
      'a closed factory': async () => { throw coded('purchase_composition_closed'); }, 'a stop during the read': waits, 'a stop before the answer': async () => { stop.reason = 'plugin_held'; return true; },
    })) {
      stop.reason = null;
      const b = openBuyer(world, { stop, ports: { isSellerAdmitted(listing, ...rest) { given.push(listing); return isSellerAdmitted(listing, ...rest); } } });
      const { code, details, touched } = await touchedBy(b, () => b.buyer.buy({ ...b.request, ...more }));
      rows[name] = { code, ...details && { details }, touched, effects: b.effects() };
    }
    stop.reason = null;
    const saved = newest(world), said = {};
    for (const [name, answer] of [['not listed', async () => false], ['unread', async () => { throw coded('enrollment_unverified'); }]]) {
      const b = openBuyer(world, { ports: { isSellerAdmitted: answer } });
      said[name] = await createPurchaseTools(b.buyer).buy({ ...b.request, new_purchase: true });
    }
    const { id, request } = savePurchase(world, saved, OTHER), repeat = openBuyer(world, { ports: { isSellerAdmitted() { throw Error('a repeat asks nothing'); } } }), found = await touchedBy(repeat, () => repeat.buyer.buy(request));
    return { rows, said, given, listing: { ...openBuyer(world).request, contentHash: saved.terms.listing.contentHash }, isEnded, found: { isSame: found.value?.purchaseId === id, touched: found.touched } };
  },
  async cost(world) {
    const { chainState } = world.fixture, limit = 7_500_000_000n, rows = {}, code = 'fee_read_failed', tools = b => createPurchaseTools(b.buyer);
    for (const [name, fee] of [['at the limit', limit], ['over', limit + 1n], ['unread', () => { throw Object.assign(Error('no fee'), { code }); }], ['malformed', '1']]) {
      chainState.fee = fee;
      const b = openBuyer(world), { code: found, touched } = await touchedBy(b, () => b.buyer.buy({ ...b.request, ...more }));
      rows[name] = { code: found, touched, effects: b.effects() };
    }
    chainState.fee = limit + 1n;
    const b = openBuyer(world), said = await tools(b).buy({ ...b.request, new_purchase: true });
    // A purchase that exists is found although its fees would be too high now.
    const { id, request } = savePurchase(world, newest(world), OTHER), found = await touchedBy(b, () => b.buyer.buy(request));
    return { rows, said, found: { isSame: found.value.purchaseId === id, code: found.value.outcome.code, touched: found.touched } };
  },

  /** The process that leaves a write claimed and unanswered. It stays open until a second one has asked. */
  async leavesWrite(world) {
    const { storeDir, issued } = world.job, { operation: { id } } = await start(world);
    await claimWrites(world.fixture.journal, id, issued, world.fixture.clock.now());
    const answers = await blockedAnswers(world);
    signal(join(storeDir, 'claimed'));
    await waitFor(join(storeDir, 'asked'));
    return answers;
  },
  async asksBeside(world) {
    const { storeDir } = world.job;
    await waitFor(join(storeDir, 'claimed'));
    const answers = await blockedAnswers(world);
    signal(join(storeDir, 'asked'));
    return answers;
  },
  async asksAfter(world) {
    const { stage } = world.job, answers = await blockedAnswers(world);
    await settleWrite(world.fixture.journal, answers.id, stage);
    if (stage === 'payment') await settleWrite(world.fixture.journal, answers.id, 'anchor');
    const b = openBuyer(world), { code } = await settle(b.buyer.buy({ ...b.request, ...more }));
    return { ...answers, settled: { code, cards: b.cards.length } };
  },
  /** An approved purchase whose own steps run before and after another process claims a write. */
  async stepsBeside(world) {
    const { storeDir } = world.job, { b, operation: { id } } = await start(world), step = openFrame(world, b), kinds = ['start', 'pay', 'renewal'], own = {}, blocked = {};
    await claimWrites(world.fixture.journal, id, [ANCHOR], world.fixture.clock.now());
    for (const kind of kinds) own[kind] = await step(id, kind);
    signal(join(storeDir, 'approved'));
    await waitFor(join(storeDir, 'claimed'));
    for (const kind of kinds) blocked[kind] = await step(id, kind);
    return { own, blocked };
  },
  async claimsBeside(world) {
    const { storeDir, other } = world.job;
    await waitFor(join(storeDir, 'approved'));
    await claimWrites(world.fixture.journal, other, [ANCHOR], world.fixture.clock.now());
    signal(join(storeDir, 'claimed'));
    return { claimed: other };
  },
  /** A process in the middle of a step, until another one has asked for steps of the same purchase. */
  async holdsStep(world) {
    const { storeDir } = world.job, { b, operation: { id } } = await start(world), step = openFrame(world, b);
    const { value, calls } = await step(id, 'start', { async work() { signal(join(storeDir, 'working')); await waitFor(join(storeDir, 'refused')); return 'worked'; } });
    signal(join(storeDir, 'ended'));
    return { value, calls };
  },
  async asksDuringStep(world) {
    const { storeDir } = world.job, b = openBuyer(world), step = openFrame(world, b), rows = {};
    await waitFor(join(storeDir, 'working'));
    const { id } = newest(world);
    for (const kind of ['start', 'pay', 'renewal']) { const { code, calls } = await step(id, kind); rows[kind] = { code, calls }; }
    signal(join(storeDir, 'refused'));
    await waitFor(join(storeDir, 'ended'));
    return { rows, after: (await step(id, 'start')).value };
  },
  /** Steps whose save fails, or stays uncertain, before a wallet is opened. */
  async failedSave(world) {
    const { b, operation: { id } } = await start(world), step = openFrame(world, b), look = async () => said(await b.buyer.status(id)), before = await look(), rows = [];
    for (const kind of ['start', 'pay']) for (const reason of ['purchase_journal_write_refused', 'purchase_journal_commit_uncertain']) {
      const { code, calls } = await step(id, kind, { async record() { throw Object.assign(Error(reason), { code: reason }); } });
      rows.push({ kind, code, calls, view: await look() });
    }
    return { id, before, rows, after: (await step(id, 'start')).value, effects: b.effects() };
  },

  async payees(world) {
    const { allowed: given, seller } = world.job, list = { allowed: given === 'own' ? ['0x' + seller.split(':').at(-1)] : given }, b = openBuyer(world, { payees: list }), rows = {}, before = b.totals();
    const run = async (name, call) => { const { code, value, touched } = await touchedBy(b, call); rows[name] = { code: code ?? value.outcome.code, touched }; };
    await run('new', () => b.buyer.buy(b.request));
    await run('repeat', () => b.buyer.buy(b.request));
    const { id } = newest(world), step = openFrame(world, b), steps = {};
    for (const [name, allowed] of [['as given', list.allowed], ['removed', ['0x' + '1'.repeat(64)]], ['malformed', 'malformed']]) {
      list.allowed = allowed;
      const { code = null, calls } = await step(id, 'pay');
      steps[name] = { code, calls };
    }
    return { rows, steps, status: (await b.buyer.status(id)).purchaseId === id, isUnchanged: b.totals() === before, effects: b.effects() };
  },

  async noAgreement(world) {
    const { b, operation } = await start(world, {}, more), { id, request } = savePurchase(world, operation, OTHER, { terms: { protocol: undefined } }), before = b.totals(), step = openFrame(world, b);
    const { code, touched } = await touchedBy(b, () => b.buyer.buy(request)), steps = {};
    for (const kind of ['start', 'pay', 'renewal']) steps[kind] = await step(id, kind);
    steps.page = await step(id, 'renewal', { afterPreflight: () => 'shown' });
    return { buy: { code, touched }, steps: Object.fromEntries(Object.entries(steps).map(([kind, { code, calls }]) => [kind, { code, calls }])), control: (await step(operation.id, 'start')).value,
      status: (await b.buyer.status(id)).purchaseId === id, isUnchanged: b.totals() === before, effects: b.effects() };
  },

  /** What a step makes of the answers to its own requests, with the mark that it took right before each one. */
  async answers(world) {
    const views = {}, dispatch = 'buyer_test_dispatch', refused = Object.freeze({ answerClass: 'definite', code: 'payee_unknown' });
    const run = async (name, work) => {
      const { b, operation: { id } } = await start(world, {}, more), step = openFrame(world, b), map = mapperOf(world, b);
      const { value } = await step(id, 'start', { work: given => work({ ...given, id, note: type => world.ops.record(id, type, {}), view: (clientResult, historyMark) => said(map(world.readers.operation(id), { clientResult, historyMark })) }) });
      views[name] = value;
      return { b, id };
    };
    const { b, id } = await run('first', ({ markHistory, note, view }) => { const mark = markHistory(); note(dispatch); note('buyer_test_refused'); return view(refused, mark); });
    views.status = said(await b.buyer.status(id));
    await run('after an earlier request', ({ historyMark, markHistory, note, view }) => { note(dispatch); const mark = markHistory(); note(dispatch); assert.ok(mark > historyMark); return view(refused, mark); });
    for (const answerClass of ['definite', 'failed-bootstrap']) await run(`second request, ${answerClass}`, ({ markHistory, note, view }) => {
      const first = markHistory();
      note(dispatch);
      assert.equal(view({ answerClass: 'result', code: 'ok' }, first).class, 'result');
      const second = markHistory();
      note(dispatch);
      return view({ ...refused, answerClass }, second);
    });
    const unreadable = { ...world.readers, history() { throw Error('unreadable'); } };
    for (const [name, clientResult] of [['unreadable, refused', refused], ['unreadable, local', new OperationError('a_code', 'private')]]) {
      views[name] = said(mapperOf(world, b, { readers: unreadable })(world.readers.operation(id), { clientResult, historyMark: null }));
    }
    return { id, views };
  },
  async statusAgain(world) { return said(await openBuyer(world).buyer.status(world.job.id)); },

  /** The page refusals of the first approval, raised inside a later step of the frame. */
  async laterPages(world) {
    const { clock } = world.fixture, texts = {}, first = {}, card = { headline: 'START the second step', digest: 'd'.repeat(64), rows: [['Second card', 'yes']] };
    const wrong = { card: { digest: 'e'.repeat(64) }, text: 'another text' }, fromStep = {
      approval_expired: show => show({ card, expiresAt: clock.now() }), approval_expiry_invalid: show => show({ card }), approval_card_invalid: () => wholeTextRows('Text', 'a\u202eb'), approval_prompt_mismatch: () => assertShownText(wrong.card, wrong.text),
    };
    for (const isDispatched of [false, true]) for (const [code, raise] of Object.entries(fromStep)) {
      const { b, operation: { id } } = await start(world, {}, more), step = openFrame(world, b), show = showDecisionPage.bind({ page: b.inputs.page, terminal: b.inputs.terminal, guards: b.inputs.guards, clock });
      let thrown;
      const { code: found } = await step(id, 'start', { work: async () => { if (isDispatched) world.ops.record(id, 'buyer_test_dispatch', {}); try { return await raise(show); } catch (error) { thrown = error; throw error; } } });
      const view = said(mapperOf(world, b)(world.readers.operation(id), { clientResult: thrown }));
      texts[`${code}, ${isDispatched ? 'after' : 'before'} a request`] = { code: found, tool: toolRefusal(thrown).message ?? null, message: view.message, class: view.class };
    }
    // A no and a silence at a later page are words without a text.
    for (const [answer, word] of [[person.deny, 'declined'], [async link => { await person.leave(link); clock.advance(2 * MINUTE); }, 'expired']]) {
      const b = openBuyer(world, { answer }), show = showDecisionPage.bind({ page: b.inputs.page, terminal: b.inputs.terminal, guards: b.inputs.guards, clock });
      texts[word] = await show({ card, expiresAt: clock.now() + MINUTE });
    }
    // The same codes from the first approval do carry their text.
    const late = openBuyer(world, { pageNow: () => clock.now() + 40 * MINUTE }), { code, message } = saidIn(await settle(late.buyer.buy({ ...late.request, ...more })));
    first[code] = message;
    return { texts, first };
  },
  /** Something may have left while the first page was open. No answer of `buy` is a refusal then. */
  async afterDispatch(world) {
    const rows = {}, dispatch = async link => { world.ops.record(newest(world).id, 'buyer_test_dispatch', {}); return person.leave(link); }, stop = { reason: null };
    for (const [name, options] of Object.entries({ stopped: { stop, answer: async link => { await dispatch(link); stop.reason = 'kill'; } }, declined: { answer: async link => { await dispatch(link); return person.deny(link); } },
      failed: { answer: dispatch, wrapHandle: handle => ({ ...handle, activate() { handle.activate(); throw Error('late failure'); } }) } })) {
      const b = openBuyer(world, options), { value, code } = await settle(b.buyer.buy({ ...b.request, ...more }));
      stop.reason = null;
      rows[name] = value ? said(value) : { code };
      delete rows[name].purchaseId;
    }
    return rows;
  },

  /** Create purchases A (open), B (matched), ended C, settled D and uncertain E, reserve/bind all five, and kill children after writing open settlement rows for A, C, D and E. */
  async setupHeld(world) {
    const { storeDir, keystoreRealPath } = world.job, { clock, journal } = world.fixture;
    const { b, operation: opA } = await start(world);
    const { id: idB } = savePurchase(world, opA, OTHER);
    const { id: idC, request: requestC } = savePurchase(world, opA, 'ended-report', { status: 'cancelled', events: ['cancelled'], protocol: { sessionBegin: undefined } });
    const { id: idD, request: requestD } = savePurchase(world, opA, 'settled-report', {
      status: 'settled_verified', events: ['protocol_native_wallet_guard_issued', 'broadcast_reported'],
      protocol: { stage: 'completed', bundle: { buyerCopyReadBack: true }, nativePaymentLaneIssued: true },
    });
    const { id: idE, request: requestE } = savePurchase(world, opA, 'uncertain-report', {
      status: 'payment_uncertain', events: ['protocol_native_wallet_guard_issued', 'payment_uncertain'],
      protocol: { stage: 'seller-committed', nativePaymentLaneIssued: true },
    });
    const budgetDir = keystoreRealPath + '.purchase-budget', limitDir = join(storeDir, 'state'), day = () => new Date(clock.now());
    mkdirSync(budgetDir, { recursive: true });
    const ledger = new SpendLedger(budgetDir, 10_000n * DEM, day, limitDir);
    const lane = createReservationLane({ ledger, journal, clock: day, stopCheck: () => false, currentHistorySeq: () => 5, isVerifiedEvidence: () => true });
    await journal.withLock(async owner => {
      for (const pid of [opA.id, idB, idC, idD, idE]) {
        await lane.reserveForPurchase(owner, { purchaseId: pid, priceOs: DEM, storageReserveOs: 2n * DEM });
        await lane.bindReservedWrite(owner, { purchaseId: pid, stage: 'anchor', operationId: pid, reservedWriteId: 'a'.repeat(64) });
        await lane.bindReservedWrite(owner, { purchaseId: pid, stage: 'payment', operationId: pid, reservedWriteId: `dem-transfer:${pid}:7` });
      }
    });
    const ledgerBytes = readFileSync(join(budgetDir, 'spend-ledger.json'));
    const childSource = `
      import { SpendLedger } from ${JSON.stringify(new URL('../../dist/spend.js', import.meta.url).href)};
      import { createPurchaseJournal } from ${JSON.stringify(new URL('../../src/journal.mjs', import.meta.url).href)};
      import { createReservationLane } from ${JSON.stringify(new URL('../../src/reservation-lane.mjs', import.meta.url).href)};
      const [keystorePath, budgetDir, limitDir, purchaseId, time] = process.argv.slice(1);
      const clock = () => new Date(Number(time)), journal = createPurchaseJournal({ keystorePath });
      const ledger = new SpendLedger(budgetDir, 10_000n * 1_000_000_000n, clock, limitDir);
      let held = false;
      const lane = createReservationLane({ ledger, clock, stopCheck: () => false, currentHistorySeq: () => 5, isVerifiedEvidence: () => true,
        journal: { ...journal, async updateUnderOwner(owner, mutator) {
          const result = await journal.updateUnderOwner(owner, mutator);
          if (!held) { held = true; process.stdout.write('written\\n'); await new Promise(resolve => setTimeout(resolve, 60_000)); }
          return result;
        } } });
      await journal.withLock(owner => lane.settleStage(owner, { purchaseId, stage: 'payment', settlementId: 'paid-' + purchaseId,
        outcome: { kind: 'executed', feeOs: 1_000_000_000n }, historySeq: 5, expectedRevision: journal.liveView().revision }));
    `;
    for (const pid of [opA.id, idC, idD, idE]) {
      const child = spawn(process.execPath, ['--input-type=module', '-e', childSource, keystoreRealPath, budgetDir, limitDir, pid, String(clock.now())], { stdio: ['ignore', 'pipe', 'inherit'] });
      const ended = once(child, 'exit');
      const [line] = await Promise.race([once(createInterface(child.stdout), 'line'), ended.then(() => { throw Error('settlement child ended early'); })]);
      assert.equal(line, 'written');
      child.kill('SIGKILL');
      assert.deepEqual(await ended, [null, 'SIGKILL']);
      assert.equal((await settle(journal.withLock(() => {}))).code, 'journal_locked');
      unlinkSync(keystoreRealPath + '.purchase-lock');
    }
    assert.deepEqual(readFileSync(join(budgetDir, 'spend-ledger.json')), ledgerBytes);
    return { idA: opA.id, idB, idC, idD, idE, requestA: b.request, requestC, requestD, requestE };
  },

  /** Fresh process on the killed files: registered status before and after run, adapter/tools status, second run, repeated buy, and port refusals. */
  async heldStatus(world) {
    const { storeDir, keystoreRealPath, databasePath, idA, idB, idC, idD, idE, requestA, requestC, requestD, requestE } = world.job, { clock, journal, counts } = world.fixture;
    const budgetDir = keystoreRealPath + '.purchase-budget', limitDir = join(storeDir, 'state'), day = () => new Date(clock.now());
    const ledger = new SpendLedger(budgetDir, 10_000n * DEM, day, limitDir);
    let lockCalls = 0, runCalls = 0, requireCalls = 0, nodeReads = 0;
    const heldCalls = [];
    const trackedJournal = { ...journal, withLock(...args) { lockCalls++; return journal.withLock(...args); } };
    const recReaders = { operation: id => world.readers.operation(id), history: id => world.readers.history(id),
      withEffectHistory: async (_, __, work) => work({ readChecked: async () => [] }),
      passiveVerification: async () => { nodeReads++; throw Error('unexpected node read'); } };
    const settlementEvidence = createSettlementEvidence({ readers: recReaders, journal, ledger });
    const lane = createReservationLane({ ledger, journal, clock: day, stopCheck: () => false,
      currentHistorySeq: settlementEvidence.currentHistorySeq, isVerifiedEvidence: settlementEvidence.isVerifiedEvidence });
    const realReconciliation = createReconciliation({ journal, ledger, lane, readers: recReaders, settlementEvidence, clock });
    const reconciliation = {
      run(...args) { runCalls++; return realReconciliation.run(...args); },
      requireReconciled(...args) { requireCalls++; return realReconciliation.requireReconciled(...args); },
      heldStep(id) { heldCalls.push(id); return realReconciliation.heldStep(id); },
    };
    const s = await openServer(world, { ports: { journal: trackedJournal, reconciliation, ledger } });
    const tools = createPurchaseTools(s.b.buyer);
    const snapshot = () => [join(budgetDir, 'spend-ledger.json'), keystoreRealPath + '.purchases.json', databasePath].map(p => readFileSync(p).toString('base64'));
    const reset = () => { lockCalls = 0; runCalls = 0; requireCalls = 0; nodeReads = 0; heldCalls.length = 0; };
    const countSnapshot = () => ({ ...counts });

    // Before reconciliation runs: registered status answers the saved views and touches nothing.
    const filesBeforePre = snapshot(), countsBeforePre = countSnapshot();
    const preA = await s.status(idA), preB = await s.status(idB), preC = await s.status(idC), preD = await s.status(idD), preE = await s.status(idE);
    const preMeta = { heldCalls: [...heldCalls], lockCalls, runCalls, requireCalls, nodeReads,
      filesSame: JSON.stringify(snapshot()) === JSON.stringify(filesBeforePre), countsSame: JSON.stringify(countSnapshot()) === JSON.stringify(countsBeforePre) };

    // One full run holds A, C, D and E as unmatched-reservation and leaves B clear.
    await journal.withLock(owner => reconciliation.run(owner));
    reset();
    const filesBeforePost = snapshot(), countsBeforePost = countSnapshot();

    // After the run: direct adapter status, tool status, and registered MCP status (which checks both text JSON and structuredContent).
    const directA = await s.b.buyer.status(idA);
    const toolA = await tools.status({ purchaseId: idA });
    const regA = await s.status(idA);
    const directB = await s.b.buyer.status(idB);
    const regB = await s.status(idB);
    const directC = await s.b.buyer.status(idC);
    const regC = await s.status(idC);
    const directD = await s.b.buyer.status(idD);
    const regD = await s.status(idD);
    const directE = await s.b.buyer.status(idE);
    const regE = await s.status(idE);
    const postMeta = { heldCalls: [...heldCalls], lockCalls, runCalls, requireCalls, nodeReads,
      filesSame: JSON.stringify(snapshot()) === JSON.stringify(filesBeforePost), countsSame: JSON.stringify(countSnapshot()) === JSON.stringify(countsBeforePost) };

    // A second full run right after the status calls still succeeds (proving status did not begin serving).
    const secondRunCode = (await settle(journal.withLock(owner => realReconciliation.run(owner)))).code;

    // Activated, unstopped default buy of A, ended C, settled D and uncertain E: operationByKey hit + admitted prepare replay gives the held answer.
    const opsBeforeBuy = s.b.operations();
    const repeatA = await touchedBy(s.b, () => s.b.buyer.buy(requestA));
    const repeatC = await touchedBy(s.b, () => s.b.buyer.buy(requestC));
    const repeatD = await touchedBy(s.b, () => s.b.buyer.buy(requestD));
    const repeatE = await touchedBy(s.b, () => s.b.buyer.buy(requestE));
    const repeatMeta = { operationsDelta: s.b.operations() - opsBeforeBuy, effects: s.b.effects(), cards: s.b.cards.length };

    // Another held step leaves durable views alone.
    // For an open and a paid purchase the registered answer has the instructions of this server in its label, so these views are read the way that the tool shows them.
    const shown = view => projectSellerOutput('dacs_purchase_status', view);
    const otherSteps = {}, stripError = obj => Object.fromEntries(Object.entries(obj).filter(([k]) => k !== 'isError'));
    for (const step of ['run-incomplete', 'orphan-settlement', 'retry-exhausted', 'payment-readback-unavailable', 'anchor-readback-unavailable']) {
      const map = mapperOf(world, s.b, { heldStep: () => step });
      otherSteps[step] = { aSame: JSON.stringify(shown(map(world.readers.operation(idA)))) === JSON.stringify(stripError(preA.answer)),
        cSame: JSON.stringify(map(world.readers.operation(idC))) === JSON.stringify(stripError(preC.answer)),
        dSame: JSON.stringify(shown(map(world.readers.operation(idD)))) === JSON.stringify(stripError(preD.answer)),
        eView: map(world.readers.operation(idE)) };
    }

    // Construction and unbound port refusals.
    const mapperRefusals = [];
    for (const bad of [undefined, null, 7, 'unmatched-reservation', {}]) {
      const opts = { readers: world.readers, guard: s.b.inputs.guard, guards: s.b.inputs.guards, clock: s.b.inputs.clock, handoffTtlMs: 86_400_000, outcomeOf };
      if (bad !== undefined) opts.heldStep = bad;
      try { createPurchaseViewMapper(opts); mapperRefusals.push('accepted'); } catch (error) { mapperRefusals.push(error.code ?? error.name); }
    }
    const adapterRefusals = [];
    for (const bad of [undefined, {}, { requireReconciled() {}, heldStep: null }]) {
      try { createBuyerAdapter({ ...s.b.inputs, reconciliation: bad }); adapterRefusals.push('accepted'); } catch (error) { adapterRefusals.push(error.code ?? error.name); }
    }
    let unboundCode = 'accepted';
    try { unboundPurchasePorts().reconciliation.heldStep(idA); } catch (error) { unboundCode = error.code ?? error.name; }

    await s.client.close();
    return { preA: preA.answer, preB: preB.answer, preC: preC.answer, preD: preD.answer, preE: preE.answer, preMeta,
      directA, toolA, regA: regA.answer, directB, regB: regB.answer, directC, regC: regC.answer, directD, regD: regD.answer, directE, regE: regE.answer,
      postMeta, secondRunCode, repeatA, repeatC, repeatD, repeatE, repeatMeta, otherSteps, mapperRefusals, adapterRefusals, unboundCode };
  },
};
export default world => roles[world.job.role](world);
