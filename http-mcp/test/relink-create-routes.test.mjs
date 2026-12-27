// The Agreement CREATE routes of the shipped composition for a purchase whose wallet was unlinked and linked again to the same
// account. The app, its routes, delivery store, challenges and recovery rows are the real ones. It looks behind the purchase
// hold, which is lifted in this process.
import test from 'node:test';
import assert from 'node:assert/strict';
import './helpers/lift-purchase-hold.mjs';

const { CREATE_JOURNAL_HEADER } = await import('../src/portal/agreement-create-delivery.mjs');
const { SIGNED_HASH, deliveryWorld, serveDelivery, signedClaim, signedHistory } = await import('./helpers/create-delivery-world.mjs');
const { saveTermsHash } = await import('./helpers/saved-terms-hash.mjs');
const { postJson, recoveryRow, recoveryWorld, signingPurchase } = await import('./helpers/switch-on-world.mjs');

const CHANGED = [409, { error: 'recovery_generation_changed', message: 'recovery_generation_changed' }];

/** A purchase whose one Agreement request is saved and not fetched, with its live Start. */
async function issuedPurchase(t) {
  const world = await recoveryWorld(t, undefined, { intentApproval: 'on', portalAutoAdvance: 'off' }), { h, accountId, wallet, user } = world, { db, services } = h.app;
  const { args, send } = await signingPurchase(world), { operationId, token } = args;
  world.reserve(args);
  saveTermsHash(db, operationId);
  assert.equal((await send()).error.code, 'outcome_unknown');
  const { starts } = services.switchOn, start = () => starts.issue(services.ops.getByHandoff(operationId, token), wallet);
  const post = async (action, body, headers) => {
    const { status, body: answer } = await postJson(h, `/portal/api/purchase/${operationId}/agreement-create/${action}`, { token, ...body }, headers);
    return [status, answer];
  };
  const challenge = async (record) => post('challenge', { start: record.id });
  const claimOf = ([status, issued]) => {
    assert.equal(status, 200, JSON.stringify(issued));
    return { challengeId: issued.challengeId, signature: user.wallet.signHex(issued.message), feeCeilingOs: issued.delivery.feeCeilingOs };
  };
  const relink = (challengeId = 'linked-again') => {
    db.prepare('DELETE FROM wallets WHERE address = ?').run(wallet);
    assert.deepEqual(services.accounts.linkWallet({ accountId, address: wallet, challengeId }), { linked: true, alreadyLinked: false });
  };
  const saved = () => ({ delivery: db.prepare('SELECT * FROM agreement_create_deliveries').all(), events: db.prepare('SELECT * FROM agreement_create_events').all(),
    row: recoveryRow(h, operationId), capabilities: db.prepare('SELECT * FROM relay_capabilities').all(), grants: db.prepare('SELECT * FROM signed_relay_grants').all() });
  return { ...world, db, operationId, start, post, challenge, claimOf, relink, saved };
}

test('after a new link of the same wallet an issued Agreement request gets no challenge and no claim, and everything saved stays the same', async (t) => {
  const w = await issuedPurchase(t), start = w.start();
  const claim = w.claimOf(await w.challenge(start)), before = w.saved(), effects = w.effects();
  assert.equal(before.delivery[0].state, 'issued');
  w.relink();
  assert.deepEqual(await w.challenge(start), CHANGED);
  assert.deepEqual(await w.post('claim', claim), CHANGED, 'a challenge issued before the new link hands nothing out');
  const newer = w.start();
  assert.deepEqual(await w.challenge(newer), CHANGED, 'a new Start changes nothing');
  assert.deepEqual(w.saved(), before);
  assert.deepEqual(w.effects(), effects, 'the wallet and the node are not asked');
  assert.equal(w.db.prepare('SELECT consumed_at FROM challenges WHERE id = ?').get(claim.challengeId).consumed_at, null, 'the challenge is not used up');
  assert.equal(w.h.app.services.switchOn.delivery.forOperation(w.operationId).state, 'issued', 'reading stays possible');
});

test('after a new link of the same wallet a claimed Agreement request gets no challenge, no recovery pass and no second claim', async (t) => {
  const w = await issuedPurchase(t), start = w.start();
  const claim = w.claimOf(await w.challenge(start)), [status, answer] = await w.post('claim', claim);
  assert.deepEqual([status, answer.delivery.state, typeof answer.request], [200, 'claimed', 'string'], 'the unchanged link gets the request');
  const again = w.claimOf(await w.challenge(start));
  assert.deepEqual(await w.post('claim', again), [200, { delivery: { id: answer.delivery.id, state: 'claimed' } }], 'a repeated claim tells the state only');
  const before = w.saved(), headers = { [CREATE_JOURNAL_HEADER]: answer.journalCapability };
  const issued = () => w.db.prepare('SELECT count(*) AS n FROM challenges').get().n, count = issued();
  w.relink();
  assert.deepEqual(await w.challenge(start), CHANGED);
  assert.equal(issued(), count, 'no challenge is saved');
  assert.deepEqual(await w.post('pass', { start: start.id, hash: SIGNED_HASH, history: signedHistory }, headers), CHANGED);
  assert.deepEqual(await w.post('claim', claim), CHANGED);
  assert.deepEqual(w.saved(), before);
});

test('a purchase without a recovery row, or whose wallet is linked to nobody, passes no Agreement request on', async (t) => {
  const w = await issuedPurchase(t), start = w.start(), { delivery } = w.h.app.services.switchOn;
  const refused = () => {
    const before = w.saved();
    for (const step of [() => delivery.bindStart({ operationId: w.operationId, start }),
      () => delivery.claim({ operationId: w.operationId, start, consume: () => assert.fail('nothing is used up'), mintRelay: () => assert.fail('no capability') }),
      () => delivery.appendPass({ operationId: w.operationId, start, hash: SIGNED_HASH, history: signedHistory, mintRelay: () => assert.fail('no capability') })]) {
      assert.throws(step, { code: 'recovery_generation_changed' });
    }
    assert.deepEqual(w.saved(), before);
  };
  w.db.exec('DELETE FROM wallets');
  refused();
  w.db.exec('DELETE FROM purchase_session_recovery');
  w.relink();
  refused();
});

test('a purchase held after a restart gets no challenge for its issued or its claimed Agreement request, and the hold is named before the link', async (t) => {
  const w = deliveryWorld(), start = w.start();
  t.after(w.close);
  await w.send();
  const post = await serveDelivery(t, w), issued = () => w.db.prepare('SELECT count(*) AS n FROM challenges').get().n;
  const challenge = () => post('challenge', { token: 'purchase', start: start.id });
  const held = async () => {
    const count = issued(), row = w.db.prepare('SELECT * FROM agreement_create_deliveries').all();
    Object.assign(w.gates, { recoveryHeld: (id) => id === 'purchase', linkCurrent: () => false });
    assert.deepEqual(await challenge(), { status: 409, body: { error: 'recovery_held', message: 'recovery_held' } });
    assert.deepEqual([issued(), w.db.prepare('SELECT * FROM agreement_create_deliveries').all()], [count, row]);
    Object.assign(w.gates, { recoveryHeld: undefined, linkCurrent: () => true });
  };
  await held();
  const claimed = await post('claim', await signedClaim(post, w, start));
  assert.deepEqual([claimed.status, claimed.body.delivery.state], [200, 'claimed']);
  await held();
  assert.equal((await challenge()).status, 200, 'only the hold refused it');
});
