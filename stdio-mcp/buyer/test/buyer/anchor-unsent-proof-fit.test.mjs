// A closed unsent order record frees the wallet after a restart only when its saved proof fits the purchase, its claim, the wallet, the network and
// the order's bytes, and the whole wallet history has no sign of a signature. Every other case holds, and the refusal says that it is for good.
import assert from 'node:assert/strict';
import { cpSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import { atDispatch, BOTH, coded, NOTHING, runStart, sentOf } from '../helpers/start-checks.mjs';
import { createStartWorld, HOUR, START } from '../helpers/start-world.mjs';
import { assertBlocksNext, buyNext, documentOf, endUnsigned, FAULTS, fileRecords, newHome, REAL, RECORD, released, standing } from '../helpers/unsent-anchor.mjs';

const { walletBlockedText } = await import('../../src/purchase-gates.mjs');
const reopen = (t, home, more) => createStartWorld(t, { home, startAt: START + HOUR / 60, ...REAL, ...more });
const copyDir = (t, from) => { const home = newHome(t); cpSync(from, home, { recursive: true, filter: path => !path.includes('/holders') }); return home; };
/** Change the files of a closed purchase in a copy, open the wallet again and require that the order record still holds it. */
async function assertHeld(t, { home: seed, id, debits }, change) {
  const home = copyDir(t, seed);
  await change(home);
  const world = await reopen(t, home);
  assert.deepEqual([await standing(world, id), sentOf(world.effects())], [{ ...released(), heldStep: 'anchor-readback-unavailable' }, NOTHING]);
  await assertBlocksNext(world, id);
  assert.deepEqual([(await buyNext(world)).message, (await world.saved(id)).debits, world.pages], [walletBlockedText(id, 'anchor', false, true), debits, []]);
  await world.close();
}

test('a saved proof that does not fit in one binding, or is missing as in an older slot, keeps the wallet held', async t => {
  const seed = await endUnsigned(t, FAULTS.connection), { id } = seed, other = 'a'.repeat(64), { unsigned } = documentOf(seed.home).useIntents[id][RECORD];
  const bindings = { purchaseId: `${id}x`, bindingHash: other, requestHash: other, originalRequestHash: other, storageAddress: `stor-${other}`, wallet: `0x${other}`, walletJournalId: other.slice(32), network: 'other-network', chainIdentity: 'other-chain' };
  assert.deepEqual(Object.keys(bindings).sort(), Object.keys(unsigned).sort());
  await t.test('control: the unchanged copy is free', async t => { const world = await reopen(t, copyDir(t, seed.home)); assert.deepEqual(await standing(world, id), released()); await world.close(); });
  const inSlot = change => home => { const document = documentOf(home); change(document.useIntents[id][RECORD]); writeFileSync(`${home}/wallet.purchases.json`, JSON.stringify(document)); };
  for (const [name, value] of Object.entries(bindings)) await t.test(name, t => assertHeld(t, seed, inSlot(slot => { slot.unsigned[name] = value; })));
  await t.test('the bytes named by the slot', t => assertHeld(t, seed, inSlot(slot => { slot.originalRequestHash = other; })));
  await t.test('the digest of the CREATE', t => assertHeld(t, seed, inSlot(slot => { slot.clientRequestHash = other; })));
  await t.test('an older proof without the digest', t => assertHeld(t, seed, inSlot(slot => { delete slot.clientRequestHash; })));
  await t.test('no proof', t => assertHeld(t, seed, inSlot(slot => { delete slot.unsigned; })));
});

function changeClaim(world, field, value) {
  const { id } = world.newest(), { seq, data } = world.readers.history(id).find(row => row.type === 'protocol_wallet_anchor_claimed');
  assert.ok(data[field] && data[field] !== value);
  world.db.prepare('UPDATE operation_events SET data = ? WHERE operation_id = ? AND seq = ?').run(JSON.stringify({ ...data, [field]: value }), id, seq);
}

test('the client claim must name the same request and native address before closing and on restart', async t => {
  const seed = await endUnsigned(t, FAULTS.connection);
  for (const field of ['requestHash', 'nativeAddress']) for (const value of [undefined, (field === 'nativeAddress' ? 'stor-' : '') + 'e'.repeat(64)]) {
    const name = `${value ? 'different' : 'missing'} ${field}`;
    await t.test(`open, ${name}`, async t => {
      const { world, id, saved, effects } = await runStart(t, { ...REAL, before: w => atDispatch(w, () => {
        changeClaim(w, field, value);
        throw coded('connection_gone');
      }) });
      assert.deepEqual([saved.held, saved.slots[RECORD].closed, saved.slots[RECORD].unsigned, sentOf(effects)], [BOTH, false, undefined, NOTHING]);
      await assertBlocksNext(world, id);
      assert.deepEqual((await world.saved(id)).debits, saved.debits);
    });
    await t.test(`closed, ${name}`, t => assertHeld(t, seed, async home => {
      const world = await reopen(t, home, { skipReconcileRun: true });
      changeClaim(world, field, value);
      await world.close();
    }));
  }
});

test('a fitting proof keeps the wallet held while the wallet history shows any sign of a signature or cannot be read whole', async t => {
  const seed = await endUnsigned(t, FAULTS.connection), { id, claimed } = seed, { storageAddress, wallet, network, chainIdentity } = documentOf(seed.home).useIntents[id][RECORD].unsigned;
  const change = work => async home => { const world = await reopen(t, home, { skipReconcileRun: true }); await work(world); await world.close(); };
  // The journal kept the bytes of the record only until it was closed.
  const filed = (states, more) => change(world => fileRecords({ ...world, saved: async () => ({ slots: claimed[id] }) }, id, states, more));
  const keyRow = row => change(({ durableJournal }) => durableJournal.put(`sr2/wallet/${JSON.stringify([network, chainIdentity, wallet, storageAddress])}`, row));
  const requestHash = documentOf(seed.home).useIntents[id][RECORD].clientRequestHash;
  const taken = { stage: 'request-taken', requestHash, requestId: '01234567-89ab-4cde-8123-456789abcdef', nonce: JSON.parse(claimed[id][RECORD].originalRequest).params[0].transaction.content.nonce };
  for (const field of ['requestId', 'nonce', 'requestHash']) {
    const row = { ...taken };
    delete row[field];
    await t.test(`a taken request without ${field}`, t => assertHeld(t, seed, keyRow(row)));
  }
  for (const [name, work] of Object.entries({
    'a closed key without a digest': keyRow({ stage: 'key-closed' }),
    'a closed key for another request': keyRow({ stage: 'key-closed', requestHash: 'a'.repeat(64) }),
    'a taken request for another nonce': keyRow({ ...taken, nonce: taken.nonce + 1 }),
    'a taken request without an ID': keyRow({ ...taken, requestId: '' }),
    'signed bytes': filed(['p1:signed']),
    'a request that was withheld': filed(['p1:signed', 'p1:confirm-started', 'p1:confirm-withheld']),
    'a started request without its bytes': filed(['p1:confirm-started']),
    'signed bytes that nobody can read': filed(['p1:signed'], { bytes: Buffer.from('no transaction').toString('base64') }),
    // The client saves this row before it calls the key, and the signed bytes only after it.
    'a call of the key': change(({ durableJournal }) => durableJournal.put(`sr2/wallet/${JSON.stringify([network, chainIdentity, wallet, storageAddress])}`, { stage: 'key-called', requestHash: 'a'.repeat(64), nonce: 1 })),
  })) await t.test(name, t => assertHeld(t, seed, work));
  await t.test('a history that fails', async t => {
    const world = await reopen(t, copyDir(t, seed.home), { skipReconcileRun: true, historyPort: () => { throw Object.assign(new Error('journal-integrity'), { code: 'journal-integrity' }); } });
    await assert.rejects(world.journal.withLock(owner => world.reconciliation.run(owner)), { code: 'journal-integrity' });
    const next = await buyNext(world);
    assert.notEqual(next.code, null);
    assert.deepEqual([next.sent, world.pages], [NOTHING, []]);
  });
});
