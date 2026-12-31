// The stop of the purchase server: one callback for the whole life of a factory, its place in front of the approval page, and what a stop
// lets through at each step of a purchase. The factory, the adapter, the page, the wallet and the client are real.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, renameSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { createFactoryWorld, forget, observed, settle, visit } from '../helpers/factory-world.mjs';
import { doubles } from '../helpers/purchase-doubles.mjs';

const { createPurchaseTools } = await import('../../src/buyer-adapter.mjs');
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
    assert.deepEqual(atFailure, [false, true, true], 'the attempt was open, and its own check and the factory both say stopped as soon as it is cancelled');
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
    assert.deepEqual(atClose, [true, true], 'the own check of the attempt and the factory both say stopped as soon as it is cancelled');
    await closing;
    assert.deepEqual([factory.stoppedCallback() === stopped, stopped()], [true, true]);
    assert.deepEqual([w.links, w.effects()], [[], NOTHING]);
  });

  for (const [name, answer] of Object.entries({ ...BAD_ANSWERS, 'returns nothing': () => {} })) await t.test(`a stop check of the attempt that ${name} counts as stopped`, async t => {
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
      const { stopSignal } = observed.calls.createKeystoreWalletActions[0].args[0];
      assert.equal(stopSignal.aborted, false);
      const done = stop({ world });
      assert.equal(stopSignal.aborted, !world.factory.built() || world.disconnect.signal.aborted);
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

// ---- One state folder ----

const sources = new Map(readdirSync(new URL('../../src/', import.meta.url)).sort().map(name => [name, readFileSync(new URL('../../src/' + name, import.meta.url), 'utf8')]));
const { SEPARATE_FOLDERS } = await import('../../src/claim-mark.mjs');
// The settings loader alone reads the state folder. The first list only checks that a person named the setting before the repair command starts,
// the second names the settings that are passed on to that loader.
const NAMED_SETTINGS = "'DACS_BUYER_WALLET_MODE', 'DEMOS_WALLET_MODE', 'DEMOS_NETWORK', 'DEMOS_STATE_DIR', 'DEMOS_KEYSTORE',";
const PASSED_ON = "  'DEMOS_RECIPIENT_ALLOWLIST', 'DEMOS_CONFIRM_CHANNELS', 'DEMOS_CONFIRM_WEBHOOK_URL', 'DEMOS_CONFIRM_TTL_SEC', 'DEMOS_STATE_DIR',";
const LIMIT_TEXT_LINES = new Set([
  "  purchase_limit_invalid: \"The daily purchase limit is missing, unreadable or malformed, so no purchase can start. Set DEMOS_DAILY_CAP_DEM (in the plugin settings: Daily spend cap) to a whole amount in DEM, for example 100, and restart the server. If it is set, check that DEMOS_STATE_DIR is an absolute path and that the plugin's and the buyer's spend files can be read. This call sent nothing.\",",
  '  purchase_limit_missing: `No daily limit is set on this computer, so no purchase can start. In the plugin, demos_onboard_set_limit opens a page where you set it. With the separate buyer server, save your daily amount in the file limits.json in the state folder (DEMOS_STATE_DIR), as the buyer guide shows under "Set the daily limit". A limit approves no payment. You were not asked to approve anything. ${NOTHING}`,',
  '  purchase_limit_damaged: `The saved daily limit on this computer is damaged or cannot be read, so no purchase can start. Move the file limits.json out of the state folder (DEMOS_STATE_DIR) and set the limit again: in the plugin on the page that demos_onboard_set_limit opens, with the separate buyer server as the buyer guide shows under "Set the daily limit". You were not asked to approve anything. ${NOTHING}`,',
]);
/** Every line that takes the state folder, a stop file or the approved chain from somewhere else than its one source. */
function secondSources(files) {
  const found = [];
  for (const [name, text] of files) for (const line of text.split('\n')) {
    const isNamedSetting = (name === 'resolve-purchase.mjs' && line === `const REQUIRED_SETTINGS = [${NAMED_SETTINGS}`)
      || (name === 'purchase-settings.mjs' && line === PASSED_ON)
      || (name === 'claim-mark.mjs' && line === `export const SEPARATE_FOLDERS = '${SEPARATE_FOLDERS}';`)
      || (name === 'seller-output.mjs' && LIMIT_TEXT_LINES.has(line));
    if (/DEMOS_STATE_DIR|\.demos-mcp|\bhomedir\b/.test(line) && !isNamedSetting) found.push(`${name}: state folder`);
    if (/existsSync\(.*(KILL|STOP)|killSwitch|markerPresent|stopPolicy/.test(line) || (name !== 'guards.mjs' && /['"`/](KILL|STOP)['"`]/.test(line))) found.push(`${name}: stop file`);
    if (/['"`](0x)?[0-9a-f]{64}['"`]|dacs-demos-testnet-identity/.test(line)) found.push(`${name}: approved chain`);
  }
  return found;
}

test('an unset, empty or unsubstituted DEMOS_STATE_DIR resolves to the configured default, no other buyer file reads it, and a missing or symlinked state directory counts as stopped', async t => {
  await t.test('no buyer file has a second source for the state folder, the stop files or the approved chain', () => {
    assert.ok(sources.has('server.mjs') && sources.has('guards.mjs') && sources.has('admission.mjs'));
    assert.deepEqual(secondSources(sources), []);
    for (const [name, line, finding] of [
      ['server.mjs', "const stateDir = env.DEMOS_STATE_DIR?.trim() || join(root, 'state');", 'server.mjs: state folder'],
      ['runtime.mjs', "const stateDir = join(homedir(), '.demos-mcp');", 'runtime.mjs: state folder'],
      ['resolve-purchase.mjs', 'const stateDir = source.DEMOS_STATE_DIR;', 'resolve-purchase.mjs: state folder'],
      ['purchase-settings.mjs', 'const stateDir = env.DEMOS_STATE_DIR;', 'purchase-settings.mjs: state folder'],
      ['claim-mark.mjs', 'const stateDir = env.DEMOS_STATE_DIR;', 'claim-mark.mjs: state folder'],
      ['buyer-adapter.mjs', "if (existsSync(join(stateDir, 'KILL'))) refuse('writes_stopped');", 'buyer-adapter.mjs: stop file'],
      ['wallet-seam.mjs', "const stopCheck = () => ['KILL', 'STOP'].some(name => lstatSync(join(stateDir, name)));", 'wallet-seam.mjs: stop file'],
      ['server.mjs', 'const stopPolicy = () => killSwitchEngaged(stateDir);', 'server.mjs: stop file'],
      ['admission.mjs', `const chainIdentity = '${'a'.repeat(64)}';`, 'admission.mjs: approved chain'],
    ]) assert.deepEqual([...new Set(secondSources(new Map([...sources, [name, sources.get(name) + '\n' + line]])))], [finding], line);
  });

  for (const [name, value] of Object.entries({ unset: undefined, empty: '', unsubstituted: '${DEMOS_STATE_DIR}' })) await t.test(`the setting is ${name}`, async t => {
    const w = await createFactoryWorld(t, { usesDefaultState: true, settings: { DEMOS_STATE_DIR: value }, answer({ world }) { world.raise('STOP in the state folder'); return 'approve'; } });
    assert.equal(w.stateDir, join(w.dir, '.demos-mcp'));
    assert.equal(w.purchaseConfig.stateDir, w.stateDir);
    const { adapter } = await w.factory.get();
    assert.equal(observed.calls.createKeystoreWalletActions[0].args[0].stateDir, w.purchaseConfig.stateDir, 'the guards of the wallet get the same folder');
    assert.equal((await settle(adapter.buy(w.request))).code, 'buyer_operation_refused', 'a stop file there ends the open page');
    assert.equal((await settle(adapter.buy(w.request))).code, 'writes_stopped');
    assert.deepEqual([w.links.length, w.effects()], [1, NOTHING]);
  });

  await t.test('a state folder that is gone or became a link stops an open factory', async t => {
    const w = await createFactoryWorld(t), stopped = w.factory.stoppedCallback(), { adapter } = await w.factory.get(), moved = join(w.dir, 'moved');
    assert.equal(stopped(), false);
    renameSync(w.stateDir, moved);
    assert.equal(stopped(), true);
    symlinkSync(moved, w.stateDir);
    assert.equal(stopped(), true);
    assert.equal((await settle(adapter.buy(w.request))).code, 'writes_stopped');
    assert.deepEqual([w.links, w.effects()], [[], NOTHING]);
  });
});

// ---- A stop at each step ----

const STOP = 'STOP in the state folder', KEYS = 'KILL beside the keystore', KILL = 'KILL in the state folder';
const seen = (event, wanted, stop) => (found, count, world) => { if (found === event && count === wanted) stop(world); };
/** When the stop comes, and what is left of the purchase: the code, the pages shown, what left the wallet, and the last states of the order in the client's journal. */
const MOMENTS = {
  'before the first approval': { when: 'early', left: { code: 'writes_stopped', links: 0, effects: {} } },
  'after yes on the first page': { when: stop => ({ onAnswer: (_given, number, world) => { if (number === 1) stop(world); } }), left: { code: 'writes_stopped', links: 1, effects: {} } },
  'during the first signature for the seller': { when: stop => ({ onSigned: seen('message', 1, stop) }), left: { code: 'wallet_signature_refused', links: 1, effects: { messages: 1 }, order: [] } },
  'after yes on the order page': { when: stop => ({ onAnswer: (_given, number, world) => { if (number === 2) stop(world); } }), left: { code: 'writes_stopped', links: 2, effects: { messages: 4, requests: 9 }, order: [] } },
  // The client also signs the header of its request to the node, and then the stop keeps that request back.
  'during the signature of the order': { when: stop => ({ onSigned: seen('transaction', 1, stop) }), left: { code: 'buyer_operation_refused', pending: true, links: 2, effects: { messages: 7, transactions: 1, requests: 11 }, order: [] } },
  'between the check of the order by the node and its send': { when: stop => ({ onNode: (event, world) => { if (event === 'confirmTx') stop(world); } }),
    left: { code: 'purchase_in_progress', links: 2, effects: { messages: 8, transactions: 1, confirms: 1, requests: 11 }, order: ['confirm-started', 'confirm-acknowledged', 'signed', 'dispatch-started', 'dispatch-withheld'] } },
  'right after the send of the order': { when: stop => ({ onNode: (event, world) => { if (event === 'broadcastTx') stop(world); } }),
    left: { code: 'writes_stopped', links: 2, effects: { messages: 8, transactions: 1, confirms: 1, broadcasts: 1, requests: 11 }, order: ['confirm-started', 'confirm-acknowledged', 'signed', 'dispatch-started', 'dispatch-acknowledged'] } },
};
/** The states of the order in the client's journal, from its check by the node on. */
const orderStates = records => { const states = records.map(({ state }) => state), from = states.indexOf('confirm-started'); return from < 0 ? [] : states.slice(from); };
/** Run one purchase into a stop at `moment`, and compare what it left. */
async function runIntoStop(t, moment, marker) {
  const { when, left } = MOMENTS[moment], w = await createFactoryWorld(t, when === 'early' ? {} : when(world => world.raise(marker)));
  const { adapter, readers } = await w.factory.get();
  if (when === 'early') w.raise(marker);
  const answer = await settle(adapter.buy(w.request)), view = answer.value;
  await Promise.allSettled(w.visits);
  const effects = { ...NOTHING, ...left.effects };
  assert.deepEqual([answer.code ?? view.outcome.code, w.links.length, w.effects()], [left.code, left.links, effects], moment);
  if (left.pending) {
    const saved = readers.operation(view.purchaseId);
    assert.deepEqual([view.status, view.outcome.class, saved.status, saved.state.protocol.walletAnchorClaimed], ['agreement_pending', 'unknown', 'agreement_pending', true]);
  }
  const purchaseId = view?.purchaseId ?? null, kept = w.reserved().filter(({ released }) => !released).map(({ stage }) => stage).sort();
  assert.deepEqual(kept, purchaseId ? ['anchor', 'payment'] : [], 'what is reserved stays reserved, and nothing is reserved before the wallet opens');
  return { w, adapter, readers, purchaseId, effects, left };
}

test('STOP and the keystore directory marker stop approvals and writes', async t => {
  for (const marker of [STOP, KEYS]) for (const moment of ['before the first approval', 'after yes on the first page', 'during the first signature for the seller'])
    await t.test(`${marker}, ${moment}`, async t => { await runIntoStop(t, moment, marker); });
});

test('a stop before approval, signing, broadcast or recovery blocks the next effect', async t => {
  let turn = 0;
  for (const moment of Object.keys(MOMENTS)) await t.test(moment, async t => {
    // Each of the three stop files gets its turn.
    const { w, adapter, purchaseId, effects, left } = await runIntoStop(t, moment, [KILL, STOP, KEYS][turn++ % 3]);
    // The stop is still there: another call reads at most, and asks nobody.
    const reserved = w.reserved();
    const repeat = await settle(adapter.buy(w.request));
    assert.ok(repeat.code === 'writes_stopped' || (purchaseId && repeat.value?.purchaseId === purchaseId), JSON.stringify(repeat));
    if (purchaseId) assert.equal((await settle(adapter.resume({ purchaseId }))).code, 'writes_stopped');
    assert.deepEqual([w.links.length, w.effects()], [left.links, effects]);
    await w.factory.close();
    if (left.pending) {
      assert.deepEqual(w.reserved(), reserved);
      assert.deepEqual((await w.records()).filter(row => row.kind === 'create'), []);
    }
    if (left.order) assert.deepEqual(orderStates(await w.records()), left.order, 'what was signed and sent stays on record');
  });
});

test('removing a marker never resumes a suspension without a new authorized request', async t => {
  const { w, adapter, readers, purchaseId, effects, left } = await runIntoStop(t, 'right after the send of the order', STOP);
  const suspensions = from => from.history(purchaseId).filter(({ type }) => type === 'seller_suspended').map(({ seq, at }) => [seq, at]), first = suspensions(readers);
  assert.equal(first.length, 1, 'the request to the seller that met the stop is recorded as one suspension');
  const unchanged = async (from, when, isStopped = false) => {
    const isSuspended = ({ code, value }) => assert.deepEqual([code, value?.purchaseId, value?.status, value?.outcome.class, value?.outcome.code], [null, purchaseId, 'agreement_pending', 'suspended', 'writes_stopped'], when);
    isSuspended(await settle(from.adapter.status(purchaseId)));
    const repeat = await settle(from.adapter.buy(w.request));
    if (isStopped) assert.equal(repeat.code, 'writes_stopped'); else isSuspended(repeat);
    isSuspended(await settle(from.adapter.status(purchaseId)));
    for (let asked = 0; asked < 2; asked++) {
      const resumed = await settle(from.adapter.resume({ purchaseId }));
      if (isStopped) assert.equal(resumed.code, 'writes_stopped', when); else isSuspended(resumed);
    }
    assert.deepEqual([w.links.length, w.effects(), suspensions(from.readers)], [left.links, effects, first], when);
  };
  await unchanged({ adapter, readers }, 'while the stop is there', true);
  w.clear(STOP);
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.deepEqual([w.links.length, w.effects()], [left.links, effects], 'nothing starts by itself');
  await unchanged({ adapter, readers }, 'in the same process');
  await w.factory.close();
  const restarted = await w.openFactory().factory.get();
  assert.deepEqual([w.links.length, w.effects()], [left.links, effects], 'a restart starts nothing');
  await unchanged(restarted, 'after a restart');
  w.raise(KEYS);
  w.clear(KEYS);
  await unchanged(restarted, 'after another stop came and went');
});

test('an observed stop during signing holds the result and an unseen pulse creates no suspension', async t => {
  await t.test('a stop that ended before any check saw it changes nothing', async t => {
    /** What one whole purchase leaves. Each has a test of its own, so that the hooks of its world end with it. */
    const bought = async (name, options) => {
      let left;
      await t.test(name, async t => {
        const w = await createFactoryWorld(t, options), { adapter, readers } = await w.factory.get(), { code, value } = await settle(adapter.buy(w.request));
        await Promise.allSettled(w.visits);
        left = { code, status: value?.status, stage: value?.stage, outcome: value?.outcome, effects: w.effects(), history: readers.history(value.purchaseId).map(({ type }) => type) };
      });
      return left;
    };
    let pulses = 0;
    const pulsed = await bought('with a stop that ended during each signature', { onSigned(_kind, _count, world) { pulses++; world.raise(STOP); world.clear(STOP); } }), plain = await bought('without a stop');
    assert.deepEqual(pulsed, plain, 'the purchase is the same as one without a stop');
    assert.ok(pulses > 0);
    assert.deepEqual([pulsed.code, pulsed.status], [null, 'settled_verified']);
    assert.deepEqual(pulsed.effects, { messages: 13, transactions: 2, confirms: 2, broadcasts: 2, requests: 13 }, 'the order record and the payment, once each');
    assert.deepEqual(pulsed.history.filter(type => type.includes('suspend')), []);
  });
  await t.test('a signature that a seen stop meets stays with the wallet, also after a restart', async t => {
    const { w, effects, left } = await runIntoStop(t, 'during the first signature for the seller', STOP);
    const held = async () => (await w.records()).map(({ state, cause, artifactHash }) => [state, cause?.code, artifactHash]);
    await w.factory.close();
    const before = await held();
    assert.deepEqual(before.map(([state, code]) => [state, code]), [['signed', undefined], ['signed-held', 'writes_stopped']]);
    w.clear(STOP);
    const { factory } = w.openFactory();
    await factory.get();
    await factory.close();
    assert.deepEqual([await held(), w.links.length, w.effects()], [before, left.links, effects]);
  });
});

test('queued work stays suspended through the composed server', async t => {
  const w = await createFactoryWorld(t, { onNode(event, world) { if (event === 'broadcastTx') world.raise(STOP); } });
  const read = result => JSON.parse(result.content[0].text), call = await w.serverTools();
  const first = read(await call('dacs_buy', w.request)), effects = { messages: 8, transactions: 1, confirms: 1, broadcasts: 1, requests: 11 };
  await Promise.allSettled(w.visits);
  assert.deepEqual([first.outcome.class, first.outcome.code, w.links.length, w.effects()], ['suspended', 'writes_stopped', 2, effects], JSON.stringify(first));
  const { purchaseId } = first, suspended = ['agreement_pending', 'suspended', 'writes_stopped'];
  const view = async args => { const { status, outcome, code } = read(await call(...args)); return code ?? [status, outcome.class, outcome.code]; };
  const status = ['dacs_purchase_status', { purchaseId }], again = ['dacs_buy', w.request];
  for (const isStopped of [true, false]) {
    if (!isStopped) { w.clear(STOP); await new Promise(resolve => setTimeout(resolve, 100)); }
    for (const args of [status, again, status]) assert.deepEqual(await view(args), isStopped && args === again ? 'writes_stopped' : suspended, `${args[0]}, ${isStopped}`);
    assert.deepEqual(await view(['dacs_buy', { purchaseId }]), isStopped ? 'writes_stopped' : suspended, 'continuing it by its ID ends no suspension');
    assert.deepEqual([w.links.length, w.effects()], [2, effects]);
  }
});

test('malformed, thrown, rejected and late stop checks fail closed at their respective boundaries', async t => {
  for (const [name, answer] of Object.entries(BAD_ANSWERS)) {
    await t.test(`the purchase service meets a check that ${name}`, async t => {
      const answers = [], thrown = Error('the check failed'), met = [], bad = name === 'throws' ? () => { throw thrown; } : answer, { change } = doubles;
      const code = name === 'throws' ? 'stop_check_failed' : 'stop_check_invalid';
      watchWallets(answers);
      t.after(() => { doubles.change = change; });
      doubles.change = (factory, made) => factory !== 'createPurchaseService' ? made : { ...made, prepare(input) {
        answers[0] = bad;
        const result = made.prepare(input);
        result.catch(error => { met.push(error); answers.length = 0; });
        return result;
      } };
      const w = await createFactoryWorld(t, { answer: () => 'deny' }), { adapter } = await w.factory.get(), tools = createPurchaseTools(adapter, () => {});
      let result;
      assert.deepEqual(await unhandledIn(async () => { result = await tools.buy(w.request); }), []);
      assert.deepEqual([met.length, met[0]?.code, met[0]?.cause], [1, code, name === 'throws' ? thrown : undefined], 'the client refuses at once and by itself');
      assert.deepEqual(result, { result: { code }, isError: true });
      assert.deepEqual([w.links.length, w.effects(), w.reserved()], [0, NOTHING, []]);
      doubles.change = change;
    });
    await t.test(`an open page meets a check that ${name}`, async t => {
      const answers = [], met = {};
      watchWallets(answers);
      const w = await createFactoryWorld(t, { answer({ world }) { answers[0] = answer; met.stopped = world.factory.stoppedCallback()(); return 'approve'; } }), { adapter } = await w.factory.get();
      assert.deepEqual(await unhandledIn(async () => { met.answer = await settle(adapter.buy(w.request)); }), []);
      await Promise.allSettled(w.visits);
      assert.deepEqual([met.stopped, met.answer.code], [true, 'buyer_operation_refused']);
      assert.deepEqual([w.links.length, w.effects(), w.reserved()], [1, NOTHING, []]);
    });
  }
  await t.test('a sound check lets the same request reach its page', async t => {
    watchWallets();
    const w = await createFactoryWorld(t, { answer: () => 'deny' }), { adapter } = await w.factory.get();
    assert.equal((await settle(adapter.buy(w.request))).value?.outcome.code, 'approval_declined');
    assert.deepEqual([w.links.length, w.effects()], [1, NOTHING]);
  });
});
