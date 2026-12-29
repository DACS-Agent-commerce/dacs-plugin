// A closed unsent order record frees the wallet after a restart only when its saved proof fits the purchase, its claim, the wallet, the network and
// the order's bytes, and the whole wallet history has no sign of a signature. Every other case holds, and the refusal says that it is for good.
import assert from 'node:assert/strict';
import { cpSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import { NOTHING, sentOf } from '../helpers/start-checks.mjs';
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
  await t.test('no proof', t => assertHeld(t, seed, inSlot(slot => { delete slot.unsigned; })));
});

test('a fitting proof keeps the wallet held while the wallet history shows any sign of a signature or cannot be read whole', async t => {
  const seed = await endUnsigned(t, FAULTS.connection), { id, claimed } = seed, { storageAddress, wallet, network, chainIdentity } = documentOf(seed.home).useIntents[id][RECORD].unsigned;
  const change = work => async home => { const world = await reopen(t, home, { skipReconcileRun: true }); await work(world); await world.close(); };
  // The journal kept the bytes of the record only until it was closed.
  const filed = (states, more) => change(world => fileRecords({ ...world, saved: async () => ({ slots: claimed[id] }) }, id, states, more));
  for (const [name, work] of Object.entries({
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
