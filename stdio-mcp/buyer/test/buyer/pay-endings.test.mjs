// Every approval of a purchase is closed when Pay sees its end (33w-23 and the closing half of 33w-14).
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createAnchoredTemplate, createPayWorld, DAY, DEM, openFromTemplate, PRICE_OS, SELLER, START } from '../helpers/pay-world.mjs';

const { OperationError } = await import('@kynesyslabs/dacs-client');
const { sha256Hex } = await import('@kynesyslabs/dacs');
const { MAX_APPROVAL_SECTION_BYTES, movedApprovals, replaceReapprovalRound } = await import('../../src/approval-records.mjs');
const { PURCHASE_JOURNAL_MAX_BYTES } = await import('../../src/journal.mjs');
const { closeOpenApprovals } = await import('../../src/engine-pay.mjs');
const coded = code => new OperationError(code, code), bytes = value => Buffer.byteLength(JSON.stringify(value));

let closedTemplate = null, openTemplate = null;
/** Start as it is: Approval 1 is closed and there is no renewal. */
const getClosed = t => closedTemplate ??= createAnchoredTemplate(t);
/** Start whose close of Approval 1 failed once, with one saved renewal: 1 and 'R' are open. */
const getOpen = () => openTemplate ??= (async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pay-open-tpl-')));
  chmodSync(dir, 0o700);
  process.on('exit', () => { try { rmSync(dir, { recursive: true, force: true }); } catch {} });
  const world = await createPayWorld({ after() {}, mock: { method(o, n, f) { o[n] = f; } } }, { home: dir });
  try {
    let failures = 0;
    world.on('guard.closeBinding', run => { if (failures++ === 0) throw coded('purchase_journal_conflict'); return run(); });
    const { startRes, id, operation, priceOs, deadlineAt } = await world.startAnchored();
    assert.deepEqual([startRes.code, operation.status, failures], [null, 'awaiting_approval', 1]);
    await world.journal.withLock(owner => world.journal.updateApprovals(owner, section => {
      const { operationId, listingPin, seller, jobId, expiresAt } = JSON.parse(section.approvals[id][1].binding);
      const { sessionPublicKey } = operation.state.protocol.sessionDelegation.payload;
      return replaceReapprovalRound(section, { purchaseId: id, binding: { round: 1, operationId, sessionPublicKey, messageSha256: sha256Hex('renewal'), listingPin, seller, jobId, expiresAt } });
    }));
    return { dir, id, priceOs, deadlineAt, startAt: START };
  } finally { await world.close(); }
})();

const openOf = records => ['1', '2', 'R'].filter(name => records[name] && !records[name].closed);
const recordedOf = (world, owner, id) => { const { approvals, useIntents } = world.journal.approvalView(owner); return structuredClone({ approvals: approvals[id] ?? {}, slots: useIntents[id] ?? {} }); };
const viewOf = (world, id) => world.journal.withLock(owner => recordedOf(world, owner, id));
/** Remember what was recorded at the first close and when the amounts are read back, and which approvals were closed. */
function watch(world, id) {
  const seen = { before: null, atRun: null, closes: [] };
  world.on('guard.closeBinding', (run, owner, input) => { seen.before ??= recordedOf(world, owner, id); seen.closes.push(input.approval); return seen.fail?.(input) ?? run(); });
  world.on('reconciliation.run', (run, owner) => { seen.atRun ??= recordedOf(world, owner, id).approvals; return run(); });
  return seen;
}

const answering = (kind, action) => ({ answer(page, world) { return page.kind === kind ? action(page, world) : 'approve'; } });
const LATE = 301_000;
/** Every end that Pay sees: how it is reached, its saved status, its cause and whether Approval 2 exists by then. */
const ENDS = {
  'paid and verified': { status: 'settled_verified', bound: true },
  'declined before the handoff': { opts: answering('pay-approval', () => 'deny'), status: 'cancelled', cause: 'approval_declined' },
  'page expired before the handoff': { opts: answering('pay-approval', (page, world) => { world.advance(LATE); return 'leave'; }), status: 'cancelled', cause: 'approval_expired' },
  'purchase expired before the handoff': { opts: answering('pay-approval', (page, world) => { world.advance(DAY); return 'leave'; }), status: 'expired', cause: 'approval_expired' },
  'declined after the handoff': { opts: answering('payment', () => 'deny'), status: 'cancelled', cause: 'approval_declined', bound: true },
  'page expired after the handoff': { opts: answering('payment', (page, world) => { world.advance(LATE); return 'leave'; }), status: 'cancelled', cause: 'approval_expired', bound: true },
  'terms changed at the handoff': {
    prepare(world) {
      const changed = { transactable: true, payee: SELLER.address, price: { amount: '2.500000001', currency: 'DEM', amountOs: String(PRICE_OS + 1n) } };
      world.on('service.approve', run => { world.verifierState.override = async () => changed; return run(); });
    },
    status: 'terms_changed', bound: true,
  },
  'fees over the limit of the purchase': { prepare(world) { world.on('savedPurchases.getCharge', async () => String(16n * DEM + 1n)); }, status: 'cancelled', cause: 'purchase_charge_cap', bound: true },
  'three pages with an old fee': { opts: answering('payment', (page, world) => { world.node.height++; world.node.networkFee++; return 'approve'; }), status: 'cancelled', cause: 'paid_approval_stale', bound: true },
};

for (const [name, { opts, prepare, status, cause, bound = false }] of Object.entries(ENDS)) {
  test(`33w-23: No approval stays open after a purchase has ended: ${name}`, async t => {
    const { world, anchored } = await openFromTemplate(t, await getOpen(), opts), { id } = anchored;
    const start = await viewOf(world, id);
    assert.deepEqual(openOf(start.approvals), ['1', 'R']);
    prepare?.(world);
    const seen = watch(world, id), res = await world.pay(anchored);
    assert.equal(res.code, null, res.message);
    assert.equal(world.readers.operation(id).status, status);
    if (cause) assert.equal(res.value.outcome.cause, cause);
    assert.deepEqual(openOf((seen.before ?? start).approvals), bound ? ['1', '2', 'R'] : ['1', 'R'], 'every recorded approval was open before the end');
    const { approvals, slots } = await viewOf(world, id);
    assert.deepEqual(openOf(approvals), [], 'no approval is open after the end');
    assert.deepEqual(Object.keys(approvals), bound ? ['1', '2', 'R'] : ['1', 'R']);
    if (seen.atRun) assert.deepEqual(openOf(seen.atRun), [], 'the approvals are closed before the amounts are read back');
    for (const [slot, intent] of Object.entries(slots)) {
      assert.deepEqual([intent.closed, intent.request, intent.material, intent.originalRequest], [true, undefined, undefined, undefined], slot);
      assert.match(intent.requestHash, /^[0-9a-f]{64}$/, slot);
    }
    for (const [approval, { binding, bindingHash }] of Object.entries(start.approvals)) {
      assert.deepEqual([approvals[approval].binding, approvals[approval].bindingHash], [binding, bindingHash], approval);
    }
    assert.equal(world.node.broadcasts, status === 'settled_verified' ? 1 : 0);
  });
}

test('33w-23: a missing approval is not closed, and one that is closed already is left alone', async t => {
  const early = await openFromTemplate(t, await getClosed(t), ENDS['declined before the handoff'].opts), first = watch(early.world, early.anchored.id);
  assert.equal((await early.world.pay(early.anchored)).value.outcome.cause, 'approval_declined');
  assert.deepEqual(first.closes, []);
  const { world, anchored } = await openFromTemplate(t, await getClosed(t)), seen = watch(world, anchored.id);
  assert.equal((await world.pay(anchored)).value.status, 'settled_verified');
  assert.deepEqual(seen.closes, [2]);
  assert.deepEqual(openOf(seen.atRun), []);
});

test('33w-23: one failed close leaves the later ones closed, answers false, and the next call finishes it', async t => {
  const { world, anchored: { id } } = await openFromTemplate(t, await getOpen());
  const seen = watch(world, id), ports = { guard: world.guard, journal: world.journal };
  const close = () => world.journal.withLock(owner => closeOpenApprovals(ports, owner, { purchaseId: id, reason: 'test' }));
  seen.fail = ({ approval }) => { if (approval === 1) throw coded('purchase_journal_conflict'); };
  assert.equal(await close(), false);
  assert.deepEqual([seen.closes, openOf((await viewOf(world, id)).approvals)], [[1, 'R'], ['1']]);
  seen.fail = null;
  assert.equal(await close(), true);
  assert.deepEqual([seen.closes, openOf((await viewOf(world, id)).approvals)], [[1, 'R', 1], []]);
  assert.equal(await close(), true);
  assert.equal(seen.closes.length, 3);
  let ended = null;
  await world.journal.withLock(owner => { ended = owner; });
  assert.equal(await closeOpenApprovals(ports, ended, { purchaseId: id, reason: 'test' }), false, 'an owner whose lock is over reads nothing');
});

/** Outcomes that prove no end: the payment may still be found, or nothing ended the purchase. */
const UNPROVEN = {
  'superseded before the handoff': { opts: answering('pay-approval', (page, world) => { world.ops.transition(world.newest().id, 'awaiting_approval', 'superseded', { data: { reason: 'test' } }); return 'deny'; }), status: 'superseded' },
  'payment_failed before the handoff': { opts: answering('pay-approval', (page, world) => { world.ops.transition(world.newest().id, 'awaiting_approval', 'payment_failed', { data: { reason: 'test' } }); return 'deny'; }), status: 'payment_failed' },
  'superseded after the handoff': { opts: answering('payment', (page, world) => { world.ops.transition(world.newest().id, 'payment_handoff', 'superseded', { data: { reason: 'test' } }); return 'deny'; }), status: 'superseded', bound: true },
  'payment_failed after the handoff': { opts: answering('payment', (page, world) => { world.ops.transition(world.newest().id, 'payment_handoff', 'payment_failed', { data: { reason: 'test' } }); return 'deny'; }), status: 'payment_failed', bound: true },
  payment_uncertain: {
    // The payment was signed and sent, its answer is lost, and no read finds it yet.
    prepare(world) {
      world.on('wallet.request', async (run, request) => { const answer = await run(); if (request?.method === 'sendTransaction') throw coded('no_response'); return answer; });
      world.on('service.protocolRecheck', () => { throw coded('rpc_unavailable'); });
    },
    status: 'payment_uncertain', open: ['1', '2', 'R'],
  },
};
for (const [name, { opts, prepare, status, bound = false, open = ['1', 'R'] }] of Object.entries(UNPROVEN)) {
  test(`33w-23: the approvals stay as they were where no end is proven: ${name}`, async t => {
    const { world, anchored } = await openFromTemplate(t, await getOpen(), opts), { id } = anchored;
    prepare?.(world);
    const seen = watch(world, id), res = await world.pay(anchored);
    assert.equal(res.code, null, res.message);
    assert.equal(world.readers.operation(id).status, status);
    assert.deepEqual(openOf((await viewOf(world, id)).approvals), open);
    // The end of a payment page closes Approval 2 first, because the cancel needs that close as its proof.
    assert.deepEqual(seen.closes, bound ? [2] : []);
    assert.deepEqual((await world.saved(id)).held, ['anchor', 'payment']);
  });
}

test('33w-14: One real purchase leaves no open approval and only its hashes', async t => {
  const { world, anchored } = await openFromTemplate(t, await getOpen()), { id } = anchored, seen = watch(world, id);
  const res = await world.pay(anchored), closed = await viewOf(world, id), saved = await world.saved(id);
  assert.equal(res.value.status, 'settled_verified');
  assert.deepEqual([openOf(seen.before?.approvals ?? {}), openOf(closed.approvals)], [['1', '2', 'R'], []]);
  for (const [slot, { requestHash }] of Object.entries(seen.before.slots)) assert.deepEqual([closed.slots[slot].requestHash, closed.slots[slot].request], [requestHash, undefined], slot);

  for (const failing of [1, 2]) {
    await t.test(`a close of Approval ${failing} that fails changes no result and releases nothing`, async t => {
      const { world, anchored } = await openFromTemplate(t, await getOpen()), { id } = anchored, seen = watch(world, id);
      seen.fail = ({ approval }) => { if (approval === failing) throw coded('purchase_journal_conflict'); };
      const other = await world.pay(anchored), kept = await world.saved(id);
      assert.equal(other.code, null, other.message);
      assert.deepEqual([other.value.status, other.value.outcome, other.value.next], [res.value.status, res.value.outcome, res.value.next]);
      assert.deepEqual([kept.held, kept.entry], [saved.held, saved.entry]);
      assert.deepEqual([seen.closes, openOf(seen.atRun)], [[1, 2, 'R'], [String(failing)]]);
      assert.equal(world.node.broadcasts, 1);
    });
  }

  await t.test('40 purchases of this size stay under the limits of the journal, live and archived', t => {
    const open = seen.before, live = { approvals: {}, useIntents: {} };
    assert.ok(bytes(closed) < bytes(open), `${bytes(open)} bytes before the close, ${bytes(closed)} after it`);
    for (let n = 0; n < 40; n++) {
      const other = id.slice(0, -2) + String(n).padStart(2, '0'), { approvals, slots } = JSON.parse(JSON.stringify(closed).replaceAll(id, other));
      live.approvals[other] = approvals;
      live.useIntents[other] = slots;
    }
    assert.equal(Object.keys(live.approvals).length, 40);
    assert.ok(bytes(live) < MAX_APPROVAL_SECTION_BYTES, `${bytes(live)} live bytes`);
    const { text, members } = movedApprovals(live, { moved: {} }, Object.keys(live.approvals));
    assert.deepEqual([members.approvals, members.useIntents], [{}, {}]);
    assert.ok(Buffer.byteLength(text) < PURCHASE_JOURNAL_MAX_BYTES, `${Buffer.byteLength(text)} archived bytes`);
    t.diagnostic(JSON.stringify({ openBytes: bytes(open), closedBytes: bytes(closed), live: bytes(live), archived: Buffer.byteLength(text) }));
  });
});
