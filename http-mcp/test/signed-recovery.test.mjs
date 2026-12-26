// Reopen the enabled app with a live capability, while the global purchase hold is lifted in this test only.
import './helpers/lift-purchase-hold.mjs';
import { transport } from './helpers/signed-transport-calls.mjs';
import test from 'node:test';
import { databaseRows } from './helpers/database-rows.mjs';
import assert from 'node:assert/strict';
const { createApprovalWithdrawal } = await import('../src/sdk/approval-withdrawal.mjs');
const { appWorld } = await import('./helpers/signed-app-world.mjs');
const { approvePayment, issue, issuedCreate, createFlow, lane } = await import('./helpers/signed-relay-world.mjs');

async function restart(t, before) {
  await before.close();
  const after = await appWorld(t, before);
  const row = after.w.db.prepare("SELECT state FROM purchase_session_recovery WHERE operation_id='purchase'").get();
  assert.equal(row.state, 'recovered');
  assert.ok(after.w.admission);
  return after;
}

test('recovery refuses a new payment grant and rolls back its capability', async t => {
  const before = await appWorld(t);
  const { w } = await restart(t, before);
  const proof = w.admission.preparePaymentGrant({ operationId: 'purchase' });
  approvePayment(w);
  assert.throws(() => issue(w, 'pay', undefined, proof), { causeCode: 'recovery_held' });
  for (const table of ['signed_relay_grants', 'relay_capabilities']) {
    assert.equal(w.db.prepare('SELECT count(*) AS n FROM ' + table).get().n, 0);
  }
});

for (const kind of ['pay', 'create']) {
  test('recovery blocks the first signed phase of a live ' + kind + ' grant before transport', async t => {
    const before = await appWorld(t);
    const proof = kind === 'pay' ? before.w.admission.preparePaymentGrant({ operationId: 'purchase' }) : undefined;
    if (kind === 'pay') approvePayment(before.w);
    const relay = kind === 'pay' ? issue(before.w, kind, undefined, proof) : (await createFlow(before)).relay;
    const after = await restart(t, before), calls = transport.calls.length;
    if (kind === 'create') after.w.start();
    const rows = databaseRows(after.w.db);
    const steps = lane(after, relay);
    assert.equal((await steps.bind()).status, 403);
    assert.equal((await steps.signature('binding')).status, 403);
    assert.equal(after.w.db.prepare('SELECT lease_hash FROM signed_relay_grants').get().lease_hash, null);
    assert.equal(databaseRows(after.w.db), rows, 'neither request changed the retained grant or its authorization');
    assert.equal(transport.calls.length, calls);
    assert.equal(after.w.db.prepare('SELECT lane_stage FROM signed_relay_grants').get().lane_stage, 'unsigned');
    assert.equal(after.w.db.prepare('SELECT count(*) AS n FROM signed_relay_auth').get().n, 0);
    if (kind === 'create') assert.throws(() => issue(after.w, kind), { causeCode: 'recovery_held' });
  });
}

test('a CREATE signed before its approval was withdrawn may finish in that process, and the relay sends nothing of it after a restart', async t => {
  const before = await appWorld(t), f = await createFlow(before), row = w => ({ ...w.db.prepare("SELECT status, withdrawn_at FROM operations WHERE id='purchase'").get() });
  f.leaseId = await f.steps.lease();
  assert.equal(createApprovalWithdrawal({ db: before.w.db, now: Date.now })('purchase', 'acct-relay'), true);
  assert.deepEqual(before.w.delivery.effectAuthority('purchase'), { ok: true }, 'the signed CREATE may still finish');
  const saved = row(before.w), after = await restart(t, before), calls = transport.calls.length, steps = lane(after, f.relay);
  after.w.start();
  assert.deepEqual(after.w.delivery.effectAuthority('purchase'), { ok: false, reason: 'recovery_held' });
  for (const [phase, step] of [['bind', () => steps.bind()], ['confirmTx', () => steps.confirm(f.tx)], ['broadcast', () => steps.claim(f.leaseId, f.tx.hash)]]) {
    assert.equal((await step()).status, 403, phase);
  }
  assert.throws(() => issue(after.w, 'create'), { causeCode: 'signed_relay_recovery_unavailable' });
  assert.deepEqual([transport.calls.length, after.node.confirms.length, after.node.broadcasts.length, row(after.w)], [calls, 0, 0, saved]);
  assert.throws(() => createApprovalWithdrawal({ db: after.w.db, now: Date.now })('purchase', 'acct-relay'), { code: 'approval_withdrawn' });
});

test('recovery refuses a CREATE claim and pass before consuming a challenge or minting access', async t => {
  const before = await appWorld(t), issued = await issuedCreate(before);
  const { w } = await restart(t, before), start = w.start();
  assert.equal(start.id, issued.start.id);
  const input = { operationId: 'purchase', start, consume: () => assert.fail('challenge consumed'), mintRelay: () => assert.fail('relay minted') };
  assert.throws(() => w.delivery.claim(input), { code: 'recovery_held' });
  assert.throws(() => w.delivery.appendPass(input), { code: 'recovery_held' });
  assert.equal(w.db.prepare('SELECT state FROM agreement_create_deliveries').get().state, 'issued');
});
