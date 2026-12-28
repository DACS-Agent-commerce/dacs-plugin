// Reopen the purchase store with saved copies of the purchase and wallet journals.
import assert from 'node:assert/strict';
import { copyFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { BOTH, NOTHING, ONE_CREATE, runStart, sentOf } from '../helpers/start-checks.mjs';
import { createStartWorld, HOUR, START } from '../helpers/start-world.mjs';
import { appendRecord, assertBlocksNext, fileRecords, newHome, orderRecords, REAL, standing, stillHeld } from '../helpers/unsent-anchor.mjs';

const reopen = (t, home) => createStartWorld(t, { home, ...REAL, startAt: START + HOUR / 60 });
const release = (world, id) => world.journal.withLock(owner => world.reconciliation.release(owner, id));

function snapshot(file, copy) {
  const db = new DatabaseSync(file, { readOnly: true });
  try { db.prepare('VACUUM INTO ?').run(copy); } finally { db.close(); }
}

for (const [label, claim, history] of [
  ['both journals at the claim', true, 'empty'],
  ['the purchase journal at the claim', true, 'full'],
  ['the wallet journal at the claim', false, 'empty'],
  ['a claim and the signature alone', true, 'signed'],
  ['an issued order and the signature alone', false, 'signed'],
]) test(`an order handed to the network stays held with ${label}`, async t => {
  const home = newHome(t), file = join(home, 'wallet.sqlite'), copy = join(home, 'snapshot.sqlite');
  let purchase;
  const { world, id, saved, effects } = await runStart(t, { home, ...REAL, before(given) {
    given.on('guard.claimPreparedWrite', async run => {
      const result = await run();
      purchase = readFileSync(given.journalFile);
      snapshot(file, copy);
      return result;
    });
    given.node.mode = 'lost';
    given.node.afterApplied = () => given.stop('kill');
  } });
  assert.equal(saved.writeState, 'issued');
  assert.deepEqual(sentOf(effects), ONE_CREATE);
  assert.equal(world.node.included.length, 1);
  const records = await orderRecords(world);
  assert.ok(records.some(row => row.state === 'confirm-started'));
  await world.close();
  if (claim) writeFileSync(world.journalFile, purchase);
  if (history !== 'full') copyFileSync(copy, file);
  const next = await createStartWorld(t, { home, ...REAL, startAt: START + HOUR / 60, skipReconcileRun: true });
  if (history === 'signed') await appendRecord(next, records.find(row => row.state === 'signed'));
  await next.journal.withLock(owner => next.reconciliation.run(owner));
  if (history !== 'full') assert.deepEqual((await orderRecords(next)).map(row => row.state), history === 'signed' ? ['signed'] : []);
  async function check() {
    const current = await next.saved(id);
    assert.deepEqual(await standing(next, id), stillHeld({ writeState: claim ? 'claimed' : 'issued', heldStep: 'anchor-readback-unavailable' }));
    assert.equal(current.approval1.closed, false);
    assert.equal(current.slots['1:anchor-create'].closed, false);
    assert.deepEqual(current.held, BOTH);
    assert.deepEqual(current.debits, saved.debits);
    assert.equal(next.count('service.cancel'), 0);
    assert.equal(next.count('service.retireUnsentAgreementPlan'), 0);
    assert.deepEqual(sentOf(next.effects()), NOTHING);
  }
  await check();
  assert.equal(await release(next, id), false);
  await check();
  const repeat = await next.buy();
  assert.equal(repeat.value?.purchaseId, id, repeat.message);
  assert.equal(repeat.value.outcome.class, 'unknown');
  assert.match(repeat.value.message, /not known whether .*order record was sent/);
  assert.match(repeat.value.message, /seller was not paid/);
  assert.match(repeat.value.message, /restart this server and call dacs_buy with its purchase ID/);
  await check();
  await assertBlocksNext(next, id);
  await check();
});

const started = ['p:signed', 'p:confirm-started'], withheld = [...started, 'p:confirm-withheld'];
for (const [label, states, change, differentBytes] of [
  ['a signature held on a different pass', ['p:signed', 'q:signed-held']],
  ['a held signature for another order', ['p:signed', 'p:signed-held'], content => { content.data[1].data = {}; }],
  ['a withheld confirmation without a start', ['p:signed', 'p:confirm-withheld']],
  ['a withheld confirmation with an unreadable nonce', withheld, content => { content.nonce = 'unknown'; }],
  ['a withheld confirmation for another wallet', withheld, content => { content.from = '0x' + 'a'.repeat(64); }],
  ['a withheld confirmation for another destination', withheld, content => { content.to = '0x' + 'a'.repeat(64); }],
  ['an unknown confirmation', [...started, 'p:confirm-unknown']],
  ['a withheld confirmation for another address', withheld, content => { content.data[1].metadata.logicalAddress += '-other'; }],
  ['a withheld confirmation for another nonce', withheld, content => { content.nonce++; }],
  ['a withheld confirmation for different order data', withheld, content => { content.data[1].data = {}; }],
  ['a withheld confirmation with a different hash of the signed bytes', withheld, undefined, true],
  ['a withheld confirmation for another pass', [...started, 'q:confirm-withheld']],
]) test(`an earlier claim stays held with ${label}`, async t => {
  const home = newHome(t), { world, id } = await runStart(t, { home, ...REAL, before(given) {
    given.on('guard.claimPreparedWrite', async run => {
      const result = await run();
      given.stop('kill');
      return result;
    });
  } });
  assert.equal((await world.saved(id)).writeState, 'claimed');
  if (differentBytes) {
    const { appendUnderLock } = world.durableJournal;
    world.durableJournal.appendUnderLock = (lane, key, record) => {
      if (record.state === 'signed') record.bytes = Buffer.from(Buffer.from(record.bytes, 'base64').toString() + ' ').toString('base64');
      return appendUnderLock(lane, key, record);
    };
  }
  await fileRecords(world, id, states, { change });
  await world.close();
  const next = await reopen(t, home);
  assert.equal(await release(next, id), false);
  assert.deepEqual(await standing(next, id), stillHeld({ writeState: 'claimed', heldStep: 'anchor-readback-unavailable' }));
  await assertBlocksNext(next, id);
  assert.deepEqual(sentOf(next.effects()), NOTHING);
});

test('a matching withheld confirmation proves dispatch was withheld while the client retains its plan', async t => {
  let purchase;
  const home = newHome(t), { world, id, saved } = await runStart(t, { home, ...REAL, before(given) {
    const { appendUnderLock } = given.durableJournal;
    given.durableJournal.appendUnderLock = async (lane, key, record) => {
      const result = await appendUnderLock(lane, key, record);
      if (record.state === 'confirm-started') {
        purchase = readFileSync(given.journalFile);
        await given.guard.startSending({ phase: 'confirmTx' });
        given.stop('kill');
      }
      return result;
    };
  } });
  assert.equal(saved.writeState, 'issued');
  assert.deepEqual((await orderRecords(world)).map(row => row.state).sort(), ['confirm-started', 'confirm-withheld', 'signed']);
  await world.close();
  writeFileSync(world.journalFile, purchase);
  for (let n = 0; n < 2; n++) {
    const refusals = [];
    const next = await createStartWorld(t, { home, ...REAL, startAt: START + HOUR / 60, hooks: {
      async 'service.retireUnsentAgreementPlan'(run) {
        try { return await run(); }
        catch (error) { refusals.push(error.code); throw error; }
      },
    } }), result = await next.saved(id);
    assert.equal(result.writeState, 'unsent');
    assert.equal(next.count('service.retireUnsentAgreementPlan'), 1);
    assert.deepEqual(refusals, ['agreement_handoff_issued']);
    assert.equal(result.approval1.closed, false);
    assert.equal(next.reconciliation.heldStep(id), 'anchor-readback-unavailable');
    await assertBlocksNext(next, id);
    assert.deepEqual(result.held, BOTH);
    assert.deepEqual(result.debits, saved.debits);
    assert.deepEqual(sentOf(next.effects()), NOTHING);
    await next.close();
  }
});

test('a payment needs its purchase history even with a verified answer', async t => {
  const { world } = await import('./reconcile-fixture.mjs');
  const w = await world(t), id = await w.buy('payment'), hash = await w.pay(id);
  await w.land(id, hash);
  const history = w.ports.history, before = w.record(id, 'payment'), sent = { ...w.transport };
  w.ports.history = () => [];
  await w.run();
  assert.equal(w.gate(id), 'payment-readback-unavailable');
  assert.equal(w.entry(id).payment, 'issued');
  assert.deepEqual(w.record(id, 'payment'), before);
  w.ports.history = history;
  await w.run();
  assert.equal(w.entry(id).payment, 'done');
  assert.equal(w.record(id, 'payment').settlements.length, 1);
  assert.deepEqual(w.transport, sent);
});
