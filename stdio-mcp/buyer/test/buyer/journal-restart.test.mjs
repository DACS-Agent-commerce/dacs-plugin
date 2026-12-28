import assert from 'node:assert/strict';
import {rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {test} from 'node:test';
import {createPaymentWorld, holdTime, PAYMENTS, secondsUntil} from '../helpers/start-payment-world.mjs';
import {doubles} from '../helpers/purchase-doubles.mjs';

const {boundJournalId} = await import(new URL('./wallet/journal-identity.mjs', import.meta.resolve('@kynesyslabs/dacs-client')));
const {claimForAddress} = await import('../../src/listing-terms.mjs');
const other = claimForAddress('0x' + '1'.repeat(64));

test('each opening ties only its admitted wallet and releases the journal at close', async t => {
  const w = await createPaymentWorld(t), before = w.left();
  const stop = join(w.stateDir, 'STOP');
  writeFileSync(stop, '');
  const stopped = w.start();
  try { await assert.rejects(stopped.get(), {code: 'writes_stopped'}); } finally { await stopped.close(); }
  rmSync(stop);
  for (let round = 0; round < 2; round++) {
    const start = w.start();
    await start.get();
    const {admission: {binding}, dacsProtocol: {walletAgreement: {journal}}} = doubles.factories.createProtocolPurchases.options;
    const {wallet} = doubles.factories.createLocalPurchaseAccount.options, buyer = claimForAddress(wallet);
    try {
      assert.equal(boundJournalId(binding, journal, buyer), journal.journalId);
      assert.equal(boundJournalId(binding, journal, other), null);
    } finally { await start.close(); }
    assert.equal(boundJournalId(binding, journal, buyer), null);
  }
  assert.deepEqual(w.left(), before);
});

test('a stopped construction releases its tie before the next opening', async t => {
  const w = await createPaymentWorld(t), {change} = doubles, before = w.left();
  let bound;
  doubles.change = (name, made) => {
    if (name !== 'createPurchaseService') return change(name, made);
    const {admission: {binding}, dacsProtocol: {walletAgreement: {journal}}} = doubles.factories.createProtocolPurchases.options;
    const buyer = claimForAddress(doubles.factories.createLocalPurchaseAccount.options.wallet);
    bound = () => boundJournalId(binding, journal, buyer);
    assert.equal(bound(), journal.journalId);
    throw Error('stop during construction');
  };
  const first = w.start();
  try { await assert.rejects(first.get(), /stop during construction/); } finally { doubles.change = change; }
  assert.equal(bound(), null);
  await first.close();
  const next = w.start();
  try { await next.get(); } finally { await next.close(); }
  assert.deepEqual(w.left(), before);
});

test('the admitted claim has one journal tie until its owner releases it', async t => {
  const {createNodeTransportOwner, createNodeAuthorityCapability, admitTp1Authority, tieBuyerJournal} = await import('@kynesyslabs/dacs-client/node-wallet');
  const {createAuthorityReader} = await import('@kynesyslabs/dacs-client');
  const {bindTp1Profile, TP1_APPROVED_IDENTITY_RECORD: record} = await import('@kynesyslabs/dacs/wire');
  const w = await createPaymentWorld(t), start = w.start();
  await start.get();
  const {journal} = doubles.factories.createProtocolPurchases.options.dacsProtocol.walletAgreement;
  const buyer = claimForAddress(doubles.factories.createLocalPurchaseAccount.options.wallet), claim = () => buyer;
  const fetchImpl = async (url, init) => {
    assert.equal(JSON.parse(init.body).params[0].message, 'getBlockByNumber');
    const response = {number: 0, status: 'confirmed', hash: record.chainIdentity};
    return Object.defineProperty(Response.json({result: 200, response, require_reply: false, extra: ''}), 'url', {value: String(url)});
  };
  const owner = createNodeTransportOwner({endpoint: 'https://rpc.example.invalid/', transportAuthority: 'buyer-test', fetchImpl});
  t.after(() => owner.close());
  const readAuthority = createAuthorityReader({authority: createNodeAuthorityCapability({owner, claim}), identityRecord: record, claim,
    listings: {isRegistered: assert.fail}, purchases: {findByJobId: assert.fail}, participantImplementations: {entriesFor: assert.fail}});
  const binding = await bindTp1Profile({record, local: owner.currentLocal(), readAuthority});
  const authority = await admitTp1Authority({binding, currentLocal: owner.currentLocal}), options = {owner, authority, binding, journal, buyer};
  assert.throws(() => tieBuyerJournal({...options, buyer: other}), {code: 'buyer_tie_buyer_mismatch'});
  const tie = tieBuyerJournal(options);
  try {
    assert.throws(() => tieBuyerJournal(options), {code: 'buyer_tie_binding_tied'});
    assert.equal(boundJournalId(binding, journal, buyer), journal.journalId);
  } finally { tie.release(); }
  assert.equal(boundJournalId(binding, journal, buyer), null);
  await start.close();
});

// Seed the same approval, request and local claim proof that a live payment records.
async function seedPayment(journal, id, update) {
  const {approvalsOf, paidRequest} = await import('./approval-archive-child.mjs');
  const {addBinding, addIntent, keptRequest, markIssued} = await import('../../src/approval-records.mjs');
  const {approval1, approval2} = approvalsOf(id), slot = {purchaseId: id, slot: '2:payment'};
  const guard = journal.claimMark.protect({
    async claimPreparedWrite(owner) {
      await journal.update(update, {owner, expectedRevision: journal.liveView().revision});
      await journal.updateApprovals(owner, section => {
        const first = addBinding(section, {purchaseId: id, approval: 1, binding: approval1});
        const both = addBinding(first, {purchaseId: id, approval: 2, binding: approval2});
        return addIntent(both, {...slot, kept: keptRequest(paidRequest(id, 'payment'))});
      });
      await journal.updateApprovals(owner, section => markIssued(section, slot));
      return {revision: journal.liveView().revision};
    },
  });
  await journal.withLock(owner => guard.claimPreparedWrite(owner, {purchaseId: id, kind: 'payment'}));
}

test('a saved paid order reaches the delivery reader once per try with the same journal identity', async t => {
  const {resolutionPortsOf} = await import('../../src/runtime.mjs');
  const {fullEntry} = await import('./store-fixture.mjs');
  const w = await createPaymentWorld(t), before = w.left(), initial = w.start();
  const {journal} = resolutionPortsOf(await initial.get());
  const {createLocalPurchaseAccount: account, createProtocolPurchases: protocol, createPurchaseOperations} = doubles.factories;
  const buyer = claimForAddress(account.options.wallet), first = protocol.options.admission.binding;
  const durable = protocol.options.dacsProtocol.walletAgreement.journal, saved = boundJournalId(first, durable, buyer);
  assert.equal(saved, durable.journalId);
  const {operation: {id}} = createPurchaseOperations.made.createIdempotent({accountId: account.made.accountId, kind: 'purchase',
    idempotencyKey: 'paid', request: {}, status: 'settled_verified', terms: {buyer: {wallet: account.options.wallet}}, termsHash: 'a'.repeat(64),
    expiresAt: new Date(w.clock.now()).toISOString(), state: {protocol: {stage: 'payment-observed'}}});
  await seedPayment(journal, id, doc => { doc.entries[id] = fullEntry(id, {payment: 'done'}); });
  await initial.close();
  const asks = [], {change} = doubles;
  t.after(() => { doubles.change = change; });
  doubles.change = (name, made) => {
    const service = change(name, made);
    if (name !== 'createPurchaseService') return service;
    const {admission: {binding}, dacsProtocol: {walletAgreement}} = doubles.factories.createProtocolPurchases.options;
    return {...service, async protocolRecheck({operationId, token}) {
      const row = service.portalOperation(operationId, token);
      asks.push([row.id, row.status, binding !== first, boundJournalId(binding, walletAgreement.journal, buyer)]);
      if (asks.length === 1) throw Error('no seller answer');
      const state = {protocol: {...row.state.protocol, nativeEvidence: {delivery: 'delivered'},
        ...(asks.length === 3 && {stage: 'delivered', delivery: {status: 'delivered'}})}};
      return doubles.factories.createPurchaseOperations.made.transition(row.id, row.status, row.status, {state, event: 'delivery'});
    }};
  };
  for (const count of [1, 2, 3, 3]) {
    w.advance(60_000);
    const next = w.start();
    try {
      const {readers} = await next.get();
      assert.deepEqual(asks, Array(count).fill([id, 'settled_verified', true, saved]));
      assert.equal(readers.operation(id).state.protocol.nativeEvidence?.delivery, count >= 2 ? 'delivered' : undefined);
      assert.equal(readers.operation(id).state.protocol.delivery?.status, count === 3 ? 'delivered' : undefined);
      assert.deepEqual(w.left(), before);
    } finally { await next.close(); }
  }
});

test('a paid order requests its pending delivery once per opening and keeps the answer', async t => {
  const realNow = performance.now.bind(performance);
  t.mock.method(performance, 'now', () => realNow() / 100);
  const w = await createPaymentWorld(t), {node, seller} = w;
  const purchase = w.start(), release = holdTime(t);
  w.onPage = number => { if (number === 4) node.mode = 'hidden'; };
  node.onBroadcast = () => { if (node.broadcasts === 2) purchase.disconnect.abort(); };
  let id;
  try {
    const work = purchase.get().then(({adapter}) => adapter.buy(w.requests[0]));
    const {answer} = await secondsUntil(t, w, work);
    assert.equal(answer?.code, null);
    await w.visited();
    id = answer.value.purchaseId;
    assert.equal(node.broadcasts, 2, [answer.value.status, answer.value.outcome.code].join(' '));
    assert.equal(seller.asked.includes(PAYMENTS), false);
  } finally {
    release();
    await purchase.close();
  }
  Object.assign(node, {mode: 'answer', unseen: 0, onBroadcast: () => {}});
  seller.asked.length = 0;
  node.include();
  const before = w.left(), initial = w.start();
  try {
    const {adapter} = await initial.get();
    assert.equal((await adapter.status(id)).status, 'settled_verified');
    assert.deepEqual(seller.asked, [PAYMENTS]);
  } finally { await initial.close(); }
  const settlement = w.payment(id), stop = join(w.stateDir, 'STOP');
  assert.equal(settlement.settlements, 1);
  w.advance(60_000);
  writeFileSync(stop, '');
  const stopped = w.start();
  try { await assert.rejects(stopped.get(), {code: 'writes_stopped'}); } finally { await stopped.close(); }
  assert.deepEqual(seller.asked, [PAYMENTS]);
  rmSync(stop);
  seller.answer(PAYMENTS, async () => ({status: 'settled', delivery: {status: 'delivered'}, evidenceAddress: null, evidenceHash: null}));
  for (let round = 0; round < 2; round++) {
    const next = w.start();
    try {
      const {readers} = await next.get();
      assert.equal(readers.operation(id).state.protocol.nativeEvidence.delivery, 'delivered');
      assert.deepEqual(seller.asked, [PAYMENTS, PAYMENTS]);
      assert.deepEqual([w.left(), w.payment(id)], [before, settlement]);
    } finally { await next.close(); }
    w.advance(60_000);
  }
});

test('after link expiry the factory reads issued payments by account and shows paid orders without asking for delivery', async t => {
  const {resolutionPortsOf} = await import('../../src/runtime.mjs');
  const {fullEntry} = await import('./store-fixture.mjs');
  const w = await createPaymentWorld(t), before = w.left(), initial = w.start();
  const {journal} = resolutionPortsOf(await initial.get());
  const {createLocalPurchaseAccount: account, createPurchaseOperations: {made: ops}} = doubles.factories;
  const {accountId} = account.made;
  const make = status => ops.createIdempotent({accountId, kind: 'purchase', idempotencyKey: status, request: {}, status,
    terms: {buyer: {wallet: account.options.wallet}}, termsHash: 'a'.repeat(64), expiresAt: new Date(w.clock.now()).toISOString(),
    state: {protocol: {stage: 'seller-committed', nativePaymentLaneIssued: true}}}).operation.id;
  const paid = make('settled_verified'), issued = make('broadcast_reported'), token = ops.handoffTokenFor(paid);
  ops.transition(issued, 'broadcast_reported', 'broadcast_reported', {event: 'payment_handoff'});
  try {
    await seedPayment(journal, issued, doc => {
      doc.entries[paid] = fullEntry(paid, {payment: 'done'});
      doc.active = issued;
      doc.entries[issued] = fullEntry(issued, {payment: 'issued'});
    });
  } finally { await initial.close(); }
  const retained = [], questions = [], {change} = doubles;
  t.after(() => { doubles.change = change; });
  doubles.change = (name, made) => {
    const service = change(name, made);
    if (name !== 'createPurchaseService') return service;
    return {...service, protocolRecheck(request) {
      questions.push(request.operationId);
      return service.protocolRecheck(request);
    }, settleRetainedPayment(request) {
      retained.push([request.accountId, request.operationId, request.signal instanceof AbortSignal, Object.hasOwn(request, 'token')]);
      return service.settleRetainedPayment(request);
    }};
  };
  let message;
  w.advance(31 * 86_400_000);
  for (const round of [1, 2]) {
    const next = w.start();
    try {
      const {adapter, readers} = await next.get();
      const service = doubles.factories.createPurchaseService.made;
      assert.throws(() => service.portalOperation(paid, token), {code: 'not_found'});
      assert.deepEqual(retained, Array(round).fill([accountId, issued, true, false]));
      assert.equal(readers.operation(issued).status, 'broadcast_reported');
      assert.deepEqual(questions, []);
      const shown = await adapter.status(paid);
      assert.equal(shown.status, 'settled_verified');
      assert.equal(shown.outcome.class, 'unknown');
      assert.equal(shown.next, 'none');
      message = shown.message;
      assert.equal(shown.message, 'This order is paid. The time in which this buyer can ask the seller is over. Contact the seller with the purchase ID. Do not pay again.');
      assert.equal(Object.hasOwn(shown, 'transactionHash'), false);
      assert.deepEqual([w.seller.asked, w.left()], [[], before]);
    } finally { await next.close(); }
    w.advance(60_000);
  }
  const server = await w.server();
  try {
    const {isError, structuredContent: saved} = await server.call('dacs_purchase_status', {purchaseId: paid});
    assert.ok(!isError);
    assert.deepEqual([saved.status, saved.verified, saved.message], ['settled_verified', false, message]);
    assert.deepEqual([questions, w.seller.asked, w.left()], [[], [], before]);
  } finally { await server.close(); }
});
