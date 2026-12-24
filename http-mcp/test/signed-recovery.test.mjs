// Reopen the enabled app with a live capability, while the global purchase hold is lifted in this test only.
import './helpers/lift-purchase-hold.mjs';
import { transport } from './helpers/signed-transport-calls.mjs';
import test from 'node:test';
import { databaseRows } from './helpers/database-rows.mjs';
import assert from 'node:assert/strict';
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

test('recovery refuses a CREATE claim and pass before consuming a challenge or minting access', async t => {
  const before = await appWorld(t), issued = await issuedCreate(before);
  const { w } = await restart(t, before), start = w.start();
  assert.equal(start.id, issued.start.id);
  const input = { operationId: 'purchase', start, consume: () => assert.fail('challenge consumed'), mintRelay: () => assert.fail('relay minted') };
  assert.throws(() => w.delivery.claim(input), { code: 'recovery_held' });
  assert.throws(() => w.delivery.appendPass(input), { code: 'recovery_held' });
  assert.equal(w.db.prepare('SELECT state FROM agreement_create_deliveries').get().state, 'issued');
});
