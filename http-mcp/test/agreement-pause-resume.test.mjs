// A seller pause and a refusal of authorization are separate decisions about an issued request.
import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

const { readsClaimedCreate } = await import('./helpers/switch-on-world.mjs');
const { installedStart } = await import('./helpers/installed-start-world.mjs');

const SUSPENSION = { id: '5d1f0f5e-0000-4000-8000-000000000003', cause: 'writes_stopped', path: '/dacs/v1/agreements/proposals', at: '2026-01-01T00:00:00.000Z' };
const run = (w, sql, ...values) => assert.equal(w.db.prepare(sql).run(...values).changes, 1, sql);
const claims = w => w.db.prepare("SELECT * FROM operation_events WHERE operation_id = ? AND type = 'protocol_wallet_anchor_claimed'").all(w.purchase.id);
function patchProtocol(w, members) {
  const { state } = w.purchase.read();
  run(w, 'UPDATE operations SET state = ? WHERE id = ?', JSON.stringify({ ...state, protocol: { ...state.protocol, ...members } }), w.purchase.id);
}

async function paused(t) {
  const w = await installedStart(t);
  await w.clickStart();
  const [beforeRow] = w.saved();
  const beforeBytes = Buffer.from(beforeRow.request_bytes);
  const beforeHash = beforeRow.request_hash;
  assert.deepEqual([w.purchase.status(), w.saved().length, beforeRow.state, claims(w).length, w.agreements.length, w.requests, w.sent()],
    ['agreement_pending', 1, 'issued', 1, 1, 1, [0, 0]]);

  patchProtocol(w, { sellerSuspension: SUSPENSION });
  const whilePaused = await w.fetchRequest();
  assert.deepEqual([whilePaused.http, whilePaused.error, w.saved()[0].state], [409, 'seller_suspended', 'issued']);

  return { w, beforeBytes, beforeHash };
}

test('a matching authorized request stays usable byte for byte once the seller pause ends', async t => {
  const { w, beforeBytes, beforeHash } = await paused(t);
  patchProtocol(w, { sellerSuspension: undefined });
  assert.equal((await w.recheck()).status, 'agreement_pending');
  // The page's own Start, with every step up to the one that asks for the order record.
  const started = await w.clickStart();
  assert.deepEqual([started.status, started.delivery?.state, w.signAnswers.at(-1).status], ['agreement_pending', 'issued', 200]);
  const claim = await w.fetchRequest();
  assert.deepEqual([claim.http, claim.delivery?.state, claim.delivery?.requestHash], [200, 'claimed', beforeHash]);
  assert.equal(Buffer.from(claim.request, 'base64').equals(beforeBytes), true, 'exact saved request bytes are offered again');
  assert.deepEqual([w.agreements.length, w.saved().length, claims(w).length, w.requests, w.sent()], [1, 1, 1, 1, [0, 0]]);

  const secondFetch = await w.fetchRequest();
  assert.deepEqual([secondFetch.request, secondFetch.delivery?.state ?? 'refused'], [undefined, 'claimed']);
});

test('lifting a seller pause with an authorization refusal leaves the saved request available for decline only', async t => {
  const { w, beforeBytes, beforeHash } = await paused(t);
  // Following "Re-check DACS steps" lifts the seller pause and checks the saved purchase.
  const resumed = await w.recheck({ resume: true, resumeSuspensionId: SUSPENSION.id });
  const pending = readsClaimedCreate(w.opened.protocol);
  assert.deepEqual([resumed.http, w.purchase.status(), w.attempt(), w.saved()[0].state],
    [200, pending ? 'agreement_pending' : 'agreement_rejected', 'agreement-anchor: authorization-required', 'issued']);

  if (pending) {
    assert.equal(w.purchase.read().state.protocol.sellerSuspension ?? null, null);
    const claim = await w.fetchRequest();
    assert.deepEqual([claim.http, claim.error, claim.request], [409, 'claim_conflict', undefined]);
    await assert.rejects(w.clickStart(), { code: 'intent_refused' });
    assert.equal(w.saved()[0].request_hash, beforeHash);
    assert.deepEqual(Buffer.from(w.saved()[0].request_bytes), beforeBytes);
    assert.deepEqual([w.agreements.length, w.saved().length, claims(w).length, w.requests, w.sent()], [1, 1, 1, 1, [0, 0]]);
    const ended = await w.post('decline', { page: 'agreement' });
    assert.deepEqual([ended.status, ended.walletRelease], ['cancelled', { state: 'free', purchaseId: w.purchase.id }]);
    assert.equal(w.purchase.history('cancelled').length, 1);
  } else {
    const started = await w.post('intent/start', { address: w.buyer.address, buyerClick: true });
    assert.deepEqual([started.http, started.error], [409, 'intent_refused']);
    assert.equal((await w.fetchRequest()).delivery?.state ?? 'refused', 'refused');
    assert.deepEqual([w.agreements.length, w.saved().length, claims(w).length, w.requests, w.sent()], [1, 1, 1, 1, [0, 0]]);
  }
});

test('a differing, duplicate-claimed or already fetched request stays refused after an authorization-required attempt', async t => {
  const cases = {
    'different terms hash': w => run(w, 'UPDATE agreement_create_deliveries SET terms_hash = ? WHERE operation_id = ?', '0'.repeat(64), w.purchase.id),
    'different wallet': w => run(w, 'UPDATE agreement_create_deliveries SET wallet = ? WHERE operation_id = ?', w.seller.wallet.address, w.purchase.id),
    'different request bytes': (w, row) => run(w, 'UPDATE agreement_create_deliveries SET request_bytes = ? WHERE operation_id = ?',
      Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(row.request_bytes)), jobId: 'TEST-other' })), w.purchase.id),
    'different request hash': w => run(w, 'UPDATE agreement_create_deliveries SET request_hash = ? WHERE operation_id = ?', '0'.repeat(64), w.purchase.id),
    'different account': w => run(w, 'UPDATE agreement_create_deliveries SET account_id = ? WHERE operation_id = ?', 'acct_other', w.purchase.id),
    'duplicate claim event': w => {
      const [claim] = claims(w);
      run(w, 'INSERT INTO operation_events (operation_id, seq, at, type, data) VALUES (?, ?, ?, ?, ?)', w.purchase.id, 9999, claim.at, claim.type, claim.data);
    },
  };

  for (const [name, mutate] of Object.entries(cases)) {
    await t.test(name, async t => {
      const w = await installedStart(t);
      await w.clickStart();
      const [row] = w.saved();
      const { state } = w.purchase.read();
      patchProtocol(w, {
        sellerSuspension: undefined,
        attempts: [...(state.protocol.attempts ?? []), { step: 'agreement', disposition: 'indeterminate', reason: 'agreement-anchor: authorization-required' }],
      });
      mutate(w, row);
      const answer = await w.fetchRequest();
      assert.deepEqual([answer.http, answer.error, answer.request, w.saved()[0].state, w.sent()], [409, 'claim_conflict', undefined, 'issued', [0, 0]], name);
    });
  }

  await t.test('already fetched request', async t => {
    const w = await installedStart(t);
    await w.clickStart();
    const { state } = w.purchase.read();
    patchProtocol(w, {
      sellerSuspension: undefined,
      attempts: [...(state.protocol.attempts ?? []), { step: 'agreement', disposition: 'indeterminate', reason: 'agreement-anchor: authorization-required' }],
    });
    run(w, "UPDATE agreement_create_deliveries SET state = 'claimed' WHERE operation_id = ?", w.purchase.id);
    const answer = await w.fetchRequest();
    assert.deepEqual([answer.request, answer.delivery?.state ?? 'refused', w.sent()], [undefined, 'claimed', [0, 0]]);
  });
});
