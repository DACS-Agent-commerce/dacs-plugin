import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { canonicalize, contentHash, sha256Hex } from '@kynesyslabs/dacs';
import { agreementRequestHash } from '@kynesyslabs/dacs-client';
import { createAgreementCreateDelivery } from '../src/portal/agreement-create-delivery.mjs';
import { createFetchedRequestCheck } from '../src/sdk/fetched-request.mjs';
import { createRecoveryReaders, createRecoveryRows } from '../src/sdk/purchase-recovery.mjs';
import { endAgreement, endRetired, releaseUnsentAgreement, shownPurchase, walletHolder } from '../src/sdk/unsent-agreement.mjs';
import { createSignedLaneReader, hasPayGrant } from '../src/wallet/signed-relay-admission.mjs';
import { outcomeUnknownText, walletReleaseText, purchaseEndedText } from '../src/sdk/purchase-refusals.mjs';
import { createMcpServerFactory } from '../src/mcp/server.mjs';
import { readsClaimedCreate } from './helpers/switch-on-world.mjs';
import { openInstalledPurchases } from './helpers/installed-purchases.mjs';
import { deliveryWorld } from './helpers/create-delivery-world.mjs';
import { NETWORK_INFO, signedTransfer } from './helpers/spent-request.mjs';

const operationId = 'purchase', accountId = 'acct-relay', args = { accountId, operationId };
const network = 'testnet', chainIdentity = 'a'.repeat(64), nonce = 3, nativeAddress = '0x' + '4'.repeat(64);
const jobId = 'job-purchase', logicalAddress = 'agreement', artifact = { artifactType: 'Agreement', jobId };
const agreementHash = contentHash(artifact), envelopeHash = sha256Hex(canonicalize(artifact)), planId = sha256Hex('plan');
const intent = 'protocol_wallet_anchor_intent', claimed = 'protocol_wallet_anchor_claimed';

function world(t, { path, previous, accepts = false, autoRelease = true } = {}) {
  const w = deliveryWorld({ path, seed: !previous, wallet: previous?.wallet, clock: previous?.clock });
  t.after(w.close);
  const { db, ops, clock, wallet: signer } = w, { address: wallet, claim: writer } = signer;
  if (!previous) clock.at = Date.now();
  const now = clock.now, signedLane = createSignedLaneReader({ db, now });
  const input = { jobId, logicalAddress, artifact, artifactKind: 'Agreement', writer, receiptContentHash: agreementHash };
  const payload = { content: { from: wallet, to: nativeAddress, nonce, network, chainIdentity, data: ['storage', artifact] } };
  const plan = { ...input, owner: wallet, hash: agreementHash, envelopeHash, planId, nativeAddress, nonce, payload,
    stage: 'handoff-issued', authorizationProfile: 'embedded-storage-anchor-create' };
  const request = { ...w.request, transaction: payload, contentHash: agreementHash, envelopeHash };
  const requestHash = agreementRequestHash(request), claim = { planId, requestHash, nativeAddress, nonce, logicalAddress, agreementHash };
  if (!previous) {
    const terms = { ...w.load().terms, domain: { network, chainIdentity } };
    const protocol = { ...w.load().state.protocol, walletAnchorClaimed: true, walletAnchor: input,
      planned: { plan: { agreementHash }, anchorAddress: logicalAddress } };
    const deadline = new Date(now() + 3_600_000).toISOString();
    db.prepare('UPDATE operations SET terms=?,terms_hash=?,state=?,expires_at=?,handoff_expires_at=?')
      .run(canonicalize(terms), contentHash(terms), canonicalize({ protocol }), deadline, deadline);
    ops.record(operationId, intent, { logicalAddress, agreementHash });
    ops.record(operationId, claimed, claim);
    createRecoveryRows({ db, now }).create({ ...args, wallet, accounts: { ...w.accounts, walletLinkGeneration: () => 'linked' },
      currentBindingDigest: () => sha256Hex('binding') });
  }
  const journal = {
    async withWalletLock(key, work) {
      assert.equal(key, 'sr2/wallet/' + JSON.stringify([network, chainIdentity, wallet]));
      return work();
    },
    async get(key) {
      if (key === 'sr2/adapter/' + planId) return plan;
      assert.equal(key, 'sr2/wallet/' + JSON.stringify([network, chainIdentity, wallet]));
      return node.record;
    },
    async entries() { return [['sr2/adapter/' + planId, plan]]; } };
  const reads = [], releases = [], node = { status: 'found', tx: signedTransfer(signer, nonce), pins: { network, chainIdentity } };
  const source = { pins: node.pins, close() {}, chainReader: () => ({
    async findTransferAtNonce(address, number) {
      assert.deepEqual([address, number], [wallet, nonce]);
      reads.push('lookup');
      return { status: node.status, hash: node.tx.hash };
    },
  }), async readRpc(_, { params: [{ message }] }) {
    reads.push(message);
    node.before?.(message);
    const answers = {
      getTransactionStatus: { state: 'included', blockNumber: 15, checkedThroughBlock: 20, resultCommittedInBlock: 16 },
      getTxByHash: { ...node.tx, status: node.tx.status ?? 'confirmed', blockNumber: 15 }, getNetworkInfo: NETWORK_INFO,
      getStorageProof: { asOfBlock: 20, proofs: [{ storageAddress: nativeAddress, record: null }] },
    };
    return { result: 200, response: answers[message] };
  } };
  const gates = { ...w.gates, readRequestProof: id => fetched.readRequestProof(id),
    endRetired: data => endRetired({ ...data, ops, signedLane, now }),
    endPurchase: async data => { node.beforeEnd?.(); return { ended: end(data), walletRelease: autoRelease && await release() }; } };
  const delivery = createAgreementCreateDelivery({ db, starts: w.starts, now, signedLane, gates });
  const fetched = createFetchedRequestCheck({ delivery, journalOf: () => journal, now, stopped: gates.stopped, openSource: async () => source });
  const buyer = { ...args, wallet, ops, delivery, now, signedLane };
  const end = data => endAgreement({ ...buyer, db, why: 'agreement', ...data });
  const release = () => releaseUnsentAgreement({ ...buyer, end, pathHeld: gates.pathHeld, stopped: gates.stopped,
    act: async (method, given) => {
      assert.equal(method, 'retireUnsentAgreementPlan');
      assert.deepEqual(given, args);
      assert.deepEqual(delivery.releaseRecord(args), { operationId, complete: true, delivery: { state: 'retired', requestHash } });
      releases.push(operationId);
      if (!accepts) throw Object.assign(Error('held'), { code: 'agreement_delivery_unproven' });
      await Promise.resolve();
      const { protocol } = w.load().state, { status } = w.load();
      ops.transition(operationId, status, status, { state: { protocol: { ...protocol, walletAnchor: null } },
        event: 'protocol_wallet_anchor_not_issued', data: { logicalAddress, agreementHash, reason: 'request-not-fetched' } });
      return { retired: true };
    } });
  const check = () => delivery.askClient({ operationId, journal, ask: async () => node.observe?.(), readBack: w.load });
  const restart = () => createRecoveryReaders({ db, accounts: w.accounts, releaseRecord: delivery.releaseRecord, signedLane,
    hasPayGrant: id => hasPayGrant(db, id) }).readRestartProof(operationId);
  const held = () => {
    assert.equal(signedLane({ operationId, kind: 'create' }), 'unknown');
    assert.equal(delivery.releaseRecord(args).complete, false);
    assert.equal(delivery.forOperation(operationId), null);
    assert.equal(walletHolder(buyer), operationId);
    assert.equal(restart().requestFetched, null);
    assert.equal(shownPurchase({ ...buyer, status: w.load().status }).outcomeUnknown, true);
    assert.equal(end().state, 'record-unreadable');
    assert.equal(releases.length, 0);
  };
  return { ...w, buyer, delivery, node, plan, request, requestHash, reads, restart, releases, check, held, release };
}

test('a saved claim reserves the purchase across a check, cancel, restart and expiry', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'claim-')), path = join(dir, 'store');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const first = world(t, { path });
  first.node.status = 'absent';
  await first.check();
  first.held();
  // A check tries to prove this claim spent, and says so only while it may read the chain.
  const shown = { status: 'agreement_pending', outcomeUnknown: true, request: 'unreadable', timeOver: false };
  const ended = { state: 'record-unreadable', page: 'agreement' };
  for (const stopped of [false, true]) {
    first.gateState.stopped = stopped;
    const provable = stopped ? {} : { provable: true };
    assert.deepEqual(shownPurchase({ ...first.buyer, status: 'agreement_pending' }), { ...shown, ...provable });
    assert.deepEqual(endAgreement({ ...first.buyer, db: first.db, why: 'agreement' }), { ...ended, ...provable });
  }
  first.gateState.stopped = false;
  assert.equal(first.load().status, 'agreement_pending');
  first.close();
  const next = world(t, { path, previous: first });
  next.held();
  await next.send(next.request);
  assert.equal(next.delivery.forOperation(operationId), null);
  next.clock.at += 4_000_000;
  next.node.status = 'absent';
  await next.check();
  next.held();
  assert.deepEqual(await next.release(), { state: 'record-unreadable', purchaseId: operationId, provable: true });
  assert.deepEqual(await releaseUnsentAgreement({ ...next.buyer, signedLane: ({ kind }) => (kind === 'pay' ? 'unknown' : 'unsigned'), pathHeld: () => false, stopped: () => false }),
    { state: 'record-unreadable', purchaseId: operationId }, 'beside a payment that is unknown no such check helps');
  next.gateState.stopped = true;
  assert.equal((await next.release()).provable, undefined, 'no check reads the chain while writes are stopped');
  next.gateState.stopped = false;
  assert.equal(next.load().status, 'agreement_pending');
  await next.send(next.request);
  assert.equal(next.delivery.forOperation(operationId), null);
  next.db.prepare("UPDATE operations SET status='cancelled'").run();
  next.held();
});

test('one included transaction and an empty order address retire the claim once across concurrent checks', async t => {
  const w = world(t, { accepts: true });
  await Promise.all([w.check(), w.check()]);
  assert.deepEqual(w.reads, ['lookup', 'getTransactionStatus', 'getTxByHash', 'getNetworkInfo', 'getStorageProof']);
  assert.equal(w.load().status, 'cancelled');
  assert.equal(w.delivery.releaseRecord(args).delivery.state, 'retired');
  assert.equal(w.restart().requestFetched, null);
  assert.equal(walletHolder(w.buyer), null);
  await Promise.all([w.release(), w.release()]);
  assert.deepEqual(w.releases, [operationId]);
  assert.equal(w.ops.history(operationId).filter(e => e.type === 'cancelled').length, 1);
});

test('two releases of the same retired claim make one client call', async t => {
  const w = world(t, { accepts: true, autoRelease: false });
  await w.check();
  const results = await Promise.all([w.release(), w.release()]);
  assert.equal(results.filter(result => result?.state === 'free').length, 1);
  assert.deepEqual(w.releases, [operationId]);
  assert.equal(walletHolder(w.buyer), null);
});

test('a client requiring an issued request keeps the wallet after the host saves the proof', async t => {
  const w = world(t);
  await w.check();
  assert.equal(w.delivery.releaseRecord(args).delivery?.state, 'retired');
  assert.equal(w.releases.length, 1);
  assert.equal(walletHolder(w.buyer), operationId);
  assert.equal((await w.release()).state, 'claim-not-freed');
  assert.equal(w.delivery.forOperation(operationId), null);
});

test('a failure ending the purchase after saving the spent proof returns readback and the next release asks again', async t => {
  const w = world(t, { accepts: true });
  w.node.beforeEnd = () => { throw Object.assign(new Error('writes_stopped'), { code: 'writes_stopped' }); };
  const answer = await w.check();
  assert.equal(answer.status, 'cancelled');
  assert.deepEqual(w.delivery.releaseRecord(args), { operationId, complete: true, delivery: { state: 'retired', requestHash: w.requestHash } });
  assert.deepEqual(w.releases, []);
  const ended = endAgreement({ ...w.buyer, db: w.db, why: 'expired' });
  assert.deepEqual(ended, { state: 'ended', page: 'agreement', retired: true, missingClaim: true });
  assert.match(purchaseEndedText(ended), /saved claim can no longer be recorded/);
  assert.doesNotMatch(purchaseEndedText(ended), /fetched/i);
  w.node.beforeEnd = null;
  assert.equal((await w.release()).state, 'free');
  assert.deepEqual(w.releases, [operationId]);
});

test('a lane that already holds a copy of the order skips the chain read, and a lane changed during the read saves nothing', async t => {
  for (const record of [
    { stage: 'prepared', approved: { logicalAddress } },
    { stage: 'signed', signedTransaction: { content: { to: nativeAddress } } },
    { stage: 'authorized', authorizedTransaction: { content: { to: nativeAddress } } },
  ]) {
    const existing = world(t);
    existing.node.record = record;
    await existing.check();
    assert.deepEqual(existing.reads, []);
    existing.held();
  }
  for (const record of [
    { stage: 'prepared', approved: { logicalAddress } },
    { stage: 'signed', signedTransaction: { content: { to: nativeAddress } } },
    { stage: 'authorized', authorizedTransaction: { content: { to: nativeAddress } } },
  ]) {
    const racing = world(t);
    racing.node.before = message => { if (message === 'getStorageProof') racing.node.record = record; };
    await racing.check();
    assert.equal(racing.reads.includes('getStorageProof'), true);
    racing.held();
  }
});

test('waiting, silent, incomplete, unused, other chain and matching order reads keep the claim', async t => {
  for (const change of [
    w => { w.node.tx.status = 'pending'; },
    w => { w.node.before = () => { throw Error('offline'); }; },
    w => { w.node.before = message => { if (message === 'getStorageProof') w.ops.record(operationId, claimed, {}); }; },
    w => { w.node.status = 'incomplete'; }, w => { w.node.status = 'absent'; },
    w => { w.node.pins.chainIdentity = 'b'.repeat(64); },
    w => { w.node.tx = signedTransfer(w.wallet, nonce, { content: { to: nativeAddress } }); },
    w => { w.node.tx = signedTransfer(w.wallet, nonce, { content: { data: w.plan.payload.content.data } }); },
    w => { w.plan.payload.content.nonce++; },
    w => { w.node.before = message => { if (message === 'getStorageProof') w.gateState.stopped = true; }; },
    w => { w.node.before = message => { if (message === 'getStorageProof') w.plan.stage = 'verified'; }; },
  ]) {
    const w = world(t);
    change(w);
    await w.check();
    w.held();
  }
});

test('a recorded order continues through client readback without retiring the claim by number', async t => {
  const w = world(t);
  w.node.tx = signedTransfer(w.wallet, nonce, { content: w.plan.payload.content });
  w.node.record = { stage: 'broadcast-accepted', nonce, approved: w.request, signedTransaction: w.node.tx, hash: w.node.tx.hash };
  w.node.observe = () => {
    const { protocol } = w.load().state;
    w.ops.transition(operationId, 'agreement_pending', 'awaiting_approval', { state: { protocol: { ...protocol, agreement: artifact } } });
  };
  await w.check();
  assert.equal(w.load().status, 'awaiting_approval');
  assert.deepEqual(w.reads, []);
  assert.equal(walletHolder(w.buyer), null);
  assert.equal(w.releases.length, 0);
  assert.equal(w.delivery.forOperation(operationId), null);
});

async function installedClaim(t) {
  let delivery;
  const w = await openInstalledPurchases(t, { walletAgreement: { readAgreementDelivery: input => delivery.releaseRecord(input) } });
  const { purchase, buyer, opened: { db, world } } = w;
  const { id, accountId, terms } = purchase.read(), owned = { accountId, operationId: id };
  db.prepare('UPDATE operations SET terms_hash=? WHERE id=?').run(contentHash(terms), id);
  createRecoveryRows({ db, now: w.clock.now }).create({ ...owned, wallet: buyer.address,
    accounts: { ...world.accounts, walletLinkGeneration: () => 'linked' }, currentBindingDigest: () => sha256Hex('binding') });
  const makeDelivery = gates => {
    delivery = createAgreementCreateDelivery({ db, starts: world.starts, signedLane: w.opened.signedLane,
      now: w.clock.now, gates: { ...world.gates, ...gates } });
    return delivery;
  };
  return { ...w, ...w.opened, id, owned, makeDelivery };
}

test('the installed client continues a recorded order from its retained wallet journal', async t => {
  const { id, purchase, node, page, journal, makeDelivery } = await installedClaim(t);
  let comparisons = 0;
  const delivery = makeDelivery({ readRequestProof() { comparisons++; return null; } });
  node.hide = true;
  await purchase.submit();
  assert.equal(purchase.status(), 'agreement_pending');
  assert.equal(page.sent.length, 1);
  assert.equal(delivery.forOperation(id), null);
  node.show();
  await delivery.askClient({ operationId: id, journal, ask: purchase.recheck, readBack: purchase.read });
  assert.equal(purchase.status(), 'awaiting_approval');
  assert.equal(purchase.history(claimed).length, 1);
  assert.deepEqual([page.sent.length, comparisons], [1, 0]);
});

test('the installed client reads the same plan and holds its wallet on a retired claim', async t => {
  const { purchase, page, id, owned, clock, journal, ops, service, db, protocol, signedLane, makeDelivery } = await installedClaim(t);
  page.answers.push({ success: false, error: { code: 'outcome_unknown' } });
  let checks = 0;
  const delivery = makeDelivery({
    endRetired: data => endRetired({ ...data, ops, signedLane, now: clock.now }),
    readRequestProof(operationId) {
      const { request } = delivery.unsignedRequest(operationId);
      assert.equal(agreementRequestHash(request), purchase.history(claimed)[0].requestHash);
      checks++;
      if (checks === 1) return null;
      const { nonce, to } = request.transaction.content;
      return { nonce: { planned: nonce, transaction: { hash: sha256Hex('included'), blockNumber: 8 } },
        absence: { storageAddress: to, blockNumber: 9 } };
    },
  });
  await purchase.submit();
  assert.equal(purchase.history(claimed).length, 1);
  assert.equal(delivery.releaseRecord(owned).complete, false);
  await delivery.askClient({ operationId: id, journal, ask: purchase.recheck, readBack: purchase.read });
  assert.equal(checks, 1);
  assert.equal(purchase.status(), 'agreement_pending');
  const held = () => {
    assert.equal(walletHolder({ ops, accountId: owned.accountId, wallet: purchase.read().terms.buyer.wallet }), id);
    assert.equal(createRecoveryRows({ db, now: clock.now }).get(id).state, 'active');
  };
  held();
  assert.equal(delivery.releaseRecord(owned).complete, false);
  assert.equal(purchase.history(claimed).length, 1);
  await delivery.askClient({ operationId: id, journal, ask: purchase.recheck, readBack: purchase.read });
  assert.equal(checks, 2);
  assert.equal(delivery.releaseRecord(owned).delivery.state, 'retired');
  const code = readsClaimedCreate(protocol) ? 'agreement_handoff_issued' : 'agreement_delivery_unproven';
  await assert.rejects(service.retireUnsentAgreementPlan(owned), { code });
  assert.equal(purchase.status(), 'cancelled');
  assert.equal(purchase.history('cancelled').length, 1);
  held();
  assert.equal((await journal.get('sr2/adapter/' + purchase.history(claimed)[0].planId)).stage, 'handoff-issued');
  assert.deepEqual(page.sent, []);
});

test('the page and chat explain the reserved wallet and name another transaction only where a check tries that proof', async t => {
  const wayOut = (text, provable) => (provable ? assert.match(text, /another transaction from this wallet.*same account number/) : assert.doesNotMatch(text, /another transaction|account number/i));
  for (const provable of [false, true]) for (const text of [outcomeUnknownText(operationId, false, { provable }), outcomeUnknownText(operationId, true, { provable }),
    walletReleaseText({ state: 'record-unreadable', purchaseId: operationId, ...(provable ? { provable } : {}) }), purchaseEndedText({ state: 'record-unreadable', provable })]) {
    assert.match(text, /whether a wallet received this order request/i);
    assert.match(text, /reserved for this purchase/);
    wayOut(text, provable);
    assert.match(text, /order is found on the network/);
    assert.match(text, /check again later/i);
    assert.doesNotMatch(text, /nothing was sent|no transaction was signed|nothing was paid/i);
  }
  assert.doesNotMatch(outcomeUnknownText(operationId, false), /The time to approve this purchase is over/);
  assert.match(outcomeUnknownText(operationId, true), /^The time to approve this purchase is over\. /);
  for (const provable of [false, true]) {
    const fetchedText = outcomeUnknownText(operationId, true, { request: 'fetched', provable });
    assert.match(fetchedText, /A wallet fetched this order request\./);
    assert.doesNotMatch(fetchedText, /cannot tell you whether a wallet received/i);
    assert.match(fetchedText, /order is found on the network/);
    wayOut(fetchedText, provable);
    assert.match(fetchedText, /Check again later\./);
  }
  // A recorded order has one text of its own. It leaves nothing unknown and names the next step.
  const recorded = `The order of this purchase is recorded on the network, but its payment was not approved in time. Do not pay for it. Keep your order number: ${operationId}.`;
  assert.equal(outcomeUnknownText(operationId, true, { request: 'anchored' }), `${recorded} Check again later.`);
  assert.equal(outcomeUnknownText(operationId, true, { request: 'anchored', chat: true }), `${recorded} Check it again on its page.`);
  for (const request of ['unreadable', 'fetched']) {
    const chatText = outcomeUnknownText(operationId, false, { request, chat: true });
    assert.match(chatText, /Check it again on its page\./);
    assert.doesNotMatch(chatText, /Check again later\./);
  }
  const claimHeld = walletReleaseText({ state: 'claim-not-freed', purchaseId: operationId });
  assert.match(claimHeld, /cannot free the wallet from it yet/);
  assert.doesNotMatch(claimHeld, /fetched|check again|another transaction/i);

  const w = world(t);
  const future = new Date(Date.now() + 3_600_000).toISOString();
  const past = new Date(Date.now() - 3_600_000).toISOString();
  const op = { ...w.load(), id: 'pur_test', status: 'agreement_pending', expiresAt: future, handoffExpiresAt: future, termsHash: 'h',
    terms: { ...w.load().terms, rail: 'dem-native', seller: { claim: 'did:demos:agent:' + '2'.repeat(64), payee: '0x' + '2'.repeat(64) },
      approvalExpiresAt: future, listing: { listingId: 'l', version: 1, contentHash: 'c' }, price: { amount: '1', amountOs: '1' } } };
  let shownAnswer = { status: 'agreement_pending', outcomeUnknown: true, request: 'unreadable', timeOver: false }, released = null;
  const server = createMcpServerFactory({
    config: { publicOrigin: 'https://plugin.test', sdkPurchases: 'on' },
    logger: { info() {}, error() {} },
    services: {
      accounts: { resolveFromToken: () => ({ id: accountId }) },
      ops: { get: () => op, history: () => [], list: () => [op] },
      shownPurchase: () => shownAnswer,
      purchases: {
        prepare: async () => ({ operation: op, created: false, approvalUrl: null }),
        status: () => ({ operation: op, approval: null, approvalUrl: null, coordinates: null, history: [], recoveryHeld: false }),
        verifyDeal: async () => ({ operation: op, verification: {} }),
        cancel: async () => ({ operation: op, cancelled: false, ...(released ? { walletRelease: released } : {}) }),
        portalEvidence: () => ({ protocol: { stage: 'agreement-signing', layers: {} } }),
      },
    },
  })();
  t.after(() => server.close());
  const auth = { http: { authInfo: { scopes: ['dacs.account.read', 'dacs.purchases.write'], extra: { issuer: 'i', subject: 's' } } } };
  const calls = [
    () => server._registeredTools.prepare_purchase.handler({ listingId: 'l', version: 1, seller: op.terms.seller.claim, idempotencyKey: 'k', protocol: 'dacs-chatgpt-plugin/sr2-wallet-agreement/v1' }, auth),
    () => server._registeredTools.get_purchase_status.handler({ operationId: op.id }, auth),
    () => server._registeredTools.verify_deal.handler({ operationId: op.id }, auth),
    () => server._registeredTools.cancel_wallet_handoff.handler({ operationId: op.id }, auth),
  ];
  for (const call of calls) {
    const res = await call();
    assert.doesNotMatch(res.content[0].text, /The time to approve this purchase is over/);
    wayOut(res.content[0].text, false);
    assert.match(res.content[0].text, /Check it again on its page\./);
  }
  op.expiresAt = past;
  shownAnswer = { status: 'agreement_pending', outcomeUnknown: true, request: 'fetched', timeOver: true, provable: true };
  for (const call of calls) {
    const res = await call();
    wayOut(res.content[0].text, true);
    assert.match(res.content[0].text, /The time to approve this purchase is over/);
    assert.match(res.content[0].text, /A wallet fetched this order request\./);
    assert.match(res.content[0].text, /Check it again on its page\./);
  }
  op.status = 'cancelled';
  shownAnswer = { status: 'cancelled', outcomeUnknown: true, request: 'unreadable', timeOver: false };
  for (const call of calls) {
    const res = await call();
    assert.doesNotMatch(res.content[0].text, /The time to approve this purchase is over/);
  }
  // The chat's answer names the check in its text and keeps the two members of a release.
  released = Object.freeze({ state: 'record-unreadable', purchaseId: operationId, provable: true });
  const cancelled = await server._registeredTools.cancel_wallet_handoff.handler({ operationId: op.id }, auth);
  assert.deepEqual(cancelled.structuredContent.walletRelease, { state: 'record-unreadable', purchaseId: operationId });
  assert.ok(cancelled.content[0].text.endsWith(` ${walletReleaseText(released)}`), cancelled.content[0].text);
  wayOut(walletReleaseText(released), true);
});
