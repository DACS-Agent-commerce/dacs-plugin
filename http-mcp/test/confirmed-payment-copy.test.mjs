// A confirmed payment keeps its exact signed transaction with the grant's confirmation, saved in the same database
// transaction. These tests confirm a payment over the real stores and the signed relay, and build the chain reader over the
// saved copy themselves: the readers of the running server and of a restart don't use the copy yet.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import './helpers/lift-purchase-hold.mjs';
import { failureProof, saveFailureCheck } from './helpers/payment-failure-proof.mjs';

const { sha256Hex } = await import('@kynesyslabs/dacs');
const { createConfirmedCopyReader, createPaymentClose, createSignedLaneReader, transferDigest } = await import('../src/wallet/signed-relay-admission.mjs');
const { RPC_PATH, START } = await import('./helpers/relay-world.mjs');
const { payable, sendCreate, signedWorld } = await import('./helpers/signed-relay-world.mjs');
const { CHAIN, COPY_EVENT, NETWORK, buildChainReader, completeTerms, confirmWithoutBroadcast, copyEvents, digest, grantRow, makePurchaseService, secondPurchase } =
  await import('./helpers/confirmed-copy-world.mjs');

function makeClosePayment(s) {
  const signedLane = createSignedLaneReader({ db: s.w.db });
  const linkGeneration = () => 'link-1';
  const accounts = { walletOwner: s.w.accounts.walletOwner, walletLinkGeneration: linkGeneration };
  return createPaymentClose({
    db: s.w.db,
    accounts,
    recovery: { get: () => ({ state: 'active', accountId: s.state.account, wallet: s.wallet.address, walletOwner: s.state.account, linkGeneration: linkGeneration(), bindingDigest: 'a'.repeat(64) }) },
    binding: () => 'a'.repeat(64),
    signedLane,
    now: s.clock.now,
    log: { warn() {} },
  });
}

test('a payment that is confirmed and not broadcast keeps its exact copy with the grant, and a chain reader over the copy answers included once it is on the chain', async (t) => {
  const s = await signedWorld(t);
  const { p } = await confirmWithoutBroadcast(s);

  const grant = grantRow(s.w.db);
  assert.equal(grant.confirmed_hash, p.tx.hash);
  assert.equal(grant.confirmed_canonical_hash, digest(p.tx));

  const saved = copyEvents(s.w.db);
  assert.equal(saved.length, 1);
  const record = JSON.parse(saved[0].data);
  assert.equal(record.confirmedHash, p.tx.hash);
  assert.equal(record.canonicalHash, digest(p.tx));
  assert.deepEqual(record.transaction, p.tx);
  assert.equal(sha256Hex(JSON.stringify(record.transaction.content)), p.tx.hash);

  // Without the transaction on the chain yet, the observation is not-found.
  const { reader, close } = await buildChainReader(s, { useRealSource: true });
  t.after(close);
  assert.equal((await reader.observePurchaseTransfer(p.tx.hash)).status, 'not-found');

  // Once the confirmed transaction appears on the chain (still absent from the wallet journal), it counts as included.
  s.node.applied.set(p.tx.hash, p.tx);
  const seen = await reader.observePurchaseTransfer(p.tx.hash);
  assert.equal(seen.status, 'included');
  assert.equal(seen.sourceDisposition, 'included');
  assert.equal(seen.txHash, p.tx.hash);
  assert.equal(seen.blockNumber, 1);

  // A grant/auth dump remains free of transaction bodies.
  const grantAuthDump = JSON.stringify(['signed_relay_grants', 'signed_relay_auth'].map((table) => s.w.db.prepare(`SELECT * FROM ${table}`).all()));
  assert.ok(!grantAuthDump.includes('transaction_fee'));
  assert.ok(!grantAuthDump.includes(JSON.stringify(p.tx)));
});

test('a chain reader built over the reopened stores matches a confirmed payment with its saved copy, and a second confirm is refused', async (t) => {
  const s = await signedWorld(t);
  const { p } = await confirmWithoutBroadcast(s);

  await s.restart();

  const grant = grantRow(s.w.db);
  assert.equal(grant.confirmed_hash, p.tx.hash);
  assert.equal(copyEvents(s.w.db).length, 1);

  s.node.applied.set(p.tx.hash, p.tx);
  const { reader, close } = await buildChainReader(s, { useRealSource: true });
  t.after(close);
  const seen = await reader.observePurchaseTransfer(p.tx.hash);
  assert.equal(seen.status, 'included');
  assert.equal(seen.sourceDisposition, 'included');
  assert.equal(seen.txHash, p.tx.hash);

  // After restart, a broadcast claim or second confirm remains refused.
  const again = await s.post(RPC_PATH, { method: 'execute', params: [{ extra: 'confirmTx', data: p.tx }] }, { capability: p.relay.capability });
  assert.equal(again.status, 403);
  assert.equal(again.body?.error, 'signed_relay_already_forwarded');
  assert.equal(s.node.broadcasts.filter((tx) => tx.content.type === 'native').length, 0);
});

test('a save that fails leaves neither a confirmation nor a copy and is named in the log, and a lost answer of the node leaves both, also after a restart', async (t) => {
  const s = await signedWorld(t);
  const create = await sendCreate(s);
  const p = await payable(s, create);
  p.leaseId = await p.steps.lease(p.transfer);

  // Simulate a failure while writing the confirmed payment copy event.
  s.w.db.exec(`CREATE TEMP TRIGGER fail_copy_save BEFORE INSERT ON operation_events
    WHEN NEW.type = '${COPY_EVENT}' BEGIN SELECT RAISE(ABORT, 'simulated cut before copy save'); END`);
  const failed = await p.steps.confirm(p.tx);
  assert.notEqual(failed.status, 200);
  assert.deepEqual(s.logger.lines.map((line) => JSON.parse(line)).filter(({ event }) => event === 'native_wallet_signed_refused').map(({ fields }) => fields),
    [{ phase: 'confirmTx', cause: 'signed_relay_copy_unsaved' }], 'the log names the failed save');
  assert.equal(grantRow(s.w.db).confirmed_hash, null);
  assert.equal(grantRow(s.w.db).confirmed_canonical_hash, null);
  assert.equal(copyEvents(s.w.db).length, 0);
  assert.equal(s.w.db.prepare("SELECT COUNT(*) AS n FROM signed_relay_auth WHERE capability_hash=? AND phase='confirmTx'").get(p.relay.capabilityHash).n, 0);

  // Drop the fault and cut the node's reply after the server commits both records.
  s.w.db.exec('DROP TRIGGER fail_copy_save');
  s.node.mode = 'drop-confirm';
  const dropped = await p.steps.confirm(p.tx);
  assert.notEqual(dropped.status, 200);
  assert.equal(grantRow(s.w.db).confirmed_hash, p.tx.hash);
  assert.equal(grantRow(s.w.db).confirmed_canonical_hash, digest(p.tx));
  assert.equal(copyEvents(s.w.db).length, 1);

  await s.restart();
  assert.equal(grantRow(s.w.db).confirmed_hash, p.tx.hash);
  assert.equal(copyEvents(s.w.db).length, 1);
  s.node.applied.set(p.tx.hash, p.tx);
  const { reader, close } = await buildChainReader(s);
  t.after(close);
  const seen = await reader.observePurchaseTransfer(p.tx.hash);
  assert.equal(seen.status, 'included');
  assert.equal(seen.sourceDisposition, 'included');
});

test('a repeated confirmation of the same bytes leaves the saved copy as it is, and one with another signature or status is refused', async (t) => {
  const s = await signedWorld(t);
  const create = await sendCreate(s);
  const p = await payable(s, create);
  p.leaseId = await p.steps.lease(p.transfer);

  // Hold the first confirmation before it reaches the node so admission allows a repeat of the same bytes.
  const body = { method: 'execute', params: [{ extra: 'confirmTx', data: p.tx }] };
  const rawBody = JSON.stringify(body);
  const access = s.w.relayAccess.admit({ presented: p.relay.capability, wallet: null, phase: 'rpc' });
  const first = s.w.admission.admitExecute({ access, rawBody, body, headers: s.header() });
  const checkFirst = s.w.admission.currentAuthorization({ access, requestHash: first.requestHash, nativeTransport: s.w.nativeTransport });
  const before = copyEvents(s.w.db);
  assert.equal(before.length, 1);

  // Different bytes sharing the same content hash (different signature or status) are refused and change nothing.
  for (const otherTx of [{ ...p.tx, signature: { ...p.tx.signature, data: '00'.repeat(64) } }, { ...p.tx, status: 'other' }]) {
    const otherBody = { method: 'execute', params: [{ extra: 'confirmTx', data: otherTx }] };
    assert.throws(() => s.w.admission.admitExecute({ access, rawBody: JSON.stringify(otherBody), body: otherBody, headers: s.header() }));
    assert.deepEqual(copyEvents(s.w.db), before);
    assert.equal(grantRow(s.w.db).confirmed_canonical_hash, digest(p.tx));
  }

  // Check the first confirmation while stopped so the server knows it was never let go to the node.
  s.state.stopped = true;
  assert.throws(() => checkFirst());
  s.state.stopped = false;
  // Repeat of the exact same confirmation succeeds without modifying or duplicating the saved copy.
  const second = s.w.admission.admitExecute({ access, rawBody, body, headers: s.header() });
  assert.equal(second.phase, 'confirmTx');
  assert.throws(() => checkFirst());
  assert.deepEqual(copyEvents(s.w.db), before);
});

test('a copy of another purchase of the same wallet in the same database answers unavailable for both purchases', async (t) => {
  const s = await signedWorld(t);
  const { p } = await confirmWithoutBroadcast(s);
  const second = secondPurchase(s), { db } = s.w, wallet = s.wallet.address;
  for (const { tx } of [p, second]) s.node.applied.set(tx.hash, tx);
  const { reader, close } = await buildChainReader(s);
  t.after(close);
  const save = (id, data) => assert.equal(db.prepare('UPDATE operation_events SET data=? WHERE operation_id=? AND type=?').run(data, id, COPY_EVENT).changes, 1);
  const answers = async () => [(await reader.observePurchaseTransfer(p.tx.hash)).status, (await reader.observePurchaseTransfer(second.tx.hash)).status];
  const [[own], [other]] = [copyEvents(db), copyEvents(db, second.id)];
  assert.deepEqual(await answers(), ['included', 'included']);
  save('purchase', other.data);
  assert.deepEqual(await answers(), ['unavailable', 'included']);
  save(second.id, own.data);
  assert.deepEqual(await answers(), ['unavailable', 'unavailable']);
  save('purchase', own.data);
  save(second.id, other.data);
  assert.deepEqual(await answers(), ['included', 'included']);

  // A record with this purchase's own transaction that names the other purchase, its grant, another wallet or another hash.
  const record = JSON.parse(own.data), { capabilityHash, confirmedHash, canonicalHash } = JSON.parse(other.data);
  for (const change of [{ operationId: second.id }, { capabilityHash }, { wallet: p.tx.content.to }, { confirmedHash }, { canonicalHash }]) {
    save('purchase', JSON.stringify({ ...record, ...change }));
    assert.deepEqual(await answers(), ['unavailable', 'included'], Object.keys(change)[0]);
  }
  save('purchase', own.data);

  // A copy reader that is made for one purchase gives no copy of the other one.
  const scoped = createConfirmedCopyReader({ db, wallet, operationId: 'purchase' });
  assert.deepEqual([scoped(p.tx.hash), scoped(second.tx.hash)], [p.tx, null]);
});

test('a damaged, missing or second copy event and a transaction with another timestamp or status each answer unavailable', async (t) => {
  const s = await signedWorld(t);
  const { p } = await confirmWithoutBroadcast(s);
  const [original] = copyEvents(s.w.db);
  assert.ok(original);
  const parsed = JSON.parse(original.data);
  s.node.applied.set(p.tx.hash, p.tx);
  const { reader, close } = await buildChainReader(s);
  t.after(close);

  const restore = () => {
    s.w.db.prepare('DELETE FROM operation_events WHERE operation_id=? AND type=?').run('purchase', COPY_EVENT);
    s.w.db.prepare('INSERT INTO operation_events (operation_id, seq, at, type, data) VALUES (?,?,?,?,?)')
      .run('purchase', original.seq, new Date(START).toISOString(), COPY_EVENT, original.data);
  };

  for (const [label, mutate] of [
    ['malformed JSON', () => s.w.db.prepare('UPDATE operation_events SET data=? WHERE operation_id=? AND type=?').run('{broken', 'purchase', COPY_EVENT)],
    ['changed signature', () => {
      const bad = structuredClone(parsed);
      bad.transaction.signature.data = 'ff'.repeat(64);
      s.w.db.prepare('UPDATE operation_events SET data=? WHERE operation_id=? AND type=?').run(JSON.stringify(bad), 'purchase', COPY_EVENT);
    }],
    ['changed amount', () => {
      const bad = structuredClone(parsed);
      bad.transaction.content.amount = '1';
      s.w.db.prepare('UPDATE operation_events SET data=? WHERE operation_id=? AND type=?').run(JSON.stringify(bad), 'purchase', COPY_EVENT);
    }],
    ['missing copy event', () => s.w.db.prepare('DELETE FROM operation_events WHERE operation_id=? AND type=?').run('purchase', COPY_EVENT)],
    ['duplicate copy event', () => {
      const nextSeq = s.w.db.prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM operation_events WHERE operation_id=?').get('purchase').seq;
      s.w.db.prepare('INSERT INTO operation_events (operation_id, seq, at, type, data) VALUES (?,?,?,?,?)')
        .run('purchase', nextSeq, new Date(START).toISOString(), COPY_EVENT, original.data);
    }],
  ]) {
    mutate();
    assert.equal((await reader.observePurchaseTransfer(p.tx.hash)).status, 'unavailable', label);
    restore();
  }

  // With the intact copy restored, a mismatched chain body or non-final transaction still does not count as included.
  const baseFetch = s.node.fetch;
  for (const [label, tamper] of [
    ['different timestamp in body', (tx) => ({ ...tx, content: { ...tx.content, timestamp: tx.content.timestamp + 1 } })],
    ['non-confirmed status label', (tx) => ({ ...tx, status: 'included' })],
  ]) {
    s.node.fetch = async (url, init) => {
      const call = init?.body ? JSON.parse(init.body).params?.[0] : null;
      if (call?.message === 'getTxByHash' && call.data?.hash === p.tx.hash) {
        return Response.json({ result: 200, response: { ...tamper({ ...p.tx, status: 'confirmed' }), blockNumber: 1 }, require_reply: false, extra: null });
      }
      return baseFetch(url, init);
    };
    const { reader: tamperedReader, close: closeTampered } = await buildChainReader(s);
    const seen = await tamperedReader.observePurchaseTransfer(p.tx.hash);
    await closeTampered();
    assert.equal(seen.status, 'unavailable', label);
  }
  s.node.fetch = baseFetch;
  assert.equal((await reader.observePurchaseTransfer(p.tx.hash)).sourceDisposition, 'included');
});

test('a confirmed payment with another reported hash refuses a cancel, and the purchase service settles it by its own transfer', async (t) => {
  const s = await signedWorld(t);
  const { p } = await confirmWithoutBroadcast(s);

  const otherHash = 'e'.repeat(64);
  const proof = failureProof(otherHash, p.tx.content.nonce);
  const at = new Date(s.clock.now()).toISOString();
  s.w.db.prepare("UPDATE operations SET status='payment_uncertain' WHERE id='purchase'").run();
  s.w.db.prepare('UPDATE write_coordinates SET reported_tx_hash=?, reported_at=?, observation=? WHERE operation_id=?').run(
    otherHash,
    at,
    JSON.stringify(proof),
    'purchase',
  );
  saveFailureCheck(s.w.db, 'purchase', at, proof);

  // Cancel stays refused by both the store trigger and createPaymentClose.
  assert.throws(
    () => s.w.db.prepare("UPDATE operations SET status='cancelled' WHERE id='purchase'").run(),
    /native_payment_cancel_unproven/,
  );
  const saved = s.w.db.prepare('SELECT * FROM write_coordinates WHERE operation_id=?').get('purchase');
  const closePayment = makeClosePayment(s);
  assert.throws(() => closePayment({
    step: 'close',
    operationId: 'purchase',
    accountId: s.state.account,
    payer: s.wallet.address,
    network: NETWORK,
    chainIdentity: CHAIN,
    payloadHash: saved.payload_hash,
    payloadDigest: transferDigest(JSON.parse(saved.payload).content),
    nonceFence: saved.nonce_fence,
    ownEntry: null,
  }), { code: 'payment_close_refused' });

  // Confirm the payment copy does not grant a cancel even without a reported hash.
  assert.equal(grantRow(s.w.db).confirmed_hash, p.tx.hash);

  // Once the confirmed transaction itself is on the chain, observePurchaseTransfer accepts it and verifyDeal settles it.
  s.node.applied.set(p.tx.hash, p.tx);
  const { reader, close } = await buildChainReader(s, { useRealSource: true });
  t.after(close);
  const seen = await reader.observePurchaseTransfer(p.tx.hash);
  assert.equal(seen.status, 'included');
  assert.equal(seen.sourceDisposition, 'included');

  completeTerms(s.w.db);

  // Re-build purchase service with the real stores and verify the confirmed payment settles over the unplaced failed hash.
  const { coordinates, service } = makePurchaseService(s, reader);
  const result = await service.verifyDeal({ accountId: s.state.account, operationId: 'purchase', txHash: p.tx.hash });
  assert.equal(result.verification.outcome, 'verified', JSON.stringify(result.verification));
  assert.equal(s.w.ops.get(s.state.account, 'purchase').status, 'settled_verified');
  assert.equal(coordinates.get('purchase').reportedTxHash, p.tx.hash);
  assert.equal(s.node.broadcasts.filter((tx) => tx.content.type === 'native').length, 0);
});

test('a saved copy matches the node form that names the reference block beside the content, and no other block', async () => {
  const { confirmedCopyMatchesChain } = await import('../src/wallet/confirmed-payment-copy.mjs');
  const recorded = JSON.parse(readFileSync(new URL('./fixtures/recorded-native-payment.json', import.meta.url), 'utf8'));
  const body = recorded.reads.getTxByHash, content = JSON.parse(recorded.listRowContent), { hash, blockNumber } = body;
  for (const edit of content.gcr_edits) edit.txhash = '';
  assert.ok(!Object.hasOwn(body.content, 'reference_block'));
  const seen = { status: 'included', execution: 'executed', txHash: hash, blockNumber, includedAt: 1797525044000, nonce: 1, amountOs: content.amount,
    payer: content.from, payee: content.to };
  const matches = (answer) => confirmedCopyMatchesChain({ seen, body: answer, copy: { content }, hash });
  assert.equal(matches(body), true);
  assert.equal(matches({ ...body, attrs: { ...body.attrs, reference_block: content.reference_block + 1 } }), false);
  assert.equal(matches({ ...body, attrs: undefined }), false);
});
