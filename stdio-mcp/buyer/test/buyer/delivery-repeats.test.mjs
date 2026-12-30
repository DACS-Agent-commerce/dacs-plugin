import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import {test} from 'node:test';
import {movableClock} from '../helpers/purchase-rows.mjs';

const fixture = new URL('../fixtures/delivery-reads.mjs', import.meta.url);
const hook = registerHooks({resolve(specifier, context, next) {
  if (context.parentURL?.endsWith('/protocol-purchases.mjs')
    && ['./native-payment-evidence-consumer.mjs', './dem-delivery-consumer.mjs'].includes(specifier)) {
    return {url: fixture.href, shortCircuit: true};
  }
  return next(specifier, context);
}});
const {createPaymentWorld, PAYMENTS} = await import('../helpers/start-payment-world.mjs');
const {evidence} = await import(fixture);
hook.deregister();
const delivered = () => ({status: 'settled', delivery: {status: 'delivered'}, evidenceAddress: null, evidenceHash: null});
const held = () => ({status: 'held', evidenceAddress: null, evidenceHash: null});

// Keep slow disk writes from consuming the approval window. The explicit advances below still apply in full.
test.beforeEach(t => { movableClock(t); });

for (const restart of [false, true]) test(`one payment through silence, a held answer and delivery ${restart ? 'across a restart' : 'on one server'}`, async t => {
  const world = await createPaymentWorld(t), {seller, requests: [listing]} = world;
  let server = await world.server();
  t.after(() => server.close());
  evidence.visible = false;
  const buy = async args => {
    const {isError, structuredContent: view} = await server.call('dacs_buy', args);
    assert.deepEqual([isError ?? false, view.status], [false, 'settled_verified'], JSON.stringify([view.stage, view.outcome]));
    return view;
  };
  const first = await buy(listing), {purchaseId} = first, byId = {purchaseId};
  assert.ok(purchaseId);
  const payments = () => seller.asked.filter(route => route === PAYMENTS).length;
  const effects = () => [world.left(), world.pages.length, world.payment(purchaseId)];
  const once = effects();
  assert.deepEqual([first.stage, first.outcome.class, first.delivery, payments(), world.node.broadcasts],
    ['payment-observed', 'unknown', undefined, 1, 2]);
  assert.deepEqual(once[2], {mark: 'done', released: true, settlements: 1, isWhole: true});
  seller.answer(PAYMENTS, held);
  await buy(byId);
  assert.equal(payments(), 1);
  if (restart) {
    await server.close();
    world.register([purchaseId]);
    server = await world.server();
  }
  world.advance(15_000);
  const second = await buy(restart ? byId : listing);
  assert.deepEqual([second.stage, second.outcome.class, second.delivery, payments()],
    ['native-payment-evidence-held', 'unknown', undefined, 2]);
  assert.deepEqual(effects(), once);
  seller.answer(PAYMENTS, delivered);
  evidence.visible = true;
  world.advance(15_000);
  const third = await buy(restart ? listing : byId);
  assert.deepEqual([third.purchaseId, third.stage, third.delivery?.status, payments()], [purchaseId, 'delivered', 'delivered', 3]);
  world.advance(15_000);
  const reads = evidence.reads;
  for (const args of [listing, byId]) assert.deepEqual((await buy(args)).delivery, third.delivery);
  assert.deepEqual([payments(), evidence.reads, effects()], [3, reads, once]);
});

test('a saved payment and a seller delivery label both wait for the corresponding buyer reads', async t => {
  const world = await createPaymentWorld(t), {seller, requests: [listing]} = world;
  evidence.visible = true;
  seller.answer(PAYMENTS, held);
  const server = await world.server();
  t.after(server.close);
  const buy = async args => (await server.call('dacs_buy', args)).structuredContent;
  const first = await buy(listing), {purchaseId} = first, once = world.left();
  assert.deepEqual([first.status, first.stage, first.delivery], ['settled_verified', 'payment-evidenced', undefined]);
  evidence.visible = false;
  seller.answer(PAYMENTS, delivered);
  world.advance(15_000);
  const second = await buy({purchaseId});
  assert.deepEqual([second.stage, second.delivery, second.outcome.class], ['native-payment-evidence-held', undefined, 'unknown']);
  const before = evidence.reads;
  evidence.visible = true;
  world.advance(15_000);
  assert.equal((await buy(listing)).delivery?.status, 'delivered');
  assert.deepEqual([evidence.reads, world.left(), world.payment(purchaseId).settlements], [before + 1, once, 1]);
});

for (const restart of [false, true]) for (const same of [true, false]) {
  test(`after delivery, buy ${same ? 'the same' : 'another'} Listing ${restart ? 'after one restart' : 'on one server'}`, async t => {
    const world = await createPaymentWorld(t), {node, seller, requests: [first, other]} = world;
    // Load the SDK only after the wallet has opened it. Count transaction signatures separately from messages.
    const {Demos} = await import('@kynesyslabs/demosdk/websdk');
    const sign = t.mock.method(Demos.prototype, 'sign'), answers = [];
    evidence.visible = true;
    seller.answer(PAYMENTS, ({scope}, {jobId, txHash}) => {
      answers.push([scope.listingPin.listingId, scope.jobId, jobId, txHash]);
      return delivered();
    });
    let server = await world.server();
    const effects = () => [world.left(), sign.mock.callCount(), seller.asked.length, answers.length, evidence.reads];
    async function buy(order, args, previous) {
      const before = node.broadcasts, signed = sign.mock.callCount(), answered = answers.length;
      const {isError, structuredContent: view} = await server.call('dacs_buy', args);
      const {purchaseId, status, stage, delivery, outcome} = view;
      const counts = [sign.mock.callCount() - signed, node.broadcasts - before, answers.length - answered];
      t.diagnostic(JSON.stringify({order, status, stage, code: outcome?.code, signatures: counts[0], broadcasts: counts[1], deliveries: counts[2]}));
      assert.ok(purchaseId);
      assert.notEqual(purchaseId, previous?.purchaseId);
      assert.deepEqual([isError, status, stage, delivery?.status, counts],
        [false, 'settled_verified', 'delivered', 'delivered', [2, 2, 1]], order);
      const pair = node.blocks.slice(before).map(block => block.signed);
      assert.deepEqual(pair.map(tx => tx.content.type), ['storageProgram', 'native']);
      assert.deepEqual(sign.mock.calls.slice(signed).map(call => call.arguments[0].hash), pair.map(tx => tx.hash));
      const [create, payment] = pair, {jobId} = create.content.data[1].data;
      assert.ok(jobId);
      assert.notEqual(jobId, previous?.jobId);
      assert.deepEqual(answers[answered], [args.listingId, jobId, jobId, payment.hash]);
      assert.deepEqual(world.payment(purchaseId), {mark: 'done', released: true, settlements: 1, isWhole: true});
      return {purchaseId, jobId, delivery};
    }

    const a = await buy('A', first);
    if (restart) {
      await server.close();
      server = await world.server();
    }
    const b = await buy('B', same ? {...first, new_purchase: true} : other, a);
    assert.deepEqual([sign.mock.callCount(), node.confirms, node.broadcasts, seller.asked.filter(route => route === PAYMENTS).length], [4, 4, 4, 2]);
    assert.equal(new Set(node.blocks.map(({signed}) => signed.content.from)).size, 1);
    assert.equal(new Set(node.blocks.map(({signed}) => signed.hash)).size, 4);
    const once = effects();
    for (const {purchaseId, delivery} of [b, a]) {
      const {structuredContent: saved} = await server.call('dacs_buy', {purchaseId});
      assert.deepEqual([saved.purchaseId, saved.delivery, effects()], [purchaseId, delivery, once]);
    }
  });
}

const {doubles} = await import('../helpers/purchase-doubles.mjs');
const {assertTp1Authority} = await import('@kynesyslabs/dacs/wire');
const {claimForAddress} = await import('../../src/listing-terms.mjs');
const mismatch = {code: 'tp1_participant_profile_mismatch'};

async function repeatOrders(t) {
  const world = await createPaymentWorld(t), {node, seller, requests: [listing]} = world;
  const {Demos} = await import('@kynesyslabs/demosdk/websdk');
  const sign = t.mock.method(Demos.prototype, 'sign'), deliveries = [];
  let server = await world.server();
  t.after(() => server.close());
  evidence.visible = true;
  const counts = () => [sign.mock.callCount(), node.broadcasts, deliveries.length];
  const effects = () => [...counts(), ...world.left(), world.pages.length, seller.asked.length];
  const call = args => server.call('dacs_buy', args);
  function offer(ready) {
    seller.answer(PAYMENTS, ({scope}, {jobId, txHash}) => {
      assert.equal(jobId, scope.jobId);
      if (!ready) return held();
      deliveries.push([jobId, txHash]);
      const evidenceHash = '3'.repeat(64);
      return {...delivered(), status: 'payment-evidenced', delivery: {status: 'delivered', evidenceHash,
        evidencePublication: 'native-read-back', evidenceRef: {contentHash: evidenceHash}, evidenceReceipt: {writer: scope.seller}}};
    });
  }
  async function buy(name, expectedStage) {
    const ready = expectedStage === 'delivered', rejected = expectedStage === 'delivery-rejected';
    offer(ready || rejected);
    const before = counts();
    evidence.rejectDelivery = rejected;
    let result;
    try { result = await call(name === 'A' ? listing : {...listing, new_purchase: true}); }
    finally { evidence.rejectDelivery = false; }
    const {purchaseId, status, stage, delivery} = result.structuredContent;
    const delta = counts().map((n, i) => n - before[i]);
    t.diagnostic(JSON.stringify({name, status, stage, counts: delta}));
    assert.ok(purchaseId);
    if (expectedStage === 'identity') {
      t.diagnostic(result.content[0].text);
      assert.deepEqual([status, stage, delivery, delta], ['agreement_pending', 'identity', undefined, [0, 0, 0]]);
    } else {
      assert.deepEqual([status, stage, delivery?.status, delta], ['settled_verified', expectedStage,
        ready ? 'delivered' : undefined, [2, 2, Number(ready || rejected)]]);
      const pair = node.blocks.slice(before[1]).map(block => block.signed);
      assert.deepEqual(pair.map(tx => tx.content.type), ['storageProgram', 'native']);
      assert.deepEqual(sign.mock.calls.slice(before[0]).map(c => c.arguments[0].hash), pair.map(tx => tx.hash));
      assert.equal(world.payment(purchaseId).settlements, 1);
    }
    return purchaseId;
  }
  const saved = id => world.edit(db => {
    const row = db.prepare('SELECT account_id, status, terms, state FROM operations WHERE id = ?').get(id);
    return {id, accountId: row.account_id, status: row.status, terms: JSON.parse(row.terms), state: JSON.parse(row.state)};
  });
  const admit = id => {
    const {binding, currentLocal} = doubles.factories.createProtocolPurchases.options.admission;
    const {terms} = saved(id);
    return assertTp1Authority(binding, currentLocal(), [claimForAddress(terms.buyer.wallet), terms.seller.claim], terms.protocol.jobId);
  };
  return {world, call, buy, saved, effects, admit, counts, deliveries,
    async restart() { await server.close(); server = await world.server(); },
    async deliver(purchaseId) {
      offer(true);
      world.advance(15_000);
      const {structuredContent: view} = await call({purchaseId});
      assert.deepEqual([view.purchaseId, view.delivery?.status], [purchaseId, 'delivered']);
    },
    async replay(ids) {
      const once = effects();
      for (const purchaseId of ids) {
        const {structuredContent: view} = await call({purchaseId});
        assert.deepEqual([view.purchaseId, view.delivery?.status, effects()], [purchaseId, 'delivered', once]);
        assert.equal(world.payment(purchaseId).settlements, 1);
      }
    },
    async completionHeld(id) {
      // The pinned native profile holds both steps, even when the seller is admitted.
      const protocol = doubles.factories.createProtocolPurchases.made, operation = saved(id);
      await assert.rejects(protocol.countersignRequest(operation), {code: 'native_completion_held'});
      await assert.rejects(protocol.countersign(operation, {}), {code: 'native_completion_held'});
    },
  };
}

async function repeatWithoutPublishedEvidence(t, evidenceHold) {
  const s = await repeatOrders(t), {seller, requests: [listing]} = s.world;
  // The default seller hands out the report but leaves publication to the explicit finaliser.
  seller.answer(PAYMENTS, ({scope}, {jobId, txHash}) => {
    assert.equal(jobId, scope.jobId);
    s.deliveries.push([jobId, txHash]);
    return {status: 'payment-evidenced', evidenceAddress: null, evidenceHash: null, delivery: {
      status: 'delivery-ready', substrate: 'source-native-one-node-delivery', evidenceHash: '3'.repeat(64),
      evidencePublication: 'deferred-to-explicit-sdk-finaliser',
      ...(evidenceHold && {evidenceHold})}};
  });
  const {purchaseId: a} = (await s.call(listing)).structuredContent;
  const first = s.saved(a), {stage, delivery} = first.state.protocol;
  assert.deepEqual([first.status, stage, delivery.status, delivery.evidenceHold],
    ['settled_verified', 'delivery-ready', 'delivery-ready', evidenceHold]);
  assert.ok(delivery.report);
  assert.deepEqual([s.counts(), s.world.pages.length, s.world.payment(a).settlements], [[2, 2, 1], 4, 1]);

  // The enrollment entry names no job. The first job must be over before the second can use it.
  const {purchaseId: b} = (await s.call({...listing, new_purchase: true})).structuredContent;
  assert.ok(b);
  assert.notEqual(a, b);
  assert.equal(s.world.payment(a).settlements, 1);
  const second = s.saved(b);
  t.diagnostic(JSON.stringify({stage, delivery: delivery.status, publication: delivery.evidencePublication,
    hold: delivery.evidenceHold, next: second.state.protocol.stage, counts: s.counts()}));
  return {s, first, second};
}

test('buy the same Listing twice when the default seller publishes no delivery evidence', async t => {
  const {s, first, second} = await repeatWithoutPublishedEvidence(t);
  assert.deepEqual([second.status, second.state.protocol.stage], ['settled_verified', 'delivery-ready']);
  assert.deepEqual([s.counts(), s.world.pages.length, s.world.payment(second.id).settlements], [[4, 4, 2], 8, 1]);
  const jobs = [first, second].map(row => row.terms.protocol.jobId);
  assert.notEqual(jobs[0], jobs[1]);
  const txs = s.world.node.blocks.map(block => block.signed);
  assert.deepEqual(txs.map(tx => tx.content.type), ['storageProgram', 'native', 'storageProgram', 'native']);
  assert.deepEqual(jobs, [txs[0], txs[2]].map(tx => tx.content.data[1].data.jobId));
  assert.notEqual(txs[1].hash, txs[3].hash);
  assert.deepEqual([first, second].map(row => row.state.protocol.paymentEvidence.txHash), [txs[1].hash, txs[3].hash]);
  assert.deepEqual(s.deliveries, jobs.map((job, i) => [job, txs[2 * i + 1].hash]));
});

test('a delivery-ready report with an evidence hold still blocks the next order', async t => {
  const {s, second} = await repeatWithoutPublishedEvidence(t, {status: 'pending'});
  assert.deepEqual([second.status, second.state.protocol.stage, s.counts()], ['agreement_pending', 'identity', [2, 2, 1]]);
});

for (const restart of [false, true]) {
  const when = restart ? 'after a restart' : 'on one server';
  for (const rejected of [true, false]) test(`buy the same Listing after ${rejected ? 'a paid rejection' : 'a row without a job'} ${when}`, async t => {
    const s = await repeatOrders(t), stage = rejected ? 'delivery-rejected' : 'payment-evidenced';
    const a = await s.buy('A', stage), first = s.saved(a);
    if (rejected) {
      assert.equal(first.state.protocol.nativeEvidence.deliveryReadback.disposition, 'rejected');
      assert.equal(first.state.protocol.delivery, null);
    } else {
      s.world.edit(db => db.prepare('UPDATE operations SET job_id = NULL WHERE id = ?').run(a));
    }
    const paid = s.world.payment(a);
    if (restart) await s.restart();
    assert.deepEqual(s.counts(), [2, 2, Number(rejected)]);
    const b = await s.buy('B', 'delivered');
    assert.notEqual(a, b);
    const jobs = [first, s.saved(b)].map(row => row.terms.protocol.jobId);
    const txs = s.world.node.blocks.map(block => block.signed);
    assert.notEqual(jobs[0], jobs[1]);
    assert.deepEqual(jobs, [txs[0], txs[2]].map(tx => tx.content.data[1].data.jobId));
    assert.equal(new Set(txs.map(tx => tx.hash)).size, 4);
    // Count the seller's rejected report separately from B's one accepted delivery.
    const reports = jobs.map((job, i) => [job, txs[2 * i + 1].hash]);
    assert.deepEqual(s.deliveries, rejected ? reports : reports.slice(1));
    assert.equal(s.saved(a).state.protocol.stage, stage);
    assert.deepEqual(s.world.payment(a), paid);
    await s.replay([b]);
  });

  test(`a paid order without delivery still blocks a second order ${when}`, async t => {
    const s = await repeatOrders(t), a = await s.buy('A', 'payment-evidenced');
    assert.equal(s.saved(a).status, 'settled_verified');
    if (restart) await s.restart();
    const b = await s.buy('B', 'identity');
    assert.notEqual(a, b);
    assert.equal(s.saved(b).status, 'agreement_pending');
    assert.deepEqual(s.counts(), [2, 2, 0]);
  });

  test(`the active session counts itself and three delivered orders stay separate ${when}`, async t => {
    const s = await repeatOrders(t), a = await s.buy('A', 'delivered');
    if (restart) await s.restart();
    const b = await s.buy('B', 'payment-evidenced'), before = s.effects();
    assert.deepEqual(s.counts(), [4, 4, 1]);
    // A verified payment keeps its saved seller for delivery. Earlier steps still need the
    // factory's unambiguous enrollment when the seller's signed entry has no job id.
    await s.admit(b);
    await s.admit(a);
    await withPendingStatus(s, a, () => assert.rejects(s.admit(a), mismatch));
    await s.completionHeld(a);
    await withPendingStatus(s, b, () => checkOtherOrder(s, a, b));
    assert.deepEqual(s.effects(), before);

    await s.deliver(b);
    assert.deepEqual(s.counts(), [4, 4, 2]);
    const both = s.effects();
    for (const id of [a, b]) {
      await s.admit(id);
      await withPendingStatus(s, id, () => s.admit(id));
      await s.completionHeld(id);
    }
    assert.deepEqual(s.effects(), both);
    if (restart) await s.restart();
    const c = await s.buy('C', 'delivered'), ids = [a, b, c];
    const jobs = ids.map(id => s.saved(id).terms.protocol.jobId);
    assert.equal(new Set(jobs).size, 3);
    const txs = s.world.node.blocks.map(block => block.signed);
    assert.deepEqual(s.counts(), [6, 6, 3]);
    assert.equal(new Set(txs.map(tx => tx.hash)).size, 6);
    assert.deepEqual(jobs, [0, 2, 4].map(i => txs[i].content.data[1].data.jobId));
    assert.deepEqual(s.deliveries, jobs.map((job, i) => [job, txs[2 * i + 1].hash]));
    await s.replay(ids);
  });
}

// Change only the other row during each authority read. The active purchase and its enrollment stay intact.
async function withPendingStatus(s, id, check) {
  const change = (from, to) => s.world.edit(db => {
    const update = db.prepare('UPDATE operations SET status = ? WHERE id = ? AND status = ?');
    assert.equal(update.run(to, id, from).changes, 1);
  });
  change('settled_verified', 'agreement_pending');
  try { await check(); } finally { change('agreement_pending', 'settled_verified'); }
}

async function checkOtherOrder(s, a, b) {
  const edit = s.world.edit;
  const original = edit(db => db.prepare('SELECT job_id, status, terms, state FROM operations WHERE id = ?').get(a));
  const verified = edit(db => db.prepare('SELECT verified_at FROM write_coordinates WHERE operation_id = ?').get(a).verified_at);
  const write = row => edit(db => {
    db.prepare('UPDATE operations SET job_id = ?, status = ?, terms = ?, state = ? WHERE id = ?').run(row.job_id, row.status, row.terms, row.state, a);
    db.prepare('UPDATE write_coordinates SET verified_at = ? WHERE operation_id = ?').run(row.verified, a);
  });
  for (const [label, change] of Object.entries({
    'unreadable state': row => { row.state = '{'; },
    'missing job': row => { row.job_id = null; },
    'lookup cannot confirm the job': (row, p) => { delete p.listing; },
    'missing protocol': row => { row.state = '{}'; },
    'unverified payment': row => { row.verified = null; },
    'unsettled status': row => { row.status = 'payment_uncertain'; },
    'different payment': (row, p) => { p.paymentEvidence.txHash = 'f'.repeat(64); },
    'payment read pending': (row, p) => { p.nativeEvidence.nativeReadback = 'pending'; },
    'missing delivery': (row, p) => { delete p.delivery; },
    'no buyer readback': (row, p) => { delete p.nativeEvidence.deliveryReadback; },
    'readback rejected': (row, p) => { p.nativeEvidence.deliveryReadback.disposition = 'rejected'; },
    'evidence pending': (row, p) => { p.delivery.evidencePublication = 'pending-readback'; },
    'missing evidence receipt': (row, p) => { delete p.delivery.evidenceReceipt; },
    'receipt from another writer': (row, p) => { p.delivery.evidenceReceipt.writer = 'did:demos:agent:' + '7'.repeat(64); },
    'seller rejection': (row, p) => { p.nativeEvidence.sellerStatus = 'rejected'; },
    'evidence rejected': (row, p) => { p.delivery.evidenceHold = {status: 'rejected'}; },
    'delivery rejected': (row, p) => { p.stage = 'delivery-rejected'; p.delivery = null; },
    'delivery disputed': (row, p) => { p.delivery.status = 'disputed'; },
    'report only': (row, p) => { p.stage = 'delivery-ready'; },
    'held chain readback': (row, p) => { p.chainReadbackHeld = {}; },
    'another seller': (row, p, terms) => { row.status = 'agreement_pending'; terms.seller.claim = p.listing.seller.identity.presentedBy = 'did:demos:agent:' + '7'.repeat(64); },
    'another version': (row, p, terms) => { row.status = 'agreement_pending'; terms.listing.version++; },
  })) {
    const row = {...original, verified}, state = JSON.parse(row.state), terms = JSON.parse(row.terms);
    change(row, state.protocol, terms);
    if (row.state === original.state) row.state = JSON.stringify(state);
    row.terms = JSON.stringify(terms);
    write(row);
    try {
      if (['another seller', 'another version', 'missing job', 'delivery rejected'].includes(label)) await s.admit(b);
      else await assert.rejects(s.admit(b), mismatch, label);
    } finally { write({...original, verified}); }
  }
  await s.admit(b);
}
