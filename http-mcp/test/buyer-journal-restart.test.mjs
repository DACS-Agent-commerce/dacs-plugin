import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { commitment, deliveries, installReaders, reports } from './fixtures/buyer-journal-readers.mjs';

const txHash = 'ab'.repeat(32);

// Supply the offline seller policy and the buyer's saved delegation to the session protocol.
function withSeller(client) {
  const inputs = new WeakMap();
  return { ...client, createSourceDemoSellerTransport(options) {
    const transport = client.createSourceDemoSellerTransport(options);
    inputs.set(transport, options);
    return transport;
  }, createProtocolPurchases(options) {
    if (options.passiveOnly) return client.createProtocolPurchases(options);
    const { dacsProtocol, admission: { binding } } = options;
    const sellerTransport = client.createSourceDemoSellerTransport({ ...inputs.get(dacsProtocol.sellerTransport),
      sessionPolicyFor: operation => ({ expiresAt: Date.parse(operation.expiresAt) }),
      delegatedCommandsFor({ id, terms, state: { protocol } }) {
        return { endpoint: protocol.listing.seller.publicEndpoint, approval: {
          readBeginState: () => ({ current: true }),
          read() {
            const { buyer, originalDeadline, currentDeadline, signedRev, approved } = protocol.sessionBegin.approvalSnapshot;
            return { current: true, purchaseId: id, buyer, binding, signedDelegation: protocol.sessionDelegation, rev: signedRev,
              originalDeadline, currentDeadline, approvedAt: approved.approvedAt, approvedAmountOs: terms.price.amountOs,
              terminal: false, withdrawn: false };
          },
        } };
      },
    });
    return client.createProtocolPurchases({ ...options, dacsProtocol: { ...dacsProtocol, sellerTransport } });
  } };
}

function savePaid({ db, services: { coordinates } }, { id, terms, state }) {
  const p = state.protocol, { scope, approvalSnapshot } = p.sessionBegin;
  const sessionDelegation = { payload: { expiresAt: scope.expiresAt }, signature: 'fixture' };
  approvalSnapshot.signedRev = sha256Hex(canonicalize(sessionDelegation));
  approvalSnapshot.approved = { approvedAt: Date.now(), approvedAmountOs: terms.price.amountOs };
  const artifact = { jobId: terms.protocol.jobId, listingRef: terms.listing,
    parties: [{ role: 'buyer', primaryClaim: scope.buyer }, { role: 'seller', primaryClaim: terms.seller.claim }],
    terms: { price: terms.price, payoutBindings: [{ payeeAddress: terms.seller.payee, phaseIndex: 2, railId: 'demos-native:DEM' }] } };
  const agreementHash = sha256Hex(canonicalize(artifact));
  Object.assign(p, { stage: 'payment-observed', agreement: { hash: agreementHash, artifact },
    commitment, transfer: { txHash, blockNumber: 8 }, sessionDelegation, agreementBinding: { agreementHash },
    sessionCommandCapability: { token: 'fixture', scope, generation: 1, expiresAt: scope.expiresAt } });
  coordinates.save({ operationId: id, kind: 'dem-transfer', network: terms.network, from: terms.buyer.wallet, nonceFence: 1,
    expectedNonce: 2, target: terms.seller.payee, amountOs: terms.price.amountOs, payload: { content: { nonce: 2 } } });
  assert.equal(coordinates.reportHash(id, txHash), true);
  assert.equal(coordinates.recordObservation(id, { txHash, observation: { blockNumber: 8 } }, true), true);
  db.prepare("UPDATE operations SET status = 'settled_verified', state = ? WHERE id = ?").run(JSON.stringify(state), id);
}

async function opening(dir, previous, firstRead) {
  const { approvalRenewalOf } = await installReaders();
  const client = await import('@kynesyslabs/dacs-client');
  const { openServer, wallet } = await import('./helpers/buyer-journal.mjs');
  const server = await openServer(dir, { namespace: withSeller(client) });
  const { ops, purchases, coordinates } = server.services;
  try {
    let orders = previous?.orders;
    if (!orders) {
      orders = [];
      for (const address of [wallet, '0x' + '2'.repeat(64)]) {
        const accountId = server.link(address);
        const row = await server.prepare(accountId, address, 'purchase-' + orders.length);
        const { protocol } = await server.reopen(row.id);
        const { operation } = await protocol.sessionBeginRequest(ops.get(accountId, row.id), address);
        if (orders.length) savePaid(server, operation);
        orders.push({ accountId, id: row.id, jobId: operation.terms.protocol.jobId });
      }
    }
    const [open, paid] = orders;
    const sessions = await Promise.all(orders.map(order => server.reopen(order.id)));
    const { binding, journal } = sessions[0];
    assert.equal(sessions[1].journal, journal);
    assert.equal(server.sessions.length, 2);
    if (previous) {
      assert.notEqual(binding.local.connectionId, previous.connection);
      assert.equal(journal.journalId, previous.journalId);
    }
    for (const { id, accountId } of orders) {
      const row = ops.get(accountId, id);
      assert.equal(row.id, id);
      assert.equal(purchases.status(accountId, id).operation.status, row.status);
    }
    const pending = ops.get(open.accountId, open.id);
    assert.equal(pending.status, 'agreement_pending');
    async function readOpen() {
      assert.equal(approvalRenewalOf(sessions[0].protocol, pending), null);
      assert.equal((await sessions[0].protocol.recheck(pending)).id, open.id);
    }
    if (firstRead === 'same') await readOpen();
    const payment = ops.get(paid.accountId, paid.id);
    assert.equal(payment.status, 'settled_verified');
    const proof = coordinates.get(paid.id);
    assert.equal(proof.reportedTxHash, txHash);
    assert.ok(proof.verifiedAt);
    if (previous) assert.deepEqual(proof, previous.proof);
    assert.equal(server.db.prepare("SELECT count(*) AS total FROM operations WHERE kind = 'purchase'").get().total, orders.length);
    if (previous) await assert.rejects(purchases.protocolRecheck({ operationId: paid.id, token: ops.handoffTokenFor(paid.id) }), { code: 'recovery_held' });
    assert.deepEqual(ops.get(paid.accountId, paid.id), payment);
    const next = { orders, connection: binding.local.connectionId, journalId: journal.journalId, proof };
    if (firstRead === 'restart' && !previous) {
      await readOpen();
      return next;
    }
    const result = await sessions[1].protocol.recheck(payment, proof);
    assert.equal(result.id, paid.id);
    assert.equal(result.state.protocol.delivery?.jobId, paid.jobId, JSON.stringify(result.state.protocol.attempts?.at(-1)));
    const saved = ops.get(paid.accountId, paid.id);
    assert.equal(saved.status, 'settled_verified');
    assert.equal(saved.state.protocol.delivery.jobId, paid.jobId);
    assert.equal(saved.state.protocol.paymentEvidence.txHash, txHash);
    assert.deepEqual(coordinates.get(paid.id), proof);
    assert.deepEqual(reports, previous?.reported ? [] : [txHash]);
    assert.deepEqual(deliveries, [paid.jobId]);
    if (firstRead === 'restart') await readOpen();
    return { ...next, reported: true };
  } finally { await server.close(); }
}

if (process.argv[2] === 'open') {
  process.stdout.write(JSON.stringify(await opening(process.argv[3], JSON.parse(process.argv[4]), process.argv[5])));
} else {
  test('an older copy of the same journal keeps the open purchase on hold across restart', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'journal-earlier-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const { openServer, wallet } = await import('./helpers/buyer-journal.mjs');
    const original = await openServer(dir);
    const journal = original.services.clientJournal, older = join(dir, 'earlier.sqlite');
    let entries;
    try {
      await journal.put('first', { saved: true });
      entries = await journal.entries();
    } finally { await original.close(); }
    copyFileSync(journal.path, older);

    const current = await openServer(dir);
    let accountId, id, row, events;
    try {
      accountId = current.link(wallet);
      ({ id } = await current.prepare(accountId, wallet, 'open'));
      await current.services.clientJournal.put('later', { id });
      assert.notDeepEqual(await current.services.clientJournal.entries(), entries);
      row = current.services.ops.get(accountId, id);
      events = current.services.ops.history(id);
      assert.equal(row.status, 'agreement_pending');
    } finally { await current.close(); }
    renameSync(older, journal.path);

    const next = await openServer(dir);
    try {
      const { purchases, ops, clientJournal } = next.services;
      assert.equal(next.sessions.length, 0);
      assert.equal(purchases.status(accountId, id).recoveryHeld, true);
      const session = await next.reopen(id);
      assert.equal(session.journal, clientJournal);
      assert.equal(clientJournal.journalId, journal.journalId);
      assert.deepEqual(await clientJournal.entries(), entries);
      await assert.rejects(purchases.protocolRecheck({ operationId: id, token: ops.handoffTokenFor(id) }), { code: 'recovery_held' });
      assert.equal(purchases.status(accountId, id).recoveryHeld, true);
      assert.deepEqual(ops.get(accountId, id), row);
      assert.deepEqual(ops.history(id), events);
      assert.deepEqual(await clientJournal.entries(), entries);
      assert.equal(next.sessions.length, 1);
    } finally { await next.close(); }
  });

  test('a journal with copied entries and a distinct identity keeps the saved purchase pending', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'journal-copy-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const client = await import('@kynesyslabs/dacs-client');
    const { approvalRenewalOf } = await import(new URL('./dacs/protocol-purchases.mjs', import.meta.resolve('@kynesyslabs/dacs-client')));
    const { openDurableWalletJournal } = await import('@kynesyslabs/dacs-client/wallet/durable-journal');
    const { openServer, wallet } = await import('./helpers/buyer-journal.mjs');
    const first = await openServer(dir, { namespace: withSeller(client) });
    const journal = first.services.clientJournal, accountId = first.link(wallet);
    let id, entries;
    try {
      ({ id } = await first.prepare(accountId, wallet, 'original'));
      const { protocol } = await first.reopen(id);
      const { operation } = await protocol.sessionBeginRequest(first.services.ops.get(accountId, id), wallet);
      assert.ok(operation.state.protocol.sessionBegin.approvalSnapshot.recoveryDigest);
      await journal.put('fixture', { id });
      entries = await journal.entries();
    } finally { await first.close(); }
    renameSync(journal.path, join(dir, 'original.sqlite'));
    const copy = openDurableWalletJournal({ path: journal.path, mode: 'create' });
    try {
      for (const [key, value] of entries) await copy.put(key, value);
    } finally { copy.close(); }
    const next = await openServer(dir, { namespace: withSeller(client) });
    try {
      const session = await next.reopen(id);
      assert.notEqual(session.journal.journalId, journal.journalId);
      assert.deepEqual(await session.journal.entries(), entries);
      const snapshot = () => next.services.ops.get(accountId, id);
      const before = snapshot();
      assert.throws(() => approvalRenewalOf(session.protocol, before), { code: 'approval_scope_changed' });
      assert.deepEqual(snapshot(), before);
      assert.deepEqual(await session.journal.entries(), entries);
    } finally { await next.close(); }
  });

  for (const firstRead of ['same', 'restart']) test(`open and paid purchases across two restarts, first delivery read on ${firstRead === 'same' ? 'the original connection' : 'a new connection'}`, t => {
    const dir = mkdtempSync(join(tmpdir(), 'buyer-journal-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    let previous = null;
    for (let i = 0; i < 3; i++) {
      const result = execFileSync(process.execPath, [import.meta.filename, 'open', dir, JSON.stringify(previous), firstRead],
        { encoding: 'utf8', timeout: 90000, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'inherit'] });
      previous = JSON.parse(result);
    }
  });
}
