// Wiring of the confirmed payment copy reader into the session's chain reader and the
// readback after a restart. Every node here is scripted; nothing signs, sends or asks a wallet.
import test from 'node:test';
import assert from 'node:assert/strict';
import './helpers/lift-purchase-hold.mjs';

const { canonicalize, sha256Hex } = await import('@kynesyslabs/dacs');
const { nativeWalletLaneKey } = await import('@kynesyslabs/dacs-client/wallet/effect-history');
const { transaction } = await import('../src/store/database.mjs');
const { saveConfirmedPaymentCopy, CONFIRMED_PAYMENT_COPY_EVENT } = await import('../src/wallet/confirmed-payment-copy.mjs');
const { RELAY_PHASES } = await import('../src/wallet/relay-access.mjs');
const { createRestartCheck } = await import('../src/sdk/restart-readback.mjs');
const { buildPurchaseReceipt, exportPurchaseEvidence } = await import('../src/portal/purchase-receipt.mjs');
const { createEphemeralWallet } = await import('./fixtures/wallet.mjs');
const { paidPurchase, paymentNode, includedAnswers, signedPayment, until } = await import('./helpers/paid-readback-world.mjs');
const { postJson } = await import('./helpers/switch-on-world.mjs');
const { portalHarness } = await import('./helpers/portal-auto-harness.mjs');
const { SELLER, admittedSessionWorld } = await import('./helpers/admitted-session.mjs');

const digest = (value) => sha256Hex(canonicalize(value));
const asConfirmed = (signed) => ({ content: signed.content, signature: signed.signature, hash: signed.hash, status: '', blockNumber: null });

function seedConfirmedCopy(p, { tx = asConfirmed(p.signed), wallet = p.wallet, accountId = p.accountId, operationId = p.operationId, saveCopy = true } = {}) {
  const { db, services: { switchOn: { relayAccess } } } = p.w.h.app;
  const now = () => Date.now();
  const confirmedHash = tx.hash, canonicalHash = digest(tx);
  return transaction(db, () => {
    const relay = relayAccess.mint({ operationId, phases: RELAY_PHASES });
    db.prepare(`INSERT INTO signed_relay_grants
      (capability_hash, operation_id, account_id, wallet, kind, approved_hash, issuer, lane_stage, first_signed_phase, signed_at, expires_at, confirmed_hash, confirmed_canonical_hash)
      VALUES (?, ?, ?, ?, 'pay', ?, 'handoff', 'signed', 'bind', ?, ?, ?, ?)`)
      .run(relay.capabilityHash, operationId, accountId, wallet, confirmedHash, now(), now() + 60_000, confirmedHash, canonicalHash);
    if (saveCopy) {
      saveConfirmedPaymentCopy({ db, operationId, capabilityHash: relay.capabilityHash, wallet, hash: confirmedHash, canonicalHash, transaction: tx, now });
    }
    return { relay, tx, confirmedHash, canonicalHash };
  });
}

// No answer about a purchase repeats this many characters of the signed content in a row; an address alone is shorter.
const RUN = 90;

/** Fails when `answer` holds the signature, a member of the saved record or a run of the signed content, escaped or not. */
function assertNoCopy(answer, { tx, relay }, label) {
  const text = (typeof answer === 'string' ? answer : JSON.stringify(answer)).replaceAll('\\', '');
  const signature = tx.signature.data, content = JSON.stringify(tx.content);
  for (let at = 0; at < signature.length; at += 16) assert.ok(!text.includes(signature.slice(at, at + 16)), `${label}: a part of the signature`);
  for (const name of ['transaction', 'capabilityHash', 'canonicalHash', ...Object.keys(tx.content).filter((key) => /_/.test(key))]) {
    assert.ok(!text.includes(`"${name}"`), `${label}: the member ${name}`);
  }
  for (const [name, value] of Object.entries({ capability: relay.capability, capabilityHash: relay.capabilityHash, canonicalHash: digest(tx) })) {
    assert.ok(!text.includes(value), `${label}: the value of ${name}`);
  }
  for (let at = 0; at + RUN <= content.length; at += 1) assert.ok(!text.includes(content.slice(at, at + RUN)), `${label}: signed content`);
}

test('a payment confirmed without broadcast settles once after a restart from the saved copy, without leaking the copy', async (t) => {
  for (const reported of [true, false]) {
    await t.test(reported ? 'reported hash' : 'unreported hash', async (t) => {
      const p = await paidPurchase(t, { reported, retained: false });
      const seeded = seedConfirmedCopy(p);
      const { tx } = seeded;
      assert.equal(await p.restart(), 'verified');
      const state = await p.state();
      assert.deepEqual({ status: state.status, hash: state.hash, verified: state.verified, blocked: state.blocked },
        { status: 'settled_verified', hash: tx.hash, verified: true, blocked: false });
      await until(() => p.deliveries.length > 0);
      assert.equal(p.deliveries.length, 1);
      assert.deepEqual(p.node.sent, []);
      assert.deepEqual(p.w.captured.walletRequests, []);
      const asked = p.node.asked.length;
      assert.equal(await p.restart(), 'verified');
      assert.deepEqual([p.deliveries.length, p.node.asked.length], [1, asked], 'second restart reads nothing again');
      assertNoCopy(p.w.h.logs.join('\n'), seeded, 'logs');
      assertNoCopy(await p.services().purchases.status(p.accountId, p.operationId), seeded, 'status');
      assertNoCopy(p.services().ops.history(p.operationId), seeded, 'history');
      const token = p.services().ops.handoffTokenFor(p.operationId);
      const view = await postJson(p.w.h, `/portal/api/purchase/${p.operationId}/view`, { token });
      assert.equal(view.status, 200, 'page view status');
      assertNoCopy(view.body, seeded, 'page view');
      const op = p.services().ops.get(p.accountId, p.operationId);
      const exportOp = { ...op, terms: { ...op.terms, listing: { ...op.terms.listing, anchor: { kind: 'storage-program', locator: `dacs4:listing:${p.operationId}` } } } };
      const exportOpts = { accountId: p.accountId, enabled: true, now: () => Date.now() };
      const receipt = buildPurchaseReceipt(exportOp, exportOpts);
      assert.equal(receipt.schema, 'dacs-chatgpt-plugin/purchase-receipt/v1');
      assertNoCopy(receipt, seeded, 'receipt export');
      const evidence = exportPurchaseEvidence(exportOp, exportOpts);
      assert.equal(evidence.schema, 'dacs-chatgpt-plugin/purchase-evidence/v1');
      // The evidence schema uses reference.transaction for null or { kind, value }; validate its shape and rename so assertNoCopy still checks every value.
      const checkedEvidence = {
        ...evidence,
        artifacts: evidence.artifacts.map((artifact) => {
          const ref = artifact.reference?.transaction;
          assert.ok(ref === null || (ref && typeof ref === 'object' && Object.keys(ref).sort().join(',') === 'kind,value'), 'evidence export: reference.transaction shape');
          return { ...artifact, reference: { storage: artifact.reference.storage, nativeStorage: artifact.reference.nativeStorage, txRef: ref } };
        }),
      };
      assertNoCopy(checkedEvidence, seeded, 'evidence export');
    });
  }
});

test('a payment in a block whose result is not recorded yet stays held after a restart, and settles once it is recorded', async (t) => {
  const p = await paidPurchase(t, { retained: false });
  seedConfirmedCopy(p);
  const { blockNumber } = p.node.status;
  p.node.status = { state: 'included', blockNumber, checkedThroughBlock: blockNumber, resultCommittedInBlock: null };
  assert.equal(await p.restart(), 'awaiting_inclusion');
  assert.deepEqual([await p.state(), p.deliveries], [{ status: 'broadcast_reported', hash: p.signed.hash, verified: false, chainMode: null, lane: null, blocked: true }, []]);
  p.node.status = { state: 'included', blockNumber, checkedThroughBlock: blockNumber + 1, resultCommittedInBlock: blockNumber + 1 };
  assert.equal(await p.restart(), 'verified');
  const { status, verified, blocked } = await p.state();
  assert.deepEqual([status, verified, blocked, p.node.sent], ['settled_verified', true, false, []]);
});

test('one restart check over a saved copy asks the status through readNode once', async (t) => {
  const p = await paidPurchase(t, { retained: false });
  seedConfirmedCopy(p);
  const { db, services } = p.w.h.app;
  const baseParts = services.switchOn.restartParts;
  const statusCalls = [];
  const holds = new Map([[p.operationId, 'recovery_readback_only']]);
  const { check, due, close } = createRestartCheck({
    parts: {
      ...baseParts,
      openSource: async () => {
        const real = await baseParts.openSource();
        return {
          ...real,
          chainReader: () => real.chainReader(),
          readRpc: async (path, body, opts) => {
            if (body?.params?.[0]?.message === 'getTransactionStatus') statusCalls.push(body.params[0].data.hash);
            return real.readRpc(path, body, opts);
          },
          close: () => real.close(),
        };
      },
    },
    db, ops: services.ops, coordinates: services.coordinates, journal: services.clientJournal,
    held: holds, deliver: async () => {}, now: Date.now, paused: () => false, stopped: () => false,
  });
  const outcome = await check(due()[0], new AbortController().signal);
  await close();
  assert.equal(outcome, 'verified');
  assert.deepEqual(statusCalls, [p.signed.hash]);
});

test('an abort during a restart check reaches the node status read and settles nothing', async (t) => {
  const p = await paidPurchase(t, { retained: false });
  seedConfirmedCopy(p);
  const { db, services } = p.w.h.app;
  const baseParts = services.switchOn.restartParts;
  const holds = new Map([[p.operationId, 'recovery_readback_only']]);
  const controller = new AbortController();
  const reason = new Error('stopped during restart status read');
  let capturedSignal;
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const { check, due, close } = createRestartCheck({
    parts: {
      ...baseParts,
      openSource: async () => {
        const real = await baseParts.openSource();
        return {
          ...real,
          chainReader: () => real.chainReader(),
          readRpc: (path, body, opts) => {
            if (body?.params?.[0]?.message === 'getTransactionStatus') {
              capturedSignal = opts?.signal;
              entered.resolve();
              return release.promise;
            }
            return real.readRpc(path, body, opts);
          },
          close: () => real.close(),
        };
      },
    },
    db, ops: services.ops, coordinates: services.coordinates, journal: services.clientJournal,
    held: holds, deliver: async () => {}, now: Date.now, paused: () => false, stopped: () => false,
  });
  const pending = check(due()[0], controller.signal);
  let waitTimer;
  try {
    await Promise.race([
      entered.promise,
      new Promise((_, reject) => { waitTimer = setTimeout(() => reject(new Error('getTransactionStatus was not called')), 5_000); }),
    ]);
    clearTimeout(waitTimer);
    controller.abort(reason);
    assert.ok(capturedSignal instanceof AbortSignal, 'getTransactionStatus received an AbortSignal');
    assert.equal(capturedSignal.aborted, true, 'abort reached the restart status read signal');
    const state = await Promise.race([
      pending.then(() => 'resolved', () => 'rejected'),
      new Promise((resolve) => { setTimeout(() => resolve('pending'), 50); }),
    ]);
    assert.equal(state, 'pending', 'nothing settles while the aborted status read does not answer');
  } finally {
    clearTimeout(waitTimer);
    pending.catch(() => {});
    release.resolve({ result: 200, response: null });
    await Promise.allSettled([pending]);
    await close();
  }
});

test('while the payment records cannot be read, the page says that the purchase stays held and must not be paid a second time', async (t) => {
  for (const restarted of [false, true]) await t.test(restarted ? 'after a restart' : 'in the running server', async (t) => {
    const p = await paidPurchase(t, { retained: false }), { status } = p.node;
    seedConfirmedCopy(p);
    if (restarted) {
      // The node gives no answer meanwhile, so the readback at startup decides nothing.
      p.node.status = null;
      assert.notEqual(await p.restart(), 'verified');
      p.node.status = status;
    }
    p.w.h.app.db.exec('ALTER TABLE signed_relay_grants RENAME TO unreadable_grants');
    const token = p.services().ops.handoffTokenFor(p.operationId);
    const post = async (route, body = {}) => {
      const answer = await postJson(p.w.h, `/portal/api/purchase/${p.operationId}/${route}`, { token, ...body });
      assert.equal(answer.status, 200, JSON.stringify(answer.body));
      return answer.body;
    };
    const answered = restarted ? await post('protocol/recheck') : await post('report', { txHash: p.signed.hash });
    assert.equal(answered.paymentStatus, 'Payment status: unknown. Do not pay again.');
    for (const view of [answered, await post('view')]) {
      const page = portalHarness(view, null, { auto: false });
      await page.start();
      const flow = page.document.getElementById('flow');
      assert.ok(flow.text.includes(`The purchase stays held. Do not start or pay it a second time. Keep your order number: ${p.operationId}.`), flow.text);
      assert.deepEqual(flow.querySelectorAll('button').map(({ text }) => text), ['Re-check DACS steps']);
    }
    const state = await p.state();
    assert.deepEqual([state.status, state.verified, state.blocked, p.deliveries, p.node.sent], ['broadcast_reported', false, true, [], []]);
  });
});

test('a restart without a copy, with a damaged copy, with a second copy, or with another wallet copy stays held without asking the node', async (t) => {
  await t.test('no copy', async (t) => {
    const p = await paidPurchase(t, { reported: false, retained: false });
    assert.equal(await p.restart(), 'no_signed_copy');
    assert.deepEqual(p.node.asked, []);
    assert.equal((await p.state()).blocked, true);
  });

  await t.test('damaged copy', async (t) => {
    const p = await paidPurchase(t, { reported: false, retained: false });
    seedConfirmedCopy(p);
    const db = p.w.h.app.db;
    const row = db.prepare('SELECT seq, data FROM operation_events WHERE operation_id = ? AND type = ?').get(p.operationId, CONFIRMED_PAYMENT_COPY_EVENT);
    const damaged = JSON.parse(row.data);
    damaged.transaction.signature.data = '00'.repeat(64);
    db.prepare('UPDATE operation_events SET data = ? WHERE operation_id = ? AND seq = ?').run(JSON.stringify(damaged), p.operationId, row.seq);
    assert.equal(await p.restart(), 'no_signed_copy');
    assert.deepEqual(p.node.asked, []);
    assert.equal((await p.state()).blocked, true);
  });

  await t.test('second copy', async (t) => {
    const p = await paidPurchase(t, { reported: false, retained: false });
    seedConfirmedCopy(p);
    const db = p.w.h.app.db;
    const row = db.prepare('SELECT seq, at, data FROM operation_events WHERE operation_id = ? AND type = ?').get(p.operationId, CONFIRMED_PAYMENT_COPY_EVENT);
    db.prepare('INSERT INTO operation_events (operation_id, seq, at, type, data) VALUES (?, ?, ?, ?, ?)')
      .run(p.operationId, row.seq + 1, row.at, CONFIRMED_PAYMENT_COPY_EVENT, row.data);
    assert.equal(await p.restart(), 'no_signed_copy');
    assert.deepEqual(p.node.asked, []);
    assert.equal((await p.state()).blocked, true);
  });

  await t.test('another wallet copy', async (t) => {
    const p = await paidPurchase(t, { reported: false, retained: false });
    const other = createEphemeralWallet();
    const otherSigned = signedPayment({ wallet: other, payee: SELLER.address, amountOs: p.signed.content.amount, nonce: p.signed.content.nonce });
    seedConfirmedCopy(p, { tx: asConfirmed(otherSigned), wallet: other.address });
    assert.equal(await p.restart(), 'no_signed_copy');
    assert.deepEqual(p.node.asked, []);
    assert.equal((await p.state()).blocked, true);
  });
});

test('a restart with a saved copy stays held when the node answers wrong, late, or not at all', async (t) => {
  const other = createEphemeralWallet().address;
  const cases = [
    ['wrong amount', (node) => { node.tx.content.amount = '1'; }, false],
    ['wrong payee', (node) => { node.tx.content.to = other; }, false],
    ['wrong block', (node) => { node.tx.blockNumber = 99; }, false],
    ['failed status', (node) => { node.tx.status = 'failed'; }, false],
    ['pending payment', (node) => { node.status = { state: 'pending' }; }, false],
    ['block does not list it', (node) => { node.block.content.ordered_transactions = []; }, false],
    ['another chain', (node) => { node.chainIdentity = 'f'.repeat(64); }, true],
    ['unreachable', (node) => { node.mode = 'unreachable'; }, true],
    ['throws on body', (node) => { node.during = (message) => { if (message === 'getTxByHash') throw new TypeError('node closed'); }; }, false],
  ];
  for (const [label, mutate, after] of cases) {
    await t.test(label, async (t) => {
      const p = await paidPurchase(t, { reported: false, retained: false });
      const seeded = seedConfirmedCopy(p);
      if (!after) mutate(p.node);
      assert.notEqual(await p.restart(after ? () => mutate(p.node) : undefined), 'verified', label);
      const state = await p.state();
      assert.equal(state.status, 'payment_handoff', label);
      assert.equal(state.verified, false, label);
      assert.equal(state.blocked, true, label);
      assert.deepEqual(p.deliveries, [], label);
      assertNoCopy(p.w.h.logs.join('\n'), seeded, label);
    });
  }

  await t.test('late answer aborted', async (t) => {
    const p = await paidPurchase(t, { reported: false, retained: false });
    seedConfirmedCopy(p);
    const { db, services } = p.w.h.app;
    const holds = new Map([[p.operationId, 'recovery_readback_only']]);
    const control = new AbortController();
    p.node.during = (message) => {
      if (message === 'getTxByHash') control.abort(new Error('stopped late'));
    };
    const { check, due, close } = createRestartCheck({
      parts: services.switchOn.restartParts, db, ops: services.ops, coordinates: services.coordinates,
      journal: services.clientJournal, held: holds, deliver: async () => {}, now: Date.now, paused: () => false, stopped: () => false,
    });
    const outcome = await check(due()[0], control.signal).catch((error) => error?.message ?? 'aborted');
    await close();
    assert.notEqual(outcome, 'verified');
    assert.equal(outcome, 'stopped late');
    assert.equal((await p.state()).verified, false);
    assert.equal((await p.state()).blocked, true);
  });
});

test('the restart read keeps the journal copy first when it matches, without an unretained read', async (t) => {
  const p = await paidPurchase(t, { reported: false, retained: true });
  const seeded = seedConfirmedCopy(p);
  const { db, services } = p.w.h.app;
  const baseParts = services.switchOn.restartParts;
  const seenAllowUnretained = [];
  const holds = new Map([[p.operationId, 'recovery_readback_only']]);
  const { check, due, close } = createRestartCheck({
    parts: {
      ...baseParts,
      openSource: async () => {
        const real = await baseParts.openSource();
        const realReader = real.chainReader();
        return {
          ...real,
          chainReader: () => ({
            ...realReader,
            observePassiveTransfer: async (hash, opts) => {
              seenAllowUnretained.push(opts?.allowUnretained);
              return realReader.observePassiveTransfer(hash, opts);
            },
          }),
        };
      },
    },
    db, ops: services.ops, coordinates: services.coordinates, journal: services.clientJournal,
    held: holds, deliver: async () => {}, now: Date.now, paused: () => false, stopped: () => false,
  });
  assert.equal(await check(due()[0], new AbortController().signal), 'verified');
  await close();
  assert.equal((await p.state()).status, 'settled_verified');
  assert.deepEqual(seenAllowUnretained, [false]);
  assert.deepEqual(p.node.sent, []);
  assertNoCopy(p.w.h.logs.join('\n'), seeded, 'logs');
});

test('a restart with another account copy stays held without asking the node', async (t) => {
  const p = await paidPurchase(t, { reported: false, retained: false });
  const { db } = p.w.h.app;
  db.prepare("INSERT INTO accounts (id, auth_issuer, auth_subject, created_at) VALUES ('other-account', 'wallet', 'other-account', ?)").run(new Date(0).toISOString());
  seedConfirmedCopy(p, { accountId: 'other-account' });
  assert.equal(await p.restart(), 'no_signed_copy');
  assert.deepEqual(p.node.asked, []);
  assert.equal((await p.state()).blocked, true);
});

test('restart readback does not use the saved copy of another purchase of the same wallet when the lane names it without a known hash', async (t) => {
  const p = await paidPurchase(t, { reported: false, retained: false });
  const { db, services } = p.w.h.app;
  const otherSigned = signedPayment({ wallet: p.buyer.user.wallet, payee: SELLER.address, amountOs: p.signed.content.amount, nonce: p.signed.content.nonce + 1 });
  const otherOpId = 'pur_other-same-wallet-lane';
  const baseOp = db.prepare('SELECT * FROM operations WHERE id = ?').get(p.operationId);
  const baseCoords = db.prepare('SELECT * FROM write_coordinates WHERE operation_id = ?').get(p.operationId);
  const insertRow = (table, row) => db.prepare(`INSERT INTO ${table} (${Object.keys(row)}) VALUES (${Object.keys(row).map(() => '?')})`).run(...Object.values(row));
  insertRow('operations', { ...baseOp, id: otherOpId, idempotency_key: otherOpId, job_id: null, handoff_token_hash: sha256Hex(otherOpId), status: 'settled_verified' });
  insertRow('write_coordinates', { ...baseCoords, operation_id: otherOpId, nonce_fence: otherSigned.content.nonce - 1, expected_nonce: otherSigned.content.nonce, verified_at: new Date().toISOString() });
  seedConfirmedCopy(p, { tx: asConfirmed(otherSigned), operationId: otherOpId });
  const binding = { network: services.switchOn.restartParts.chain.network, chainIdentity: services.switchOn.restartParts.chain.pinnedIdentity };
  const otherLaneRow = { hash: otherSigned.hash, nonce: otherSigned.content.nonce, stage: 'observed', signedTransaction: structuredClone(otherSigned), networkBinding: binding };
  await services.clientJournal.put(p.lane, otherLaneRow);
  Object.assign(p.node, includedAnswers(otherSigned));

  const baseParts = services.switchOn.restartParts;
  const seenAllowUnretained = [];
  let observed = null;
  const holds = new Map([[p.operationId, 'recovery_readback_only']]);
  const { check, due, close } = createRestartCheck({
    parts: {
      ...baseParts,
      openSource: async () => {
        const real = await baseParts.openSource();
        const realReader = real.chainReader();
        return {
          ...real,
          chainReader: () => ({
            ...realReader,
            observePassiveTransfer: async (hash, opts) => {
              seenAllowUnretained.push({ hash, allowUnretained: opts?.allowUnretained });
              return {
                status: 'included',
                execution: 'executed',
                txHash: hash,
                blockNumber: p.node.block.number,
                includedAt: Date.now(),
                nonce: otherSigned.content.nonce,
                amountOs: otherSigned.content.amount,
                payer: otherSigned.content.from,
                payee: otherSigned.content.to,
              };
            },
          }),
        };
      },
      verifyDealOver: (stores) => async (request) => {
        observed = await stores.chain.observePurchaseTransfer(request.txHash);
        return baseParts.verifyDealOver(stores)(request);
      },
    },
    db, ops: services.ops, coordinates: services.coordinates, journal: services.clientJournal,
    held: holds, deliver: async () => { p.deliveries.push(p.operationId); }, now: Date.now, paused: () => false, stopped: () => false,
  });
  const outcome = await check(due()[0], new AbortController().signal);
  await close();
  assert.deepEqual(seenAllowUnretained, [{ hash: otherSigned.hash, allowUnretained: false }]);
  assert.notEqual(observed?.status, 'included');
  assert.notEqual(observed?.sourceDisposition, 'included');
  assert.notEqual(outcome, 'verified');
  const state = await p.state();
  assert.equal(state.status, 'payment_handoff');
  assert.equal(state.verified, false);
  assert.equal(state.blocked, true);
  assert.deepEqual(p.deliveries, []);
});

test('a restart with only the copy of another purchase of the same wallet stays held without asking the node', async (t) => {
  for (const reported of [true, false]) {
    await t.test(reported ? 'reported hash' : 'unreported hash', async (t) => {
      const p = await paidPurchase(t, { reported: false, retained: false });
      const { db, services: { coordinates } } = p.w.h.app;
      const otherSigned = signedPayment({ wallet: p.buyer.user.wallet, payee: SELLER.address, amountOs: p.signed.content.amount, nonce: p.signed.content.nonce + 1 });
      const otherOpId = 'pur_other-same-wallet';
      const baseOp = db.prepare('SELECT * FROM operations WHERE id = ?').get(p.operationId);
      const baseCoords = db.prepare('SELECT * FROM write_coordinates WHERE operation_id = ?').get(p.operationId);
      const insertRow = (table, row) => db.prepare(`INSERT INTO ${table} (${Object.keys(row)}) VALUES (${Object.keys(row).map(() => '?')})`).run(...Object.values(row));
      insertRow('operations', { ...baseOp, id: otherOpId, idempotency_key: otherOpId, job_id: null, handoff_token_hash: sha256Hex(otherOpId), status: 'settled_verified' });
      insertRow('write_coordinates', { ...baseCoords, operation_id: otherOpId, nonce_fence: otherSigned.content.nonce - 1, expected_nonce: otherSigned.content.nonce, verified_at: new Date().toISOString() });
      seedConfirmedCopy(p, { tx: asConfirmed(otherSigned), operationId: otherOpId });
      if (reported) {
        assert.equal(coordinates.reportHash(p.operationId, otherSigned.hash), true);
        db.prepare("UPDATE operations SET status = 'broadcast_reported' WHERE id = ?").run(p.operationId);
      }
      assert.equal(await p.restart(), 'no_signed_copy');
      assert.deepEqual(p.node.asked, []);
      assert.equal((await p.state()).verified, false);
      assert.equal((await p.state()).blocked, true);
      assert.deepEqual(p.deliveries, []);
    });
  }
});

test('a restart settles from the saved copy when the wallet journal holds another payment or only the lane record', async (t) => {
  for (const reported of [true, false]) {
    await t.test(`another journal payment (${reported ? 'reported' : 'unreported'})`, async (t) => {
      const p = await paidPurchase(t, { reported, retained: false });
      const journal = p.services().clientJournal;
      const earlier = signedPayment({ wallet: p.buyer.user.wallet, payee: SELLER.address, amountOs: p.signed.content.amount, nonce: p.signed.content.nonce + 10 });
      const binding = { network: p.services().switchOn.restartParts.chain.network, chainIdentity: p.services().switchOn.restartParts.chain.pinnedIdentity };
      const earlierRow = { hash: earlier.hash, nonce: earlier.content.nonce, stage: 'observed', signedTransaction: structuredClone(earlier), networkBinding: binding };
      await journal.put(`devnet/native-transfer/${earlier.hash}`, earlierRow);
      await journal.put(p.lane, earlierRow);
      const seeded = seedConfirmedCopy(p);
      assert.equal(await p.restart(), 'verified');
      const state = await p.state();
      assert.deepEqual({ status: state.status, hash: state.hash, verified: state.verified, blocked: state.blocked },
        { status: 'settled_verified', hash: p.signed.hash, verified: true, blocked: false });
      await until(() => p.deliveries.length > 0);
      assert.equal(p.deliveries.length, 1);
      assert.deepEqual(p.node.sent, []);
      assertNoCopy(p.w.h.logs.join('\n'), seeded, 'logs');
    });
  }

  await t.test('another payment in the lane beside an own record of the wanted hash (unreported)', async (t) => {
    const p = await paidPurchase(t, { reported: false, retained: true });
    const journal = p.services().clientJournal;
    const own = await journal.get(p.intent);
    const earlier = signedPayment({ wallet: p.buyer.user.wallet, payee: SELLER.address, amountOs: p.signed.content.amount, nonce: p.signed.content.nonce + 10 });
    const earlierRow = { hash: earlier.hash, nonce: earlier.content.nonce, stage: 'observed', signedTransaction: structuredClone(earlier), networkBinding: own.networkBinding };
    await journal.put(p.lane, earlierRow);
    const seeded = seedConfirmedCopy(p);
    assert.equal(await p.restart(), 'verified');
    const state = await p.state();
    assert.deepEqual({ status: state.status, hash: state.hash, verified: state.verified, blocked: state.blocked },
      { status: 'settled_verified', hash: p.signed.hash, verified: true, blocked: false });
    await until(() => p.deliveries.length > 0);
    assert.equal(p.deliveries.length, 1);
    assert.deepEqual(p.node.sent, []);
    assertNoCopy(p.w.h.logs.join('\n'), seeded, 'logs');
  });

  for (const reported of [true, false]) {
    await t.test(`lane names payment without own record (${reported ? 'reported' : 'unreported'})`, async (t) => {
      const p = await paidPurchase(t, { reported, retained: 'lane' });
      const seeded = seedConfirmedCopy(p);
      assert.equal(await p.restart(), 'verified');
      const state = await p.state();
      assert.deepEqual({ status: state.status, hash: state.hash, verified: state.verified, blocked: state.blocked },
        { status: 'settled_verified', hash: p.signed.hash, verified: true, blocked: false });
      await until(() => p.deliveries.length > 0);
      assert.equal(p.deliveries.length, 1);
      assert.deepEqual(p.node.sent, []);
      assertNoCopy(p.w.h.logs.join('\n'), seeded, 'logs');
    });
  }
});

test('a restart with a reported hash that differs from the confirmed hash reads and settles nothing from the copy', async (t) => {
  for (const retained of [false, 'lane']) {
    await t.test(`retained=${retained}`, async (t) => {
      const p = await paidPurchase(t, { reported: false, retained });
      const other = signedPayment({ wallet: p.buyer.user.wallet, payee: SELLER.address, amountOs: p.signed.content.amount, nonce: p.signed.content.nonce + 1 });
      assert.equal(p.services().coordinates.reportHash(p.operationId, other.hash), true);
      p.w.h.app.db.prepare("UPDATE operations SET status = 'broadcast_reported' WHERE id = ?").run(p.operationId);
      seedConfirmedCopy(p);
      assert.equal(await p.restart(), 'no_signed_copy');
      assert.deepEqual(p.node.asked, []);
      const state = await p.state();
      assert.equal(state.status, 'broadcast_reported');
      assert.equal(state.verified, false);
      assert.equal(state.blocked, true);
      assert.deepEqual(p.deliveries, []);
    });
  }
});

test('restart readback keeps allowUnretained false on observeTransfer while observePurchaseTransfer compares the saved copy', async (t) => {
  const p = await paidPurchase(t, { reported: false, retained: false });
  const { tx } = seedConfirmedCopy(p);
  const { db, services } = p.w.h.app;
  const seenCalls = [], proofReads = [];
  let original;
  const baseParts = services.switchOn.restartParts;
  let observeTransferResult = null;
  let observePurchaseResult = null;
  const holds = new Map([[p.operationId, 'recovery_readback_only']]);
  const { check, due, close } = createRestartCheck({
    parts: {
      ...baseParts,
      openSource: async () => {
        const real = await baseParts.openSource();
        const realReader = real.chainReader();
        return {
          ...real,
          readRpc: async (path, body, opts) => {
            const request = body?.params?.[0];
            if (['getTransactionStatus', 'getTxByHash'].includes(request?.message)) proofReads.push([request.message, request.data.hash]);
            return real.readRpc(path, body, opts);
          },
          chainReader: () => ({
            ...realReader,
            observePassiveTransfer: async (hash, opts) => {
              seenCalls.push({ hash, allowUnretained: opts?.allowUnretained });
              if (!opts?.allowUnretained) return { status: 'unavailable', reason: 'no retained copy' };
              original = { status: 'included', execution: 'executed', txHash: hash, blockNumber: p.node.block.number, includedAt: Date.now(), nonce: tx.content.nonce, amountOs: tx.content.amount, payer: tx.content.from, payee: tx.content.to };
              return original;
            },
          }),
        };
      },
      verifyDealOver: ({ chain }) => async () => {
        assert.equal(Object.hasOwn(chain, 'observePassiveTransfer'), false);
        assert.equal(chain.getIdentities, baseParts.chain.getIdentities);
        observeTransferResult = await chain.observeTransfer(tx.hash);
        observePurchaseResult = await chain.observePurchaseTransfer(tx.hash);
        return { verification: { outcome: 'awaiting_inclusion' } };
      },
    },
    db, ops: services.ops, coordinates: services.coordinates, journal: services.clientJournal,
    held: holds, deliver: async () => {}, now: Date.now, paused: () => false, stopped: () => false,
  });
  await check(due()[0], new AbortController().signal);
  await close();
  assert.deepEqual(seenCalls, [
    { hash: tx.hash, allowUnretained: false },
    { hash: tx.hash, allowUnretained: true },
  ]);
  assert.deepEqual(proofReads, [['getTransactionStatus', tx.hash], ['getTxByHash', tx.hash]]);
  assert.equal(observePurchaseResult, original);
  assert.notEqual(observeTransferResult?.status, 'included');
  assert.deepEqual([observePurchaseResult?.status, observePurchaseResult?.txHash], ['included', tx.hash]);
});

test('the session chain reader uses the saved copy bound to its wallet and rejects when the session ends during the read', async (t) => {
  const node = paymentNode();
  const w = await admittedSessionWorld(t, { node });
  const buyer = await w.linkBuyer();
  const { prepared } = await w.openSession(buyer);
  const { db, services: { coordinates, switchOn: { relayAccess } } } = w.h.app;
  const sessionChain = w.captured.protocols.at(-1).chain;
  const signed = signedPayment({ wallet: buyer.user.wallet, payee: SELLER.address, amountOs: prepared.terms.price.amountOs });
  const tx = asConfirmed(signed);
  coordinates.save({ operationId: prepared.id, kind: 'dem-transfer', network: prepared.terms.network, from: buyer.wallet,
    nonceFence: signed.content.nonce - 1, expectedNonce: signed.content.nonce, target: SELLER.address, amountOs: signed.content.amount,
    payload: { content: signed.content } });
  Object.assign(node, includedAnswers(signed));

  // Without sourceDisposition and without a saved copy, answers unavailable.
  assert.deepEqual(await sessionChain.observePurchaseTransfer(tx.hash), { status: 'unavailable', reason: 'no signed copy to compare with' });

  // With a saved copy for this wallet, verifies through the real source reader and answers its observation.
  transaction(db, () => {
    const relay = relayAccess.mint({ operationId: prepared.id, phases: RELAY_PHASES });
    const now = () => Date.now();
    db.prepare(`INSERT INTO signed_relay_grants
      (capability_hash, operation_id, account_id, wallet, kind, approved_hash, issuer, lane_stage, first_signed_phase, signed_at, expires_at, confirmed_hash, confirmed_canonical_hash)
      VALUES (?, ?, ?, ?, 'pay', ?, 'handoff', 'signed', 'bind', ?, ?, ?, ?)`)
      .run(relay.capabilityHash, prepared.id, buyer.accountId, buyer.wallet, tx.hash, now(), now() + 60_000, tx.hash, digest(tx));
    saveConfirmedPaymentCopy({ db, operationId: prepared.id, capabilityHash: relay.capabilityHash, wallet: buyer.wallet, hash: tx.hash, canonicalHash: digest(tx), transaction: tx, now });
  });
  assert.equal((await sessionChain.observePurchaseTransfer(tx.hash)).status, 'included');

  // Another wallet's confirmed payment copy is never returned for this session.
  const other = createEphemeralWallet();
  const otherSigned = signedPayment({ wallet: other, payee: SELLER.address, amountOs: prepared.terms.price.amountOs, nonce: signed.content.nonce + 1 });
  const otherTx = asConfirmed(otherSigned);
  const otherOpId = 'other-op';
  const baseOp = db.prepare('SELECT * FROM operations WHERE id = ?').get(prepared.id);
  const baseCoords = db.prepare('SELECT * FROM write_coordinates WHERE operation_id = ?').get(prepared.id);
  transaction(db, () => {
    const now = () => Date.now();
    const otherTerms = { ...JSON.parse(baseOp.terms), buyer: { ...JSON.parse(baseOp.terms).buyer, wallet: other.address } };
    const insertRow = (table, row) => db.prepare(`INSERT INTO ${table} (${Object.keys(row)}) VALUES (${Object.keys(row).map(() => '?')})`).run(...Object.values(row));
    insertRow('operations', { ...baseOp, id: otherOpId, idempotency_key: otherOpId, job_id: null, handoff_token_hash: sha256Hex(otherOpId), terms: JSON.stringify(otherTerms) });
    insertRow('write_coordinates', { ...baseCoords, operation_id: otherOpId, from_address: other.address, nonce_fence: otherSigned.content.nonce - 1, expected_nonce: otherSigned.content.nonce });
    const relay = relayAccess.mint({ operationId: otherOpId, phases: RELAY_PHASES });
    db.prepare(`INSERT INTO signed_relay_grants
      (capability_hash, operation_id, account_id, wallet, kind, approved_hash, issuer, lane_stage, first_signed_phase, signed_at, expires_at, confirmed_hash, confirmed_canonical_hash)
      VALUES (?, ?, ?, ?, 'pay', ?, 'handoff', 'signed', 'bind', ?, ?, ?, ?)`)
      .run(relay.capabilityHash, otherOpId, buyer.accountId, other.address, otherTx.hash, now(), now() + 60_000, otherTx.hash, digest(otherTx));
    saveConfirmedPaymentCopy({ db, operationId: otherOpId, capabilityHash: relay.capabilityHash, wallet: other.address, hash: otherTx.hash, canonicalHash: digest(otherTx), transaction: otherTx, now });
  });
  Object.assign(node, includedAnswers(otherSigned));
  assert.deepEqual(await sessionChain.observePurchaseTransfer(otherTx.hash), { status: 'unavailable', reason: 'no signed copy to compare with' });

  // A session that ends during the second read throws not_found.
  Object.assign(node, includedAnswers(signed));
  let unlinked = false, bodyCalls = 0;
  node.during = (message) => {
    if (message === 'getTxByHash') {
      bodyCalls += 1;
      // The first getTxByHash is inside observeTransfer; the second is the chain reader's copy verification read.
      if (bodyCalls >= 2) { unlinked = true; db.prepare('DELETE FROM wallets WHERE address = ?').run(buyer.wallet); }
    }
  };
  await assert.rejects(() => sessionChain.observePurchaseTransfer(tx.hash), { code: 'not_found' });
  assert.equal(unlinked, true);
});

test('the real delivery step runs after a restart settlement from the saved copy without a journal record', async (t) => {
  const node = paymentNode();
  const w = await admittedSessionWorld(t, { node });
  const buyer = await w.linkBuyer();
  const { prepared } = await w.openSession(buyer);
  const { accountId, wallet } = buyer;
  const operationId = prepared.id;
  const { db, services } = w.h.app;
  const signed = signedPayment({ wallet: buyer.user.wallet, payee: SELLER.address, amountOs: prepared.terms.price.amountOs });
  const state = { ...services.ops.get(accountId, operationId).state };
  state.protocol = { ...state.protocol, stage: 'seller-committed', commitment: { contentHash: 'c'.repeat(64), signer: SELLER.claim, committedAt: new Date().toISOString() } };
  db.prepare('UPDATE operations SET status = ?, state = ? WHERE id = ?').run('payment_handoff', JSON.stringify(state), operationId);
  const { nonce } = signed.content;
  const payload = { content: { ...signed.content, gcr_edits: undefined, reference_block: undefined, from_ed25519_address: undefined } };
  services.coordinates.save({ operationId, kind: 'dem-transfer', network: prepared.terms.network, from: wallet,
    nonceFence: nonce - 1, expectedNonce: nonce, target: prepared.terms.seller.payee, amountOs: prepared.terms.price.amountOs, payload });
  Object.assign(node, includedAnswers(signed));
  services.switchOn.reserveEffectIds({ operationId, accountId, wallet, effect: 'protocolRecheck' });
  const tx = asConfirmed(signed);
  const seeded = transaction(db, () => {
    const relay = services.switchOn.relayAccess.mint({ operationId, phases: RELAY_PHASES });
    const now = () => Date.now();
    const canonicalHash = digest(tx);
    db.prepare(`INSERT INTO signed_relay_grants
      (capability_hash, operation_id, account_id, wallet, kind, approved_hash, issuer, lane_stage, first_signed_phase, signed_at, expires_at, confirmed_hash, confirmed_canonical_hash)
      VALUES (?, ?, ?, ?, 'pay', ?, 'handoff', 'signed', 'bind', ?, ?, ?, ?)`)
      .run(relay.capabilityHash, operationId, accountId, wallet, tx.hash, now(), now() + 60_000, tx.hash, canonicalHash);
    saveConfirmedPaymentCopy({ db, operationId, capabilityHash: relay.capabilityHash, wallet, hash: tx.hash, canonicalHash, transaction: tx, now });
    return { relay, tx };
  });

  const parsedLogs = () => w.h.logs.map((line) => JSON.parse(line));
  const deliveryDone = () => {
    const current = w.h.app.services.ops.get(accountId, operationId)?.state?.protocol;
    return parsedLogs().some(({ event }) => event === 'purchase_restart_delivery_failed')
      || (current?.attempts?.length ?? 0) > 0;
  };
  const before = parsedLogs().filter(({ event }) => event === 'purchase_restart_readback').length;
  await w.restart();
  await until(() => parsedLogs().filter(({ event }) => event === 'purchase_restart_readback').length > before);
  await until(deliveryDone);

  const readback = parsedLogs().filter(({ event }) => event === 'purchase_restart_readback').at(-1);
  assert.equal(readback.outcome, 'verified');
  const op = w.h.app.services.ops.get(accountId, operationId);
  const coords = w.h.app.services.coordinates.get(operationId);
  assert.equal(op.status, 'settled_verified');
  assert.equal(Boolean(coords.verifiedAt), true);
  assert.equal(w.h.app.services.ops.history(operationId).filter(({ type }) => type === 'restart_delivery_started').length, 1);
  const deliveryFailures = parsedLogs().filter(({ event }) => event === 'purchase_restart_delivery_failed');
  assert.deepEqual(deliveryFailures, []);
  assert.equal(op.state.protocol.stage, 'payment-observed');
  assert.deepEqual(op.state.protocol.transfer, { txHash: tx.hash, blockNumber: node.block.number, includedAt: node.block.content.timestamp * 1000 });
  assert.deepEqual(op.state.protocol.attempts.map(({ step, outcome, reason }) => ({ step, outcome, reason })), [
    { step: 'native-evidence', outcome: 'held', reason: 'paid, delivery not confirmed yet; do not pay again (held: this purchase has no saved seller capability)' },
  ]);
  const { chain } = w.h.app.services.switchOn.restartParts;
  const lane = nativeWalletLaneKey({ network: chain.network, chainIdentity: chain.pinnedIdentity }, wallet);
  const journal = w.h.app.services.clientJournal;
  assert.equal((await journal.get(`devnet/native-transfer/${tx.hash}`)) ?? null, null);
  const laneRecord = await journal.get(lane);
  assert.notEqual(laneRecord?.hash, tx.hash);
  assert.notEqual(laneRecord?.signedTransaction?.hash, tx.hash);
  const evidence = w.captured.protocols.at(-1).dacsProtocol.nativePaymentEvidence;
  const observed = await evidence.observeDemosTransfer(tx.hash);
  assert.deepEqual(
    { status: observed.status, txHash: observed.txHash, blockNumber: observed.blockNumber, payer: observed.payer, payee: observed.payee, amountOs: observed.amountOs },
    { status: 'included', txHash: tx.hash, blockNumber: node.block.number, payer: wallet.slice(2).toLowerCase(), payee: SELLER.address.slice(2).toLowerCase(), amountOs: tx.content.amount },
  );
  assert.deepEqual(node.sent, []);
  assertNoCopy(w.h.logs.join('\n'), seeded, 'logs');
});
