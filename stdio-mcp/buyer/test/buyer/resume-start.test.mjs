// Continuing a purchase whose Start did not finish: it is never continued here, and it ends only on the saved proof of its one cleanup.
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createAnchoredTemplate, createPayWorld, openFromTemplate, settle, START } from '../helpers/pay-world.mjs';

const { OperationError } = await import('@kynesyslabs/dacs-client');
const { createPayDriver, noUnreadCreate } = await import('../../src/engine-pay.mjs');
const coded = (code, details) => new OperationError(code, code, details), LATE = 3_600_000;

/** One Start that a cut left unfinished, saved in a folder of its own. */
const seeds = new Map();
const seedOf = (name, cut) => {
  if (!seeds.has(name)) seeds.set(name, (async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pay-start-tpl-')));
    chmodSync(dir, 0o700);
    process.on('exit', () => { try { rmSync(dir, { recursive: true, force: true }); } catch {} });
    const world = await createPayWorld({ after() {}, mock: { method(o, n, f) { o[n] = f; } } }, { home: dir });
    try {
      world.on(...cut);
      await world.buy();
      const operation = world.newest();
      assert.deepEqual([operation.status, operation.state.protocol.agreement?.anchorReceipt], ['agreement_pending', undefined]);
      return { dir, id: operation.id, priceOs: BigInt(operation.terms.price.amountOs), deadlineAt: Date.parse(operation.expiresAt), startAt: START };
    } finally { await world.close(); }
  })());
  return seeds.get(name);
};
/** The seller's answer was lost, so nothing paid was signed. */
const unsent = () => seedOf('unsent', ['service.agreementBeginAccept', async () => { throw new Error('the connection was closed'); }]);
/** The order record was sent, and the answer to it was lost. */
const sent = () => seedOf('sent', ['bridgeWallet.request', async run => { await run(); throw coded('answer_lost'); }]);
const openLate = async (t, seed, opts) => openFromTemplate(t, seed, { startAt: seed.deadlineAt + LATE, allowAnchorHold: false, ...opts });
const resume = (world, id, driver = world.payDriver) => settle(driver.resume({ purchaseId: id }));
const standing = async (world, id) => ({ saved: await world.saved(id), file: readFileSync(world.journalFile, 'utf8'), ledger: readFileSync(world.ledgerFile, 'utf8'), history: world.readers.history(id), operation: world.readers.operation(id), effects: world.effects() });
const counts = world => ['service.cancel', 'service.retireUnsentAgreementPlan', 'guard.closeBinding', 'lane.releaseUnsentStart', 'adapter.walletFor', 'page.prepare'].map(world.count);
/** The driver with another function for the unfinished Start. `calls` keeps what it got. */
const driverWith = (world, answer) => { const calls = []; return { calls, driver: createPayDriver({ ...world.payDriverPorts, resumeStartStage: async args => { calls.push(args); return answer(args, world.payDriverPorts.resumeStartStage); } }) }; };

test('a restarted Start that sent nothing ends once, when its time is over', async t => {
  const seed = await unsent(), { world, anchored: { id } } = await openLate(t, seed), effects = world.effects();
  assert.deepEqual((await world.saved(id)).held, ['anchor', 'payment']);
  const { code, value } = await resume(world, id), after = await standing(world, id);
  assert.deepEqual([code, value.status, value.outcome.class, value.next], [null, 'expired', 'readback-only', 'none']);
  assert.deepEqual([after.saved.held, after.saved.approval1.closed, after.operation.status, counts(world)], [[], true, 'expired', [1, 0, 1, 1, 0, 0]]);
  assert.deepEqual(world.effects(), effects);
  const again = await resume(world, id);
  assert.deepEqual([again.code, again.value, counts(world), await standing(world, id)], [null, value, [1, 0, 1, 1, 0, 0], after]);
});

test('a restarted Start is not continued and not ended before its time', async t => {
  const seed = await unsent(), { world, anchored: { id } } = await openLate(t, seed, { startAt: START + 60_000 }), before = await standing(world, id);
  for (const turn of [1, 2]) {
    const { code, value } = await resume(world, id);
    assert.deepEqual([code, value.status, value.outcome.class, counts(world)], [null, 'agreement_pending', 'progress', [0, 0, 0, 0, 0, 0]], turn);
    // The call does nothing for it, so its view does not offer one.
    assert.deepEqual([value.next, value.outcome.retry], ['none', 'none'], turn);
    assert.deepEqual(await standing(world, id), before, turn);
  }
});

test('a release that was cut off is finished after a restart, with the same closed approval', async t => {
  const seed = await unsent(), { world, anchored: { id } } = await openLate(t, seed);
  world.on('lane.releaseUnsentStart', async () => { throw coded('cut'); });
  const first = await resume(world, id), cut = await world.saved(id);
  assert.deepEqual([first.code, first.value.status, cut.held, cut.approval1.closed], [null, 'expired', ['anchor', 'payment'], true]);
  await world.close();
  const next = await createPayWorld(t, { home: world.home, startAt: seed.deadlineAt + 2 * LATE });
  const { code, value } = await resume(next, id), after = await next.saved(id);
  assert.deepEqual([code, value.status, after.held, after.approval1.closedRevision, counts(next)], [null, 'expired', [], cut.approval1.closedRevision, [0, 0, 1, 1, 0, 0]]);
});

test('a Start whose order record may be out stays held', async t => {
  const seed = await sent(), { world, anchored: { id } } = await openLate(t, seed), before = await standing(world, id);
  assert.equal(world.reconciliation.heldStep(id), 'anchor-readback-unavailable');
  for (const turn of [1, 2]) {
    const { code, value } = await resume(world, id);
    assert.deepEqual([code, value.status, value.outcome.class, value.outcome.code, counts(world)], [null, 'agreement_pending', 'unknown', 'purchase_reconciliation_incomplete', [0, 0, 0, 0, 0, 0]], turn);
    assert.deepEqual(await standing(world, id), before, turn);
  }
});

test('each resume of an unfinished Start makes one cleanup call with the two IDs alone, and no other purchase does', async t => {
  const input = id => ({ purchaseId: id, operationId: id, stage: 'cleanup' });
  for (const [name, seed, startAt, isEnded] of [['nothing sent, late', await unsent(), LATE, true], ['nothing sent, early', await unsent(), -60_000, false], ['order record out', await sent(), LATE, false]]) {
    const { world, anchored: { id } } = await openLate(t, seed, { startAt: seed.deadlineAt + startAt }), { calls, driver } = driverWith(world, (args, real) => real(args));
    await resume(world, id, driver);
    assert.deepEqual(calls, [input(id)], name);
    await resume(world, id, driver);
    // A Start that has ended and left nothing open is only shown.
    assert.deepEqual(calls, isEnded ? [input(id)] : [input(id), input(id)], name);
  }
  const anchored = await openFromTemplate(t, await createAnchoredTemplate(t)), recorded = driverWith(anchored.world, () => assert.fail());
  assert.deepEqual([(await resume(anchored.world, anchored.anchored.id, recorded.driver)).code, recorded.calls], [null, []]);
  const { world, anchored: { id } } = await openLate(t, await unsent()), unread = driverWith(world, () => assert.fail());
  world.on('journal.approvalView', () => { throw coded('purchase_journal_invalid'); });
  assert.deepEqual([(await resume(world, id, unread.driver)).code, unread.calls], [null, []]);
});

test('after the cleanup only a proven end closes what is still open', async t => {
  for (const [name, answer, isClosed, code] of [
    ['ended', () => ({ diagnostics: { ended: true } }), true, null],
    ['not ended', () => ({ diagnostics: { ended: false } }), false, null],
    ['another value', () => ({ diagnostics: { ended: 'yes' } }), false, null],
    ['no answer', () => undefined, false, null],
    ['refused', () => { throw coded('purchase_reconciliation_incomplete'); }, false, null],
    ['locked', () => { throw coded('journal_locked'); }, false, 'journal_locked'],
  ]) {
    const { world, anchored: { id } } = await openLate(t, await unsent()), res = await resume(world, id, driverWith(world, answer).driver);
    assert.deepEqual([res.code, (await world.saved(id)).approval1.closed === true, world.count('guard.closeBinding')], [code, isClosed, isClosed ? 1 : 0], name);
  }
});

test('one check says whether every signed order write of this wallet was read back', async () => {
  const modes = [], check = (supports, readIssued) => noUnreadCreate({ protocol: { supportsMode: mode => { modes.push(mode); return supports; }, readIssued }, operation: { id: 'one' } });
  assert.equal(await check(true, async operation => { assert.deepEqual(operation, { id: 'one' }); return null; }), true);
  for (const [supports, answer] of [[false, null], [undefined, null], ['yes', null], [true, undefined], [true, false], [true, { records: [] }]]) assert.equal(await check(supports, async () => answer), false);
  await assert.rejects(check(true, async () => { throw coded('read_failed'); }), { code: 'read_failed' });
  assert.deepEqual([await noUnreadCreate({ operation: {} }), [...new Set(modes)].length], [false, 1]);
  const [pay, start] = ['engine-pay', 'start-resume'].map(name => readFileSync(new URL(`../../src/${name}.mjs`, import.meta.url), 'utf8'));
  assert.deepEqual([pay.match(/\breadIssued\(/g).length, /\breadIssued\(/.test(start), /start-resume/.test(pay)], [1, false, false]);
});
