// Verifies how createPaymentNotes handles damaged entries, missing entries,
// valid entries, and blocked storage.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPaymentNotes } from '../public/portal/payment-notes.mjs';

const ID = 'order-example';
const KEY = `dacs:payment:${ID}`;
const HASH = `0x${'ab'.repeat(32)}`;

function makeStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    raw: (key = KEY) => (map.has(key) ? map.get(key) : null),
    api: {
      getItem: (key) => (map.has(key) ? map.get(key) : null),
      setItem: (key, value) => { map.set(key, String(value)); },
      removeItem: (key) => { map.delete(key); },
    },
  };
}

function makeLocks() {
  return {
    request: (_name, _options, callback) => Promise.resolve(callback({})),
  };
}

const DAMAGED_FORMS = [
  ['broken JSON', '{bad'],
  ['open brace', '{'],
  ['undefined token', 'undefined'],
  ['NaN token', 'NaN'],
  ['null', 'null'],
  ['false', 'false'],
  ['true', 'true'],
  ['zero', '0'],
  ['number', '1'],
  ['empty text', ''],
  ['empty JSON string', '""'],
  ['plain JSON string', '"text"'],
  ['empty list', '[]'],
  ['list with valid note inside', JSON.stringify([{ nonce: 7, txHash: null }])],
  ['empty object', '{}'],
  ['object missing txHash', JSON.stringify({ nonce: 7 })],
  ['object missing nonce', JSON.stringify({ txHash: null })],
  ['object with empty nonce', JSON.stringify({ nonce: '', txHash: null })],
  ['object with negative nonce', JSON.stringify({ nonce: -1, txHash: null })],
  ['object with fractional nonce', JSON.stringify({ nonce: 1.5, txHash: null })],
  ['object with null nonce', JSON.stringify({ nonce: null, txHash: null })],
  ['object with boolean nonce', JSON.stringify({ nonce: true, txHash: null })],
  ['object with object nonce', JSON.stringify({ nonce: {}, txHash: null })],
  ['object with empty txHash', JSON.stringify({ nonce: 7, txHash: '' })],
  ['object with boolean txHash', JSON.stringify({ nonce: 7, txHash: false })],
  ['object with numeric txHash', JSON.stringify({ nonce: 7, txHash: 123 })],
  ['object with object txHash', JSON.stringify({ nonce: 7, txHash: {} })],
];

for (const [label, rawValue] of DAMAGED_FORMS) {
  test(`damaged payment note (${label}) is treated as unknown, refuses asks, resists overwrite, and can be cleared`, async () => {
    const store = makeStorage({ [KEY]: rawValue });
    const notes = createPaymentNotes(() => store.api, makeLocks);
    let walletCalls = 0;
    let beforeCalls = 0;

    const read = notes.read(ID);
    assert.ok(read && typeof read === 'object', 'read returns a note object');
    assert.equal(read.txHash, null, 'damaged note has no txHash');
    assert.equal(read.nonce, null, 'damaged note has no nonce');

    assert.throws(() => notes.refuseNoted(ID), {
      code: 'payment_noted',
      outcomeUnknown: true,
      notAsked: true,
    });

    await assert.rejects(
      () => notes.once(ID, 9, async () => { walletCalls += 1; return HASH; }, () => { beforeCalls += 1; }),
      {
        code: 'payment_noted',
        outcomeUnknown: true,
        notAsked: true,
      },
    );
    assert.equal(walletCalls, 0);
    assert.equal(beforeCalls, 0);
    assert.equal(store.raw(), rawValue, 'once does not overwrite a damaged entry');

    notes.write(ID, { nonce: 9, txHash: HASH });
    assert.equal(store.raw(), rawValue, 'write does not overwrite a damaged entry');
    assert.equal(notes.read(ID).txHash, null);

    notes.clear(ID);
    assert.equal(store.raw(), null, 'clear removes a damaged entry');
    assert.equal(notes.read(ID), null);
  });
}

test('only a missing entry counts as no note, and valid notes update normally', async () => {
  const store = makeStorage();
  const notes = createPaymentNotes(() => store.api, makeLocks);
  let walletCalls = 0;

  assert.equal(notes.read(ID), null);
  assert.doesNotThrow(() => notes.refuseNoted(ID));

  const answer = await notes.once(ID, 7, async () => {
    walletCalls += 1;
    assert.deepEqual(JSON.parse(store.raw()), { nonce: 7, txHash: null });
    return HASH;
  });
  assert.equal(answer, HASH);
  assert.equal(walletCalls, 1);

  notes.write(ID, { nonce: 7, txHash: HASH });
  assert.deepEqual(notes.read(ID), { nonce: 7, txHash: HASH });

  await assert.rejects(() => notes.once(ID, 8, async () => { walletCalls += 1; }), {
    code: 'payment_noted',
    outcomeUnknown: true,
    notAsked: true,
  });
  assert.equal(walletCalls, 1);

  for (const valid of [
    { nonce: 0, txHash: null },
    { nonce: 'n1', txHash: null },
    { nonce: 7, txHash: HASH },
  ]) {
    const s = makeStorage({ [KEY]: JSON.stringify(valid) });
    const n = createPaymentNotes(() => s.api, makeLocks);
    assert.deepEqual(n.read(ID), valid);
    let calls = 0;
    await assert.rejects(() => n.once(ID, 9, async () => { calls += 1; }), {
      code: 'payment_noted',
      outcomeUnknown: true,
      notAsked: true,
    });
    assert.equal(calls, 0);
  }
});

test('blocked storage behaves as before', async () => {
  const throwingStorage = () => { throw new Error('storage blocked'); };
  const notes = createPaymentNotes(throwingStorage, makeLocks);
  let walletCalls = 0;

  assert.equal(notes.read(ID), null);
  assert.doesNotThrow(() => notes.refuseNoted(ID));
  await assert.rejects(() => notes.once(ID, 7, async () => { walletCalls += 1; }), {
    code: 'payment_not_recorded',
    notAsked: true,
  });
  assert.equal(walletCalls, 0);

  notes.write(ID, { nonce: 7, txHash: null });
  assert.deepEqual(notes.read(ID), { nonce: 7, txHash: null });
  assert.throws(() => notes.refuseNoted(ID), { code: 'payment_noted', outcomeUnknown: true, notAsked: true });
  notes.clear(ID);
  assert.equal(notes.read(ID), null);
});

for (const [label, returned] of [
  ['broken JSON', '{bad'],
  ['null', 'null'],
  ['empty list', '[]'],
  ['missing txHash', JSON.stringify({ nonce: 7 })],
]) {
  test(`once refuses with payment_not_recorded when storage returns ${label} on read-back`, async () => {
    const inner = new Map();
    const api = {
      getItem: (key) => (key === KEY && inner.has(key) ? returned : (inner.has(key) ? inner.get(key) : null)),
      setItem: (key, value) => { inner.set(key, String(value)); },
      removeItem: (key) => { inner.delete(key); },
    };
    const notes = createPaymentNotes(() => api, makeLocks);
    let walletCalls = 0;

    await assert.rejects(
      () => notes.once(ID, 7, async () => { walletCalls += 1; return HASH; }),
      { code: 'payment_not_recorded', notAsked: true },
    );
    assert.equal(walletCalls, 0);
    assert.equal(inner.has(KEY), false, 'clear removes the stored entry after failed read-back');
  });
}

test('a held note is kept and updated with its hash when storage is damaged later', async () => {
  const store = makeStorage();
  const notes = createPaymentNotes(() => store.api, makeLocks);

  notes.write(ID, { nonce: 7, txHash: null });
  assert.deepEqual(notes.read(ID), { nonce: 7, txHash: null });

  store.api.setItem(KEY, '{bad');
  assert.deepEqual(notes.read(ID), { nonce: 7, txHash: null }, 'read returns the held note over damaged storage');

  notes.write(ID, { nonce: 7, txHash: HASH });
  assert.equal(store.raw(), '{bad', 'write leaves the damaged stored entry untouched');
  assert.deepEqual(notes.read(ID), { nonce: 7, txHash: HASH }, 'read returns the updated held note with its hash');

  let walletCalls = 0;
  await assert.rejects(() => notes.once(ID, 8, async () => { walletCalls += 1; }), {
    code: 'payment_noted',
    outcomeUnknown: true,
    notAsked: true,
  });
  assert.equal(walletCalls, 0);

  notes.clear(ID);
  assert.equal(store.raw(), null);
  assert.equal(notes.read(ID), null);
});
