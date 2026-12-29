// After the closing mark no path sends an order record, two processes release it once, and journals of another version are not released.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import '../helpers/start-resume-parts.mjs';
import { atDispatch, coded, NOTHING, ONE_CREATE, runStart, sentOf } from '../helpers/start-checks.mjs';
import { startChild } from '../helpers/start-child.mjs';
import { lastStartResumeParts } from '../helpers/start-resume-parts.mjs';
import { createStartWorld, HOUR, settle, START } from '../helpers/start-world.mjs';
import { assertBlocksNext, assertBuysNext, copyHome, FAULTS, assertClientClaim, fileRecords, newHome, orderRecords, REAL, released, standing, stillHeld, unlockKilled } from '../helpers/unsent-anchor.mjs';

const { createPurchaseJournal } = await import('../../src/journal.mjs');
const { createStartResume } = await import('../../src/start-resume.mjs');
const SAVE = 'saves.updateApprovals', LATER = START + HOUR / 60, SIGNED_ONLY = { signatures: 1, confirms: 0, broadcasts: 0 };
const reopen = (t, home, more) => createStartWorld(t, { home, startAt: LATER, ...REAL, ...more });
/** Kill a process that buys at `killAt`, and take its lock file away. */
async function killedAt(t, killAt, fault) {
  const home = newHome(t), { signal, log } = await startChild(t, { home, ...REAL, fault, killAt }).ended;
  assert.equal(signal, 'SIGKILL', log);
  await unlockKilled(home);
  return home;
}
/** A purchase whose order record was signed, and whose release stops right after the closing mark because the purchase cannot be ended. */
const marked = (t, more) => runStart(t, { ...REAL, before(world) {
  FAULTS.signed(world);
  world.on('service.retireUnsentAgreementPlan', () => { throw coded('store_unavailable'); });
}, ...more });

test('a repeated request of the client after the closing mark sends nothing', async t => {
  const { world, id, effects } = await marked(t);
  const held = { ...stillHeld({ status: 'cancelled', writeState: 'unsent' }), ends: 1 };
  assert.deepEqual(await standing(world, id), held);
  const again = await settle(world.service.agreementSubmit({ operationId: id, token: world.readers.token(id) }));
  assert.notEqual(again.code, null);
  assert.deepEqual([sentOf(effects), sentOf(world.effects())], [SIGNED_ONLY, SIGNED_ONLY]);
  await assertBlocksNext(world, id);
  // The next purchase rechecks the blocking order. Its plan could not be retired.
  assert.deepEqual(await standing(world, id), { ...held, heldStep: 'anchor-readback-unavailable' });
});

test('a resumed step after the closing mark sends nothing', async t => {
  const { world, id } = await marked(t);
  for (const stage of ['agreementSubmit', 'anchorReopen']) await settle(createStartResume(lastStartResumeParts())({ purchaseId: id, operationId: id, stage, approval: 1 }));
  assert.deepEqual(sentOf(world.effects()), SIGNED_ONLY);
  await assertBlocksNext(world, id);
});

test('a late answer of the wallet after the closing mark leads to no request', async t => {
  const gate = Promise.withResolvers();
  let late = null;
  const { world, id } = await runStart(t, { ...REAL, before(given) {
    given.on('bridgeWallet.request', run => { late = settle(run()); throw coded('wallet_timeout'); });
    given.on('guard.startSending', async (run, { phase }) => { if (phase === 'sign') await gate.promise; return run(); });
  } });
  assert.deepEqual(await standing(world, id), released());
  gate.resolve();
  await late;
  assert.deepEqual([sentOf(world.effects()), await standing(world, id)], [NOTHING, released()]);
  await assertBuysNext(world, id);
});

test('a step that finds the closing mark of its own order record signs and sends nothing', async t => {
  const { endClaim } = await import('../../src/approval-records.mjs'), { world, id, effects } = await runStart(t, { ...REAL, before(given) {
    atDispatch(given, async () => {
      const { id: purchaseId } = given.newest();
      await given.journal.withLock(owner => given.journal.updateApprovals(owner, section => endClaim(section, { purchaseId, slot: '1:anchor-create', writeState: 'unsent' })), { owner: given.argsOf('guard.claimPreparedWrite')[0][0] });
    });
  } });
  assert.deepEqual(sentOf(effects), NOTHING);
  assert.deepEqual(await standing(world, id), released());
  await assertBuysNext(world, id);
});

async function restartMarked(t) {
  const { world, id, effects } = await marked(t);
  assert.deepEqual(sentOf(effects), SIGNED_ONLY);
  const { home } = world;
  assert.deepEqual((await orderRecords(world)).map(row => row.state), ['signed', 'confirm-started', 'confirm-unknown']);
  await world.close();
  // A start that cannot end the purchase either holds it at the same place.
  const again = await reopen(t, home, { hooks: { 'service.retireUnsentAgreementPlan': () => { throw coded('store_unavailable'); } } });
  assert.equal(again.count('service.retireUnsentAgreementPlan'), 0);
  return { again, id, home };
}

test('the first restart keeps the signed order held while the store is unavailable', async t => {
  const { again, id } = await restartMarked(t);
  assert.deepEqual([await standing(again, id), sentOf(again.effects())], [{ ...stillHeld({ status: 'cancelled', writeState: 'unsent', heldStep: 'anchor-readback-unavailable' }), ends: 1 }, NOTHING]);
});

test('a restart after an unknown confirmation keeps both amounts and sends nothing', async t => {
  const { again, id, home } = await restartMarked(t);
  const { debits } = await again.saved(id);
  await again.close();
  const next = await reopen(t, home);
  const held = { ...stillHeld({ status: 'cancelled', writeState: 'unsent', heldStep: 'anchor-readback-unavailable' }), ends: 1 };
  assert.deepEqual([await standing(next, id), sentOf(next.effects()), next.node.included.length], [held, NOTHING, 0]);
  await assertBlocksNext(next, id);
  assert.deepEqual([(await next.saved(id)).debits, next.pages, sentOf(next.effects())], [debits, [], NOTHING]);
});

test('a second process respects the journal lock and the next start checks the closed order', async t => {
  const home = newHome(t), first = startChild(t, { home, ...REAL, fault: 'connection', holdAt: { name: 'service.cancel' } });
  await first.held;
  const world = `${home}/wallet`, before = readFileSync(`${world}.purchases.json`, 'utf8');
  await assert.rejects(createPurchaseJournal({ keystorePath: world }).open(), { code: 'journal_locked' });
  const second = await startChild(t, { home, ...REAL, openOnly: true }).ended;
  assert.equal(second.result, undefined);
  assert.match(second.log, /journal_locked/);
  assert.equal(readFileSync(`${world}.purchases.json`, 'utf8'), before);
  first.go();
  const { signal, log } = await first.ended;
  assert.equal(signal, null, log);
  const next = await reopen(t, home), { id } = next.newest();
  // The first process ended the order itself and saved with the close that the key was never called.
  assert.deepEqual([await standing(next, id), next.pages, sentOf(next.effects())], [released(), [], NOTHING]);
  await assertBuysNext(next, id);
  assert.deepEqual(sentOf(next.effects()), ONE_CREATE);
});

async function saveRefusal(t, home) {
  const writer = await reopen(t, home, { skipReconcileRun: true }), { id } = writer.newest();
  assertClientClaim(writer, id);
  await fileRecords(writer, id, ['p1:signed', 'p1:confirm-started', 'p1:confirm-withheld']);
  await writer.close();
}

test('two starts at once release one order record once', async t => {
  const home = await killedAt(t, { name: 'bridgeWallet.request', when: 'before' });
  await saveRefusal(t, home);
  const first = startChild(t, { home, ...REAL, startAt: LATER, openOnly: true, holdAt: { name: 'service.cancel' } });
  await first.held;
  const second = await startChild(t, { home, ...REAL, startAt: LATER, openOnly: true }).ended;
  assert.match(second.log, /journal_locked/);
  first.go();
  const { result, log } = await first.ended;
  assert.deepEqual([result?.stands, sentOf(result?.effects ?? {})], [released(), NOTHING], log);
  const next = await reopen(t, home), { id } = next.newest();
  assert.deepEqual([await standing(next, id), sentOf(next.effects())], [released(), NOTHING]);
  await assertBuysNext(next, id);
  assert.deepEqual(sentOf(next.effects()), ONE_CREATE);
});

test('a start that stops at any save of its release is followed by one that finishes it, or holds it before the plan is saved', async t => {
  const seed = await killedAt(t, { name: 'bridgeWallet.request', when: 'before' }), plan = { name: 'plans.put', stage: 'denied-unsigned' };
  for (const killAt of [{ name: SAVE, call: 1, when: 'before' }, { name: SAVE, call: 1, when: 'after' }, { name: 'service.cancel', when: 'after' },
    { ...plan, when: 'before' }, { ...plan, when: 'after' }, { name: SAVE, call: 2, when: 'after' }]) await t.test(`${killAt.name} ${killAt.call ?? ''} ${killAt.when}`, async t => {
    const home = copyHome(t, seed);
    await saveRefusal(t, home);
    const { signal, log } = await startChild(t, { home, ...REAL, startAt: LATER, openOnly: true, killAt }).ended;
    assert.equal(signal, 'SIGKILL', log);
    await unlockKilled(home);
    const world = await reopen(t, home), { id } = world.newest();
    // Between closing the key row and saving the refused plan, the client keeps no record that tells its checked signed copy from
    // one that arrived later. It cannot finish the plan's end, so the ended order keeps its approval open and blocks the next one.
    const isPlanOpen = killAt.name === plan.name && killAt.when === 'before';
    const left = isPlanOpen ? { ...released(), isClosed: false, heldStep: 'anchor-readback-unavailable' } : released();
    assert.deepEqual([await standing(world, id), sentOf(world.effects())], [left, NOTHING]);
    if (isPlanOpen) {
      await assertBlocksNext(world, id);
      assert.deepEqual(sentOf(world.effects()), NOTHING);
    }
    await world.close();
  });
});

test('a claimed order record stays held while the wallet history shows a request, its ledger does not agree, or the client has its Agreement', async t => {
  const seed = await killedAt(t, { name: 'guard.claimPreparedWrite', when: 'after' });
  await t.test('the wallet history shows a request', async t => {
    const records = [{ artifactHash: 'a'.repeat(64), passId: 'p1', state: 'confirm-started', kind: 'create' }], home = copyHome(t, seed), file = `${home}/wallet.purchases.json`, text = readFileSync(file, 'utf8');
    const world = await reopen(t, home, { historyPort: (id, stage, work) => work({ records, readChecked: async () => records }) }), { id } = world.newest();
    assert.deepEqual(await standing(world, id), stillHeld({ writeState: 'claimed', heldStep: 'anchor-readback-unavailable' }));
    // Only a release lets the client give up a plan that it handed over.
    assert.deepEqual(world.reconciliation.readAgreementDelivery({ operationId: id }), { complete: false });
    assert.notEqual((await settle(world.service.retireUnsentAgreementPlan({ accountId: world.options.accountId, operationId: id }))).code, null);
    assert.deepEqual([readFileSync(file, 'utf8'), world.history(id).filter(type => type === 'protocol_wallet_anchor_not_issued').length], [text, 1]);
    await assertBlocksNext(world, id);
    await world.close();
  });
  await t.test('the ledger does not agree', async t => {
    const home = copyHome(t, seed), world = await reopen(t, home, { skipReconcileRun: true }), { id } = world.newest(), file = `${home}/wallet.purchases.json`, text = readFileSync(file, 'utf8');
    world.ledger.settle(world.ledger.keyedAll().find(({ stage }) => stage === 'anchor').key, 'TEST-lost', { priceOs: 0n, networkFeeOs: 0n, storageFeeOs: 0n }, { release: true });
    assert.equal(await world.journal.withLock(owner => world.reconciliation.release(owner, id)), false);
    assert.deepEqual([readFileSync(file, 'utf8'), (await standing(world, id)).status], [text, 'agreement_pending']);
    await assertBlocksNext(world, id);
    await world.close();
  });
  await t.test('the client has its Agreement', async t => {
    const home = copyHome(t, seed), world = await reopen(t, home, { skipReconcileRun: true }), { id } = world.newest(), file = `${home}/wallet.purchases.json`, text = readFileSync(file, 'utf8');
    world.changeSaved(protocol => { protocol.agreement = { anchorReceipt: { hash: 'a'.repeat(64) } }; });
    assert.equal(await world.journal.withLock(owner => world.reconciliation.release(owner, id)), false);
    assert.deepEqual([readFileSync(file, 'utf8'), (await standing(world, id)).status], [text, 'agreement_pending']);
    await assertBlocksNext(world, id);
  });
});

test('a claim that an earlier version saved, or one without a state, stays held, and a newer journal is refused', async t => {
  const seed = await killedAt(t, { name: 'guard.claimPreparedWrite', when: 'after' });
  const changed = change => {
    const home = copyHome(t, seed), file = `${home}/wallet.purchases.json`, journal = JSON.parse(readFileSync(file, 'utf8'));
    change(journal, Object.values(journal.useIntents)[0]['1:anchor-create']);
    writeFileSync(file, JSON.stringify(journal));
    return { home, file, text: JSON.stringify(journal) };
  };
  for (const [name, change] of Object.entries({
    'saved as issued with the claim': (_, slot) => { slot.writeState = 'issued'; },
    'without a state': (_, slot) => { delete slot.writeState; },
  })) await t.test(name, async t => {
    const { home, file, text } = changed(change), world = await reopen(t, home), { id } = world.newest(), stands = await standing(world, id);
    assert.deepEqual({ ...stands, writeState: 'issued' }, stillHeld({ heldStep: 'anchor-readback-unavailable' }));
    assert.equal(readFileSync(file, 'utf8'), text);
    await assertBlocksNext(world, id);
    await world.close();
  });
  await t.test('a newer kind of journal', async () => {
    const { home, file, text } = changed(journal => { journal.version = 4; });
    await assert.rejects(createPurchaseJournal({ keystorePath: `${home}/wallet` }).open(), error => /^purchase_journal_/.test(error.code));
    assert.equal(readFileSync(file, 'utf8'), text);
  });
});
