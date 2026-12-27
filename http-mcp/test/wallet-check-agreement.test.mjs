// The server's check right before the wallet is asked to sign the Agreement, over the real routes with the installed purchase client:
// what a pause, a lost answer and an error leave behind, how a repeat goes on, and two tabs of one purchase. Each case counts what the
// wallet was asked for.
import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

const { installedStart } = await import('./helpers/installed-start-world.mjs');
const { openTab } = await import('./helpers/start-tab.mjs');

const SUSPENSION = { id: '5d1f0f5e-0000-4000-8000-000000000001', cause: 'writes_stopped', path: '/dacs/v1/agreements/proposals', at: '2026-01-01T00:00:00.000Z' };
const PAUSED = 'This purchase is paused, so your wallet was not asked to sign the Agreement; nothing was paid, and you can go on from the saved steps after the pause.';
const SELLER_PAUSED = 'The seller steps of this purchase are paused, so your wallet was not asked to sign the Agreement; nothing was paid, and you can go on after “Re-check DACS steps”.';
const NO_WORD = 'The server did not confirm that this purchase still waits for your signature, so your wallet was not asked to sign the Agreement; nothing was paid, and you can go on from the saved steps.';

/** Writes members of the purchase's saved protocol progress; `undefined` takes one out. */
function patch(w, members) {
  const { state } = w.purchase.read();
  assert.equal(w.db.prepare('UPDATE operations SET state = ? WHERE id = ?').run(JSON.stringify({ ...state, protocol: { ...state.protocol, ...members } }), w.purchase.id).changes, 1);
}
/** Everything the purchase, its history, its delivery, its pause and the challenges have on record. */
const onRecord = w => ['operations', 'operation_events', 'agreement_create_deliveries', 'agreement_create_events', 'stop_suspensions', 'challenges'].map(table => w.db.prepare(`SELECT * FROM ${table}`).all());
const signed = w => Boolean(w.purchase.read().state.protocol.signatures?.agreement);
const failed = async run => run.then(() => assert.fail('the Start went on'), error => error);
/** The purchase is saved as it was before the Agreement signature: nothing sent, nothing signed, no request for the wallet. */
function assertUnsigned(w, tab, label) {
  assert.deepEqual([tab.agreements(), w.submits.length, signed(w), w.saved().length, w.purchase.status()], [0, 0, false, 0, 'agreement_pending'], label);
}
/** The purchase holds one signature that one tab's wallet made, and one request for the wallet. */
function assertSignedOnce(w, tabs, label) {
  assert.deepEqual([tabs.map(tab => tab.agreements()).reduce((sum, count) => sum + count, 0), w.submits.length, signed(w), w.saved().map(({ state }) => state), w.paused()], [1, 1, true, ['issued'], false], label);
}

// Every case is a click on Start of the same purchase, so each one is also the repeat after the case before it.
test('a pause that is saved after the start answer and before the signature leaves the wallet unasked, and a repeat goes on after the pause', async t => {
  const pauses = {
    'the stop file': { code: 'writes_stopped', text: PAUSED, on: w => w.stopFile.create(), off: w => w.stopFile.remove() },
    'a pause saved while the stop file was there': { code: 'writes_suspended', text: PAUSED, off: () => {}, async on(w) {
      w.stopFile.create();
      assert.equal((await w.post('intent/sign', { intent: w.record().id, agreementSignature: 'ab'.repeat(64) })).error, 'writes_stopped');
      w.stopFile.remove();
      assert.equal(w.paused(), true);
    } },
    'a pause of the seller': { code: 'seller_suspended', text: SELLER_PAUSED, on: w => patch(w, { sellerSuspension: SUSPENSION }), off: w => patch(w, { sellerSuspension: undefined }) },
  };
  const w = await installedStart(t), tab = openTab(w);
  for (const [name, { code, text, on, off }] of Object.entries(pauses)) {
    let before;
    tab.posts.length = tab.reads.length = 0;
    tab.before['wallet-check'] = async () => { await on(w); before = onRecord(w); };
    const error = await failed(tab.start());
    assert.deepEqual([error.message, error.code, error.outcomeUnknown], [text, code, undefined], name);
    assertUnsigned(w, tab, name);
    assert.deepEqual(onRecord(w), before, `${name}: the check and the refused step save nothing`);
    // The page has the purchase as it is saved now, read once.
    assert.deepEqual([tab.reads, error.viewRead, error.view?.id], [['view'], true, w.purchase.id], name);
    assert.deepEqual(tab.posts, ['intent/start', 'wallet-check'], `${name}: no step follows the refused check`);
    await off(w);
  }
  await tab.start();
  assertSignedOnce(w, [tab], 'after the last pause');
});

test('no answer, an error and an answer of another shape leave the wallet unasked, and a repeat goes on', async t => {
  const w = await installedStart(t), tab = openTab(w), lose = code => () => { throw Object.assign(new Error('TEST the answer is lost'), { code }); };
  const terms = w.db.prepare('UPDATE operations SET terms_hash = ? WHERE id = ?'), { termsHash } = w.purchase.read();
  const answers = {
    'no answer': [{ before: lose('bounded_network') }],
    'a late answer': [{ before: lose('bounded_timeout') }],
    'an answer for another purchase': [{ after: answer => { answer.id = 'pur_other'; } }],
    'an answer that is no yes': [{ after: answer => { answer.ready = false; } }],
    'an answer with another member': [{ after: answer => { answer.more = 1; } }],
    'a refusal': [{ before: () => { terms.run('0'.repeat(64), w.purchase.id); } }, 'intent_refused'],
  };
  for (const [name, [{ before, after }, code = 'wallet_check_failed']] of Object.entries(answers)) {
    tab.posts.length = 0;
    if (before) tab.before['wallet-check'] = before;
    if (after) tab.after['wallet-check'] = after;
    const error = await failed(tab.start());
    terms.run(termsHash, w.purchase.id);
    assert.deepEqual([error.message, error.code, error.outcomeUnknown], [NO_WORD, code, undefined], name);
    assert.deepEqual(tab.posts, ['intent/start', 'wallet-check'], name);
    assertUnsigned(w, tab, name);
  }
  await tab.start();
  assertSignedOnce(w, [tab], 'after the last answer');
});

test('the check saves nothing, lifts no pause, moves no Start and says yes only to what still waits for the wallet', async t => {
  const w = await installedStart(t), tab = openTab(w), check = (body = {}, as) => w.post('wallet-check', body, as);
  tab.before['wallet-check'] = async () => {
    const intent = w.record().id, record = structuredClone(w.record()), before = onRecord(w);
    for (const time of ['first', 'second']) assert.deepEqual(await check({ intent }), { http: 200, id: w.purchase.id, ready: true }, time);
    for (const [body, error] of [[{ intent: 'rec_unknown' }, 'intent_refused'], [{ intent: null }, 'intent_refused'], [{}, 'invalid_state']]) {
      const answer = await check(body);
      assert.deepEqual([answer.http, answer.error, answer.ready], [409, error, undefined], JSON.stringify(body));
    }
    const { http, error } = await check({ intent }, { id: w.purchase.id, token: 'x'.repeat(43) });
    assert.deepEqual([http, error], [404, 'not_found'], 'the token of nobody');
    assert.deepEqual([onRecord(w), structuredClone(w.record())], [before, record]);
  };
  await tab.start();
  assertSignedOnce(w, [tab], 'the Start itself');
  // The signature is saved, so nothing waits for it.
  const before = onRecord(w);
  assert.equal((await check({ intent: w.record().id })).error, 'intent_refused');
  assert.deepEqual(onRecord(w), before);
});

test('after a failed request with the Agreement signature the Start reads the saved purchase once and hands it to the page', async t => {
  const lose = () => { throw Object.assign(new Error('TEST the answer is lost'), { code: 'bounded_network' }); };
  const cases = {
    'a stop': [(tab, w) => { tab.before['intent/sign'] = () => w.stopFile.create(); }, 'writes_stopped', view => [view.agreementSignatureSaved, view.writesStopped], [false, true]],
    'a request that is lost': [tab => { tab.before['intent/sign'] = lose; }, 'bounded_network', view => [view.agreementSignatureSaved, view.writesStopped], [false, undefined]],
    'an answer that is lost': [tab => { tab.after['intent/sign'] = lose; }, 'bounded_network', view => [view.agreementSignatureSaved, view.delivery.state], [true, 'issued']],
    'a read that is lost too': [tab => { tab.after['intent/sign'] = lose; tab.before.view = lose; }, 'bounded_network', view => view, undefined],
  };
  for (const [name, [arrange, code, seen, saved]] of Object.entries(cases)) {
    const w = await installedStart(t), tab = openTab(w);
    arrange(tab, w);
    const error = await failed(tab.start());
    assert.deepEqual([error.code, error.signatureSent, error.viewRead, tab.agreements()], [code, true, true, 1], name);
    assert.deepEqual([tab.posts, tab.reads], [['intent/start', 'wallet-check', 'intent/sign'], ['view']], name);
    assert.deepEqual(seen(error.view), saved, name);
    assert.equal(error.message.endsWith('Nothing was paid. This purchase is paused, and it goes on from its saved steps after the stop.'), name === 'a stop', error.message);
  }
});

test('two tabs: the one whose Start was replaced does not ask its wallet, and the purchase gets one signature', async t => {
  const w = await installedStart(t), first = openTab(w), second = openTab(w);
  first.before['wallet-check'] = () => second.start();
  const error = await failed(first.start());
  assert.deepEqual([error.message, error.code], [NO_WORD, 'intent_refused']);
  assert.deepEqual([first.agreements(), second.agreements()], [0, 1]);
  assertSignedOnce(w, [first, second], 'two tabs');
  assert.equal(error.view.agreementSignatureSaved, true, 'the first tab draws what the second one saved');
});

test('two tabs: a pause that the second tab met holds the first one back, and the first one goes on after that', async t => {
  const w = await installedStart(t), first = openTab(w), second = openTab(w);
  first.before['wallet-check'] = async () => {
    w.stopFile.create();
    assert.equal((await failed(second.start())).code, 'writes_stopped');
    w.stopFile.remove();
    assert.equal(w.paused(), true, 'the second tab\'s click saved the pause');
  };
  const error = await failed(first.start());
  assert.deepEqual([error.message, error.code, first.agreements(), second.agreements()], [PAUSED, 'writes_suspended', 0, 0]);
  assertUnsigned(w, first, 'paused');
  await first.start();
  assert.deepEqual([first.agreements(), second.agreements()], [1, 0]);
  assertSignedOnce(w, [first, second], 'after the pause');
});
