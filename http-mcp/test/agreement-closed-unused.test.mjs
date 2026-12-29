// The installed bridge writes the plan and the SDK claim. Fetch and decline use the mounted app and its own relay admission.
import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalize, contentHash } from '@kynesyslabs/dacs';
import { separateConnections } from './fixtures/purchase-record.mjs';
import './helpers/lift-purchase-hold.mjs';

separateConnections();
const { openPurchase, releaseWorld, bindStart, strandedAgreement, ANCHOR_INTENT, ANCHOR_NOT_ISSUED } = await import('./helpers/stranded-agreement.mjs');
const { chainOver, marks, post, signedTransfer, wait } = await import('./helpers/spent-request.mjs');
const { TEST_FEE_LIMIT } = await import('./helpers/fee-limits.mjs');
const { rpcHeaders, signedCreateRecord } = await import('./helpers/create-evidence-world.mjs');
const { RelayAccessError } = await import('../src/wallet/relay-access.mjs');
const { transaction } = await import('../src/store/database.mjs');
const { CREATE_JOURNAL_HEADER } = await import('../src/portal/agreement-create-delivery.mjs');
const client = import.meta.resolve('@kynesyslabs/dacs-client');
const { requestHashOf } = await import(new URL('./client-errors.mjs', client));
const { createPathOf } = await import(new URL('./dacs/demos-sr2-wallet-bridge.mjs', client));
const { createAgreementCreateClaim } = await import(new URL('./dacs/agreement-create-claim.mjs', client));
const CLAIM = 'protocol_wallet_anchor_claimed';
const leaseId = 'ab'.repeat(16);
const started = [{ kind: 'signing-started', passId: 'TEST', seq: 1 }];

async function world(t) {
  const w = await releaseWorld(t, { settings: { intentApproval: 'on' } });
  return Object.assign(w, { chain: chainOver(w) });
}

async function order(w, { noFee = false, buyer, host = true, expiresAt, purchase, refuseOnce = false } = {}) {
  buyer ??= await w.linkBuyer();
  const { accountId, wallet, user } = buyer;
  purchase ??= await openPurchase(w, buyer, { expiresAt });
  const { operationId, jobId, artifact, token } = purchase;
  const app = () => w.h.app, { db, services: { ops, switchOn } } = app();
  const read = () => w.stored(buyer, purchase), { protocol } = read().state;
  const logicalAddress = protocol.planned.anchorAddress, agreementHash = contentHash(artifact);
  const input = { logicalAddress, artifact, writer: user.wallet.claim, artifactKind: 'Agreement', jobId, receiptContentHash: agreementHash };
  const revision = (protocol.revision ?? 0) + 1;
  ops.transition(operationId, 'agreement_pending', 'agreement_pending', { event: ANCHOR_INTENT, data: { logicalAddress, agreementHash },
    state: { protocol: { ...protocol, walletAnchor: input, ...(host && { walletAnchorDelivery: true }), revision, progressGeneration: revision } } });
  // Open the buyer's session, as in strandedAgreement. Only the registered path takes the client's claim before the handoff.
  await assert.rejects(w.retire(buyer, purchase), { code: 'invalid_state' });
  const path = createPathOf(w.bridgeOf(buyer, purchase)), operation = read();
  // A claim without a fee gets its request from the wallet call, which does carry the fee.
  const useHook = host && !noFee;
  const onAgreementCreateClaimed = useHook ? w.captured.protocols.at(-1).onAgreementCreateClaimed : undefined;
  if (useHook) assert.equal(typeof onAgreementCreateClaimed, 'function');
  const writer = createAgreementCreateClaim({ db, ops, transaction, onAgreementCreateClaimed, now: Date.now, pins: operation.terms.domain, isStopped: () => false,
    sameProgress: (a, b) => a.state.protocol.revision === b.state.protocol.revision, nextProgress: () => ({ revision: revision + 1, progressGeneration: revision + 1 }) });
  const claim = data => {
    const claimed = writer.claim(operation, noFee ? { ...data, feeCeilingOs: undefined } : data);
    if (!useHook) return claimed;
    assert.equal(w.delivered(purchase)?.request_hash, data.requestHash);
    return { operationId, accountId, requestHash: data.requestHash, originalRequestHash: requestHashOf(data.request) };
  };
  const handoff = () => switchOn.delivery.askClient({ operationId, journal: app().services.clientJournal, readBack: assert.fail,
    ask: () => path.anchor(input, claim, TEST_FEE_LIMIT.feeCeilingOs, useHook).catch(error => {
      if (!w.delivered(purchase)) throw error; // The request wallet always reports an unknown outcome.
    }) });
  if (refuseOnce) {
    db.exec("CREATE TEMP TRIGGER refuse_once BEFORE INSERT ON agreement_create_deliveries BEGIN SELECT RAISE(ABORT,'TEST hook refusal'); END");
    await assert.rejects(handoff(), writer.hookRefused);
    db.exec('DROP TRIGGER refuse_once');
    assert.equal(w.delivered(purchase), undefined);
    assert.deepEqual(w.events(purchase, CLAIM), []);
    writer.dropUnissuedIntent(operation, 'create-not-claimed');
    return order(w, { buyer, purchase });
  }
  await handoff();
  const saved = w.events(purchase, CLAIM);
  assert.equal(saved.length, 1);
  const start = bindStart(w, buyer, purchase);
  const challenge = await post(w, purchase, 'agreement-create/challenge', { start: start.id });
  assert.equal(challenge.http, 200, JSON.stringify(challenge));
  const fetched = await post(w, purchase, 'agreement-create/claim', { challengeId: challenge.challengeId,
    signature: user.wallet.signHex(challenge.message), feeCeilingOs: challenge.delivery.feeCeilingOs });
  assert.equal(fetched.http, 200, JSON.stringify(fetched));
  const request = JSON.parse(Buffer.from(fetched.request, 'base64')), { requestHash } = saved[0].data;
  const delivery = () => app().services.switchOn.delivery;
  const expected = { complete: true, operationId, delivery: { state: 'retired', requestHash, signer: 'closed-unused',
    mark: { deliveryId: fetched.delivery.id, accountId, operationId, termsHash: operation.termsHash, wallet, jobId,
      network: operation.terms.network, chainIdentity: operation.terms.domain.chainIdentity, ...saved[0].data, state: 'claimed' } } };
  const answer = () => delivery().releaseRecord({ accountId, operationId });
  const held = () => {
    assert.notEqual(answer().delivery?.state, 'retired');
    assert.equal(marks(w, purchase).filter(m => m.state === 'retired').length, 0);
  };
  const evidence = async (action, body) => {
    const response = await fetch(w.h.origin + '/portal/api/purchase/' + operationId + '/agreement-create/' + action, {
      method: 'POST', headers: { 'content-type': 'application/json', [CREATE_JOURNAL_HEADER]: fetched.journalCapability },
      body: canonicalize({ token, ...body }) });
    return { http: response.status, ...await response.json() };
  };
  const retire = (history = []) => evidence('retire', { hash: null, history });
  const { relayAccess, signedAdmission } = switchOn.routeInputs.portal;
  const access = relayAccess.admit({ presented: fetched.relayAccess.capability, wallet, phase: 'readback' });
  let at = Date.now();
  function admit(body) {
    const args = { access, headers: rpcHeaders(user.wallet, at++), body, rawBody: JSON.stringify(body) };
    return body.method ? signedAdmission.admitExecute(args) : signedAdmission.admitBinding(args);
  }
  const bind = () => admit({ phase: 'bind', address: wallet });
  const ask = () => { bind(); admit({ phase: 'signature', address: wallet, binding: {} }); };
  const grant = () => signedAdmission.recordLease({ access, leaseId });
  w.chain.reads.length = 0;
  return { buyer, purchase, read, request, answer, expected, held, retire, evidence, start, bind, ask, grant, admit, delivery, db, operationId };
}

test('wallet decline closes a fetched CREATE with its exact claim, including across restart', async t => {
  const w = await world(t), o = await order(w);
  assert.equal(o.answer().delivery.state, 'claimed');
  assert.equal((await o.retire()).retirement?.state, 'retired');
  assert.deepEqual(w.chain.reads, ['getStorageProof']);
  assert.equal(o.read().status, 'cancelled');
  await w.restart();
  assert.deepEqual(o.answer(), o.expected);
  assert.equal(o.delivery().releaseRecord({ operationId: o.operationId, accountId: 'another' }).complete, false);
  assert.equal(marks(w, o.purchase).length, 1);
  assert.equal((await w.journal()).find(([key]) => key === 'sr2/adapter/' + o.expected.delivery.mark.planId)[1].stage, 'handoff-issued');
});

test('a live page check leaves the request open, a silent close followed by expiry retires it', async t => {
  const w = await world(t), o = await order(w, { noFee: true });
  assert.equal((await post(w, o.purchase, 'view')).http, 200);
  o.held();
  assert.equal(o.read().status, 'agreement_pending');
  w.clock.at = o.purchase.expiresAt + 1;
  await post(w, o.purchase, 'view');
  assert.equal(o.read().status, 'expired');
  assert.deepEqual(o.answer(), o.expected);
  assert.equal(Object.hasOwn(o.answer().delivery.mark, 'feeCeilingOs'), false);
});

test('time runs out after bind and a signing start with no lease', async t => {
  const w = await world(t), o = await order(w);
  o.bind();
  w.clock.at = o.purchase.expiresAt + 1;
  assert.equal((await o.retire(started)).retirement?.state, 'retired');
  assert.equal(o.read().status, 'expired');
  assert.deepEqual(o.answer(), o.expected);
});

test('a buyer cancellation closes an unused request but the pinned client keeps its plan', async t => {
  const w = await world(t), o = await order(w);
  const result = await w.cancel(o.buyer, o.purchase);
  assert.equal(result.cancelled, true);
  assert.deepEqual(o.answer(), o.expected);
  assert.notEqual(result.walletRelease?.state, 'free');
});

test('a lease already given holds on decline, cancel and restart, even with no send', async t => {
  const w = await world(t), o = await order(w);
  o.ask();
  o.grant();
  assert.equal((await o.retire()).http, 409);
  assert.equal(o.read().status, 'agreement_pending');
  o.held();
  await w.cancel(o.buyer, o.purchase);
  o.held();
  await w.restart();
  o.held();
  assert.equal(o.delivery().neverLeased(o.operationId), false);
});

test('the signature answer wins during the empty-address read and the end rolls back', async t => {
  const w = await world(t), o = await order(w);
  o.ask();
  let granted = false;
  w.chain.before.getStorageProof = () => { o.grant(); granted = true; };
  await o.retire();
  assert.equal(granted, true);
  o.held();
  assert.equal(o.read().status, 'agreement_pending');
});

test('closing wins after signature admission and refuses its delayed answer, a second tab and late signed relay', async t => {
  const w = await world(t), o = await order(w);
  o.ask();
  const response = await post(w, o.purchase, 'decline', { page: 'agreement' });
  assert.equal(response.ended?.state, 'ended', JSON.stringify(response));
  assert.deepEqual(o.answer(), o.expected);
  assert.throws(o.grant, RelayAccessError);
  assert.throws(o.bind, RelayAccessError);
  const { signedTransaction } = await signedCreateRecord(o.buyer.user.wallet, o.request, '1');
  assert.throws(() => o.admit({ method: 'execute', params: [{ extra: 'confirmTx', data: signedTransaction }] }), RelayAccessError);
  const again = { operationId: o.operationId, start: o.start };
  assert.equal(o.delivery().bindStart(again), false);
  assert.equal(o.delivery().claim({ ...again, consume: assert.fail, mintRelay: assert.fail }).delivery.state, 'closed');
  assert.throws(() => o.delivery().appendPass({ ...again, hash: signedTransaction.hash, history: started, mintRelay: assert.fail }));
  assert.deepEqual(o.answer(), o.expected);
  assert.equal(marks(w, o.purchase).length, 1);
  assert.equal(w.node.writes.length, 0);
});

test('an occupied, missing or different address and an unreadable height prove nothing', async t => {
  const w = await world(t);
  for (const change of [r => { r.proofs[0].record = {}; }, r => { delete r.proofs[0].record; },
    r => { r.proofs[0].storageAddress = 'elsewhere'; }, r => { r.asOfBlock = null; }]) {
    const o = await order(w);
    w.chain.answers.getStorageProof = response => { change(response); return response; };
    await o.retire();
    assert.ok(w.chain.reads.includes('getStorageProof'));
    o.held();
    assert.equal(o.read().status, 'agreement_pending');
  }
});

test('the final comparison refuses a changed claim, missing grant, payment evidence and a pending signed copy', async t => {
  const w = await world(t);
  for (const change of [
    o => o.db.prepare("UPDATE operation_events SET data=json_set(data,'$.nonce',99) WHERE operation_id=? AND type=?").run(o.operationId, CLAIM),
    o => o.db.prepare('DELETE FROM signed_relay_grants WHERE operation_id=?').run(o.operationId),
    o => w.h.app.services.ops.record(o.operationId, 'payment_handoff', {}),
    o => w.h.app.services.clientJournal.put('TEST-pending/' + o.operationId, { signedTransaction: { content: { to: o.request.transaction.content.to } } }),
  ]) {
    const o = await order(w);
    let changed = false;
    w.chain.before.getStorageProof = async () => { await change(o); changed = true; };
    await o.retire();
    assert.equal(changed, true);
    o.held();
    assert.equal(o.read().status, 'agreement_pending');
  }
});

test('a result, a pass or prior retirement with a signature prevents an unused mark', async t => {
  const w = await world(t);
  for (const kind of ['result', 'pass', 'retirement']) {
    const o = await order(w), hash = 'ad'.repeat(32);
    if (kind === 'result') {
      assert.equal((await o.evidence('result', { hash, nonce: o.request.transaction.content.nonce, state: 'unknown' })).http, 200);
    } else {
      o.db.prepare('INSERT INTO agreement_create_events VALUES (?,1,?,?,?)').run(o.expected.delivery.mark.deliveryId, kind,
        canonicalize(kind === 'pass' ? { hash: null } : { state: 'pending', hash, historyDigest: hash }), new Date().toISOString());
    }
    await o.retire();
    o.held();
    assert.equal(o.read().status, 'agreement_pending');
  }
});

test('the purchase end rolls back if the store cannot keep the closing event', async t => {
  const w = await world(t), o = await order(w);
  o.db.exec("CREATE TEMP TRIGGER fail_close BEFORE INSERT ON agreement_create_events WHEN NEW.kind='retirement' BEGIN SELECT RAISE(ABORT,'TEST write failure'); END");
  await o.retire();
  assert.ok(w.chain.reads.includes('getStorageProof'));
  o.held();
  assert.equal(o.read().status, 'agreement_pending');
  assert.equal(w.events(o.purchase, 'cancelled').length, 0);
});

test('readback checks the whole closing event against this one purchase', async t => {
  const w = await world(t), o = await order(w);
  await o.retire();
  assert.deepEqual(o.answer(), o.expected);
  const [saved] = marks(w, o.purchase), update = o.db.prepare('UPDATE agreement_create_events SET body=? WHERE delivery_id=?');
  for (const key of Object.keys(o.expected.delivery.mark)) {
    const changed = structuredClone(saved);
    delete changed.proofs.lane.mark[key];
    update.run(canonicalize(changed), o.expected.delivery.mark.deliveryId);
    assert.notEqual(o.answer().delivery?.state, 'retired', key);
  }
  update.run(canonicalize(saved), o.expected.delivery.mark.deliveryId);
  assert.deepEqual(o.answer(), o.expected);
});

// The client checks the address itself as well as asking the host for the marked delivery.
// Keep the original route cases above on their own node, which has no storage-program reader.
async function webOrder(t, earlier) {
  const w = await world(t), expiresAt = Date.now() + 300_000;
  let o = await order(w, { host: true, expiresAt, refuseOnce: earlier === 'create-not-claimed' });
  const answer = w.node.fetch, reads = [];
  w.node.fetch = async (input, init) => {
    const path = new URL(input instanceof Request ? input.url : String(input)).pathname;
    if (!init?.body && path === '/storage-program/' + o.expected.delivery.mark.nativeAddress) {
      reads.push(path);
      return Response.json({ success: false }, { status: 404 });
    }
    return answer(input, init);
  };
  if (earlier === 'wallet-fenced') {
    const { buyer } = o, purchase = await strandedAgreement(w, buyer, { read: null, fenced: true, expiresAt });
    await leave(w, o, 'decline');
    assert.deepEqual(o.answer(), o.expected);
    assert.equal(w.events(o.purchase, ANCHOR_NOT_ISSUED).at(-1)?.data.hostDeliveryId, o.expected.delivery.mark.deliveryId);
    reads.length = 0;
    o = await order(w, { buyer, purchase });
  }
  const { mark } = o.expected.delivery;
  const plan = async () => (await w.journal()).find(([key]) => key === 'sr2/adapter/' + mark.planId)[1];
  return { w, o, reads, plan, mark };
}

async function leave(w, o, how) {
  if (how === 'decline') return post(w, o.purchase, 'decline', { page: 'agreement' });
  if (how === 'cancel') return w.cancel(o.buyer, o.purchase);
  if (how === 'close') {
    // Closing a tab sends nothing. A live check alone must not end the order.
    assert.equal((await post(w, o.purchase, 'view')).http, 200);
    assert.equal(o.read().status, 'agreement_pending');
    o.held();
  }
  w.clock.at = o.purchase.expiresAt + 1;
  return post(w, o.purchase, 'view');
}

for (const earlier of ['wallet-fenced', 'create-not-claimed']) for (const how of ['decline', 'close', 'timeout']) {
  for (const restart of [false, true]) test(earlier + ' before fetch, then ' + how + (restart ? ' with restart' : ''), async t => {
    const { w, o, plan, mark } = await webOrder(t, earlier);
    const [before] = w.events(o.purchase, ANCHOR_NOT_ISSUED), [claim] = w.events(o.purchase, CLAIM);
    assert.equal(before.data.reason, earlier);
    assert.ok(before.seq < claim.seq);
    if (how === 'timeout') o.bind();
    if (restart) w.faults.retire = () => { throw new Error('TEST stop after host commit'); };
    await leave(w, o, how);
    assert.equal(o.read().status, how === 'decline' ? 'cancelled' : 'expired');
    assert.deepEqual(o.answer(), o.expected);
    if (restart) {
      assert.equal((await plan()).stage, 'handoff-issued');
      w.faults.retire = null;
      await w.restart();
      assert.deepEqual(o.answer(), o.expected);
    }
    assert.deepEqual(await w.nextPrepare(o.buyer), { state: 'free', purchaseId: o.operationId });
    assert.equal((await plan()).stage, 'denied-unsigned');
    const events = w.events(o.purchase, ANCHOR_NOT_ISSUED);
    assert.deepEqual(events.map(event => event.data.hostDeliveryId), [undefined, mark.deliveryId]);
    assert.ok(events[1].seq > claim.seq);
    assert.deepEqual(o.answer(), o.expected);
    assert.equal(marks(w, o.purchase).length, 1);
    const next = await order(w, { buyer: o.buyer });
    assert.equal(next.answer().delivery.state, 'claimed');
    assert.notEqual(next.expected.delivery.requestHash, mark.requestHash);
    assert.equal(next.request.transaction.content.from, mark.wallet);
    assert.equal(next.request.transaction.content.nonce, mark.nonce);
    assert.deepEqual(w.node.writes, []);
  });
}

test('a closing event that fails readback rolls back the end and can be retried', async t => {
  const w = await world(t), o = await order(w);
  o.db.exec("CREATE TEMP TRIGGER break_readback AFTER INSERT ON agreement_create_events WHEN NEW.kind='retirement' BEGIN UPDATE agreement_create_events SET body=json_set(body,'$.proofs.lane.grant','wrong') WHERE delivery_id=NEW.delivery_id AND seq=NEW.seq; END");
  assert.equal((await o.retire()).http, 409);
  assert.equal(o.read().status, 'agreement_pending');
  assert.deepEqual(w.events(o.purchase, 'cancelled'), []);
  assert.deepEqual(marks(w, o.purchase), []);
  o.db.exec('DROP TRIGGER break_readback');
  wait(w);
  assert.equal((await o.retire()).retirement?.state, 'retired');
  assert.deepEqual(o.answer(), o.expected);
});

test('a claim without walletAnchorDelivery needs the original spent proof', async t => {
  const w = await world(t), o = await order(w, { host: false });
  assert.equal(o.read().state.protocol.walletAnchorDelivery, undefined);
  await leave(w, o, 'decline');
  assert.equal(o.read().status, 'agreement_pending');
  o.held();
  const spent = w.chain.include(signedTransfer(o.buyer.user.wallet, o.request.transaction.content.nonce));
  wait(w);
  await leave(w, o, 'decline');
  assert.equal(o.read().status, 'cancelled');
  assert.deepEqual(o.answer().delivery, { state: 'retired', requestHash: o.expected.delivery.requestHash });
  assertSpent(w, o, spent);
});

function assertSpent(w, o, spent) {
  const history = marks(w, o.purchase);
  assert.deepEqual(history.map(event => event.state), ['pending', 'retired']);
  assert.equal(history[0].proofs, undefined);
  assert.deepEqual(history[1].proofs.lane, { browserStages: 0 });
  assert.equal(history[1].proofs.nonce.transaction.hash, spent.hash);
}

test('a fetched plan missing handoffMark can still end once on the spent proof', async t => {
  const w = await world(t), o = await order(w), { planId, requestHash, nonce } = o.expected.delivery.mark;
  const key = 'sr2/adapter/' + planId, journal = w.h.app.services.clientJournal;
  const plan = await journal.get(key);
  assert.equal(plan.handoffMark, 1);
  delete plan.handoffMark;
  await journal.put(key, plan);
  const spent = w.chain.include(signedTransfer(o.buyer.user.wallet, nonce));
  assert.equal((await o.retire()).retirement?.state, 'retired');
  assert.deepEqual(o.answer().delivery, { state: 'retired', requestHash });
  assert.equal((await o.retire()).retirement?.state, 'retired');
  assertSpent(w, o, spent);
});

for (const during of [false, true]) test('automatic recovery refuses a bind ' + (during ? 'during' : 'before') + ' the read', async t => {
  const w = await world(t), o = await order(w);
  if (during) w.chain.before.getStorageProof = o.bind;
  else o.bind();
  assert.equal((await o.retire()).http, 409);
  assert.equal(o.read().status, 'agreement_pending');
  assert.deepEqual(marks(w, o.purchase), []);
  o.held();
  o.admit({ phase: 'signature', address: o.buyer.wallet, binding: {} });
  o.grant();
  o.held();
});

for (const how of ['decline', 'cancel', 'close', 'timeout']) for (const restart of [false, true]) {
  const label = how + (restart ? ' with restart' : ' without restart');
  test('web unused ' + label + ' lets the same wallet fetch the next CREATE', async t => {
    const { w, o, reads, plan, mark } = await webOrder(t);
    if (how === 'timeout') o.bind();
    // Stop between committing the host proof and the client retiring its plan.
    if (restart) w.faults.retire = () => { throw new Error('TEST interrupted retirement'); };
    const result = await leave(w, o, how);
    const status = ['close', 'timeout'].includes(how) ? 'expired' : 'cancelled';
    assert.equal(o.read().status, status, JSON.stringify(result));
    assert.deepEqual(o.answer(), o.expected);
    if (restart) {
      assert.equal((await plan()).stage, 'handoff-issued');
      w.faults.retire = null;
      await w.restart();
      assert.deepEqual(o.answer(), o.expected);
    }
    const release = await w.nextPrepare(o.buyer);
    assert.deepEqual(release, { state: 'free', purchaseId: o.operationId });
    assert.ok(reads.length > 0);
    const saved = await plan();
    assert.equal(saved.stage, 'denied-unsigned');
    assert.equal(saved.retirement.reason, 'host-closed-unused');
    assert.deepEqual(saved.retirement.mark, mark);
    assert.deepEqual(w.events(o.purchase, ANCHOR_NOT_ISSUED).map(e => e.data.hostDeliveryId), [mark.deliveryId]);
    if (restart) await w.restart();
    assert.deepEqual(o.answer(), o.expected);
    const next = await order(w, { host: true, buyer: o.buyer });
    assert.notEqual(next.operationId, o.operationId);
    assert.equal(next.request.transaction.content.from, mark.wallet);
    assert.equal(next.request.transaction.content.nonce, mark.nonce);
    assert.notEqual(next.expected.delivery.requestHash, mark.requestHash);
    assert.equal(next.answer().delivery.state, 'claimed');
    assert.equal(o.read().status, status);
    assert.deepEqual(await plan(), saved);
    assert.equal(marks(w, o.purchase).length, 1);
    assert.deepEqual(w.node.writes, []);
  });

  test('web possible key call on ' + label + ' keeps the same wallet held', async t => {
    const { w, o, reads, plan } = await webOrder(t);
    o.ask();
    o.grant();
    await leave(w, o, how);
    o.held();
    if (restart) await w.restart();
    o.held();
    assert.equal(o.delivery().neverLeased(o.operationId), false);
    const saved = await plan();
    assert.equal(saved.stage, 'handoff-issued');
    const blocked = await strandedAgreement(w, o.buyer, { read: null, fenced: true });
    assert.equal(w.delivered(blocked), undefined);
    assert.deepEqual(await plan(), saved);
    assert.equal(w.events(o.purchase, ANCHOR_NOT_ISSUED).length, 0);
    assert.deepEqual(reads, []);
    assert.deepEqual(w.node.writes, []);
  });
}
