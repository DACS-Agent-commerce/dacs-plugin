import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { hold } from '../helpers/wallet-end.mjs';

test('wallet and purchase evidence must all name the recorded order before a close', async t => {
  const { world, id, restart, check } = await hold(t);
  const { db, durableJournal, address } = world;
  const { network, domain, seller, price } = world.readers.operation(id).terms;
  const key = JSON.stringify([network, domain.chainIdentity, address]);
  const { expectedNonce } = world.readers.history(id).find(row => row.type === 'payment_handoff').data;
  async function held(name) {
    await assert.rejects(world.payDriver.endUnclaimed(), error => error.details?.operationId === id, name);
    await check(world);
  }
  const sql = [
    ['UPDATE write_coordinates SET reported_tx_hash = ? WHERE operation_id = ?', 'd'.repeat(64), null],
    ['UPDATE write_coordinates SET observation = ? WHERE operation_id = ?', '{}', null],
    ['UPDATE write_coordinates SET expected_nonce = ? WHERE operation_id = ?', expectedNonce + 1, expectedNonce],
    ['UPDATE write_coordinates SET network = ? WHERE operation_id = ?', 'other', network],
    ['UPDATE write_coordinates SET from_address = ? WHERE operation_id = ?', 'other', address],
    ['UPDATE approvals SET signer_address = ? WHERE operation_id = ?', 'other', address],
    ['UPDATE stdio_saved_purchases SET purchase_id = ? WHERE purchase_id = ?', 'missing', id],
    ["UPDATE operation_events SET seq = ? WHERE type = 'payment_handoff' AND operation_id = ?", 999, world.readers.history(id).find(row => row.type === 'payment_handoff').seq],
  ];
  for (const [statement, change, prior] of sql) {
    const edit = db.prepare(statement);
    assert.equal(edit.run(change, id).changes, 1);
    let refusal;
    if (change === 'missing') world.on('walletEnding.end', async run => {
      try { return await run(); } catch (error) { refusal = error; throw error; }
    });
    try { await held(statement); } finally { edit.run(prior, change === 'missing' ? change : id); }
    if (change === 'missing') {
      world.on('walletEnding.end');
      assert.equal(refusal?.message, 'wallet_close_unproven');
    }
  }
  const original = readFileSync(world.journalFile);
  for (const change of [
    doc => { doc.active = id; },
    doc => { doc.useIntents[id]['2:payment'].originalRequestHash = 'f'.repeat(64); },
    doc => { delete doc.useIntents[id]['2:approval-proof']; },
    doc => { doc.reservations.find(row => row.stage === 'payment').binding.reservedWriteId = 'other'; },
  ]) {
    const journal = JSON.parse(original);
    change(journal);
    writeFileSync(world.journalFile, JSON.stringify(journal));
    try { await assert.rejects(world.payDriver.endUnclaimed()); } finally { writeFileSync(world.journalFile, original); }
    await check(world);
  }
  const rows = await durableJournal.entries();
  const [signedKey, signed] = rows.find(([, row]) => row.kind === 'create' && row.state === 'signed');
  const { requestHash, nativeAddress } = world.readers.history(id).find(row => row.type === 'protocol_wallet_anchor_claimed').data;
  const ownKey = 'sr2/wallet/' + JSON.stringify([network, domain.chainIdentity, address, nativeAddress]);
  const { payload } = db.prepare('SELECT payload FROM write_coordinates WHERE operation_id = ?').get(id);
  const dispatch = { lane: world.laneKey, state: 'dispatch-started', kind: 'native',
    bytes: Buffer.from(payload).toString('base64'), artifactHash: createHash('sha256').update(payload).digest('hex') };
  const earlier = await durableJournal.get(ownKey);
  assert.equal(earlier.stage, 'key-called');
  assert.ok(earlier.nonce > 0 && earlier.nonce < expectedNonce);
  const marks = [
    ['devnet/transfer-claims/' + key, { transferClaims: 'dacs-chatgpt-plugin/native-transfer-claims/v1', claims: [{ nonce: expectedNonce, to: seller.payee, amountOs: price.amountOs, payloadDigest: 'a'.repeat(64), leaseId: 'earlier', expiresAt: new Date(0).toISOString() }] },
      { transferClaims: 'dacs-chatgpt-plugin/native-transfer-claims/v1', claims: [] }],
    ['test/key', { stage: 'key-called', nonce: expectedNonce }],
    ['test/only-earlier-nonce', { stage: 'key-called', nonce: expectedNonce - 1 }],
    ...['requestId', 'hash', 'requestHash', 'nonce', 'referenceBlock'].map(field => {
      const row = { ...earlier };
      delete row[field];
      return ['test/earlier-without-' + field, row];
    }),
    ['test/earlier-bad-hash', { ...earlier, hash: 'unknown' }],
    ['test/earlier-bad-request', { ...earlier, requestId: '' }],
    ['test/earlier-zero-nonce', { ...earlier, nonce: 0 }],
    ['test/key-without-nonce', { stage: 'key-called', requestHash }],
    ['test/taken-without-nonce', { stage: 'request-taken', requestHash, requestId: 'earlier' }],
    ['test/taken-without-id', { stage: 'request-taken', requestHash, nonce: expectedNonce - 1 }],
    ['test/closed-without-proof', { stage: 'key-closed', requestHash }],
    [ownKey, { stage: 'key-closed', requestHash }, await durableJournal.get(ownKey)],
    ['test/signature', { operationId: id, artifactHash: 'a'.repeat(64), state: 'signed', kind: 'native' }],
    ['test/dispatch', { operationId: id, artifactHash: 'a'.repeat(64), state: 'dispatch', kind: 'native' }],
    ['test/dispatch-bytes', dispatch],
    ['test/dispatch-hash', { ...dispatch, bytes: signed.bytes }],
    ['test/dispatch-encoding', { ...dispatch, bytes: signed.bytes + '!', artifactHash: signed.artifactHash }],
    [signedKey, { ...signed, passId: 'another' }, signed],
    [signedKey, { ...signed, bytes: Buffer.from(JSON.stringify({ content: { type: 'storage' } })).toString('base64') }, signed],
  ];
  for (const [name, row, prior = {}] of marks) {
    await durableJournal.put(name, row);
    try { await held(name); } finally { await durableJournal.put(name, prior); }
  }
  world.ops.record(id, 'protocol_native_wallet_guard_issued', { nonce: expectedNonce });
  await held('guard');
  const next = await restart();
  await assert.rejects(next.payDriver.endUnclaimed());
  await check(next);
});

test('an unread payer write and a node read error both leave the proof available for a later attempt', async t => {
  const { world, restart, repeat, check } = await hold(t);
  const nonce = world.node.nonce;
  Object.defineProperty(world.node, 'nonce', { get() { throw new Error('unavailable'); }, configurable: true });
  await repeat(world);
  Object.defineProperty(world.node, 'nonce', { value: nonce, writable: true });
  await check(world, { calls: 1 });
  const retained = await world.durableJournal.get(world.laneKey);
  assert.equal(retained.stage, 'observed');
  await world.durableJournal.put(world.laneKey, { ...retained, stage: 'pending' });
  await repeat(world);
  await check(world, { calls: 2 });
  await world.durableJournal.put(world.laneKey, retained);
  const next = await restart();
  await repeat(next);
  await check(next, { calls: 1, entries: 1, checked: 1, cancelled: 1, released: true });
});

test('native signature and dispatch records on the payer lane stay on readback', async t => {
  const { createEffectHistoryReader } = await import('@kynesyslabs/dacs-client/wallet/effect-history');
  const { world, id, restart, check } = await hold(t);
  const history = createEffectHistoryReader(world.durableJournal);
  const { payload } = world.db.prepare('SELECT payload FROM write_coordinates WHERE operation_id = ?').get(id);
  const bytes = Buffer.from(payload), artifactHash = createHash('sha256').update(bytes).digest('hex');
  const common = { lane: world.laneKey, operationId: id, passId: 'p3', artifactHash, kind: 'native' };
  for (const row of [{ state: 'signed', bytes: bytes.toString('base64') }, { state: 'dispatch-started' }]) {
    const key = `eb/${encodeURIComponent(world.laneKey)}/${artifactHash}/p3/${row.state}`;
    await world.durableJournal.withWalletLock(world.laneKey, () => world.durableJournal.appendUnderLock(world.laneKey, key, { ...common, ...row }));
    assert.equal((await history.readOperation({ lane: world.laneKey, operationId: id })).at(-1).state, row.state);
    await assert.rejects(world.payDriver.endUnclaimed());
    await check(world);
  }
  const next = await restart();
  await assert.rejects(next.payDriver.endUnclaimed());
  await check(next);
});
