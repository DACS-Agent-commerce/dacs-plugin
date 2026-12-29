import './helpers/lift-purchase-hold.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';

const { DACS_SELLER_HTTP_PATHS } = await import('@kynesyslabs/dacs/wire');
const { pendingAfterJournal } = await import('./helpers/mounted-start.mjs');
const { portalHarness } = await import('./helpers/portal-auto-harness.mjs');
const { createRestartCheck } = await import('../src/sdk/restart-readback.mjs');

const hold = 'recovery_readback_only';
const commits = effects => effects.seller.filter(route => route === DACS_SELLER_HTTP_PATHS.commitments).length;
const unpaid = ({ db }, id) => ['approvals', 'write_coordinates', 'purchase_wallet_reports']
  .every(table => !db.prepare(`SELECT 1 FROM ${table} WHERE operation_id=?`).get(id));

test('a passive read stops at the journal, explicit resume saves the Agreement and the next check gets the seller receipt that a payment needs', async t => {
  const { w, order, effects, current, check, held, receipt } = await pendingAfterJournal(t, false);
  const settled = async () => { for (;;) { const answer = await check(); if (!answer.body.poll?.pending) return answer; } };
  const result = await check(true);
  assert.equal(result.status, 200, result.body.error);
  const saved = w.protocol(order);
  assert.equal(saved.stage, 'agreement-anchored');
  assert.equal(current().status, 'agreement_pending');
  assert.equal(Boolean(await held()), false);
  assert.deepEqual(saved.agreement.anchorReceipt, receipt);
  assert.equal(saved.commitment, undefined);
  assert.deepEqual(w.effects(), effects, 'the click itself sends nothing');

  const next = await settled();
  assert.equal(next.status, 200, next.body.error);
  const committed = w.protocol(order);
  assert.equal(committed.stage, 'seller-committed');
  assert.equal(current().status, 'awaiting_approval');
  assert.equal(committed.commitment.signer, current().terms.seller.claim);
  assert.equal(committed.commitment.ref.contentHash, committed.commitment.contentHash);
  assert.equal(committed.sellerReceipt.agreementHash, saved.agreement.hash);
  assert.equal(committed.nativePaymentLaneIssued, undefined);
  assert.equal(unpaid(w.app, order.id), true);
  await settled();
  const { seller, ...rest } = w.effects(), { seller: before, ...same } = effects;
  assert.equal(commits({ seller: before }), 0);
  assert.equal(commits({ seller }), 1);
  assert.deepEqual(rest, same, 'nothing more is signed, confirmed or broadcast');
  // As every purchase that waits for its payment, it is held after another restart, and a click changes nothing.
  await w.restart();
  await check(true);
  assert.deepEqual(w.protocol(order), committed);
  assert.equal(await held(), true);
  assert.equal(commits(w.effects()), 1);
});

for (const page of ['plain', 'auto-advance']) test(`${page} page: the re-check click after a restart goes on with a recorded order, and no other request does`, async t => {
  const { w, order, effects, current, held, original } = await pendingAfterJournal(t, false), asked = [];
  const { id, terms, termsHash } = current();
  const h = portalHarness(null, null, { page, pageSdk: true, token: order.token, approval: false, fixture: { id, terms, termsHash, address: terms.buyer.wallet },
    async transport(path, { body }) {
      const rest = JSON.parse(body), action = path.split(`/${id}/`)[1];
      delete rest.token;
      asked.push([action, rest]);
      const answer = await w.post(order, action, rest);
      return { ok: answer.status === 200, status: answer.status, json: async () => answer.body };
    } });
  try {
    await h.start();
    assert.equal(await held(), true);
    assert.deepEqual(w.protocol(order), original);
    await h.document.getElementById('flow').querySelectorAll('button').find(({ text }) => text === 'Re-check DACS steps').fire('click');
    assert.deepEqual(asked.filter(([, body]) => body.resume !== undefined), [['protocol/recheck', { resume: true }]]);
    assert.equal(w.protocol(order).stage, 'agreement-anchored');
    assert.equal(Boolean(await held()), false);
    assert.equal(h.wallet.length, 0);
    assert.deepEqual(w.effects(), effects, 'the click signs and sends nothing');
  } finally { h.destroy(); }
});

test('after a server ends right behind the save, the next click goes on from the saved Agreement and saves nothing twice', async t => {
  const { w, order, effects, current, check, held, receipt } = await pendingAfterJournal(t, false);
  await check(true);
  const saved = w.protocol(order);
  assert.equal(saved.stage, 'agreement-anchored');
  assert.deepEqual(saved.agreement.anchorReceipt, receipt);
  assert.equal(current().status, 'agreement_pending');
  await w.restart();
  assert.equal(await held(), true);
  await check(true);
  assert.deepEqual(w.protocol(order), saved);
  assert.equal(Boolean(await held()), false);
  assert.equal(w.app.services.ops.history(order.id).filter(e => e.type === 'protocol_agreement' && e.data.outcome === 'anchored').length, 1);
  assert.deepEqual(w.effects(), effects);
});

test('a saved Agreement stays held when it differs from the read back receipt or its commitment was already asked for', async t => {
  const { w, order, effects, check, held } = await pendingAfterJournal(t, false);
  await check(true);
  const saved = w.protocol(order), [command] = Object.values(saved.delegatedCommandHandoffs);
  const save = p => w.app.db.prepare("UPDATE operations SET state=json_set(state,'$.protocol',json(?)) WHERE id=?").run(JSON.stringify(p), order.id);
  for (const edited of [
    { ...saved, agreement: { ...saved.agreement, anchorReceipt: { ...saved.agreement.anchorReceipt, nonce: '0' } } },
    { ...saved, delegatedCommandHandoffs: { ...saved.delegatedCommandHandoffs, asked: { ...command, route: DACS_SELLER_HTTP_PATHS.commitments } } },
  ]) {
    save(edited);
    await w.restart();
    const answer = await check(true);
    assert.equal(answer.body.verification?.outcome, 'readback_only');
    assert.equal(await held(), true);
    assert.deepEqual(w.protocol(order), edited);
    assert.deepEqual(w.effects(), effects);
  }
});

test('the verified journal grants no authority after a change, while waiting for the lock, or after a failed save', async t => {
  const { w, order, effects, current, key, record, original } = await pendingAfterJournal(t);
  const { db, services } = w.app, id = order.id;
  const { ops, clientJournal: journal, coordinates, switchOn } = services;
  const rec = () => db.prepare('SELECT revision, state FROM purchase_session_recovery WHERE operation_id=?').get(id);
  const history = ops.history(id);
  const claim = history.find(e => e.type === 'protocol_wallet_anchor_claimed');
  const save = p => db.prepare("UPDATE operations SET state=json_set(state,'$.protocol',json(?)) WHERE id=?").run(JSON.stringify(p), id);
  const changeClaim = data => db.prepare('UPDATE operation_events SET data=? WHERE operation_id=? AND seq=?').run(JSON.stringify(data), id, claim.seq);
  async function refused(name, { beforeLock, beforeRead, restore = () => {}, pathHeld = false } = {}) {
    let locks = 0, paused = false, linked = true, reads = 0, fault;
    const holds = new Map([[id, hold]]), revision = rec().revision;
    const base = switchOn.restartParts;
    const check = createRestartCheck({ db, ops, coordinates, held: holds, deliver: assert.fail, now: Date.now,
      paused: () => paused, stopped: () => false, linkCurrent: () => linked,
      parts: { ...base, pathHeld: () => pathHeld, async readCreateSession(...args) {
        reads++;
        try { const result = await base.readCreateSession(...args); if (!result) fault = 'session unavailable'; return result; }
        catch (error) { fault = error.code ?? error.name; throw error; }
      } },
      journal: { ...journal, withWalletLock(k, work) {
        if (k === 'plugin/agreement/' + id) {
          locks++;
          beforeLock?.({ pause: () => { paused = true; }, relink: () => { linked = false; } });
        }
        return journal.withWalletLock(k, work);
      } } });
    try {
      await beforeRead?.();
      const before = current();
      const result = await check.recheck(before, { resume: true });
      assert.equal(result.outcome, 'readback_only', name);
      assert.equal(holds.get(id), hold, name);
      assert.equal(rec().state, 'recovered', name);
      if (beforeLock) assert.equal(locks, 1, name + ' reached lock, session reads ' + reads + ', ' + fault);
      if (name !== 'revision') assert.equal(rec().revision, revision, name);
      if (name !== 'job') assert.deepEqual(current(), before, name);
    } finally { await restore(); await check.close(); }
    assert.deepEqual(ops.history(id), history, name);
    assert.deepEqual(w.protocol(order), original, name);
    assert.deepEqual(w.effects(), effects, name);
  }
  await refused('path held', { pathHeld: true });
  for (const [name, edit] of [
    ['missing signature', p => delete p.signatures],
    ['session', p => delete p.sessionBegin],
    ['session key', p => { p.sessionBegin.claim += 'x'; }],
    ['signed revision', p => { p.sessionBegin.approvalSnapshot.signedRev = '1'.repeat(64); }],
    ['missing revision', p => delete p.revision],
    ['seller pointer', p => { Object.values(p.chainReadback)[0].hash = '0'.repeat(64); }],
  ]) {
    const p = structuredClone(original);
    edit(p);
    await refused(name, { beforeRead: () => save(p), restore: () => save(original) });
  }
  await refused('claim', { beforeRead: () => changeClaim({ ...claim.data, requestHash: '0'.repeat(64) }), restore: () => changeClaim(claim.data) });
  for (const [name, anchorReceipt] of [['missing receipt', undefined], ['wrong receipt', { ...record.anchorReceipt, nonce: '0' }]]) {
    const edited = { ...record, anchorReceipt };
    if (!anchorReceipt) delete edited.anchorReceipt;
    await refused(name, { beforeRead: () => journal.put(key, edited), restore: () => journal.put(key, record) });
  }
  await refused('pause', { beforeLock: ({ pause }) => pause() });
  await refused('link', { beforeLock: ({ relink }) => relink() });
  await refused('job', { beforeLock: () => save({ ...original, walletAnchor: { ...original.walletAnchor, jobId: 'other' } }), restore: () => save(original) });
  await refused('revision', { beforeLock: () => db.prepare('UPDATE purchase_session_recovery SET revision=revision+1 WHERE operation_id=?').run(id) });
  await refused('failed save', { beforeLock: () => db.exec("CREATE TRIGGER stop_save BEFORE UPDATE ON operations WHEN json_extract(NEW.state,'$.protocol.stage')='agreement-anchored' BEGIN SELECT RAISE(ABORT,'test rollback'); END"),
    restore: () => db.exec('DROP TRIGGER IF EXISTS stop_save') });
});
