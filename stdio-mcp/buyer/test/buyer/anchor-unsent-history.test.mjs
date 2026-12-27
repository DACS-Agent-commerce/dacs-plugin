// The records that the client files on the wallet's own lane decide whether a claimed order record can be released, and whether a closed one is free.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import { BOTH, coded, NOTHING, runStart, sentOf } from '../helpers/start-checks.mjs';
import { startChild } from '../helpers/start-child.mjs';
import { createStartWorld, HOUR, START } from '../helpers/start-world.mjs';
import { appendRecord, assertBlocksNext, assertBuysNext, copyHome, FAULTS, fileRecords, newHome, orderRecords, OTHER_LISTING, REAL, released, standing, stillHeld, unlockKilled } from '../helpers/unsent-anchor.mjs';

const reopen = (t, home, more) => createStartWorld(t, { home, startAt: START + HOUR / 60, ...REAL, ...more });
const HELD_CLAIM = { writeState: 'claimed', heldStep: 'anchor-readback-unavailable' };
test('an order record whose request started stays held with an older copy of the purchase journal, at the start and at a later release', async t => {
  const failing = (extra, fail) => given => { given.node.onCall = call => { if (call.extra === extra) fail(given); }; }, lost = () => { throw new TypeError('fetch failed'); };
  for (const [name, [before, status]] of Object.entries({
    'the confirmation got no answer': [failing('confirmTx', lost), 'agreement_pending'],
    'the confirmation was answered and the broadcast was not asked for': [failing('confirmTx', given => given.stop('kill')), 'agreement_pending'],
    'the broadcast got no answer': [failing('broadcastTx', lost), 'agreement_pending'],
  })) await t.test(name, async t => {
    let copy;
    const home = newHome(t), { world, id, saved } = await runStart(t, { home, ...REAL, before(given) {
      before(given);
      given.on('guard.startSending', (run, { phase }) => { if (phase === 'confirmTx') copy = readFileSync(given.journalFile); return run(); });
    } });
    assert.equal(saved.writeState, 'issued');
    assert.deepEqual(saved.held, BOTH);
    assert.deepEqual([world.effects().signatures, world.node.included.length], [1, 0]);
    await world.close();
    writeFileSync(world.journalFile, copy);
    const again = await reopen(t, home), held = stillHeld({ ...HELD_CLAIM, status });
    assert.deepEqual(await standing(again, id), held);
    assert.equal(await again.journal.withLock(owner => again.reconciliation.release(owner, id)), false);
    assert.deepEqual([await standing(again, id), sentOf(again.effects())], [held, NOTHING]);
    await assertBlocksNext(again, id);
    assert.deepEqual(await standing(again, id), held);
    await again.close();
  });
});

test('a start judges a claimed order record by the records of its address and of its nonce on the whole lane of the wallet', async t => {
  const seed = newHome(t), { signal, log } = await startChild(t, { home: seed, ...REAL, killAt: { name: 'guard.claimPreparedWrite', when: 'after' } }).ended, STARTED = ['p1:signed', 'p1:confirm-started'], ACKNOWLEDGED = [...STARTED, 'p1:confirm-acknowledged'];
  assert.equal(signal, 'SIGKILL', log);
  await unlockKilled(seed);
  const elsewhere = content => { content.to = '0x' + 'e'.repeat(64); content.data[1].metadata.logicalAddress += '-other'; };
  for (const [name, isFree, states, more] of [
    ['signed only', true, ['p1:signed']],
    ['held after the signature', true, ['p1:signed', 'p1:signed-held']],
    ['a confirmation withheld before its request', true, [...STARTED, 'p1:confirm-withheld']],
    ['a started confirmation without an end', false, STARTED],
    ['a confirmation without an answer', false, [...STARTED, 'p1:confirm-unknown']],
    ['a second pass after a withheld one', false, [...STARTED, 'p1:confirm-withheld', 'p2:signed', 'p2:confirm-started']],
    ['another address at the same nonce', false, STARTED, { change: elsewhere }],
    ['the same address at another nonce', false, STARTED, { change: content => { content.nonce += 1; } }],
    ['another address at another nonce', true, ACKNOWLEDGED, { change: content => { elsewhere(content); content.nonce += 1; } }],
    ['a payment that was sent for another purchase', true, ACKNOWLEDGED, { kind: 'native', change: content => { content.data = ['native', {}]; content.nonce -= 1; } }],
    ['bytes that nobody can read', false, STARTED, { bytes: 'bm90IGEgd3JpdGU=' }],
    ['a request without its signed bytes', false, ['p1:confirm-started']],
  ]) await t.test(name, async t => {
    const world = await reopen(t, copyHome(t, seed), { skipReconcileRun: true }), { id } = world.newest();
    await fileRecords(world, id, states, more);
    await world.journal.withLock(owner => world.reconciliation.run(owner));
    assert.deepEqual([await standing(world, id), sentOf(world.effects())], [isFree ? released() : stillHeld(HELD_CLAIM), NOTHING]);
    await world.close();
  });
});

test('a closed order record that was never sent does not hold the claimed one of the next purchase at the same nonce', async t => {
  const seed = newHome(t), cut = await startChild(t, { home: seed, ...REAL, fault: 'signed', killAt: { name: 'saves.updateApprovals', call: 1, when: 'after' } }).ended;
  assert.equal(cut.signal, 'SIGKILL', cut.log);
  await unlockKilled(seed);
  const cutDoc = JSON.parse(readFileSync(`${seed}/wallet.purchases.json`, 'utf8')), firstId = Object.keys(cutDoc.useIntents)[0];
  const firstOpen = { approvals: cutDoc.approvals[firstId], useIntents: cutDoc.useIntents[firstId] };
  assert.deepEqual([firstOpen.approvals[1].closed, firstOpen.useIntents['1:anchor-create'].closed, firstOpen.useIntents['1:anchor-create'].writeState], [false, false, 'unsent']);
  const finished = await startChild(t, { home: seed, startAt: START + HOUR / 120, ...REAL, openOnly: true }).ended;
  assert.deepEqual([finished.code, finished.result?.stands], [0, released('agreement_rejected')], finished.log);
  const { signal, log } = await startChild(t, { home: seed, startAt: START + HOUR / 120, ...REAL, buy: { listingId: OTHER_LISTING, more: { newPurchase: true } }, killAt: { name: 'guard.claimPreparedWrite', when: 'after' } }).ended;
  assert.equal(signal, 'SIGKILL', log);
  await unlockKilled(seed);
  const nonceOf = async (world, id) => JSON.parse((await world.saved(id)).slots['1:anchor-create'].originalRequest).params[0].transaction.content.nonce;
  const editJournal = (home, change) => {
    const file = `${home}/wallet.purchases.json`, doc = JSON.parse(readFileSync(file, 'utf8'));
    change(doc);
    writeFileSync(file, JSON.stringify(doc));
  };
  for (const [name, isFree, prepare, change, checkFirst] of [
    ['the journal has it as closed and unsent', true, () => ({}), () => {}, world => standing(world, firstId).then(got => assert.deepEqual(got, released('agreement_rejected')))],
    ['but its request was answered', false, () => ({}), async world => { const answered = { ...(await orderRecords(world))[0], state: 'confirm-acknowledged' }; delete answered.bytes; await appendRecord(world, answered); }],
    ['the journal has it as closed and issued', false, home => {
      editJournal(home, doc => { doc.useIntents[firstId]['1:anchor-create'].writeState = 'issued'; });
      return {};
    }, () => {}, world => standing(world, firstId).then(got => assert.deepEqual(got, { ...released('agreement_rejected'), writeState: 'issued', held: BOTH, heldStep: 'anchor-readback-unavailable' }))],
    ['the journal has it as open and unsent', false, home => {
      editJournal(home, doc => {
        doc.approvals[firstId] = firstOpen.approvals;
        doc.useIntents[firstId] = firstOpen.useIntents;
      });
      // Keep the first purchase's own release from closing it before the claimed one is judged.
      return { hooks: { 'service.retireUnsentAgreementPlan': (run, request) => { if (request?.operationId === firstId) throw coded('store_unavailable'); return run(); } } };
    }, () => {}, world => standing(world, firstId).then(got => assert.deepEqual(got, { ...released('agreement_rejected'), isClosed: false, held: BOTH, heldStep: 'anchor-readback-unavailable' }))],
  ]) await t.test(name, async t => {
    const home = copyHome(t, seed), more = prepare(home);
    const world = await reopen(t, home, { skipReconcileRun: true, ...more }), { id } = world.newest(), records = await orderRecords(world);
    assert.notEqual(id, firstId);
    assert.deepEqual(records.map(({ state }) => state), ['signed', 'confirm-started', 'confirm-unknown']);
    assert.equal(await nonceOf(world, id), JSON.parse(Buffer.from(records[0].bytes, 'base64').toString('utf8')).content.nonce);
    await change(world);
    await world.journal.withLock(owner => world.reconciliation.run(owner));
    assert.deepEqual([await standing(world, id), sentOf(world.effects())], [isFree ? released() : stillHeld(HELD_CLAIM), NOTHING]);
    if (checkFirst) await checkFirst(world);
    await world.close();
  });
});

test('a closed order record that was never sent holds its purchase again once the history shows an answer to its request', async t => {
  const home = newHome(t), { world, id } = await runStart(t, { home, ...REAL, before: FAULTS.signed }), closed = released('agreement_rejected');
  assert.deepEqual(await standing(world, id), closed);
  const records = await orderRecords(world), { bytes, ...signed } = records[0];
  assert.deepEqual(records.map(({ state }) => state), ['signed', 'confirm-started', 'confirm-unknown']);
  // The next purchase has the same nonce and is sent.
  await assertBuysNext(world, id);
  await world.close();
  const free = await reopen(t, home), sent = (await orderRecords(free)).findLast(({ state }) => state === 'signed'), nonceOf = record => JSON.parse(Buffer.from(record, 'base64').toString('utf8')).content.nonce;
  assert.deepEqual([nonceOf(sent.bytes), sent.bytes === bytes], [nonceOf(bytes), false]);
  assert.deepEqual(await standing(free, id), closed);
  await appendRecord(free, { ...signed, state: 'confirm-acknowledged' });
  await free.close();
  const held = await reopen(t, home);
  assert.deepEqual(await standing(held, id), { ...closed, heldStep: 'anchor-readback-unavailable' });
});
