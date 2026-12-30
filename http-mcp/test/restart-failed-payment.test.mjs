import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalize, contentHash, sha256Hex } from '@kynesyslabs/dacs';
import { TP1_APPROVED_IDENTITY_RECORD as profile } from '@kynesyslabs/dacs/wire';
import * as client from '@kynesyslabs/dacs-client';
import { reader, restartCancel } from './fixtures/failed-payment-reader.mjs';
import { nativeWalletLaneKey } from '@kynesyslabs/dacs-client/wallet/effect-history';
import { openDurableWalletJournal } from '@kynesyslabs/dacs-client/wallet/durable-journal';
import { saveConfirmedPaymentCopy } from '../src/wallet/confirmed-payment-copy.mjs';
import { openDatabase, transaction } from '../src/store/database.mjs';
import { AGREEMENT_PROFILE } from '../src/sdk/purchase-hold.mjs';
import { clientLaneReader } from '../src/sdk/switch-on.mjs';
import { createRestartCancel, createRestartCheck, startRestartReadback } from '../src/sdk/restart-readback.mjs';
import { paymentIsOut } from '../src/sdk/restart-payment-cancel.mjs';
import { PURPOSES } from '../src/wallet/challenges.mjs';
import { payableParts } from './helpers/answering-seller.mjs';
import { composedProtocol, deliveryWorld, serviceParts } from './helpers/create-delivery-world.mjs';
import { createSignedLaneReader } from '../src/wallet/signed-relay-admission.mjs';
import { admissionOver, closeInput, closeParts, otherBuyer, payGrant } from './helpers/payment-close-world.mjs';
import { approvePayment, paymentContent } from './helpers/signed-relay-world.mjs';

const manifest = new URL('../package.json', import.meta.resolve('@kynesyslabs/dacs-client'));
const pinned = JSON.parse(readFileSync(manifest, 'utf8')).version === '0.1.0-alpha.2';
const feeCeilingOs = client.PAID_WRITE_FEE_CEILING_OS;
const other = 'f'.repeat(64);

// The node counts failed transactions from the block after activation.
async function payment(t, { restart = true, reported = true, invalidSignature = false, unfinished, status } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'failed-payment-')), path = join(dir, 'purchase.sqlite');
  const id = 'purchase', accountId = 'acct-relay';
  let world = deliveryWorld({ path });
  const { clock, wallet: signer } = world, { address: wallet } = signer, now = clock.now;
  const journal = openDurableWalletJournal({ path: join(dir, 'wallet.sqlite'), mode: 'create', lockTimeoutMs: 60000 });
  t.after(() => { world.close(); journal.close(); rmSync(dir, { recursive: true, force: true }); });
  const content = paymentContent(wallet), hash = sha256Hex(JSON.stringify(content));
  const tx = { content, hash, signature: { type: 'ed25519', data: signer.signHex(hash).slice(2) }, blockNumber: null, status: '' };
  if (invalidSignature) tx.signature.data = '0'.repeat(128);
  const node = {
    nonce: tx.content.nonce,
    status: { state: 'failed', blockNumber: 1, checkedThroughBlock: 2, resultCommittedInBlock: 2 },
    body: { ...structuredClone(tx), status: 'failed', blockNumber: 1 },
    block: { number: 1, status: 'confirmed', hash: 'b'.repeat(64), content: { previousHash: profile.chainIdentity, timestamp: Date.now(), ordered_transactions: [hash] } },
    info: { nodeVersion: { version: '1.0.0-rc.33' }, chainId: 1, forks: { signatureDomain: { activated: false }, osDenomination: { activated: true },
      referenceBlockRoom10: { activated: true }, nonceEnforcement: { activated: true, activationHeight: 0 }, nonceIntegrity: { activated: true, activationHeight: 0 } } },
    chain: profile.chainIdentity, reads: [],
  };
  const after = fn => t.after(fn), reads = await reader(node, after);
  const { chain, admission, openCreateSource } = reads;
  const source = await openCreateSource(journal);
  const networkBinding = await source.observeBinding();
  const lane = nativeWalletLaneKey(source.pins, wallet);
  const raw = Buffer.from(JSON.stringify(tx)), art = sha256Hex(raw);
  const opMeta = { operationId: 'lease', lane, kind: 'native', paidWrite: true, debitOs: '2000000000', pinVersion: profile.pinVersion, artifactHash: art };
  const ebPrefix = `eb/${encodeURIComponent(lane)}/${art}/`;
  const issued = { stage: 'broadcast-accepted', hash, nonce: content.nonce, networkBinding, signedTransaction: tx };
  await journal.put(`${ebPrefix}p1/signed`, { ...opMeta, bytes: raw.toString('base64'), passId: 'p1', state: 'signed' });
  await journal.put(`${ebPrefix}p1/confirm-started`, { ...opMeta, passId: 'p1', state: 'confirm-started' });
  await journal.put(`${ebPrefix}p1/confirm-acknowledged`, { ...opMeta, confirmation: { result: 200, response: { data: { valid: true, message: 'accepted', gas_operation: null, transaction: tx } } }, gasOperation: null, passId: 'p1', state: 'confirm-acknowledged' });
  await journal.put(`${ebPrefix}p2/signed`, { ...opMeta, bytes: raw.toString('base64'), passId: 'p2', state: 'signed' });
  await journal.put(`${ebPrefix}p2/dispatch-started`, { ...opMeta, passId: 'p2', state: 'dispatch-started' });
  await journal.put(lane, issued);
  await journal.put('devnet/native-transfer/' + hash, issued);
  await journal.put(`${ebPrefix}p2/dispatch-acknowledged`, { ...opMeta, passId: 'p2', state: 'dispatch-acknowledged' });
  await journal.put(`devnet/transfer-claims/${JSON.stringify([source.pins.network, source.pins.chainIdentity, wallet])}`, { transferClaims: 'dacs-chatgpt-plugin/native-transfer-claims/v1', claims: [] });
  await source.close();
  approvePayment(world);
  const seeded = closeParts(world.db, { now });
  const terms = world.load().terms;
  terms.domain = { network: terms.network, chainIdentity: profile.chainIdentity, mode: 'public-chain-read', rail: 'demos-native:DEM' };
  terms.rail = terms.domain.rail;
  terms.listing = { listingId: 'listing', version: 1, contentHash: sha256Hex('listing') };
  terms.seller.claim ??= 'did:demos:agent:' + 'c2'.repeat(32);
  Object.assign(terms.protocol, payableParts({}).terms, { profile: AGREEMENT_PROFILE, transportBinding: source.transportBinding });
  seeded.run('UPDATE operations SET terms=?, terms_hash=? WHERE id=?', JSON.stringify(terms), contentHash(terms), id);
  seeded.run('UPDATE approvals SET terms_hash=? WHERE operation_id=?', contentHash(terms), id);
  const capabilityHash = sha256Hex('capability'), canonicalHash = sha256Hex(canonicalize(tx));
  const { payload_hash: approved } = seeded.one('SELECT payload_hash FROM write_coordinates WHERE operation_id=?', id);
  seeded.run("INSERT INTO signed_relay_grants VALUES (?,?,?,?,'pay',?,'handoff',?,'signed','bind',?,?,?,?,NULL,NULL)",
    capabilityHash, id, accountId, wallet, approved, now() + 60000, now(), sha256Hex('lease'), hash, canonicalHash);
  for (const phase of ['bind', 'signature', 'confirmTx', 'broadcast', 'broadcastTx']) {
    seeded.run('INSERT INTO signed_relay_auth VALUES (?,?,?,?,?)', sha256Hex(phase), capabilityHash, sha256Hex('request-' + phase), phase, now());
  }
  transaction(world.db, () => saveConfirmedPaymentCopy({ db: world.db, operationId: id, capabilityHash, wallet, hash, canonicalHash, transaction: tx, now }));
  if (reported) {
    seeded.ops.transition(id, 'payment_handoff', status ?? (unfinished ? 'broadcast_reported' : 'payment_uncertain'), { data: { txHash: hash } });
    const store = client.createCoordinateStore({ db: world.db });
    store.reportHash(id, hash);
    if (unfinished) store.recordObservation(id, { txHash: hash, slotConsumed: false, observation: { status: unfinished } }, false);
  }
  seeded.rows.create({ operationId: id, accountId, wallet, accounts: seeded.accounts, currentBindingDigest: () => seeded.state.binding });
  if (restart) {
    seeded.rows.advance(id, 'recovering', 1);
    seeded.rows.advance(id, 'recovered', 2);
    world.close();
    world = deliveryWorld({ path, clock, wallet: signer, seed: false });
  }
  const { db } = world, coordinates = client.createCoordinateStore({ db });
  const request = { accountId, operationId: id, wallet };
  const saved = closeParts(db, { now });
  const recovered = (target = journal, store = db) => restartCancel({ db: store, journal: target, now, request, reads, after, state: saved.state });
  async function running() {
    const transport = await openCreateSource(journal), held = { transport, admission, journal };
    t.after(() => transport.close());
    // The active service records its failure check only when its protocol has the host's close action.
    const payable = payableParts(held);
    Object.assign(payable.dacsProtocol, { signedLane: clientLaneReader(saved.signedLane), closePayment: saved.closePayment });
    const protocol = composedProtocol(world, held, undefined, journal, { ...serviceParts(world, held), payable });
    const purchases = client.createPurchaseService({ db, admission, protocol, now, feeCeilingOs, ops: saved.ops, coordinates, purposes: PURPOSES,
      store: client.createSqlitePurchaseStore(), chain: { ...transport.chainReader(), ...chain }, config: {} });
    return () => purchases.cancel(request);
  }
  t.after(() => assert.deepEqual(node.reads.filter(name => !name?.startsWith('get')), []));
  return { ...saved, path, request, recovered, running, node, journal, id, hash, coordinates, reads, now, clock, events: type => saved.ops.history(id).filter(e => e.type === type) };
}

test('the purchase client checks which transaction consumed the payment nonce', async t => {
  const w = await payment(t, { restart: false }), cancel = await w.running();
  const result = await cancel();
  assert.equal(w.coordinates.get(w.id).observation.txStatus, 'failed');
  assert.equal(result.cancelled, !pinned);
  assert.equal(w.status(w.id), pinned ? 'payment_uncertain' : 'cancelled');
  assert.equal(w.events('cancelled').length, pinned ? 0 : 1);
});

test('restart cancellation records one failed payment and repeats the saved answer', async t => {
  const w = await payment(t);
  const cancel = w.recovered();
  if (pinned) {
    await assert.rejects(cancel(), { code: 'recovery_held' });
    assert.equal(w.status(w.id), 'payment_uncertain');
    assert.equal(w.events('cancelled').length, 0);
    return;
  }
  const first = await cancel();
  assert.equal(first.cancelled, true);
  assert.match(first.message, /payment failed/i);
  assert.match(first.message, /no goods/i);
  assert.match(first.message, /fee may have been spent/i);
  assert.equal((await w.recovered()()).cancelled, true);
  assert.equal(w.events('cancelled').length, 1);
  assert.equal(w.events('payment_failure_checked').length, 1);
  assert.equal(w.rows.get(w.id).state, 'terminal');
  assert.equal(w.coordinates.get(w.id).observation.txStatus, 'failed');
  assert.equal(w.grant(w.id).confirmed_hash, w.hash);
  assert.equal(w.grant(w.id).lease_hash, sha256Hex('lease'));
  assert.ok(w.one('SELECT withdrawn_at FROM operations').withdrawn_at);
  assert.equal((await w.journal.get('devnet/native-transfer/' + w.hash)).stage, 'failed');
});

test('a failed payment cancelled after a restart leaves no order to review, and a record without its proof still does', { skip: pinned }, async t => {
  const { createPaidOrderCheck } = await import(new URL('./dacs/open-paid-orders.mjs', import.meta.resolve('@kynesyslabs/dacs-client')));
  const w = await payment(t), terms = JSON.parse(w.one('SELECT terms FROM operations WHERE id=?', w.id).terms);
  const orders = () => createPaidOrderCheck({ db: w.db, ops: w.ops, chain: {} }).list({ accountId: w.request.accountId, terms }).map(order => order.operationId);
  assert.deepEqual(orders(), [w.id]);
  assert.equal((await w.recovered()()).cancelled, true);
  assert.deepEqual(orders(), []);
  const [{ data }] = w.events('cancelled'), { nonceFence } = w.coordinates.get(w.id);
  assert.deepEqual([data.txHash, data.nonceFence], [w.hash, nonceFence]);

  // An earlier version saved the reason alone. A repeated cancel still knows that record, and the client still asks for the review.
  const save = saved => w.run("UPDATE operation_events SET data=? WHERE type='cancelled'", JSON.stringify(saved));
  save({ reason: data.reason });
  assert.equal((await w.recovered()()).cancelled, true);
  assert.deepEqual(orders(), [w.id]);
  // A record that names another transaction or another number is not this cancel's own.
  for (const changed of [{ txHash: other }, { nonceFence: nonceFence + 1 }]) {
    save({ ...data, ...changed });
    await assert.rejects(w.recovered()(), { code: 'recovery_held' });
    assert.deepEqual(orders(), [w.id]);
  }
});

test('a repeated failure cancel lifts the hold only while no other hash is reported', async t => {
  const w = await payment(t);
  atFence(w);
  assert.equal((await w.recovered()()).cancelled, true);
  const report = (seq, txHash) => w.run('INSERT INTO purchase_wallet_reports VALUES (?,?,?,?,NULL,NULL,?)', w.id, seq, sha256Hex(txHash), txHash, new Date(w.now()).toISOString());
  report(1, w.hash);
  assert.match((await w.recovered()()).message, /payment failed/i);
  report(2, other);
  await assert.rejects(w.recovered()(), { code: 'recovery_held', message: /a transaction hash was reported for it, so its hold stays/ });
  assert.equal(w.events('cancelled').length, 1);
});

test('incomplete or conflicting payment evidence keeps the purchase and wallet held', async t => {
  const w = await payment(t), original = structuredClone(w.node), entries = await w.journal.entries();
  const cancel = w.recovered();
  for (const [name, change] of Object.entries({
    absent: n => { n.status = { state: 'unknown' }; },
    pending: n => { n.status.resultCommittedInBlock = null; n.status.checkedThroughBlock = 1; },
    unnamed: n => { n.status = { state: 'failed' }; },
    unrecorded: n => { n.status = { state: 'failed', blockNumber: 1 }; },
    competitor: n => { n.block.content.ordered_transactions = [other]; },
    block: n => { n.body.blockNumber++; },
    hash: n => { n.body.hash = other; },
    payer: n => { n.body.content.from = '0x' + other; },
    payee: n => { n.body.content.to = '0x' + other; },
    amount: n => { n.body.content.amount = '1'; },
    number: n => { n.body.content.nonce++; },
    content: n => { n.body.content.timestamp++; },
    chain: n => { n.chain = other; },
    earlier: n => { n.nonce -= 2; },
    fork: n => { n.info.forks.nonceIntegrity.activationHeight = 1; },
    signature: n => { n.body.signature.data = '0'.repeat(128); },
    later: n => { n.nonce++; },
  })) await t.test(name, async () => {
    Object.assign(w.node, structuredClone(original));
    change(w.node);
    await assert.rejects(cancel(), { code: 'recovery_held' });
    assert.equal(w.status(w.id), 'payment_uncertain');
    assert.equal(w.rows.get(w.id).state, 'recovered');
    assert.deepEqual(await w.journal.entries(), entries);
    assert.equal(w.events('cancelled').length, 0);
  });
  Object.assign(w.node, original);
  await assert.rejects(cancel(), { code: 'recovery_held' });
  assert.equal(w.events('cancelled').length, 0, 'a previous higher nonce stays on record');
});

// A node without the nonceIntegrity fork leaves the number of a failed transaction unused.
function atFence(w) {
  w.node.info.forks.nonceIntegrity = { activated: false, activationHeight: null };
  w.node.nonce--;
}

function restartServer(w, parts = w.reads) {
  const held = new Map([[w.id, 'recovery_readback_only']]);
  const options = { ...w, held, stopped: w.reads.stopped };
  const unused = () => assert.fail('unexpected chain read');
  const chain = { ...parts.chain, rpcOrigin: 'https://node.test/', readStorageProgram: unused, getAddressBalance: unused,
    getTransactionFees: unused, findTransferAtNonce: unused };
  const check = createRestartCheck({ ...options, paused: () => false, parts: { ...parts, chain, pathHeld: () => true,
    verifyDealOver: () => async () => ({ verification: { outcome: 'unverified' } }) } });
  const cancel = createRestartCancel({ ...options, journalOf: () => w.journal, currentBindingDigest: () => w.state.binding,
    closePayment: () => w.closePayment, payerNonce: parts.chain.getAddressNonce });
  return { check, cancel: () => cancel(w.request) };
}

test('the failure reader follows the server lifetime across a completed startup pass', async t => {
  for (const shutdown of [false, true]) await t.test(shutdown ? 'after shutdown' : 'after startup', async t => {
    const w = await payment(t);
    atFence(w);
    const { check, cancel } = restartServer(w), outcomes = [];
    const closed = Promise.withResolvers();
    const stop = startRestartReadback({ ...check, now: w.now, pause: async () => {},
      logger: { info: (_, row) => outcomes.push(row.outcome), warn: name => outcomes.push(name) },
      close: async () => { await check.close(); closed.resolve(); } });
    await closed.promise;
    await stop();
    assert.deepEqual(outcomes, ['unverified']);
    if (shutdown) {
      await check.shutdown();
      await assert.rejects(cancel(), { code: 'recovery_held' });
      assert.equal(w.events('cancelled').length, 0);
    } else {
      try { assert.equal((await cancel()).cancelled, true); }
      finally { await check.shutdown(); }
    }
  });
});

test('the saved fence also requires the recorded failure and the original signed transaction', async t => {
  const w = await payment(t);
  atFence(w);
  const cancel = w.recovered();
  assert.equal((await cancel()).cancelled, true);
  assert.equal(w.events('payment_failure_checked')[0].data.usedByFailure, false);
});

test('a swept confirmation remains signed and requires failure proof to cancel', async t => {
  const w = await payment(t), { db, now, accounts, id: operationId } = w;
  atFence(w);
  const input = await closeInput(db, operationId), cancel = w.recovered();
  const sweep = async id => {
    const admission = admissionOver(db, { accounts, now });
    const buyer = await otherBuyer({ db, now, network: input.network, admission, id, accountId: id + '-buyer' });
    payGrant({ db, admission, now }, buyer).bind();
  };
  const count = () => w.one('SELECT count(*) AS n FROM signed_relay_auth WHERE capability_hash=?', w.grant(operationId).capability_hash).n;
  const original = await w.journal.entries();
  w.run("UPDATE signed_relay_auth SET admitted_at=admitted_at+1000 WHERE phase='broadcastTx'");
  w.clock.at += 720001;
  await sweep('first');
  assert.equal(count(), 5);
  w.clock.at += 1000;
  await sweep('second');
  // The one admitted broadcast stays, so the relay can still say that the transaction may be out.
  assert.deepEqual(w.all('SELECT phase FROM signed_relay_auth WHERE capability_hash=?', w.grant(operationId).capability_hash).map(({ phase }) => phase), ['broadcastTx']);
  const signedLane = createSignedLaneReader({ db, now });
  assert.equal(signedLane({ operationId, kind: 'pay' }), 'signed');
  assert.throws(() => w.closePayment(input), { code: 'payment_close_refused' });
  assert.throws(() => transaction(db, () => w.closePayment({ ...input, step: 'finish' })), { code: 'payment_close_refused' });
  w.clock.at -= 1001;
  assert.equal(signedLane({ operationId, kind: 'pay' }), 'unknown');
  await assert.rejects(cancel(), { code: 'recovery_held' });
  w.clock.at += 1001;
  const expiry = w.grant(operationId).expires_at;
  w.run('UPDATE signed_relay_grants SET expires_at=? WHERE operation_id=?', now() + 1, operationId);
  await assert.rejects(cancel(), { code: 'recovery_held' });
  w.run('UPDATE signed_relay_grants SET expires_at=? WHERE operation_id=?', expiry, operationId);
  w.run("INSERT INTO signed_relay_auth SELECT ?, capability_hash, ?, 'bind', signed_at FROM signed_relay_grants WHERE operation_id=?", other, other, operationId);
  await assert.rejects(cancel(), { code: 'recovery_held' });
  w.run('DELETE FROM signed_relay_auth WHERE auth_hash=?', other);
  w.node.body.signature.data = '0'.repeat(128);
  await assert.rejects(cancel(), { code: 'recovery_held' });
  assert.deepEqual(await w.journal.entries(), original);
  assert.equal(w.rows.get(operationId).state, 'recovered');
  w.node.body.signature = original.find(([key]) => key.startsWith('devnet/native-wallet/'))[1].signedTransaction.signature;
  assert.equal((await cancel()).cancelled, true);
  assert.equal(w.events('cancelled').length, 1);
});

test('the confirmed copy supplies the hash for a handoff without a wallet report', async t => {
  const w = await payment(t, { reported: false });
  if (pinned) atFence(w);
  assert.equal((await w.recovered()()).cancelled, true);
  assert.equal(w.coordinates.get(w.id).reportedTxHash, w.hash);
  assert.equal(w.events('cancelled').length, 1);
});

test('a reported payment needs the fresh recorded failure of the same transaction', async t => {
  for (const unfinished of ['not-found', 'pending', 'unavailable']) await t.test(unfinished, async t => {
    const w = await payment(t, { unfinished }), cancel = w.recovered();
    atFence(w);
    const { status, body } = w.node, original = await w.journal.entries(), saved = w.coordinates.get(w.id).observation;
    for (const answer of [{ status: { state: 'pending' } }, { status: null }, { body: null }, { body: { ...body, hash: other } }]) {
      Object.assign(w.node, { status, body }, answer);
      await assert.rejects(cancel(), { code: 'recovery_held', message: /unknown/ });
      assert.equal(w.status(w.id), 'broadcast_reported');
      assert.deepEqual(w.coordinates.get(w.id).observation, saved);
      assert.deepEqual(await w.journal.entries(), original);
    }
    Object.assign(w.node, { status, body });
    for (const conflict of [{ txHash: other }, { observation: { status: unfinished, txHash: other } },
      { txStatus: 'confirmed' }, { slotConsumed: true }, { signedByAlternateKey: true }, { observation: { status: 'included' } }]) {
      w.coordinates.recordObservation(w.id, { ...saved, ...conflict }, false, w.hash);
      await assert.rejects(cancel(), { code: 'recovery_held' });
    }
    w.coordinates.recordObservation(w.id, saved, false);
    assert.equal(w.events('cancelled').length, 0);
    assert.equal((await cancel()).cancelled, true);
    assert.equal(w.coordinates.get(w.id).observation.txStatus, 'failed');
    assert.equal(w.events('payment_failure_checked').length, 1);
    assert.equal(w.rows.get(w.id).state, 'terminal');
  });
});

test('an unfinished last reading at payment_uncertain or broadcast_reported defers to the fresh proof', async t => {
  for (const status of ['payment_uncertain', 'broadcast_reported']) {
    for (const unfinished of ['not-found', 'pending', 'unavailable']) await t.test(`${status} ${unfinished}`, async t => {
      const w = await payment(t, { unfinished, status }), cancel = w.recovered();
      atFence(w);
      const saved = w.coordinates.get(w.id).observation, original = await w.journal.entries();
      for (const conflict of [{ txHash: other }, { observation: { status: unfinished, txHash: other } },
        { txStatus: 'confirmed' }, { slotConsumed: true }, { signedByAlternateKey: true }, { observation: { status: 'included' } }]) {
        w.coordinates.recordObservation(w.id, { ...saved, ...conflict }, false, w.hash);
        await assert.rejects(cancel(), { code: 'recovery_held' });
        assert.equal(w.status(w.id), status);
        assert.deepEqual(await w.journal.entries(), original);
      }
      w.coordinates.recordObservation(w.id, saved, false);
      const expectedNonce = w.one('SELECT expected_nonce FROM write_coordinates WHERE operation_id=?', w.id).expected_nonce;
      w.ops.record(w.id, 'cancel_deferred', { usedNonce: expectedNonce });
      await assert.rejects(cancel(), { code: 'recovery_held' });
      w.run("DELETE FROM operation_events WHERE type='cancel_deferred'");
      assert.equal((await cancel()).cancelled, true);
      assert.equal(w.coordinates.get(w.id).observation.txStatus, 'failed');
      assert.equal(w.events('cancelled').length, 1);
    });
  }
});

test('a malformed or failed-disposition included reading defers to the fresh proof', async t => {
  const readings = [
    ['malformed', { status: 'malformed' }],
    ['included failed', { status: 'included', sourceDisposition: 'failed' }],
  ];
  for (const status of ['payment_uncertain', 'broadcast_reported']) {
    for (const [label, observation] of readings) await t.test(`${status} ${label}`, async t => {
      const w = await payment(t, { unfinished: 'pending', status }), cancel = w.recovered();
      atFence(w);
      const { status: nodeStatus, body } = w.node, original = await w.journal.entries();
      const base = { txHash: w.hash, slotConsumed: false, observation };
      for (const answer of [{ status: { state: 'pending' } }, { body: null }]) {
        w.coordinates.recordObservation(w.id, base, false);
        Object.assign(w.node, { status: nodeStatus, body }, answer);
        await assert.rejects(cancel(), { code: 'recovery_held', message: /unknown/ });
        assert.equal(w.status(w.id), status);
        assert.deepEqual(await w.journal.entries(), original);
      }
      Object.assign(w.node, { status: nodeStatus, body });
      const conflicts = [
        { ...base, txHash: other },
        { ...base, observation: { ...observation, txHash: other } },
        { ...base, txStatus: 'confirmed' },
        { ...base, slotConsumed: true },
        { txHash: w.hash, observation },
        { ...base, signedByAlternateKey: true },
        { ...base, observation: { status: 'included' } },
        { ...base, observation: { status: 'included', sourceDisposition: 'included' } },
        { ...base, observation: { status: 'included', sourceDisposition: 'other' } },
      ];
      for (const conflict of conflicts) {
        w.coordinates.recordObservation(w.id, conflict, false, w.hash);
        await assert.rejects(cancel(), { code: 'recovery_held' });
        assert.equal(w.status(w.id), status);
        assert.deepEqual(await w.journal.entries(), original);
      }
      w.coordinates.recordObservation(w.id, base, false);
      assert.equal((await cancel()).cancelled, true);
      assert.equal(w.coordinates.get(w.id).observation.txStatus, 'failed');
      assert.equal(w.events('payment_failure_checked').length, 1);
      assert.equal(w.events('cancelled').length, 1);
    });
  }
});

test('reported payments enter only the recovered failure check', async t => {
  const w = await payment(t, { unfinished: 'pending' }), input = await closeInput(w.db, w.id);
  assert.equal(paymentIsOut(w.status(w.id)), false);
  assert.throws(() => w.closePayment(input), { code: 'payment_close_refused' });
  assert.throws(() => transaction(w.db, () => w.closePayment({ ...input, step: 'finish' })), { code: 'payment_close_refused' });
  assert.equal(transaction(w.db, () => w.closePayment({ ...input, step: 'failure' })).hash, w.hash);
  w.run('UPDATE write_coordinates SET reported_tx_hash=NULL, reported_at=NULL, observation=NULL WHERE operation_id=?', w.id);
  atFence(w);
  await assert.rejects(w.recovered()(), { code: 'recovery_held', message: /unknown/ });
  assert.equal(w.events('cancelled').length, 0);
});

test('the payer must have signed the saved copy even when the journal and grant agree', async t => {
  const w = await payment(t, { invalidSignature: true });
  atFence(w);
  await assert.rejects(w.recovered()(), { code: 'recovery_held' });
  assert.equal(w.status(w.id), 'payment_uncertain');
});

test('only this purchase history and a verified owner identify competing payment hashes', async t => {
  for (const kind of ['rejected report', 'unverified pointer', 'unreadable event']) await t.test(kind, async t => {
    const w = await payment(t), cancel = w.recovered();
    atFence(w);
    const buyer = await otherBuyer({ db: w.db, now: w.now, network: w.reads.chain.network });
    if (kind === 'rejected report') w.ops.record(buyer.id, 'pointer_rejected', { txHash: w.hash });
    if (kind === 'unverified pointer') w.coordinates.reportHash(buyer.id, w.hash);
    if (kind === 'unreadable event') w.run("UPDATE operation_events SET data='{' WHERE operation_id=?", buyer.id);
    assert.equal((await cancel()).cancelled, true);
    assert.equal(w.events('cancelled').length, 1);
    assert.equal(w.status(buyer.id), 'payment_handoff');
  });
});

test('a different local hash or a verified owner keeps the payment held', async t => {
  for (const kind of ['local event', 'verified payment']) await t.test(kind, async t => {
    const w = await payment(t), original = await w.journal.entries();
    atFence(w);
    if (kind === 'local event') w.ops.record(w.id, 'pointer_rejected', { txHash: other });
    else {
      const buyer = await otherBuyer({ db: w.db, now: w.now, network: w.reads.chain.network });
      w.coordinates.reportHash(buyer.id, w.hash);
      assert.equal(w.coordinates.recordObservation(buyer.id, { txHash: w.hash, txStatus: 'confirmed' }, true), true);
    }
    await assert.rejects(w.recovered()(), { code: 'recovery_held', message: /unknown/ });
    assert.equal(w.events('payment_failure_checked').length, 0);
    assert.deepEqual(await w.journal.entries(), original);
  });
});

test('a change during the failure read leaves the journal and purchase held', async t => {
  const w = await payment(t);
  atFence(w);
  const original = await w.journal.entries();
  w.node.onRead = message => {
    if (message === 'getTxByHash') w.run("UPDATE write_coordinates SET amount_os='5'");
  };
  await assert.rejects(w.recovered()(), { code: 'recovery_held' });
  assert.equal(w.one('SELECT amount_os FROM write_coordinates').amount_os, '5');
  assert.equal(w.status(w.id), 'payment_uncertain');
  assert.deepEqual(await w.journal.entries(), original);
});

test('journal comparisons follow the payer across the node reads', async t => {
  const w = await payment(t), { wallet } = w.request, before = await w.journal.entries();
  atFence(w);
  const [lane, issued] = before.find(([key]) => key.startsWith('devnet/native-wallet/'));
  const tuple = lane.slice('devnet/native-wallet/'.length);
  const intent = 'devnet/native-transfer/' + other;
  const seed = structuredClone(issued);
  seed.hash = other;
  const changes = [
    [intent, seed],
    [intent, {}],
    ['devnet/transfer-claims/' + tuple, { claims: [] }],
    ['devnet/cancelled-payments/' + tuple, { transfers: [] }],
    ['devnet/signer-reservation/' + tuple, { active: true }],
    ['eb/' + encodeURIComponent(lane) + '/event', { state: 'signed' }],
    ['sr2/wallet/' + tuple, { stage: 'issued' }],
    ['unrelated/record', { lane }],
  ];
  let added;
  const journal = { ...w.journal, entries: async () => added ? [...before, ...added] : before };
  const cancel = w.recovered(journal);
  for (const change of changes) {
    added = null;
    w.node.onRead = () => { added = [change]; };
    await assert.rejects(cancel(), { code: 'recovery_held', message: /unknown/ });
    assert.ok(added);
    assert.deepEqual(await w.journal.entries(), before);
    assert.equal(w.coordinates.get(w.id).observation, null);
  }
  const foreign = '0x' + other;
  const transfer = structuredClone(seed);
  Object.assign(transfer.signedTransaction.content, { from: foreign, from_ed25519_address: foreign, to: wallet });
  added = null;
  w.node.onRead = () => { added = [[intent, transfer], [lane.replace(wallet, foreign), transfer],
    ['devnet/transfer-claims/' + tuple.replace(wallet, foreign), { claims: [] }]]; };
  assert.equal((await cancel()).cancelled, true);
  assert.equal(w.events('cancelled').length, 1);
});

test('the payment record, admissions and saved signed copy are checked under the write lock', async t => {
  const w = await payment(t);
  atFence(w);
  const cancel = w.recovered(), original = await w.journal.entries();
  const copy = "UPDATE operation_events SET data=";
  const where = " WHERE type='payment_signed_copy_saved'";
  const changes = {
    unreadable: copy + "'{'" + where,
    signature: copy + "json_set(data,'$.transaction.signature.data','invalid')" + where,
    content: copy + "json_set(data,'$.transaction.content.timestamp',1)" + where,
    missing: "DELETE FROM operation_events WHERE type='payment_signed_copy_saved'",
    authorization: "DELETE FROM signed_relay_auth WHERE phase='signature'",
    approval: 'DELETE FROM approvals',
    payer: "UPDATE write_coordinates SET from_address='other'",
    payee: "UPDATE write_coordinates SET target='other'",
    amount: "UPDATE write_coordinates SET amount_os='5'",
    nonce: 'UPDATE write_coordinates SET expected_nonce=42',
    other: "UPDATE write_coordinates SET reported_tx_hash='" + other + "'",
    ambiguous: "INSERT INTO wallet_nonce_consumptions SELECT from_address,network,expected_nonce,'" + other + "',operation_id,saved_at FROM write_coordinates",
    secondReport: "INSERT INTO purchase_wallet_reports SELECT 'purchase', COALESCE(MAX(seq), 0) + 1, '" + other + "', '" + other + "', NULL, NULL, '2026-10-21T00:00:00.000Z' FROM purchase_wallet_reports WHERE operation_id='purchase'",
  };
  await t.test('startup binding', async () => {
    assert.throws(() => w.run("UPDATE purchase_session_recovery SET startup_binding_digest='different'"), /purchase_session_recovery row is fixed/);
    const previous = w.state.binding;
    w.state.binding = other;
    try { await assert.rejects(cancel(), { code: 'recovery_held' }); }
    finally { w.state.binding = previous; }
  });
  for (const [name, sql] of Object.entries(changes)) await t.test(name, async () => {
    const path = w.path + '.' + name;
    w.run('VACUUM INTO ?', path);
    const db = openDatabase(path);
    try {
      db.exec(sql);
      await assert.rejects(w.recovered(w.journal, db)(), { code: 'recovery_held' });
      assert.equal(db.prepare('SELECT status FROM operations').get().status, 'payment_uncertain');
      assert.deepEqual(await w.journal.entries(), original);
    } finally { db.close(); }
  });
});

test('a stop after the proof leaves the purchase held until a fresh cancel finishes once', async t => {
  const w = await payment(t);
  atFence(w);
  const interrupted = { ...w.journal, async put(key, value) {
    await w.journal.put(key, value);
    assert.equal(w.coordinates.get(w.id).observation.txStatus, 'failed');
    w.node.stop = true;
    throw new Error('test interruption');
  } };
  await assert.rejects(w.recovered(interrupted)(), { code: 'recovery_held' });
  assert.equal(w.node.stop, true);
  assert.equal(w.rows.get(w.id).state, 'recovered');
  assert.equal(w.status(w.id), 'payment_uncertain');
  assert.equal(w.events('cancelled').length, 0);
  w.node.stop = false;
  assert.equal((await w.recovered()()).cancelled, true);
  assert.equal(w.events('cancelled').length, 1);
  const lists = (await w.journal.entries()).filter(([key]) => key.startsWith('devnet/cancelled-payments/'));
  assert.equal(lists.flatMap(([, value]) => value.transfers).length, 1);
});

test('two processes cancel one payment under the same journal locks', { timeout: 90000 }, async t => {
  const w = await payment(t);
  if (pinned) atFence(w);
  const fixture = fileURLToPath(new URL('./fixtures/failed-payment-reader.mjs', import.meta.url));
  const child = spawn(process.execPath, [fixture, 'second-reader', JSON.stringify({ path: w.path, journalPath: w.journal.path, request: w.request, node: w.node })],
    { timeout: 60000, stdio: ['ignore', 'pipe', 'inherit'] });
  const exit = once(child, 'exit');
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) child.kill(); await exit; });
  const locked = once(child.stdout, 'data');
  const [message] = await Promise.race([locked, exit]);
  assert.equal(String(message), 'locked');
  const answer = await w.recovered()();
  assert.deepEqual(await exit, [0, null]);
  assert.equal(answer.cancelled, true);
  assert.equal(w.events('payment_failure_checked').length, 1);
  assert.equal(w.events('cancelled').length, 1);
  assert.equal(w.rows.get(w.id).state, 'terminal');
});

function sourceWith(w, wrap) {
  return restartServer(w, { ...w.reads, openCreateSource: async journal => wrap(await w.reads.openCreateSource(journal)) });
}

test('recovery retains one matching cancellation among later entries after an interruption', async t => {
  const w = await payment(t);
  atFence(w);
  const interrupted = { ...w.journal, async put(key, value) {
    await w.journal.put(key, value);
    throw new Error('test interruption');
  } };
  await assert.rejects(w.recovered(interrupted)(), { code: 'recovery_held' });
  const [key, list] = (await w.journal.entries()).find(([name]) => name.startsWith('devnet/cancelled-payments/'));
  const [own] = list.transfers, later = { ...own, operationId: 'later', nonce: own.nonce + 1 };
  for (const transfers of [[own, own, later], [{ ...own, amountOs: '1' }, later],
    [{ ...own, cancelledAt: 'not-a-date' }, later], [{ ...own, cancelledAt: 123 }, later], [{ ...own, cancelledAt: '2026-01-01' }, later]]) {
    await w.journal.put(key, { ...list, transfers });
    await assert.rejects(w.recovered()(), { code: 'recovery_held' });
    assert.equal(w.events('cancelled').length, 0);
    assert.deepEqual((await w.journal.get(key)).transfers, transfers);
  }
  await w.journal.put(key, { ...list, transfers: [own, later] });
  // Return the checked transfer in its original position in the temporary journal.
  const server = sourceWith(w, source => ({ ...source, async cancelNativeTransfer(input) {
    const answer = await source.cancelNativeTransfer(input);
    const checked = (await source.journal.get(key)).transfers.findLast(entry => entry.operationId === w.id);
    await source.journal.put(key, { ...list, transfers: [checked, later] });
    return answer;
  } }));
  try { assert.equal((await server.cancel()).cancelled, true); }
  finally { await server.check.shutdown(); }
  assert.equal((await w.recovered()()).cancelled, true);
  assert.deepEqual((await w.journal.get(key)).transfers, [own, later]);
  assert.equal(w.events('payment_failure_checked').length, 1);
  assert.equal(w.events('cancelled').length, 1);
});

test('the client and the saved history supply only safe transaction numbers', async t => {
  const w = await payment(t);
  atFence(w);
  for (const value of ['999', 1.5, Infinity, Number.MAX_SAFE_INTEGER + 1, -1, null]) {
    let called = false;
    const server = sourceWith(w, source => ({ ...source, binding(input) {
      called = true;
      input.keepUsed(value);
      return source.binding(input);
    } }));
    try {
      await assert.rejects(server.cancel(), { code: 'recovery_held' });
      assert.equal(called, true);
      assert.equal(w.events('cancel_deferred').length, 0);
    } finally { await server.check.shutdown(); }
  }
  for (const usedNonce of [-1, null, 1.5, '2', Number.MAX_SAFE_INTEGER + 1]) {
    w.ops.record(w.id, 'cancel_deferred', { usedNonce });
    await assert.rejects(w.recovered()(), { code: 'recovery_held' });
    w.run("DELETE FROM operation_events WHERE type='cancel_deferred'");
  }
  assert.equal(w.events('cancelled').length, 0);
  assert.equal((await w.recovered()()).cancelled, true);
});

test('recorded failure blocks are positive safe integers on the first and repeated cancel', async t => {
  const w = await payment(t), cancel = w.recovered();
  atFence(w);
  const blocks = [0, -1, 0.5, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER + 1], { status } = w.node;
  for (const blockNumber of blocks) {
    w.node.status = { ...status, blockNumber, resultCommittedInBlock: blockNumber + 1, checkedThroughBlock: blockNumber + 1 };
    await assert.rejects(cancel(), { code: 'recovery_held' });
    assert.equal(w.coordinates.get(w.id).observation, null);
  }
  w.node.status = status;
  assert.equal((await cancel()).cancelled, true);
  const proof = w.coordinates.get(w.id).observation;
  function save(observation) {
    w.run('UPDATE write_coordinates SET observation=? WHERE operation_id=?', JSON.stringify(observation), w.id);
    w.run("UPDATE operation_events SET data=? WHERE type='payment_failure_checked'", JSON.stringify(observation));
  }
  for (const blockNumber of blocks) {
    save({ ...proof, blockNumber, resultCommittedInBlock: blockNumber + 1 });
    await assert.rejects(w.recovered()(), { code: 'recovery_held' });
  }
  save(proof);
  assert.equal((await w.recovered()()).cancelled, true);
  assert.equal(w.events('cancelled').length, 1);
});

test('a stop after the observation is committed leaves the cancellation list unchanged', async t => {
  const w = await payment(t), original = await w.journal.entries();
  atFence(w);
  const reads = { ...w.reads, stopped: () => !w.db.isTransaction && w.coordinates.get(w.id).observation?.txStatus === 'failed' };
  const server = restartServer({ ...w, reads });
  try { await assert.rejects(server.cancel(), { code: 'writes_stopped' }); }
  finally { await server.check.shutdown(); }
  assert.equal(w.coordinates.get(w.id).observation.txStatus, 'failed');
  assert.deepEqual(await w.journal.entries(), original);
  assert.equal(w.rows.get(w.id).state, 'recovered');
  assert.equal(w.events('cancelled').length, 0);
  assert.equal((await w.recovered()()).cancelled, true);
});

test('the failure step requires a null cancellation entry', async t => {
  const w = await payment(t), input = { ...await closeInput(w.db, w.id), step: 'failure' };
  const check = ownEntry => transaction(w.db, () => w.closePayment({ ...input, ownEntry }));
  for (const entry of [{}, undefined, false]) assert.throws(() => check(entry), { code: 'payment_close_refused' });
  assert.equal(check(null).hash, w.hash);
});

test('a refused payment check logs its requested step', async t => {
  const w = await payment(t), input = await closeInput(w.db, w.id);
  for (const step of ['close', 'finish', 'failure']) {
    assert.throws(() => w.closePayment({ ...input, step, payer: 'different' }), { code: 'payment_close_refused' });
    assert.equal(JSON.parse(w.logger.lines.at(-1)).fields.step, step);
  }
});
