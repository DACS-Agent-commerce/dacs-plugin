// The page's store of claimed Agreement requests: what it accepts, how it saves, and what it refuses to read or remove.
import test from 'node:test';
import assert from 'node:assert/strict';
import { CREATE_DESCRIPTOR_DB_NAME, createDescriptorStore } from '../public/portal/agreement-create-descriptor.mjs';
import { createFakeIndexedDb } from './helpers/indexeddb-double.mjs';

const record = (over = {}) => ({
  operationId: 'pur_1', deliveryId: 'delivery_0000000001', requestHash: 'a1'.repeat(32), request: '{"kind":"create"}', kind: 'agreement-create',
  agreementHash: 'b2'.repeat(32), approvalRevision: `start:${'c3'.repeat(32)}`, journalCapability: 'J'.repeat(43),
  relayCapabilities: [{ capability: 'R'.repeat(43), expiresAt: '2026-12-24T12:00:00.000Z' }], confirmation: null, ...over,
});
const without = (key) => { const rest = record(); delete rest[key]; return rest; };
const reordered = (value) => Array.isArray(value) ? value.map(reordered)
  : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).reverse().map((key) => [key, reordered(value[key])])) : value;

// Counts the writes and the open connections of a database, and lets a test choose how an open ends.
function watched({ strictDurability = true } = {}) {
  const idb = createFakeIndexedDb({ strictDurability });
  const w = { idb, open: idb.open };
  w.indexedDB = { open: (...args) => w.open(...args) };
  w.openConnections = () => idb.connections.filter((c) => !c.closed).length;
  w.store = createDescriptorStore({ indexedDB: w.indexedDB });
  w.writes = () => idb.transactions.reduce((n, tx) => n + tx.writes.length, 0);
  return w;
}

test('a claimed request is saved in a strict transaction, read back whole, and an equal repeat writes nothing', async () => {
  const w = watched();
  assert.equal(CREATE_DESCRIPTOR_DB_NAME, 'dacs-create-descriptors-v1');
  assert.equal(await w.store.read('pur_1'), null);
  await w.store.commit(record());
  assert.deepEqual([...w.idb.data.keys()], [CREATE_DESCRIPTOR_DB_NAME]);
  assert.equal(w.idb.transactions.at(-1).durability, 'strict');
  assert.equal(w.writes(), 1);
  assert.deepEqual(await w.store.read('pur_1'), record());
  await w.store.commit(reordered(record()));
  assert.equal(w.writes(), 1);
  assert.equal(await w.store.read('pur_2'), null);
  assert.equal(w.openConnections(), 0);
});

test('a second record for the same purchase that differs in any value is refused and the first one stays', async () => {
  const w = watched();
  await w.store.commit(record());
  const relay = record().relayCapabilities[0];
  for (const other of [
    { journalCapability: 'K'.repeat(43) }, { relayCapabilities: [{ ...relay, expiresAt: '2026-12-24T12:00:01.000Z' }] },
    { relayCapabilities: [{ ...relay, capability: 'S'.repeat(43) }] }, { kind: 'other' }, { deliveryId: 'delivery_0000000002' },
    { requestHash: 'a2'.repeat(32) }, { request: '{"kind":"other"}' }, { agreementHash: 'b3'.repeat(32) }, { approvalRevision: `start:${'c4'.repeat(32)}` },
  ]) {
    await assert.rejects(w.store.commit(record(other)), { code: 'descriptor_conflict' });
    assert.deepEqual(await w.store.read('pur_1'), record());
  }
  assert.equal(w.writes(), 1);
  assert.equal(w.openConnections(), 0);
});

function invalidRecords() {
  const relay = record().relayCapabilities[0];
  return [
    ...Object.keys(record()).map((key) => [key, without(key)]),
    ...Object.keys(record()).map((key) => [key, { ...without(key), [`${key}2`]: record()[key] }]),
    ['extra', record({ extra: 1 })],
    ['operationId', record({ operationId: '' })], ['operationId', record({ operationId: 'p'.repeat(129) })],
    ['deliveryId', record({ deliveryId: '' })], ['deliveryId', record({ deliveryId: 'd'.repeat(129) })],
    ['requestHash', record({ requestHash: 'A1'.repeat(32) })], ['requestHash', record({ requestHash: 'a1' })],
    ['request', record({ request: '' })], ['request', record({ request: 'é'.repeat(32_769) })], ['request', record({ request: 7 })],
    ['kind', record({ kind: '' })], ['agreementHash', record({ agreementHash: '' })],
    ['approvalRevision', record({ approvalRevision: 'c3'.repeat(32) })], ['journalCapability', record({ journalCapability: 'J'.repeat(42) })],
    ['journalCapability', record({ journalCapability: '!'.repeat(43) })],
    ['relayCapabilities', record({ relayCapabilities: [] })], ['relayCapabilities', record({ relayCapabilities: [relay, relay] })],
    ['relayCapabilities', record({ relayCapabilities: [{ ...relay, more: 1 }] })], ['relayCapabilities', record({ relayCapabilities: [{ capability: relay.capability }] })],
    ['relayCapabilities', record({ relayCapabilities: [{ ...relay, capability: 'short' }] })], ['relayCapabilities', record({ relayCapabilities: relay })],
    ['relayCapabilities', record({ relayCapabilities: [{ ...relay, expiresAt: '' }] })],
    ['confirmation', record({ confirmation: {} })],
  ];
}

test('a record with a missing, extra, renamed or malformed field is refused by its name before the database opens', async () => {
  const w = watched(), cases = invalidRecords();
  for (const [field, bad] of cases) await assert.rejects(w.store.commit(bad), (error) => error instanceof TypeError && error.message.includes(field), field);
  for (const bad of [null, undefined, [], 'text']) await assert.rejects(w.store.commit(bad), TypeError);
  assert.equal(w.idb.opens, 0);
  await w.store.commit(record({ request: 'é'.repeat(32_768) }));
  assert.equal(w.writes(), 1);
});

test('nothing counts as saved without strict durability, a completed transaction or an open database', async () => {
  const lax = watched({ strictDurability: false });
  await assert.rejects(lax.store.commit(record()), { code: 'descriptor_unavailable' });
  assert.equal(await lax.store.read('pur_1'), null);
  assert.equal(lax.openConnections(), 0);

  // The transaction ends as aborted although its put had succeeded.
  const aborted = watched();
  aborted.idb.abortAt(() => true, new Error('disk full'));
  await assert.rejects(aborted.store.commit(record()), { code: 'descriptor_unavailable' });
  assert.equal(aborted.writes(), 1);
  aborted.idb.abortRule = null;
  assert.equal(await aborted.store.read('pur_1'), null);
  assert.equal(aborted.openConnections(), 0);

  for (const failing of [
    () => { throw new Error('no database'); },
    () => { const request = { error: new Error('refused') }; queueMicrotask(() => request.onerror()); return request; },
  ]) {
    const w = watched();
    w.open = failing;
    await assert.rejects(w.store.commit(record()), { code: 'descriptor_unavailable' });
    await assert.rejects(w.store.read('pur_1'), { code: 'descriptor_unavailable' });
  }
});

test('a blocked open is refused and a connection that opens afterwards is closed at once', async () => {
  const w = watched(), late = { closed: false, close() { late.closed = true; } }, request = {};
  w.open = () => { queueMicrotask(() => request.onblocked()); return request; };
  await assert.rejects(w.store.read('pur_1'), { code: 'descriptor_unavailable' });
  request.result = late;
  request.onsuccess();
  assert.equal(late.closed, true);
});

test('reading a saved request checks every descriptor field', async () => {
  const w = watched();
  await w.store.commit(record());
  const rows = w.idb.data.get(CREATE_DESCRIPTOR_DB_NAME).stores.get('descriptors').rows;
  const key = [...rows.keys()][0];
  for (const [field, damaged] of [...invalidRecords(), ['record', null], ['record', []]]) {
    rows.set(key, damaged);
    await assert.rejects(w.store.read('pur_1'), { code: 'descriptor_unreadable' }, field);
  }
  rows.set(key, record());
  assert.deepEqual(await w.store.read('pur_1'), record());
});

test('a saved record that is not whole is refused on read, on repeat and on removal, never returned', async () => {
  const w = watched();
  await w.store.commit(record());
  const rows = [...w.idb.data.get(CREATE_DESCRIPTOR_DB_NAME).stores.values()][0].rows, key = [...rows.keys()][0];
  for (const damaged of [without('journalCapability'), record({ confirmation: 1 }), record({ request: 5 })]) {
    rows.set(key, damaged);
    await assert.rejects(w.store.read('pur_1'), { code: 'descriptor_unreadable' });
    await assert.rejects(w.store.commit(record()), { code: 'descriptor_unreadable' });
    await assert.rejects(w.store.remove('pur_1', { agreement: { hash: record().agreementHash, anchorReceipt: { height: 1 } } }), { code: 'descriptor_unreadable' });
    assert.deepEqual([...w.idb.data.get(CREATE_DESCRIPTOR_DB_NAME).stores.values()][0].rows.get(key), damaged);
  }
  assert.equal(w.openConnections(), 0);
});

test('a record is removed only for its own Agreement hash with a nonempty anchor receipt', async () => {
  const w = watched(), hash = record().agreementHash, anchorReceipt = { height: 42 };
  await w.store.commit(record());
  for (const proof of [undefined, null, {}, { agreement: null }, { agreement: { hash } }, { agreement: { hash, anchorReceipt: null } },
    { agreement: { hash, anchorReceipt: {} } }, { agreement: { hash, anchorReceipt: [1] } }, { agreement: { anchorReceipt } },
    { agreement: { hash: 'd4'.repeat(32), anchorReceipt } }]) {
    await assert.rejects(w.store.remove('pur_1', proof), { code: 'descriptor_proof' });
    assert.deepEqual(await w.store.read('pur_1'), record());
  }
  await assert.rejects(w.store.remove('pur_2', { agreement: { hash, anchorReceipt } }), { code: 'descriptor_proof' });
  await w.store.remove('pur_1', { agreement: { hash, anchorReceipt } });
  assert.equal(await w.store.read('pur_1'), null);
  assert.equal(w.openConnections(), 0);
});

test('a retired delivery lets the browser remove its descriptor and a pending or unknown retirement does not', async () => {
  const w = watched();
  await w.store.commit(record());
  for (const proof of [undefined, {}, { retirement: 'pending-retirement' }, { retirement: 'retired', extra: 1 }, { retirement: null }, { retirement: 'other' }]) {
    await assert.rejects(w.store.remove('pur_1', proof), (error) => error instanceof TypeError && error.code === 'descriptor_proof');
    assert.deepEqual(await w.store.read('pur_1'), record());
  }
  await w.store.remove('pur_1', { retirement: 'retired' });
  assert.equal(w.idb.transactions.at(-1).durability, 'strict');
  assert.equal(await w.store.read('pur_1'), null);
  // Idempotent when already absent.
  await w.store.remove('pur_1', { retirement: 'retired' });
  await w.store.remove('pur_never_existed', { retirement: 'retired' });
  assert.equal(w.openConnections(), 0);
});
