// A continued purchase can finish its saved budget move. The payment and its approvals stay as they were.
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createPayWorld, DAY, openFromTemplate, settle, START } from '../helpers/pay-world.mjs';

const midnight = Math.ceil(START / DAY) * DAY, before = midnight - 120_000, after = midnight + 120_000;
const load = file => JSON.parse(readFileSync(file, 'utf8'));
const resume = (world, purchaseId) => settle(world.buyer.resume({ purchaseId }));
const move = 'lane.rolloverIfDue', run = 'reconciliation.run', gate = 'reconciliation.requireReconciled';
const steps = ['guard.beginStep', 'guard.recordApproval2', 'guard.closeBinding', 'guard.claimPreparedWrite', 'lane.bindReservedWrite',
  'lane.registerStep', 'lane.releaseUnsentStart', 'adapter.walletFor', 'service.approve', 'service.cancel', 'service.prepareHandoff', 'service.protocolRecheck'];
const untouched = world => [world.effects(), world.names(...steps), world.ledger.keyedAll().map(({ key, remaining, released }) => ({ key, remaining, released }))];
const files = world => [world.journalFile, world.ledgerFile].map(path => readFileSync(path, 'utf8'));
let template;
async function interrupted() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'move-')));
  chmodSync(dir, 0o700);
  process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
  let first = true;
  const buyer = await createPayWorld({ after() {}, mock: { method(obj, name, fn) { obj[name] = fn; } } }, {
    home: dir, startAt: before,
    answer(page, world) {
      if (first) { first = false; return 'deny'; }
      if (page.kind === 'pay-approval') world.advance(180_000);
      return 'approve';
    },
  });
  try {
    const other = (await buyer.buy('another-listing')).value.purchaseId;
    assert.equal(buyer.readers.operation(other).status, 'cancelled');
    buyer.ledger.rollover = () => { throw new Error('interrupted move'); };
    const { value, code } = await buyer.buy();
    const id = value?.purchaseId, { moves, revision } = load(buyer.journalFile);
    assert.ok(moves?.length, code ?? value?.outcome.code);
    const prefix = 'roll:' + id + ':' + (revision - 1);
    assert.deepEqual(moves, ['anchor', 'payment'].map(stage => ({ key: JSON.stringify([id, stage]), stage, moveId: prefix + ':' + stage, state: 'open' })));
    return { dir, id, startAt: after, prefix, other };
  } finally { await buyer.close(); }
}
async function open(t, opts) {
  const { world, anchored: { id, operation } } = await openFromTemplate(t, await (template ??= interrupted()), { allowAnchorHold: false, ...opts });
  assert.equal(world.reconciliation.heldStep(id), 'unmatched-reservation');
  return { world, id, expiresAt: operation.state.protocol.sessionDelegation.payload.expiresAt };
}

test('only the payment step and explicit continuation use the shared budget rollover', () => {
  const src = new URL('../../src/', import.meta.url);
  const modules = readdirSync(src).filter(f => f.endsWith('.mjs')).map(f => [f, readFileSync(new URL(f, src), 'utf8')]);
  const callers = pattern => modules.flatMap(([f, text]) => Array.from(text.matchAll(pattern), () => f));
  const adapter = 'buyer-adapter.mjs';
  assert.deepEqual(callers(/\brolloverIfDue\b/g), [adapter, 'reservation-lane.mjs', 'reservation-lane.mjs']);
  assert.deepEqual(callers(/\brolloverFor\b/g), [adapter, adapter, adapter]);
  const source = new Map(modules).get(adapter);
  assert.match(source, /record: ctx => step\.record\(\{ \.\.\.ctx, rollover: rolloverFor\(step\.purchaseId\)/);
  assert.match(source, /rolloverFor\(purchaseId\)\(\{ owner \}\)/);
  const pay = new Map(modules).get('engine-pay.mjs');
  assert.doesNotMatch(pay.slice(pay.indexOf('async function resume(')), /refreshPreparedWrite|renewedApprovalCard|repeatsPreview/);
});

for (const offset of [null, 0, 1]) {
  test('a restarted purchase finishes its own saved move once ' + (offset === null ? 'before expiry' : offset ? 'after expiry' : 'at expiry'), async t => {
    const { world, id, expiresAt } = await open(t);
    if (offset !== null) world.clock.now = () => expiresAt + offset;
    const kept = untouched(world), events = [], { prefix } = await template;
    world.on(move, async (roll, owner, request) => {
      events.push([world.journal.isLive(owner), request]);
      await roll();
      events.push('moved');
    });
    world.on(run, (read, owner, scope) => { events.push([world.journal.isLive(owner), scope]); return read(); });
    const answer = await resume(world, id);
    assert.deepEqual(world.names(gate, move, run), [gate, move, run]);
    assert.deepEqual(events, [[true, { purchaseId: id, moveId: prefix }], 'moved', [true, { purchaseId: id }]]);
    assert.deepEqual([answer.code, answer.value?.outcome.class, answer.value?.outcome.retry, answer.value?.next], [null, 'unknown', 'none', 'none']);
    assert.equal(world.reconciliation.heldStep(id), 'anchor-readback-unavailable');
    const { moves } = load(world.journalFile);
    assert.deepEqual(moves.map(m => [m.moveId, m.state]), ['anchor', 'payment'].map(stage => [prefix + ':' + stage, 'done']));
    for (const row of world.ledger.keyedAll()) assert.deepEqual(row.moves.map(m => m.id), [prefix + ':' + row.stage]);
    assert.deepEqual(untouched(world), kept);
    const saved = files(world);
    await resume(world, id);
    assert.equal(world.count(move), 1);
    assert.deepEqual([untouched(world), files(world)], [kept, saved]);
  });
}

test('a move stays with its purchase through status, a repeated order and direct payment', async t => {
  const { world, id } = await open(t), saved = files(world), kept = untouched(world);
  const { other } = await template;
  assert.equal((await world.buyer.resume({ purchaseId: other })).purchaseId, other);
  await world.buyer.status(id);
  await world.buy();
  const operation = world.readers.operation(id);
  await world.pay({ id, priceOs: BigInt(operation.terms.price.amountOs), deadlineAt: Date.parse(operation.expiresAt) });
  assert.deepEqual([world.count(move), files(world), untouched(world)], [0, saved, kept]);
  assert.equal((await resume(world, id)).value?.outcome.class, 'unknown');
  assert.equal(world.count(move), 1);
});

test('the repair requires a live owner, a readable delegation and a running buyer, and respects other holds', async t => {
  const { world, id } = await open(t), saved = files(world), kept = untouched(world);
  for (const value of [undefined, 'later', Number.MAX_SAFE_INTEGER + 1]) {
    world.on('readers.operation', read => {
      const op = structuredClone(read());
      op.state.protocol.sessionDelegation.payload.expiresAt = value;
      return op;
    });
    assert.equal((await resume(world, id)).code, 'seller_delegation_expired');
  }
  world.on('readers.operation');
  world.on(gate, () => { throw Object.assign(new Error('held'), { code: 'purchase_reconciliation_incomplete', step: 'payment-readback-unavailable' }); });
  await resume(world, id);
  world.on(gate, () => { world.stop('kill'); });
  assert.equal((await resume(world, id)).code, 'writes_stopped');
  world.stop(null);
  world.on(gate, () => world.on('journal.isLive', () => false));
  assert.equal((await resume(world, id)).code, 'purchase_lane_owner_required');
  assert.deepEqual([world.count(move), files(world), untouched(world)], [0, saved, kept]);
});

test('the saved stages agree on a prefix and match the ledger amounts and the daily limit', async t => {
  const { world, id, expiresAt } = await open(t);
  const original = load(world.journalFile);
  for (const offset of [-1000, 1]) {
    world.clock.now = () => expiresAt + offset;
    for (const field of ['prefix', 'priceOs', 'networkFeeOs', 'storageFeeOs', 'limit']) {
      const doc = structuredClone(original);
      if (field === 'prefix') doc.moves[0].moveId = 'roll:' + id + ':0:anchor';
      else if (field === 'limit') world.ledger.setUserLimit(1n);
      else {
        const { parts } = doc.reservations.find(r => r.stage === (field === 'storageFeeOs' ? 'anchor' : 'payment'));
        parts[field] = String(BigInt(parts[field]) + 1n);
      }
      writeFileSync(world.journalFile, JSON.stringify(doc));
      const saved = files(world), kept = untouched(world), result = await resume(world, id);
      assert.equal(result.code, field === 'limit' ? 'purchase_budget_cap_exceeded' : 'purchase_budget_reconciliation_required', field);
      assert.deepEqual([files(world), untouched(world)], [saved, kept]);
    }
  }
});

test('the same move finishes when the gate is open and the next call begins with a fresh read', async t => {
  const { world, id } = await open(t), kept = untouched(world);
  world.on(gate, () => undefined);
  const first = await resume(world, id);
  assert.deepEqual([first.value?.outcome.class, world.names(gate, move, run)], ['unknown', [gate, move, run]]);
  await resume(world, id);
  assert.deepEqual(world.names(gate, move, run), [gate, move, run, run, gate]);
  assert.deepEqual(untouched(world), kept);
});

test('the order stays held if the process stops between the ledger move and the read', async t => {
  const { world, id } = await open(t), kept = untouched(world);
  world.on(run, () => { throw Object.assign(new Error('interrupted'), { code: 'interrupted' }); });
  assert.equal((await resume(world, id)).code, 'interrupted');
  assert.equal(world.reconciliation.heldStep(id), 'unmatched-reservation');
  world.on(run);
  await resume(world, id);
  assert.equal(world.reconciliation.heldStep(id), 'anchor-readback-unavailable');
  assert.deepEqual([world.count(move), untouched(world)], [1, kept]);
  await world.close();
  const next = await createPayWorld(t, { home: world.home, startAt: after });
  assert.equal(next.reconciliation.heldStep(id), 'anchor-readback-unavailable');
  const beforeRead = untouched(next);
  await resume(next, id);
  assert.deepEqual([next.count(move), untouched(next)], [0, beforeRead]);
});

test('a possible payment goes to readback even with an open move and an address outside the current list', async t => {
  const { world, id } = await open(t), kept = untouched(world), saved = files(world);
  world.allowed.payee = '0x' + 'f'.repeat(64);
  assert.equal((await resume(world, id)).code, 'purchase_payee_not_allowed');
  world.on('readers.operation', get => ({ ...get(), status: 'payment_uncertain' }));
  const result = await resume(world, id);
  assert.deepEqual([result.code, result.value?.next, world.names('reconciliation.recheckPayments', run, move, gate)], [null, 'none', ['reconciliation.recheckPayments', run]]);
  assert.deepEqual([untouched(world), files(world)], [kept, saved]);
});

test('the record of another purchase cannot supply a missing stage of the move', async t => {
  const { world, id, expiresAt } = await open(t), { other } = await template;
  const before = files(world), rows = world.ledger.keyedAll(), kept = untouched(world);
  const mismatch = t.mock.method(world.ledger, 'keyedAll', () => rows.map(row => row.stage === 'anchor' ? { ...row, purchaseId: other } : row));
  for (const offset of [-1000, 1]) {
    world.clock.now = () => expiresAt + offset;
    assert.equal((await resume(world, id)).code, 'purchase_budget_reconciliation_required');
  }
  mismatch.mock.restore();
  assert.deepEqual([files(world), untouched(world)], [before, kept]);
});
