// A confirmed payment keeps its exact signed transaction copy alongside the grant's confirmation in the same
// database transaction, so a payment confirmed and never broadcast through this server can still be compared
// against the chain and settled over the real stores, including after a restart.
import test from 'node:test';
import assert from 'node:assert/strict';
import './helpers/lift-purchase-hold.mjs';

const { canonicalize, sha256Hex } = await import('@kynesyslabs/dacs');
const clientNamespace = await import('@kynesyslabs/dacs-client');
const { createDemosPublicChainReader } = await import('@kynesyslabs/dacs-client/substrate/demos');
const { createKeylessPurchaseSource } = await import('@kynesyslabs/dacs-client/node-wallet');
const { TP1_APPROVED_IDENTITY_RECORD } = await import('@kynesyslabs/dacs/wire');
const { purchaseStore } = await import('../src/store/database.mjs');
const { createChallengeService, PURPOSES } = await import('../src/wallet/challenges.mjs');
const { createDemosChainReader } = await import('../src/sdk/chain-reader.mjs');
const admissionModule = await import('../src/wallet/signed-relay-admission.mjs');
const { createPaymentClose, createSignedLaneReader, transferDigest } = admissionModule;
const { PUBLIC_ORIGIN, RPC_PATH, START } = await import('./helpers/relay-world.mjs');
const { payable, sendCreate, signedWorld } = await import('./helpers/signed-relay-world.mjs');

const CHAIN = TP1_APPROVED_IDENTITY_RECORD.chainIdentity;
const NETWORK = TP1_APPROVED_IDENTITY_RECORD.network;
const COPY_EVENT = 'payment_confirmed_copy';
const digest = (value) => sha256Hex(canonicalize(value));

const grantRow = (db, operationId = 'purchase') => db.prepare(
  "SELECT * FROM signed_relay_grants WHERE operation_id=? AND kind='pay' AND lane_stage='signed'",
).get(operationId);

const copyEvents = (db, operationId = 'purchase') => db.prepare(
  'SELECT seq, type, data FROM operation_events WHERE operation_id=? AND type=? ORDER BY seq',
).all(operationId, COPY_EVENT);

// Mimics the session's native source chainReader() when the wallet journal has no intent row:
// observeTransfer returns the core observation with no sourceDisposition.
async function buildChainReader(s, { operationId = 'purchase', wallet = s.wallet.address, useRealSource = false, withConfirmedCopy = true } = {}) {
  const confirmedCopy = withConfirmedCopy && typeof admissionModule.createConfirmedCopyReader === 'function'
    ? admissionModule.createConfirmedCopyReader({ db: s.w.db, operationId, wallet })
    : null;
  if (useRealSource) {
    const admission = { binding: s.w.binding, currentLocal: s.w.owner.currentLocal };
    const { sourceCapability } = await createKeylessPurchaseSource({
      admission, owner: s.w.owner, journal: s.w.journal, stopped: () => s.state.stopped, feeCeilingOs: clientNamespace.PAID_WRITE_FEE_CEILING_OS,
    });
    const { observeTransfer, observePurchaseTransfer, getTransaction } = sourceCapability.chainReader();
    const publicReader = createDemosPublicChainReader({ rpcUrl: 'https://node.test/', network: 'testnet', pinnedIdentity: CHAIN, fetchImpl: s.node.fetch });
    const reader = createDemosChainReader({
      rpcUrl: 'https://node.test/',
      network: NETWORK,
      fetchImpl: s.node.fetch,
      chainReads: { ...publicReader, observeTransfer, observePurchaseTransfer, getTransaction },
      ...(confirmedCopy ? { confirmedCopy } : {}),
    });
    return { reader, close: () => sourceCapability.close() };
  }
  const publicReader = createDemosPublicChainReader({ rpcUrl: 'https://node.test/', network: 'testnet', pinnedIdentity: CHAIN, fetchImpl: s.node.fetch });
  const reader = createDemosChainReader({
    rpcUrl: 'https://node.test/',
    network: NETWORK,
    fetchImpl: s.node.fetch,
    chainReads: { ...publicReader, observePurchaseTransfer: (hash, options) => publicReader.observeTransfer(hash, options) },
    ...(confirmedCopy ? { confirmedCopy } : {}),
  });
  return { reader, close: async () => {} };
}

function makePurchaseService(s, chain) {
  const coordinates = clientNamespace.createCoordinateStore({ db: s.w.db, now: s.clock.now });
  return { coordinates, service: clientNamespace.createPurchaseService({
    admission: { binding: s.w.binding, currentLocal: s.w.owner.currentLocal },
    db: s.w.db,
    store: purchaseStore,
    ops: s.w.ops,
    coordinates,
    chain,
    stopped: () => s.state.stopped,
    feeCeilingOs: clientNamespace.PAID_WRITE_FEE_CEILING_OS,
    now: s.clock.now,
    verifier: { verify: async () => { throw new Error('unused'); } },
    protocol: null,
    accounts: { walletOwner: s.w.accounts.walletOwner, listWallets: () => [{ address: s.wallet.address }] },
    challenges: createChallengeService({ db: s.w.db, origin: PUBLIC_ORIGIN, ttlSeconds: 60, now: s.clock.now }),
    purposes: PURPOSES,
    config: { publicOrigin: PUBLIC_ORIGIN, demAmountEncoding: 'os-string' },
  }) };
}

async function confirmWithoutBroadcast(s) {
  const create = await sendCreate(s);
  const p = await payable(s, create);
  p.leaseId = await p.steps.lease(p.transfer);
  const confirmed = await p.steps.confirm(p.tx);
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
  // Release the wallet's in-process signature lease without broadcasting, matching an abandoned confirmation.
  await s.w.nativeTransport.walletBinding({ phase: 'release', address: s.wallet.address, leaseId: p.leaseId }, s.header());
  assert.equal(s.node.broadcasts.filter((tx) => tx.content.type === 'native').length, 0);
  return { create, p, confirmed };
}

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

test('a payment confirmed and never broadcast keeps its exact copy with the grant and settles once on the chain', async (t) => {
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

test('a confirmed and never-broadcast payment is found and matches its saved copy after a restart', async (t) => {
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

test('a cut before the copy save rolls back the confirmation, and a cut after the save keeps both', async (t) => {
  const s = await signedWorld(t);
  const create = await sendCreate(s);
  const p = await payable(s, create);
  p.leaseId = await p.steps.lease(p.transfer);

  // Simulate a failure while writing the confirmed payment copy event.
  s.w.db.exec(`CREATE TEMP TRIGGER fail_copy_save BEFORE INSERT ON operation_events
    WHEN NEW.type = '${COPY_EVENT}' BEGIN SELECT RAISE(ABORT, 'simulated cut before copy save'); END`);
  const failed = await p.steps.confirm(p.tx);
  assert.notEqual(failed.status, 200);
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

test('a repeated confirmation changes nothing and a confirmation with other bytes refuses and saves nothing', async (t) => {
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

test('a copy belonging to another purchase is rejected as unavailable', async (t) => {
  const s1 = await signedWorld(t);
  const s2 = await signedWorld(t);
  const { p: p1 } = await confirmWithoutBroadcast(s1);
  const { p: p2 } = await confirmWithoutBroadcast(s2);

  // Replace purchase 1's copy event with purchase 2's copy event.
  const [otherRow] = copyEvents(s2.w.db);
  assert.ok(otherRow);
  s1.w.db.prepare('UPDATE operation_events SET data=? WHERE operation_id=? AND type=?').run(otherRow.data, 'purchase', COPY_EVENT);

  s1.node.applied.set(p1.tx.hash, p1.tx);
  const { reader, close } = await buildChainReader(s1);
  t.after(close);
  assert.equal((await reader.observePurchaseTransfer(p1.tx.hash)).status, 'unavailable');

  // Even when another purchase's transaction hash is looked up through purchase 1's scoped reader, it is unavailable.
  s1.node.applied.set(p2.tx.hash, p2.tx);
  assert.equal((await reader.observePurchaseTransfer(p2.tx.hash)).status, 'unavailable');
});

test('a damaged, missing or duplicate copy reads as unavailable and a non-final or mismatched chain body does not count', async (t) => {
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

test('a failed hash of another transaction reported on a confirmed payment keeps cancel refused and settles when its own transfer lands', async (t) => {
  const s = await signedWorld(t);
  const { p } = await confirmWithoutBroadcast(s);

  const otherHash = 'e'.repeat(64);
  const at = new Date(s.clock.now()).toISOString();
  s.w.db.prepare("UPDATE operations SET status='payment_uncertain' WHERE id='purchase'").run();
  s.w.db.prepare('UPDATE write_coordinates SET reported_tx_hash=?, reported_at=?, observation=? WHERE operation_id=?').run(
    otherHash,
    at,
    JSON.stringify({ txHash: otherHash, txStatus: 'failed', status: 'failed' }),
    'purchase',
  );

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

  const terms = JSON.parse(s.w.db.prepare("SELECT terms FROM operations WHERE id='purchase'").get().terms);
  const withDomain = {
    ...terms,
    rail: 'demos-native:DEM',
    listing: terms.listing ?? { listingId: 'listing-1', version: 1, contentHash: 'a'.repeat(64) },
    domain: { network: NETWORK, rail: 'demos-native:DEM', mode: 'public-chain-read', chainIdentity: CHAIN },
  };
  const termsHash = sha256Hex(canonicalize(withDomain));
  s.w.db.prepare("UPDATE operations SET terms=?, terms_hash=? WHERE id='purchase'").run(canonicalize(withDomain), termsHash);
  s.w.db.prepare("UPDATE approvals SET terms_hash=? WHERE operation_id='purchase'").run(termsHash);

  // Re-build purchase service with the real stores and verify the confirmed payment settles over the unplaced failed hash.
  const { coordinates, service } = makePurchaseService(s, reader);
  const result = await service.verifyDeal({ accountId: s.state.account, operationId: 'purchase', txHash: p.tx.hash });
  assert.equal(result.verification.outcome, 'verified', JSON.stringify(result.verification));
  assert.equal(s.w.ops.get(s.state.account, 'purchase').status, 'settled_verified');
  assert.equal(coordinates.get('purchase').reportedTxHash, p.tx.hash);
  assert.equal(s.node.broadcasts.filter((tx) => tx.content.type === 'native').length, 0);
});
