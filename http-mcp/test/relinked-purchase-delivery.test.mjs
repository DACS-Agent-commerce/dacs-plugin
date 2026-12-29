// The delivery that a seller answers with once the wallet of a paid purchase was linked to the same account again. The seller, the
// buyer and the purchase up to its verified payment are those of helpers/seller-composition-world.mjs. The enabled app runs over
// the same files, clock and node connection, so each check goes through its own routes, recovery gate, buyer session and seller
// transport. The node is a double that lists every message it gets, and what the chain shows of the seller's records is set here.
//
// Both helpers below change modules as they load. As static imports each sets its hooks before either loads the client.
import './helpers/lift-purchase-hold.mjs';
import { MINUTE, SELLER_ORIGIN, START, digest, sellerComposition } from './helpers/seller-composition-world.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

const { ARTIFACT_SEPARATORS, canonicalize, contentHash, demosSignedTransactionProofHash, logicalToStorageProgramName, paymentEvidenceAddress, sha256Hex, signComponentArtifact } = await import('@kynesyslabs/dacs');
const { DACS_SELLER_HTTP_PATHS, DACS_SELLER_SESSION_PATHS, TESTNET_PROFILE_TP1, TP1_APPROVED_IDENTITY_RECORD, TP1_BASE_REVISION, TP1_PROFILE_ID, TP1_PROFILE_REVISION } = await import('@kynesyslabs/dacs/wire');
const { admittedSessionWorld } = await import('./helpers/admitted-session.mjs');
const { databaseRows } = await import('./helpers/database-rows.mjs');
const { until } = await import('./helpers/paid-readback-world.mjs');
const { finished, newLink } = await import('./helpers/relinked-purchase-world.mjs');
const { postJson, saveRow } = await import('./helpers/switch-on-world.mjs');
// The client exports no subpath for the report its delivery reader takes, so its producer is loaded by file next to the package entry.
const { createDevnetPurchasedReportProducer } = await import(new URL('./devnet-demo/deliverable.mjs', import.meta.resolve('@kynesyslabs/dacs-client')));

const NODE_READS = new Set(['getBlockByNumber', 'getTransactionStatus', 'getTxByHash']);
const COMMAND = [SELLER_ORIGIN, DACS_SELLER_SESSION_PATHS.commands, DACS_SELLER_HTTP_PATHS.payments];
// What a check may write on the purchase: its own attempts and requests, the seller's answer, and what the chain shows of it.
const RECORD = ['attempts', 'chainReadback', 'delegatedCommandHandoffs', 'delivery', 'nativeEvidence', 'paymentEvidence', 'progressGeneration', 'revision', 'sellerAnswer', 'sellerRequests', 'sellerSessionFinalAt', 'sessionBegin', 'stage'];
const ONE_CONNECTION = 'an approval lets the seller be asked over the node connection it was given on';
/** The stage, the delivery and the last attempt of a purchase, and what they are after a check that did not ask the seller. */
const unasked = ({ stage, delivery = null, attempts }) => [stage, delivery, attempts.at(-1).step, attempts.at(-1).outcome], UNASKED = ['payment-observed', null, 'native-evidence', 'held'];
const NOT_SHOWN = async () => ({ status: 'indeterminate', reason: 'TEST-not-shown-yet' });

/** Starts the enabled app over the files of the seller's world, whose buyer sessions share its node connection from then on. */
async function enabledApp(t, world) {
  const { dataDir, databasePath } = world.h.config, { chainIdentity, pinVersion } = TP1_APPROVED_IDENTITY_RECORD;
  const profile = { id: TP1_PROFILE_ID, revision: TP1_PROFILE_REVISION, base: TP1_BASE_REVISION, chainIdentity, pinVersion };
  writeFileSync(join(dataDir, 'participant-enrollment.json'), JSON.stringify({ format: 'dacs-participant-enrollment/v1',
    entries: [{ claim: world.seller.claim, profile, modules: TESTNET_PROFILE_TP1.tuple, evidence: 'TEST-enrollment', revoked: false }] }));
  const w = await admittedSessionWorld(t, { settings: { dataDir, databasePath }, appOptions: { now: () => world.clock, listingVerifierFactory: () => ({ verify: async () => world.saleOf() }) } });
  const { fetch: answer } = w.node, asked = [];
  w.node.fetch = async (input, init) => {
    const [call] = JSON.parse(init.body).params;
    asked.push(call.message);
    return world.nodeAnswer(call) ?? answer(input, init);
  };
  world.owner = w.h.app.services.switchOn.owner;
  return Object.assign(w, { asked });
}

/** What the seller published for `order` as the chain shows it, and the seller's answer while the delivery is pending and once it is ready. */
async function deliveryOf(world, order) {
  const { seller, listing } = world, { terms, state } = world.row(order), { jobId } = terms.protocol, settlementId = `TEST-settlement-${jobId}`;
  const published = (logicalAddress, artifactKind, artifact, nonce) => {
    const nativeAddress = `stor-${digest(logicalAddress).slice(0, 40)}`, hash = contentHash(artifact);
    const content = { type: 'storageProgram', from: seller.address, to: nativeAddress, nonce, timestamp: START, data: ['storageProgram', { metadata: { logicalAddress, artifactKind } }] };
    const txHash = sha256Hex(JSON.stringify(content)), signedProjection = { hash: txHash, content, signature: { type: 'ed25519', data: seller.signHex(txHash) } };
    const proof = { proofVersion: '1', chainIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity, writer: seller.address, operation: 'create', signedTransactionHash: demosSignedTransactionProofHash(signedProjection),
      finalityProofHash: digest(txHash), nativeRead: { programName: logicalToStorageProgramName(logicalAddress), valueHash: hash, observedAt: START } };
    return { status: 'present', artifact, signedProjection, ref: { anchor: { kind: 'storage-program', locator: logicalAddress }, contentHash: hash },
      receipt: { receiptVersion: '1', substrate: 'demos', finalityProfile: 'demos-bft-confirmed-native-read', logicalAddress, nativeAddress, contentHash: hash, transactionRef: { kind: 'demos-storage-program', value: txHash },
        writer: seller.claim, nonce: String(nonce), state: 'finalized', observationDisposition: 'established', observedAt: START, blockRef: { id: digest(txHash), height: '1', timestamp: START },
        evidence: { kind: 'demos-bft-write-proof-v1', value: Buffer.from(canonicalize(proof)).toString('base64url') } } };
  };
  const [payment, deliverable, delivery] = [paymentEvidenceAddress(jobId, 'demos-native:DEM', 2), `dacs4:deliverable:${jobId}`, `dacs4:evidence:${jobId}`];
  const paid = published(payment, 'SettlementEvidence', { TEST: 'payment evidence' }, 2);
  const report = published(deliverable, 'Deliverable', createDevnetPurchasedReportProducer({ producer: seller.claim, produce: () => 'TEST report' })({ agreement: state.protocol.agreement.artifact, listing, settlementId }), 3);
  const evidence = published(delivery, 'SettlementEvidence', await signComponentArtifact({ evidenceVersion: '1', jobId, phase: 'deliver-storage-program', outcome: 'success', dacsSdkAuditSourceHash: 'd'.repeat(64),
    deliverableContentHash: contentHash(report.artifact), deliverableAnchor: { kind: 'storage-program', locator: deliverable }, observedAt: START }, ARTIFACT_SEPARATORS.SettlementEvidence,
  { algorithm: 'ed25519', signer: seller.claim, sign: (bytes) => seller.signBytes(bytes) }), 4);
  // The seller sends each signed CREATE as its JSON text.
  const pending = { status: 'payment-evidenced', settlementId, evidenceAddress: payment, evidenceHash: paid.ref.contentHash, signedProjection: JSON.stringify(paid.signedProjection), delivery: { status: 'pending' } };
  return { paid, report, evidence, pending, ready: { ...pending, publicSignedCreates: { [deliverable]: JSON.stringify(report.signedProjection), [delivery]: JSON.stringify(evidence.signedProjection) },
    delivery: { status: 'delivery-ready', fulfilmentId: `TEST-fulfilment-${jobId}`, logicalAddress: deliverable, contentHash: report.ref.contentHash, evidenceHash: evidence.ref.contentHash, anchorReceipt: report.receipt } } };
}

/** A purchase whose payment is verified and whose seller was not asked for the delivery, with the recovery row that `prepare` saves. */
async function paidWorld(t, { late = false, delayFromEnd } = {}) {
  const world = await sellerComposition(t, { recoverable: late }), w = await enabledApp(t, world), order = await world.order(await world.buyer()), { accountId, wallet } = order.buyer;
  await world.handedOff(order);
  const txHash = await world.pay(order, 'included');
  if (delayFromEnd !== undefined) {
    const read = world.nodeAnswer, includedAt = world.row(order).state.protocol.sessionDelegation.payload.expiresAt + delayFromEnd;
    world.nodeAnswer = (call) => {
      const answer = read(call);
      if (!answer || call.message !== 'getBlockByNumber') return answer;
      return answer.json().then(body => {
        body.response.content.timestamp = includedAt / 1000;
        return Response.json(body);
      });
    };
  }
  if (late) world.clock = START + 31 * MINUTE; // Verify at the time of the late check, keeping the block time above.
  world.resolve = () => undefined;
  await world.facade.reportWalletResult({ ...order.args, txHash });
  world.resolve = null;
  if (late) world.sessions.retireAll();
  saveRow(w.h, { operationId: order.id, accountId, wallet: wallet.address });
  assert.equal(world.row(order).status, 'settled_verified');
  const seller = await deliveryOf(world, order); // Only the payment is visible until `shows` is called.
  world.readEvidence = async () => ({ disposition: 'present', ref: seller.paid.ref, receipt: seller.paid.receipt, signedProjection: seller.paid.signedProjection });
  const shows = () => Object.assign(world, { readDeliverable: async () => seller.report, readDeliveryEvidence: async () => seller.evidence });
  Object.assign(world, { readDeliverable: NOT_SHOWN, readDeliveryEvidence: NOT_SHOWN });
  const links = { restartApp: () => w.restart(), relinkBuyer() {
    world.unlink(order.buyer);
    world.accounts.linkWallet({ accountId, address: wallet.address, challengeId: 'TEST-relink' });
  } };
  return { world, w, order, seller, shows, link: (restart) => newLink(links, restart), restart: () => w.restart() };
}

const changed = (before = {}, after = {}) => Object.keys({ ...before, ...after }).filter((name) => canonicalize(before[name] ?? null) !== canonicalize(after[name] ?? null)).sort();
const tables = (w) => Object.fromEntries(JSON.parse(databaseRows(w.h.app.db)));

/**
 * One plain check through the page's route while the seller answers `answer`. Asserts that it asks the wallet for nothing, sends the
 * node reads only and changes nothing but the record of the delivery on the purchase, beside new events of that purchase. Resolves
 * the seller requests with the saved protocol state after it.
 */
async function check({ world, w, order }, answer, { verifyAnswer = false } = {}) {
  const before = tables(w), row = world.row(order), wallet = () => [w.captured.walletRequests.length, w.captured.bridges.reduce((n, { requestWallets }) => n + requestWallets, 0)], asked = wallet();
  world.answer = () => ({ status: 200, answer });
  world.forget();
  w.asked.length = 0;
  const { status, body } = await finished(() => postJson(w.h, `/portal/api/purchase/${order.id}/protocol/recheck`, { token: order.args.token }));
  assert.deepEqual([status, body.status], [200, 'settled_verified'], JSON.stringify(body));
  assert.deepEqual([wallet(), world.forbidden], [asked, []], 'the wallet is asked for no signature');
  const reads = [...w.asked];
  if (verifyAnswer) assert.equal(reads.pop(), 'getNetworkInfo', 'the signature domain for the delivery answer');
  assert.ok(reads.length > 0);
  for (const message of reads) assert.ok(NODE_READS.has(message), message);
  assert.deepEqual(w.node.writes, [], 'the node gets reads only');
  const now = tables(w), after = world.row(order), { state: { protocol: was } } = row, { state: { protocol } } = after, saved = before.operation_events.length;
  assert.deepEqual([changed(before, now), changed(row, after).filter((name) => name !== 'updatedAt'), changed(row.state, after.state)], [['operation_events', 'operations'], ['state'], ['protocol']]);
  assert.deepEqual(changed(was, protocol).filter((name) => !RECORD.includes(name)), [], 'only the record of the delivery changes');
  assert.ok(changed(was.sessionBegin, protocol.sessionBegin).every((name) => name === 'approvalSnapshot'), 'the approved session stays');
  assert.deepEqual([now.operation_events.slice(0, saved), [...new Set(now.operation_events.slice(saved).map((event) => event.operation_id))]], [before.operation_events, [order.id]]);
  const sent = world.sends.map(({ origin, path, parsed }) => [origin, path, parsed.body.route]), [{ parsed } = {}] = world.sends;
  // The command carries the capability and the delegation saved when the session began, and no signature made for it.
  if (parsed) assert.deepEqual([Object.keys(parsed).sort(), parsed.delegation, parsed.capability], [['body', 'bodyHash', 'capability', 'delegation', 'requestId', 'scope'], was.sessionDelegation, was.sessionCommandCapability.token]);
  return { sent, protocol, evidence: body.evidence };
}

test('a late check reports a payment included during the approval', async (t) => {
  const paid = await paidWorld(t), { seller, world, order } = paid;
  await paid.link();
  world.clock += 31 * MINUTE;
  const { transfer, sessionDelegation } = world.row(order).state.protocol;
  assert.equal(transfer.includedAt, START);
  assert.ok(transfer.includedAt < sessionDelegation.payload.expiresAt && sessionDelegation.payload.expiresAt < world.clock);
  const late = await check(paid, seller.pending);
  assert.equal(world.sends[0].parsed.body.payload.txHash, transfer.txHash);
  assert.deepEqual([late.sent, ...unasked(late.protocol)], [[COMMAND], 'payment-evidenced', null, 'native-evidence', 'verified-source-native-read']);
});

/** A late report and the lookups of its delivery use one saved command. */
async function checkLateReport(paid, transfer, next, relinked) {
  const { world, order, seller } = paid, { terms, state: { protocol: before } } = world.row(order);
  const { sessionBegin, sessionCommandCapability, sessionDelegation, agreementBinding } = before;
  assert.deepEqual(before.transfer, transfer);
  const { txHash, blockNumber } = transfer, { jobId } = terms.protocol, route = DACS_SELLER_HTTP_PATHS.payments;
  const send = world.send, wire = [];
  world.send = (request) => {
    wire.push([request.headers['x-dacs-replay-only'], Buffer.from(request.body).toString('base64url')]);
    return send(request);
  };
  assert.ok(world.clock > sessionDelegation.payload.expiresAt);
  const first = await check(paid, seller.pending);
  assert.deepEqual(first.sent, [COMMAND]);
  const { requestId } = world.sends[0].parsed, scope = { ...sessionBegin.scope, route, agreementHash: agreementBinding.agreementHash };
  const payload = { jobId, txHash, payerPayingKey: order.buyer.wallet.claim, nativePaymentEvidence: terms.protocol.nativePaymentEvidence };
  const command = { capability: sessionCommandCapability.token, requestId, scope, delegation: sessionDelegation, body: { route, jobId, payload } };
  const bodyHash = digest(command), text = canonicalize({ ...command, bodyHash }), bodyB64 = Buffer.from(text).toString('base64url');
  assert.deepEqual(wire, [[undefined, bodyB64]]);
  // The client saves the request first and the handoff on the next revision.
  const handoff = { jobId, buyer: scope.buyer, seller: scope.seller, route, bodyHash, wireBodyHash: null, bodyB64,
    capabilityRef: sha256Hex(command.capability), stage: 'pending', revision: before.revision + 2 };
  const key = `session:${requestId}`;
  assert.equal(before.sellerRequests[key], undefined);
  function saved({ protocol, evidence }, attempts) {
    assert.deepEqual(protocol.transfer, transfer);
    assert.equal(protocol.sessionBegin.approvalSnapshot.approved.approvedAmountOs, terms.price.amountOs);
    assert.deepEqual([evidence.reportedTxHash, evidence.receipt.txHash, evidence.receipt.blockNumber, evidence.receipt.amountOs], [txHash, txHash, blockNumber, terms.price.amountOs]);
    assert.equal(evidence.next, relinked ? next : `Paid. We are still telling the seller. Do not pay again. Keep your order number: ${order.id}.`);
    assert.equal(evidence.protocol.next, relinked ? `Paid: one node shows your payment on the chain. The delivery is still open. Do not pay again. Keep your order number: ${order.id}. Check again on this page to read the delivery status. A check may resume delivery only while this server can still report your payment to the seller. If that access has ended, the seller must finish the delivery.` : `Paid. We are still telling the seller. Do not pay again. Keep your order number: ${order.id}.`);
    assert.deepEqual([protocol.stage, protocol.delivery, protocol.attempts.at(-1)], ['payment-evidenced', null,
      { at: new Date(world.clock).toISOString(), step: 'native-evidence', outcome: 'verified-source-native-read' }]);
    assert.deepEqual(protocol.paymentEvidence, { ref: seller.paid.ref, anchorReceipt: seller.paid.receipt, txHash, blockNumber });
    assert.deepEqual(protocol.chainReadback, { ...before.chainReadback, [seller.pending.evidenceAddress]: seller.paid.signedProjection });
    assert.deepEqual(protocol.nativeEvidence, { status: 'native-evidence-read-back', sellerStatus: 'payment-evidenced', reason: 'delivery-held',
      evidenceAddress: seller.pending.evidenceAddress, evidenceHash: seller.pending.evidenceHash, nativeReadback: 'present', nativeReadReason: null,
      anchorAttempt: null, delivery: 'pending', finality: 'source-pinned-one-node-view-not-independent' });
    assert.deepEqual(protocol.delegatedCommandHandoffs, { ...before.delegatedCommandHandoffs, [requestId]: handoff });
    const { attemptId } = protocol.sellerRequests[key];
    assert.deepEqual(protocol.sellerRequests, { ...before.sellerRequests, [key]: { path: DACS_SELLER_SESSION_PATHS.commands, stage: before.stage,
      bodyB64, bodyHash: sha256Hex(text), attemptId, attempts, clearAttempts: 0, lastClass: 'unknown', sentAt: world.clock } });
  }
  // Admission and transmission each record an attempt. A pending lookup is followed by the same late report.
  saved(first, 2);
  const second = await check(paid, seller.pending);
  assert.deepEqual(second.sent, [COMMAND, COMMAND]);
  assert.deepEqual(wire.slice(1), [['1', bodyB64], [undefined, bodyB64]]);
  saved(second, 3);
  // A delivery-ready answer completes the lookup. The chain still shows only the payment evidence.
  const ready = await check(paid, seller.ready);
  assert.deepEqual(ready.sent, [COMMAND]);
  assert.deepEqual(wire.slice(3), [['1', bodyB64]]);
  assert.deepEqual(ready.protocol.delegatedCommandHandoffs, first.protocol.delegatedCommandHandoffs);
  assert.deepEqual(ready.protocol.transfer, transfer);
  assert.deepEqual(ready.protocol.paymentEvidence, first.protocol.paymentEvidence);
  assert.deepEqual([ready.protocol.nativeEvidence.delivery, ready.protocol.delivery, ready.evidence.next], ['delivery-ready', null, next]);
}

test('a late check reports the verified payment and explains the delivery for each block time', async (t) => {
  const atOrAfter = 'paid. This program verified the payment on the chain. Its block came at or after the end of this approval. A person at the seller must release the delivery. Send no second payment. Keep the transaction hash and ask the seller.';
  const unknown = 'paid, delivery not confirmed yet; do not pay again (the seller has not confirmed the delivery; ask again later)';
  for (const [name, delay, relinked = true] of [['unchanged wallet link', 0, false], ['at the end', 0], ['after the end', 1000], ['missing'], ['unreadable']]) {
    await t.test(name, async (t) => {
      const paid = await paidWorld(t, { late: true, delayFromEnd: delay }), { world, order } = paid;
      const { transfer, sessionDelegation } = world.row(order).state.protocol;
      if (delay === undefined) {
        if (name === 'missing') delete transfer.includedAt;
        else transfer.includedAt = 'unreadable';
        world.save(order, { transfer });
      } else assert.equal(transfer.includedAt, sessionDelegation.payload.expiresAt + delay);
      if (relinked) await paid.link();
      assert.equal(world.row(order).updatedAt, new Date(world.clock).toISOString());
      await checkLateReport(paid, transfer, delay === undefined ? unknown : atOrAfter, relinked);
    });
  }
});

test('after the same wallet is linked again a plain check asks the seller for the delivery and saves it, with no signature and no write', async (t) => {
  await t.test('without a restart', async (t) => {
    const paid = await paidWorld(t), { seller } = paid;
    await paid.link();
    const pending = await check(paid, seller.pending);
    assert.deepEqual([pending.sent, pending.protocol.stage, pending.protocol.delivery ?? null], [[COMMAND], 'payment-evidenced', null]);
    paid.shows();
    const saved = await check(paid, seller.ready, { verifyAnswer: true });
    assert.deepEqual([saved.sent, saved.protocol.stage, saved.protocol.delivery.report], [[COMMAND], 'delivered', seller.report.artifact]);
    const again = await check(paid, seller.ready);
    assert.deepEqual([again.sent, again.protocol.stage, again.protocol.delivery], [[], 'delivered', saved.protocol.delivery], 'the seller is not asked for what is saved');
  });
  await t.test('and a restart after its answer', async (t) => {
    const paid = await paidWorld(t), { seller } = paid;
    await paid.link();
    const answered = await check(paid, seller.ready);
    assert.deepEqual([answered.sent, answered.protocol.delivery ?? null], [[COMMAND], null], 'the chain does not show the delivery yet');
    await paid.restart();
    paid.shows();
    const saved = await check(paid, seller.ready, { verifyAnswer: true });
    assert.deepEqual([saved.sent, saved.protocol.stage, saved.protocol.delivery.report], [[], 'delivered', seller.report.artifact], 'the saved answer is read back from the chain');
    const again = await check(paid, seller.ready);
    assert.deepEqual([again.sent, again.protocol.stage, again.protocol.delivery], [[], 'delivered', saved.protocol.delivery]);
  });
  await t.test('and a restart before the seller was asked', async (t) => {
    const paid = await paidWorld(t), { seller } = paid;
    await paid.link('after');
    paid.shows();
    for (const time of ['first', 'second']) {
      const { sent, protocol } = await check(paid, seller.ready);
      assert.deepEqual([sent, ...unasked(protocol)], [[], ...UNASKED], `${time} check: ${ONE_CONNECTION}`);
    }
  });
});

test('a restart before the seller was asked has the same outcome on an unchanged wallet link', async (t) => {
  const paid = await paidWorld(t), { seller, world, w } = paid, read = () => w.h.logs.map((line) => JSON.parse(line)).filter(({ event }) => event === 'purchase_restart_readback');
  world.answer = () => ({ status: 200, answer: seller.ready });
  world.forget();
  await paid.restart();
  paid.shows();
  await until(() => read().length > 0);
  assert.deepEqual(world.sends, []);
  const { sent, protocol } = await check(paid, seller.ready);
  assert.deepEqual([sent, ...unasked(protocol)], [[], ...UNASKED], ONE_CONNECTION);
});

test('a late lookup reuses the saved attempt and the signed delivery survives a restart after relinking', async (t) => {
  const paid = await paidWorld(t, { late: true, delayFromEnd: 0 }), { world, w, order, seller } = paid;
  await paid.link();
  const payment = world.coordinates.get(order.id), { transfer } = world.row(order).state.protocol;
  // Observe the stored attempt at each send, including replay-only requests.
  const send = world.send, wire = [];
  world.send = (request) => {
    const { requestId } = JSON.parse(request.body), key = `session:${requestId}`;
    const { attempts, attemptId } = world.row(order).state.protocol.sellerRequests[key];
    wire.push([request.headers['x-dacs-replay-only'], Buffer.from(request.body).toString('base64url'), attempts, attemptId]);
    return send(request);
  };
  const first = await check(paid, seller.pending);
  const { requestId, body } = world.sends[0].parsed, key = `session:${requestId}`;
  assert.equal(body.payload.txHash, transfer.txHash);
  const { bodyB64, attemptId } = first.protocol.sellerRequests[key];
  await paid.restart();
  assert.deepEqual(world.row(order).state.protocol.sellerRequests[key], first.protocol.sellerRequests[key]);
  const second = await check(paid, seller.pending);
  const retry = second.protocol.sellerRequests[key];
  assert.deepEqual(second.protocol.transfer, transfer);
  assert.deepEqual(second.protocol.paymentEvidence, first.protocol.paymentEvidence);
  assert.notEqual(retry.attemptId, attemptId);
  // The seller is ready before the node shows the delivery.
  const waiting = await check(paid, seller.ready);
  assert.deepEqual([waiting.sent, waiting.protocol.nativeEvidence.delivery, waiting.protocol.delivery], [[COMMAND], 'delivery-ready', null]);
  assert.deepEqual(waiting.protocol.delegatedCommandHandoffs, first.protocol.delegatedCommandHandoffs);
  await paid.restart();
  paid.shows();
  const ready = await check(paid, seller.ready, { verifyAnswer: true });
  assert.deepEqual([first.sent, second.sent, ready.sent], [[COMMAND], [COMMAND, COMMAND], [COMMAND]]);
  assert.deepEqual(wire, [[undefined, bodyB64, 2, attemptId], ['1', bodyB64, 2, attemptId],
    [undefined, bodyB64, 3, retry.attemptId], ['1', bodyB64, 3, retry.attemptId], ['1', bodyB64, 3, retry.attemptId]]);
  assert.equal(ready.protocol.nativeEvidence.delivery, 'delivery-ready');
  assert.deepEqual(ready.protocol.delivery.report, seller.report.artifact);
  world.forget();
  await paid.restart();
  const { ops } = w.h.app.services, { protocol } = ops.get(order.buyer.accountId, order.id).state;
  assert.deepEqual([world.sends, wire.length, w.node.writes, world.forbidden], [[], 5, [], []]);
  assert.equal(w.captured.walletRequests.length, 0);
  for (const bridge of w.captured.bridges) assert.equal(bridge.requestWallets, 0);
  assert.deepEqual(protocol.sellerRequests[key], retry);
  assert.deepEqual([protocol.stage, protocol.delivery.report], ['delivered', seller.report.artifact]);
  assert.deepEqual(protocol.transfer, transfer);
  assert.deepEqual(protocol.paymentEvidence, first.protocol.paymentEvidence);
  assert.deepEqual([payment.handoffs, payment.reportedTxHash, ...world.transfers.keys()], [1, transfer.txHash, transfer.txHash]);
  assert.deepEqual(world.coordinates.get(order.id), payment);
  assert.equal(ops.history(order.id).filter(e => e.type === 'settled_verified').length, 1);
});
