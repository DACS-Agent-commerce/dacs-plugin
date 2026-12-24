// The stop of the purchase server: one callback for the whole life of a factory, its place in front of the approval page, and what a stop
// lets through at each step of a purchase. The factory, the adapter, the page, the wallet and the client are real.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createFactoryWorld, forget, observed, settle, visit } from '../helpers/factory-world.mjs';

const { stopWithClient } = await import('../../src/server.mjs');
const NOTHING = { messages: 0, transactions: 0, confirms: 0, broadcasts: 0, requests: 0 };

/** Wait for the first unhandled rejection of `work`, or for the event loop to turn twice without one. */
async function unhandledIn(work) {
  const met = [], note = reason => met.push(reason);
  process.on('unhandledRejection', note);
  try { await work(); for (let turn = 0; turn < 2; turn++) await new Promise(resolve => setImmediate(resolve)); } finally { process.off('unhandledRejection', note); }
  return met;
}
/** Each answer of a stop check that is not a plain `false`. */
const BAD_ANSWERS = {
  'throws': () => { throw Error('the check failed'); },
  'returns a promise that rejects': () => Promise.reject(Error('the check failed later')),
  'returns a promise that never settles': () => new Promise(() => {}),
  'returns another value': () => 'open',
};
/** Count the stop questions of the wallet of each attempt. `answers[attempt]` may answer in its place. */
function watchWallets(answers = []) {
  const asked = [];
  observed.change.createKeystoreWalletActions = async (real, options) => {
    const actions = await real(options), attempt = asked.push(0) - 1, { effectsStopped } = actions.guards;
    return { ...actions, guards: { ...actions.guards, effectsStopped() { asked[attempt]++; return answers[attempt] ? answers[attempt]() : effectsStopped(); } } };
  };
  return asked;
}
test.beforeEach(forget);

test('one stop callback outlives a failed attempt and closes every open approval, beside the adapter\'s own check and a client that has left', async t => {
  await t.test('the callback is one function before, between and after attempts, and asking it opens nothing', async t => {
    const failure = Error('the page was not wired'), asked = watchWallets();
    let isWired = false;
    // Both a failed attempt and a close first end the reads of the attempt. Its parts are still open at that moment.
    const whenCancelled = (attempt, note) => observed.calls.createRecoveryReaders[attempt].args[0].closeSignal
      .addEventListener('abort', () => note([observed.calls.buildPurchaseService[attempt].args[0].stopped(), stopped()]));
    let atFailure, atClose;
    const w = await createFactoryWorld(t, { stopWithClient(page, signal) {
      if (isWired) return stopWithClient(page, signal);
      whenCancelled(0, seen => { atFailure = [open, ...seen]; });
      const open = stopped();
      throw failure;
    } });
    const { factory } = w, stopped = factory.stoppedCallback();
    assert.equal(factory.stoppedCallback(), stopped);
    const { reads } = w.node;
    assert.deepEqual([stopped(), factory.built()], [true, false], 'there is no attempt yet');
    for (let turn = 0; turn < 5; turn++) await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual([Object.keys(observed.calls), w.node.reads - reads], [[], 0], 'no part of a purchase was built and the node was not asked');

    await assert.rejects(factory.get(), error => error === failure);
    const [first] = observed.calls.buildPurchaseService;
    assert.deepEqual(atFailure, [false, false, true], 'the attempt was open, and it stops being the current one before anything of it is cancelled');
    assert.equal(first.args[0].stopped(), true, 'the attempt that failed is over');
    const before = asked[0];
    assert.deepEqual([factory.stoppedCallback() === stopped, stopped()], [true, true], 'there is no attempt between two attempts');
    assert.equal(asked[0], before, 'the wallet of the attempt that failed is not asked');

    isWired = true;
    const { adapter } = await factory.get();
    assert.deepEqual([factory.stoppedCallback() === stopped, stopped()], [true, false]);
    assert.deepEqual([asked[0], asked[1] > 0], [before, true], 'only the wallet of this attempt is asked');

    // Within one attempt the service and the step opener share one check. The adapter and the approval guard get the guards.
    const [, service] = observed.calls.buildPurchaseService, opener = observed.calls.createStepSessionOpener.at(-1), adapterCall = observed.calls.createBuyerAdapter.at(-1);
    assert.equal(service.args[0].stopped, opener.args[0].stopped);
    assert.equal(adapterCall.args[0].guards, observed.calls.createApprovalGuard.at(-1).args[0].guards);
    for (const other of [service.args[0].stopped, adapterCall.args[0].guards.effectsStopped]) assert.notEqual(stopped, other);
    assert.equal(adapterCall.made, adapter);

    w.raise('STOP in the state folder');
    assert.equal(stopped(), true);
    w.clear('STOP in the state folder');
    assert.equal(stopped(), false, 'each question reads the stop again');
    whenCancelled(1, seen => { atClose = seen; });
    const closing = factory.close();
    assert.equal(stopped(), true, 'it is stopped before the close has settled');
    assert.deepEqual(atClose, [false, true], 'the flag of the factory comes before every cancellation');
    await closing;
    assert.deepEqual([factory.stoppedCallback() === stopped, stopped()], [true, true]);
    assert.deepEqual([w.links, w.effects()], [[], NOTHING]);
  });

  for (const [name, answer] of Object.entries(BAD_ANSWERS)) await t.test(`a stop check of the attempt that ${name} counts as stopped`, async t => {
    const answers = [], asked = watchWallets(answers), w = await createFactoryWorld(t), stopped = w.factory.stoppedCallback();
    await w.factory.get();
    assert.equal(stopped(), false);
    answers[0] = answer;
    const [before] = asked;
    assert.deepEqual(await unhandledIn(() => assert.equal(stopped(), true)), []);
    assert.equal(asked[0], before + 1);
    answers.length = 0;
    assert.equal(stopped(), false, 'the answer is not kept');
  });

  for (const method of ['prepare', 'prepareReapproval']) await t.test(`${method} asks the factory first, then the request, and gets one plain answer`, async t => {
    const answers = [], trace = [], forwarded = [], handle = { url: 'http://127.0.0.1:1/a/x', activate() {}, cancel() {}, decision: new Promise(() => {}), takeSelection() {} };
    watchWallets(answers);
    observed.change.createPageApproval = () => ({ close() {}, prepare: async input => { forwarded.push(input); return handle; }, prepareReapproval: async input => { forwarded.push(input); return handle; } });
    let page;
    const w = await createFactoryWorld(t, { stopWithClient(inner, signal) { page = inner; return stopWithClient(inner, signal); } });
    await w.factory.get();
    let isFactoryStopped = false;
    answers[0] = () => { trace.push('factory'); return isFactoryStopped; };
    const request = { card: Object.freeze({}), expiresAt: 5, operationId: 'op', answer: false, stopped() { trace.push('request'); return this.answer; } };
    assert.equal(await page[method](request), handle, 'the handle passes through unchanged');
    const [{ stopped, ...input }] = forwarded, { stopped: own, ...rest } = request;
    assert.deepEqual(input, rest);
    assert.equal(input.card, request.card);
    assert.notEqual(stopped, own);
    for (const [factory, incoming, answered, order] of [[false, false, false, ['factory', 'request']], [false, true, true, ['factory', 'request']], [true, false, true, ['factory']], [false, false, false, ['factory', 'request']]]) {
      isFactoryStopped = factory;
      request.answer = incoming;
      trace.length = 0;
      assert.deepEqual([stopped(), trace], [answered, order], JSON.stringify([factory, incoming]));
    }
    for (const [name, answer] of Object.entries({ ...BAD_ANSWERS, 'returns nothing': () => {}, 'is missing': undefined })) {
      request.stopped = answer;
      assert.deepEqual(await unhandledIn(() => assert.equal(stopped(), true, name)), [], name);
    }
  });

  await t.test('a page without prepareReapproval stays without it', async t => {
    observed.change.createPageApproval = () => ({ prepare() {}, close() {} });
    let page;
    const w = await createFactoryWorld(t, { stopWithClient(inner) { page = inner; return inner; } });
    await w.factory.get();
    assert.deepEqual([typeof page.prepare, 'prepareReapproval' in page], ['function', false]);
  });

  const leave = {
    'the factory closes': ({ world }) => world.factory.close(),
    'the client leaves': ({ world }) => { world.disconnect.abort(); },
    ...Object.fromEntries(['KILL in the state folder', 'STOP in the state folder', 'KILL beside the keystore'].map(name => [`somebody puts ${name}`, ({ world }) => { world.raise(name); }])),
  };
  for (const [name, stop] of Object.entries(leave)) await t.test(`an open approval ends when ${name}`, async t => {
    const met = {};
    const w = await createFactoryWorld(t, { async answer({ html, world }) {
      Object.assign(met, { html, before: world.factory.stoppedCallback()() });
      const done = stop({ world });
      met.after = world.factory.stoppedCallback()();
      await done;
      return 'approve';
    } });
    const { adapter } = await w.factory.get(), answer = await settle(adapter.buy(w.request));
    await Promise.allSettled(w.visits);
    assert.match(met.html, /START/);
    assert.deepEqual([met.before, met.after], [false, true], 'the callback knows it at once');
    assert.ok(answer.error ?? answer.value.outcome.class !== 'progress', JSON.stringify(answer.value));
    assert.equal(w.links.length, 1);
    assert.equal(await visit(w.links[0]).then(({ status }) => status, () => 'closed'), 'closed', 'the link is dead');
    assert.deepEqual(w.effects(), NOTHING);
    assert.deepEqual(w.reserved().filter(({ released }) => !released), [], 'nothing stays reserved for a purchase nobody approved');
  });
});
