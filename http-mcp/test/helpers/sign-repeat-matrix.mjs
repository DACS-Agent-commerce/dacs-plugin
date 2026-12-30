// The states of a purchase's one Agreement CREATE after the sign step, and the ways to ask the server about it again. Every state is
// reached over the mounted routes with the installed purchase client; `savedByHand` names those where only a suspension is written.
//
// Import ./lift-purchase-hold.mjs before this module.
import assert from 'node:assert/strict';

const { installedStart } = await import('./installed-start-world.mjs');

const suspensionOf = w => w.purchase.read().state.protocol.sellerSuspension ?? null;
const open = async (w, route, body) => {
  const answer = await w.post(route, body);
  assert.equal(answer.http, 200, `${route}: ${JSON.stringify(answer)}`);
  return answer;
};

/** The stop file appears while the seller answers a re-check, so the client meets it before its next seller request and saves its suspension. */
async function stopInRecheck(w) {
  w.beforeSellerAnswer = () => w.stopFile.create();
  await w.recheck();
  w.stopFile.remove();
}
/** The stop file is there when the client reads a payment back: the client saves its suspension. */
async function stopInReadback(w) {
  w.stopFile.create();
  await assert.rejects(w.purchase.recheck(), { code: 'writes_stopped' });
  w.stopFile.remove();
}
/** Writes the client's suspension of the purchase as the client saves it. */
export function saveByHand(w) {
  const { state } = w.purchase.read(), sellerSuspension = { id: '5d1f0f5e-0000-4000-8000-000000000002', cause: 'writes_stopped', path: null, at: new Date(w.clock.now()).toISOString() };
  w.db.prepare('UPDATE operations SET state = ? WHERE id = ?').run(JSON.stringify({ ...state, protocol: { ...state.protocol, sellerSuspension } }), w.purchase.id);
}

/** The wallet asked for a challenge under a Start and fetched nothing, and then a newer Start replaced that one. */
export async function challenged(w) {
  await w.clickStart();
  await open(w, 'agreement-create/challenge', { start: w.record().id });
  await open(w, 'intent/start', { address: w.buyer.address, buyerClick: true });
}
/** As `challenged`, with the client's claim of the request on record twice, so that every later call is the purchase client's to answer. */
export async function undecided(w) {
  await challenged(w);
  assert.equal(w.db.prepare(`INSERT INTO operation_events (operation_id, seq, at, type, data) SELECT operation_id, 9999, at, type, data FROM operation_events
    WHERE operation_id = ? AND type = 'protocol_wallet_anchor_claimed'`).run(w.purchase.id).changes, 1);
}
/** The wallet has the request. Resolves to the answer of its fetch. */
export async function fetched(w) {
  await w.clickStart();
  const claim = await w.fetchRequest();
  assert.equal(claim.http, 200, JSON.stringify(claim));
  return claim;
}
/** The wallet signed what it fetched, and its record is stored on the server. Resolves to the fetch with the `record`. */
export async function stored(w, claim) {
  const leaseId = await w.leaseCreate(claim.relayAccess);
  const record = await w.signRequest(claim.request);
  assert.equal((await w.storeRecord(claim.journalCapability, record)).stored, true);
  return { ...claim, record, leaseId };
}
async function storedOnly(w) {
  const { leaseId } = await stored(w, await fetched(w));
  // The browser closed after saving. Drop its transport connection without returning the signed grant as unused.
  await w.held.transport.walletBinding({ phase: 'release', address: w.buyer.address, leaseId });
}
async function broadcast(w, { journalCapability, record, leaseId }) {
  await w.broadcast(record, leaseId);
  assert.equal((await w.storeRecord(journalCapability, { ...record, stage: 'broadcast-accepted' })).stored, true);
}
// The transport waits up to two minutes for the inclusion of what it sent. A failed status read ends that wait at once.
async function hidden(w) {
  const claim = await stored(w, await fetched(w));
  Object.assign(w.node, { hide: true, fail: { message: 'getTransactionStatus', after: 0 } });
  await broadcast(w, claim);
  w.node.fail = null;
}
const visible = async w => broadcast(w, await stored(w, await fetched(w)));
async function approvable(w) {
  await visible(w);
  assert.equal((await w.recheck()).status, 'awaiting_approval', w.attempt());
}
async function approve(w) {
  await approvable(w);
  const { challengeId, message } = await open(w, 'challenge', { address: w.buyer.address });
  return open(w, 'approve', { challengeId, signature: w.buyer.signHex(message) });
}
// The network fee is above the limit when the payment would be handed out, so the approved purchase keeps its status.
async function approvedOnly(w) {
  const { networkFeeOs } = w.fees;
  await approvable(w);
  const { challengeId, message } = await open(w, 'challenge', { address: w.buyer.address });
  w.fees.networkFeeOs = 10n ** 15n;
  assert.equal((await w.post('approve', { challengeId, signature: w.buyer.signHex(message) })).error, 'write-fee-cap');
  w.fees.networkFeeOs = networkFeeOs;
}
const paid = async w => w.pay((await approve(w)).payload);

/**
 * Each state: `reach(world)`, the purchase's `status` there, how its suspension comes about after that, and `next`, what another purchase of
 * the same wallet meets there: the unresolved CREATE, the unresolved payment, or nothing once the CREATE is settled on the chain.
 */
export const STATES = {
  'a challenge of an older Start': { reach: challenged, suspend: saveByHand, savedByHand: true, status: 'agreement_pending', next: 'create' },
  'fetched, nothing reported': { reach: fetched, status: 'agreement_pending', next: 'create', suspend: saveByHand, savedByHand: true },
  'the signed record is stored': { reach: storedOnly, suspend: stopInRecheck, status: 'agreement_pending', next: 'create' },
  'broadcast, not visible': { reach: hidden, suspend: stopInRecheck, status: 'agreement_pending', next: 'create' },
  'broadcast and visible': { reach: visible, suspend: stopInRecheck, status: 'agreement_pending', next: 'create' },
  'awaiting approval': { reach: approvable, suspend: saveByHand, savedByHand: true, status: 'awaiting_approval', next: 'nothing' },
  approved: { reach: approvedOnly, suspend: saveByHand, savedByHand: true, status: 'approved', next: 'nothing' },
  'handed out for payment': { reach: approve, suspend: stopInReadback, status: 'payment_handoff', next: 'payment' },
  'paid, nothing reported': { reach: paid, suspend: stopInReadback, status: 'payment_handoff', next: 'payment' },
  'paid and reported': { reach: async w => open(w, 'report', { txHash: await paid(w) }), suspend: stopInReadback, status: 'broadcast_reported', next: 'payment' },
};

/** The ways to ask again. A refused Start answers with the error of the page. */
export const ACTIONS = {
  'sign step': w => w.post('intent/sign', { intent: w.record()?.id ?? 'TEST-none' }),
  'clicked Start': async w => { try { return { http: 200, ...await w.clickStart() }; } catch ({ code, message }) { return { error: code, message }; } },
  'clicked re-check': w => w.recheck({ resume: true }),
  'resuming re-check': w => w.recheck({ resume: true, resumeSuspensionId: suspensionOf(w)?.id }),
};

/** What a cell compares: the purchase, the outcome that the client saved last, its plan of the CREATE, what the wallet was given, signed and sent, and the payments handed out. */
export const facts = async w => ({ status: w.purchase.status(), attempt: w.attempt(), plan: await w.planStage(), requests: w.requests, signatures: w.agreements.length,
  saved: w.saved().map(({ delivery_id: id, request_hash: hash, state }) => ({ id, hash, state })), sent: w.sent(), payouts: w.purchase.history('payment_handoff').length });

/** Another purchase of the same wallet signs its Agreement. Resolves to what stops its CREATE, as in `next`, or to `nothing` when the wallet is asked for it. */
export async function nextPurchase(w) {
  const asked = w.requests;
  const refused = await w.second.submit().then(() => w.second.read().state.protocol.attempts.at(-1).reason, ({ code }) => code);
  if (w.requests > asked) return 'nothing';
  return purchaseBlocker(w, refused);
}

export async function purchaseBlocker(w, refused) {
  const hash = (await w.createPlan())?.authorizedTransaction?.hash;
  const detail = hash ? `its transaction is ${hash}` : 'the hash of its transaction is unknown';
  if (refused === `agreement-anchor: wallet anchor: wallet-fenced: another unresolved wallet handoff owns the nonce lane; ${detail}`) return 'create';
  return refused === 'unresolved_payment' ? 'payment' : refused;
}

/**
 * Opens a world, brings its purchase to `state` and runs `action` once, with `withdraw` after the buyer asked to withdraw the approval.
 * Returns the world with the facts before and after, the answers and the calls that the action caused.
 */
export async function runCell(t, state, action, { withdraw = false } = {}) {
  const w = await installedStart(t), { reach, suspend, status } = STATES[state];
  await reach(w);
  if (action === 'resuming re-check') await suspend(w);
  const withdrawal = withdraw ? await w.post('withdraw-approval') : null;
  const suspension = suspensionOf(w), before = await facts(w), marks = [w.node.reads.length, w.sellerRequests.length, w.submits.length + w.rechecks.length, w.calls.length];
  assert.deepEqual([before.status, suspension !== null], [status, action === 'resuming re-check'], `${state}: ${w.attempt()}`);
  const answer = await ACTIONS[action](w), after = await facts(w);
  const calls = { node: w.node.reads.slice(marks[0]), seller: w.sellerRequests.length - marks[1], client: w.submits.length + w.rechecks.length - marks[2], chain: w.calls.slice(marks[3]) };
  return { w, withdrawal, before, answer, after, calls, suspension, suspensionAfter: suspensionOf(w) };
}
