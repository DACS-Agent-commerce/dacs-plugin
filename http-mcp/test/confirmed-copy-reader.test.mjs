// The plugin's chain reader with the saved copy of a confirmed payment: it reads the transfer, then the transaction, and
// answers `included` only when both agree with the copy. The copy reader is made with the database and the wallet alone.
import test from 'node:test';
import assert from 'node:assert/strict';
import './helpers/lift-purchase-hold.mjs';

const { transaction } = await import('../src/store/database.mjs');
const { confirmedCopyMatchesChain, executedPaymentMatches, osString, resultRecorded, saveConfirmedPaymentCopy } = await import('../src/wallet/confirmed-payment-copy.mjs');
const { createConfirmedCopyReader } = await import('../src/wallet/signed-relay-admission.mjs');
const { OTHER_WALLET } = await import('./helpers/relay-world.mjs');
const { payable, sendCreate, signedWorld } = await import('./helpers/signed-relay-world.mjs');
const { buildChainReader, confirmWithoutBroadcast, copyEvents, digest, grantRow, secondPurchase } = await import('./helpers/confirmed-copy-world.mjs');

const UNVERIFIED = { status: 'unavailable', reason: 'confirmed payment readback unverified' }, NO_COPY = { status: 'unavailable', reason: 'no signed copy to compare with' };

/** A confirmed payment that is on the chain and that the wallet journal doesn't hold. */
async function landed(t) {
  const s = await signedWorld(t), { p } = await confirmWithoutBroadcast(s);
  s.node.applied.set(p.tx.hash, p.tx);
  return { s, p, hash: p.tx.hash };
}

/** Counts the calls of the two reads and runs `after.transfer` once the first has answered and `after.body` in the second. */
function watched(after = {}) {
  const calls = { transfer: 0, body: 0 };
  return { calls, reads: ({ observePurchaseTransfer, getTransaction }) => ({
    observePurchaseTransfer: async (...args) => {
      calls.transfer += 1;
      const seen = await observePurchaseTransfer(...args);
      after.transfer?.();
      return seen;
    },
    getTransaction: async (...args) => {
      calls.body += 1;
      return after.body ? after.body(...args) : getTransaction(...args);
    },
  }) };
}

test('a session that ends before, between or during the two reads throws its own error each time, also when the second read answers', async (t) => {
  const { s, hash } = await landed(t);
  const ended = Object.assign(new Error('not found'), { code: 'not_found' });
  for (const [when, expected] of [['before', [0, 0]], ['between', [1, 0]], ['during', [1, 1]], ['during a read that answers', [1, 1]], ['never', [1, 1]]]) {
    let current = when !== 'before';
    const { calls, reads } = watched({ transfer: () => { if (when === 'between') current = false; },
      ...(when === 'during' && { body: async () => { current = false; throw new Error('the connection has closed'); } }),
      ...(when === 'during a read that answers' && { body: async () => { current = false; return s.node.applied.get(hash); } }) });
    const { reader } = await buildChainReader(s, { reads, assertCurrent: () => { if (!current) throw ended; } });
    const read = reader.observePurchaseTransfer(hash);
    if (when === 'never') assert.equal((await read).status, 'included');
    else await assert.rejects(read, (error) => error === ended, when);
    assert.deepEqual([calls.transfer, calls.body], expected, when);
  }
});

test('an abort before, between or during the two reads throws the abort\'s reason each time', async (t) => {
  const { s, hash } = await landed(t);
  for (const when of ['before', 'between', 'during', 'after the answer']) {
    const stop = new AbortController(), reason = new Error(`stopped ${when}`), asked = s.node.calls.length;
    if (when === 'before') stop.abort(reason);
    const { calls, reads } = watched({ transfer: () => { if (when === 'between') stop.abort(reason); },
      ...(when === 'during' && { body: async () => { stop.abort(reason); throw reason; } }),
      ...(when === 'after the answer' && { body: async () => { stop.abort(reason); return s.node.applied.get(hash); } }) });
    const { reader } = await buildChainReader(s, { reads });
    await assert.rejects(reader.observePurchaseTransfer(hash, { signal: stop.signal }), (error) => error === reason, when);
    if (when === 'before') assert.deepEqual([calls.body, s.node.calls.length], [0, asked], 'nothing was asked of the node');
  }
});

test('a second read that fails while the session is current and nothing was aborted answers unavailable', async (t) => {
  const { s, hash } = await landed(t);
  const { calls, reads } = watched({ body: async () => { throw new Error('the node did not answer'); } });
  const { reader } = await buildChainReader(s, { reads });
  assert.deepEqual(await reader.observePurchaseTransfer(hash), UNVERIFIED);
  assert.equal(calls.body, 1);
});

test('a payment settles from its copy only once the result of its block is recorded, and an answer in another form is unverified', async (t) => {
  const { s, hash } = await landed(t), PENDING = { status: 'pending', reason: 'the result of the block that includes this payment is not recorded yet' };
  const included = (extra = {}) => ({ state: 'included', blockNumber: 1, ...extra }), open = { checkedThroughBlock: 1, resultCommittedInBlock: null }, done = { checkedThroughBlock: 2, resultCommittedInBlock: 2 };
  const ask = async (answer, reads) => (await buildChainReader(s, { transactionStatus: async () => answer, ...(reads && { reads }) })).reader.observePurchaseTransfer(hash);
  const { calls, reads } = watched();
  assert.deepEqual([await ask(included(open), reads), calls.body], [PENDING, 0]);
  for (const extra of [{}, { checkedThroughBlock: 1 }, done, { ...done, checkedThroughBlock: 9 }]) assert.equal((await ask(included(extra))).status, 'included', JSON.stringify(extra));
  for (const answer of [null, 'included', [], {}, { state: 'unknown' }, { ...included(done), state: 'pending' }, { ...included(done), blockNumber: 2 }, { ...included(), blockNumber: '1' }, included({ checkedThroughBlock: 0 }),
    included({ resultCommittedInBlock: 2 }), included({ ...open, checkedThroughBlock: 2 }), included({ ...done, checkedThroughBlock: 1 }), included({ ...done, resultCommittedInBlock: 1 }),
    included({ ...done, resultCommittedInBlock: 3, checkedThroughBlock: 3 }), included({ ...done, resultCommittedInBlock: undefined }), included({ ...done, note: 'TEST' })]) {
    assert.deepEqual(await ask(answer), UNVERIFIED, JSON.stringify(answer));
  }
  const { reader } = await buildChainReader(s, { transactionStatus: async () => { throw new Error('the node did not answer'); } });
  assert.deepEqual(await reader.observePurchaseTransfer(hash), UNVERIFIED);
  await assert.rejects(buildChainReader(s, { transactionStatus: null }), TypeError);
});

test('a four-member status answer for block 0 is never recorded or pending', () => {
  assert.equal(resultRecorded({ state: 'included', blockNumber: 0, checkedThroughBlock: 1, resultCommittedInBlock: 1 }, 0), null);
  assert.equal(resultRecorded({ state: 'included', blockNumber: 0, checkedThroughBlock: 5, resultCommittedInBlock: 1 }, 0), null);
  assert.equal(resultRecorded({ state: 'included', blockNumber: 0, checkedThroughBlock: 0, resultCommittedInBlock: null }, 0), null);
  assert.equal(resultRecorded({ state: 'included', blockNumber: 0 }, 0), true);
  assert.equal(resultRecorded({ state: 'included', blockNumber: 0, checkedThroughBlock: 0 }, 0), true);
});

test('a session that ends after the transfer read asks neither the status nor the transaction', async (t) => {
  const { s, hash } = await landed(t), ended = Object.assign(new Error('not found'), { code: 'not_found' });
  let current = true, statusCalls = 0;
  const { calls, reads } = watched({ transfer: () => { current = false; } });
  const { reader } = await buildChainReader(s, {
    reads,
    assertCurrent: () => { if (!current) throw ended; },
    transactionStatus: async () => { statusCalls += 1; return { state: 'included', blockNumber: 1 }; },
  });
  await assert.rejects(reader.observePurchaseTransfer(hash), (error) => error === ended);
  assert.deepEqual([calls.transfer, statusCalls, calls.body], [1, 0, 0]);
});

test('a session that ends or an abort during the status read throws its own error, and the transaction is not read', async (t) => {
  const { s, hash } = await landed(t), ended = new Error('not found');
  for (const fails of [false, true]) {
    let current = true;
    const stop = new AbortController(), gone = watched(), aborted = watched();
    const answer = (act) => async () => { act(); if (fails) throw new Error('the connection has closed'); return { state: 'included', blockNumber: 1 }; };
    const one = await buildChainReader(s, { reads: gone.reads, assertCurrent: () => { if (!current) throw ended; }, transactionStatus: answer(() => { current = false; }) });
    await assert.rejects(one.reader.observePurchaseTransfer(hash), (error) => error === ended);
    const two = await buildChainReader(s, { reads: aborted.reads, transactionStatus: answer(() => stop.abort(ended)) });
    await assert.rejects(two.reader.observePurchaseTransfer(hash, { signal: stop.signal }), (error) => error === ended);
    assert.deepEqual([gone.calls.body, aborted.calls.body], [0, 0]);
  }
});

test('a copy reader of the database and the wallet finds each confirmed payment of that wallet by its hash, and none for another wallet or hash', async (t) => {
  const { s, p } = await landed(t), second = secondPurchase(s), { db } = s.w;
  const own = createConfirmedCopyReader({ db, wallet: s.wallet.address }), other = createConfirmedCopyReader({ db, wallet: OTHER_WALLET });
  for (const { tx } of [p, second]) {
    assert.deepEqual(own(tx.hash), tx);
    assert.equal(other(tx.hash), null);
  }
  for (const hash of ['e'.repeat(64), p.tx.hash.toUpperCase(), '', null]) assert.equal(own(hash), null);
  const { reader } = await buildChainReader(s, { confirmedCopy: other });
  assert.deepEqual(await reader.observePurchaseTransfer(p.tx.hash), NO_COPY);
});

test('a hash that the grants of two purchases name gives no copy', async (t) => {
  const { s, p, hash } = await landed(t), copy = createConfirmedCopyReader({ db: s.w.db, wallet: s.wallet.address });
  assert.deepEqual(copy(hash), p.tx);
  secondPurchase(s, { tx: p.tx });
  assert.equal(copy(hash), null);
  const { reader } = await buildChainReader(s);
  assert.deepEqual(await reader.observePurchaseTransfer(hash), NO_COPY);
});

test('a purchase of another account gives no copy', async (t) => {
  const { s, p, hash } = await landed(t), { db } = s.w, copy = createConfirmedCopyReader({ db, wallet: s.wallet.address });
  db.prepare("INSERT INTO accounts (id, auth_issuer, auth_subject, created_at) VALUES ('acct-other', 'wallet', 'acct-other', ?)").run(new Date(0).toISOString());
  for (const [account, expected] of [['acct-other', null], ['acct-relay', p.tx]]) {
    db.prepare("UPDATE operations SET account_id=? WHERE id='purchase'").run(account);
    assert.deepEqual(copy(hash), expected, account);
  }
});

test('saved coordinates with another payer, nonce, payee or amount each give no copy', async (t) => {
  const { s, p, hash } = await landed(t), { db } = s.w, copy = createConfirmedCopyReader({ db, wallet: s.wallet.address });
  const saved = db.prepare("SELECT * FROM write_coordinates WHERE operation_id='purchase'").get();
  for (const [column, value] of Object.entries({ from_address: OTHER_WALLET, expected_nonce: saved.expected_nonce + 1, target: s.wallet.address, amount_os: `${saved.amount_os}0` })) {
    const set = db.prepare(`UPDATE write_coordinates SET ${column}=? WHERE operation_id='purchase'`);
    assert.notEqual(saved[column], value);
    set.run(value);
    assert.equal(copy(hash), null, column);
    set.run(saved[column]);
    assert.deepEqual(copy(hash), p.tx, column);
  }
});

test('a hash that another purchase with the same payer, nonce, payee and amount names gives no copy, except to the reader of its own purchase', async (t) => {
  const { s, p, hash } = await landed(t), second = secondPurchase(s), { db } = s.w, wallet = s.wallet.address;
  const copy = createConfirmedCopyReader({ db, wallet }), own = createConfirmedCopyReader({ db, wallet, operationId: 'purchase' }), { reader } = await buildChainReader(s);
  const facts = db.prepare('SELECT from_address, expected_nonce, target, amount_os FROM write_coordinates WHERE operation_id=?').get('purchase');
  const set = (values) => { for (const [column, value] of Object.entries(values)) assert.equal(db.prepare(`UPDATE write_coordinates SET ${column}=? WHERE operation_id=?`).run(value, second.id).changes, 1); };
  set({ ...facts, reported_tx_hash: null });
  assert.deepEqual(copy(hash), p.tx, 'the other purchase names no hash');
  set({ reported_tx_hash: hash });
  assert.deepEqual([copy(hash), await reader.observePurchaseTransfer(hash)], [null, NO_COPY]);
  assert.deepEqual(own(hash), p.tx);
  // The same two addresses in another form are still the same payer and payee.
  for (const form of [(value) => value.replace(/^0x/, ''), (value) => `0x${value.replace(/^0x/, '').toUpperCase()}`]) {
    set({ from_address: form(facts.from_address), target: form(facts.target) });
    assert.equal(copy(hash), null);
  }
  set({ ...facts, reported_tx_hash: hash });
  // One different fact tells the two apart, and the settlement then compares it with the purchase that asked.
  for (const [column, value] of Object.entries({ from_address: OTHER_WALLET, expected_nonce: facts.expected_nonce + 1, target: wallet, amount_os: `${facts.amount_os}0`, reported_tx_hash: 'e'.repeat(64) })) {
    set({ [column]: value });
    assert.deepEqual(copy(hash), p.tx, column);
    set({ ...facts, reported_tx_hash: hash });
    assert.equal(copy(hash), null, column);
  }
});

test('a second save for one purchase is refused and leaves the first copy, and a confirmation over a saved copy confirms nothing', async (t) => {
  const s = await signedWorld(t), p = await payable(s, await sendCreate(s)), { db, clock } = s.w;
  p.leaseId = await p.steps.lease(p.transfer);
  const save = () => saveConfirmedPaymentCopy({ db, operationId: 'purchase', capabilityHash: p.relay.capabilityHash, wallet: s.wallet.address, hash: p.tx.hash,
    canonicalHash: digest(p.tx), transaction: p.tx, now: clock.now });
  assert.throws(save, /^Error: confirmed_payment_copy_requires_transaction$/);
  assert.equal(copyEvents(db).length, 0);
  transaction(db, save);
  const first = copyEvents(db);
  assert.equal(first.length, 1);
  assert.throws(() => transaction(db, save), /^Error: confirmed_payment_copy_exists$/);
  const refused = await p.steps.confirm(p.tx);
  assert.equal(refused.status, 403, JSON.stringify(refused.body));
  assert.deepEqual([copyEvents(db), grantRow(db).confirmed_hash, s.node.confirms.filter(({ content }) => content.type === 'native')], [first, null, []]);
});

test('a save whose transaction does not fit its hashes is refused and saves nothing', async (t) => {
  const s = await signedWorld(t), p = await payable(s, await sendCreate(s)), { db, clock } = s.w, { content } = p.tx;
  const save = (tx, canonicalHash = digest(tx)) => transaction(db, () => saveConfirmedPaymentCopy({ db, operationId: 'purchase', capabilityHash: p.relay.capabilityHash,
    wallet: s.wallet.address, hash: p.tx.hash, canonicalHash, transaction: tx, now: clock.now }));
  for (const [label, ...given] of [['another hash', { ...p.tx, hash: 'e'.repeat(64) }], ['another nonce', { ...p.tx, content: { ...content, nonce: content.nonce + 1 } }],
    ['its members in another order', { ...p.tx, content: Object.fromEntries(Object.entries(content).reverse()) }],
    ['another signature', { ...p.tx, signature: { ...p.tx.signature, data: '00'.repeat(64) } }, digest(p.tx)]]) {
    assert.throws(() => save(...given), /^Error: confirmed_payment_copy_mismatch$/, label);
    assert.equal(copyEvents(db).length, 0, label);
  }
  save(p.tx);
  assert.deepEqual(copyEvents(db).map(({ data }) => JSON.parse(data).transaction), [p.tx]);
});

test('a transaction that names another block than the transfer, isn\'t confirmed or has a further envelope answers unavailable', async (t) => {
  const { s, hash } = await landed(t);
  for (const [label, changed, expected] of [['the same block', {}, 'included'], ['another block', { blockNumber: 2 }, 'unavailable'], ['another status', { status: 'included' }, 'unavailable'],
    ['another hash', { hash: 'e'.repeat(64) }, 'unavailable'], ['a further envelope', { response: {} }, 'unavailable']]) {
    const { reads } = watched({ body: async () => ({ ...s.node.applied.get(hash), status: 'confirmed', blockNumber: 1, ...changed }) });
    const { reader } = await buildChainReader(s, { reads });
    assert.equal((await reader.observePurchaseTransfer(hash)).status, expected, label);
  }
});

test('each fact of the observation and of the transaction is compared on its own', async (t) => {
  const { s, p, hash } = await landed(t);
  let seen, body;
  const { reader } = await buildChainReader(s, { reads: ({ observePurchaseTransfer, getTransaction }) => ({
    observePurchaseTransfer: async (...args) => (seen = await observePurchaseTransfer(...args)), getTransaction: async (...args) => (body = await getTransaction(...args)) }) });
  const answered = await reader.observePurchaseTransfer(hash);
  assert.equal(answered.status, 'included');
  assert.equal(answered, seen, 'the client finds the transaction it verified only through its own observation, never through a copy');
  // Keep the included observation and node body identical. Only the saved copy differs.
  const changedCopy = { ...p.tx, content: { ...p.tx.content, timestamp: p.tx.content.timestamp + 1 } };
  const mismatch = await buildChainReader(s, { confirmedCopy: () => changedCopy,
    reads: () => ({ observePurchaseTransfer: async () => seen, getTransaction: async () => body }) });
  assert.deepEqual(await mismatch.reader.observePurchaseTransfer(hash), { status: 'unavailable', reason: 'confirmed payment readback unverified' });
  const matches = (seenChange = {}, bodyChange = {}, contentChange = {}) => confirmedCopyMatchesChain({ hash, seen: { ...seen, ...seenChange },
    body: { ...body, content: { ...body.content, ...contentChange }, ...bodyChange }, copy: { ...p.tx, content: { ...p.tx.content, ...contentChange } } });
  assert.equal(matches(), true);
  for (const change of [{ status: 'pending' }, { execution: 'failed' }, { execution: undefined }, { txHash: 'e'.repeat(64) }, { blockNumber: 2 }, { includedAt: undefined }, { includedAt: -1 },
    { includedAt: '1' }, { nonce: 3 }, { nonce: '2' }, { amountOs: '1' }, { amountOs: Number(seen.amountOs) }, { payer: OTHER_WALLET }, { payee: s.wallet.address }]) {
    assert.equal(matches(change), false, JSON.stringify(change));
  }
  // A value that both reads give in the same wrong form is refused as well.
  for (const blockNumber of [-1, 1.5, '1', undefined]) assert.equal(matches({ blockNumber }, { blockNumber }), false, `block ${blockNumber}`);
  assert.equal(matches({ nonce: 1.5 }, {}, { nonce: 1.5 }), false, 'a nonce that is no whole number');
  assert.equal(matches({ amountOs: null }, {}, { amount: '-1' }), false, 'an amount that is no decimal');
  for (const missing of [null, [], 'text']) {
    assert.equal(confirmedCopyMatchesChain({ hash, seen, body: missing, copy: p.tx }), false);
    assert.equal(confirmedCopyMatchesChain({ hash, seen: missing, body, copy: p.tx }), false);
    assert.equal(confirmedCopyMatchesChain({ hash, seen, body, copy: { content: missing } }), false);
  }
  assert.equal(confirmedCopyMatchesChain({ hash, seen, body, copy: null }), false);
});

test('a transaction in the node\'s projected form matches the copy, and every other form of a number or hash does not', async (t) => {
  const { s, p, hash } = await landed(t), { content } = p.tx;
  const fees = (change) => ({ transaction_fee: { ...content.transaction_fee, ...change } }), edits = (change) => ({ gcr_edits: content.gcr_edits.map((edit) => ({ ...edit, ...change(edit) })) });
  const projected = { nonce: String(content.nonce), timestamp: String(content.timestamp), amount: Number(content.amount),
    ...fees({ network_fee: Number(content.transaction_fee.network_fee), rpc_fee: 0, additional_fee: 0 }), ...edits(() => ({ txhash: hash })) };
  const answer = async (change) => {
    const { reads } = watched({ body: async () => ({ ...p.tx, status: 'confirmed', blockNumber: 1, content: { ...content, ...change } }) });
    const { reader } = await buildChainReader(s, { reads });
    return (await reader.observePurchaseTransfer(hash)).status;
  };
  for (const member of Object.keys(projected)) assert.equal(await answer({ [member]: projected[member] }), 'included', member);
  assert.equal(await answer(projected), 'included');
  for (const [label, change] of Object.entries({
    'a nonce with a leading zero': { nonce: `0${content.nonce}` }, 'another nonce': { nonce: String(content.nonce + 1) }, 'another timestamp': { timestamp: String(content.timestamp + 1) },
    'another amount': { amount: Number(content.amount) + 1 }, 'another fee': fees({ rpc_fee: 1 }), 'a reference block as text': { reference_block: String(content.reference_block) },
    'another hash in the edits': edits(() => ({ txhash: 'e'.repeat(64) })), 'the edits\' text amounts as numbers': edits(({ amount }) => ({ amount: Number(amount) })), 'the edits\' number amounts as text': edits(({ amount }) => ({ amount: String(amount) })),
    'one edit fewer': { gcr_edits: content.gcr_edits.slice(1) }, 'a further member': { memo: '' },
  })) assert.equal(await answer(change), 'unavailable', label);

  // The node double answers both reads in the projected form.
  s.node.applied.set(hash, { ...p.tx, content: { ...content, ...projected } });
  const { reader } = await buildChainReader(s);
  assert.equal((await reader.observePurchaseTransfer(hash)).status, 'included');
});

test('a negative zero is neither an amount nor a projected zero', () => {
  assert.deepEqual([osString(0), osString(-0), osString('0'), osString('-0'), osString(2), osString(-1), osString(0.5)], ['0', null, '0', null, '2000000000', null, null]);
  assert.equal(executedPaymentMatches({ amount: 0 }, { amount: '0' }, 'e'.repeat(64)), true);
  assert.equal(executedPaymentMatches({ amount: -0 }, { amount: '0' }, 'e'.repeat(64)), false);
});

test('a list does not match an object, and an own __proto__ member is compared as a key on each side', () => {
  const hash = 'e'.repeat(64), withProto = (value) => JSON.parse(`{"__proto__":${JSON.stringify(value)}}`);
  assert.equal(Object.hasOwn(withProto(1), '__proto__'), true);
  assert.equal(executedPaymentMatches(['a'], { 0: 'a' }, hash), false);
  assert.equal(executedPaymentMatches({ 0: 'a' }, ['a'], hash), false);
  assert.equal(executedPaymentMatches([], {}, hash), false);
  assert.equal(executedPaymentMatches({}, [], hash), false);
  assert.equal(executedPaymentMatches(withProto(1), {}, hash), false);
  assert.equal(executedPaymentMatches({}, withProto(1), hash), false);
  assert.equal(executedPaymentMatches(withProto(1), { a: 1 }, hash), false);
  assert.equal(executedPaymentMatches({ a: 1 }, withProto(1), hash), false);
  assert.equal(executedPaymentMatches(withProto(1), withProto(2), hash), false);
  assert.equal(executedPaymentMatches(withProto(1), withProto(1), hash), true);
});
