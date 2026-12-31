// Targeted checks for recorded-order restart cancel: earlier paid purchases from the same seller with the same price,
// expired approval windows on the page view, signed eb rows of unknown kind, real finished sr2/wallet and sr2/adapter rows,
// view gating before reading the whole journal without caching, and negative guards on repeated decline and paymentProof.
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createServer } from 'node:http';
import { unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalize, contentHash } from '@kynesyslabs/dacs';
import { agreementRequestHash } from '@kynesyslabs/dacs-client';
import { createPurchaseWalletBridge } from '@kynesyslabs/dacs-client/purchase/wallet-bridge';
import { nativeWalletLaneKey } from '@kynesyslabs/dacs-client/wallet/effect-history';
import { TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';

const { sha256Hex } = await import('../src/util/ids.mjs');
const { createLaneView } = await import('../src/portal/agreement-create-lane.mjs');
const { createPortalRouter } = await import('../src/portal/routes.mjs');
const { createRestartCancel, CANCEL_REASON } = await import('../src/sdk/restart-readback.mjs');
const { OperationError } = await import('../src/operations.mjs');
const { SELLER, admittedSessionWorld } = await import('./helpers/admitted-session.mjs');
const { signedAgreement, signedCreateRecord } = await import('./helpers/create-evidence-world.mjs');
const { databaseRows } = await import('./helpers/database-rows.mjs');
const { committedOrder } = await import('./helpers/relinked-purchase-world.mjs');
const { startToDeliveryWorld } = await import('./helpers/start-to-delivery-world.mjs');
const { createStorageNode } = await import('./helpers/storage-node.mjs');
const { testClock } = await import('./helpers/relay-world.mjs');
const { postJson, routedFetch, tp1Node } = await import('./helpers/switch-on-world.mjs');

const { chainIdentity: CHAIN, network: NETWORK } = TP1_APPROVED_IDENTITY_RECORD;
const MANY = { purchaseLimits: { maxUnpaidPerAccount: 999, maxUnpaidPerWallet: 999, maxStartsPerHour: 999 } };
const HASH_B = 'b'.repeat(64);
const OTHER_PAYEE = '0x' + '8'.repeat(64);
const CLAIMS_VERSION = 'dacs-chatgpt-plugin/native-transfer-claims/v1';
const asSigner = (role, wallet) => ({ role, address: wallet.address, primaryClaim: wallet.claim, signBytes: wallet.signBytes });

function withTriggerDropped(db, triggerName, fn) {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ?").get(triggerName);
  db.exec(`DROP TRIGGER IF EXISTS ${triggerName}`);
  try {
    return fn();
  } finally {
    if (row?.sql) db.exec(row.sql);
  }
}

function realReceiptFor(w, order) {
  const { db, services: { ops } } = w.h.app;
  const req = JSON.parse(Buffer.from(db.prepare('SELECT request_bytes FROM agreement_create_deliveries WHERE operation_id = ?').get(order.id).request_bytes).toString('utf8'));
  const { state } = ops.get(w.buyer.accountId, order.id);
  const receipt = state.protocol.agreement.anchorReceipt;
  receipt.logicalAddress = req.logicalAddress;
  receipt.contentHash = req.contentHash;
  receipt.nativeAddress = req.transaction.content.to;
  db.prepare('UPDATE operations SET state = ? WHERE id = ?').run(JSON.stringify(state), order.id);
  return { req, receipt };
}

async function recordedOrder(w, key, status = 'awaiting_approval') {
  const order = await committedOrder(w, key, status);
  const { req, receipt } = realReceiptFor(w, order);
  const op = w.h.app.services.ops.get(w.buyer.accountId, order.id);
  const nativeLane = nativeWalletLaneKey({ network: op.terms.network, chainIdentity: op.terms.domain.chainIdentity }, w.buyer.wallet);
  return { ...order, req, receipt, op, nativeLane };
}

function makeCancel(w, order, entriesFn, savedDelivery) {
  const { db, services: { ops, accounts, coordinates, switchOn: { currentBindingDigest, delivery, signedLane } } } = w.h.app;
  const held = new Map([[order.id, 'recovery_readback_only']]);
  return {
    held,
    cancel: createRestartCancel({
      db, ops, accounts, held, starts: null, currentBindingDigest, stopped: () => false, now: Date.now,
      journalOf: () => ({ entries: async () => entriesFn(), withWalletLock: (_k, fn) => fn() }),
      coordinates, deliveryOf: () => savedDelivery ?? delivery, signedLaneOf: () => signedLane,
    }),
  };
}

function sampleNativeTx(w, order, { nonce, to = order.op.terms.seller.payee, hasNonce = true } = {}) {
  const content = { type: 'native', from: w.buyer.wallet, to, amount: order.op.terms.price.amountOs };
  if (hasNonce) content.nonce = nonce;
  return { hash: HASH_B, content };
}

function ebNativeSigned(order, tx) {
  const bytes = Buffer.from(JSON.stringify(tx)).toString('base64');
  const artifactHash = sha256Hex(Buffer.from(bytes, 'base64'));
  const key = `eb/${encodeURIComponent(order.nativeLane)}/${artifactHash}/p1/signed`;
  return [key, { lane: order.nativeLane, artifactHash, passId: 'p1', state: 'signed', kind: 'native', operationId: 'earlier-op', bytes }];
}

function claimEntry(w, order, claim) {
  const key = `devnet/transfer-claims/${JSON.stringify([order.op.terms.network, order.op.terms.domain.chainIdentity, w.buyer.wallet])}`;
  return [key, { transferClaims: CLAIMS_VERSION, claims: [claim] }];
}

function createNode(clock) {
  const storage = createStorageNode(clock), base = tp1Node();
  const node = Object.assign(base, { storage, sent: [], storageReads: 0 });
  const orig = base.fetch;
  node.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const call = init.body ? JSON.parse(init.body).params?.[0] ?? {} : {};
    if (call.extra !== undefined) {
      node.sent.push(call.extra);
      throw new Error(`node was asked for ${call.extra}`);
    }
    if (url.pathname.startsWith('/storage-program/')) {
      node.storageReads += 1;
      return Response.json(storage.readNode(url, call));
    }
    if (['getNetworkInfo', 'getTransactionStatus', 'getTxByHash', 'getBlockByNumber', 'searchStoragePrograms', 'getAddressNonce'].includes(call.message)) {
      const answer = storage.readNode(url, call);
      if (answer) return Response.json(answer);
    }
    return orig(input, init);
  };
  return node;
}

const cancelToolRaw = (w, order) => w.buyer.user.call('cancel_wallet_handoff', { operationId: order.id });

test('earlier paid purchase from the same seller with the same price passes; equal, higher and missing nonces refuse for any payee', async (t) => {
  await t.test('older paid purchase rows from the same seller and price pass', async (sub) => {
    const w = await startToDeliveryWorld(sub, { settings: MANY });
    const order = await recordedOrder(w, 'same-seller-old-paid');
    await w.restartApp();
    const cleanEntries = await w.h.app.services.clientJournal.entries();
    const createNonce = Number(order.receipt.nonce);
    assert.ok(createNonce >= 1, 'order record nonce must be at least 1');

    const { cancel: checkClean } = makeCancel(w, order, () => cleanEntries);
    assert.equal(await checkClean.canCancelRecorded({ accountId: w.buyer.accountId, operationId: order.id, wallet: w.buyer.wallet }), true);

    const oldTx = sampleNativeTx(w, order, { nonce: createNonce - 1, to: order.op.terms.seller.payee });
    const withOldPaid = [
      ...cleanEntries,
      ebNativeSigned(order, oldTx),
      [`devnet/native-transfer/${HASH_B}`, { stage: 'observed', signedTransaction: oldTx }],
      claimEntry(w, order, { nonce: createNonce - 1, to: order.op.terms.seller.payee, amountOs: order.op.terms.price.amountOs, leaseId: 'old-lease' }),
    ];
    const { cancel } = makeCancel(w, order, () => withOldPaid);
    const done = await cancel({ accountId: w.buyer.accountId, operationId: order.id, wallet: w.buyer.wallet });
    assert.equal(done.cancelled, true);
    assert.equal(w.status(order), 'cancelled');
  });

  const nonceCases = [
    ['equal nonce', (n) => ({ nonce: n, hasNonce: true }), /may belong to this purchase/],
    ['higher nonce', (n) => ({ nonce: n + 1, hasNonce: true }), /may belong to this purchase/],
    ['missing nonce', () => ({ hasNonce: false }), /unreadable/],
  ];

  for (const [kind, buildEntry] of [
    ['eb native signed', (w, order, to, opts) => ebNativeSigned(order, sampleNativeTx(w, order, { to, ...opts }))],
    ['transfer claim', (w, order, to, opts) => claimEntry(w, order, {
      ...(opts.hasNonce ? { nonce: opts.nonce } : {}),
      to,
      amountOs: order.op.terms.price.amountOs,
      leaseId: 'l1',
    })],
    ['devnet native transfer', (w, order, to, opts) => [`devnet/native-transfer/${HASH_B}`, { stage: 'observed', signedTransaction: sampleNativeTx(w, order, { to, ...opts }) }]],
  ]) {
    for (const [payeeLabel, pickPayee] of [['same seller', (order) => order.op.terms.seller.payee], ['other payee', () => OTHER_PAYEE]]) {
      for (const [nonceLabel, buildOpts, reason] of nonceCases) {
        await t.test(`${kind} (${payeeLabel}, ${nonceLabel}) refuses`, async (sub) => {
          const w = await startToDeliveryWorld(sub, { settings: MANY });
          const order = await recordedOrder(w, `nonce-ref-${kind.slice(0, 2)}-${payeeLabel.slice(0, 2)}-${nonceLabel.slice(0, 2)}`);
          await w.restartApp();
          const cleanEntries = await w.h.app.services.clientJournal.entries();
          const { cancel: checkClean } = makeCancel(w, order, () => cleanEntries);
          assert.equal(await checkClean.canCancelRecorded({ accountId: w.buyer.accountId, operationId: order.id, wallet: w.buyer.wallet }), true);

          const entry = buildEntry(w, order, pickPayee(order), buildOpts(Number(order.receipt.nonce)));
          const { cancel, held } = makeCancel(w, order, () => [...cleanEntries, entry]);
          await assert.rejects(
            cancel({ accountId: w.buyer.accountId, operationId: order.id, wallet: w.buyer.wallet }),
            { code: 'recovery_held', message: reason },
          );
          assert.equal(w.status(order), 'awaiting_approval');
          assert.equal(held.has(order.id), true);
        });
      }
    }
  }

  await t.test('devnet native transfer with lower nonce and unresolved stage refuses', async (sub) => {
    const w = await startToDeliveryWorld(sub, { settings: MANY });
    const order = await recordedOrder(w, 'devnet-unresolved');
    await w.restartApp();
    const cleanEntries = await w.h.app.services.clientJournal.entries();
    const { cancel: checkClean } = makeCancel(w, order, () => cleanEntries);
    assert.equal(await checkClean.canCancelRecorded({ accountId: w.buyer.accountId, operationId: order.id, wallet: w.buyer.wallet }), true);

    const tx = sampleNativeTx(w, order, { nonce: Number(order.receipt.nonce) - 1, to: OTHER_PAYEE });
    const { cancel } = makeCancel(w, order, () => [...cleanEntries, [`devnet/native-transfer/${HASH_B}`, { stage: 'broadcast-accepted', signedTransaction: tx }]]);
    await assert.rejects(
      cancel({ accountId: w.buyer.accountId, operationId: order.id, wallet: w.buyer.wallet }),
      { code: 'recovery_held', message: /may belong to this purchase/ },
    );
    assert.equal(w.status(order), 'awaiting_approval');
  });
});

test('a recorded order that missed its first price approval has no uncertain payment to report', async (t) => {
  const w = await startToDeliveryWorld(t, { settings: MANY });
  const order = await recordedOrder(w, 'expired-first-price');
  w.h.app.db.prepare('UPDATE operations SET expires_at = ? WHERE id = ?').run(new Date(Date.now() - 3_600_000).toISOString(), order.id);
  const view = await w.route(order, 'view');
  assert.equal(view.status, 200);
  assert.match(view.body.evidence.next, /recorded on the network, but its payment was not approved in time/);
  assert.doesNotMatch(JSON.stringify(view.body.evidence), /not known whether your wallet signed or sent/);
  assert.equal(view.body.canDecline, undefined);
  w.h.app.services.ops.record(order.id, 'payment_handout_ungranted');
  const uncertain = await w.route(order, 'view');
  assert.match(uncertain.body.evidence.next, /not known whether your wallet signed or sent this payment\. The purchase stays held\./);
});

test('expired approval window checks recorded-order proof before showing outcomeUnknown on the page view', async (t) => {
  await t.test('expired recorded order with valid proof offers decline instead of outcomeUnknown', async (sub) => {
    const w = await startToDeliveryWorld(sub, { settings: MANY });
    const order = await recordedOrder(w, 'expired-proof-ok');
    w.h.app.db.prepare('UPDATE operations SET expires_at = ? WHERE id = ?').run(new Date(Date.now() - 60_000).toISOString(), order.id);
    await w.restartApp();

    const view = await w.route(order, 'view');
    assert.equal(view.status, 200, JSON.stringify(view.body));
    assert.equal(view.body.evidence.outcomeUnknown, undefined, JSON.stringify(view.body));
    assert.equal(view.body.canDecline, true, JSON.stringify(view.body));
    assert.match(view.body.evidence.next, /order was recorded/i);
    assert.match(view.body.evidence.next, /the price was not paid/i);
    assert.doesNotMatch(view.body.evidence.next, /It is not known whether your wallet signed or sent/i);
    assert.equal(w.status(order), 'awaiting_approval');

    const declined = await w.route(order, 'decline', { page: 'agreement' });
    assert.equal(declined.status, 200, JSON.stringify(declined.body));
    assert.equal(declined.body.status, 'cancelled');
    assert.equal(declined.body.ended?.state, 'ended');
  });

  await t.test('expired recorded order without journal proof keeps outcomeUnknown text and hides decline', async (sub) => {
    const w = await startToDeliveryWorld(sub, { settings: MANY });
    const order = await recordedOrder(w, 'expired-proof-bad');
    const tx = sampleNativeTx(w, order, { nonce: Number(order.receipt.nonce) + 1 });
    const [key, value] = ebNativeSigned(order, tx);
    await w.h.app.services.clientJournal.put(key, value);
    w.h.app.db.prepare('UPDATE operations SET expires_at = ? WHERE id = ?').run(new Date(Date.now() - 60_000).toISOString(), order.id);
    await w.restartApp();

    const view = await w.route(order, 'view');
    assert.equal(view.status, 200, JSON.stringify(view.body));
    assert.equal(view.body.canDecline, undefined, JSON.stringify(view.body));
    assert.equal(view.body.evidence.outcomeUnknown, true, JSON.stringify(view.body));
    assert.match(view.body.evidence.next, /It is not known whether your wallet signed or sent/i);
    assert.doesNotMatch(view.body.evidence.next, /the price was not paid|You can end this purchase/i);
  });

  await t.test('expired recorded order without delivery row keeps outcomeUnknown text and hides decline', async (sub) => {
    const w = await startToDeliveryWorld(sub, { settings: MANY });
    const order = await recordedOrder(w, 'expired-proof-no-delivery');
    w.h.app.db.prepare('UPDATE operations SET expires_at = ? WHERE id = ?').run(new Date(Date.now() - 60_000).toISOString(), order.id);
    withTriggerDropped(w.h.app.db, 'agreement_create_deliveries_no_delete', () => {
      w.h.app.db.prepare('DELETE FROM agreement_create_deliveries WHERE operation_id = ?').run(order.id);
    });
    await w.restartApp();

    const view = await w.route(order, 'view');
    assert.equal(view.status, 200, JSON.stringify(view.body));
    assert.equal(view.body.canDecline, undefined, JSON.stringify(view.body));
    assert.equal(view.body.evidence.outcomeUnknown, true, JSON.stringify(view.body));
    assert.match(view.body.evidence.next, /It is not known whether your wallet signed or sent/i);
  });
});

test('a signed eb row of a kind other than create and native refuses', async (t) => {
  for (const [label, kindField] of [
    ['missing kind', {}],
    ['null kind', { kind: null }],
    ['empty kind', { kind: '' }],
    ['unknown kind', { kind: 'other' }],
  ]) {
    await t.test(label, async (sub) => {
      const w = await startToDeliveryWorld(sub, { settings: MANY });
      const order = await recordedOrder(w, `eb-kind-${label.replaceAll(' ', '-')}`);
      await w.restartApp();
      const cleanEntries = await w.h.app.services.clientJournal.entries();
      const { cancel: checkClean } = makeCancel(w, order, () => cleanEntries);
      assert.equal(await checkClean.canCancelRecorded({ accountId: w.buyer.accountId, operationId: order.id, wallet: w.buyer.wallet }), true);

      const bytes = Buffer.from(JSON.stringify({ opaque: true })).toString('base64');
      const key = `eb/${encodeURIComponent(order.nativeLane)}/${HASH_B}/p1/signed`;
      const row = { lane: order.nativeLane, artifactHash: HASH_B, passId: 'p1', state: 'signed', ...kindField, operationId: 'other-op', bytes };
      const { cancel, held } = makeCancel(w, order, () => [...cleanEntries, [key, row]]);
      await assert.rejects(
        cancel({ accountId: w.buyer.accountId, operationId: order.id, wallet: w.buyer.wallet }),
        { code: 'recovery_held', message: /unreadable/ },
      );
      assert.equal(w.status(order), 'awaiting_approval');
      assert.equal(held.has(order.id), true);
    });
  }
});

async function checkSavedCreate(t, change) {
  const w = await startToDeliveryWorld(t, { settings: MANY });
  const order = await recordedOrder(w, 'create-proof');
  await w.restartApp();
  const { db, services: { switchOn: { delivery }, clientJournal } } = w.h.app;
  const args = { accountId: w.buyer.accountId, operationId: order.id, wallet: w.buyer.wallet };
  // Keep the delivery reader's answer fixed to exercise the restart reader's own database checks.
  const saved = delivery.releaseRecord(args);
  db.prepare('DELETE FROM relay_capabilities WHERE operation_id = ?').run(order.id);
  const entries = await clientJournal.entries();
  let reads = 0;
  const { cancel, held } = makeCancel(w, order, () => { reads++; return entries; }, { releaseRecord: () => saved });
  assert.equal(await cancel.canCancelRecorded(args), true);
  assert.equal(reads, 1);
  change(db, order);
  const before = databaseRows(db);
  assert.equal(await cancel.canCancelRecorded(args), false);
  assert.equal(reads, 1);
  await assert.rejects(cancel(args), { code: 'recovery_held' });
  assert.equal(held.get(order.id), 'recovery_readback_only');
  assert.equal(w.status(order), 'awaiting_approval');
  assert.equal(databaseRows(db), before);
}

for (const [name, change] of [
  ['no grant', "DELETE FROM signed_relay_grants WHERE operation_id = ? AND kind = 'create'"],
  ['a second grant', `INSERT INTO signed_relay_grants
    (capability_hash, operation_id, account_id, wallet, kind, approved_hash, issuer, expires_at)
    SELECT '${HASH_B}', operation_id, account_id, wallet, kind, approved_hash, issuer, expires_at
    FROM signed_relay_grants WHERE operation_id = ? AND kind = 'create'`],
  ['another approved hash', `UPDATE signed_relay_grants SET approved_hash = '${HASH_B}' WHERE operation_id = ? AND kind = 'create'`],
  ['another account', "UPDATE signed_relay_grants SET account_id = 'other' WHERE operation_id = ? AND kind = 'create'"],
  ['another wallet', "UPDATE signed_relay_grants SET wallet = '0x' || lower(hex(zeroblob(32))) WHERE operation_id = ? AND kind = 'create'"],
  ['an unsigned grant', `UPDATE signed_relay_grants SET lane_stage = 'unsigned', first_signed_phase = NULL, signed_at = NULL
    WHERE operation_id = ? AND kind = 'create'`],
]) {
  test(`recorded order stays held with ${name} for the CREATE request`, t => checkSavedCreate(t, (db, order) => {
    if (name === 'no grant') db.prepare(`DELETE FROM signed_relay_auth WHERE capability_hash IN
      (SELECT capability_hash FROM signed_relay_grants WHERE operation_id = ? AND kind = 'create')`).run(order.id);
    assert.equal(db.prepare(change).run(order.id).changes, 1);
  }));
}

for (const hash of [null, 'g'.repeat(64)]) {
  test(`recorded order checks a ${hash === null ? 'missing' : 'non-hex'} canonical hash before reading the journal`, t => checkSavedCreate(t, (db, order) => {
    assert.equal(db.prepare("UPDATE signed_relay_grants SET confirmed_canonical_hash = ? WHERE operation_id = ? AND kind = 'create'")
      .run(hash, order.id).changes, 1);
  }));
}

test('recorded order matches the CREATE destination to the receipt independently of the storage address', t => checkSavedCreate(t, (db, order) => {
  const { req, receipt } = order;
  assert.equal(req.transaction.content.data[1].storageAddress, receipt.nativeAddress);
  req.transaction.content.to = '0x' + HASH_B;
  const hash = agreementRequestHash(req);
  assert.equal(db.prepare('UPDATE agreement_create_deliveries SET request_bytes = ?, request_hash = ? WHERE operation_id = ?')
    .run(Buffer.from(canonicalize(req)), hash, order.id).changes, 1);
  assert.equal(db.prepare("UPDATE signed_relay_grants SET approved_hash = ? WHERE operation_id = ? AND kind = 'create'")
    .run(hash, order.id).changes, 1);
}));

for (const column of ['confirmed_hash', 'confirmed_canonical_hash']) {
  test(`recorded cancellation checks the CREATE grant's ${column} against the signed transaction`, async (t) => {
    const w = await startToDeliveryWorld(t, { settings: MANY });
    const order = await recordedOrder(w, 'confirmation');
    await w.restartApp();
    assert.equal((await w.route(order, 'view')).body.canDecline, true);
    const { db } = w.h.app;
    assert.equal(db.prepare(`UPDATE signed_relay_grants SET ${column} = ? WHERE operation_id = ? AND kind = 'create' AND ${column} <> ?`)
      .run(HASH_B, order.id, HASH_B).changes, 1);
    const before = databaseRows(db);
    const answer = await w.buyer.user.call('cancel_wallet_handoff', { operationId: order.id });
    assert.equal(answer.value.error, 'recovery_held');
    assert.equal(databaseRows(db), before);
    assert.equal((await w.route(order, 'view')).body.canDecline, undefined);
  });
}

test('real finished sr2/wallet and sr2/adapter rows from CREATE recheck pass recorded-order cancel', async (t) => {
  const clock = testClock(Math.ceil(Date.now() / 1000) * 1000);
  const node = createNode(clock);
  const w = await admittedSessionWorld(t, { appOptions: { fetchImpl: routedFetch(node) } });
  const buyer = await w.linkBuyer();
  const { prepared, journal, sourceCapability } = await w.openSession(buyer);
  const { accountId, wallet } = buyer, operationId = prepared.id;
  const { db } = w.h.app, services = () => w.h.app.services;
  const writer = `did:demos:agent:${wallet.slice(2)}`;
  const artifact = signedAgreement(asSigner('buyer', buyer.user.wallet), asSigner('seller', SELLER), prepared.terms.protocol.jobId, 2048, '"');
  const agreementHash = contentHash(artifact);
  const logicalAddress = `dacs3:agreement:${prepared.terms.protocol.jobId}`;

  const opState = { ...services().ops.get(accountId, operationId).state };
  opState.protocol = { ...opState.protocol, stage: 'agreement-signing' };
  db.prepare('UPDATE operations SET state = ? WHERE id = ?').run(JSON.stringify(opState), operationId);
  services().switchOn.reserveEffectIds({ operationId, accountId, wallet, effect: 'agreementSubmit' });

  const deliveryWallet = services().switchOn.delivery.walletFactoryFor(operationId)();
  let capturedRequest = null;
  const bridge = createPurchaseWalletBridge({
    walletFactory: () => ({
      rpcUrl: sourceCapability.pins.endpoint,
      network: sourceCapability.pins.network,
      journal,
      sourceCapability,
      requestWallet: () => ({
        enforcesFeeCeiling: true,
        getPublicAccount: () => ({ address: wallet }),
        getWriteProfile: () => deliveryWallet.getWriteProfile(),
        request: async (req, opts) => {
          capturedRequest = req.params[0];
          return deliveryWallet.request(req, opts);
        },
      }),
    }),
  });
  const anchored = await bridge.anchor({ logicalAddress, artifact, writer, artifactKind: 'Agreement', receiptContentHash: agreementHash }, '1000000000000000000');
  assert.equal(anchored.status, 'indeterminate');
  assert.ok(capturedRequest);

  // The fetch and the send leave the claimed row with its relay grant and admissions.
  const capabilityHash = sha256Hex('create-capability'), sentAt = Date.now();
  const buyerSigner = asSigner('buyer', buyer.user.wallet);
  const baseRecord = { ...await signedCreateRecord(buyerSigner, capturedRequest, '1000000000'), signatureDomain: { activated: false, chainId: null } };
  const signedCreate = baseRecord.signedTransaction, lane = baseRecord.lane;
  const { start_id: startId } = db.prepare('SELECT start_id FROM purchase_session_recovery WHERE operation_id = ?').get(operationId);
  db.prepare("UPDATE agreement_create_deliveries SET state = 'claimed', claimed_at = ?, start_record_id = ?, claim_expires_at = ?, journal_capability_hash = ? WHERE operation_id = ?")
    .run(new Date(clock.now()).toISOString(), startId, String(sentAt + 600_000), sha256Hex('journal-capability'), operationId);
  db.prepare(`INSERT INTO signed_relay_grants SELECT ?, operation_id, account_id, wallet, 'create', request_hash, 'claim', ?, 'signed', 'bind', ?, ?, ?, ?, NULL, NULL
    FROM agreement_create_deliveries WHERE operation_id = ?`).run(capabilityHash, sentAt + 600_000, sentAt, sha256Hex('lease'), signedCreate.hash, sha256Hex(canonicalize(signedCreate)), operationId);
  for (const phase of ['bind', 'signature', 'confirmTx', 'broadcast', 'broadcastTx']) {
    db.prepare('INSERT INTO signed_relay_auth VALUES (?, ?, ?, ?, ?)').run(sha256Hex(phase), capabilityHash, HASH_B, phase, sentAt);
  }

  const networkBinding = await sourceCapability.observeBinding();
  const nativeLane = nativeWalletLaneKey({ network: NETWORK, chainIdentity: CHAIN }, wallet);
  const nativeRow = { hash: signedCreate.hash, nonce: signedCreate.content.nonce, stage: 'broadcast-accepted', signedTransaction: signedCreate, networkBinding };
  await createLaneView({ journal }).put(lane, baseRecord);
  await journal.put(nativeLane, nativeRow);
  await journal.put(`devnet/native-transfer/${signedCreate.hash}`, nativeRow);

  node.storage.include(signedCreate);
  await w.restart();
  const token = services().ops.handoffTokenFor(operationId);
  const rechecked = await postJson(w.h, `/portal/api/purchase/${operationId}/protocol/recheck`, { token, resume: true });
  assert.deepEqual([rechecked.status, rechecked.body.status], [200, 'agreement_pending']);

  const entries = await services().clientJournal.entries();
  const sr2Wallet = entries.find(([key]) => key === `sr2/wallet/${lane}`);
  const sr2Adapter = entries.find(([key]) => key.startsWith('sr2/adapter/'));
  assert.equal(sr2Wallet?.[1]?.stage, 'broadcast-accepted');
  assert.equal(sr2Wallet?.[1]?.observation, 'native-read-visible');
  assert.equal(sr2Adapter?.[1]?.stage, 'verified');

  // Move operation to seller-committed awaiting_approval with the matching receipt from the real recheck.
  const finishedState = { ...services().ops.get(accountId, operationId).state };
  finishedState.protocol = {
    ...finishedState.protocol,
    stage: 'seller-committed',
    agreement: {
      anchorReceipt: {
        ...sr2Wallet[1].anchorReceipt,
        state: 'finalized',
        observationDisposition: 'established',
        writer,
        nonce: String(signedCreate.content.nonce),
        logicalAddress,
        contentHash: capturedRequest.contentHash,
        transactionRef: { value: signedCreate.hash },
      },
    },
  };
  const liveDb = w.h.app.db;
  liveDb.prepare("UPDATE operations SET status = 'awaiting_approval', state = ? WHERE id = ?").run(JSON.stringify(finishedState), operationId);
  liveDb.prepare("UPDATE purchase_session_recovery SET state = 'recovered', revision = revision + 1 WHERE operation_id = ?").run(operationId);
  liveDb.prepare('DELETE FROM stop_suspensions WHERE operation_id = ?').run(operationId);

  const createBytes = Buffer.from(JSON.stringify(signedCreate), 'utf8');
  const createArtifactHash = sha256Hex(createBytes);
  const ebPrefix = `eb/${encodeURIComponent(nativeLane)}/${createArtifactHash}/p1/`;
  const observedNative = {
    stage: 'observed',
    hash: signedCreate.hash,
    nonce: signedCreate.content.nonce,
    networkBinding,
    receipt: { finalized: true },
    signedTransaction: signedCreate,
  };
  const finishedEntries = [
    sr2Wallet,
    sr2Adapter,
    [nativeLane, observedNative],
    [`devnet/native-transfer/${signedCreate.hash}`, observedNative],
    [`${ebPrefix}signed`, { lane: nativeLane, artifactHash: createArtifactHash, passId: 'p1', state: 'signed', kind: 'create', operationId, bytes: createBytes.toString('base64') }],
    [`${ebPrefix}confirm-acknowledged`, { lane: nativeLane, artifactHash: createArtifactHash, passId: 'p1', state: 'confirm-acknowledged', kind: 'create', operationId }],
    [`${ebPrefix}dispatch-acknowledged`, { lane: nativeLane, artifactHash: createArtifactHash, passId: 'p1', state: 'dispatch-acknowledged', kind: 'create', operationId }],
  ];

  const { ops, accounts, coordinates, switchOn: { currentBindingDigest, delivery, signedLane } } = w.h.app.services;
  const held = new Map([[operationId, 'recovery_readback_only']]);
  const cancel = createRestartCancel({
    db: liveDb, ops, accounts, held, starts: null, currentBindingDigest, stopped: () => false, now: Date.now,
    journalOf: () => ({ entries: async () => finishedEntries, withWalletLock: (_k, fn) => fn() }),
    coordinates, deliveryOf: () => delivery, signedLaneOf: () => signedLane,
  });
  const done = await cancel({ accountId, operationId, wallet });
  assert.equal(done.cancelled, true);
  assert.equal(ops.get(accountId, operationId).status, 'cancelled');
});

test('view reads the whole journal only after cheaper checks pass, caches nothing, and cancel reads fresh', async (t) => {
  await t.test('cheaper failing checks perform zero journal reads', async (sub) => {
    const w = await startToDeliveryWorld(sub, { settings: MANY });
    const order = await recordedOrder(w, 'p33-cheap-gates');
    await w.restartApp();
    let reads = 0;
    const origEntries = w.h.app.services.clientJournal.entries.bind(w.h.app.services.clientJournal);
    w.h.app.services.clientJournal.entries = async () => { reads += 1; return origEntries(); };

    // Stop file
    const stopFile = join(w.h.config.dataDir, 'KILL');
    writeFileSync(stopFile, 'stop');
    try {
      const view = await w.route(order, 'view');
      assert.equal(view.body.canDecline, undefined);
      assert.equal(reads, 0, 'stop file skips journal read');
    } finally { unlinkSync(stopFile); }

    // Saved pause
    w.h.app.db.prepare("INSERT INTO stop_suspensions (operation_id, observed_at, cause, route) VALUES (?, ?, 'stopped', 'test')").run(order.id, new Date().toISOString());
    assert.equal((await w.route(order, 'view')).body.canDecline, undefined);
    assert.equal(reads, 0, 'saved pause skips journal read');
    w.h.app.db.prepare('DELETE FROM stop_suspensions WHERE operation_id = ?').run(order.id);

    // Non-recovered recovery row
    w.h.app.db.prepare("UPDATE purchase_session_recovery SET state = 'active', revision = revision + 1 WHERE operation_id = ?").run(order.id);
    assert.equal((await w.route(order, 'view')).body.canDecline, undefined);
    assert.equal(reads, 0, 'active recovery row skips journal read');
    w.h.app.db.prepare("UPDATE purchase_session_recovery SET state = 'recovered', revision = revision + 1 WHERE operation_id = ?").run(order.id);

    // New wallet link
    await w.relinkBuyer();
    assert.equal((await w.route(order, 'view')).body.canDecline, undefined);
    assert.equal(reads, 0, 'changed wallet link skips journal read');
  });

  await t.test('clean views and cancel each read the journal fresh with no caching', async (sub) => {
    const w = await startToDeliveryWorld(sub, { settings: MANY });
    const order = await recordedOrder(w, 'p33-no-cache');
    await w.restartApp();
    let reads = 0;
    const origEntries = w.h.app.services.clientJournal.entries.bind(w.h.app.services.clientJournal);
    w.h.app.services.clientJournal.entries = async () => { reads += 1; return origEntries(); };

    const view1 = await w.route(order, 'view');
    assert.equal(view1.body.canDecline, true);
    assert.equal(reads, 1);

    const view2 = await w.route(order, 'view');
    assert.equal(view2.body.canDecline, true);
    assert.equal(reads, 2);

    const tx = sampleNativeTx(w, order, { nonce: Number(order.receipt.nonce) + 1 });
    const [key, value] = ebNativeSigned(order, tx);
    await w.h.app.services.clientJournal.put(key, value);

    const view3 = await w.route(order, 'view');
    assert.equal(view3.body.canDecline, undefined);
    assert.equal(reads, 3);

    const refused = await cancelToolRaw(w, order);
    assert.equal(refused.ok, false);
    assert.equal(refused.value.error, 'recovery_held');
    assert.equal(reads, 4);
  });
});

test('repeated decline negative guards reject non-agreement pages, damaged cancel records, and other cancel reasons', async (t) => {
  await t.test('decline with page start does not return recorded-order ended text', async (sub) => {
    const w = await startToDeliveryWorld(sub, { settings: MANY });
    const order = await recordedOrder(w, 'r2-start-page');
    await w.restartApp();
    const first = await w.route(order, 'decline', { page: 'agreement' });
    assert.equal(first.body.ended?.state, 'ended');
    assert.match(first.body.ended?.text ?? '', /the price was not paid/i);

    const rowsBefore = databaseRows(w.h.app.db);
    const second = await w.route(order, 'decline', { page: 'start' });
    assert.equal(second.status, 200);
    assert.equal(second.body.ended, undefined);
    assert.equal(databaseRows(w.h.app.db), rowsBefore);
  });

  for (const [label, damage] of [
    ['cleared withdrawn_at', ({ db, order }) => db.prepare('UPDATE operations SET withdrawn_at = NULL WHERE id = ?').run(order.id)],
    ['non-terminal recovery state', ({ db, order }) => withTriggerDropped(db, 'purchase_session_recovery_fixed', () => {
      db.prepare("UPDATE purchase_session_recovery SET state = 'recovered', revision = revision + 1 WHERE operation_id = ?").run(order.id);
    })],
    ['reported tx hash', ({ db, order }) => db.prepare('INSERT INTO purchase_wallet_reports (operation_id, seq, report_digest, tx_hash, recorded_at) VALUES (?, 1, ?, ?, ?)').run(order.id, HASH_B, HASH_B, new Date().toISOString())],
  ]) await t.test(`decline does not return recorded-order ended text with ${label}`, async (sub) => {
    const w = await startToDeliveryWorld(sub, { settings: MANY });
    const order = await recordedOrder(w, `r2-dmg-${label.slice(0, 6)}`);
    await w.restartApp();
    const first = await w.route(order, 'decline', { page: 'agreement' });
    assert.equal(first.body.ended?.state, 'ended');
    damage({ db: w.h.app.db, order });
    const second = await w.route(order, 'decline', { page: 'agreement' });
    assert.equal(second.status, 200);
    assert.equal(second.body.ended, undefined);
  });

  await t.test('decline does not return recorded-order ended text for a purchase cancelled with CANCEL_REASON', async (sub) => {
    const w = await startToDeliveryWorld(sub, { settings: MANY });
    const order = await recordedOrder(w, 'r2-other-reason');
    await w.restartApp();
    const first = await w.route(order, 'decline', { page: 'agreement' });
    assert.equal(first.body.ended?.state, 'ended');
    const lastSeq = w.h.app.db.prepare('SELECT seq FROM operation_events WHERE operation_id = ? ORDER BY seq DESC LIMIT 1').get(order.id).seq;
    w.h.app.db.exec('DROP TRIGGER IF EXISTS operation_events_no_update');
    w.h.app.db.prepare('UPDATE operation_events SET data = ? WHERE operation_id = ? AND seq = ?')
      .run(JSON.stringify({ reason: CANCEL_REASON }), order.id, lastSeq);
    const second = await w.route(order, 'decline', { page: 'agreement' });
    assert.equal(second.status, 200);
    assert.equal(second.body.ended, undefined);
  });
});

test('paymentProof queries withdrawn_at with authenticated operation.id rather than req.params.id', async (t) => {
  const w = await startToDeliveryWorld(t, { settings: MANY });
  const { db, services: { accounts, ops, clientJournal, switchOn } } = w.h.app;
  const order = await recordedOrder(w, 'r2-op-id');
  const relay = await switchOn.createTp1Relay({ journal: clientJournal });
  const queriedIds = [];
  const wrappedDb = {
    prepare(sql) {
      const stmt = db.prepare(sql);
      if (sql.includes('withdrawn_at')) {
        return {
          get: (...args) => { queriedIds.push(args[0]); return stmt.get(...args); },
          run: (...args) => stmt.run(...args),
          all: (...args) => stmt.all(...args),
        };
      }
      return stmt;
    },
    exec: (sql) => db.exec(sql),
  };
  let prepared = 0;
  const purchases = {
    portalOperation: () => ops.get(w.buyer.accountId, order.id),
    approve: async () => { throw new OperationError('not_configured', 'off'); },
    prepareHandoff: async () => { throw new OperationError('not_configured', 'off'); },
  };
  const router = createPortalRouter({
    config: { publicOrigin: 'https://example.test', sdkPurchases: 'on' },
    db: wrappedDb,
    accounts,
    operations: ops,
    purchases,
    relayAccess: switchOn.relayAccess,
    requestAccount: async () => w.buyer.accountId,
    nativeTransportFor: async () => relay.nativeTransport,
    signedAdmission: { preparePaymentGrant() { prepared += 1; return {}; } },
    signedTransport: relay.nativeTransport,
    now: Date.now,
  });
  const app = express();
  app.use(router);
  const server = createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  const origin = `http://127.0.0.1:${server.address().port}`;
  for (const action of ['approve', 'handoff']) {
    const res = await fetch(`${origin}/portal/api/purchase/different-url-id/${action}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: 'tok' }),
    });
    assert.equal(res.status, 503);
  }
  assert.deepEqual(queriedIds, [order.id, order.id]);
  assert.equal(prepared, 2);
});

test('the older transfer nonce is read from the bytes named by the journal digest', async t => {
  const w = await startToDeliveryWorld(t, { settings: MANY });
  const order = await recordedOrder(w, 'native-digest');
  await w.restartApp();
  const entries = await w.h.app.services.clientJournal.entries();
  const tx = sampleNativeTx(w, order, { nonce: Number(order.receipt.nonce) - 1 });
  assert.ok(tx.content.nonce >= 0);
  const [key, row] = ebNativeSigned(order, tx);
  row.bytes = Buffer.from(JSON.stringify(tx) + ' ').toString('base64');
  const { cancel, held } = makeCancel(w, order, () => [...entries, [key, row]]);
  const purchase = { accountId: w.buyer.accountId, operationId: order.id, wallet: w.buyer.wallet };
  const before = databaseRows(w.h.app.db);
  assert.equal(await cancel.canCancelRecorded(purchase), false);
  await assert.rejects(cancel(purchase), { code: 'recovery_held', message: /unreadable/ });
  assert.equal(held.has(order.id), true);
  assert.equal(databaseRows(w.h.app.db), before);
});
