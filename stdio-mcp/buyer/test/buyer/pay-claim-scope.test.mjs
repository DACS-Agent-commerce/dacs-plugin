// A claim belongs to one payment step, owner and preview.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import test from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { createAnchoredTemplate, openFromTemplate, settle } from '../helpers/pay-world.mjs';

let template;
const refuse = () => { throw Object.assign(new Error('network'), { code: 'rpc_unavailable' }); };

async function observe(t, act) {
  const { world: w, anchored } = await openFromTemplate(t, await (template ??= createAnchoredTemplate(t)));
  const { id } = anchored, start = w.effects(), seen = [];
  let step;
  w.on('guard.beginStep', run => { step = run(); return step; });
  w.on('guard.claimPreparedWrite', async (run, owner, input) => {
    const stopped = w.guards.effectsStopped;
    const claim = async (...args) => {
      const result = await settle(run(...args));
      seen.push([result.code, w.rawGuard.paymentClaimFailure(id)]);
    };
    try { await act({ w, owner, input, claim, end: () => step.end() }); }
    finally { w.guards.effectsStopped = stopped; }
    w.stop('kill');
    throw Object.assign(new Error('writes_stopped'), { code: 'writes_stopped' });
  });
  await w.pay(anchored);
  w.stop(null);
  const saved = await w.saved(id);
  assert.deepEqual([w.rig.counts().signatures - start.signatures, w.node.broadcasts - start.broadcasts, w.count('service.cancel')], [0, 0, 0]);
  assert.deepEqual(saved.held, ['anchor', 'payment']);
  return { w, id, seen, saved };
}

for (const [field, value, code] of [
  ['kind', 'unknown', 'approval_write_unknown'],
  ['purchaseId', 'other', 'approval_binding_invalid'],
  ['operationId', 'other', 'approval_binding_invalid'],
  ['approval', 1, 'approval_write_unknown'],
]) {
  test('a different ' + field + ' leaves the approval recorded without retry proof', async t => {
    const { w, id, seen, saved } = await observe(t, ({ owner, input, claim }) => claim(owner, { ...input, [field]: value }));
    assert.deepEqual(seen, [[code, null]]);
    assert.equal(saved.slots['2:payment'].writeState, 'approved');
    assert.equal((await w.rawGuard.retained({ purchaseId: id, approval: 2, kind: 'payment' })).claimTried, true);
  });
}

test('a second claim in the same step is refused and holds the approved payment', async t => {
  const { seen, saved } = await observe(t, async ({ w, claim }) => {
    const stopped = w.guards.effectsStopped;
    w.guards.effectsStopped = () => { w.guards.effectsStopped = stopped; refuse(); };
    await claim();
    await claim();
  });
  assert.deepEqual(seen, [['rpc_unavailable', 'unclaimed'], ['approval_write_issued', 'held']]);
  assert.equal(saved.entry.payment, 'approved');
});

test('a different owner cannot supply proof for the payment step', async t => {
  const { seen } = await observe(t, ({ input, claim }) => claim({}, input));
  assert.deepEqual(seen, [['purchase_lane_owner_required', 'held']]);
});

test('a claim that finishes after the step stays held', async t => {
  const { seen } = await observe(t, ({ w, end, claim }) => {
    w.guards.effectsStopped = () => { end(); refuse(); };
    return claim();
  });
  assert.deepEqual(seen, [['rpc_unavailable', 'held']]);
});

test('the first claim leaves a concurrent claim in place', async t => {
  const { seen } = await observe(t, async ({ w, claim }) => {
    const stopped = w.guards.effectsStopped;
    let other;
    w.guards.effectsStopped = () => { w.guards.effectsStopped = stopped; other = claim(); refuse(); };
    await claim();
    await other;
  });
  assert.deepEqual(seen.sort(), [['approval_write_issued', 'held'], ['rpc_unavailable', 'held']]);
});

test('a refusal at the last check of a saved claim keeps the issued payment held', async t => {
  const { seen, saved, id } = await observe(t, ({ w, claim, input }) => {
    w.on('guard.withdrawPreparedWrite', async () => { throw new Error('proof unavailable'); });
    w.on('lane.egressAllowed', run => {
      if (w.journal.liveView().entries[input.purchaseId].payment === 'issued') refuse();
      return run();
    });
    return claim().finally(() => w.on('lane.egressAllowed'));
  });
  assert.deepEqual([saved.entry.payment, saved.slots['2:payment'].writeState, saved.active], ['issued', 'issued', id]);
  assert.deepEqual(seen, [['rpc_unavailable', 'held']]);
});

test('a saved claim requires the issued payment slot on disk', async t => {
  let changed = false;
  const { seen, saved } = await observe(t, async ({ w, claim, input }) => {
    const sync = fs.fsyncSync;
    let original;
    const mock = t.mock.method(fs, 'fsyncSync', fd => {
      sync(fd);
      if (changed || !fs.fstatSync(fd).isDirectory()) return;
      const bytes = fs.readFileSync(w.journalFile), doc = JSON.parse(bytes);
      const slot = doc.useIntents[input.purchaseId]['2:payment'];
      if (slot.writeState !== 'issued') return;
      original = bytes;
      slot.writeState = 'approved';
      fs.writeFileSync(w.journalFile, JSON.stringify(doc));
      changed = true;
    });
    syncBuiltinESMExports();
    w.on('guard.withdrawPreparedWrite', async () => { throw new Error('proof unavailable'); });
    try { await claim(); } finally {
      mock.mock.restore();
      syncBuiltinESMExports();
      if (original) fs.writeFileSync(w.journalFile, original);
    }
  });
  assert.equal(changed, true);
  assert.equal(saved.entry.payment, 'issued');
  assert.deepEqual(seen, [['purchase_journal_conflict', 'held']]);
});

test('the same journal proves a refusal only for an unchanged unused step', async t => {
  const { createPaidWrites } = await import('../../src/approval-paid-writes.mjs');
  const { readKeptRequest } = await import('../../src/approval-records.mjs');
  const cases = [
    ['unchanged', () => {}],
    ['replaced payment', step => { step.paid = { ...step.paid }; }],
    ['saved revision', step => { step.paid.savedRevision = 1; }],
    ['claim revision', step => { step.paid.claimRevision = 1; }],
    ['withdrawal', step => { step.paid.isWithdrawn = true; }],
    ['wallet check', step => { step.paid.passed.push('sign'); }],
  ];
  const answers = [];
  await observe(t, async ({ w, owner, input }) => {
    const { purchaseId, approval, kind } = input;
    const kept = readKeptRequest(w.journal.approvalView(owner), { purchaseId, approval, kind });
    for (const [name, change] of cases) {
      // Supply the step directly to vary just one condition at the opening check. The owner and both journal views are real.
      const paid = { stage: 'payment', kept, claimTried: false, savedRevision: null, claimRevision: null, passed: [], isWithdrawn: false };
      const step = { ...input, owner, bindingHash: kept.bindingHash, paid };
      let compared = false;
      const writes = createPaidWrites({
        journal: w.journal, binding: w.binding, currentStep: () => step,
        checkNow() { change(step); refuse(); },
        demand(ok) { if (!ok) throw new Error('check'); },
        matches(a, b, keys) {
          if (keys.includes(purchaseId)) compared = true;
          return keys.every(key => isDeepStrictEqual(a[key], b[key]));
        },
      });
      const { code } = await settle(writes.claim(owner, input));
      answers.push([name, code, compared, writes.paymentClaimFailure(purchaseId)]);
    }
  });
  assert.deepEqual(answers, cases.map(([name]) => [name, 'rpc_unavailable', true, name === 'unchanged' ? 'unclaimed' : 'held']));
});
