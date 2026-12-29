// The page can fetch an authorized request once. An authorization refusal keeps the saved request with the server.
import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

const { readsClaimedCreate } = await import('./helpers/switch-on-world.mjs');
const { installedStart } = await import('./helpers/installed-start-world.mjs');
const { openTab } = await import('./helpers/start-tab.mjs');

const run = (w, sql, ...values) => assert.equal(w.db.prepare(sql).run(...values).changes, 1, sql);
const claims = w => w.db.prepare("SELECT * FROM operation_events WHERE operation_id = ? AND type = 'protocol_wallet_anchor_claimed'").all(w.purchase.id);

/** A purchase with a saved Agreement signature and an unfetched request, and an attempt that ended as authorization-required. */
async function refusedAttempt(t) {
  const w = await installedStart(t);
  await w.clickStart();
  const { state } = w.purchase.read();
  run(w, 'UPDATE operations SET state = ? WHERE id = ?', JSON.stringify({ ...state, protocol: { ...state.protocol,
    attempts: [...(state.protocol.attempts ?? []), { step: 'agreement', disposition: 'indeterminate', reason: 'agreement-anchor: authorization-required' }] } }), w.purchase.id);
  assert.deepEqual([w.purchase.status(), w.saved()[0].state, w.attempt(), w.submits.length, w.agreements.length], ['agreement_pending', 'issued', 'agreement-anchor: authorization-required', 1, 1]);
  return w;
}

test('a click on Start goes on to the record step with the saved request, and the wallet fetches the same bytes once', async t => {
  const w = await installedStart(t);
  await w.clickStart();
  const [before] = w.saved(), tab = openTab(w), steps = [];
  await tab.start({ async stage5({ view, start }) { steps.push([view.status, view.delivery.state, start.resume.kind]); return view; } });
  assert.deepEqual(steps, [['agreement_pending', 'issued', 'signed']], 'the page reached the step that asks for the order record');
  assert.deepEqual([tab.posts.at(-1), tab.agreements(), w.agreements.length], ['intent/sign', 0, 1], 'no wallet was asked for the Agreement again');
  assert.deepEqual([w.submits.length, w.requests, w.saved().length, claims(w).length, w.sent()], [1, 1, 1, 1, [0, 0]], 'the client was not asked');

  const claim = await w.fetchRequest();
  assert.deepEqual([claim.http, claim.delivery?.state, claim.delivery?.requestHash], [200, 'claimed', before.request_hash]);
  assert.equal(Buffer.from(claim.request, 'base64').equals(Buffer.from(before.request_bytes)), true, 'the saved bytes');
  const second = await w.fetchRequest();
  assert.deepEqual([second.request, second.delivery?.state], [undefined, 'claimed'], 'the bytes are given once');
  assert.deepEqual([w.submits.length, w.requests, w.agreements.length, w.sent()], [1, 1, 1, [0, 0]]);
});

test('an authorization refusal keeps a matching request issued through a new Start', async t => {
  const w = await refusedAttempt(t), [before] = w.saved(), tab = openTab(w);
  await assert.rejects(tab.start({ async stage5() { assert.fail('no order step'); } }), { code: 'intent_refused' });
  assert.deepEqual([tab.posts.at(-1), tab.agreements(), w.agreements.length], ['intent/sign', 0, 1]);
  assert.deepEqual([w.submits.length, w.requests, w.saved().length, claims(w).length, w.sent()], [1, 1, 1, 1, [0, 0]]);
  const fetch = await w.fetchRequest();
  assert.equal(fetch.request, undefined);
  assert.deepEqual([w.saved()[0].state, w.saved()[0].request_hash], ['issued', before.request_hash]);
  assert.deepEqual(w.saved()[0].request_bytes, before.request_bytes);
});

test('a click on Start is refused while the saved request does not match the purchase or its one claim', async t => {
  // Ambiguous signature progress refuses the Start before the client can be asked for another submission.
  const texts = { agreement_pending: 'The Agreement signature status is unknown. This purchase stays on hold. Check the saved purchase. Do not sign again.',
    agreement_rejected: 'This purchase has ended. Open the saved purchase to see where it stands.' };
  const cases = {
    'a second claim': w => {
      const [claim] = claims(w);
      run(w, 'INSERT INTO operation_events (operation_id, seq, at, type, data) VALUES (?, ?, ?, ?, ?)', w.purchase.id, 9999, claim.at, claim.type, claim.data);
    },
    'other terms': w => run(w, 'UPDATE agreement_create_deliveries SET terms_hash = ? WHERE operation_id = ?', '0'.repeat(64), w.purchase.id),
    'another wallet': w => run(w, 'UPDATE agreement_create_deliveries SET wallet = ? WHERE operation_id = ?', w.seller.wallet.address, w.purchase.id),
    'other bytes': (w, row) => run(w, 'UPDATE agreement_create_deliveries SET request_bytes = ? WHERE operation_id = ?',
      Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(row.request_bytes)), jobId: 'TEST-other' })), w.purchase.id),
  };
  for (const [name, change] of Object.entries(cases)) {
    await t.test(name, async t => {
      const w = await refusedAttempt(t), tab = openTab(w), steps = [];
      const priorStart = w.record().id;
      change(w, w.saved()[0]);
      const error = await tab.start({ async stage5({ view }) { steps.push(view.status); return view; } }).then(() => null, error => error);
      const status = readsClaimedCreate(w.opened.protocol) ? 'agreement_pending' : 'agreement_rejected';
      assert.deepEqual([error?.code, w.purchase.status(), error?.message], ['intent_refused', status, texts[status]], name);
      assert.deepEqual([steps, tab.agreements(), w.submits.length, w.requests, w.saved()[0].state, w.sent()], [[], 0, 1, 1, 'issued', [0, 0]], name);
      assert.equal(w.record(), null, 'the refused Start cannot authorize a fetch');
      const claim = await w.post('agreement-create/challenge', { start: priorStart });
      assert.deepEqual([claim.http === 200, claim.request, w.saved()[0].state], [false, undefined, 'issued'], name);
    });
  }
});
