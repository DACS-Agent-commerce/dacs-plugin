// The records that the client files on the wallet's own lane decide whether a claimed order record can be released, and whether a closed one is free.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import { BOTH, coded, NOTHING, runStart, sentOf } from '../helpers/start-checks.mjs';
import { startChild } from '../helpers/start-child.mjs';
import { createStartWorld, HOUR, START } from '../helpers/start-world.mjs';
import { sha256Hex } from '@kynesyslabs/dacs';
import { EXECUTION_WINDOW_BLOCKS } from '@kynesyslabs/dacs/substrate';
import { appendRecord, assertBlocksNext, assertBuysNext, copyHome, FAULTS, assertClientClaim, fileRecords, newHome, orderRecords, OTHER_LISTING, REAL, released, standing, stillHeld, unlockKilled } from '../helpers/unsent-anchor.mjs';

const reopen = (t, home, more) => createStartWorld(t, { home, startAt: START + HOUR / 60, ...REAL, ...more });
const HELD_CLAIM = { writeState: 'claimed', heldStep: 'anchor-readback-unavailable' };

// Keep the wallet's actual key call, pin and signed bytes. Stop before it starts a confirmation.
async function signedHome(t, home = newHome(t), more = {}) {
  const { signal, log } = await startChild(t, { home, ...REAL, ...more, killAt: { name: 'history.signed', when: 'after' } }).ended;
  assert.equal(signal, 'SIGKILL', log);
  await unlockKilled(home);
  return home;
}

// Model the transport's saved proof after an unused CREATE has passed its full execution window.
// The client still has to match this intent to the wallet signature, key call and approved plan.
async function fileEndedOrder(world, id, states) {
  assertClientClaim(world, id);
  const { bytes, ...record } = (await orderRecords(world)).at(-1);
  assert.equal(record.state, 'signed');
  const signedTransaction = JSON.parse(Buffer.from(bytes, 'base64'));
  const { hash, content: { nonce, reference_block: reference, to } } = signedTransaction;
  const create = JSON.parse((await world.saved(id)).slots['1:anchor-create'].originalRequest).params[0];
  assert.deepEqual([to, nonce], [create.transaction.content.to, create.transaction.content.nonce]);
  for (const state of states) await appendRecord(world, { ...record, state });
  assert.ok(Number.isSafeInteger(reference));
  const networkBinding = await world.observeBinding(), number = reference + EXECUTION_WINDOW_BLOCKS;
  assert.equal(record.pinVersion, networkBinding.pinVersion);
  await world.durableJournal.put(`devnet/native-transfer/${hash}`, {
    stage: 'failed', hash, nonce, signedTransaction, networkBinding,
    closing: { build: '1.0.0-rc.33', block: { number, hash: sha256Hex('block-' + number) } },
    failure: { blockNumber: number, nonceFence: nonce - 1 },
  });
}

const WITHHELD = ['confirm-started', 'confirm-withheld'];
async function withheldHome(t, home) {
  home ??= await signedHome(t);
  const world = await reopen(t, home, { skipReconcileRun: true, startAt: START + 10_000 }), { id } = world.newest();
  await fileEndedOrder(world, id, WITHHELD);
  await world.close();
  return { home, id };
}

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
  const seed = newHome(t), { signal, log } = await startChild(t, { home: seed, ...REAL, killAt: { name: 'bridgeWallet.request', when: 'before' } }).ended, STARTED = ['p1:signed', 'p1:confirm-started'], ACKNOWLEDGED = [...STARTED, 'p1:confirm-acknowledged'];
  assert.equal(signal, 'SIGKILL', log);
  await unlockKilled(seed);
  const signed = await signedHome(t);
  // A history of withholding alone cannot replace the wallet's key call and closing proof.
  for (const [name, states] of [
    ['held after the signature', ['signed-held']],
    ['a confirmation withheld before its request', WITHHELD],
  ]) {
    await t.test(name, async t => {
      const world = await reopen(t, copyHome(t, signed), { skipReconcileRun: true }), { id } = world.newest();
      await fileEndedOrder(world, id, states);
      await world.journal.withLock(owner => world.reconciliation.run(owner));
      assert.deepEqual([await standing(world, id), sentOf(world.effects())], [released(), NOTHING]);
      await world.close();
    });
    await t.test(name + ' without the wallet proof', async t => {
      const world = await reopen(t, copyHome(t, seed), { skipReconcileRun: true }), { id } = world.newest();
      assertClientClaim(world, id);
      await fileRecords(world, id, ['p1:signed', ...states.map(state => 'p1:' + state)]);
      await world.journal.withLock(owner => world.reconciliation.run(owner));
      assert.deepEqual(await standing(world, id), { ...stillHeld({ status: 'cancelled', writeState: 'unsent', heldStep: 'anchor-readback-unavailable' }), ends: 1 });
      await assertBlocksNext(world, id);
      assert.deepEqual(sentOf(world.effects()), NOTHING);
      await world.close();
    });
  }
  const elsewhere = content => { content.to = '0x' + 'e'.repeat(64); content.data[1].metadata.logicalAddress += '-other'; };
  for (const [name, states, more] of [
    ['signed only', ['p1:signed']],
    ['a started confirmation without an end', STARTED],
    ['a confirmation without an answer', [...STARTED, 'p1:confirm-unknown']],
    ['a second pass after a withheld one', [...STARTED, 'p1:confirm-withheld', 'p2:signed', 'p2:confirm-started']],
    ['another address at the same nonce', STARTED, { change: elsewhere }],
    ['the same address at another nonce', STARTED, { change: content => { content.nonce += 1; } }],
    ['another address at another nonce', ACKNOWLEDGED, { change: content => { elsewhere(content); content.nonce += 1; } }],
    ['a payment that was sent for another purchase', ACKNOWLEDGED, { kind: 'native', change: content => { content.data = ['native', {}]; content.nonce -= 1; } }],
    ['bytes that nobody can read', STARTED, { bytes: 'bm90IGEgd3JpdGU=' }],
    ['a request without its signed bytes', ['p1:confirm-started']],
  ]) await t.test(name, async t => {
    const world = await reopen(t, copyHome(t, seed), { skipReconcileRun: true }), { id } = world.newest();
    assertClientClaim(world, id);
    await fileRecords(world, id, states, more);
    await world.journal.withLock(owner => world.reconciliation.run(owner));
    assert.deepEqual([await standing(world, id), sentOf(world.effects())], [stillHeld(HELD_CLAIM), NOTHING]);
    await world.close();
  });
});

test('a restart ends the signed order after the closing mark', async t => {
  const { validateApprovalSection } = await import('../../src/approval-records.mjs');
  // Copy only the child's files. Opening the seed here would copy this process's lifetime lease too.
  const seed = await signedHome(t);
  const firstId = Object.keys(JSON.parse(readFileSync(`${seed}/wallet.purchases.json`, 'utf8')).useIntents)[0];
  const nonceOf = async (world, id) => JSON.parse((await world.saved(id)).slots['1:anchor-create'].originalRequest).params[0].transaction.content.nonce;
  const editJournal = (home, change) => {
    const file = `${home}/wallet.purchases.json`, doc = JSON.parse(readFileSync(file, 'utf8'));
    change(doc);
    writeFileSync(file, JSON.stringify(doc));
  };
  for (const [name, isFree, prepare, change, checkFirst] of [
    ['the journal has it as closed and unsent', true, () => ({}), () => {}, world => standing(world, firstId).then(got => assert.deepEqual(got, released()))],
    ['but its request was answered', false, () => ({}), async world => { const answered = { ...(await orderRecords(world))[0], state: 'confirm-acknowledged' }; delete answered.bytes; await appendRecord(world, answered); }],
    ['the journal has it as closed and issued', false, home => {
      editJournal(home, ({ approvals, useIntents }) => {
        const slot = useIntents[firstId]['1:anchor-create'];
        slot.writeState = 'issued';
        // A closed issued slot cannot carry the digest saved only at an unsent close.
        assert.throws(() => validateApprovalSection({ approvals, useIntents }), { code: 'approval_intent_invalid' });
        delete slot.clientRequestHash;
        validateApprovalSection({ approvals, useIntents });
      });
      return {};
    }, () => {}, world => standing(world, firstId).then(got => assert.deepEqual(got, { ...released(), writeState: 'issued', held: BOTH, heldStep: 'anchor-readback-unavailable' }))],
    ['the journal has it as open and unsent', false, (home, firstOpen) => {
      editJournal(home, doc => {
        doc.approvals[firstId] = firstOpen.approvals;
        doc.useIntents[firstId] = firstOpen.useIntents;
      });
      // Keep the first purchase's own release from closing it before the claimed one is judged.
      return { hooks: { 'service.retireUnsentAgreementPlan': (run, request) => { if (request?.operationId === firstId) throw coded('store_unavailable'); return run(); } } };
    }, () => {}, world => standing(world, firstId).then(got => assert.deepEqual(got, { ...released(), isClosed: false, held: BOTH, heldStep: 'anchor-readback-unavailable' }))],
  ]) await t.test(name, async t => {
    const { home } = await withheldHome(t, copyHome(t, seed));
    // Interrupt the first restart between marking the claim unsent and retiring the plan.
    const cut = await startChild(t, { home, ...REAL, openOnly: true, startAt: START + 20_000, killAt: { name: 'saves.updateApprovals', call: 1, when: 'after' } }).ended;
    assert.equal(cut.signal, 'SIGKILL', cut.log);
    await unlockKilled(home);
    const cutDoc = JSON.parse(readFileSync(`${home}/wallet.purchases.json`, 'utf8'));
    const firstOpen = { approvals: cutDoc.approvals[firstId], useIntents: cutDoc.useIntents[firstId] };
    assert.deepEqual([firstOpen.approvals[1].closed, firstOpen.useIntents['1:anchor-create'].closed, firstOpen.useIntents['1:anchor-create'].writeState], [false, false, 'unsent']);
    const finished = await startChild(t, { home: home, startAt: START + HOUR / 120, ...REAL, openOnly: true }).ended;
    assert.deepEqual([finished.code, finished.result?.stands], [0, released()], finished.log);

    await signedHome(t, home, { startAt: START + HOUR / 120, buy: { listingId: OTHER_LISTING, more: { newPurchase: true } } });
    const more = prepare(home, firstOpen);
    const world = await reopen(t, home, { skipReconcileRun: true, ...more }), { id } = world.newest(), records = await orderRecords(world);
    assert.notEqual(id, firstId);
    assert.deepEqual(records.map(({ state }) => state), ['signed', 'confirm-started', 'confirm-withheld', 'signed']);
    assert.equal(await nonceOf(world, id), JSON.parse(Buffer.from(records[0].bytes, 'base64').toString('utf8')).content.nonce);
    await fileEndedOrder(world, id, ['signed-held']);
    await change(world);
    await world.journal.withLock(owner => world.reconciliation.run(owner));
    assert.deepEqual([await standing(world, id), sentOf(world.effects())], [isFree ? released() : stillHeld(HELD_CLAIM), NOTHING]);
    if (checkFirst) await checkFirst(world);
    await world.close();
  });
});

test('an unanswered confirmation retains the signed order and both amounts', async t => {
  const home = newHome(t), failures = [];
  const { world, id, saved, effects } = await runStart(t, { home, ...REAL, before(given) {
    FAULTS.signed(given);
    given.on('service.retireUnsentAgreementPlan', async run => {
      try { return await run(); }
      catch (error) { failures.push(error.code); throw error; }
    });
  } });
  assert.deepEqual((await orderRecords(world)).map(({ state }) => state), ['signed', 'confirm-started', 'confirm-unknown']);
  assert.deepEqual(sentOf(effects), { ...NOTHING, signatures: 1 });
  assert.deepEqual(failures, ['agreement_handoff_issued']);
  const held = { ...stillHeld({ status: 'cancelled', writeState: 'unsent' }), ends: 1 };
  assert.deepEqual(await standing(world, id), held);
  await assertBlocksNext(world, id);
  await world.close();
  const next = await reopen(t, home);
  assert.deepEqual(await standing(next, id), { ...held, heldStep: 'anchor-readback-unavailable' });
  assert.deepEqual((await next.saved(id)).debits, saved.debits);
  await assertBlocksNext(next, id);
  assert.deepEqual(sentOf(next.effects()), NOTHING);
});

test('a withheld confirmation closes its own order before another purchase at the same nonce', async t => {
  const { home, id } = await withheldHome(t), closed = released();
  const world = await reopen(t, home), records = await orderRecords(world);
  assert.deepEqual(records.map(({ state }) => state), ['signed', 'confirm-started', 'confirm-withheld']);
  assert.deepEqual(await standing(world, id), closed);
  const { bytes, ...signed } = records[0];
  // The next purchase has the same nonce and is sent.
  await assertBuysNext(world, id);
  await world.close();
  const free = await reopen(t, home), orders = (await orderRecords(free)).filter(({ state }) => state === 'signed');
  assert.equal(orders.length, 3);
  assert.equal(new Set(orders.map(row => row.artifactHash)).size, 2);
  const passes = orders.filter(row => row.operationId !== signed.operationId);
  assert.equal(passes.length, 2);
  assert.notEqual(passes[0].passId, passes[1].passId);
  assert.equal(passes[0].bytes, passes[1].bytes);
  const first = orders.find(row => row.operationId === signed.operationId), sent = orders.find(row => row.operationId !== signed.operationId);
  assert.ok(first?.operationId && sent?.operationId);
  assert.deepEqual(first, records[0]);
  const nonceOf = record => JSON.parse(Buffer.from(record, 'base64').toString('utf8')).content.nonce;
  assert.deepEqual([nonceOf(sent.bytes), sent.bytes === bytes], [nonceOf(bytes), false]);
  assert.deepEqual(await standing(free, id), { ...closed, heldStep: 'anchor-readback-unavailable' });
  await free.close();
});

test('a later answer on the same pass holds the closed purchase', async t => {
  const { home, id } = await withheldHome(t);
  const prior = await reopen(t, home), [{ bytes, ...signed }] = await orderRecords(prior);
  assert.ok(bytes);
  assert.deepEqual(await standing(prior, id), released());
  await appendRecord(prior, { ...signed, state: 'confirm-acknowledged' });
  await prior.close();
  const held = await reopen(t, home);
  assert.deepEqual(await standing(held, id), { ...released(), heldStep: 'anchor-readback-unavailable' });
  await assertBlocksNext(held, id);
  assert.deepEqual(sentOf(held.effects()), NOTHING);
});
