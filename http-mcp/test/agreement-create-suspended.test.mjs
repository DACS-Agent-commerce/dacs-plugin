// While the purchase client keeps a suspension of a purchase, no wallet gets a claim challenge, the saved request or a recovery pass,
// and a pause of the server stays. Over the mounted routes, with the installed client's own store and the real database.
import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

const { installedStart } = await import('./helpers/installed-start-world.mjs');
const { facts, fetched, saveByHand } = await import('./helpers/sign-repeat-matrix.mjs');
const { SIGNED_HASH, deliveryWorld, hashOf, serveDelivery, signedClaim, signedHistory } = await import('./helpers/create-delivery-world.mjs');
const { testCreateAdmission } = await import('./helpers/create-grant.mjs');
const { databaseRows } = await import('./helpers/database-rows.mjs');

const REFUSED = [409, 'seller_suspended'], saved = w => hashOf(databaseRows(w.db));
/** A pause of the server from a stop file that is gone again. */
async function pause(w) {
  w.stopFile.create();
  assert.equal((await w.post('protocol/recheck')).error, 'writes_stopped');
  w.stopFile.remove();
  assert.equal(w.paused(), true);
}
/** Takes the saved suspension back, as the client does once the buyer lets it go on. */
function lift(w) {
  const { state } = w.purchase.read();
  w.db.prepare('UPDATE operations SET state = ? WHERE id = ?').run(JSON.stringify({ ...state, protocol: { ...state.protocol, sellerSuspension: null } }), w.purchase.id);
}

test('a challenge and a claim of a saved request are refused while the suspension is saved, use nothing up and leave the pause', async t => {
  const w = await installedStart(t);
  await w.clickStart();
  const { challengeId, message, delivery } = await w.post('agreement-create/challenge', { start: w.record().id }), claim = { challengeId, signature: w.buyer.signHex(message), feeCeilingOs: delivery.feeCeilingOs };
  saveByHand(w);
  await pause(w);
  const before = saved(w);
  for (const [route, body] of [['challenge', { start: w.record().id }], ['claim', claim]]) {
    const answer = await w.post(`agreement-create/${route}`, body);
    assert.deepEqual([answer.http, answer.error, answer.request], [...REFUSED, undefined], route);
    assert.equal(saved(w), before, `${route} saved nothing`);
  }
  assert.deepEqual([w.paused(), w.saved()[0].state], [true, 'issued']);
  lift(w);
  const lifted = saved(w), held = await w.post('agreement-create/claim', claim);
  assert.deepEqual([held.http, held.error, held.request, saved(w), w.paused()], [409, 'writes_suspended', undefined, lifted, true], 'a claim ends no pause of the server');
  assert.equal((await w.post('agreement-create/challenge', { start: w.record().id })).http, 200);
  assert.equal(w.paused(), false, 'a fresh click does');
  const answer = await w.post('agreement-create/claim', claim);
  assert.deepEqual([answer.http, answer.delivery.state, w.paused()], [200, 'claimed', false], 'the same challenge is still good afterwards');
});

test('a claim of a paused purchase signs, claims and saves nothing, and a click on Start opens the purchase again', async t => {
  const w = await installedStart(t);
  await w.clickStart();
  const { challengeId, message, delivery } = await w.post('agreement-create/challenge', { start: w.record().id });
  await pause(w);
  const before = saved(w), did = await facts(w), held = await w.post('agreement-create/claim', { challengeId, signature: w.buyer.signHex(message), feeCeilingOs: delivery.feeCeilingOs });
  assert.deepEqual([held.http, held.error, held.request, saved(w), w.paused()], [409, 'writes_suspended', undefined, before, true]);
  assert.deepEqual(await facts(w), did);
  assert.equal((await w.post('intent/start', { address: w.buyer.address, buyerClick: true })).http, 200);
  assert.equal(w.paused(), false);
  const answer = await w.fetchRequest();
  assert.deepEqual([answer.http, answer.delivery.state, w.paused()], [200, 'claimed', false]);
});

test('a challenge of a request that a wallet fetched is refused while the suspension is saved, and leaves the pause', async t => {
  const w = await installedStart(t);
  await fetched(w);
  saveByHand(w);
  await pause(w);
  const before = saved(w), answer = await w.post('agreement-create/challenge', { start: w.record().id });
  assert.deepEqual([answer.http, answer.error, saved(w), w.paused()], [...REFUSED, before, true]);
});

test('a recovery pass is refused while the suspension is saved, and revokes and mints no relay capability', async t => {
  const w = deliveryWorld();
  w.signedAdmission = testCreateAdmission({ ...w, now: w.clock.now }).admission;
  const post = await serveDelivery(t, w);
  t.after(() => w.close());
  await w.send();
  const claim = await post('claim', await signedClaim(post, w)), start = { ...w.start(), recovery: true }, options = { journal: claim.body.journalCapability };
  assert.equal(claim.status, 200, JSON.stringify(claim.body));
  w.starts.current = () => start;
  w.starts.get = id => (id === start.id ? start : null);
  const body = { token: 'purchase', start: start.id, hash: SIGNED_HASH, history: signedHistory }, { state } = w.load();
  const save = members => w.db.prepare("UPDATE operations SET state = ? WHERE id = 'purchase'").run(JSON.stringify({ ...state, protocol: { ...state.protocol, ...members } }));
  save({ sellerSuspension: { id: '5d1f0f5e-0000-4000-8000-000000000003', cause: 'writes_stopped', path: null, at: '2026-01-01T00:00:00.000Z' } });
  const before = saved(w), refused = await post('pass', body, options);
  assert.deepEqual([refused.status, refused.body.error, refused.body.relayAccess], [...REFUSED, undefined]);
  assert.equal(saved(w), before);
  save({ sellerSuspension: null });
  assert.equal((await post('pass', body, options)).status, 200);
});
