// A fetched Agreement request that is not signed: the page shows the server's state, the way out and no sign button.
// A wallet decline is reported once to the existing retire route, changes no hold, frees nothing, and stays within the check's limits.
import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import './helpers/lift-purchase-hold.mjs';
import { createStage5 } from '../public/portal-intent/create-stage.mjs';
import { buildIntent } from '../public/portal-intent/intent.mjs';
import { sameWireProfile } from '../public/portal/seller-session-delegation.mjs';
import { createDescriptorStore } from '../public/portal/agreement-create-descriptor.mjs';
import { CREATE_JOURNAL_HEADER } from '../src/portal/agreement-create-delivery.mjs';
import { PURPOSES, renderChallengeMessage } from '../src/wallet/challenges.mjs';
import { createFakeIndexedDb } from './helpers/indexeddb-double.mjs';
import { portalHarness } from './helpers/portal-auto-harness.mjs';
import { now as NOW, purchase } from './helpers/tp1-create-content.mjs';

const { releaseWorld, strandedAgreement } = await import('./helpers/stranded-agreement.mjs');
const { TRIES, chainOver, fetchedPurchase, marks, post, signedTransfer, takesRetired, wait } = await import('./helpers/spent-request.mjs');

const ORIGIN = 'https://portal.example', AGREEMENT = 'cd'.repeat(32), JOURNAL = 'J'.repeat(43);
const RELAY = { capability: 'R'.repeat(43), expiresAt: '2026-10-27T12:00:00.000Z' };
const input = purchase(sameWireProfile), intent = await buildIntent(input);
const PURCHASE = input.view.id, NONCE = 1;
const WAY_OUT = /another transaction from wallet 0x[0-9a-f]+ uses up the account number/i;
const MAY_HAVE_SIGNED = /wallet 0x[0-9a-f]+ may have signed the request\. check this page again, and send no other transaction from wallet 0x[0-9a-f]+ meanwhile/i;
const CHECK_AGAIN = /check this page again/i;
const RAW_STATUS = /\b(?:agreement_pending|claimed|pending-retirement)\b/i;

const viewOf = (retirement = null, canProveUnused = undefined) => ({
  id: PURCHASE,
  status: 'agreement_pending',
  termsHash: input.view.termsHash,
  delivery: {
    id: 'd'.repeat(22), state: 'claimed', feeCeilingOs: intent.fees.perWriteOs, retirement,
    ...(canProveUnused !== undefined ? { canProveUnused } : {}),
  },
  evidence: { protocol: { stage: 'agreement-signing', limits: { payment: 'held' } } },
  terms: structuredClone(input.view.terms),
});

function stageWorld(over = {}) {
  const posts = [], retireCalls = [], idb = createFakeIndexedDb();
  const requestText = canonicalize({ kind: 'devnet-agreement-storage-create', transaction: { content: { nonce: NONCE } } });
  const requestHash = sha256Hex(requestText);
  const delivery = { id: 'd'.repeat(22), state: 'issued', requestHash, feeCeilingOs: intent.fees.perWriteOs, retirement: null };
  const expiresAt = new Date(NOW + 60_000).toISOString();
  const served = {
    challengeId: `chl_${'c'.repeat(16)}`,
    expiresAt,
    delivery,
    message: renderChallengeMessage({
      origin: ORIGIN, purpose: PURPOSES.AGREEMENT_CREATE_CLAIM, address: intent.wallet, nonce: 'n'.repeat(22),
      issuedAt: new Date(NOW).toISOString(), expiresAt,
      binding: { operation: intent.purchase, 'terms-hash': intent.termsHash, 'agreement-hash': AGREEMENT, start: intent.record,
        delivery: delivery.id, 'request-hash': requestHash, 'delivery-expires': String(intent.expiresAt), account: intent.account },
    }),
  };
  const claimed = {
    delivery: { id: delivery.id, state: 'claimed', requestHash, kind: 'agreement-create', feeCeilingOs: delivery.feeCeilingOs },
    request: Buffer.from(requestText).toString('base64'),
    journalCapability: JOURNAL,
    relayAccess: { ...RELAY },
  };
  const answers = {
    challenge: () => ({ status: 200, json: served }),
    claim: () => ({ status: 200, json: claimed }),
    result: () => ({ status: 200, json: { recorded: true, count: 1 } }),
    retire: () => ({ status: 200, json: { retirement: { state: 'pending-retirement' } } }),
    ...over.answers,
  };
  const boundedJson = async (url, options) => {
    const action = url.split('/').at(-1);
    posts.push({ action, url, headers: options.headers, body: JSON.parse(options.body), rawBody: options.body, deadlineMs: options.deadlineMs });
    if (action === 'retire') retireCalls.push(posts.at(-1));
    const { status, json } = await answers[action]();
    if (options.accept(json, { status }) !== true) throw Object.assign(new Error('bounded_shape'), { code: 'bounded_shape' });
    return { status, json };
  };
  const store = createDescriptorStore({ indexedDB: idb });
  const descriptors = { read: (id) => store.read(id), commit: (record) => store.commit(record), ...over.descriptors };
  const session = {
    bindCreateJournal: () => ({ lane: 'lane', unbind() {} }),
    setRelayAccess() {},
    request: async () => over.walletAnswer ?? { success: false, data: null, error: { code: 'user_rejected', message: 'declined' } },
  };
  const gate = {
    checkedClaimContext: () => Object.freeze({ intent, agreementHash: AGREEMENT }),
    signCreateClaim: async (_given, { submit }) => ({ submitted: await submit('signature') }),
    expectAgreementCreate() {},
    coverCreate: (s) => ({ request: (args, opts) => s.request(args, opts) }),
    openReadbackOnly() { throw new Error('unexpected openReadbackOnly'); },
  };
  const viewed = viewOf(over.retirement ?? null);
  const run = () => createStage5({ descriptors, makeJournal: () => ({}), boundedJson, session, now: () => NOW, ...(over.setTimer ? { setTimer: over.setTimer } : {}) })({
    id: PURCHASE, token: 'token', address: intent.wallet, gate, api: async () => viewed, origin: ORIGIN,
    start: { intent: { id: intent.record, expiresAt: input.start.intent.expiresAt } },
  });
  return { posts, retireCalls, run, store, viewed };
}

async function checkRenderedPage(view, label, expectedState, { expectWayOut = false, connectedAddress = undefined } = {}) {
  const page = portalHarness(view, async () => ({ ok: true, data: {} }), {
    auto: false,
    fixture: { id: PURCHASE, terms: input.view.terms, termsHash: input.view.termsHash, ...(connectedAddress ? { address: connectedAddress } : {}) },
  });
  await page.start();
  const flow = page.document.getElementById('flow');
  assert.equal(flow.querySelector('button[id="dacs-sign-agreement"]'), null, `${label}: no sign button`);
  assert.ok(flow.querySelector('button[id="dacs-recheck"]'), `${label}: re-check button present`);
  const heading = flow.children.find((n) => n.tag === 'h2')?.text ?? '';
  assert.doesNotMatch(heading, /review and sign/i, `${label}: heading does not ask to sign`);
  const alert = flow.children.find((n) => n.attributes?.role === 'alert')?.text ?? '';
  assert.ok(alert.length > 0, `${label}: alert sentence present`);
  assert.doesNotMatch(alert, RAW_STATUS, `${label}: no raw status words in alert sentence`);
  assert.doesNotMatch(alert, /\bthis wallet\b/i, `${label}: names buyer address instead of "this wallet"`);
  // A retired request asks nothing of a wallet, so its text names none.
  assert.equal(alert.includes(input.view.terms.buyer.wallet), expectedState !== 'retired', `${label}: names buyer address`);
  if (expectedState === 'pending-retirement') {
    assert.match(alert, /withdrawal check/i, `${label}: explains pending withdrawal check`);
  }
  if (expectedState === 'retired') {
    assert.match(alert, /can no longer be included\./, `${label}: says that the request is over`);
    assert.doesNotMatch(alert, WAY_OUT, `${label}: needs no other transaction`);
    assert.doesNotMatch(alert, MAY_HAVE_SIGNED, `${label}: does not call it open`);
  } else if (expectWayOut) {
    assert.match(alert, WAY_OUT, `${label}: explains nonce way out`);
  } else {
    assert.doesNotMatch(alert, WAY_OUT, `${label}: does not point to another transaction`);
    assert.match(alert, MAY_HAVE_SIGNED, `${label}: warns request may have been signed`);
  }
  assert.match(alert, CHECK_AGAIN, `${label}: tells buyer to check again`);
  page.destroy();
}

test('four ways a fetched request is not signed show the server state, the way out and no sign button', async () => {
  // 1. Claim answer lost.
  const lost = stageWorld({ answers: { claim: () => { throw new Error('network'); } } });
  const rLost = await lost.run();
  assert.deepEqual([rLost.outcome, rLost.code, lost.retireCalls.length], ['readback_only', 'claim_answer_missing', 0]);
  await checkRenderedPage(rLost.view, 'claim answer lost', 'claimed');

  // 2. Page reloaded between claim and signature (fresh page view, and Start finds the saved claim).
  await checkRenderedPage(viewOf(null), 'reloaded page', 'claimed');
  const savedClaim = stageWorld({ descriptors: { read: async () => ({ operationId: PURCHASE }) } });
  const rReload = await savedClaim.run();
  assert.deepEqual([rReload.outcome, rReload.code, savedClaim.retireCalls.length], ['readback_only', 'claim_already_made', 0]);
  await checkRenderedPage(rReload.view, 'reload with saved claim', 'claimed');

  // 3. Saving in the browser fails.
  const commitFail = stageWorld({ descriptors: { commit: async () => { throw new Error('quota'); } } });
  const rCommit = await commitFail.run();
  assert.deepEqual([rCommit.outcome, rCommit.code, commitFail.retireCalls.length], ['readback_only', 'descriptor_commit_failed', 0]);
  await checkRenderedPage(rCommit.view, 'descriptor commit failed', 'claimed');

  // 4. Buyer declines in the wallet: reported once to retire, and a lost report changes nothing for the buyer.
  const declined = stageWorld({ retirement: 'pending-retirement' });
  const rDeclined = await declined.run();
  assert.deepEqual([rDeclined.outcome, rDeclined.code], ['refused', 'user_rejected']);
  assert.equal(declined.retireCalls.length, 1);
  assert.equal(declined.retireCalls[0].rawBody, canonicalize({ token: 'token', hash: null, history: [] }));
  assert.equal(declined.retireCalls[0].headers['x-dacs-create-journal'], JOURNAL);
  assert.equal(declined.posts.filter((p) => p.action === 'result').length, 0);
  await checkRenderedPage(rDeclined.view, 'wallet decline', 'pending-retirement');

  const lostReport = stageWorld({ retirement: null, answers: { retire: () => { throw new Error('network'); } } });
  const rLostReport = await lostReport.run();
  assert.deepEqual([rLostReport.outcome, rLostReport.code, lostReport.retireCalls.length], ['refused', 'user_rejected', 1]);
  await checkRenderedPage(rLostReport.view, 'lost decline report', 'claimed');
});

test('claimed page after submitted and unknown wallet outcomes warns not to send another transaction', async () => {
  const hash = 'ab'.repeat(32);
  for (const [label, walletAnswer, expectedOutcome, expectedState] of [
    ['submitted', { success: true, data: { hash, nonce: NONCE }, error: null }, 'submitted', 'submitted'],
    ['unknown', { success: false, data: { hash, nonce: NONCE, state: 'unknown' }, error: { code: 'outcome_unknown', message: 'unknown' } }, 'unknown', 'unknown'],
  ]) {
    const world = stageWorld({ walletAnswer });
    const out = await world.run();
    assert.equal(out.outcome, expectedOutcome, label);
    assert.equal(world.retireCalls.length, 0, `${label}: no retire call`);
    const results = world.posts.filter((p) => p.action === 'result');
    assert.equal(results.length, 1, `${label}: result posted once`);
    assert.equal(results[0].body.state, expectedState, `${label}: result state`);
    await checkRenderedPage({ ...out.view, delivery: { ...out.view.delivery, canProveUnused: false } }, label, 'claimed', { expectWayOut: false, connectedAddress: '0x' + '9'.repeat(64) });
    await checkRenderedPage(out.view, `${label} (field absent)`, 'claimed', { expectWayOut: false });
  }
});

test('refusal waits only a short time for the retire report while letting the report finish', async () => {
  const timers = new Set();
  let at = 0;
  const setTimer = (fn, ms) => {
    const entry = { at: at + ms, fn };
    timers.add(entry);
    return () => timers.delete(entry);
  };
  const advance = async (ms) => {
    at += ms;
    for (const entry of [...timers].filter((t) => t.at <= at).sort((a, b) => a.at - b.at)) {
      timers.delete(entry);
      entry.fn();
      await Promise.resolve();
    }
  };
  let releaseRetire;
  let retireSent;
  let retireSettled = false;
  const sent = new Promise((r) => { retireSent = r; });
  const pendingRetire = new Promise((resolve) => { releaseRetire = resolve; });
  const world = stageWorld({
    setTimer,
    answers: {
      retire: () => {
        retireSent();
        return pendingRetire.then((v) => { retireSettled = true; return v; });
      },
    },
  });
  const runPromise = world.run();
  await sent;
  assert.equal(world.retireCalls.length, 1);
  assert.equal(retireSettled, false);
  assert.ok(timers.size > 0, 'retire wait timer scheduled');
  await advance(2_500);
  const out = await runPromise;
  assert.deepEqual([out.outcome, out.code], ['refused', 'user_rejected']);
  assert.equal(retireSettled, false, 'report still in flight after wait ended');
  assert.equal(world.retireCalls.length, 1, 'report was sent once');
  releaseRetire({ status: 200, json: { retirement: { state: 'pending-retirement' } } });
  await pendingRetire;
  await Promise.resolve();
  assert.equal(retireSettled, true);
});

test('purchase view reports canProveUnused as a boolean from unsignedRequest, and only true shows the nonce way out', async (t) => {
  await checkRenderedPage(viewOf(null, true), 'canProveUnused true', 'claimed', { expectWayOut: true });
  await checkRenderedPage(viewOf(null, true), 'canProveUnused true with another wallet', 'claimed', { expectWayOut: true, connectedAddress: '0x' + '9'.repeat(64) });
  await checkRenderedPage(viewOf(null, false), 'canProveUnused false', 'claimed', { expectWayOut: false, connectedAddress: '0x' + '9'.repeat(64) });
  await checkRenderedPage(viewOf(null), 'canProveUnused absent (older server)', 'claimed', { expectWayOut: false });
  await checkRenderedPage(viewOf('retired', false), 'retired request', 'retired');

  const w = await releaseWorld(t, { settings: { intentApproval: 'on' } });
  const buyer = await w.linkBuyer(), fetched = await fetchedPurchase(w, buyer);
  const before = await post(w, fetched, 'view');
  assert.equal(before.http, 200);
  assert.equal(before.delivery.canProveUnused, true);
  assert.equal(typeof before.delivery.canProveUnused, 'boolean');

  // After a browser stage is recorded on the delivery, unsignedRequest returns null and the view says false.
  const delivery = w.h.app.services.switchOn.delivery;
  delivery.appendEvent({ deliveryId: fetched.claim.delivery.id, kind: 'browser-stage', body: { stage: 'broadcast-started', hash: 'ab'.repeat(32), nonce: fetched.planned } });
  const afterStage = await post(w, fetched, 'view');
  assert.equal(afterStage.http, 200);
  assert.equal(afterStage.delivery.canProveUnused, false);
  assert.equal(typeof afterStage.delivery.canProveUnused, 'boolean');
  assert.equal(afterStage.delivery.requestHash, undefined);
  assert.equal(afterStage.delivery.request, undefined);
  assert.equal(afterStage.delivery.wallet, undefined);
});

test('a result that the page reports without a relay step ends the way out in the view, and a repeat of it saves nothing more', async (t) => {
  const w = await releaseWorld(t, { settings: { intentApproval: 'on' } });
  const buyer = await w.linkBuyer(), fetched = await fetchedPurchase(w, buyer);
  const results = () => w.h.app.db.prepare("SELECT body FROM agreement_create_events WHERE delivery_id = ? AND kind = 'result'").all(fetched.claim.delivery.id).map(({ body }) => JSON.parse(body));
  const report = async () => {
    const answer = await fetch(`${w.h.origin}/portal/api/purchase/${fetched.operationId}/agreement-create/result`, { method: 'POST',
      headers: { 'content-type': 'application/json', [CREATE_JOURNAL_HEADER]: fetched.claim.journalCapability },
      body: canonicalize({ token: fetched.token, hash: 'ab'.repeat(32), nonce: fetched.planned, state: 'submitted' }) });
    return [answer.status, await answer.json()];
  };
  assert.equal((await post(w, fetched, 'view')).delivery.canProveUnused, true);
  for (let sent = 1; sent <= 2; sent += 1) {
    assert.deepEqual(await report(), [200, { recorded: true, count: 1 }]);
    assert.equal((await post(w, fetched, 'view')).delivery.canProveUnused, false);
    assert.deepEqual(results(), [{ hash: 'ab'.repeat(32), nonce: fetched.planned, state: 'submitted' }]);
  }
});

async function retirePost(w, purchase, { token = purchase.token, capability = purchase.claim.journalCapability, body = { hash: null, history: [] } } = {}) {
  const response = await fetch(`${w.h.origin}/portal/api/purchase/${purchase.operationId}/agreement-create/retire`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-dacs-create-journal': capability },
    body: canonicalize({ token, ...body }),
  });
  return { http: response.status, ...await response.json() };
}

test('decline report over real routes: twice, late, another purchase, another account, and the way out with both clients', async (t) => {
  await t.test('decline report twice stays pending, holds the wallet, and reads the chain at most within its limits', async (t2) => {
    const w = await releaseWorld(t2, { settings: { intentApproval: 'on' } }), chain = chainOver(w);
    const buyer = await w.linkBuyer(), fetched = await fetchedPurchase(w, buyer);
    const first = await retirePost(w, fetched);
    assert.deepEqual([first.http, first.retirement], [200, { state: 'pending-retirement' }]);
    assert.equal(w.stored(buyer, fetched).status, 'agreement_pending');
    assert.equal(w.delivered(fetched).state, 'claimed');
    assert.equal((await post(w, fetched, 'view')).delivery.retirement, 'pending-retirement');
    const readsAfterFirst = chain.reads.length;
    const eventsAfterFirst = marks(w, fetched);
    assert.equal(eventsAfterFirst.length, 1);
    assert.equal(eventsAfterFirst[0].state, 'pending');
    assert.equal(eventsAfterFirst[0].hash, null);

    // Second report right away: no duplicate event, no second chain read.
    const second = await retirePost(w, fetched);
    assert.deepEqual([second.http, second.retirement], [200, { state: 'pending-retirement' }]);
    assert.equal(chain.reads.length, readsAfterFirst, 'second call stayed inside backoff window');
    assert.deepEqual(marks(w, fetched), eventsAfterFirst, 'no duplicate pending event');
    assert.equal(w.stored(buyer, fetched).status, 'agreement_pending');
  });

  await t.test('decline report late, for another purchase, or from another account changes nothing', async (t2) => {
    const w = await releaseWorld(t2, { settings: { intentApproval: 'on' } });
    const buyerA = await w.linkBuyer(), buyerB = await w.linkBuyer(), buyerC = await w.linkBuyer();
    const first = await fetchedPurchase(w, buyerA);
    const other = await fetchedPurchase(w, buyerC);
    const foreign = await fetchedPurchase(w, buyerB);

    // Wrong purchase capability or wrong account token.
    assert.equal((await retirePost(w, first, { capability: other.claim.journalCapability })).http, 404);
    assert.equal((await retirePost(w, first, { token: other.token })).http, 404);
    assert.equal((await retirePost(w, first, { token: foreign.token, capability: foreign.claim.journalCapability })).http, 404);
    assert.equal((await retirePost(w, first, { token: foreign.token })).http, 404);
    assert.deepEqual(marks(w, first), []);

    // Late report after a result is stored.
    const hash = 'ab'.repeat(32);
    const rec = await fetch(`${w.h.origin}/portal/api/purchase/${first.operationId}/agreement-create/result`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-dacs-create-journal': first.claim.journalCapability },
      body: canonicalize({ token: first.token, hash, nonce: first.planned, state: 'submitted' }),
    });
    assert.equal(rec.status, 200);
    const late = await retirePost(w, first);
    assert.deepEqual([late.http, late.error], [409, 'readback_only']);
    assert.deepEqual(marks(w, first), []);
  });

  for (const [label, options, expectedRelease] of [
    ['stand-in client that accepts retired', { base: takesRetired }, 'free'],
    ['installed client as it is', {}, 'fetched-not-freed'],
  ]) {
    await t.test(`way out after decline report with ${label}`, async (t2) => {
      const w = await releaseWorld(t2, { settings: { intentApproval: 'on' }, ...options }), chain = chainOver(w);
      const buyer = await w.linkBuyer(), fetched = await fetchedPurchase(w, buyer);
      assert.equal((await retirePost(w, fetched)).retirement.state, 'pending-retirement');
      assert.equal(w.stored(buyer, fetched).status, 'agreement_pending');

      // Another transaction uses up the nonce, then check again.
      chain.include(signedTransfer(buyer.user.wallet, fetched.planned));
      wait(w);
      const ended = await TRIES['a No'](w, buyer, fetched);
      assert.equal(ended.status, 'cancelled');
      assert.deepEqual(ended.walletRelease, { state: expectedRelease, purchaseId: fetched.operationId });
      assert.equal(w.h.app.services.switchOn.delivery.forOperation(fetched.operationId).retirement, 'retired');
      if (expectedRelease === 'free') {
        assert.equal((await fetched.plan()).stage, 'denied-unsigned');
        const next = await strandedAgreement(w, buyer, { read: null });
        assert.equal((await next.plan()).stage, 'handoff-issued');
      } else {
        assert.equal((await fetched.plan()).stage, 'handoff-issued');
      }
    });
  }
});
