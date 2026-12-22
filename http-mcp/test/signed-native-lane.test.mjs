// A signed relay grant issued with its capability, the recovery pass on a signed lane, and a payment read back by its hash.
import './helpers/lift-purchase-hold.mjs';
import { transport, holdNext } from './helpers/signed-transport-calls.mjs';
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';

const { RelayAccessError, RELAY_PHASES } = await import('../src/wallet/relay-access.mjs');
const { SIGNED_HASH, signedClaim, signedHistory } = await import('./helpers/create-delivery-world.mjs');
const { signedWorld, approvePayment, issue, lane, sendCreate, payable, finish, routes } = await import('./helpers/signed-relay-world.mjs');

const denied = { status: 403, body: { error: 'relay_access_denied', message: 'relay access denied' } };
const count = (s, table, where = '1') => s.w.db.prepare(`SELECT count(*) AS n FROM ${table} WHERE ${where}`).get().n;
const one = (s, sql) => s.w.db.prepare(sql).get();
beforeEach(() => { transport.calls.length = 0; transport.gate = null; });

// A recovery pass body for a live recovery Start, as the delivery tests build it.
function passBody(w) {
  const start = { ...w.start(), recovery: true }, get = w.starts.get;
  w.starts.get = id => (id === start.id ? start : get(id));
  w.starts.current = () => start;
  return { token: 'purchase', start: start.id, hash: SIGNED_HASH, history: signedHistory };
}

// A world whose saved Agreement CREATE was claimed through the claim route with `admission(s)` as the signed admission.
async function claimed(t, admission) {
  const s = await signedWorld(t); await s.w.send();
  const post = await routes(t, s, admission && { admission: admission(s) });
  return { s, post, answer: await post('claim', await signedClaim(post, s.w)) };
}

// A world with the payment approved and its handoff saved.
const paying = async t => { const s = await signedWorld(t); approvePayment(s.w); return s; };

test('an approve answer with a payload carries one capability and one grant in one transaction', async t => {
  const s = await paying(t), answer = await (await routes(t, s))('handoff', { token: 'purchase' });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  const relay = one(s, 'SELECT * FROM relay_capabilities'), grants = s.w.db.prepare('SELECT * FROM signed_relay_grants').all();
  assert.deepEqual(grants.map(grant => [grant.capability_hash, grant.operation_id, grant.kind, grant.issuer, grant.wallet, grant.approved_hash]),
    [[relay.capability_hash, 'purchase', 'pay', 'handoff', relay.wallet, one(s, 'SELECT payload_hash FROM write_coordinates').payload_hash]]);
  assert.deepEqual([count(s, 'relay_capabilities'), relay.operation_id, typeof answer.body.relayAccess.capability], [1, 'purchase', 'string']);
});

test('a failed grant after the capability mint rolls the capability back', async t => {
  const s = await paying(t), admission = { ...s.w.admission, grantPayment(input) { s.w.admission.grantPayment(input); throw new RelayAccessError(); } };
  const answer = await (await routes(t, s, { admission }))('handoff', { token: 'purchase' });
  assert.deepEqual([answer, count(s, 'relay_capabilities'), count(s, 'signed_relay_grants')], [denied, 0, 0]);
});

test('a second approve of the same payment mints nothing and a signed lane answers a conflict with no payload', async t => {
  const s = await paying(t), post = await routes(t, s);
  assert.equal((await post('handoff', { token: 'purchase' })).status, 200);
  s.w.purchases.prepareHandoff = async () => ({ operation: s.w.load(), payload: null });
  const second = await post('handoff', { token: 'purchase' });
  assert.deepEqual([second.status, second.body.payload, second.body.relayAccess, count(s, 'relay_capabilities')], [200, null, undefined, 1]);
  s.w.db.exec("UPDATE signed_relay_grants SET lane_stage='signed', first_signed_phase='bind', signed_at=1");
  s.w.purchases.prepareHandoff = async () => ({ operation: s.w.load(), payload: { transaction: 'payment' } });
  const conflict = await post('handoff', { token: 'purchase' });
  assert.deepEqual([conflict.status, conflict.body.error, conflict.body.payload, count(s, 'relay_capabilities')], [409, 'signed_relay_recovery_unavailable', undefined, 1]);
  const relay = s.w.relayAccess.mint({ operationId: 'purchase', phases: RELAY_PHASES });
  assert.throws(() => s.w.admission.grantPayment({ operationId: 'purchase', relay }),
    error => error instanceof RelayAccessError && Object.hasOwn(error, 'causeCode') && error.causeCode === 'signed_relay_recovery_unavailable');
  for (const error of [Object.assign(new RelayAccessError(), { causeCode: 'signed_relay_refused' }), new RelayAccessError()]) {
    const refusing = await routes(t, s, { admission: { ...s.w.admission, grantPayment() { throw error; } } });
    assert.deepEqual([await refusing('handoff', { token: 'purchase' }), count(s, 'relay_capabilities')], [denied, 2]);
  }
});

test('a claimed Agreement CREATE issues one capability and one grant and a failed grant rolls the claim back', async t => {
  const { s, answer } = await claimed(t);
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  const grant = one(s, 'SELECT * FROM signed_relay_grants');
  assert.deepEqual([count(s, 'relay_capabilities'), count(s, 'signed_relay_grants'), grant.kind, grant.issuer, grant.approved_hash, grant.capability_hash],
    [1, 1, 'create', 'claim', one(s, 'SELECT request_hash FROM agreement_create_deliveries').request_hash, one(s, 'SELECT capability_hash FROM relay_capabilities').capability_hash]);
  const state = world => one(world, 'SELECT state FROM agreement_create_deliveries').state;
  const thrown = await claimed(t, world => ({ ...world.w.admission, grantCreate() { throw new RelayAccessError(); } }));
  assert.deepEqual([thrown.answer, state(thrown.s), count(thrown.s, 'relay_capabilities')], [{ status: 403, body: { error: 'relay_access_denied', message: 'relay_access_denied' } }, 'issued', 0]);
  const seeded = await claimed(t, world => {
    world.w.db.exec(`INSERT INTO signed_relay_grants (capability_hash, operation_id, account_id, wallet, kind, approved_hash, issuer, expires_at, lane_stage,
      first_signed_phase, signed_at) SELECT 'seeded', id, account_id, 'wallet', 'create', 'hash', 'claim', 0, 'signed', 'bind', 0 FROM operations WHERE id='purchase'`);
    return world.w.admission;
  });
  assert.deepEqual([seeded.answer.status, seeded.answer.body.error, state(seeded.s), count(seeded.s, 'relay_capabilities')], [409, 'signed_relay_recovery_unavailable', 'issued', 0]);
});

test('a recovery pass on a signed Agreement CREATE lane is refused with no pass, capability or wallet effect', async t => {
  for (const signed of [true, false]) {
    const { s, post, answer } = await claimed(t);
    if (signed) assert.equal((await lane(s, answer.body.relayAccess).bind()).status, 200);
    const before = [count(s, 'agreement_create_events'), count(s, 'relay_capabilities')];
    const pass = await post('pass', passBody(s.w), answer.body.journalCapability);
    if (signed) {
      assert.deepEqual([pass.status, pass.body.error, count(s, 'agreement_create_events'), count(s, 'relay_capabilities'), transport.calls],
        [409, 'signed_relay_recovery_unavailable', ...before, ['bind']]);
    } else {
      assert.equal(pass.status, 200, JSON.stringify(pass.body));
      assert.deepEqual([await lane(s, pass.body.relayAccess).bind(), transport.calls], [denied, []]);
    }
    transport.calls.length = 0;
  }
});

test('a crash after the first authenticated phase leaves the lane signed across a restart', async t => {
  const { s, answer } = await claimed(t), held = holdNext();
  lane(s, answer.body.relayAccess).bind().catch(() => {}); await held.reached;
  await s.restart(); s.w.relayAccess.revokeOperation('purchase');
  const relay = s.w.relayAccess.mint({ operationId: 'purchase', phases: RELAY_PHASES });
  assert.throws(() => s.w.admission.grantCreate({ operationId: 'purchase', relay, issuer: 'claim' }), { causeCode: 'signed_relay_recovery_unavailable' });
  const pass = await (await routes(t, s))('pass', passBody(s.w), answer.body.journalCapability);
  assert.deepEqual([pass.status, pass.body.error], [409, 'signed_relay_recovery_unavailable']);
  assert.deepEqual(await lane(s, relay).bind(), denied);
  assert.deepEqual([transport.calls, s.node.calls, count(s, 'signed_relay_grants', "lane_stage='signed'")], [['bind'], [], 1]);
});

test('a crash after the signature answer and before the lease is recorded leaves a later claim refused', async t => {
  const s = await signedWorld(t), p = await payable(s, await sendCreate(s));
  s.w.admission.recordLease = () => { throw new Error('the process stopped'); };
  const bound = await p.steps.bind(), signed = await p.steps.signature(bound.body.binding, p.transfer);
  assert.deepEqual([signed.status, signed.body.leaseId], [500, undefined]);
  await s.restart();
  assert.deepEqual([await p.steps.confirm(p.tx), await p.steps.claim('a'.repeat(32), p.tx.hash)], [denied, denied]);
  assert.deepEqual([one(s, "SELECT lease_hash FROM signed_relay_grants WHERE kind='pay'").lease_hash, s.node.confirms.length, s.node.broadcasts.length], [null, 1, 1]);
});

test('two capabilities for one payment lane let only the first signed phase win', async t => {
  const s = await paying(t), answer = await (await routes(t, s))('handoff', { token: 'purchase' }), second = issue(s.w, 'pay');
  const binds = await Promise.all([lane(s, answer.body.relayAccess).bind(), lane(s, second).bind()]);
  assert.deepEqual([binds[0].status, binds[1], transport.calls], [200, denied, ['bind']]);
  assert.equal(count(s, 'signed_relay_grants', "lane_stage='signed'"), 1);
});

test('a payment hash is read back after a restart only through the retained signed confirmation', async t => {
  const s = await signedWorld(t), p = await payable(s, await sendCreate(s)), address = s.wallet.address;
  p.leaseId = await p.steps.lease(p.transfer);
  assert.deepEqual(await p.steps.readback(p.tx.hash), denied);
  await finish(p); await s.restart();
  const sends = s.node.confirms.length + s.node.broadcasts.length, read = await p.steps.readback(p.tx.hash);
  assert.deepEqual([read.status, read.body.disposition, read.body.receipt.hash, read.body.noResend], [200, 'included', p.tx.hash, true]);
  // The CREATE delivery holds events, none for the payment hash: only the payment branch associates it.
  assert.deepEqual([count(s, 'agreement_create_deliveries'), count(s, 'agreement_create_events') > 0, count(s, 'agreement_create_events', `body LIKE '%${p.tx.hash}%'`)], [1, true, 0]);
  assert.deepEqual(await p.steps.readback('f'.repeat(64)), denied);
  const has = (operationId, wallet) => s.w.delivery.hasReadbackHash({ operationId, wallet, hash: p.tx.hash });
  assert.deepEqual([await has('purchase', address), await has('other', address), await has('purchase', '0x' + 'd4'.repeat(32))], [true, false, false]);
  s.node.during = () => s.w.relayAccess.revokeOperation('purchase');
  assert.deepEqual(await p.steps.readback(p.tx.hash), denied);
  assert.equal(s.node.confirms.length + s.node.broadcasts.length, sends);
});
