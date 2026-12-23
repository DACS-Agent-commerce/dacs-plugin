// How a purchase composition ends: the order of its parts, the wait for running passes, its approval links and what is reported.
// The page and the wallet journal are the real ones. Nothing signs or sends.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {setImmediate as turn, setTimeout as sleep} from 'node:timers/promises';
import {canonicalize} from '@kynesyslabs/dacs-client';
import {openDurableWalletJournal} from '@kynesyslabs/dacs-client/wallet/durable-journal';
import {createCloser, PURCHASE_CLOSE_DRAIN_MS, PURCHASE_CLOSE_PART_MS, trackPageApprovals} from '../../src/composition-close.mjs';
import {createPurchaseJournal} from '../../src/journal.mjs';
import {consumeApprovedSelection, createPageApproval} from '../../src/page.mjs';

const refusal = (code, more) => ({code, message: code, ...more}), CLOSED = refusal('purchase_composition_closed');
const invalid = field => refusal('purchase_composition_invalid', {details: {field}});
const incomplete = failed => refusal('purchase_close_incomplete', {details: {failed}});
const drainTimedOut = error => assert.deepEqual([error.code, error.message, error.details, error.cause?.code, error.cause?.message],
  ['purchase_close_incomplete', 'purchase_close_incomplete', {failed: ['drain']}, 'purchase_close_timeout', 'purchase_close_timeout']) ?? true;
// Registered in this order on purpose: it is neither the order of close() nor its reverse.
const MIXED = ['store', 'guard', 'durableJournal', 'enrollments', 'transportOwner', 'purchaseJournal', 'page', 'listingSource'];
const IN_ORDER = ['guard', 'page', 'transportOwner', 'step', 'listingSource', 'enrollments', 'durableJournal', 'purchaseJournal', 'store'];

/**
 * A closer whose timer the test settles by hand. `order` gets the name of each part as it closes, and `fail` makes one refuse. `exits` counts
 * how often the program would have been ended.
 */
function setup({names = MIXED, fail = {}, closes = {}, ...more} = {}) {
  const order = [], timers = [], exits = [];
  const delay = (ms, signal) => new Promise((resolve, reject) => {
    timers.push({ms, signal, end: resolve, fail: reject});
    signal.addEventListener('abort', () => reject(signal.reason));
  });
  const closer = createCloser({delay, exit: code => exits.push(code), ...more});
  for (const name of names) closer.own(name, async () => {
    order.push(name);
    if (fail[name]?.length) throw fail[name].shift();
    await closes[name]?.();
  });
  const step = {async close() { order.push('step'); if (fail.step?.length) throw fail.step.shift(); }};
  async function waiting() {
    const until = performance.now() + 5_000;
    while (!timers.length && performance.now() < until) await turn();
    assert.equal(timers.length, 1, 'the wait for the running passes has one limit');
    return timers[0];
  }
  return {closer, order, timers, exits, step, waiting};
}
/** A page double that hands out one handle. `calls` counts what was done to it. */
function pageDouble(change = {}) {
  const calls = {prepare: 0, activate: 0, cancel: 0}, answer = Promise.withResolvers();
  const handle = {url: 'http://127.0.0.1:1/a/fixture', activate() { calls.activate++; }, cancel() { calls.cancel++; }, decision: answer.promise, ...change};
  return {calls, handle, answer, page: {async prepare() { calls.prepare++; return handle; }}};
}
const soon = () => Date.now() + 60_000;

test('close cancels pending approvals synchronously, drains steps for the pass window and closes the journals and SQLite last', async t => {
  assert.equal(PURCHASE_CLOSE_DRAIN_MS, 10_000);
  const dir = mkdtempSync(join(tmpdir(), 'composition-close-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const path = join(dir, 'wallet.sqlite'), journal = openDurableWalletJournal({path, mode: 'create'}), rawPage = createPageApproval();
  t.after(() => rawPage.close());
  // A send whose result nobody knows yet.
  const unknown = {stage: 'broadcast-unknown', hash: 'a'.repeat(64), nonce: 7};
  await journal.put('lane', unknown);
  const aborted = Promise.withResolvers();
  const {closer, order, step, waiting} = setup({closes: {page: rawPage.close, durableJournal: () => journal.close(), transportOwner: () => aborted.resolve()}});
  const page = trackPageApprovals(rawPage, closer), handle = await page.prepare({card: {}, expiresAt: soon()}), untouched = await page.prepare({card: {}, expiresAt: soon()});
  handle.activate();
  assert.throws(() => handle.activate(), {message: 'approval_already_active'}, 'the link is live');
  closer.trackStep(step);
  // This pass never ends by itself. Only the end of the transport wakes its work.
  const leave = closer.enterPass(), stalled = aborted.promise.then(() => order.push('pass'));
  assert.equal(closer.closing(), false);

  const ending = closer.close();
  // Nothing has been awaited yet.
  assert.equal(closer.closing(), true);
  for (const link of [handle, untouched]) assert.throws(() => link.activate(), {message: 'approval_cancelled'});
  assert.deepEqual(order, ['guard']);
  for (const start of [() => closer.enterPass(), () => closer.trackStep({close() {}}), () => closer.own('late', () => {})]) assert.throws(start, CLOSED);
  for (const link of [handle, untouched]) await assert.rejects(link.decision, {message: 'approval_cancelled'});
  await assert.rejects(page.prepare({card: {}, expiresAt: soon()}), CLOSED);

  const timer = await waiting();
  assert.deepEqual([timer.ms, timer.signal.aborted, order], [PURCHASE_CLOSE_DRAIN_MS, false, ['guard', 'page']]);
  await assert.rejects(fetch(handle.url), 'the page is no longer served');
  timer.end();
  await assert.rejects(ending, drainTimedOut);
  await stalled;
  assert.deepEqual(order.filter(name => name !== 'pass'), IN_ORDER);
  assert.ok(order.indexOf('pass') < order.indexOf('durableJournal'), 'the stalled pass was woken before the journals closed');
  leave();
  leave();

  const reopened = openDurableWalletJournal({path, mode: 'open', expectedJournalId: journal.journalId});
  assert.deepEqual(await reopened.entries(), [['lane', unknown]], 'closing decides nothing about an unknown send');
  reopened.close();
});

test('the drain waits for every running pass, ends with the last one and starts no timer without one', async () => {
  const held = setup(), first = held.closer.enterPass(), second = held.closer.enterPass();
  let ended = false;
  const ending = held.closer.close().then(() => { ended = true; }), timer = await held.waiting();
  first();
  first();
  for (let round = 0; round < 5; round++) await turn();
  assert.deepEqual([ended, timer.signal.aborted, held.order], [false, false, ['guard', 'page']], 'leaving twice does not end another pass');
  second();
  await ending;
  assert.equal(timer.signal.aborted, true);
  assert.deepEqual(held.order, IN_ORDER.filter(name => name !== 'step'));

  const idle = setup();
  idle.closer.enterPass()();
  await idle.closer.close();
  assert.deepEqual(idle.timers, []);

  // A timer that breaks ends the wait, and the caller hears of it.
  const broken = setup(), failure = Error('timer');
  broken.closer.enterPass();
  const reported = assert.rejects(broken.closer.close(), {...incomplete(['drain']), cause: failure});
  (await broken.waiting()).fail(failure);
  await reported;
  assert.deepEqual(broken.order, IN_ORDER.filter(name => name !== 'step'));

  // The timer that ships is stopped by the last pass, or this row would take ten seconds.
  const real = createCloser({exit: () => assert.fail('unexpected exit')}), leave = real.enterPass(), started = performance.now(), done = real.close();
  setImmediate(leave);
  await done;
  assert.ok(performance.now() - started < PURCHASE_CLOSE_DRAIN_MS / 2);
  assert.throws(() => createCloser({delay: 10, exit() {}}), invalid('delay'));
});

test('a repeated close returns the same promise and runs the close once', async () => {
  const {closer, order, step} = setup(), {page, calls} = pageDouble();
  let inner;
  closer.trackStep(step);
  // A cancel that closes again must not start a second close either.
  await trackPageApprovals({prepare: async input => ({...await page.prepare(input), cancel() { calls.cancel++; inner = closer.close(); }})}, closer).prepare({});
  const ending = closer.close();
  assert.equal(closer.close(), ending);
  assert.equal(inner, ending);
  await ending;
  assert.equal(closer.close(), ending);
  assert.deepEqual([calls.cancel, order], [1, IN_ORDER]);
  // A construction error that comes after the close does not close anything again.
  const late = Error('late');
  await assert.rejects(closer.unwind(late), error => error === late);
  assert.deepEqual([calls.cancel, order], [1, IN_ORDER]);
});

test('the closer closes every earlier resource in reverse order after a failed construction and keeps the original error', async () => {
  const plain = setup(), original = Error('construction');
  await assert.rejects(plain.closer.unwind(original), error => error === original);
  assert.deepEqual(plain.order, MIXED.toReversed());
  await plain.closer.close();
  assert.deepEqual(plain.order, MIXED.toReversed());

  const failure = Error('enrollments'), broken = setup({fail: {enrollments: [failure], step: [Error('step')]}}), {page, calls} = pageDouble();
  await trackPageApprovals(page, broken.closer).prepare({});
  broken.closer.trackStep(broken.step);
  const unwinding = assert.rejects(broken.closer.unwind(original), error => error === original && error.cause === undefined);
  assert.deepEqual([calls.cancel, broken.closer.closing()], [1, true]);
  await unwinding;
  assert.deepEqual(broken.order, ['step', ...MIXED.toReversed()]);
  // What stayed open is not lost: close() still says so.
  await assert.rejects(broken.closer.close(), incomplete(['step', 'enrollments']));
});

test('a journal that fails to close once is closed on the second try, and one that fails twice is reported after every later part closed', async () => {
  for (const name of ['durableJournal', 'purchaseJournal']) {
    const again = [...IN_ORDER.filter(each => each !== 'step')], failures = [Error('first'), Error('second')];
    again.splice(again.indexOf(name), 0, name);
    const once = setup({fail: {[name]: failures.slice(0, 1)}});
    await once.closer.close();
    assert.deepEqual(once.order, again);

    const twice = setup({fail: {[name]: failures.slice()}});
    await assert.rejects(twice.closer.close(), {...incomplete([name]), cause: failures[1]});
    assert.deepEqual(twice.order, again);
  }
  // Only a journal is tried again. Every part is still closed, and no failure is lost.
  const failures = {guard: Error('guard'), transportOwner: Error('transport'), step: Error('step'), store: Error('store')};
  const many = setup({fail: Object.fromEntries(Object.entries(failures).map(([name, error]) => [name, [error]]))});
  many.closer.trackStep(many.step);
  await assert.rejects(many.closer.close(), error => {
    assert.deepEqual([error.code, error.details], ['purchase_close_incomplete', {failed: Object.keys(failures)}]);
    assert.ok(error.cause instanceof AggregateError);
    return assert.deepEqual(error.cause.errors, Object.values(failures)) ?? true;
  });
  assert.deepEqual(many.order, IN_ORDER);
});

const TIMEOUT = refusal('purchase_close_timeout');
/** Each limit of one part passes in the next turn, long after a close that has nothing to wait for. `limits` gets the length of each. */
function shortLimits(onTick) {
  const limits = [], signals = [];
  return {limits, signals, partDelay: async (ms, signal) => { limits.push(ms); signals.push(signal); await turn(); onTick?.(); }};
}

test('a part or a step that does not finish closing is reported after its limit, and every later part is closed', async () => {
  assert.equal(PURCHASE_CLOSE_PART_MS, 5_000);
  assert.throws(() => createCloser(), invalid('exit'));
  assert.throws(() => createCloser({partDelay: 10, exit() {}}), invalid('partDelay'));
  assert.throws(() => createCloser({exit: 10}), invalid('exit'));
  let stepsStarted = 0, stepsAtFirstLimit = 0;
  const {limits, signals, partDelay} = shortLimits(() => { if (stepsStarted && !stepsAtFirstLimit) stepsAtFirstLimit = stepsStarted; });
  const hang = () => new Promise(() => {}), late = Promise.withResolvers();
  const {closer, order, exits} = setup({partDelay, closes: {page: hang, enrollments: () => late.promise}});
  // Two steps that never end share one limit's time, so they do not add up.
  for (let n = 0; n < 2; n++) closer.trackStep({close() { stepsStarted++; order.push('step'); return hang(); }});
  await assert.rejects(closer.close(), error => {
    assert.deepEqual([error.code, error.details], ['purchase_close_incomplete', {failed: ['page', 'step', 'step', 'enrollments']}]);
    return assert.deepEqual(error.cause.errors.map(({code, message}) => ({code, message})), Array(4).fill(TIMEOUT)) ?? true;
  });
  assert.deepEqual(order, IN_ORDER.toSpliced(IN_ORDER.indexOf('step'), 0, 'step'));
  assert.deepEqual(limits, Array(7).fill(PURCHASE_CLOSE_PART_MS), 'five parts and two steps have a limit, the journals and the store have none');
  assert.deepEqual(signals.map(signal => signal.aborted), Array(7).fill(true), 'every part and step timer is aborted');
  assert.equal(stepsAtFirstLimit, 2, 'the second step starts before the first limit ends');

  // A close that fails after its limit is not an unhandled rejection. One that ends late does not end the program either.
  late.reject(Error('late'));
  const slow = Promise.withResolvers(), other = setup({...shortLimits(), closes: {page: () => slow.promise}});
  await assert.rejects(other.closer.close(), incomplete(['page']));
  slow.resolve();
  const lateFail = Promise.withResolvers(), soloRejected = setup({...shortLimits(), closes: {page: () => lateFail.promise}});
  await assert.rejects(soloRejected.closer.close(), incomplete(['page']));
  lateFail.reject(Error('late-solo'));
  const failed = setup({...shortLimits(), closes: {listingSource: hang}}), original = Error('construction');
  await assert.rejects(failed.closer.unwind(original), error => error === original);
  assert.deepEqual(failed.order, MIXED.toReversed());
  // A pass that is still running when the drain limit ends fails the drain and ends with the program too.
  const held = setup(shortLimits());
  held.closer.enterPass();
  const ending = held.closer.close();
  (await held.waiting()).end();
  await assert.rejects(ending, drainTimedOut);
  const until = performance.now() + 5_000;
  while (!held.exits.length && performance.now() < until) await sleep(20);
  assert.deepEqual([exits, failed.exits, held.exits, other.exits, soloRejected.exits], [[1], [], [1], [], []],
    'only a close with something still stuck ends the program, never unwind, and never with code 0');

  // An existing non-zero exitCode is kept when the closer ends the program.
  // The text '0', which Node takes for a clean end, is no such code.
  const prior = process.exitCode;
  try {
    for (const [set, ended] of [[2, 2], ['0', 1]]) {
      process.exitCode = set;
      const preset = setup({...shortLimits(), closes: {page: hang}});
      await assert.rejects(preset.closer.close(), incomplete(['page']));
      const waitPreset = performance.now() + 5_000;
      while (!preset.exits.length && performance.now() < waitPreset) await sleep(20);
      assert.deepEqual(preset.exits, [ended]);
    }
  } finally { process.exitCode = prior; }
});

/**
 * The end of a program with a real keystore, wallet lock, wallet journal and store. An open connection keeps it running until it is ended.
 * `quiet` has none, so that only the closer's own timer keeps it from ending too early.
 */
const PROGRAM = `
  import {existsSync, writeSync} from 'node:fs';
  import {once} from 'node:events';
  import {connect, createServer} from 'node:net';
  import {setTimeout as sleep} from 'node:timers/promises';
  const [, dir, stuck, ...modules] = process.argv, keystorePath = dir + '/keystore', lock = keystorePath + '.purchase-lock', order = [];
  const [{createCloser}, {createPurchaseJournal}, {openStore}, {openDurableWalletJournal}] = await Promise.all(modules.map(each => import(each)));
  const journal = createPurchaseJournal({keystorePath});
  await journal.open();
  const store = await openStore(journal, keystorePath), wallet = openDurableWalletJournal({path: dir + '/wallet.sqlite', mode: 'create'});
  const server = createServer(() => {});
  if (stuck !== 'quiet' && stuck !== 'clean') {
    const accepted = once(server, 'connection');
    await once(server.listen(0, '127.0.0.1'), 'listening');
    connect(server.address().port, '127.0.0.1');
    await accepted;
  }
  // Only the wait for the passes is shortened. The limit of a part and the end of the program are the ones that ship.
  const closer = createCloser({delay: (ms, signal) => sleep(ms / 50, undefined, {signal}), exit: code => process.exit(code)}), noop = () => {};
  const pages = {part: () => new Promise(resolve => server.close(resolve)), quiet: () => new Promise(() => {}), step: noop, clean: noop};
  const closes = {guard: noop, page: pages[stuck], transportOwner: noop, listingSource: noop,
    durableJournal: () => wallet.close(), purchaseJournal: noop, store: () => store.close()};
  for (const [name, close] of Object.entries(closes)) closer.own(name, () => { order.push(name); return close(); });
  if (stuck === 'step') await new Promise(entered => {
    // A send without an answer, under the wallet lock and the lane of the wallet journal.
    const work = journal.withLock(() => wallet.withWalletLock('lane', () => { entered(); return new Promise(() => {}); }));
    closer.enterPass();
    closer.trackStep({close() { order.push('step'); return work; }});
  });
  const isWalletClosed = () => { try { wallet.inspectLocks(); return false; } catch (error) { return error.code === 'journal-closed'; } };
  const started = performance.now();
  let report;
  process.on('exit', () => writeSync(1, JSON.stringify({...report, order, isStoreOpen: store.db.isOpen, isWalletClosed: isWalletClosed(), isLocked: existsSync(lock),
    took: performance.now() - started})));
  closer.close().then(() => { report = {code: null, closedAfter: performance.now() - started}; }, ({code, details, cause}) => {
    report = {code, failed: details.failed, causes: (cause.errors ?? [cause]).map(error => error.code), closedAfter: performance.now() - started};
  });`;
/** Runs that program until it ends. One that does not end by itself is killed, and the signal says so. */
async function programEnd(t, stuck) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'program-end-')));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  writeFileSync(join(dir, 'keystore'), '{}');
  const modules = [...['../../src/composition-close.mjs', '../../src/journal.mjs', './store-fixture.mjs'].map(name => new URL(name, import.meta.url).href),
    import.meta.resolve('@kynesyslabs/dacs-client/wallet/durable-journal')];
  const child = spawn(process.execPath, ['--input-type=module', '--eval', PROGRAM, dir, stuck, ...modules], {stdio: ['ignore', 'pipe', 'inherit'], timeout: 20_000, killSignal: 'SIGKILL'});
  let out = '';
  child.stdout.setEncoding('utf8').on('data', text => { out += text; });
  const expectedExit = stuck === 'quiet' || stuck === 'clean' ? 0 : 1;
  assert.deepEqual(await once(child, 'close'), [expectedExit, null], `${stuck}: the program ends by itself`);
  return {dir, pid: child.pid, ...JSON.parse(out)};
}

test('a program whose part or step never ends still closes its records and ends by itself, and a lock of unfinished work stays', async t => {
  const [part, quiet, step, clean] = await Promise.all(['part', 'quiet', 'step', 'clean'].map(stuck => programEnd(t, stuck)));
  for (const {closedAfter, took} of [part, quiet, step]) {
    assert.ok(closedAfter >= PURCHASE_CLOSE_PART_MS - 50 && closedAfter < PURCHASE_CLOSE_PART_MS + 3_000, `closed after ${closedAfter} ms`);
    assert.ok(took < closedAfter + 4_000, `ended after ${took} ms`);
  }
  // What is stuck gets its whole second to save a result.
  for (const {closedAfter, took} of [part, step]) assert.ok(took >= closedAfter + 900, `ended ${took - closedAfter} ms after the close`);
  assert.ok(quiet.took < quiet.closedAfter + 500, `quiet ended after ${quiet.took} ms`);
  assert.ok(clean.took < clean.closedAfter + 500, `clean ended after ${clean.took} ms`);
  assert.deepEqual([clean.code, clean.order, clean.isStoreOpen, clean.isWalletClosed, clean.isLocked],
    [null, IN_ORDER.filter(name => name !== 'step' && name !== 'enrollments'), false, true, false]);
  for (const {code, failed, causes, order, isStoreOpen, isWalletClosed, isLocked} of [part, quiet]) {
    assert.deepEqual([code, failed, causes], ['purchase_close_incomplete', ['page'], ['purchase_close_timeout']]);
    assert.deepEqual([order, isStoreOpen, isWalletClosed, isLocked], [IN_ORDER.filter(name => name !== 'step' && name !== 'enrollments'), false, true, false]);
  }

  // The wallet journal does not close under a lane that is in use. The store does, and nothing gives the lock back.
  assert.deepEqual([step.code, step.failed, step.causes], ['purchase_close_incomplete', ['drain', 'step', 'durableJournal'], ['purchase_close_timeout', 'purchase_close_timeout', 'journal-busy']]);
  assert.deepEqual([step.isStoreOpen, step.isWalletClosed, step.isLocked], [false, false, true]);
  const keystorePath = join(step.dir, 'keystore'), lock = keystorePath + '.purchase-lock';
  assert.deepEqual(JSON.parse(readFileSync(lock, 'utf8')), {pid: step.pid});
  await assert.rejects(createPurchaseJournal({keystorePath}).open(), {code: 'journal_locked'});
  const wallet = openDurableWalletJournal({path: join(step.dir, 'wallet.sqlite'), mode: 'open'});
  t.after(() => wallet.close());
  assert.deepEqual(wallet.inspectLocks().map(({key, pid}) => [key, pid]), [['lane', step.pid]]);
});

test('a part needs a new name and a close function, and a step is registered once until its release', async () => {
  const {closer, order} = setup({names: ['guard']}), close = () => {};
  for (const [name, closeFn, field] of [['', close, 'name'], [undefined, close, 'name'], [7, close, 'name'], ['guard', close, 'name'], ['source', undefined, 'closeFn'], ['source', 'close', 'closeFn']])
    assert.throws(() => closer.own(name, closeFn), invalid(field), String(name));
  closer.own('source', () => { order.push('source'); });
  assert.throws(() => closer.own('source', close), invalid('name'));
  for (const step of [undefined, null, {}, {close: true}]) assert.throws(() => closer.trackStep(step), invalid('handle'));
  const step = {close() { order.push('step'); }}, release = closer.trackStep(step);
  assert.throws(() => closer.trackStep(step), invalid('handle'));
  release();
  const again = closer.trackStep(step);
  release();
  again();
  await closer.close();
  assert.deepEqual(order, ['guard', 'source'], 'a released step is closed by its owner, not again here');

  // An early release that is called again does not drop a later registration of the same step.
  const other = setup({names: []}), early = other.closer.trackStep(other.step);
  early();
  other.closer.trackStep(other.step);
  early();
  await other.closer.close();
  assert.deepEqual(other.order, ['step']);
});

test('a page handle without activate, cancel or a decision promise, or with an async cancel, is refused before it is registered', async () => {
  const cases = {'no activate': [{activate: undefined}, 'activate', 1], 'no cancel': [{cancel: undefined}, 'cancel', 0], 'no decision': [{decision: undefined}, 'decision', 1],
    'a thenable that is no promise': [{decision: {then() {}}}, 'decision', 1]};
  for (const [name, [change, field, cancels]] of Object.entries(cases)) {
    const {closer} = setup(), {page, calls} = pageDouble(change);
    await assert.rejects(trackPageApprovals(page, closer).prepare({}), invalid(field), name);
    assert.deepEqual(calls, {prepare: 1, activate: 0, cancel: cancels}, name);
    await closer.close();
    assert.deepEqual(calls, {prepare: 1, activate: 0, cancel: cancels}, `${name}: nothing was registered`);
  }
  const slow = setup(), asked = [], {page: slowPage} = pageDouble({async cancel() { asked.push('cancel'); throw Error('late refusal'); }});
  await assert.rejects(trackPageApprovals(slowPage, slow.closer).prepare({}), invalid('cancel'));
  await slow.closer.close();
  assert.deepEqual(asked, ['cancel']);

  // Only the call shows that a plain function answers later. The close does not wait for it and says that it is incomplete.
  const thenable = setup(), {page: odd} = pageDouble({cancel: () => Promise.reject(Error('late refusal'))});
  await trackPageApprovals(odd, thenable.closer).prepare({});
  await assert.rejects(thenable.closer.close(), incomplete(['approval']));
  assert.deepEqual(thenable.order, IN_ORDER.filter(name => name !== 'step'));
  const thrown = setup(), failure = Error('cancel'), {page: throwing} = pageDouble({cancel() { throw failure; }});
  await trackPageApprovals(throwing, thrown.closer).prepare({});
  await assert.rejects(thrown.closer.close(), {...incomplete(['approval']), cause: failure});

  const {closer} = setup(), {page} = pageDouble();
  for (const other of [undefined, {}, {...closer}]) assert.throws(() => trackPageApprovals(page, other), invalid('closer'));
  for (const other of [undefined, {}, {prepare: true}]) assert.throws(() => trackPageApprovals(other, closer), invalid('page'));
  await closer.close();
});

test('once the close has begun, the page is not asked for a link any more', async () => {
  const {closer} = setup(), asked = [], page = {async prepare() { asked.push('prepare'); }, async prepareReapproval() { asked.push('prepareReapproval'); }};
  const tracked = trackPageApprovals(page, closer), ending = closer.close();
  for (const member of ['prepare', 'prepareReapproval']) await assert.rejects(tracked[member]({}), CLOSED, member);
  assert.deepEqual(asked, []);
  await ending;
});

test('a page handle that arrives after the close began is cancelled and never handed out, and a decided one is let go', async () => {
  for (const member of ['prepare', 'prepareReapproval']) {
    const {closer} = setup(), {handle, calls} = pageDouble({takeSelection() {}}), ready = Promise.withResolvers();
    const pending = trackPageApprovals({prepare() {}, [member]: () => ready.promise}, closer)[member]({});
    const ending = closer.close();
    ready.resolve(handle);
    await assert.rejects(pending, CLOSED);
    assert.deepEqual([calls.cancel, calls.activate], [1, 0], member);
    await ending;
  }
  for (const settle of [answer => answer.resolve(true), answer => answer.resolve(false), answer => answer.reject(Error('expired'))]) {
    const {closer} = setup(), {page, calls, answer, handle} = pageDouble();
    assert.equal(await trackPageApprovals(page, closer).prepare({}), handle, 'the handle is the page\'s own');
    settle(answer);
    await turn();
    await closer.close();
    assert.equal(calls.cancel, 0);
  }
});

const PAYLOAD = {version: '1', kind: 'seller-session-delegation', buyer: 'did:demos:agent:' + 'b2'.repeat(32), sessionPublicKey: '0123456789abcdef'.repeat(4),
  seller: 'did:demos:agent:' + 'a1'.repeat(32), listingPin: {listingId: 'report', version: 3, contentHash: 'd4'.repeat(32)}, jobId: 'JOB', profile: {id: 'fixture', revision: 1}};
/** A renewal request that is open now, and the fields its selection is compared with. */
function renewal() {
  const now = Date.now(), payload = {...PAYLOAD, notBefore: now, expiresAt: now + 1_800_000}, id = 'pur_ABCDEFGHIJKLMNOP';
  const facts = {purchaseId: id, operationId: id, payload, message: 'dacs-seller-http:v1:delegation:' + canonicalize(payload)};
  return {input: {...facts, expiresAt: now + 60_000, stopped: () => false}, fields: {...facts, sessionPublicKey: payload.sessionPublicKey}};
}

test('an approved renewal can still be revoked by the close until its selection is used', async t => {
  const REFUSED = {code: 'approval_selection_invalid'};
  /** Opens a renewal on the real page and approves it there. */
  async function approved() {
    const closer = createCloser({exit: () => assert.fail('unexpected exit')}), raw = createPageApproval(), {input, fields} = renewal();
    t.after(() => raw.close());
    const link = await trackPageApprovals(raw, closer).prepareReapproval(input);
    link.activate();
    assert.equal((await fetch(`${link.url}/approve`, {method: 'POST'})).status, 200);
    assert.equal(await link.decision, 'approved');
    return {closer, link, fields};
  }
  const used = await approved();
  assert.equal(consumeApprovedSelection(used.link.takeSelection(), used.fields), undefined, 'the control: an open composition');
  used.link.cancel();
  await used.closer.close();

  const untaken = await approved(), ending = untaken.closer.close();
  assert.throws(() => untaken.link.takeSelection(), REFUSED);
  await ending;
  const taken = await approved(), selection = taken.link.takeSelection(), closing = taken.closer.close();
  assert.throws(() => consumeApprovedSelection(selection, taken.fields), REFUSED);
  await closing;
});

test('a renewal goes to the page unchanged, and it is let go when it is cancelled or not approved', async () => {
  const {closer} = setup(), {page} = pageDouble();
  assert.deepEqual(Object.keys(trackPageApprovals(page, closer)), ['prepare']);
  const input = {stopped() {}}, seen = [];
  /** Hands out one renewal handle and answers how often it was cancelled by the end of the close. */
  async function cancels(change, act) {
    const own = setup(), {handle, calls, answer} = pageDouble({takeSelection() {}, ...change});
    const raw = {prepare() {}, async prepareReapproval(...args) { seen.push([this === raw, args.length, args[0] === input]); return handle; }};
    const link = await trackPageApprovals(raw, own.closer).prepareReapproval(input);
    await act(link, answer);
    await turn();
    await own.closer.close();
    return calls.cancel;
  }
  assert.equal(await cancels({}, (link, answer) => answer.resolve('approved')), 1, 'an approved one is still held');
  assert.equal(await cancels({}, link => link.cancel()), 1, 'a cancelled one is not cancelled again');
  for (const answer of ['declined', 'expired']) assert.equal(await cancels({}, (link, given) => given.resolve(answer)), 0, answer);
  assert.equal(await cancels({}, (link, answer) => answer.reject(Error('stopped'))), 0);
  assert.deepEqual(seen, Array(5).fill([true, 1, true]));
  await assert.rejects(cancels({takeSelection: undefined}, () => {}), invalid('takeSelection'));
});

test('a step lets go of the renewals of its operation that were approved before it, and one that cannot be revoked stays with the close', async () => {
  const failure = Error('cancel'), own = setup({names: []});
  /** Hands out one renewal of this operation. */
  async function open(operationId, change) {
    const {handle, calls, answer} = pageDouble({takeSelection() {}, ...change});
    const link = await trackPageApprovals({prepare() {}, prepareReapproval: async () => handle}, own.closer).prepareReapproval({operationId});
    return {link, calls, async approve() { answer.resolve('approved'); await turn(); }};
  }
  const [mine, other, unanswered, later] = [await open('one'), await open('two'), await open('one'), await open('one')];
  await mine.approve();
  await other.approve();
  const release = own.closer.trackRenewal('one');
  await later.approve();
  assert.equal(mine.calls.cancel, 0, 'nothing is revoked while the step runs');
  release();
  release();
  const cancels = () => [mine, other, unanswered, later].map(({calls}) => calls.cancel);
  assert.deepEqual(cancels(), [1, 0, 0, 0]);
  own.closer.trackRenewal(undefined)();
  assert.deepEqual(cancels(), [1, 0, 0, 0], 'without an operation nothing is revoked');

  let tries = 0;
  const stubborn = await open('three', {cancel() { tries++; throw failure; }});
  await stubborn.approve();
  own.closer.trackRenewal('three')();
  assert.equal(tries, 1);
  const held = own.closer.trackRenewal('two');
  await assert.rejects(own.closer.close(), error => { assert.equal(error.cause, failure); return assert.deepEqual(error.details, {failed: ['approval']}) ?? true; });
  held();
  assert.deepEqual([cancels(), tries], [[1, 1, 1, 1], 2], 'the close revokes each one that is left, once');

  for (const returned of [() => Promise.resolve(), () => Promise.reject(failure)]) {
    const asyncOwn = setup({names: []});
    let lateTries = 0;
    const {handle, answer} = pageDouble({takeSelection() {}, cancel() { lateTries++; return returned(); }});
    await trackPageApprovals({prepare() {}, prepareReapproval: async () => handle}, asyncOwn.closer).prepareReapproval({operationId: 'four'});
    answer.resolve('approved');
    await turn();
    asyncOwn.closer.trackRenewal('four')();
    await turn();
    assert.equal(lateTries, 1);
    await assert.rejects(asyncOwn.closer.close(), error => {
      assert.deepEqual([error.code, error.details, error.cause.code, error.cause.details], ['purchase_close_incomplete', {failed: ['approval']}, 'purchase_composition_invalid', {field: 'cancel'}]);
      return true;
    });
    assert.equal(lateTries, 2, 'a thenable cancel stays registered for the close');
  }
});
